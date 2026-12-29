import type { VirtualFileSystem } from "../../runtime/filesystem/vfs";
import type { Guest } from "../guest";
import type { DirectoryFileHandle } from "../../core/resources/system-resource-provider";
import type { FileObject } from "./file-object";
import type { FileSharing } from "./file-sharing";

export const FILE_NOT_FOUND = 2, PATH_NOT_FOUND = 3, ACCESS_DENIED = 5, INVALID_HANDLE = 6, NOT_ENOUGH_MEMORY = 8;
export const NOT_SAME_DEVICE = 17, NO_MORE_FILES = 18, BAD_LENGTH = 24, SHARING_VIOLATION = 32, NOT_SUPPORTED = 50, FILE_EXISTS = 80;
export const INVALID_PARAMETER = 87, DISK_FULL = 112, INVALID_NAME = 123, NEGATIVE_SEEK = 131, ALREADY_EXISTS = 183, NAME_TOO_LONG = 206;
/** A file is where a directory should be. */
export const NOT_A_DIRECTORY = 267;
export const OPERATION_ABORTED = 995, NOACCESS = 998, IO_ERROR = 1117, NO_SYSTEM_RESOURCES = 1450;

/** The answer of a function that opens something and could not. */
export const INVALID_HANDLE_VALUE = -1;

export const GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000;
export const CREATE_NEW = 1, CREATE_ALWAYS = 2, OPEN_EXISTING = 3, OPEN_ALWAYS = 4, TRUNCATE_EXISTING = 5;
export const DIRECTORY = 0x10, ARCHIVE = 0x20;

export type OpenedFile = FileObject | DirectoryFileHandle;

/** Kernel objects behind handles of the calling program. */
export interface FileHandles {
    /** The handle, or 0 when the table is full. */
    add<T extends { readonly kind: string }>(object: T): number;
    get(handle: number): unknown;
    close(handle: number): void;
    /** The handle of an open file or directory, which are kept apart from other objects. 0 when the table is full. */
    addFile(file: OpenedFile): number;
    file(handle: number): OpenedFile | undefined;
}

/** What is no file although ReadFile and WriteFile take its handle. */
export interface Device {
    /** The number of bytes, or undefined when nothing can be read from it. */
    read(to: Uint8Array): number | undefined;
    /** The number of bytes, or undefined when it takes none. */
    write(bytes: Uint8Array): number | undefined;
}

export interface FileGuest extends Guest {
    readonly files: VirtualFileSystem;
    readonly sharing: FileSharing;
    readonly handles: FileHandles;
    /** The calling thread waits for `work`, which resolves to what the function answers. Returns PARKED. */
    park(work: Promise<number>): number;
    /** Opens what is no file although it has a name, such as the console. Returns its handle, or 0 when the name is no such one. */
    openDevice?(name: string): number;
    device?(handle: number): Device | undefined;
    /** The storage has filled memory of the program, which may hold code. */
    filled?(address: number, size: number): void;
    /**
     * A request on the file behind `handle` is done. `signalled`: threads that wait for the file go on.
     * With `overlapped`, which is 0 otherwise, its completion port gets a packet.
     */
    transferred?(handle: number, signalled: boolean, bytes: number, overlapped: number): void;
}

/**
 * Starts `action` when the requests before it are done, and lets later ones wait for it. Resolves to the
 * error, 0 for none. `mounted` tells an action that has waited itself whether the file still exists for it.
 */
export function enqueue({ files }: FileGuest, file: FileObject, action: (mounted: () => boolean) => Promise<number>): Promise<number> {
    const generation = files.mountGeneration, mounted = () => files.mountGeneration === generation;
    const start = () => mounted() ? action(mounted) : Promise.resolve(OPERATION_ABORTED);
    const work = (file.pending ? file.pending.then(start, start) : start()).catch(storageError).finally(() => {
        if (file.pending === work) file.pending = undefined;
    });
    return file.pending = work;
}

/**
 * The calling thread waits for `work`, which resolves to the error, 0 for success, or throws what the
 * storage threw. The function answers `done` or `failed` with it. Returns PARKED.
 */
export function settle(guest: FileGuest, work: Promise<number>, failed = 0, done = 1): number {
    const report = guest.kernel.captureLastError();
    return guest.park(work.catch(storageError).then(error => {
        if (error) report(error);
        return error ? failed : done;
    }));
}

/** What Windows calls an error of the browser's storage. */
export function storageError(error: unknown): number {
    if (error instanceof RangeError) return NOT_ENOUGH_MEMORY;
    switch ((error as { name?: string } | null)?.name) {
        case "AbortError": return OPERATION_ABORTED;
        case "QuotaExceededError": return DISK_FULL;
        case "NotFoundError": return FILE_NOT_FOUND;
        case "NotAllowedError": return ACCESS_DENIED;
        case "NoModificationAllowedError": return SHARING_VIOLATION;
        default: return IO_ERROR;
    }
}
