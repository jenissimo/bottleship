/** CreateFile, and OpenFile, _lopen and _lcreat, which open files through it. */
import { unixToDosDateTime } from "@bottleship/formats/zip";
import { LogCategory, Logger } from "../../core/logger";
import type { DirectoryFileHandle } from "../../core/resources/system-resource-provider";
import { searchFile } from "../../modules/kernel32/file-io-path";
import { unixTimesOf } from "../../runtime/filesystem/file-time";
import { ansiAndWide, fail, readText, writeText, type SharedExports } from "../guest";
import {
    ACCESS_DENIED, ALREADY_EXISTS, CREATE_ALWAYS, CREATE_NEW, FILE_EXISTS, FILE_NOT_FOUND, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE,
    INVALID_PARAMETER, NO_SYSTEM_RESOURCES, NOACCESS, NOT_A_DIRECTORY, OPEN_ALWAYS, OPEN_EXISTING, PATH_NOT_FOUND, settle, TRUNCATE_EXISTING, type FileGuest,
} from "./file-guest";
import { BACKUP_SEMANTICS, closeFile, DELETE_ON_CLOSE, FileObject, OVERLAPPED, rightsOf, SEQUENTIAL_SCAN } from "./file-object";
import { SHARE_ALL, SHARE_DELETE, SHARE_READ, SHARE_WRITE } from "./file-sharing";
import { deleteNamed } from "./moves";
import { endsWithBackslash, entryAt, isDriveRoot, readName } from "./names";

type Opened = FileObject | DirectoryFileHandle;

/** What CreateFile refuses before it looks at the name. */
const isValidRequest = (access: number, share: number, mode: number): boolean =>
    mode >= CREATE_NEW && mode <= TRUNCATE_EXISTING && (share & ~SHARE_ALL) === 0 && (mode !== TRUNCATE_EXISTING || (access & GENERIC_WRITE) !== 0);

/** The open file or directory, or the error. After a success the last error tells whether the file existed. */
function open(guest: FileGuest, name: string, access: number, share: number, mode: number, flags: number): Opened | number {
    const { files, sections, sharing, kernel } = guest, path = files.resolvePath(name), entry = entryAt(files, path);
    const backslash = endsWithBackslash(name);
    if (entry?.kind === "dir") {
        if (!(flags & BACKUP_SEMANTICS)) return backslash ? PATH_NOT_FOUND : ACCESS_DENIED;
        if (mode === TRUNCATE_EXISTING) return INVALID_PARAMETER;
        if (mode !== OPEN_EXISTING && mode !== OPEN_ALWAYS) return FILE_EXISTS;
        kernel.setLastError(mode === OPEN_ALWAYS ? ALREADY_EXISTS : 0);
        return { kind: "directory-file", path, access, overlapped: (flags & OVERLAPPED) !== 0, ioSignaled: true };
    }
    const creates = mode !== OPEN_EXISTING && mode !== TRUNCATE_EXISTING;
    if (!entry) {
        const missing = files.missingError(path);
        if (missing !== FILE_NOT_FOUND || !creates) return missing;
    }
    if (backslash) return NOT_A_DIRECTORY;
    if (entry && mode === CREATE_NEW) return sharing.isDoomed(path) ? ACCESS_DENIED : FILE_EXISTS;

    const rights = rightsOf(access) | (flags & DELETE_ON_CLOSE ? SHARE_DELETE : 0);
    // Whoever cuts off a file needs the consent of those who have it open, even if it does not write afterwards.
    const cuts = entry && (mode === CREATE_ALWAYS || mode === TRUNCATE_EXISTING) ? SHARE_WRITE : 0;
    const opening = { rights: rights | cuts, share }, refused = sharing.refusal(path, opening) || sections.refusal(path, opening, cuts !== 0);
    if (refused) return refused;
    // Never a promise: the program holds locks of its C runtime around this call and does not expect another thread to run.
    const handle = files.openSync(path, access, mode);
    if (!handle) return files.classifyOpenFailure(path, mode);
    if (flags & SEQUENTIAL_SCAN) handle.sequentialFlag = true;
    const file = new FileObject(handle, flags);
    file.leave = sharing.enter(path, { rights, share, deletes: (flags & DELETE_ON_CLOSE) !== 0 });
    kernel.setLastError(entry && (mode === CREATE_ALWAYS || mode === OPEN_ALWAYS) ? ALREADY_EXISTS : 0);
    return file;
}

function handleOf(guest: FileGuest, opened: Opened | number): number {
    if (typeof opened === "number") return fail(guest, opened, INVALID_HANDLE_VALUE);
    const handle = guest.handles.addFile(opened);
    if (handle) return handle;
    if (opened instanceof FileObject) void closeFile(guest, opened);
    return fail(guest, NO_SYSTEM_RESOURCES, INVALID_HANDLE_VALUE);
}

function openHandle(guest: FileGuest, name: string, access: number, share: number, mode: number, flags: number): number {
    const device = guest.openDevice?.(name);
    if (device) {
        guest.kernel.setLastError(0);
        return device;
    }
    const opened = open(guest, name, access, share, mode, flags), handle = handleOf(guest, opened);
    Logger.log(LogCategory.KERNEL32, `CreateFile("${name}", access=0x${access.toString(16)}, share=${share}, mode=${mode}) -> ` +
        (typeof opened === "number" ? `error ${opened}` : `0x${handle.toString(16)}${opened instanceof FileObject ? ` from ${opened.vfsHandle.source}` : ", a directory"}`));
    return handle;
}

const createFile = (wide: boolean) => (
    guest: FileGuest, address: number, access: number, share: number, _security: number, mode: number, flags: number, _template: number,
): number => {
    if (!isValidRequest(access, share, mode)) return fail(guest, INVALID_PARAMETER, INVALID_HANDLE_VALUE);
    const name = readName(guest, address, wide);
    return name === undefined ? INVALID_HANDLE_VALUE : openHandle(guest, name, access, share, mode, flags);
};

const OF_PARSE = 0x100, OF_DELETE = 0x200, OF_VERIFY = 0x400, OF_CREATE = 0x1000, OF_EXIST = 0x4000, OF_REOPEN = 0x8000;
const HFILE_ERROR = -1, INVALID_DATA = 13;

/** OFSTRUCT: cBytes, fFixedDisk, nErrCode, the DOS date and time in Reserved1 and Reserved2, szPathName. */
const OFSTRUCT_BYTES = 136, ERROR_AT = 2, DATE_AT = 4, TIME_AT = 6, NAME_AT = 8, NAME_BYTES = 128;

/** The access that the lowest two bits of a style ask for, and what its OF_SHARE_ bits allow others. */
const accessOf = (style: number): number => [GENERIC_READ, GENERIC_WRITE, GENERIC_READ | GENERIC_WRITE, GENERIC_READ][style & 3]! >>> 0;
const shareOf = (style: number): number => [SHARE_READ | SHARE_WRITE, 0, SHARE_READ, SHARE_WRITE][(style >> 4) & 7] ?? SHARE_READ | SHARE_WRITE;

function openFile(guest: FileGuest, address: number, info: number, style: number): number {
    const { files, memory } = guest, creates = (style & OF_CREATE) !== 0;
    if (!memory.usable(info, OFSTRUCT_BYTES)) return fail(guest, NOACCESS, HFILE_ERROR);
    const noteError = (error: number) => { memory.data().setUint16(info + ERROR_AT, error, true); };
    function refuse(error: number): number {
        noteError(error);
        return fail(guest, error, HFILE_ERROR);
    }
    function succeed(result: number, written = 0): number {
        const to = memory.data();
        to.setUint8(info, OFSTRUCT_BYTES);
        to.setUint8(info + 1, 1); // a fixed disk
        noteError(0);
        to.setUint16(info + DATE_AT, written >>> 16, true);
        to.setUint16(info + TIME_AT, written & 0xffff, true);
        guest.kernel.setLastError(0);
        return result;
    }
    const given = style & OF_REOPEN ? readText(memory, info + NAME_AT, false, NAME_BYTES) : readName(guest, address, false);
    if (!given) return refuse(INVALID_DATA);
    const name = creates || style & OF_PARSE ? given : searchFile(files, given) ?? given;
    const full = files.resolvePath(name) + (endsWithBackslash(name) && !isDriveRoot(name) ? "\\" : "");
    if (full.length >= NAME_BYTES) return refuse(INVALID_DATA);
    writeText(memory, info + NAME_AT, NAME_BYTES, full, false);
    if (style & OF_PARSE) return succeed(0);
    if (style & OF_DELETE && !creates) {
        const deleted = deleteNamed(guest, name);
        if (typeof deleted === "number") return deleted ? refuse(deleted) : succeed(1);
        return settle(guest, deleted.then(error => {
            noteError(error);
            return error;
        }), HFILE_ERROR);
    }
    const access = creates ? (GENERIC_READ | GENERIC_WRITE) >>> 0 : accessOf(style);
    const opened = open(guest, name, access, shareOf(style), creates ? CREATE_ALWAYS : OPEN_EXISTING, 0);
    if (!(opened instanceof FileObject)) return refuse(typeof opened === "number" ? opened : ACCESS_DENIED);
    const written = unixToDosDateTime(unixTimesOf(files.statEntry(full)).write), before = memory.data();
    const changed = !creates && (style & OF_VERIFY) !== 0 && (style & OF_REOPEN) !== 0 &&
        (before.getUint16(info + DATE_AT, true) << 16 | before.getUint16(info + TIME_AT, true)) >>> 0 !== written;
    if (changed || style & OF_EXIST) {
        void closeFile(guest, opened);
        return succeed(changed ? HFILE_ERROR : 1, written);
    }
    succeed(0, written);
    return handleOf(guest, opened);
}

function lopen(guest: FileGuest, address: number, style: number): number {
    const name = readName(guest, address, false);
    return name === undefined ? HFILE_ERROR : openHandle(guest, name, accessOf(style), shareOf(style), OPEN_EXISTING, 0);
}

function lcreat(guest: FileGuest, address: number, _attributes: number): number {
    const name = readName(guest, address, false);
    return name === undefined ? HFILE_ERROR : openHandle(guest, name, (GENERIC_READ | GENERIC_WRITE) >>> 0, SHARE_READ | SHARE_WRITE, CREATE_ALWAYS, 0);
}

export const CREATE_FILE_EXPORTS: SharedExports<FileGuest> = {
    ...ansiAndWide<FileGuest>("CreateFile", "puupuuh:h", createFile),
    OpenFile: ["ppu:i", openFile], _lopen: ["pi:i", lopen], _lcreat: ["pi:i", lcreat],
};
