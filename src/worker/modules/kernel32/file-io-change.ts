/**
 * Directory change notifications: FindFirstChangeNotification / FindNextChangeNotification /
 * FindCloseChangeNotification.
 *
 * A change handle is a waitable object, signalled when a change of a watched class happens
 * in the directory (or, with bWatchSubtree, anywhere below it), and it STAYS signalled until
 * FindNextChangeNotification re-arms it. NT buffers what happens in between: a change that
 * arrives while the handle is already signalled is not lost — the next FindNext completes
 * at once. The changes themselves come from the VFS (runtime/filesystem/fs-change.ts), so
 * every writer — kernel32, the CRT, the emulator — is seen.
 */
import type { ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import { System } from '../../core/system';
import type { DirectoryFileHandle } from '../../core/resources/system-resource-provider';
import { normalizePath } from '../../runtime/filesystem/vfs';
import { setFsChangeListener, FILE_NOTIFY_CHANGE_VALID_MASK } from '../../runtime/filesystem/fs-change';
import { readStringA, readStringW } from './file-io-strings';
import { postFileIoCompletion } from './sync';

const INVALID_HANDLE_VALUE = 0xFFFFFFFF;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_DIRECTORY = 267;
const OPEN_EXISTING = 3;
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
const FILE_FLAG_OVERLAPPED = 0x40000000;

/** Directories open as file objects, but cannot be passed to VFS byte-stream operations. */
export function openDirectoryHandle(path: string, access: number, disposition: number, flags: number): number | null {
    if (!path || disposition !== OPEN_EXISTING || !(flags & FILE_FLAG_BACKUP_SEMANTICS)) return null;
    const system = System.getInstance();
    const vfs = system.fileSystem;
    const full = vfs.resolvePath(path);
    if (!vfs.directoryExists(full)) return null;
    const directory: DirectoryFileHandle = {
        kind: "directory-file",
        path: full,
        access: access >>> 0,
        overlapped: (flags & FILE_FLAG_OVERLAPPED) !== 0,
        ioSignaled: true,
    };
    return system.resourceProvider.registerFileHandle(directory);
}

interface ChangeWatch {
    /** Lower-cased normalized directory, with its trailing separator ("c:\\", "c:\\save\\"). */
    prefix: string;
    subtree: boolean;
    filter: number;
    signaled: boolean;
    /** A change arrived while signalled: the next FindNext completes at once. */
    pending: boolean;
}

// @refuse(open directory change notifications are not part of a v1 savestate)
const watches = new Map<number, ChangeWatch>();

interface DirectoryNotice {
    readonly name: string;
    readonly action: number;
}

interface DirectoryRequest {
    readonly thread: number;
    readonly overlapped: number;
    readonly subtree: boolean;
    readonly filter: number;
    readonly length: number;
    complete(bytes: Uint8Array, error: number): void;
}

interface DirectoryWatch {
    readonly prefix: string;
    readonly limit: number;
    readonly queue: DirectoryRequest[];
    readonly notices: DirectoryNotice[];
    bytes: number;
    full: boolean;
    subtree: boolean;
    filter: number;
}

// @refuse(open directory reads own a VFS change buffer and may have pending guest I/O)
const directoryWatches = new Map<DirectoryFileHandle, DirectoryWatch>();
/** @transient(immutable zero-byte completion payload) */
const EMPTY_NOTICE = new Uint8Array();

function recordBytes(name: string): number {
    return (12 + name.length * 2 + 3) & ~3;
}

function takeDirectoryNotices(watch: DirectoryWatch, length: number): Uint8Array {
    const notices = watch.notices.splice(0);
    const bytes = watch.bytes;
    watch.bytes = 0;
    const overflow = watch.full || bytes > length;
    watch.full = false;
    if (overflow) return EMPTY_NOTICE;
    const out = new Uint8Array(bytes);
    const view = new DataView(out.buffer);
    let at = 0;
    for (const [index, notice] of notices.entries()) {
        const next = recordBytes(notice.name);
        view.setUint32(at, index === notices.length - 1 ? 0 : next, true);
        view.setUint32(at + 4, notice.action, true);
        view.setUint32(at + 8, notice.name.length * 2, true);
        for (let i = 0; i < notice.name.length; i++) view.setUint16(at + 12 + i * 2, notice.name.charCodeAt(i), true);
        at += next;
    }
    return out;
}

function deliverDirectoryNotices(watch: DirectoryWatch): void {
    if (!watch.bytes && !watch.full) return;
    const request = watch.queue.shift();
    if (!request) return;
    const next = watch.queue[0];
    if (next) {
        watch.subtree = next.subtree;
        watch.filter = next.filter;
    }
    request.complete(takeDirectoryNotices(watch, request.length), 0);
}

function stopListeningIfIdle(): void {
    if (watches.size === 0 && directoryWatches.size === 0) setFsChangeListener(null);
}

export function cancelDirectoryChanges(directory: DirectoryFileHandle, overlapped = 0, thread?: number): number {
    const watch = directoryWatches.get(directory);
    if (!watch) return 0;
    let cancelled = 0;
    for (let i = watch.queue.length - 1; i >= 0; i--) {
        const request = watch.queue[i]!;
        if ((overlapped && request.overlapped !== overlapped) ||
            (thread !== undefined && request.thread !== thread)) continue;
        watch.queue.splice(i, 1);
        request.complete(EMPTY_NOTICE, 995); // ERROR_OPERATION_ABORTED
        cancelled++;
    }
    const next = watch.queue[0];
    if (next) {
        watch.subtree = next.subtree;
        watch.filter = next.filter;
    }
    return cancelled;
}

export function closeDirectoryHandle(directory: DirectoryFileHandle): void {
    cancelDirectoryChanges(directory);
    directoryWatches.delete(directory);
    stopListeningIfIdle();
}

function readDirectoryChanges(args: number[]): number | Promise<number> {
    const [handle, buffer, length, subtree, filter, bytesOut, overlapped, routine] = args.map(value => value >>> 0);
    const system = System.getInstance();
    const { process, scheduler, resourceProvider } = system;
    const fail = (error: number) => { scheduler.setLastError(error); return 0; };
    const directory = resourceProvider.getDirectoryHandle(handle);
    if (!process || !directory) return fail(ERROR_INVALID_HANDLE);
    if (!(directory.access & (1 | 0x80000000 | 0x10000000))) return fail(5); // FILE_LIST_DIRECTORY
    if (!length || (buffer & 3) || !filter || (filter & ~FILE_NOTIFY_CHANGE_VALID_MASK) ||
        (directory.overlapped ? !overlapped : !bytesOut || !!overlapped || !!routine)) {
        return fail(ERROR_INVALID_PARAMETER);
    }

    const valid = (address: number, size: number, permission: "r" | "w" | "rw") =>
        address > 0 && process.addressSpace.validateRange(address, size, permission);
    if (!valid(buffer, length, "w") ||
        (directory.overlapped ? !valid(overlapped, 20, "rw") : !valid(bytesOut, 4, "w"))) return fail(998);
    const setStatus = (address: number, status: number, count?: number) => {
        const fields = new Uint8Array(count === undefined ? 4 : 8);
        const view = new DataView(fields.buffer);
        view.setUint32(0, status, true);
        if (count !== undefined) view.setUint32(4, count, true);
        process.addressSpace.write(address, fields);
    };

    const thread = scheduler.getCurrentThreadId();
    const epoch = process.resetGeneration;
    const current = () => process.resetGeneration === epoch && system.process === process;
    let event = 0;
    if (directory.overlapped) {
        const memory = process.getCurrentMemory();
        event = new DataView(memory.buffer, memory.byteOffset, memory.byteLength).getUint32(overlapped + 16, true);
        setStatus(overlapped, 0x103, 0); // STATUS_PENDING
        if (event && !routine) scheduler.resetEvent(event & ~1);
    }
    directory.ioSignaled = false;

    const enqueue = (resolve?: (value: number) => void): void => {
        let watch = directoryWatches.get(directory);
        if (!watch) {
            watch = { prefix: asPrefix(directory.path), limit: length, queue: [], notices: [], bytes: 0,
                full: false, subtree: !!subtree, filter };
            directoryWatches.set(directory, watch);
            setFsChangeListener(onFsChange);
        }
        const complete = (bytes: Uint8Array, error: number) => {
            if (!current()) { resolve?.(0); return; }
            const publish = () => {
                if (!current()) { resolve?.(0); return; }
                if (bytes.length && (!valid(buffer, bytes.length, "w") ||
                    process.addressSpace.write(buffer, bytes) !== bytes.length)) error = 998;
                let count = error ? 0 : bytes.length;
                if (overlapped && valid(overlapped, 8, "w")) {
                    setStatus(overlapped, error === 995 ? 0xc0000120 : error ? 0xc0000005 : 0, count);
                } else if (!overlapped && valid(bytesOut, 4, "w")) {
                    setStatus(bytesOut, count);
                } else {
                    error = 998;
                    count = 0;
                }
                if (!overlapped || (!event && !routine)) {
                    directory.ioSignaled = true;
                    if (resourceProvider.getDirectoryHandle(handle) === directory) scheduler.signalExternalWaitable(handle);
                }
                if (routine) {
                    scheduler.queueIoCompletionApc(thread, routine, error, count, overlapped);
                } else if (overlapped) {
                    if (event & ~1) scheduler.setEvent(event & ~1);
                    if (!(event & 1)) postFileIoCompletion(handle, count, overlapped, error);
                } else {
                    if (error) scheduler.setLastErrorForThread(thread, error);
                    resolve?.(error ? 0 : 1);
                }
            };
            if (overlapped) process.enqueueCompletion([], publish);
            else publish();
        };

        if (!watch.queue.length) {
            watch.subtree = !!subtree;
            watch.filter = filter;
        }
        watch.queue.push({ thread, overlapped, subtree: !!subtree, filter, length, complete });
        deliverDirectoryNotices(watch);
    };
    if (!overlapped) return new Promise<number>(resolve => enqueue(resolve));
    enqueue();
    return 1;
}

export function changeNotificationCount(): number {
    return watches.size + directoryWatches.size;
}

export function resetChangeNotifications(): void {
    watches.clear();
    directoryWatches.clear();
    setFsChangeListener(null);
}

function asPrefix(dir: string): string {
    const n = normalizePath(dir).toLowerCase();
    return n.endsWith('\\') ? n : n + '\\';
}

function onFsChange(path: string, change: number, action: number): void {
    const original = normalizePath(path);
    const entry = original.toLowerCase();
    const cut = entry.lastIndexOf('\\');
    if (cut < 0) return;
    const parent = entry.slice(0, cut + 1);
    const sched = System.getInstance().scheduler;
    const rp = System.getInstance().resourceProvider;
    for (const [handle, w] of watches) {
        // CloseHandle is a legal way to close a change handle; it leaves no other trace here.
        if (!rp.getKernelObject(handle)) { watches.delete(handle); continue; }
        if ((w.filter & change) === 0) continue;
        if (parent !== w.prefix && !(w.subtree && parent.startsWith(w.prefix))) continue;
        if (w.signaled) { w.pending = true; continue; }
        w.signaled = true;
        sched.setEvent(handle);
    }
    for (const watch of directoryWatches.values()) {
        if (!(watch.filter & change) ||
            (parent !== watch.prefix && !(watch.subtree && parent.startsWith(watch.prefix)))) continue;
        if (watch.full) continue;
        const name = original.slice(watch.prefix.length);
        const bytes = recordBytes(name);
        if (watch.bytes + bytes > watch.limit) {
            watch.full = true;
            watch.notices.length = 0;
            watch.bytes = 0;
        } else {
            watch.notices.push({ name, action });
            watch.bytes += bytes;
        }
        deliverDirectoryNotices(watch);
    }
    stopListeningIfIdle();
}

function findFirst(path: string, watchSubtree: boolean, filter: number): number {
    const system = System.getInstance();
    const sched = system.scheduler;
    if (filter === 0 || (filter & ~FILE_NOTIFY_CHANGE_VALID_MASK) !== 0) {
        sched.setLastError(ERROR_INVALID_PARAMETER);
        return INVALID_HANDLE_VALUE;
    }
    const vfs = system.fileSystem;
    const full = vfs.resolvePath(path);
    if (!vfs.directoryExists(full)) {
        sched.setLastError(vfs.fileExists(full) ? ERROR_DIRECTORY
            : vfs.parentDirectoryExists(full) ? ERROR_FILE_NOT_FOUND : ERROR_PATH_NOT_FOUND);
        return INVALID_HANDLE_VALUE;
    }
    const handle = sched.createEvent(true, false);
    watches.set(handle, { prefix: asPrefix(full), subtree: watchSubtree, filter, signaled: false, pending: false });
    setFsChangeListener(onFsChange);
    sched.setLastError(0);
    return handle;
}

export function registerFileIoChangeExports(exports: Record<string, ThunkImplementation>): void {
    exports['ReadDirectoryChangesW'] = (_ctx, _mem, args) => readDirectoryChanges(args);
    exports['FindFirstChangeNotificationA'] = (_ctx, mem, args) =>
        findFirst(args[0] ? readStringA(mem, args[0]) : '', args[1] !== 0, args[2] >>> 0);
    exports['FindFirstChangeNotificationW'] = (_ctx, mem, args) =>
        findFirst(args[0] ? readStringW(mem, args[0]) : '', args[1] !== 0, args[2] >>> 0);

    exports['FindNextChangeNotification'] = (_ctx, _mem, args) => {
        const handle = args[0] >>> 0;
        const sched = System.getInstance().scheduler;
        const w = watches.get(handle);
        if (!w || !System.getInstance().resourceProvider.getKernelObject(handle)) {
            sched.setLastError(ERROR_INVALID_HANDLE);
            return 0;
        }
        if (w.pending) {
            w.pending = false;
            w.signaled = true;
            sched.setEvent(handle);
        } else {
            w.signaled = false;
            sched.resetEvent(handle);
        }
        return 1;
    };

    exports['FindCloseChangeNotification'] = (_ctx, _mem, args) => {
        const handle = args[0] >>> 0;
        const system = System.getInstance();
        if (!watches.delete(handle) || !system.scheduler.syncObjects.closeEvent(handle)) {
            system.scheduler.setLastError(ERROR_INVALID_HANDLE);
            return 0;
        }
        stopListeningIfIdle();
        return 1;
    };
}
