/**
 * Directory-change publication: every namespace or content change the VFS makes, tagged
 * with the FILE_NOTIFY_CHANGE_* class it belongs to, for change-notification handles.
 * The VFS only publishes; it knows nothing of who watches. With no watcher registered the
 * hot write path pays one null test.
 */

export const FILE_NOTIFY_CHANGE_FILE_NAME = 0x001;
export const FILE_NOTIFY_CHANGE_DIR_NAME = 0x002;
export const FILE_NOTIFY_CHANGE_ATTRIBUTES = 0x004;
export const FILE_NOTIFY_CHANGE_SIZE = 0x008;
export const FILE_NOTIFY_CHANGE_LAST_WRITE = 0x010;
export const FILE_NOTIFY_CHANGE_LAST_ACCESS = 0x020;
export const FILE_NOTIFY_CHANGE_CREATION = 0x040;
export const FILE_NOTIFY_CHANGE_SECURITY = 0x100;
export const FILE_NOTIFY_CHANGE_VALID_MASK = 0x17F;

/** `path` is the changed entry itself (not its directory), as the VFS names it. */
export type FsChangeListener = (path: string, change: number) => void;

// @transient(the subscriber is the live change-notification table, which registers itself)
let listener: FsChangeListener | null = null;

export function setFsChangeListener(next: FsChangeListener | null): void {
    listener = next;
}

/** Cheap guard for changes whose class costs work to determine (a write growing the file). */
export function fsChangeWatched(): boolean {
    return listener !== null;
}

export function publishFsChange(path: string, change: number): void {
    if (listener !== null && change !== 0) listener(path, change);
}
