/** What a request leaves in its OVERLAPPED. */
import { fail, type Guest, type SharedExports } from "../guest";
import { struct } from "../struct";
import { ACCESS_DENIED, DISK_FULL, INVALID_HANDLE, INVALID_PARAMETER, NOACCESS, NOT_SUPPORTED, OPERATION_ABORTED } from "./file-guest";

export const OVERLAPPED = struct({ internal: "ptr", internalHigh: "ptr", offset: "u32", offsetHigh: "u32", event: "ptr" });

export const STATUS_PENDING = 0x103, STATUS_END_OF_FILE = 0xc0000011;
export const HANDLE_EOF = 38, IO_INCOMPLETE = 996;

/** RtlNtStatusToDosError for what a request can end with. */
function errorOfStatus(status: number): number {
    switch (status) {
        case 0: return 0;
        case STATUS_PENDING: return IO_INCOMPLETE;
        case STATUS_END_OF_FILE: return HANDLE_EOF;
        case 0x80000005: return 234; // STATUS_BUFFER_OVERFLOW, ERROR_MORE_DATA
        case 0xc0000005: return NOACCESS;
        case 0xc0000008: return INVALID_HANDLE;
        case 0xc000000d: return INVALID_PARAMETER;
        case 0xc0000022: return ACCESS_DENIED;
        case 0xc000007f: return DISK_FULL;
        case 0xc00000b5: return 121; // STATUS_IO_TIMEOUT, ERROR_SEM_TIMEOUT
        case 0xc00000bb: return NOT_SUPPORTED;
        case 0xc0000120: return OPERATION_ABORTED;
        case 0xc000014b: return 109; // STATUS_PIPE_BROKEN, ERROR_BROKEN_PIPE
        case 0xc000020d: return 64; // STATUS_CONNECTION_RESET, ERROR_NETNAME_DELETED
        case 0xc0000236: return 1225; // STATUS_CONNECTION_REFUSED, ERROR_CONNECTION_REFUSED
        default: return 317; // ERROR_MR_MID_NOT_FOUND
    }
}

/** Gives the program the number of bytes of a finished request. Returns the error of the request, 0 for none. */
export function resultOf({ memory }: Guest, overlapped: number, count: number): number {
    const { internal, internalHigh } = OVERLAPPED[memory.pointerSize], status = memory.u32(overlapped + internal);
    if (count) memory.setU32(count, memory.u32(overlapped + internalHigh));
    // One that is still marked as pending is only asked about when it is known to be done.
    return status === STATUS_PENDING ? 0 : errorOfStatus(status);
}

/** For programs whose requests are all done when the function that made them returns. */
function getOverlappedResult(guest: Guest, _handle: number, overlapped: number, count: number): number {
    const { memory } = guest, { internal, size } = OVERLAPPED[memory.pointerSize];
    if (!memory.usable(overlapped, size)) return fail(guest, INVALID_PARAMETER);
    if (memory.u32(overlapped + internal) === STATUS_PENDING) return fail(guest, IO_INCOMPLETE);
    const error = resultOf(guest, overlapped, count);
    return fail(guest, error, +!error);
}

export const OVERLAPPED_RESULT_EXPORTS: SharedExports = {
    GetOverlappedResult: ["hppu:u", getOverlappedResult], GetOverlappedResultEx: ["hppuu:u", getOverlappedResult],
};
