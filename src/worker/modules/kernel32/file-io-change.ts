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
import { normalizePath } from '../../runtime/filesystem/vfs';
import { setFsChangeListener, FILE_NOTIFY_CHANGE_VALID_MASK } from '../../runtime/filesystem/fs-change';
import { readStringA, readStringW } from './file-io-strings';

const INVALID_HANDLE_VALUE = 0xFFFFFFFF;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_DIRECTORY = 267;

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

export function changeNotificationCount(): number {
    return watches.size;
}

export function resetChangeNotifications(): void {
    watches.clear();
    setFsChangeListener(null);
}

function asPrefix(dir: string): string {
    const n = normalizePath(dir).toLowerCase();
    return n.endsWith('\\') ? n : n + '\\';
}

function onFsChange(path: string, change: number): void {
    const entry = normalizePath(path).toLowerCase();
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
    if (watches.size === 0) setFsChangeListener(null);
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
        if (watches.size === 0) setFsChangeListener(null);
        return 1;
    };
}
