/** ReadFile, WriteFile and their predecessors. */
import { ioTraceRing } from "../../core/debug/io-trace-ring";
import { LogCategory, Logger } from "../../core/logger";
import { fail, readHandle, type GuestMemory, type SharedExports } from "../guest";
import {
    ACCESS_DENIED, DISK_FULL, INVALID_HANDLE, INVALID_PARAMETER, NOACCESS, OPERATION_ABORTED, enqueue, type FileGuest,
} from "./file-guest";
import { FileObject, rightsOf } from "./file-object";
import { SHARE_READ, SHARE_WRITE } from "./file-sharing";
import { mirrorGuestLog } from "./guest-logs";
import { setEndOfFile } from "./open-files";
import { HANDLE_EOF, OVERLAPPED, STATUS_END_OF_FILE, STATUS_PENDING } from "./overlapped";

const INVALID_FUNCTION = 1, INVALID_USER_BUFFER = 1784;

/** The offsets of an OVERLAPPED that are no positions: FILE_WRITE_TO_END_OF_FILE and FILE_USE_FILE_POINTER_POSITION. */
const AT_END = -1, AT_POSITION = -2;

interface Request {
    readonly write: boolean;
    readonly handle: number;
    readonly file: FileObject;
    readonly buffer: number;
    readonly length: number;
    /** Where it starts in the file: a position, AT_END or AT_POSITION. */
    readonly offset: number;
    /** What the program has given to hear of the end, each 0 when it has not. */
    readonly count: number;
    readonly overlapped: number;
    readonly event: number;
    /** The program wants a packet at the completion port of the file. */
    readonly packet: boolean;
}

/** An address of the program is an index. For this turn only. */
function everything(memory: GuestMemory): Uint8Array {
    const { buffer, byteOffset, byteLength } = memory.data();
    return new Uint8Array(buffer, byteOffset, byteLength);
}

/** Runs a request in this turn. Returns the number of bytes, or -1 when the storage needs time for it. */
function transferNow({ files, memory }: FileGuest, { write, file: { vfsHandle }, buffer, length, offset }: Request): number {
    if (offset !== AT_POSITION) files.setPosition(vfsHandle, offset === AT_END ? files.getFileSize(vfsHandle.path) : offset, 0);
    return write ? files.writeSync(vfsHandle, memory.bytes(buffer, length))
        : files.readIntoSync(vfsHandle, everything(memory), buffer, length, "park-preferred") ?? -1;
}

/** Follows a call of `transferNow` that has returned -1. */
function transferLater({ files, memory }: FileGuest, { write, file: { vfsHandle }, buffer, length }: Request): Promise<number> {
    return write ? files.write(vfsHandle, memory.bytes(buffer, length).slice())
        : files.readInto(vfsHandle, () => everything(memory), buffer, length);
}

/** Tells the program how many bytes there were. Returns the error, 0 for none. */
function report({ kernel, memory }: FileGuest, count: number, overlapped: number, event: number, bytes: number, atEnd: boolean): number {
    if (count) memory.setU32(count, bytes);
    if (!overlapped) return 0;
    const { internal, internalHigh } = OVERLAPPED[memory.pointerSize];
    memory.setPointer(overlapped + internal, atEnd ? STATUS_END_OF_FILE : 0);
    memory.setPointer(overlapped + internalHigh, bytes);
    if (event) kernel.setEvent(event);
    return atEnd ? HANDLE_EOF : 0;
}

/** Ends a request that has transferred `bytes`. Returns its error, 0 for none. */
function finish(guest: FileGuest, request: Request, bytes: number): number {
    const { write, handle, file, buffer, length, count, overlapped, event, packet } = request, { ports } = guest.handles;
    if (write && bytes < length) return DISK_FULL;
    noteTransfer(guest, file, handle, write, length, bytes);
    if (write && bytes) mirrorGuestLog(file.vfsHandle.path, guest.memory.bytes(buffer, bytes));
    else if (bytes) guest.filled?.(buffer, bytes);
    const atEnd = !write && !bytes && length > 0, signalled = file.finished(!atEnd, overlapped !== 0, event !== 0);
    const error = report(guest, count, overlapped, event, bytes, atEnd);
    if (signalled) guest.transferred?.(handle);
    // A request that has failed at once posts nothing.
    if (overlapped && packet && !error) ports.finished(ports.of(file), bytes, overlapped, 0, true);
    return error;
}

/** For our own diagnostics. */
export function noteTransfer({ files }: FileGuest, { vfsHandle }: FileObject, handle: number, write: boolean, wanted: number, bytes: number): void {
    if (ioTraceRing.isEnabled()) ioTraceRing.record(write ? "write" : "read", handle, vfsHandle.path, files.tell(vfsHandle) - bytes, wanted, bytes);
    if (write || bytes === wanted) return;
    // A program that does not check it takes what was in its buffer for the contents of the file.
    const size = files.getFileSize(vfsHandle.path), position = files.tell(vfsHandle);
    if (position < size) Logger.warn(LogCategory.KERNEL32, `"${vfsHandle.path}" gave ${bytes} of ${wanted} bytes and is at ${position} of ${size}`);
}

/**
 * One request of a program, which is TRUE when it has succeeded. With `counted` the result is the number
 * of bytes, or -1. The calling thread waits while the storage works, also with a handle for overlapped
 * requests, whose owner has to expect that a request is done at once.
 */
function transfer(guest: FileGuest, write: boolean, handle: number, buffer: number, length: number, count: number, overlapped: number, counted = false): number {
    const { kernel, memory } = guest, failed = counted ? -1 : 0;
    if (count) {
        if (!memory.usable(count, 4)) return fail(guest, NOACCESS, failed);
        memory.setU32(count, 0);
    }
    let offset = AT_POSITION, event = 0;
    if (overlapped) {
        const at = OVERLAPPED[memory.pointerSize];
        if (!memory.usable(overlapped, at.size)) return fail(guest, NOACCESS, failed);
        offset = memory.i32(overlapped + at.offsetHigh) * 0x100000000 + memory.u32(overlapped + at.offset);
        event = readHandle(memory, overlapped + at.event);
        memory.setPointer(overlapped + at.internal, STATUS_PENDING);
    }
    // The lowest bit of the event asks for no completion packet, and the object manager does not look at it.
    const packet = event % 2 === 0;
    if (!packet) --event;

    const file = guest.handles.file(handle), device = file ? undefined : guest.device?.(handle);
    if (!file && !device) return fail(guest, INVALID_HANDLE, failed);
    if (file) {
        const opened = file instanceof FileObject;
        if (!((opened ? file.rights : rightsOf(file.access)) & (write ? SHARE_WRITE : SHARE_READ))) return fail(guest, ACCESS_DENIED, failed);
        if (!opened) return fail(guest, INVALID_FUNCTION, failed);
        // A handle for overlapped requests has no position, so each of them has to name one.
        const relative = offset === AT_POSITION ? !file.overlapped : offset === AT_END && write;
        if (offset < 0 ? !relative : offset > Number.MAX_SAFE_INTEGER) return fail(guest, INVALID_PARAMETER, failed);
        if (event && guest.handles.get(event)?.kind !== "event") return fail(guest, INVALID_HANDLE, failed);
    }
    if (length && !(write ? memory.readable(buffer, length) : memory.writable(buffer, length))) {
        return fail(guest, write ? INVALID_USER_BUFFER : NOACCESS, failed);
    }
    if (device) {
        const data = everything(memory).subarray(buffer, buffer + length), bytes = write ? device.write(data) : device.read(data);
        if (bytes === undefined) return fail(guest, ACCESS_DENIED, failed);
        report(guest, count, overlapped, event, bytes, false);
        return counted ? bytes : 1;
    }

    const opened = file as FileObject, request: Request = { write, handle, file: opened, buffer, length, offset, count, overlapped, event, packet };
    let bytes = !length ? 0 : opened.pending ? -1 : transferNow(guest, request);
    if (bytes >= 0) {
        const error = finish(guest, request, bytes);
        return error ? fail(guest, error, failed) : counted ? bytes : 1;
    }
    if (event) kernel.resetEvent(event);
    const queued = opened.pending !== undefined, tell = kernel.captureLastError();
    return guest.park(enqueue(guest, opened, async mounted => {
        if (queued) bytes = transferNow(guest, request);
        if (bytes < 0) bytes = await transferLater(guest, request);
        return mounted() ? finish(guest, request, bytes) : OPERATION_ABORTED;
    }).then(error => {
        if (error) tell(error);
        return error ? failed : counted ? bytes : 1;
    }));
}

const read = (guest: FileGuest, handle: number, buffer: number, length: number): number => transfer(guest, false, handle, buffer, length, 0, 0, true);

/** Writing nothing ends the file at its position. */
const write = (guest: FileGuest, handle: number, buffer: number, length: number): number =>
    length ? transfer(guest, true, handle, buffer, length, 0, 0, true) : setEndOfFile(guest, handle, -1, 0);

export const TRANSFER_EXPORTS: SharedExports<FileGuest> = {
    ReadFile: ["hpupp:u", (guest, handle, buffer, length, count, overlapped) => transfer(guest, false, handle, buffer, length, count, overlapped)],
    WriteFile: ["hpupp:u", (guest, handle, buffer, length, count, overlapped) => transfer(guest, true, handle, buffer, length, count, overlapped)],
    _lread: ["hpu:i", read], _hread: ["hpu:i", read], _lwrite: ["hpu:i", write], _hwrite: ["hpu:i", write],
};
