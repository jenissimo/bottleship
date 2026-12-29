import type { VirtualFileSystem } from "../../runtime/filesystem/vfs";
import type { Guest } from "../guest";
import type { FileSharing } from "./file-sharing";
import type { FileTimeStore } from "./file-times";

export const FILE_NOT_FOUND = 2, PATH_NOT_FOUND = 3, ACCESS_DENIED = 5, INVALID_HANDLE = 6, NOT_ENOUGH_MEMORY = 8;
export const NOT_SAME_DEVICE = 17, NO_MORE_FILES = 18, SHARING_VIOLATION = 32, NOT_SUPPORTED = 50, FILE_EXISTS = 80;
export const INVALID_PARAMETER = 87, DISK_FULL = 112, INVALID_NAME = 123, ALREADY_EXISTS = 183, NAME_TOO_LONG = 206;
/** A file is where a directory should be. */
export const NOT_A_DIRECTORY = 267;
export const OPERATION_ABORTED = 995, NOACCESS = 998, IO_ERROR = 1117, NO_SYSTEM_RESOURCES = 1450;

/** The answer of a function that opens something and could not. */
export const INVALID_HANDLE_VALUE = -1;

export const GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000;
export const CREATE_ALWAYS = 2, OPEN_EXISTING = 3;
export const DIRECTORY = 0x10, ARCHIVE = 0x20;

/** Kernel objects behind handles of the calling program. */
export interface FileHandles {
    /** The handle, or 0 when the table is full. */
    add<T extends { readonly kind: string }>(object: T): number;
    get(handle: number): unknown;
    close(handle: number): void;
}

export interface FileGuest extends Guest {
    readonly files: VirtualFileSystem;
    readonly sharing: FileSharing;
    readonly times: FileTimeStore;
    readonly handles: FileHandles;
    /**
     * The calling thread waits for `work`, which resolves to the error, 0 for success, or throws what the
     * storage threw. The function answers TRUE or FALSE with it. Returns PARKED.
     */
    settle(work: Promise<number>): number;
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
