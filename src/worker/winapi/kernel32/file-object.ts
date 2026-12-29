import { LogCategory, Logger } from "../../core/logger";
import { noteBootFileActivity } from "../../runtime/boot-status";
import type { VfsFileHandle } from "../../runtime/filesystem/vfs";
import { GENERIC_READ, GENERIC_WRITE, type FileGuest } from "./file-guest";
import { SHARE_DELETE, SHARE_READ, SHARE_WRITE } from "./file-sharing";

const GENERIC_EXECUTE = 0x20000000, GENERIC_ALL = 0x10000000, MAXIMUM_ALLOWED = 0x02000000;
const READ_DATA = 1, WRITE_DATA = 2, APPEND_DATA = 4, EXECUTE = 0x20, DELETE = 0x10000;

export const OVERLAPPED = 0x40000000, NO_BUFFERING = 0x20000000, SEQUENTIAL_SCAN = 0x08000000;
export const DELETE_ON_CLOSE = 0x04000000, BACKUP_SEMANTICS = 0x02000000;

/** What an access mask lets its owner do, as SHARE_ bits. A handle for attributes alone has no rights and disturbs nobody. */
export function rightsOf(access: number): number {
    let rights = 0;
    if (access & (GENERIC_READ | GENERIC_EXECUTE | GENERIC_ALL | MAXIMUM_ALLOWED | READ_DATA | EXECUTE)) rights |= SHARE_READ;
    if (access & (GENERIC_WRITE | GENERIC_ALL | MAXIMUM_ALLOWED | WRITE_DATA | APPEND_DATA)) rights |= SHARE_WRITE;
    if (access & (GENERIC_ALL | MAXIMUM_ALLOWED | DELETE)) rights |= SHARE_DELETE;
    return rights;
}

/** Whether an open file lets its owner make a section for views that change it or hold code. */
export function mayMap(access: number, write: boolean, execute: boolean): boolean {
    const has = (bits: number): boolean => (access & (bits | GENERIC_ALL | MAXIMUM_ALLOWED)) !== 0;
    return has(GENERIC_READ | READ_DATA) && (!write || has(GENERIC_WRITE | WRITE_DATA)) && (!execute || has(GENERIC_EXECUTE | EXECUTE));
}

/** An open file. All handles that DuplicateHandle makes of one name the same object and share its position. */
export class FileObject {
    /** FILE_FLAG_OVERLAPPED: not FO_SYNCHRONOUS_IO, so every request goes to the driver as an IRP. */
    readonly overlapped: boolean;
    readonly noBuffering: boolean;
    /** What its handles may do, as SHARE_ bits. */
    readonly rights: number;
    /** The file system has initialized the cache map (PrivateCacheMap) on its first buffered IRP. */
    cacheMapped = false;
    /** FILE_OBJECT.Event: IopParseDevice signals it once the create completes. */
    ioSignaled = true;
    /** The last request that waits for the storage. It owns the position, and later ones queue behind it. */
    pending?: Promise<unknown>;
    /** Ends the opening in FileSharing: whether the file must be deleted now. A restored savestate has none. */
    leave?: () => boolean;

    constructor(readonly vfsHandle: VfsFileHandle, flags = 0) {
        this.overlapped = (flags & OVERLAPPED) !== 0;
        this.noBuffering = (flags & NO_BUFFERING) !== 0;
        this.rights = rightsOf(vfsHandle.access);
        // The host's overlay shows what a starting game loads.
        noteBootFileActivity(vfsHandle.path, vfsHandle.source);
    }

    /**
     * Counts a request that is done as the I/O manager does (WRK io/read.c, io/write.c, iosubs.c IopCompleteRequest).
     * Returns whether the event of the file is set by it. Fast I/O, which a synchronous file gets once it is in the
     * cache, leaves the event alone. An IRP clears it, and its completion sets it, unless the request has an event of
     * its own, or has failed without an OVERLAPPED that would tell of it.
     */
    finished(succeeded: boolean, overlapped: boolean, hasEvent: boolean): boolean {
        if (!this.overlapped && this.cacheMapped) return false;
        if (succeeded && !this.noBuffering) this.cacheMapped = true;
        return this.ioSignaled = (succeeded || overlapped) && !(hasEvent && this.overlapped);
    }
}

/**
 * The last handle is closed. Returns the work that CloseHandle has to wait for: a file that goes with
 * its last handle is gone when the call returns.
 */
export function closeFile({ files, sharing, handles: { ports } }: FileGuest, file: FileObject): Promise<void> | undefined {
    const { path } = file.vfsHandle, generation = files.mountGeneration;
    function finish(): Promise<void> | undefined {
        ports.forget(file);
        if (files.mountGeneration !== generation) return;
        if (!file.leave?.()) {
            if (file.vfsHandle.source === "overlay") files.holdFlush(path);
            return;
        }
        const release = sharing.claim(path);
        return files.deleteFile(path, true).then(deleted => {
            Logger.log(LogCategory.KERNEL32, `"${path}" deleted with its last handle -> ${deleted}`);
        }, error => { Logger.warn(LogCategory.KERNEL32, `"${path}" could not be deleted with its last handle: ${error}`); }).finally(release);
    }
    return file.pending ? file.pending.then(finish, finish) : finish();
}

/** The program ends. The files that would go with handles it has left open are deleted. */
export async function deleteCondemned({ files, sharing }: FileGuest): Promise<void> {
    await Promise.all(sharing.takeCondemned().map(path => files.deleteFile(path, true)));
}
