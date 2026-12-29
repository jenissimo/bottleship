/**
 * Kernel32 File I/O functions
 *
 * Atomic implementation for file operations
 */

import { ERROR_NO_SYSTEM_RESOURCES } from '../../core/thunking/thunk-errors';
import { type HleDispatcher, ThunkImplementation, ThunkResult, DeferredWrite } from '../../core/thunking/thunk-dispatcher';
import { Logger, LogCategory, LogLevel } from '../../core/logger';
import { registerFileIoCommExports } from './file-io-comm';
import { registerFileIoConsoleExports, ConsoleDeviceHandle, isConsoleDeviceHandle } from './file-io-console';
import { registerFileIoVolumeExports } from './file-io-volume';
import { registerFileIoPathExports } from './file-io-path';
import { readStringA, readStringW, setFileApisAnsi } from './file-io-strings';
import { MemoryGuard } from '../../core/memory/mem-guard';
import { Mem } from '../../core/memory/mem-accessor';
import { objectCodecs } from '../../savestate/object-codecs';
import type { CaptureContext, RestoreContext } from '../../savestate/participant';
import { System } from '../../core/system';
import { Process } from '../../core/process';
import { VfsFileHandle, type VfsEntry } from '../../runtime/filesystem/vfs';
import { EmulatorConfig } from '../../core/emulator-config-manager';
import { getCodePageDecoder } from '../codepage-utils';
import { namedObjects } from './named-objects';
import { forgetClosedToolhelpSnapshot } from './process/process';
import { LARGE_IO_TRACE_ENABLED, traceLargeRead } from '../../core/diagnostics/large-io-trace';
import { ioTraceRing } from '../../core/debug/io-trace-ring';
import { hypercallDataManager } from '../../core/cpu/hypercall-data';
import { postFileIoCompletion, abandonIoCompletionWaiters, dissociateIoCompletionHandle } from './sync';
import { cancelWsaIo, hasWsaSocket, getWsaNativeSocketTable } from '../wsa-stub-shared';
import { trySocketFileIo, cancelSocketFileIo } from './socket-file-io';
import { installReadFileEx, cancelFileReadEx } from './file-io-ex';
import { cancelDirectoryChanges, closeDirectoryHandle, registerFileIoChangeExports, resetChangeNotifications } from './file-io-change';
import { registerExternalWaitable } from '../../core/scheduler/sync-objects';
import { SystemResourceProvider } from '../../core/resources/system-resource-provider';
import { exports32 } from '../../winapi/guest32';
import { FILE_ATTRIBUTE_EXPORTS } from '../../winapi/kernel32/attributes';
import { CREATE_FILE_EXPORTS } from '../../winapi/kernel32/create-file';
import { DIRECTORY_EXPORTS } from '../../winapi/kernel32/directories';
import { fileGuest32, type FileGuest32 } from '../../winapi/kernel32/file-guest32';
import { closeFile, FileObject } from '../../winapi/kernel32/file-object';
import { FIND_EXPORTS, type FindHandle } from '../../winapi/kernel32/find';
import { FILE_MOVE_EXPORTS } from '../../winapi/kernel32/moves';
import { FILE_NAME_EXPORTS } from '../../winapi/kernel32/names';
import { OPEN_FILE_EXPORTS, seekTo } from '../../winapi/kernel32/open-files';

// @transient(diagnostics)
const readFileFirstLogged = new Set<number>();
// @transient(diagnostics)
let shortReadLogCount = 0;
// A handle whose file position is driven from two threads is a race the guest can only
// win by serialising itself: SetFilePointer and ReadFile are separate calls, and our
// scheduler preempts between them. Reported once per handle — the pair reads the wrong
// offset and the caller sees plausible-looking garbage, not an error.
// @transient(diagnostics)
const readFileLastThread = new Map<number, number>();
// @transient(diagnostics)
let sharedHandleLogCount = 0;
function noteReadFileThread(hFile: number, path: string): void {
    const tid = System.getInstance().scheduler.getCurrentThread()?.id ?? 0;
    const prev = readFileLastThread.get(hFile);
    if (prev === undefined) { readFileLastThread.set(hFile, tid); return; }
    if (prev !== tid && sharedHandleLogCount < 20) {
        sharedHandleLogCount++;
        Logger.warn(LogCategory.KERNEL32,
            `[SHAREDHANDLE] h=0x${hFile.toString(16)} "${path}" read from T${prev} and T${tid}`);
    }
    readFileLastThread.set(hFile, tid);
}

const RW_RASTER_NAMES: Record<number, string> = {
    0x0100: "1555",
    0x0200: "565",
    0x0300: "4444",
    0x0400: "LUM8",
    0x0500: "8888",
    0x0600: "888",
};

function normalizeWinPath(path: string): string {
    return path.toLowerCase().replace(/\//g, "\\");
}

function isCapsDatPath(path: string): boolean {
    return normalizeWinPath(path).endsWith("caps.dat");
}

function isTxdImgPath(path: string): boolean {
    return normalizeWinPath(path).endsWith("txd.img");
}

function logCapsDatDwords(tag: string, mem: Uint8Array, bufOffset: number, byteLen: number): void {
    if (byteLen < 4 || bufOffset + 4 > mem.length) return;
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const count = Math.min(4, Math.floor(byteLen / 4));
    const parts: string[] = [];
    for (let i = 0; i < count; i++) {
        const v = view.getUint32(bufOffset + i * 4, true);
        const rw = RW_RASTER_NAMES[v & 0x0f00] ?? "?";
        parts.push(`0x${v.toString(16)}(${rw})`);
    }
    Logger.log(LogCategory.KERNEL32, `CAPS.DAT ${tag}: [${parts.join(", ")}] (bake ref: 0x500, 0x600, 0x100, 0x500)`);
}

/**
 * Mirror the CONTENT of a guest write to a log/error file into our own log.
 *
 * Gated on `isConsoleEnabled`, NOT `isEnabled`: the latter answers true whenever a log
 * stream is attached, which the harness does for a whole session — so the slice + codepage
 * decode would run per WriteFile in exactly the windows where the frame tail is measured
 * (Far Cry appends Log.txt continuously). Explicit error files stay loud at NORMAL, routine
 * .log/.txt content is VERBOSE.
 */
export function logGuestWriteContent(filename: string, mem: Uint8Array, lpBuffer: number, byteCount: number): void {
    if (byteCount <= 0 || byteCount >= 32768) return;
    const fnLower = filename.toLowerCase();
    const isErrorText = fnLower.endsWith('.err') || fnLower.includes('blizzarderror');
    if (!isErrorText && !fnLower.endsWith('.log') && !fnLower.endsWith('.txt')) return;
    const contentLevel = isErrorText ? LogLevel.NORMAL : LogLevel.VERBOSE;
    if (!Logger.isConsoleEnabled(LogCategory.KERNEL32, contentLevel)) return;
    try {
        const logData = mem.slice(lpBuffer, lpBuffer + byteCount);
        const logText = getCodePageDecoder(EmulatorConfig.getInstance().ansiCodePage).decode(logData);
        const label = fnLower.endsWith('.log') ? 'LOG' : fnLower.endsWith('.err') ? 'ERR' : 'TXT';
        const message = `WriteFile ${label} content: "${logText.trimEnd()}"`;
        if (isErrorText) Logger.log(LogCategory.KERNEL32, message);
        else Logger.verbose(LogCategory.KERNEL32, message);
    } catch { /* ignore decode errors */ }
}

const STATUS_PENDING = 0x103;
const STATUS_END_OF_FILE = 0xC0000011;
const ERROR_HANDLE_EOF = 38;

/**
 * A completed read/write as the I/O manager accounts it on the file object (WRK io/read.c,
 * io/write.c, iosubs.c IopCompleteRequest). Fast I/O on a cached synchronous file object
 * bypasses the IRP and leaves the event alone; an IRP clears it, and only a successful
 * completion sets it again: for an overlapped handle with its own hEvent that event is set
 * instead. An end-of-file read is an error status, so it leaves the event clear.
 */
function noteIo(file: FileObject, hFile: number, status: 'ok' | 'eof', hasUserEvent: boolean): void {
    if (file.fastIo) return;
    file.ioSignaled = false;
    if (status !== 'ok') return;
    if (!file.noBuffering) file.cacheMapped = true;
    if (hasUserEvent && file.overlapped) return;
    file.ioSignaled = true;
    System.getInstance().scheduler.signalExternalWaitable(hFile);
}
/** Guest memory as it is after an await. */
function currentView(): Uint8Array {
    const view = Mem.getView();
    if (!view) throw new Error("Guest memory unavailable");
    return view;
}

// A wait on a file handle waits on FILE_OBJECT.Event (the File type's DefaultObject).
registerExternalWaitable('file', (handle) => {
    const resources = SystemResourceProvider.getInstance();
    const fh = resources.getFileHandle(handle);
    return fh instanceof FileObject ? fh.ioSignaled : resources.getDirectoryHandle(handle)?.ioSignaled ?? null;
});

objectCodecs.add({
    tag: 'kernel32-file',
    matches: (o: unknown): o is FileObject => o instanceof FileObject,
    capture: (o: FileObject) => {
        const h = o.vfsHandle;
        return { path: h.path, position: h.position, access: h.access, source: h.source, sequential: h.sequentialFlag ?? false };
    },
    restore: (d: { path: string; position: number; access: number; source: 'rom' | 'overlay'; sequential: boolean }) => {
        const handle: VfsFileHandle = { kind: 'file', path: d.path, position: d.position, access: d.access, source: d.source };
        if (d.sequential) handle.sequentialFlag = true;
        return new FileObject(handle);
    },
});

objectCodecs.add({
    tag: 'kernel32-console',
    matches: (o: unknown): o is ConsoleDeviceHandle => o instanceof ConsoleDeviceHandle,
    capture: (o: ConsoleDeviceHandle) => ({ deviceType: o.deviceType }),
    restore: (d: { deviceType: 'CONOUT' | 'CONIN' | 'NUL' }) => new ConsoleDeviceHandle(d.deviceType),
});

type SavedFindEntry = [path: string, name: string, kind: VfsEntry['kind'], size: number, source: VfsEntry['source'], modified: number];

objectCodecs.add<FindHandle>({
    tag: 'kernel32-find',
    matches: (o: unknown): o is FindHandle => typeof o === 'object' && o !== null
        && (o as { kind?: unknown }).kind === 'find' && Array.isArray((o as { entries?: unknown }).entries),
    capture: (o) => ({
        remaining: o.entries.slice(o.index).map((e): SavedFindEntry => [e.path, e.name, e.kind, e.size, e.source, e.modified ?? -1]),
    }),
    restore: (d: { remaining: SavedFindEntry[] }): FindHandle => ({
        kind: 'find',
        index: 0,
        entries: d.remaining.map(([path, name, kind, size, source, modified]) => {
            const entry: VfsEntry = { path, name, kind, size, source };
            if (modified >= 0) entry.modified = modified;
            return entry;
        }),
    }),
});

interface FileMappingObject {
    kind: 'file_mapping';
    size: number;
    file: VfsFileHandle | null;
    protect: number;
    name: string;
}

interface FileMappingView {
    mapping: FileMappingObject;
    size: number;
    offset: number;
    access: number;
    writable: boolean;
}

export interface FileMappingState {
    names: Array<[handle: number, mapping: number]>;
    views: Array<[base: number, mapping: number, size: number, offset: number, access: number, writable: boolean]>;
}

objectCodecs.add<FileMappingObject>({
    tag: 'kernel32-file-mapping',
    matches: (o: unknown): o is FileMappingObject => (o as Partial<FileMappingObject> | null)?.kind === 'file_mapping',
    capture: ({ file, size, protect, name }) => ({
        file: file && { path: file.path, source: file.source, access: file.access },
        size, protect, name,
    }),
    restore: (d: Omit<FileMappingObject, 'kind' | 'file'> & { file: Pick<VfsFileHandle, 'path' | 'source' | 'access'> | null }) => ({
        kind: 'file_mapping', size: d.size, protect: d.protect, name: d.name,
        file: d.file && { kind: 'file', position: 0, ...d.file },
    }),
});

const fileIoModule = (() => {
    const exports: Record<string, ThunkImplementation> = {};
    // Standard file handles
    const STD_INPUT_HANDLE = -10;
    const STD_OUTPUT_HANDLE = -11;
    const STD_ERROR_HANDLE = -12;

    const INVALID_HANDLE_VALUE = -1;
    const HFILE_ERROR = -1;

    // Win32 Error Codes
    const ERROR_FILE_NOT_FOUND = 2;
    const ERROR_PATH_NOT_FOUND = 3;
    const ERROR_INVALID_HANDLE = 6;
    const ERROR_INVALID_PARAMETER = 87;
    const ERROR_ALREADY_EXISTS = 183;
    const ERROR_SEEK = 25;
    const ERROR_NOACCESS = 998;
    const ERROR_IO_DEVICE = 1117;
    const ERROR_NOT_FOUND = 1168;

    const namedFileMappings = new Map<string, { handle: number; mapping: FileMappingObject }>();
    const fileMappingViews = new Map<number, FileMappingView>();

    function mappingIsLive(mapping: FileMappingObject): boolean {
        if (System.getInstance().resourceProvider.kernelObjectReferenceCount(mapping) > 0) return true;
        for (const view of fileMappingViews.values()) {
            if (view.mapping === mapping) return true;
        }
        return false;
    }

    function forgetUnusedMapping(mapping: FileMappingObject): void {
        if (namedFileMappings.get(mapping.name)?.mapping === mapping && !mappingIsLive(mapping)) {
            namedFileMappings.delete(mapping.name);
        }
    }

    function captureFileMappings(ctx: CaptureContext): FileMappingState {
        const names: FileMappingState['names'] = [];
        for (const { handle, mapping } of namedFileMappings.values()) {
            if (mappingIsLive(mapping)) names.push([handle, ctx.ref(mapping, 'named file mapping')]);
        }
        const views: FileMappingState['views'] = [];
        for (const [base, { mapping, size, offset, access, writable }] of fileMappingViews) {
            views.push([base, ctx.ref(mapping, 'mapped file view'), size, offset, access, writable]);
        }
        return { names, views };
    }

    function restoreFileMappings(state: FileMappingState, ctx: RestoreContext): void {
        namedFileMappings.clear();
        fileMappingViews.clear();
        for (const [handle, ref] of state.names) {
            const mapping = ctx.object(ref) as FileMappingObject;
            namedFileMappings.set(mapping.name, { handle, mapping });
        }
        for (const [base, ref, size, offset, access, writable] of state.views) {
            const mapping = ctx.object(ref) as FileMappingObject;
            fileMappingViews.set(base, { mapping, size, offset, access, writable });
        }
    }

    // MapViewOfFile dwDesiredAccess flags
    const FILE_MAP_COPY = 0x0001;
    const FILE_MAP_WRITE = 0x0002;
    const FILE_MAP_ALL_ACCESS = 0xf001f;
    // PAGE protection flags that imply a writable mapping
    const PAGE_WRITE_MASK = 0x04 /*PAGE_READWRITE*/ | 0x08 /*PAGE_WRITECOPY*/ | 0x40 /*PAGE_EXECUTE_READWRITE*/ | 0x80 /*PAGE_EXECUTE_WRITECOPY*/;

    // Write a mapped view's current guest-memory contents back to its backing VFS
    // file at the mapped offset. No-op for anonymous (pagefile-backed), read-only,
    // or copy-on-write views.
    const flushMappedView = async (base: number, view: FileMappingView): Promise<void> => {
        const file = view.mapping.file;
        if (!view.writable || file === null) return;
        const data = Mem.readBytes(base, view.size);
        if (!data) return;
        const vfs = System.getInstance().fileSystem;
        // Write-back runs on its OWN cursor. FlushViewOfFile does not move the file
        // pointer, and a save/restore around these awaits cannot emulate that: the guest
        // may legitimately seek during the yield, and the restore then reverts its seek.
        const viewHandle = vfs.duplicateHandle(file, view.offset);
        let off = 0;
        while (off < data.length) {
            const chunk = data.subarray(off, Math.min(off + 256 * 1024, data.length));
            const written = await vfs.write(viewHandle, chunk);
            if (written <= 0) break;
            off += written;
        }
    };

    const writeUint16 = (addr: number, value: number): void => {
        Mem.writeBytes(addr, new Uint8Array([value & 0xff, (value >>> 8) & 0xff]));
    };

    const writeUint8 = (addr: number, value: number): void => {
        Mem.writeBytes(addr, new Uint8Array([value & 0xff]));
    };

    exports['GetStdHandle'] = (ctx, mem, args) => {
        const nStdHandle = args[0] | 0;
        Logger.verbose(LogCategory.KERNEL32, `GetStdHandle(${nStdHandle})`);

        switch (nStdHandle) {
            case STD_INPUT_HANDLE:
                return 0; // stdin
            case STD_OUTPUT_HANDLE:
                return 1; // stdout
            case STD_ERROR_HANDLE:
                return 2; // stderr
            default:
                return INVALID_HANDLE_VALUE;
        }
    };

    // BOOL CancelIo(HANDLE hFile)
    // Cancels all pending async I/O operations issued by the calling thread for hFile.
    // Socket operations and ReadFileEx can remain pending and must complete with
    // ERROR_OPERATION_ABORTED on their original completion path.
    exports['CancelIo'] = (ctx, mem, args) => {
        const hFile = args[0] >>> 0;
        const system = System.getInstance();
        const cancelled = system.process ? cancelWsaIo(system.process, hFile, 0, system.scheduler.getCurrentThreadId()) : null;
        if (cancelled !== null) {
            cancelSocketFileIo(system.process!, hFile, 0, system.scheduler.getCurrentThreadId());
            return 1;
        }

        // Pseudo-handles for standard streams — always OK.
        if (hFile === 0 || hFile === 1 || hFile === 2) {
            Logger.verbose(LogCategory.KERNEL32, `CancelIo(std=${hFile}) -> TRUE`);
            System.getInstance().scheduler.setLastError(0);
            return 1; // TRUE
        }

        const directory = system.resourceProvider.getDirectoryHandle(hFile);
        if (directory) {
            cancelDirectoryChanges(directory, 0, system.scheduler.getCurrentThreadId());
            return 1;
        }
        const fileHandle = system.resourceProvider.getFileHandle(hFile);
        if (!fileHandle) {
            Logger.warn(LogCategory.KERNEL32, `CancelIo(0x${hFile.toString(16)}) -> ERROR_INVALID_HANDLE`);
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return 0; // FALSE
        }

        if (system.process) cancelFileReadEx(system.process, hFile, 0, system.scheduler.getCurrentThreadId());
        System.getInstance().scheduler.setLastError(0);
        return 1; // TRUE
    };

    // BOOL CancelIoEx(HANDLE hFile, LPOVERLAPPED lpOverlapped)
    // Unlike CancelIo, finding nothing to cancel is a failure: ERROR_NOT_FOUND.
    // lpOverlapped selects one operation; NULL cancels every issuing thread's I/O.
    exports['CancelIoEx'] = (_ctx, _mem, args) => {
        const hFile = args[0] >>> 0;
        const system = System.getInstance(), sched = system.scheduler;
        const socketCancelled = system.process ? cancelWsaIo(system.process, hFile, args[1] >>> 0) : null;
        const cancelled = socketCancelled === null ? null : socketCancelled + cancelSocketFileIo(system.process!, hFile, args[1] >>> 0);
        if (cancelled !== null) {
            if (!cancelled) sched.setLastError(ERROR_NOT_FOUND);
            return { value: cancelled ? 1 : 0, stackCleanup: 8 };
        }
        const directory = system.resourceProvider.getDirectoryHandle(hFile);
        if (directory) {
            const directoryCancelled = cancelDirectoryChanges(directory, args[1] >>> 0);
            if (!directoryCancelled) sched.setLastError(ERROR_NOT_FOUND);
            return { value: directoryCancelled ? 1 : 0, stackCleanup: 8 };
        }
        const isStd = hFile === 0 || hFile === 1 || hFile === 2;
        if (!isStd && !system.resourceProvider.getFileHandle(hFile)) {
            sched.setLastError(ERROR_INVALID_HANDLE);
            return { value: 0, stackCleanup: 8 };
        }
        const fileCancelled = system.process ? cancelFileReadEx(system.process, hFile, args[1] >>> 0) : 0;
        if (!fileCancelled) sched.setLastError(ERROR_NOT_FOUND);
        return { value: fileCancelled ? 1 : 0, stackCleanup: 8 };
    };

    exports['GetFileType'] = (ctx, mem, args) => {
        const hFile = args[0];
        const process = System.getInstance().process;
        if (process && hasWsaSocket(process, hFile)) return 3; // FILE_TYPE_PIPE
        Logger.verbose(LogCategory.KERNEL32, `GetFileType(0x${hFile.toString(16)})`);

        // FILE_TYPE_CHAR = 0x02 for console handles
        if (hFile >= 0 && hFile <= 2) {
            return 0x02; // FILE_TYPE_CHAR
        }

        // Check if this is a console device handle
        const resourceProvider = System.getInstance().resourceProvider;
        const fileHandle = resourceProvider.getFileHandle(hFile);
        if (fileHandle && isConsoleDeviceHandle(fileHandle)) {
            return 0x02; // FILE_TYPE_CHAR
        }

        if (fileHandle || resourceProvider.getDirectoryHandle(hFile)) return 0x01; // FILE_TYPE_DISK
        System.getInstance().scheduler.setLastError(6); // ERROR_INVALID_HANDLE
        return 0; // FILE_TYPE_UNKNOWN
    };

    registerFileIoCommExports(exports);
    registerFileIoConsoleExports(exports);
    Object.assign(exports, exports32<FileGuest32>({
        ...FILE_NAME_EXPORTS, ...DIRECTORY_EXPORTS, ...FILE_ATTRIBUTE_EXPORTS, ...FIND_EXPORTS, ...FILE_MOVE_EXPORTS, ...CREATE_FILE_EXPORTS, ...OPEN_FILE_EXPORTS,
    }, fileGuest32));
    registerFileIoVolumeExports(exports);
    registerFileIoPathExports(exports);
    registerFileIoChangeExports(exports);

    function createFileMapping(name: string, args: ArrayLike<number>): number {
        const system = System.getInstance();
        const { resourceProvider, scheduler, fileSystem } = system;
        const existing = namedFileMappings.get(name);
        if (existing) {
            if (mappingIsLive(existing.mapping)) {
                const handle = resourceProvider.registerKernelObject(existing.mapping);
                if (handle) existing.handle = handle;
                scheduler.setLastError(handle ? ERROR_ALREADY_EXISTS : ERROR_NO_SYSTEM_RESOURCES);
                return handle;
            }
            namedFileMappings.delete(name);
        }

        const hFile = args[0] >>> 0;
        const protect = args[2] >>> 0;
        let size = (args[3] >>> 0) * 0x100000000 + (args[4] >>> 0);
        let file: VfsFileHandle | null = null;
        if (hFile !== (INVALID_HANDLE_VALUE >>> 0) && hFile !== 0) {
            const fileObj = resourceProvider.getFileHandle(hFile);
            if (!fileObj || isConsoleDeviceHandle(fileObj)) {
                scheduler.setLastError(ERROR_INVALID_HANDLE);
                return 0;
            }
            file = fileSystem.duplicateHandle((fileObj as FileObject).vfsHandle, 0);
            if (size === 0) size = fileSystem.getFileSize(file.path);
        }

        const mapping: FileMappingObject = { kind: 'file_mapping', size: size || 0x1000, file, protect, name };
        const handle = resourceProvider.registerKernelObject(mapping);
        if (name && handle) namedFileMappings.set(name, { handle, mapping });
        scheduler.setLastError(handle ? 0 : ERROR_NO_SYSTEM_RESOURCES);
        return handle;
    }

    function openFileMapping(name: string): number {
        const { resourceProvider, scheduler } = System.getInstance();
        const existing = namedFileMappings.get(name);
        if (!existing || !mappingIsLive(existing.mapping)) {
            namedFileMappings.delete(name);
            scheduler.setLastError(ERROR_FILE_NOT_FOUND);
            return 0;
        }
        const handle = resourceProvider.registerKernelObject(existing.mapping);
        if (!handle) scheduler.setLastError(ERROR_NO_SYSTEM_RESOURCES);
        return handle;
    }

    exports['CreateFileMappingA'] = (ctx, mem, args) => createFileMapping(args[5] ? readStringA(mem, args[5]) : '', args);
    exports['CreateFileMappingW'] = (ctx, mem, args) => createFileMapping(args[5] ? readStringW(mem, args[5]) : '', args);
    exports['OpenFileMappingA'] = (ctx, mem, args) => openFileMapping(args[2] ? readStringA(mem, args[2]) : '');
    exports['OpenFileMappingW'] = (ctx, mem, args) => openFileMapping(args[2] ? readStringW(mem, args[2]) : '');

    exports['MapViewOfFile'] = async (ctx, mem, args) => {
        const hFileMappingObject = args[0];
        const dwDesiredAccess = args[1] >>> 0;
        const dwFileOffsetHigh = args[2] >>> 0;
        const dwFileOffsetLow = args[3] >>> 0;
        const dwNumberOfBytesToMap = args[4] >>> 0;

        const mapping = System.getInstance().resourceProvider.getKernelObject(hFileMappingObject) as FileMappingObject | null;
        if (!mapping || mapping.kind !== 'file_mapping') {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return 0;
        }

        const offset = dwFileOffsetHigh * 0x100000000 + dwFileOffsetLow;
        const size = dwNumberOfBytesToMap === 0 ? Math.max(0, mapping.size - offset) : dwNumberOfBytesToMap;
        if (size <= 0) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        const process = System.getInstance().process;
        if (!process) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return 0;
        }

        let base = 0;
        try {
            base = process.memory.alloc(size);
        } catch (e) {
            Logger.error(LogCategory.KERNEL32, `MapViewOfFile alloc failed: ${e}`);
            System.getInstance().scheduler.setLastError(ERROR_NOACCESS);
            return 0;
        }

        const zeroChunk = new Uint8Array(64 * 1024);
        for (let wrote = 0; wrote < size; wrote += zeroChunk.length) {
            const chunkSize = Math.min(zeroChunk.length, size - wrote);
            Mem.writeBytes(base + wrote, zeroChunk.subarray(0, chunkSize));
        }

        if (mapping.file !== null) {
            {
                const vfs = System.getInstance().fileSystem;
                // Populating the view runs on its OWN cursor: MapViewOfFile does not touch
                // the file pointer at all, and save/restore around these awaits would clobber
                // any seek the guest performs during the yield.
                const viewHandle = vfs.duplicateHandle(mapping.file, offset);

                const chunkSize = 256 * 1024;
                let remaining = size;
                let dest = base;

                while (remaining > 0) {
                    const toRead = Math.min(chunkSize, remaining);
                    const data = await vfs.read(viewHandle, toRead);
                    if (data.length === 0) break;
                    Mem.writeBytes(dest, data);
                    dest += data.length;
                    remaining -= data.length;
                }
            }
        }

        // A file-backed view is dirty-tracked for write-back only when both the
        // mapping protection and the view access request write (and it is not a
        // copy-on-write view, whose writes must NOT reach the file).
        const mappingWritable = (mapping.protect & PAGE_WRITE_MASK) !== 0;
        const accessWrite = (dwDesiredAccess & FILE_MAP_WRITE) !== 0;
        const isCopy = (dwDesiredAccess & FILE_MAP_COPY) !== 0 && (dwDesiredAccess & FILE_MAP_ALL_ACCESS) !== FILE_MAP_ALL_ACCESS;
        const writable = mapping.file !== null && mappingWritable && accessWrite && !isCopy;

        fileMappingViews.set(base, { mapping, size, offset, access: dwDesiredAccess, writable });
        return base;
    };

    exports['UnmapViewOfFile'] = (ctx, mem, args) => {
        const lpBaseAddress = args[0];
        const view = fileMappingViews.get(lpBaseAddress);
        if (!view) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        return (async (): Promise<ThunkResult> => {
            // Persist dirty bytes back to the backing file BEFORE freeing the view
            // memory (flushMappedView reads the guest pages at lpBaseAddress).
            await flushMappedView(lpBaseAddress, view);
            const process = System.getInstance().process;
            if (process) {
                process.memory.free(lpBaseAddress);
            }
            fileMappingViews.delete(lpBaseAddress);
            forgetUnusedMapping(view.mapping);
            return { value: 1, stackCleanup: 4 };
        })();
    };

    // BOOL FlushViewOfFile(LPCVOID lpBaseAddress, SIZE_T dwNumberOfBytesToFlush)
    exports['FlushViewOfFile'] = (ctx, mem, args) => {
        const lpBaseAddress = args[0] >>> 0;
        const dwNumberOfBytesToFlush = args[1] >>> 0;
        const view = fileMappingViews.get(lpBaseAddress);
        if (!view) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        // dwNumberOfBytesToFlush == 0 means "flush from base to end of view".
        const flushSize = dwNumberOfBytesToFlush === 0 ? view.size : Math.min(dwNumberOfBytesToFlush, view.size);
        return (async (): Promise<ThunkResult> => {
            await flushMappedView(lpBaseAddress, { ...view, size: flushSize });
            return { value: 1, stackCleanup: 8 };
        })();
    };

    // MapViewOfFileEx — same as MapViewOfFile but with lpBaseAddress hint (arg[5]), which we ignore
    exports['MapViewOfFileEx'] = (ctx, mem, args) => {
        // Forward to MapViewOfFile (ignoring the base address hint)
        return exports['MapViewOfFile']!(ctx, mem, args) as Promise<number>;
    };

    installReadFileEx(exports);

    exports['ReadFile'] = (ctx, mem, args) => {
        const socketResult = trySocketFileIo('read', args);
        if (socketResult !== null) return socketResult;
        const hFile = args[0];
        const lpBuffer = args[1];
        const nNumberOfBytesToRead = (args[2] >>> 0) as number;
        const lpNumberOfBytesRead = args[3] >>> 0;
        const lpOverlapped = args[4];
        if (lpNumberOfBytesRead) {
            if (!System.getInstance().process?.addressSpace.validateRange(lpNumberOfBytesRead, 4, 'w')) {
                System.getInstance().scheduler.setLastError(998); // ERROR_NOACCESS
                return 0;
            }
            Mem.writeUint32(lpNumberOfBytesRead, 0);
        }

        const espEntry = ctx.esp;
        const eipEntry = ctx.eip;
        const retSlot = espEntry;

        const STACK_LO = 0x00080000;
        const STACK_HI = 0x00100000;
        const isStackPtr = (p: number) => p >= STACK_LO && p < STACK_HI;
        const rangesOverlap = (a0: number, a1: number, b0: number, b1: number) => a0 < b1 && b0 < a1;
        const fmtPtr = (x: number) => "0x" + (x >>> 0).toString(16);

        const bufInStack = isStackPtr(lpBuffer);
        const retInBuf = rangesOverlap(lpBuffer, (lpBuffer + nNumberOfBytesToRead) >>> 0, retSlot, (retSlot + 4) >>> 0);

        // Watch return slot and args (24 bytes total: ret addr + 5 args)
        const watchHandle = Mem.pushWriteWatchRange(espEntry, (espEntry + 24) >>> 0, `ReadFile[h=0x${hFile.toString(16)},buf=0x${lpBuffer.toString(16)}]`);

        if (bufInStack) {
            Logger.verbose(LogCategory.KERNEL32, `[ReadFile] stack buffer! buf=${fmtPtr(lpBuffer)} size=${nNumberOfBytesToRead} retSlot=${fmtPtr(retSlot)} retInBuf=${retInBuf}`);
        }

        // Parse OVERLAPPED structure if provided
        let overlappedOffset = -1;  // file offset from OVERLAPPED, -1 = use current position
        let overlappedHEvent = 0;
        if (lpOverlapped && lpOverlapped + 20 <= mem.length) {
            const ovView = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            overlappedOffset = ovView.getUint32(lpOverlapped + 8, true);  // Offset (low 32 bits)
            // OffsetHigh at +12 ignored (files > 4GB not supported)
            overlappedHEvent = ovView.getUint32(lpOverlapped + 16, true);  // hEvent
            Logger.log(LogCategory.KERNEL32,
                `ReadFile OVERLAPPED: h=0x${hFile.toString(16)} offset=${overlappedOffset}, hEvent=0x${overlappedHEvent.toString(16)}`);
        }

        Logger.verbose(LogCategory.KERNEL32,
            `ReadFile(h=0x${hFile.toString(16)}, buf=${fmtPtr(lpBuffer)}, size=${nNumberOfBytesToRead}, bytesReadPtr=${fmtPtr(lpNumberOfBytesRead)})`);

        /** Signal overlapped completion: write Internal/InternalHigh fields and SetEvent. */
        /** Returns true when the read failed at end of file (overlapped form only). */
        const signalOverlapped = (bytesRead: number): boolean => {
            const atEof = bytesRead === 0 && nNumberOfBytesToRead > 0;
            const fast = fileHandle instanceof FileObject && fileHandle.fastIo;
            if (fileHandle instanceof FileObject) noteIo(fileHandle, hFile, atEof ? 'eof' : 'ok', overlappedHEvent !== 0);
            if (!lpOverlapped || lpOverlapped + 20 > mem.length) return false;
            const freshMem = Mem.getView() || mem;
            const ovView = new DataView(freshMem.buffer, freshMem.byteOffset, freshMem.byteLength);
            if (atEof) {
                // kernel32 ReadFile (ReactOS kernel32/client/file/rw.c) stores STATUS_PENDING in Internal before
                // NtReadFile and fails STATUS_END_OF_FILE with ERROR_HANDLE_EOF; only fast I/O writes the IOSB back.
                ovView.setUint32(lpOverlapped, fast ? STATUS_END_OF_FILE : STATUS_PENDING, true);
                if (fast) {
                    ovView.setUint32(lpOverlapped + 4, 0, true);
                    if (overlappedHEvent) System.getInstance().scheduler.setEvent(overlappedHEvent);
                }
                System.getInstance().scheduler.setLastError(ERROR_HANDLE_EOF);
                return true;
            }
            ovView.setUint32(lpOverlapped, 0, true);            // Internal = STATUS_SUCCESS (0)
            ovView.setUint32(lpOverlapped + 4, bytesRead, true); // InternalHigh = bytes transferred
            if (overlappedHEvent) {
                System.getInstance().scheduler.setEvent(overlappedHEvent);
            }
            // A handle bound to a completion port also gets a packet: that, not the
            // event, is what an I/O worker pool is waiting on.
            postFileIoCompletion(hFile, bytesRead, lpOverlapped);
            return false;
        };

        const cleanup = () => {
            Mem.popWriteWatchRange(watchHandle);
        };

        // Handle standard file handles (stdin/stdout/stderr)
        if (hFile === 0 || hFile === 1 || hFile === 2) {
            if (hFile === 0) {
                if (lpNumberOfBytesRead) {
                    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                    view.setUint32(lpNumberOfBytesRead, 0, true);
                }
                cleanup();
                return 1;
            }
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            cleanup();
            return 0;
        }

        const resourceProvider = System.getInstance().resourceProvider;
        const fileHandle = resourceProvider.getFileHandle(hFile);

        if (!fileHandle) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            cleanup();
            return 0;
        }

        const vfs = System.getInstance().fileSystem;
        // Seek to overlapped offset if specified
        if (overlappedOffset >= 0 && !isConsoleDeviceHandle(fileHandle)) {
            vfs.setPosition((fileHandle as FileObject).vfsHandle, overlappedOffset, 0);
        }

        // Fast path: try sync read first
        if (!isConsoleDeviceHandle(fileHandle) && lpBuffer + nNumberOfBytesToRead <= mem.length) {
            const bytesReadSync = vfs.readIntoSync((fileHandle as FileObject).vfsHandle, mem, lpBuffer, nNumberOfBytesToRead, "park-preferred");
            if (bytesReadSync !== null) {
                if (lpNumberOfBytesRead) {
                    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                    view.setUint32(lpNumberOfBytesRead, bytesReadSync, true);
                }
                const vfsHandle = (fileHandle as FileObject).vfsHandle;
                noteReadFileThread(hFile, vfsHandle?.path ?? "?");
                if (vfsHandle?.path.toLowerCase().endsWith("casa.mmp")) {
                    Logger.log(LogCategory.KERNEL32, 
                        `ReadFile casa.mmp: h=0x${hFile.toString(16)} buf=0x${lpBuffer.toString(16)} ` +
                        `size=${nNumberOfBytesToRead} read=${bytesReadSync} pos=${vfsHandle.position - bytesReadSync}`);
                }
                if (!readFileFirstLogged.has(hFile)) {
                    readFileFirstLogged.add(hFile);
                    Logger.log(LogCategory.KERNEL32,
                        `ReadFile first: h=0x${hFile.toString(16)} file="${vfsHandle?.path ?? '?'}" read=${bytesReadSync}/${nNumberOfBytesToRead} pos=${vfsHandle.position - bytesReadSync}`);
                } else {
                    Logger.verbose(LogCategory.KERNEL32,
                        `ReadFile OK (fastSync): h=0x${hFile.toString(16)} read=${bytesReadSync}/${nNumberOfBytesToRead}`);
                }
                if (vfsHandle && isCapsDatPath(vfsHandle.path)) {
                    const readPos = vfsHandle.position - bytesReadSync;
                    if (readPos === 0 && bytesReadSync >= 4) {
                        logCapsDatDwords("read", mem, lpBuffer, Math.min(16, bytesReadSync));
                    }
                }
                if (vfsHandle && isTxdImgPath(vfsHandle.path) && bytesReadSync < nNumberOfBytesToRead) {
                    Logger.warn(LogCategory.KERNEL32,
                        `txd.img short read: wanted=${nNumberOfBytesToRead} got=${bytesReadSync} ` +
                        `pos=${vfsHandle.position - bytesReadSync} (corrupt cache / partial overlay?)`);
                }
                // BottleShip diag: any short sync read on a package/code file — a short read of a .u/.unr
                // truncates the linker's export load (→ a class resolves NULL → "Empty class"). XIII dies
                // on `engine.InteractionMaster`; this catches whether reading engine.u (etc.) short-reads.
                if (vfsHandle && bytesReadSync < nNumberOfBytesToRead && /\.(u|unr|uax|utx|usx|ukx)$/i.test(vfsHandle.path)) {
                    Logger.warn(LogCategory.KERNEL32,
                        `[SHORTREAD] ${vfsHandle.path}: wanted=${nNumberOfBytesToRead} got=${bytesReadSync} ` +
                        `pos=${vfsHandle.position - bytesReadSync}`);
                }
                // A short read that the guest does not check leaves its buffer holding whatever
                // was there before — the header it then parses is stale stack/heap bytes. The
                // per-extension probes above cover only known formats, so this one covers any
                // file, rate-limited.
                if (vfsHandle && bytesReadSync < nNumberOfBytesToRead && shortReadLogCount < 40) {
                    shortReadLogCount++;
                    Logger.warn(LogCategory.KERNEL32,
                        `[SHORTREAD] ${vfsHandle.path}: wanted=${nNumberOfBytesToRead} got=${bytesReadSync} ` +
                        `pos=${vfsHandle.position - bytesReadSync} size=${vfs.getFileSize(vfsHandle.path)}`);
                }
                if (vfsHandle) {
                    if (LARGE_IO_TRACE_ENABLED) traceLargeRead(
                        'ReadFile',
                        vfsHandle.path,
                        hFile,
                        vfsHandle.position - bytesReadSync,
                        nNumberOfBytesToRead,
                        bytesReadSync,
                    );
                }
                System.getInstance().scheduler.setLastError(0);
                const failedSync = signalOverlapped(bytesReadSync);
                cleanup();
                return failedSync ? 0 : 1;
            }
        }

        const syncData = isConsoleDeviceHandle(fileHandle) ? fileHandle.readSync(nNumberOfBytesToRead) : vfs.readSync((fileHandle as FileObject).vfsHandle, nNumberOfBytesToRead, "park-preferred");
        if (syncData !== null) {
            if (lpBuffer > mem.length || lpBuffer < 0) {
                const sched = System.getInstance().scheduler;
                const tid = sched.getCurrentThread()?.id ?? '?';
                Logger.error(LogCategory.KERNEL32,
                    `ReadFile CORRUPT lpBuffer=0x${(lpBuffer >>> 0).toString(16)} ` +
                    `memLen=0x${mem.length.toString(16)} size=${syncData.length} ` +
                    `hFile=0x${hFile.toString(16)} thread=${tid} ` +
                    `ESP=0x${ctx.esp.toString(16)} EBP=0x${ctx.ebp.toString(16)} ` +
                    `stack=[${Array.from({length: 8}, (_, i) => '0x' + (args[i] ?? 0).toString(16)).join(',')}]`);
            }
            const writeLen = MemoryGuard.writeBytes(mem, lpBuffer, syncData, "ReadFile");
            if (lpNumberOfBytesRead) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setUint32(lpNumberOfBytesRead, writeLen, true);
            }
            {
                const vfsHandle = (fileHandle as FileObject).vfsHandle;
                if (LARGE_IO_TRACE_ENABLED) traceLargeRead(
                    'ReadFile',
                    vfsHandle.path,
                    hFile,
                    vfsHandle.position - writeLen,
                    nNumberOfBytesToRead,
                    writeLen,
                );
            }
            Logger.verbose(LogCategory.KERNEL32,
                `ReadFile OK (sync): h=0x${hFile.toString(16)} read=${writeLen}/${nNumberOfBytesToRead}`);
            System.getInstance().scheduler.setLastError(0);
            const failedSync = signalOverlapped(writeLen);
            cleanup();
            return failedSync ? 0 : 1;
        }

        const { vfsHandle } = fileHandle as FileObject;
        const capturedLpNumberOfBytesRead = lpNumberOfBytesRead;

        return (async (): Promise<ThunkResult> => {
            try {
                // H1 Stack Watch: set a long-lived watch for the async period
                const asyncWatchHandle = Mem.pushWriteWatchRange(espEntry, (espEntry + 24) >>> 0, `ReadFileAsync[h=0x${hFile.toString(16)}]`);

                const freshMem = Mem.getView();
                if (!freshMem || freshMem.byteLength === 0) {
                    cleanup();
                    Mem.popWriteWatchRange(asyncWatchHandle);
                    return { value: 0, stackCleanup: 20 };
                }
                const bytesRead = await vfs.readInto(vfsHandle, currentView, lpBuffer, nNumberOfBytesToRead);

                if (LARGE_IO_TRACE_ENABLED) traceLargeRead(
                    'ReadFile',
                    vfsHandle.path,
                    hFile,
                    vfsHandle.position - bytesRead,
                    nNumberOfBytesToRead,
                    bytesRead,
                );

                System.getInstance().scheduler.setLastError(0);
                const failedAsync = signalOverlapped(bytesRead);

                cleanup();
                Mem.popWriteWatchRange(asyncWatchHandle);
                if (failedAsync) return { value: 0, stackCleanup: 20 };

                // Use deferred writes - they're applied in _restoreAsyncContext BEFORE simulating RET
                // This ensures writes happen when ESP is still at original position
                if (capturedLpNumberOfBytesRead) {
                    return { value: 1, deferredWrites: [{ address: capturedLpNumberOfBytesRead, value: bytesRead, size: 4 }], stackCleanup: 20 };
                }
                return { value: 1, stackCleanup: 20 };
            } catch (e) {
                cleanup();
                // A FALSE with a STALE last error is a wrong answer the caller cannot
                // detect: a leftover ERROR_IO_PENDING reads as "overlapped, wait for it"
                // and the guest waits for a completion this failure will never post.
                Logger.error(LogCategory.KERNEL32, `ReadFile async failed: h=0x${hFile.toString(16)} ${e}`);
                System.getInstance().scheduler.setLastError(ERROR_IO_DEVICE);
                return { value: 0, stackCleanup: 20 };
            }
        })();
    };

    exports['WriteFile'] = (ctx, mem, args) => {
        const socketResult = trySocketFileIo('write', args);
        if (socketResult !== null) return socketResult;
        const perfStart = performance.now();
        const hFile = args[0];
        const lpBuffer = args[1];
        const nNumberOfBytesToWrite = args[2];
        const lpNumberOfBytesWritten = args[3] >>> 0;
        const lpOverlapped = args[4];
        if (lpNumberOfBytesWritten) {
            if (!System.getInstance().process?.addressSpace.validateRange(lpNumberOfBytesWritten, 4, 'w')) {
                System.getInstance().scheduler.setLastError(998); // ERROR_NOACCESS
                return 0;
            }
            Mem.writeUint32(lpNumberOfBytesWritten, 0);
        }

        /**
         * Complete an overlapped write the way the OS does: the OVERLAPPED's status
         * fields, then its event, then a packet on the completion port the handle is
         * bound to. Leaving this out is invisible while GetQueuedCompletionStatus
         * merely polls, and a deadlock once it properly blocks: a save hangs with the
         * whole thread pool parked on a packet that never comes.
         */
        const completeOverlappedWrite = (bytesWritten: number): void => {
            if (fileHandle instanceof FileObject) {
                const userEvent = lpOverlapped ? (Mem.readUint32(lpOverlapped + 16) ?? 0) !== 0 : false;
                noteIo(fileHandle, hFile, 'ok', userEvent);
            }
            if (!lpOverlapped) return;
            const freshMem = Mem.getView();
            if (!freshMem || lpOverlapped + 20 > freshMem.length) return;
            const ovView = new DataView(freshMem.buffer, freshMem.byteOffset, freshMem.byteLength);
            ovView.setUint32(lpOverlapped, 0, true);                 // Internal = STATUS_SUCCESS
            ovView.setUint32(lpOverlapped + 4, bytesWritten, true);  // InternalHigh = bytes transferred
            const hEvent = ovView.getUint32(lpOverlapped + 16, true) >>> 0;
            if (hEvent) System.getInstance().scheduler.setEvent(hEvent);
            postFileIoCompletion(hFile, bytesWritten, lpOverlapped);
        };

        // Handle standard file handles (stdin/stdout/stderr) - synchronous
        if (hFile === 1 || hFile === 2) {
            // stdout/stderr from guest process.
            // Use logger (not console.error) to avoid misleading JS stack traces.
            const data = mem.slice(lpBuffer, lpBuffer + nNumberOfBytesToWrite);
            const text = getCodePageDecoder(EmulatorConfig.getInstance().ansiCodePage).decode(data).replace(/\r?\n$/, '');
            const stream = hFile === 2 ? 'STDERR' : 'STDOUT';
            const message = `[GUEST ${stream}] ${text}`;
            if (hFile === 2) {
                Logger.warn(LogCategory.SYSTEM, message);
            } else {
                Logger.log(LogCategory.SYSTEM, message);
            }
            if (lpNumberOfBytesWritten) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setUint32(lpNumberOfBytesWritten, nNumberOfBytesToWrite, true);
            }
            return 1; // TRUE
        }
        if (hFile === 0) {
            // stdin - cannot write to
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return 0; // FALSE
        }

        const resourceProvider = System.getInstance().resourceProvider;
        const fileHandle = resourceProvider.getFileHandle(hFile);

        if (!fileHandle) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return 0; // FALSE
        }

        // Check if this is a console device handle - synchronous path
        if (isConsoleDeviceHandle(fileHandle)) {
            // Console devices buffer internally, use fire-and-forget async
            const data = mem.slice(lpBuffer, lpBuffer + nNumberOfBytesToWrite);
            fileHandle.write(data).catch(error => {
                Logger.error(LogCategory.KERNEL32, `WriteFile failed for console device: ${error}`);
            });
            // Return immediately - write is buffered
            if (lpNumberOfBytesWritten) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setUint32(lpNumberOfBytesWritten, nNumberOfBytesToWrite, true);
            }
            return 1; // TRUE
        }

        // Regular file handle - get filename for logging
        const vfsHandle = (fileHandle as FileObject).vfsHandle;
        const filename = vfsHandle.path || "";

        if (filename.toLowerCase().endsWith('.bmp')) {
            Logger.log(LogCategory.KERNEL32, `WriteFile BMP: "${filename}" (0x${hFile.toString(16)}), ${nNumberOfBytesToWrite} bytes`);
        } else if (filename.toLowerCase().endsWith('.ini')) {
            Logger.log(LogCategory.KERNEL32, `WriteFile INI: "${filename}" (0x${hFile.toString(16)}), ${nNumberOfBytesToWrite} bytes, pos=${vfsHandle.position}`);
        } else if (isCapsDatPath(filename) && nNumberOfBytesToWrite >= 4) {
            logCapsDatDwords("write", mem, lpBuffer, Math.min(16, nNumberOfBytesToWrite));
        } else {
            Logger.verbose(LogCategory.KERNEL32, `WriteFile(0x${hFile.toString(16)}, ${nNumberOfBytesToWrite} bytes)`);
        }

        logGuestWriteContent(filename, mem, lpBuffer, nNumberOfBytesToWrite);

        const capturedLpNumberOfBytesWritten = lpNumberOfBytesWritten;
        const data = mem.slice(lpBuffer, lpBuffer + nNumberOfBytesToWrite);

        // Synchronous fast path — the write-side mirror of ReadFile's readFileSyncVia.
        // On real Win32, WriteFile to a non-overlapped buffered handle returns immediately
        // (a copy into the cache manager); persistence is lazy. Routing every write through
        // an async thunk instead parks the guest main thread (~1ms/call). Games that rewrite
        // a file in a tight loop — e.g. HTMLayout UIs that rewrite C:\nbsoth.html in dozens
        // of tiny WriteFiles per frame — then monopolize the main thread, starving other
        // work that runs on it, including the DirectSound streaming-buffer refill pump →
        // audible stutter. vfs.writeSync buffers to the overlay (read-after-write stays
        // correct via the authoritative contentCache) and defers OPFS to the lazy flush.
        // It returns <0 only when it cannot complete synchronously (overlay not ready), in
        // which case we fall through to the async path below.
        const vfs = System.getInstance().fileSystem;
        const syncWritten = vfs.writeSync(vfsHandle, data);
        if (syncWritten >= 0) {
            if (capturedLpNumberOfBytesWritten) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setUint32(capturedLpNumberOfBytesWritten, syncWritten, true);
            }
            completeOverlappedWrite(syncWritten);
            return 1; // TRUE — stdcall cleanup applied from the registered WriteFile signature
        }

        // Async path for file writes (sync fast path unavailable)
        return (async (): Promise<ThunkResult> => {
            try {
                const writeStart = performance.now();
                const bytesWritten = await vfs.write(vfsHandle, data);
                const writeTime = performance.now() - writeStart;
                const totalTime = performance.now() - perfStart;

                // Log slow operations (>1ms) to help diagnose v86 blocking
                if (writeTime > 1 || totalTime > 1) {
                    Logger.verbose(LogCategory.KERNEL32,
                        `WriteFile slow: "${filename}" write=${writeTime.toFixed(2)}ms total=${totalTime.toFixed(2)}ms size=${nNumberOfBytesToWrite} bytes`
                    );
                }

                // Use deferred writes - they're applied in _restoreAsyncContext BEFORE simulating RET
                // This ensures writes happen when ESP is still at original position
                completeOverlappedWrite(bytesWritten);
                if (capturedLpNumberOfBytesWritten) {
                    return {
                        value: 1,
                        deferredWrites: [{
                            address: capturedLpNumberOfBytesWritten,
                            value: bytesWritten,
                            size: 4
                        }],
                        stackCleanup: 20
                    };
                }

                return { value: 1, stackCleanup: 20 };
            } catch (error) {
                Logger.error(LogCategory.KERNEL32, `WriteFile failed: ${error}`);
                // Same reason as ReadFile's catch: never return FALSE on a stale error.
                System.getInstance().scheduler.setLastError(ERROR_IO_DEVICE);
                return { value: 0, stackCleanup: 20 }; // FALSE
            }
        })();
    };

    // _lread - old file read wrapper.
    exports['_lread'] = (ctx, mem, args) => {
        const hFile = args[0];
        const lpBuffer = args[1];
        const uBytes = args[2] >>> 0;

        if (!lpBuffer || lpBuffer + uBytes > mem.length) {
            System.getInstance().scheduler.setLastError(ERROR_NOACCESS);
            return HFILE_ERROR;
        }

        const fileHandle = System.getInstance().resourceProvider.getFileHandle(hFile);
        if (!fileHandle) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return HFILE_ERROR;
        }

        try {
            const { vfsHandle } = fileHandle as FileObject, vfs = System.getInstance().fileSystem;
            const bytesRead = vfs.readIntoSync(vfsHandle, mem, lpBuffer, uBytes, "park-preferred");
            if (bytesRead === null) {
                return vfs.read(vfsHandle, uBytes).then(data => {
                    if (data.length > 0 && Mem.writeBytes(lpBuffer, data) !== data.length) {
                        System.getInstance().scheduler.setLastError(ERROR_NOACCESS);
                        return { value: HFILE_ERROR };
                    }
                    return { value: data.length };
                }).catch(() => {
                    System.getInstance().scheduler.setLastError(ERROR_IO_DEVICE);
                    return { value: HFILE_ERROR };
                });
            }
            return bytesRead;
        } catch {
            System.getInstance().scheduler.setLastError(ERROR_SEEK);
            return HFILE_ERROR;
        }
    };

    // _hread - the Win16 "huge" read; identical to _lread on Win32.
    exports['_hread'] = (ctx, mem, args) => exports['_lread']!(ctx, mem, args);

    // _hwrite - WriteFile returning the count (HFILE_ERROR on failure); a zero count is
    // SetEndOfFile at the cursor. Both results drop the callee's stdcall cleanup for ours.
    exports['_hwrite'] = (ctx, mem, args) => {
        const hFile = args[0];
        const lpBuffer = args[1];
        const count = args[2] >>> 0;
        const asHfile = (res: number | ThunkResult) => ((typeof res === 'number' ? res : res.value) ? count : HFILE_ERROR);
        const delegate = (r: ReturnType<ThunkImplementation>) =>
            r instanceof Promise ? r.then(res => ({ value: asHfile(res) })) : asHfile(r);

        if (count === 0) return delegate(exports['SetEndOfFile']!(ctx, mem, [hFile]));
        if (!lpBuffer || lpBuffer + count > mem.length) {
            System.getInstance().scheduler.setLastError(ERROR_NOACCESS);
            return HFILE_ERROR;
        }
        return delegate(exports['WriteFile']!(ctx, mem, [hFile, lpBuffer, count, 0, 0]));
    };

    // _lwrite - the UINT-count form of _hwrite.
    exports['_lwrite'] = (ctx, mem, args) => exports['_hwrite']!(ctx, mem, args);

    exports['CloseHandle'] = (ctx, mem, args) => {
        const hObject = args[0] >>> 0;

        Logger.verbose(LogCategory.KERNEL32, `CloseHandle(0x${hObject.toString(16)})`);
        const system = System.getInstance(), process = system.process;
        const socketTable = process && getWsaNativeSocketTable(process, hObject);
        if ((system.resourceProvider.getHandleAttributes(hObject)?.flags ?? 0) & 2) {
            system.scheduler.setLastError(6); // Protected HANDLE: no reference/binding/waiter side effects.
            return 0;
        }
        readFileFirstLogged.delete(hObject);
        if (socketTable) {
            // Closing the native descriptor neither loads Winsock nor imports an alias.
            // The actor releases only this owner's reference and notifies pending I/O.
            socketTable.nativeHandleView.closesocket(hObject);
            return 1;
        }
        // VFS bindings use the numeric handle. Socket bindings follow their shared
        // file object and are released when its last alias in this process closes.
        dissociateIoCompletionHandle(hObject);
        const resourceProvider = system.resourceProvider;
        const resource = resourceProvider.getResource(hObject);

        if (!resource) {
            system.scheduler.setLastError(6); // ERROR_INVALID_HANDLE
            return 0; // FALSE
        }

        try {
            switch (resource.type) {
                case 'file_handle': {
                    const process = System.getInstance().process;
                    if (process) cancelFileReadEx(process, hObject);
                    const file = resourceProvider.unregisterFileHandle(hObject)!;
                    if (resourceProvider.hasKernelObjectReference(file)) break; // DuplicateHandle made another handle of it
                    if (file instanceof FileObject) {
                        const deletion = closeFile(fileGuest32, file);
                        if (deletion) return deletion.then<number>(() => 1);
                    } else if (isConsoleDeviceHandle(file)) file.close();
                    else closeDirectoryHandle(file);
                    break;
                }
                case 'kernel_object': {
                    // Named sync objects (mutex/event/semaphore) persist while >=1 open
                    // handle references them. Decrement the named-object refcount; only
                    // destroy the underlying kernel object when the LAST reference closes,
                    // so a later Open* correctly fails and a later Create* makes a fresh
                    // object (faithful Windows named-object lifetime). 'not-named' handles
                    // (and the final 'destroyed' reference) fall through to normal teardown.
                    const namedResult = namedObjects.releaseByHandle(hObject);
                    if (namedResult === 'still-open') {
                        Logger.verbose(LogCategory.KERNEL32,
                            `CloseHandle(0x${hObject.toString(16)}): named object still referenced — kept alive`);
                        break;
                    }
                    const kernelObj = resourceProvider.getKernelObject(hObject);
                    if (kernelObj?.kind === 'iocp' && resourceProvider.kernelObjectReferenceCount(kernelObj) === 1) {
                        // Waiters belong to the port object, and another alias can still
                        // receive packets after this HANDLE closes. Abandon only the last.
                        abandonIoCompletionWaiters(hObject);
                    }
                    if (kernelObj?.kind === 'event') {
                        hypercallDataManager.unregisterEventMirror(hObject);
                    } else if (kernelObj?.kind === 'mutex') {
                        hypercallDataManager.unregisterMutexMirror(hObject);
                    } else if (kernelObj?.kind === 'thread') {
                        hypercallDataManager.forgetThreadSuspendCount(hObject);
                    }
                    resourceProvider.unregisterKernelObject(hObject);
                    if (kernelObj?.kind === 'file_mapping') forgetUnusedMapping(kernelObj);
                    else if (kernelObj?.kind === 'toolhelp_snapshot') forgetClosedToolhelpSnapshot(kernelObj);
                    break;
                }
                default:
                    Logger.warn(LogCategory.KERNEL32, `CloseHandle: unhandled resource type ${resource.type}`);
                    return 0;
            }

            return 1; // TRUE
        } catch (error) {
            Logger.error(LogCategory.KERNEL32, `CloseHandle failed: ${error}`);
            return 0; // FALSE
        }
    };

    // _lclose - old file close wrapper.
    exports['_lclose'] = (ctx, mem, args) => {
        const closed = exports['CloseHandle']!(ctx, mem, args) as number | Promise<number>;
        const answer = (done: number) => done ? 0 : HFILE_ERROR;
        return typeof closed === 'number' ? answer(closed) : closed.then<number>(answer);
    };

    // BOOL LockFile(HANDLE hFile, DWORD dwFileOffsetLow, DWORD dwFileOffsetHigh,
    //   DWORD nNumberOfBytesToLockLow, DWORD nNumberOfBytesToLockHigh)
    // No file locking in emulator — always succeed
    exports['LockFile'] = (ctx, mem, args) => {
        Logger.verbose(LogCategory.KERNEL32, `LockFile(0x${args[0].toString(16)}) -> stub`);
        return 1; // TRUE
    };

    // BOOL UnlockFile(HANDLE hFile, DWORD dwFileOffsetLow, DWORD dwFileOffsetHigh,
    //   DWORD nNumberOfBytesToUnlockLow, DWORD nNumberOfBytesToUnlockHigh)
    exports['UnlockFile'] = (ctx, mem, args) => {
        Logger.verbose(LogCategory.KERNEL32, `UnlockFile(0x${args[0].toString(16)}) -> stub`);
        return 1; // TRUE
    };

    // BOOL LockFileEx(HANDLE hFile, DWORD dwFlags, DWORD dwReserved,
    //   DWORD nNumberOfBytesToLockLow, DWORD nNumberOfBytesToLockHigh, LPOVERLAPPED lpOverlapped)
    // One guest process owns the whole VFS, so a byte-range lock is never contended and
    // always grants immediately — including LOCKFILE_FAIL_IMMEDIATELY, which only matters
    // to a caller that would otherwise block. lpOverlapped carries the offset and is
    // MANDATORY here (unlike LockFile): a caller that passes NULL gets the documented error
    // rather than a lock over an offset we invented.
    exports['LockFileEx'] = (ctx, mem, args) => {
        const dwReserved = args[2] >>> 0;
        const lpOverlapped = args[5] >>> 0;
        if (dwReserved !== 0 || !lpOverlapped) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0; // FALSE
        }
        // Completed synchronously: Internal = STATUS_SUCCESS, InternalHigh = 0.
        Mem.writeUint32(lpOverlapped, 0);
        Mem.writeUint32(lpOverlapped + 4, 0);
        Logger.verbose(LogCategory.KERNEL32, `LockFileEx(0x${args[0].toString(16)}) -> granted`);
        return 1; // TRUE
    };

    // BOOL UnlockFileEx(HANDLE hFile, DWORD dwReserved, DWORD nNumberOfBytesToUnlockLow,
    //   DWORD nNumberOfBytesToUnlockHigh, LPOVERLAPPED lpOverlapped)
    exports['UnlockFileEx'] = (ctx, mem, args) => {
        const dwReserved = args[1] >>> 0;
        const lpOverlapped = args[4] >>> 0;
        if (dwReserved !== 0 || !lpOverlapped) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0; // FALSE
        }
        Mem.writeUint32(lpOverlapped, 0);
        Mem.writeUint32(lpOverlapped + 4, 0);
        Logger.verbose(LogCategory.KERNEL32, `UnlockFileEx(0x${args[0].toString(16)}) -> released`);
        return 1; // TRUE
    };

    // BOOL CreatePipe(PHANDLE hReadPipe, PHANDLE hWritePipe, LPSECURITY_ATTRIBUTES lpPipeAttributes, DWORD nSize)
    // Stub — return failure, pipes not supported
    exports['CreatePipe'] = (ctx, mem, args) => {
        Logger.warn(LogCategory.KERNEL32, `CreatePipe -> stub (not supported)`);
        System.getInstance().scheduler.setLastError(120); // ERROR_CALL_NOT_IMPLEMENTED
        return 0; // FALSE
    };

    exports['SetStdHandle'] = (ctx, mem, args) => {
        return 1; // TRUE
    };

    // PeekNamedPipe - peeks at data available in a named pipe
    exports['PeekNamedPipe'] = (ctx, mem, args) => {
        const hNamedPipe = args[0];
        const lpBuffer = args[1];
        const nBufferSize = args[2];
        const lpBytesRead = args[3];
        const lpTotalBytesAvail = args[4];
        const lpBytesLeftThisMessage = args[5];

        Logger.verbose(LogCategory.KERNEL32,
            `PeekNamedPipe(handle=0x${hNamedPipe.toString(16)}, bufSize=${nBufferSize})`);

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

        // Stub: report no data available
        if (lpBytesRead) view.setUint32(lpBytesRead, 0, true);
        if (lpTotalBytesAvail) view.setUint32(lpTotalBytesAvail, 0, true);
        if (lpBytesLeftThisMessage) view.setUint32(lpBytesLeftThisMessage, 0, true);

        return 1; // TRUE - success, but no data
    };

    // BOOLEAN CreateSymbolicLink{A,W}(LPCTSTR lpSymlinkFileName, LPCTSTR lpTargetFileName, DWORD dwFlags)
    // The VFS has no reparse points, so the process holds no SeCreateSymbolicLinkPrivilege —
    // the position of an unelevated process without Developer Mode, where
    // SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE does not help. The checks Windows makes
    // before it reaches the privilege (flags, an existing name, a missing parent) keep their
    // own errors.
    const createSymbolicLink = (link: string | null, target: string | null, flags: number): number => {
        const fail = (code: number) => { System.getInstance().scheduler.setLastError(code); return 0; };
        if (link === null || target === null || (flags & ~0x3)) return fail(ERROR_INVALID_PARAMETER);
        if (!link) return fail(123); // ERROR_INVALID_NAME
        const vfs = System.getInstance().fileSystem;
        const resolved = vfs.resolvePath(link);
        if (vfs.fileExists(resolved) || vfs.directoryExists(resolved)) return fail(ERROR_ALREADY_EXISTS);
        const cut = resolved.replace(/\\+$/, '').lastIndexOf('\\');
        const parent = cut > 2 ? resolved.slice(0, cut) : resolved.slice(0, 3);
        if (!vfs.directoryExists(parent)) return fail(ERROR_PATH_NOT_FOUND);
        Logger.log(LogCategory.KERNEL32, `CreateSymbolicLink("${link}" -> "${target}", 0x${flags.toString(16)}): ERROR_PRIVILEGE_NOT_HELD`);
        return fail(1314); // ERROR_PRIVILEGE_NOT_HELD
    };

    exports['CreateSymbolicLinkW'] = (_ctx, mem, args) => createSymbolicLink(
        args[0] ? readStringW(mem, args[0]) : null, args[1] ? readStringW(mem, args[1]) : null, args[2]! >>> 0);

    exports['CreateSymbolicLinkA'] = (_ctx, mem, args) => createSymbolicLink(
        args[0] ? readStringA(mem, args[0]) : null, args[1] ? readStringA(mem, args[1]) : null, args[2]! >>> 0);

    exports['SetFileInformationByHandle'] = () => {
        System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
        return 0;
    };

    const reset = (): void => {
        namedFileMappings.clear();
        fileMappingViews.clear();
        readFileFirstLogged.clear();
        readFileLastThread.clear();
        shortReadLogCount = 0;
        sharedHandleLogCount = 0;
    };

    return { exports, reset, captureFileMappings, restoreFileMappings };
})();

export const exports: Record<string, ThunkImplementation> = fileIoModule.exports;
export const { captureFileMappings, restoreFileMappings } = fileIoModule;

export function resetFileIoState(): void {
    fileIoModule.reset();
    setFileApisAnsi(true);
    resetChangeNotifications();
    fileGuest32.sharing.clear();
}

/**
 * Register fast-path implementations for high-frequency file I/O.
 * SetFilePointer: ~44K calls (169ms), ReadFile: ~33K calls (286ms) in UT99 demo.
 * Bypasses full thunk context deserialization for sync operations.
 */
export function registerFastPathFileIOFunctions(dispatcher: HleDispatcher): void {
    if (!dispatcher || typeof dispatcher.registerFastPath !== 'function') return;

    // =========================================================================
    // SetFilePointer fast path — 44K calls, 169ms
    // =========================================================================
    dispatcher.registerFastPath('kernel32', 'SetFilePointer', (esp: number, _view: DataView, mem8: Uint8Array): number | null => {
        if (esp + 20 > mem8.length) return null;
        const view = new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength);

        // Stack layout (stdcall @16):
        // esp + 0  = return address
        // esp + 4  = hFile
        // esp + 8  = lDistanceToMoveLow (signed)
        // esp + 12 = lpDistanceToMoveHigh (pointer, may be NULL)
        // esp + 16 = dwMoveMethod
        const hFile = view.getUint32(esp + 4, true);
        const lDistanceToMoveLow = view.getInt32(esp + 8, true);
        const lpDistanceToMoveHigh = view.getUint32(esp + 12, true);
        const dwMoveMethod = view.getUint32(esp + 16, true);

        // Skip std handles
        if (hFile <= 2 || hFile === 0xFFFFFFFF) return null;

        const resourceProvider = System.getInstance().resourceProvider;
        const fileHandle = resourceProvider.getFileHandle(hFile);
        if (!fileHandle || !fileHandle.vfsHandle) return null;

        // Read high 32 bits if pointer provided
        let distance: number;
        if (lpDistanceToMoveHigh === 0) {
            distance = lDistanceToMoveLow;
        } else {
            if (lpDistanceToMoveHigh + 4 > mem8.length) return null;
            const distHigh = view.getInt32(lpDistanceToMoveHigh, true);
            distance = (distHigh * 0x100000000) + (lDistanceToMoveLow >>> 0);
        }

        const newPosition = seekTo(System.getInstance().fileSystem, fileHandle.vfsHandle, distance, dwMoveMethod,
            lpDistanceToMoveHigh ? Number.MAX_SAFE_INTEGER : 0xffffffff);
        // The errors, and the position that only the last error tells from one, are the slow path's.
        if (newPosition < 0 || newPosition >>> 0 === 0xffffffff) return null;
        // Write high 32 bits back if pointer provided
        if (lpDistanceToMoveHigh !== 0 && lpDistanceToMoveHigh + 4 <= mem8.length) {
            const newPosHigh = Math.floor(newPosition / 0x100000000) | 0;
            view.setInt32(lpDistanceToMoveHigh, newPosHigh, true);
        }

        if (ioTraceRing.isEnabled()) ioTraceRing.record('seek', hFile, fileHandle.vfsHandle.path, newPosition, 0, 0);

        return newPosition >>> 0;
    });

    // =========================================================================
    // ReadFile fast path — 33K calls, 286ms (sync ROM cache hits only)
    // =========================================================================
    dispatcher.registerFastPath('kernel32', 'ReadFile', (esp: number, _view: DataView, mem8: Uint8Array): number | null => {
        if (esp + 24 > mem8.length) return null;
        const view = new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength);

        // Stack layout (stdcall @20):
        // esp + 0  = return address
        // esp + 4  = hFile
        // esp + 8  = lpBuffer
        // esp + 12 = nNumberOfBytesToRead
        // esp + 16 = lpNumberOfBytesRead
        // esp + 20 = lpOverlapped
        const hFile = view.getUint32(esp + 4, true);
        const lpBuffer = view.getUint32(esp + 8, true);
        const nBytesToRead = view.getUint32(esp + 12, true);
        const lpBytesRead = view.getUint32(esp + 16, true);
        const lpOverlapped = view.getUint32(esp + 20, true);

        // Overlapped I/O needs slow path for seek + event signaling
        if (lpOverlapped) return null;

        // Skip std handles and console devices
        if (hFile <= 2 || hFile === 0xFFFFFFFF) return null;

        const resourceProvider = System.getInstance().resourceProvider;
        const fileHandle = resourceProvider.getFileHandle(hFile);
        if (!fileHandle || !fileHandle.vfsHandle) return null;

        // Only fast-path for sync reads with valid buffer
        if (lpBuffer + nBytesToRead > mem8.length) return null;

        const bytesRead = System.getInstance().fileSystem.readIntoSync(fileHandle.vfsHandle, mem8, lpBuffer, nBytesToRead, "park-preferred");
        if (bytesRead === null) return null; // needs async, fallthrough to slow path
        if (ioTraceRing.isEnabled()) ioTraceRing.record('read', hFile, fileHandle.vfsHandle.path, fileHandle.vfsHandle.position - bytesRead, nBytesToRead, bytesRead);
        if (LARGE_IO_TRACE_ENABLED) traceLargeRead(
            'ReadFile',
            fileHandle.vfsHandle.path,
            hFile,
            fileHandle.vfsHandle.position - bytesRead,
            nBytesToRead,
            bytesRead,
        );

        if (lpBytesRead && lpBytesRead + 4 <= mem8.length) {
            view.setUint32(lpBytesRead, bytesRead, true);
        }

        System.getInstance().scheduler.setLastError(0);
        return 1; // TRUE
    });
}
