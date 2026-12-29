/**
 * Kernel32 File I/O functions
 *
 * Atomic implementation for file operations
 */

import { type HleDispatcher, ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import { Logger, LogCategory } from '../../core/logger';
import { registerFileIoCommExports } from './file-io-comm';
import { registerFileIoConsoleExports, ConsoleDeviceHandle } from './file-io-console';
import { registerFileIoVolumeExports } from './file-io-volume';
import { registerFileIoPathExports } from './file-io-path';
import { readStringA, readStringW, setFileApisAnsi } from './file-io-strings';
import { Mem } from '../../core/memory/mem-accessor';
import { objectCodecs } from '../../savestate/object-codecs';
import { System } from '../../core/system';
import { VfsFileHandle, type VfsEntry } from '../../runtime/filesystem/vfs';
import { ioTraceRing } from '../../core/debug/io-trace-ring';
import { cancelWsaIo } from '../wsa-stub-shared';
import { trySocketFileIo, cancelSocketFileIo } from './socket-file-io';
import { installReadFileEx, cancelFileReadEx } from './file-io-ex';
import { cancelDirectoryChanges, registerFileIoChangeExports, resetChangeNotifications } from './file-io-change';
import { sections32 } from './memory';
import { sessionName } from './named-objects';
import { registerExternalWaitable } from '../../core/scheduler/sync-objects';
import { SystemResourceProvider } from '../../core/resources/system-resource-provider';
import { exports32 } from '../../winapi/guest32';
import { FILE_ATTRIBUTE_EXPORTS } from '../../winapi/kernel32/attributes';
import { COMPLETION_PORT_EXPORTS } from '../../winapi/kernel32/completion-ports';
import { CREATE_FILE_EXPORTS } from '../../winapi/kernel32/create-file';
import { DIRECTORY_EXPORTS } from '../../winapi/kernel32/directories';
import { fileGuest32, type FileGuest32 } from '../../winapi/kernel32/file-guest32';
import { FILE_MAPPING_EXPORTS, SEC_RESERVE } from '../../winapi/kernel32/file-mappings';
import { FileObject } from '../../winapi/kernel32/file-object';
import { FIND_EXPORTS, type FindHandle } from '../../winapi/kernel32/find';
import { HANDLE_EXPORTS, standardHandles } from '../../winapi/kernel32/handles';
import { onLastHandle } from '../../winapi/kernel32/handles32';
import { FILE_MOVE_EXPORTS } from '../../winapi/kernel32/moves';
import { FILE_NAME_EXPORTS } from '../../winapi/kernel32/names';
import { OPEN_FILE_EXPORTS, seekTo } from '../../winapi/kernel32/open-files';
import { noteTransfer, TRANSFER_EXPORTS } from '../../winapi/kernel32/transfers';
import { SHARE_READ } from '../../winapi/kernel32/file-sharing';
import { Section } from '../../winapi/kernel32/sections';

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

/** `protect` has the bits that CreateFileMapping takes, also those that are no protection of pages. */
interface SavedSection { file: Pick<VfsFileHandle, 'path' | 'source' | 'access'> | null; size: number; protect: number; name: string }

objectCodecs.add<Section>({
    tag: 'kernel32-file-mapping',
    matches: (o: unknown): o is Section => o instanceof Section,
    capture: ({ file, size, protect, reserved, name }): SavedSection => ({
        file: file && { path: file.path, source: file.source, access: file.access },
        size, protect: protect | (reserved ? SEC_RESERVE : 0), name,
    }),
    restore: ({ file, size, protect, name }: SavedSection) => new Section(sections32, size, file && { kind: 'file', position: 0, ...file },
        protect & 0xffff, sessionName(name), (protect & SEC_RESERVE) !== 0),
});

onLastHandle<Section>('file_mapping', section => section.close());

export const exports: Record<string, ThunkImplementation> = (() => {
    const exports: Record<string, ThunkImplementation> = {};

    // Win32 Error Codes
    const ERROR_PATH_NOT_FOUND = 3;
    const ERROR_INVALID_HANDLE = 6;
    const ERROR_INVALID_PARAMETER = 87;
    const ERROR_ALREADY_EXISTS = 183;
    const ERROR_NOT_FOUND = 1168;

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

    registerFileIoCommExports(exports);
    registerFileIoConsoleExports(exports);
    Object.assign(exports, exports32<FileGuest32>({
        ...FILE_NAME_EXPORTS, ...DIRECTORY_EXPORTS, ...FILE_ATTRIBUTE_EXPORTS, ...FIND_EXPORTS, ...FILE_MOVE_EXPORTS, ...CREATE_FILE_EXPORTS, ...OPEN_FILE_EXPORTS,
        ...TRANSFER_EXPORTS, ...HANDLE_EXPORTS, ...FILE_MAPPING_EXPORTS, ...COMPLETION_PORT_EXPORTS,
    }, fileGuest32));
    registerFileIoVolumeExports(exports);
    registerFileIoPathExports(exports);
    registerFileIoChangeExports(exports);

    installReadFileEx(exports);

    // A socket is a file handle too, and its requests belong to WinSock.
    for (const [name, direction] of [['ReadFile', 'read'], ['WriteFile', 'write']] as const) {
        const ofFile = exports[name]!;
        exports[name] = (ctx, mem, args) => trySocketFileIo(direction, args) ?? ofFile(ctx, mem, args);
    }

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

    return exports;
})();

export function resetFileIoState(): void {
    sections32.clear();
    setFileApisAnsi(true);
    resetChangeNotifications();
    fileGuest32.sharing.clear();
    fileGuest32.handles.ports.clear();
    fileGuest32.standard = standardHandles();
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
        if (file.finished(bytesRead > 0 || nBytesToRead === 0, false, false)) fileGuest32.transferred(hFile);
        if (lpBytesRead) view.setUint32(lpBytesRead, bytesRead, true);
        return 1; // TRUE
    });
}
