/**
 * Kernel32 File I/O functions
 *
 * Atomic implementation for file operations
 */

import { ERROR_NO_SYSTEM_RESOURCES } from '../../core/thunking/thunk-errors';
import { type HleDispatcher, ThunkImplementation, ThunkResult } from '../../core/thunking/thunk-dispatcher';
import { Logger, LogCategory } from '../../core/logger';
import { registerFileIoCommExports } from './file-io-comm';
import { registerFileIoConsoleExports, ConsoleDeviceHandle, isConsoleDeviceHandle } from './file-io-console';
import { registerFileIoVolumeExports } from './file-io-volume';
import { registerFileIoPathExports } from './file-io-path';
import { readStringA, readStringW, setFileApisAnsi } from './file-io-strings';
import { Mem } from '../../core/memory/mem-accessor';
import { objectCodecs } from '../../savestate/object-codecs';
import type { CaptureContext, RestoreContext } from '../../savestate/participant';
import { System } from '../../core/system';
import { VfsFileHandle, type VfsEntry } from '../../runtime/filesystem/vfs';
import { namedObjects } from './named-objects';
import { forgetClosedToolhelpSnapshot } from './process/process';
import { ioTraceRing } from '../../core/debug/io-trace-ring';
import { hypercallDataManager } from '../../core/cpu/hypercall-data';
import { abandonIoCompletionWaiters, dissociateIoCompletionHandle } from './sync';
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
import { noteTransfer, TRANSFER_EXPORTS } from '../../winapi/kernel32/transfers';
import { SHARE_READ } from '../../winapi/kernel32/file-sharing';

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
    const ERROR_NOACCESS = 998;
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
        ...TRANSFER_EXPORTS,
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

    // A socket is a file handle too, and its requests belong to WinSock.
    for (const [name, direction] of [['ReadFile', 'read'], ['WriteFile', 'write']] as const) {
        const ofFile = exports[name]!;
        exports[name] = (ctx, mem, args) => trySocketFileIo(direction, args) ?? ofFile(ctx, mem, args);
    }

    exports['CloseHandle'] = (ctx, mem, args) => {
        const hObject = args[0] >>> 0;

        Logger.verbose(LogCategory.KERNEL32, `CloseHandle(0x${hObject.toString(16)})`);
        const system = System.getInstance(), process = system.process;
        const socketTable = process && getWsaNativeSocketTable(process, hObject);
        if ((system.resourceProvider.getHandleAttributes(hObject)?.flags ?? 0) & 2) {
            system.scheduler.setLastError(6); // Protected HANDLE: no reference/binding/waiter side effects.
            return 0;
        }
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

/** What a fast path may write to without asking the region map. */
const isWritable = (mem: Uint8Array, address: number, size: number): boolean => address >= 0x10000 && address + size <= mem.length &&
    System.getInstance().process?.pageTableManager?.isRangeAccessible(address, size, true) !== false;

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
    dispatcher.registerFastPath('kernel32', 'SetFilePointer', (esp: number, view: DataView, mem8: Uint8Array): number | null => {
        if (esp + 20 > mem8.length) return null;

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

        const fileHandle = System.getInstance().resourceProvider.getFileHandle(hFile);
        if (!(fileHandle instanceof FileObject) || fileHandle.pending) return null;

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
    dispatcher.registerFastPath('kernel32', 'ReadFile', (esp: number, view: DataView, mem8: Uint8Array): number | null => {
        if (esp + 24 > mem8.length) return null;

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

        // Whatever has more to say than TRUE goes through the handler.
        const file = System.getInstance().resourceProvider.getFileHandle(hFile);
        if (lpOverlapped || !(file instanceof FileObject) || file.pending || file.overlapped || !(file.rights & SHARE_READ)) return null;
        if ((nBytesToRead && !isWritable(mem8, lpBuffer, nBytesToRead)) || (lpBytesRead && !isWritable(mem8, lpBytesRead, 4))) return null;

        const bytesRead = System.getInstance().fileSystem.readIntoSync(file.vfsHandle, mem8, lpBuffer, nBytesToRead, "park-preferred");
        if (bytesRead === null) return null;
        noteTransfer(fileGuest32, file, hFile, false, nBytesToRead, bytesRead);
        if (bytesRead) fileGuest32.filled(lpBuffer, bytesRead);
        if (file.finished(bytesRead > 0 || nBytesToRead === 0, false, false)) fileGuest32.transferred(hFile, true, bytesRead, 0);
        if (lpBytesRead) view.setUint32(lpBytesRead, bytesRead, true);
        return 1; // TRUE
    });
}
