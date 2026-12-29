/**
 * VC9 CRT file/time I/O — find64, stat64, file64, time64.
 */

import { Mem } from "../core/memory/mem-accessor";
import { System } from "../core/system";
import type { VfsEntry } from "../runtime/filesystem/vfs";
import { unixTimesOf, type UnixTimes } from "../runtime/filesystem/file-time";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { getCPU } from "../core/thunking/thunk-utils";
import { formatAsctime } from "./crt-time";
import { int64Argument, returnInt64 } from "./crt-int64";
import { readCrtWString, withCrtReadFault } from "./crt-checked-strings";

export interface Vc9IoHost {
    process: { v86: unknown };
    readCString(ptr: number, maxLen?: number): string;
    setErrno(code: number): boolean;
    statImpl(pathPtr: number, structPtr: number, wide: boolean): number;
    fseek(filePtr: number, offset: number, origin: number): number;
    ftell(filePtr: number): number;
    tell(fd: number): number;
    filelength(fd: number): number;
    pathOf(fd: number): string | undefined;
    malloc(size: number): number;
    writeCString(ptr: number, value: string): void;
    memset(ptr: number, val: number, size: number): number;
}

interface FindState {
    entries: VfsEntry[];
    index: number;
}

// @participant(msvcrt)
let nextFindHandle = 0x4000;
// @refuse(an open _findfirst search holds a directory listing)
const findHandles = new Map<number, FindState>();

/** Drop trailing fraction zeros but KEEP the decimal point (CRT _cropzeros stops on it). */
function cropZeros(s: string): string {
    const dot = s.indexOf(".");
    if (dot < 0) return s;
    let end = s.length;
    while (end > dot + 1 && s[end - 1] === "0") end--;
    return s.slice(0, end);
}

/** Fortran-G formatting used by _gcvt (see the export below for the contract). */
export function gcvtFormat(val: number, ndec: number): string {
    if (Number.isNaN(val)) return "1.#QNAN";
    if (!Number.isFinite(val)) return (val < 0 ? "-" : "") + "1.#INF";
    const nd = Math.min(100, Math.max(1, ndec | 0));
    const neg = val < 0 || Object.is(val, -0);
    const abs = Math.abs(val);
    const es = abs.toExponential(nd - 1);
    const eIdx = es.indexOf("e");
    const exp10 = abs === 0 ? 0 : parseInt(es.slice(eIdx + 1), 10);
    const decpt = abs === 0 ? 1 : exp10 + 1;
    const magnitude = decpt - 1;
    let body: string;
    if (abs !== 0 && (magnitude < -1 || magnitude > nd - 1)) {
        body = cropZeros(es.slice(0, eIdx))
            + "e" + (exp10 < 0 ? "-" : "+")
            + String(Math.abs(exp10)).padStart(3, "0");
    } else {
        body = cropZeros(abs.toFixed(Math.min(100, Math.max(0, nd - decpt))));
    }
    return (neg ? "-" : "") + body;
}

function parseFilespec(filespec: string): { dir: string; pattern: string } {
    const normalized = filespec.replace(/\//g, "\\");
    const slash = normalized.lastIndexOf("\\");
    if (slash < 0) {
        // "C:*.gro" is drive-RELATIVE — the drive's current directory, not its root.
        const driveRelative = normalized.match(/^([A-Za-z]:)(.*)$/);
        if (driveRelative) return { dir: driveRelative[1]!, pattern: driveRelative[2] || "*" };
        return { dir: ".", pattern: normalized };
    }
    const dir = normalized.slice(0, slash);
    const pattern = normalized.slice(slash + 1);
    // The separator is load-bearing: "C:\*" is the drive ROOT, while a bare "C:"
    // is the drive's current directory — dropping it silently enumerates the CWD.
    if (dir === "") return { dir: "\\", pattern };
    if (/^[A-Za-z]:$/.test(dir)) return { dir: `${dir}\\`, pattern };
    return { dir, pattern };
}

function matchWildcard(name: string, pattern: string): boolean {
    if (pattern === "*" || pattern === "*.*") return true;
    const re = new RegExp(
        "^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$",
        "i",
    );
    return re.test(name);
}

/**
 * _A_* file-attribute bits used by _finddata_t.attrib — these are the Win32
 * FILE_ATTRIBUTE_* values, NOT the st_mode bits of struct _stat. Code that
 * separates files from subdirectories in a directory walk tests _A_SUBDIR, so a
 * mode-style value here reads as "no subdirectories exist".
 */
const A_NORMAL = 0x00;
const A_SUBDIR = 0x10;
const A_ARCH = 0x20;

/** __finddata64i32_t — attrib @0, 3×__time64_t, size @32, char name[260] @36. */
export const FINDDATA64I32_OFFSETS = {
    attrib: 0, time_create: 8, time_access: 16, time_write: 24, size: 32, name: 36,
} as const;
const FINDDATA64I32_SIZE = 296;
const FINDDATA64I32_NAME_CHARS = 260;

/** struct _finddata_t — attrib @0, 3×__time32_t, size @16, char name[260] @20. */
export const FINDDATA32_OFFSETS = {
    attrib: 0, time_create: 4, time_access: 8, time_write: 12, size: 16, name: 20,
} as const;
const FINDDATA32_SIZE = 280;
const FINDDATA32_NAME_CHARS = 260;

function findAttrib(entry: VfsEntry): number {
    return entry.kind === "dir" ? A_SUBDIR : (A_NORMAL | A_ARCH);
}

/** Write a file time (see file-time.ts) as a time_t at `offset`; `wide` selects
 *  the 64-bit __time64_t layout. */
function writeTimeT(structPtr: number, offset: number, wide: boolean, time: number): void {
    Mem.writeUint32(structPtr + offset, time);
    if (wide) Mem.writeUint32(structPtr + offset + 4, 0);
}

function writeFindName(structPtr: number, offset: number, chars: number, name: string): void {
    const nameBytes = new Uint8Array(chars);
    const nameLen = Math.min(name.length, chars - 1);
    for (let i = 0; i < nameLen; i++) nameBytes[i] = name.charCodeAt(i) & 0xff;
    Mem.writeBytes(structPtr + offset, nameBytes);
}

/** _finddata64i32_t: 64-bit timestamps, 32-bit size, char name[260]. */
function fillFindData64i32(structPtr: number, entry: VfsEntry, host: Vc9IoHost): void {
    host.memset(structPtr, 0, FINDDATA64I32_SIZE);
    writeFindName(structPtr, FINDDATA64I32_OFFSETS.name, FINDDATA64I32_NAME_CHARS, entry.name);
    Mem.writeUint32(structPtr + FINDDATA64I32_OFFSETS.size, entry.size >>> 0);
    Mem.writeUint32(structPtr + FINDDATA64I32_OFFSETS.attrib, findAttrib(entry));
    const { creation, access, write } = unixTimesOf(entry);
    writeTimeT(structPtr, FINDDATA64I32_OFFSETS.time_create, true, creation);
    writeTimeT(structPtr, FINDDATA64I32_OFFSETS.time_access, true, access);
    writeTimeT(structPtr, FINDDATA64I32_OFFSETS.time_write, true, write);
}

function fillFindData32(structPtr: number, entry: VfsEntry, host: Vc9IoHost): void {
    host.memset(structPtr, 0, FINDDATA32_SIZE);
    writeFindName(structPtr, FINDDATA32_OFFSETS.name, FINDDATA32_NAME_CHARS, entry.name);
    Mem.writeUint32(structPtr + FINDDATA32_OFFSETS.size, entry.size >>> 0);
    Mem.writeUint32(structPtr + FINDDATA32_OFFSETS.attrib, findAttrib(entry));
    const { creation, access, write } = unixTimesOf(entry);
    writeTimeT(structPtr, FINDDATA32_OFFSETS.time_create, false, creation);
    writeTimeT(structPtr, FINDDATA32_OFFSETS.time_access, false, access);
    writeTimeT(structPtr, FINDDATA32_OFFSETS.time_write, false, write);
}

/** `times` are where creation, access and write stand. */
interface FindLayout { times: readonly [number, number, number]; time64: boolean; size: number; size64: boolean; name: number; wide: boolean; bytes: number }

export const FIND_LAYOUTS = {
    finddata64: { times: [8, 16, 24], time64: true, size: 32, size64: true, name: 40, wide: false, bytes: 300 },
    finddatai64: { times: [4, 8, 12], time64: false, size: 16, size64: true, name: 24, wide: false, bytes: 284 },
    wfinddata32: { times: [4, 8, 12], time64: false, size: 16, size64: false, name: 20, wide: true, bytes: 540 },
    wfinddatai64: { times: [4, 8, 12], time64: false, size: 16, size64: true, name: 24, wide: true, bytes: 544 },
    wfinddata64i32: { times: [8, 16, 24], time64: true, size: 32, size64: false, name: 36, wide: true, bytes: 556 },
    wfinddata64: { times: [8, 16, 24], time64: true, size: 32, size64: true, name: 40, wide: true, bytes: 560 },
} as const satisfies Record<string, FindLayout>;

function fillFindLayout(layout: FindLayout): (structPtr: number, entry: VfsEntry, host: Vc9IoHost) => void {
    return (structPtr, entry, host) => {
        host.memset(structPtr, 0, layout.bytes);
        if (layout.wide) {
            const n = Math.min(entry.name.length, 259);
            for (let i = 0; i < n; i++) Mem.writeUint16(structPtr + layout.name + i * 2, entry.name.charCodeAt(i));
        } else {
            writeFindName(structPtr, layout.name, 260, entry.name);
        }
        Mem.writeUint32(structPtr + layout.size, entry.size >>> 0);
        if (layout.size64) Mem.writeUint32(structPtr + layout.size + 4, Math.floor(entry.size / 0x100000000) >>> 0);
        Mem.writeUint32(structPtr, findAttrib(entry));
        const { creation, access, write } = unixTimesOf(entry);
        writeTimeT(structPtr, layout.times[0], layout.time64, creation);
        writeTimeT(structPtr, layout.times[1], layout.time64, access);
        writeTimeT(structPtr, layout.times[2], layout.time64, write);
    };
}

/*
 * struct _stat family. st_mode is an `unsigned short` at +6 — it follows
 * `_dev_t st_dev` (4) + `_ino_t st_ino` (2) — and every variant keeps that
 * prefix; only st_size's width/offset and the time_t width differ. A mode
 * written as a dword at +4 lands in st_ino and leaves st_mode zero, so
 * `st_mode & _S_IFDIR` / `& _S_IFREG` are false for everything and a directory
 * probe can never succeed.
 */
export const STAT32_OFFSETS = {
    st_dev: 0, st_ino: 4, st_mode: 6, st_nlink: 8, st_uid: 10, st_gid: 12,
    st_rdev: 16, st_size: 20, st_atime: 24, st_mtime: 28, st_ctime: 32,
} as const;
/** _stat64i32: 64-bit time_t, 32-bit st_size. */
export const STAT64I32_OFFSETS = {
    st_dev: 0, st_ino: 4, st_mode: 6, st_nlink: 8, st_uid: 10, st_gid: 12,
    st_rdev: 16, st_size: 20, st_atime: 24, st_mtime: 32, st_ctime: 40,
} as const;
/** __stat64: 64-bit time_t AND 64-bit st_size (8-aligned, hence the gap at +20). */
export const STAT64_OFFSETS = {
    st_dev: 0, st_ino: 4, st_mode: 6, st_nlink: 8, st_uid: 10, st_gid: 12,
    st_rdev: 16, st_size: 24, st_atime: 32, st_mtime: 40, st_ctime: 48,
} as const;
/** _stati64: 32-bit time_t, 64-bit st_size — the classic msvcrt large-file variant. */
export const STATI64_OFFSETS = {
    st_dev: 0, st_ino: 4, st_mode: 6, st_nlink: 8, st_uid: 10, st_gid: 12,
    st_rdev: 16, st_size: 24, st_atime: 32, st_mtime: 36, st_ctime: 40,
} as const;

const S_IFDIR = 0x4000;
const S_IFREG = 0x8000;
/** rwx for owner + the group/other copies the CRT makes; _S_IEXEC only for dirs. */
const MODE_FILE = S_IFREG | 0x1b6;      // 0x81b6 — rw-rw-rw-
const MODE_DIR = S_IFDIR | 0x1ff;       // 0x41ff — rwxrwxrwx

/** st_mode/st_nlink/st_size/times, written at the offsets of the requested variant. */
export function fillStatStruct(
    structPtr: number,
    offsets: typeof STAT32_OFFSETS | typeof STAT64I32_OFFSETS | typeof STAT64_OFFSETS | typeof STATI64_OFFSETS,
    totalSize: number,
    size: number,
    isDir: boolean,
    memset: (ptr: number, val: number, size: number) => unknown,
    { creation, access, write }: UnixTimes = unixTimesOf(null),
): void {
    memset(structPtr, 0, totalSize);
    Mem.writeUint16(structPtr + offsets.st_mode, isDir ? MODE_DIR : MODE_FILE);
    Mem.writeUint16(structPtr + offsets.st_nlink, 1);
    Mem.writeUint32(structPtr + offsets.st_size, isDir ? 0 : size >>> 0);
    // A 64-bit st_size is what pushes st_atime 8 bytes past it; a 32-bit one leaves 4.
    if (offsets.st_atime - offsets.st_size === 8) Mem.writeUint32(structPtr + offsets.st_size + 4, 0);
    // 64-bit time_t is what puts st_mtime 8 bytes after st_atime; _stat's is 4.
    const wideTime = offsets.st_mtime - offsets.st_atime === 8;
    writeTimeT(structPtr, offsets.st_atime, wideTime, access);
    writeTimeT(structPtr, offsets.st_mtime, wideTime, write);
    writeTimeT(structPtr, offsets.st_ctime, wideTime, creation);
}

/** __stat64 (56 bytes) — 64-bit st_size. */
function fillStat64(structPtr: number, size: number, isDir: boolean, host: Vc9IoHost, times?: UnixTimes): void {
    fillStatStruct(structPtr, STAT64_OFFSETS, 56, size, isDir, host.memset.bind(host), times);
}

/** _stat64i32 (48 bytes) — the layout `_stat64i32`/`_fstat64i32` actually take. */
function fillStat64i32(structPtr: number, size: number, isDir: boolean, host: Vc9IoHost, times?: UnixTimes): void {
    fillStatStruct(structPtr, STAT64I32_OFFSETS, 48, size, isDir, host.memset.bind(host), times);
}

/** struct _stati64 (48 bytes) — 64-bit st_size, 32-bit time_t. */
function fillStati64(structPtr: number, size: number, isDir: boolean, host: Vc9IoHost, times?: UnixTimes): void {
    fillStatStruct(structPtr, STATI64_OFFSETS, 48, size, isDir, host.memset.bind(host), times);
}

/** struct _stat (36 bytes) — 32-bit time_t and st_size. */
function fillStat32(structPtr: number, size: number, isDir: boolean, host: Vc9IoHost, times?: UnixTimes): void {
    fillStatStruct(structPtr, STAT32_OFFSETS, 36, size, isDir, host.memset.bind(host), times);
}

/**
 * asctime's string scratch and _localtime64's struct tm are SEPARATE statics, as
 * in the real CRT: asctime(localtime(t)) is a legal call, and one shared buffer
 * has the formatted text land on top of the tm being read.
 */
// @participant(msvcrt)
let asctimeBuf = 0;
// @participant(msvcrt)
let localtime64Buf = 0;

export interface Vc9IoStatics { nextFindHandle: number; asctimeBuf: number; localtime64Buf: number }

export function openFindHandleCount(): number {
    return findHandles.size;
}

export function captureVc9IoStatics(): Vc9IoStatics {
    return { nextFindHandle, asctimeBuf, localtime64Buf };
}

export function restoreVc9IoStatics(s: Vc9IoStatics): void {
    findHandles.clear();
    nextFindHandle = s.nextFindHandle;
    asctimeBuf = s.asctimeBuf;
    localtime64Buf = s.localtime64Buf;
}

/** Both live in memory Process.reset() rewinds — forget them with it (see crt-time). */
export function resetVc9TimeStatics(): void {
    asctimeBuf = 0;
    localtime64Buf = 0;
}

export function registerVc9IoExports(exports: Record<string, ThunkImplementation>, host: Vc9IoHost): void {
    /** Path stat shared by every by-name variant: a directory is a legal stat target. */
    const statByPath = (
        pathPtr: number,
        structPtr: number,
        fill: (ptr: number, size: number, isDir: boolean, h: Vc9IoHost, times?: UnixTimes) => void,
    ): number => {
        if (!pathPtr || !structPtr) {
            host.setErrno(22);
            return -1;
        }
        const path = host.readCString(pathPtr, 512);
        const vfs = System.getInstance().fileSystem;
        if (vfs.directoryExists(path)) {
            fill(structPtr, 0, true, host);
            return 0;
        }
        if (!(vfs.hasRomFile(path) || vfs.openSync(path, 0x80000000, 3) !== null)) {
            host.setErrno(2);
            return -1;
        }
        fill(structPtr, vfs.getFileSize(path), false, host, unixTimesOf(vfs.statEntry(path)));
        return 0;
    };
    const statByFd = (
        fd: number,
        structPtr: number,
        fill: (ptr: number, size: number, isDir: boolean, h: Vc9IoHost, times?: UnixTimes) => void,
    ): number => {
        if (!structPtr) {
            host.setErrno(22);
            return -1;
        }
        const len = host.filelength(fd);
        if (len < 0) {
            host.setErrno(9);
            return -1;
        }
        const path = host.pathOf(fd);
        fill(structPtr, len, false, host, unixTimesOf(path === undefined ? null : System.getInstance().fileSystem.statEntry(path)));
        return 0;
    };

    exports["_stat64i32"] = (_ctx, _mem, args) => statByPath(args[0] ?? 0, args[1] ?? 0, fillStat64i32);
    exports["_stat64"] = (_ctx, _mem, args) => statByPath(args[0] ?? 0, args[1] ?? 0, fillStat64);
    exports["_fstat64i32"] = (_ctx, _mem, args) => statByFd(args[0] ?? 0, args[1] ?? 0, fillStat64i32);
    exports["_fstat64"] = (_ctx, _mem, args) => statByFd(args[0] ?? 0, args[1] ?? 0, fillStat64);
    exports["_fstat"] = (_ctx, _mem, args) => statByFd(args[0] ?? 0, args[1] ?? 0, fillStat32);
    exports["_stati64"] = (_ctx, _mem, args) => statByPath(args[0] ?? 0, args[1] ?? 0, fillStati64);
    exports["_fstati64"] = (_ctx, _mem, args) => statByFd(args[0] ?? 0, args[1] ?? 0, fillStati64);

    /**
     * Shared body of the _findfirst variants: they differ only in the _finddata_t
     * layout they fill.
     */
    const findFirstImpl = (
        filespecPtr: number,
        dataPtr: number,
        fill: (structPtr: number, entry: VfsEntry, h: Vc9IoHost) => void,
        wide = false,
    ): number => {
        if (!filespecPtr || !dataPtr) {
            host.setErrno(22);
            return -1;
        }
        const { dir, pattern } = parseFilespec(wide ? readCrtWString(filespecPtr, 512) : host.readCString(filespecPtr, 512));
        const vfs = System.getInstance().fileSystem;
        // Relative dirs stay relative — vfs.resolvePath owns the current directory,
        // and it is the same one openSync resolves against.
        const searchDir = dir === "." ? vfs.currentDir : dir;

        let matched: VfsEntry[];
        // A filespec with no wildcard is an existence check, not an enumeration —
        // stat the one name instead of listing (and pattern-matching) the directory.
        // Same fast path as FindFirstFileA/W.
        if (pattern && !/[*?]/.test(pattern)) {
            const entry = vfs.statEntry(searchDir.endsWith("\\") ? searchDir + pattern : `${searchDir}\\${pattern}`);
            matched = entry ? [entry] : [];
        } else {
            matched = vfs.listDirectory(searchDir).filter((e) => matchWildcard(e.name, pattern));
        }
        if (matched.length === 0) {
            host.setErrno(2);
            return -1;
        }
        const handle = nextFindHandle++;
        findHandles.set(handle, { entries: matched, index: 0 });
        fill(dataPtr, matched[0]!, host);
        return handle;
    };

    exports["_findfirst64i32"] = (_ctx, _mem, args) =>
        findFirstImpl(args[0] ?? 0, args[1] ?? 0, fillFindData64i32);

    exports["_findfirst"] = (_ctx, _mem, args) =>
        findFirstImpl(args[0] ?? 0, args[1] ?? 0, fillFindData32);

    exports["_findnext64i32"] = (_ctx, _mem, args) => {
        const handle = args[0] ?? 0;
        const dataPtr = args[1] ?? 0;
        const state = findHandles.get(handle);
        if (!state || !dataPtr) {
            host.setErrno(18);
            return -1;
        }
        state.index++;
        if (state.index >= state.entries.length) {
            host.setErrno(18);
            return -1;
        }
        fillFindData64i32(dataPtr, state.entries[state.index]!, host);
        return 0;
    };

    exports["_findnext"] = (_ctx, _mem, args) => {
        const handle = args[0] ?? 0;
        const dataPtr = args[1] ?? 0;
        const state = findHandles.get(handle);
        if (!state || !dataPtr) {
            host.setErrno(18);
            return -1;
        }
        state.index++;
        if (state.index >= state.entries.length) {
            host.setErrno(18);
            return -1;
        }
        fillFindData32(dataPtr, state.entries[state.index]!, host);
        return 0;
    };

    const findNextImpl = (handle: number, dataPtr: number, fill: (structPtr: number, entry: VfsEntry, h: Vc9IoHost) => void): number => {
        const state = findHandles.get(handle);
        if (!state || !dataPtr) {
            host.setErrno(18);
            return -1;
        }
        state.index++;
        if (state.index >= state.entries.length) {
            host.setErrno(18);
            return -1;
        }
        fill(dataPtr, state.entries[state.index]!, host);
        return 0;
    };

    for (const [suffix, layout, wide] of [
        ["64", FIND_LAYOUTS.finddata64, false], ["i64", FIND_LAYOUTS.finddatai64, false],
        ["", FIND_LAYOUTS.wfinddata32, true], ["i64", FIND_LAYOUTS.wfinddatai64, true],
        ["64i32", FIND_LAYOUTS.wfinddata64i32, true], ["64", FIND_LAYOUTS.wfinddata64, true],
    ] as const) {
        const fill = fillFindLayout(layout);
        const prefix = wide ? "_w" : "_";
        exports[`${prefix}findfirst${suffix}`] = withCrtReadFault((_ctx, _mem, args) => findFirstImpl(args[0] ?? 0, args[1] ?? 0, fill, wide));
        exports[`${prefix}findnext${suffix}`] = (_ctx, _mem, args) => findNextImpl(args[0] ?? 0, args[1] ?? 0, fill);
    }

    exports["_findclose"] = (_ctx, _mem, args) => {
        const handle = args[0] ?? 0;
        if (!findHandles.delete(handle)) {
            host.setErrno(9);
            return -1;
        }
        return 0;
    };

    const int64 = (value: number) => returnInt64(host.process.v86, value);
    exports["_filelengthi64"] = (_ctx, _mem, args) => int64(host.filelength(args[0] ?? 0));
    exports["_telli64"] = (_ctx, _mem, args) => int64(host.tell(args[0] ?? 0));
    exports["_ftelli64"] = (_ctx, _mem, args) => int64(host.ftell(args[0] ?? 0));
    exports["_fseeki64"] = (_ctx, _mem, args) =>
        host.fseek(args[0] ?? 0, int64Argument(args[1] ?? 0, args[2] ?? 0), args[3] ?? 0);

    exports["_time64"] = (_ctx, _mem, args) => {
        const timerPtr = args[0] ?? 0;
        const secs = Math.floor(Date.now() / 1000);
        const lo = secs >>> 0;
        const hi = Math.floor(secs / 0x100000000) | 0;
        if (timerPtr) {
            Mem.writeUint32(timerPtr, lo);
            Mem.writeUint32(timerPtr + 4, hi);
        }
        const cpu = getCPU(host.process.v86);
        if (cpu?.reg32) cpu.reg32[2] = hi;
        return lo;
    };

    exports["_localtime64"] = (_ctx, _mem, args) => {
        const timePtr = args[0] ?? 0;
        if (!timePtr) return 0;
        const lo = Mem.readUint32(timePtr) ?? 0;
        const hi = Mem.readUint32(timePtr + 4) ?? 0;
        const secs = lo + hi * 0x100000000;
        const date = new Date(secs * 1000);
        if (!localtime64Buf) {
            localtime64Buf = host.malloc(36);
        }
        const buf = localtime64Buf;
        Mem.writeUint32(buf + 0, date.getSeconds());
        Mem.writeUint32(buf + 4, date.getMinutes());
        Mem.writeUint32(buf + 8, date.getHours());
        Mem.writeUint32(buf + 12, date.getDate());
        Mem.writeUint32(buf + 16, date.getMonth());
        Mem.writeUint32(buf + 20, date.getFullYear() - 1900);
        Mem.writeUint32(buf + 24, date.getDay());
        const start = new Date(date.getFullYear(), 0, 1);
        const yday = Math.floor((date.getTime() - start.getTime()) / 86400000);
        Mem.writeUint32(buf + 28, yday);
        Mem.writeUint32(buf + 32, date.getTimezoneOffset() > 0 ? 1 : 0);
        return buf >>> 0;
    };

    exports["asctime"] = (_ctx, _mem, args) => {
        const tmPtr = args[0] ?? 0;
        if (!tmPtr) return 0;
        const mon = Mem.readUint32(tmPtr + 16) ?? 0;
        const mday = Mem.readUint32(tmPtr + 12) ?? 0;
        const hour = Mem.readUint32(tmPtr + 8) ?? 0;
        const min = Mem.readUint32(tmPtr + 4) ?? 0;
        const sec = Mem.readUint32(tmPtr + 0) ?? 0;
        const year = (Mem.readUint32(tmPtr + 20) ?? 0) + 1900;
        const wday = Mem.readUint32(tmPtr + 24) ?? 0;
        const text = formatAsctime(wday, mon, mday, hour, min, sec, year);
        if (!asctimeBuf) asctimeBuf = host.malloc(32);
        host.writeCString(asctimeBuf, text);
        return asctimeBuf >>> 0;
    };

    // No fscanf here. msvcrt registers this table AFTER its own exports, so an entry here
    // REPLACES msvcrt's streaming fscanf (crt-scanf core over the FILE's VFS handle). A
    // stub that scanned an empty string used to sit here: every fscanf read nothing and
    // left its outputs untouched — The Longest Journey parses each speech .iss header
    // with fscanf, got garbage lengths, and every voice line ended the instant it began.

    /**
     * char *_gcvt(double value, int ndec, char *buf) — cdecl, so the double occupies
     * TWO stack dwords: args = [valueLo, valueHi, ndec, buf].
     *
     * Faithful to CRT gcvt.c: Fortran-G selection on the decimal magnitude of the
     * value ROUNDED to ndec significant digits (magnitude = decpt-1; E format when
     * magnitude < -1 || magnitude > ndec-1, else F format with ndec-decpt fraction
     * digits), then trailing fraction zeros are cropped while the decimal point is
     * KEPT ("3.000" -> "3."), and the exponent uses the VC three-digit "e+000" form.
     * The real one does no range checking, but a JS RangeError out of
     * toExponential/toFixed would abandon the thunk mid-stack, so ndec is clamped to
     * the 1..100 those accept.
     */
    exports["_gcvt"] = (_ctx, _mem, args) => {
        const bufPtr = (args[3] ?? 0) >>> 0;
        if (!bufPtr) return 0;
        const conv = new ArrayBuffer(8);
        const u32 = new Uint32Array(conv);
        u32[0] = (args[0] ?? 0) >>> 0;
        u32[1] = (args[1] ?? 0) >>> 0;
        host.writeCString(bufPtr, gcvtFormat(new Float64Array(conv)[0] ?? 0, (args[2] ?? 0) | 0));
        return bufPtr;
    };
}
