/** What programs do with an open file apart from reading and writing: its position, its end, its times. */
import { volumeSerialNumber } from "../../modules/kernel32/file-io-volume";
import { fileTimesOf } from "../../runtime/filesystem/file-time";
import type { VfsEntry, VfsFileHandle, VirtualFileSystem } from "../../runtime/filesystem/vfs";
import { fail, setLarge, type SharedExports } from "../guest";
import { giveAttributeData } from "./attributes";
import {
    ACCESS_DENIED, ARCHIVE, BAD_LENGTH, DIRECTORY, INVALID_HANDLE, INVALID_PARAMETER, NEGATIVE_SEEK, NOACCESS, OPERATION_ABORTED, enqueue, settle,
    type FileGuest, type OpenedFile,
} from "./file-guest";
import { FileObject, rightsOf } from "./file-object";
import { SHARE_WRITE } from "./file-sharing";
import { entryAt } from "./names";
import { USER_MAPPED_FILE } from "./sections";

const INVALID_DWORD = 0xffffffff, FILE_CURRENT = 1, FILE_END = 2;
const WRITE_ATTRIBUTES = 0x100;

function fileAt(guest: FileGuest, handle: number): FileObject | undefined {
    const file = guest.handles.file(handle);
    if (file instanceof FileObject) return file;
    guest.kernel.setLastError(INVALID_HANDLE);
    return undefined;
}

const pathOf = (file: OpenedFile): string => file instanceof FileObject ? file.vfsHandle.path : file.path;

/** What the storage knows of an open file. One that has lost its name keeps its size. */
const entryOf = ({ files }: FileGuest, file: OpenedFile): VfsEntry =>
    entryAt(files, pathOf(file)) ?? { path: pathOf(file), name: "", kind: "file", size: files.getFileSize(pathOf(file)), source: "overlay" };

/** Moves the position of a file. Returns the new one or, with the position unchanged, the negated error. */
export function seekTo(files: VirtualFileSystem, handle: VfsFileHandle, distance: number, origin: number, limit: number): number {
    if (origin > FILE_END) return -INVALID_PARAMETER;
    const next = distance + (origin === FILE_CURRENT ? files.tell(handle) : origin === FILE_END ? files.getFileSize(handle.path) : 0);
    return next < 0 ? -NEGATIVE_SEEK : next > limit ? -INVALID_PARAMETER : files.setPosition(handle, next, 0);
}

/**
 * Moves the position when the requests before this one are done, because they move it too. `give` tells the
 * program the new position and returns the result of the function, which is `failed` after an error.
 */
function seek(guest: FileGuest, file: FileObject, distance: number, origin: number, limit: number, failed: number, give: (position: number) => number): number {
    const { files, kernel } = guest;
    if (!file.pending) {
        const position = seekTo(files, file.vfsHandle, distance, origin, limit);
        return position < 0 ? fail(guest, -position, failed) : give(position);
    }
    const report = kernel.captureLastError(), generation = files.mountGeneration;
    function move(): number {
        const position = files.mountGeneration === generation ? seekTo(files, file.vfsHandle, distance, origin, limit) : -OPERATION_ABORTED;
        if (position >= 0) return give(position);
        report(-position);
        return failed;
    }
    return guest.park(file.pending.then(move, move));
}

function setFilePointer(guest: FileGuest, handle: number, low: number, high: number, origin: number): number {
    const { memory } = guest;
    if (origin > FILE_END) return fail(guest, INVALID_PARAMETER, INVALID_DWORD);
    const file = fileAt(guest, handle);
    if (!file) return INVALID_DWORD;
    if (high && !memory.usable(high, 4)) return fail(guest, NOACCESS, INVALID_DWORD);
    const distance = high ? memory.i32(high) * 0x100000000 + (low >>> 0) : low;
    return seek(guest, file, distance, origin, high ? Number.MAX_SAFE_INTEGER : INVALID_DWORD, INVALID_DWORD, position => {
        if (high) memory.setU32(high, Math.floor(position / 0x100000000));
        // Only the last error tells this position from a failure.
        if (position >>> 0 === INVALID_DWORD) guest.kernel.setLastError(0);
        return position >>> 0;
    });
}

function setFilePointerEx(guest: FileGuest, handle: number, distance: number, out: number, origin: number): number {
    const file = fileAt(guest, handle);
    if (!file) return 0;
    if (out && !guest.memory.usable(out, 8)) return fail(guest, NOACCESS);
    return seek(guest, file, distance, origin, Number.MAX_SAFE_INTEGER, 0, position => {
        if (out) setLarge(guest.memory, out, position);
        return 1;
    });
}

/** `done` when `change`, which needs a handle that may write and resolves to its error, has succeeded. It waits for the requests before it. */
function changeFile(
    guest: FileGuest, handle: number, change: (files: VirtualFileSystem, file: VfsFileHandle) => Promise<number | void>, failed = 0, done = 1,
): number {
    const { files } = guest, file = fileAt(guest, handle);
    if (!file) return failed;
    if (!(file.rights & SHARE_WRITE)) return fail(guest, ACCESS_DENIED, failed);
    return settle(guest, enqueue(guest, file, () => change(files, file.vfsHandle).then(error => error ?? 0)), failed, done);
}

export const setEndOfFile = (guest: FileGuest, handle: number, failed = 0, done = 1): number =>
    changeFile(guest, handle, async (files, file) => {
        const { path } = file, end = files.tell(file);
        // Its sections keep every byte of the file, also after the last view.
        if (guest.sections.isMapped(path) && end < files.getFileSize(path)) return USER_MAPPED_FILE;
        return files.truncateAt(path, end);
    }, failed, done);

const flushFileBuffers = (guest: FileGuest, handle: number): number => changeFile(guest, handle, (files, file) => files.commitWritten(file.path));

/** Size and times of an open file or directory, or undefined after an error. */
function query(guest: FileGuest, handle: number): VfsEntry | undefined {
    const file = guest.handles.file(handle);
    if (file) return entryOf(guest, file);
    guest.kernel.setLastError(INVALID_HANDLE);
    return undefined;
}

function getFileSize(guest: FileGuest, handle: number, high: number): number {
    const entry = query(guest, handle);
    if (!entry) return INVALID_DWORD;
    if (high) guest.memory.setU32(high, Math.floor(entry.size / 0x100000000));
    if (entry.size >>> 0 === INVALID_DWORD) guest.kernel.setLastError(0);
    return entry.size >>> 0;
}

function getFileSizeEx(guest: FileGuest, handle: number, out: number): number {
    const entry = query(guest, handle);
    if (!entry) return 0;
    if (!guest.memory.usable(out, 8)) return fail(guest, NOACCESS);
    setLarge(guest.memory, out, entry.size);
    return 1;
}

function getFileTime(guest: FileGuest, handle: number, creation: number, access: number, write: number): number {
    const { memory } = guest, entry = query(guest, handle);
    if (!entry) return 0;
    if ([creation, access, write].some(address => address && !memory.usable(address, 8))) return fail(guest, NOACCESS);
    const times = fileTimesOf(entry), to = memory.data();
    if (creation) to.setBigUint64(creation, times.creation, true);
    if (access) to.setBigUint64(access, times.access, true);
    if (write) to.setBigUint64(write, times.write, true);
    return 1;
}

function setFileTime(guest: FileGuest, handle: number, creation: number, access: number, write: number): number {
    const { files, memory } = guest, file = guest.handles.file(handle);
    if (!file) return fail(guest, INVALID_HANDLE);
    const granted = file instanceof FileObject ? file.vfsHandle.access : file.access;
    if (!(granted & WRITE_ATTRIBUTES) && !(rightsOf(granted) & SHARE_WRITE)) return fail(guest, ACCESS_DENIED);
    const given = (address: number) => address ? BigInt(memory.u32(address + 4)) << 32n | BigInt(memory.u32(address)) : 0n;
    const times = { creation: given(creation), access: given(access), write: given(write) };
    if (file instanceof FileObject) files.setTimesByHandle(file.vfsHandle, times);
    else files.setTimes(file.path, times);
    return 1;
}

/** BY_HANDLE_FILE_INFORMATION: WIN32_FILE_ATTRIBUTE_DATA with the serial number before the size, then links and file index. */
const BY_HANDLE_BYTES = 52, SERIAL_AT = 28, SIZE_HIGH_AT = 32, SIZE_LOW_AT = 36, LINKS_AT = 40, INDEX_HIGH_AT = 44, INDEX_LOW_AT = 48;

/** The storage numbers no files. Programs compare the number to see whether two handles are of one file. */
function fileIndex(path: string, seed: number): number {
    let hash = seed;
    for (const letter of path.toLowerCase()) hash = Math.imul(hash ^ letter.codePointAt(0)!, 0x01000193);
    return hash >>> 0;
}

function getFileInformationByHandle(guest: FileGuest, handle: number, out: number): number {
    const { memory } = guest, entry = query(guest, handle);
    if (!entry) return 0;
    if (!memory.usable(out, BY_HANDLE_BYTES)) return fail(guest, NOACCESS);
    giveAttributeData(guest, out, entry);
    memory.setU32(out + SERIAL_AT, volumeSerialNumber(entry.path));
    memory.setU32(out + SIZE_HIGH_AT, Math.floor(entry.size / 0x100000000));
    memory.setU32(out + SIZE_LOW_AT, entry.size >>> 0);
    memory.setU32(out + LINKS_AT, 1);
    memory.setU32(out + INDEX_HIGH_AT, fileIndex(entry.path, 0x811c9dc5));
    memory.setU32(out + INDEX_LOW_AT, fileIndex(entry.path, 0x9e3779b9));
    return 1;
}

const BASIC_INFO = 0, STANDARD_INFO = 1, BASIC_INFO_BYTES = 40, STANDARD_INFO_BYTES = 24;

/** FILE_BASIC_INFO and FILE_STANDARD_INFO. The storage has nothing to say for the other classes. */
function getFileInformationByHandleEx(guest: FileGuest, handle: number, kind: number, out: number, size: number): number {
    const { memory } = guest, entry = query(guest, handle);
    if (!entry) return 0;
    if (kind !== BASIC_INFO && kind !== STANDARD_INFO) return fail(guest, INVALID_PARAMETER);
    const bytes = kind === BASIC_INFO ? BASIC_INFO_BYTES : STANDARD_INFO_BYTES;
    if (size < bytes) return fail(guest, BAD_LENGTH);
    if (!memory.writable(out, bytes)) return fail(guest, NOACCESS);
    const to = memory.data(), directory = entry.kind === "dir";
    if (kind === BASIC_INFO) {
        const { creation, access, write } = fileTimesOf(entry);
        for (const [i, time] of [creation, access, write, write].entries()) to.setBigUint64(out + i * 8, time, true);
        memory.setU32(out + 32, directory ? DIRECTORY : ARCHIVE);
        memory.setU32(out + 36, 0);
        return 1;
    }
    setLarge(guest.memory, out, entry.size); // AllocationSize
    setLarge(guest.memory, out + 8, entry.size);
    memory.setU32(out + 16, 1);
    to.setUint8(out + 20, +guest.sharing.isDoomed(entry.path));
    to.setUint8(out + 21, +directory);
    return 1;
}

const TYPE_DISK = 1, TYPE_CHARACTERS = 2, TYPE_PIPE = 3;

function getFileType(guest: FileGuest, handle: number): number {
    if (guest.handles.file(handle)) return TYPE_DISK;
    // GetStdHandle gives 0 to a program without input, and 0 is no handle.
    if (handle && guest.device?.(handle)) return TYPE_CHARACTERS;
    return guest.handles.get(handle)?.kind === "socket" ? TYPE_PIPE : fail(guest, INVALID_HANDLE);
}

export const OPEN_FILE_EXPORTS: SharedExports<FileGuest> = {
    GetFileType: ["h:u", getFileType],
    SetFilePointer: ["hipu:u", setFilePointer], SetFilePointerEx: ["hqpu:u", setFilePointerEx],
    _llseek: ["hiu:u", (guest, handle, distance, origin) => setFilePointer(guest, handle, distance, 0, origin)],
    SetEndOfFile: ["h:u", (guest, handle) => setEndOfFile(guest, handle)], FlushFileBuffers: ["h:u", flushFileBuffers],
    GetFileSize: ["hp:u", getFileSize], GetFileSizeEx: ["hp:u", getFileSizeEx],
    GetFileTime: ["hppp:u", getFileTime], SetFileTime: ["hppp:u", setFileTime],
    GetFileInformationByHandle: ["hp:u", getFileInformationByHandle], GetFileInformationByHandleEx: ["hupu:u", getFileInformationByHandleEx],
};
