import { debugOutputRing } from "../../core/diagnostics/debug-output-ring";
import { decodeAnsiString, EmulatorConfig, encodeAnsiString } from "../../core/emulator-config-manager";
import { LogCategory, Logger } from "../../core/logger";
import type { System } from "../../core/system";
import { fileTimeOf } from "../../runtime/filesystem/file-time";
import type { VfsEntry, VfsFileHandle, VirtualFileSystem } from "../../runtime/filesystem/vfs";
import type { Win64Call, Win64Handler } from "./abi";
import type { Win64Handles } from "./handles";
import type { Win64Machine } from "./machine";
import { READ, WRITE, Win64AccessViolation, type Win64Memory } from "./memory";
import { win64FileTime } from "./time";

const INVALID_HANDLE = -1n;
const INVALID_DWORD = 0xffffffff;
const NO_FILE = 2, NO_PATH = 3, DENIED = 5, BAD_HANDLE = 6, NOT_ENOUGH_MEMORY = 8;
const NOT_SAME_DEVICE = 17, NO_MORE_FILES = 18, SHARING_VIOLATION = 32, NOT_SUPPORTED = 50;
const FILE_EXISTS = 80, INVALID_PARAMETER = 87, DISK_FULL = 112, INVALID_NAME = 123, NEGATIVE_SEEK = 131;
const ALREADY_EXISTS = 183, NAME_TOO_LONG = 206, OPERATION_ABORTED = 995, NOACCESS = 998, IO_ERROR = 1117;
const GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000, GENERIC_ALL = 0x10000000;
const READ_DATA = 1, WRITE_DATA = 2, APPEND_DATA = 4, WRITE_ATTRIBUTES = 0x100, DELETE = 0x10000;
const SHARE_READ = 1, SHARE_WRITE = 2, SHARE_DELETE = 4;
const CREATE_NEW = 1, CREATE_ALWAYS = 2, OPEN_EXISTING = 3, OPEN_ALWAYS = 4, TRUNCATE_EXISTING = 5;
const OVERLAPPED = 0x40000000, SEQUENTIAL_SCAN = 0x08000000, DELETE_ON_CLOSE = 0x04000000;
const DIRECTORY = 0x10, ARCHIVE = 0x20;
const MOVE_REPLACE = 1, MOVE_COPY_ALLOWED = 2, MOVE_WRITE_THROUGH = 8;
const NEVER_UPDATE_TIME = 0xffff_ffff_ffff_ffffn;

type Result = number | bigint;
type Operation = () => Result | Promise<Result>;

interface FileTimes {
    creation: bigint;
    access: bigint;
    write: bigint;
}

interface OpenFile {
    handle: VfsFileHandle;
    rights: number;
    share: number;
    times: FileTimes;
    freezeAccess?: boolean;
    freezeWrite?: boolean;
    pending?: Promise<Result>;
}

interface Search {
    entries: VfsEntry[];
    next: number;
}

function nameAt(memory: Win64Memory, pointer: bigint, wide: boolean): string {
    if (!pointer) return "";
    const step = wide ? 2 : 1;
    let result = "";
    for (let i = 0; i < 32768; ++i) {
        const view = memory.view(pointer + BigInt(i * step), step);
        const unit = wide ? view.getUint16(0, true) : view.getUint8(0);
        if (!unit) {
            return wide ? result : decodeAnsiString(memory.bytes(pointer, i), 0, i, EmulatorConfig.getInstance().ansiCodePage);
        }
        if (wide) result += String.fromCharCode(unit);
    }
    return "";
}

function putName(memory: Win64Memory, ptr: bigint, capacity: number, wide: boolean, text: string): number {
    const encoded = wide ? undefined : encodeAnsiString(text, EmulatorConfig.getInstance().ansiCodePage);
    const count = encoded?.byteLength ?? text.length;
    if (count >= capacity) return count + 1;
    if (encoded) {
        const bytes = memory.bytes(ptr, count + 1, WRITE);
        bytes.set(encoded);
        bytes[count] = 0;
    } else {
        const view = memory.view(ptr, (count + 1) * 2, WRITE);
        for (let i = 0; i < count; ++i) view.setUint16(i * 2, text.charCodeAt(i), true);
        view.setUint16(count * 2, 0, true);
    }
    return count;
}

// A DOS trailing ".*" also matches a name with no extension. A mask is guest input,
// so use a bounded wildcard matcher instead of interpolating it into a RegExp.
function matchesMask(mask: string, name: string): boolean {
    if (mask === "*" || mask === "*.*") return true;
    if (mask === "*.") return !name.includes(".");
    let i = 0, j = 0, star = -1, retry = 0;
    while (i < name.length) {
        if (mask[j] === "*") {
            star = j++;
            retry = i;
        } else if (mask[j] === "?" || mask[j] === name[i]) {
            ++i;
            ++j;
        } else if (star !== -1) {
            j = star + 1;
            i = ++retry;
        } else return false;
    }
    while (mask[j] === "*") ++j;
    return j === mask.length || mask.slice(j) === ".*";
}

function findEntries(fs: VirtualFileSystem, pattern: string): VfsEntry[] | number {
    if (!pattern || /[\\/]$/.test(pattern)) return NO_FILE;
    if (!/[?*]/.test(pattern)) {
        const entry = fs.statEntry(pattern);
        return entry ? [entry] : fs.classifyOpenFailure(pattern, OPEN_EXISTING);
    }
    const slash = Math.max(pattern.lastIndexOf("\\"), pattern.lastIndexOf("/"));
    const split = slash >= 0 ? slash + 1 : /^[a-z]:/i.test(pattern) ? 2 : 0;
    const dir = fs.resolvePath(pattern.slice(0, split) || ".");
    if (!fs.directoryExists(dir)) return NO_PATH;
    const mask = pattern.slice(split).toLowerCase();
    const entries: VfsEntry[] = [];
    if (dir.length > 3 && (mask === "*" || mask === "*.*")) {
        for (const name of [".", ".."]) {
            entries.push({ path: dir, name, kind: "dir", size: 0, source: "overlay" });
        }
    }
    for (const entry of fs.listDirectory(dir)) {
        if (matchesMask(mask, entry.name.toLowerCase())) entries.push(entry);
    }
    return entries.length ? entries : NO_FILE;
}

function initialTimes(entry: VfsEntry | null): FileTimes {
    const time = entry ? fileTimeOf(entry) : win64FileTime();
    return { creation: time, access: time, write: time };
}

function permissions(access: number): number {
    let rights = 0;
    if (access & (GENERIC_READ | GENERIC_ALL | READ_DATA | 0x20)) rights |= SHARE_READ;
    if (access & (GENERIC_WRITE | GENERIC_ALL | WRITE_DATA | APPEND_DATA)) rights |= SHARE_WRITE;
    if (access & (GENERIC_ALL | DELETE)) rights |= SHARE_DELETE;
    return rights;
}

function failure(memory: Win64Memory, teb: bigint, error: number, result: Result = 0): Result {
    memory.set32(teb + 0x68n, error);
    return result;
}

function errorCode(error: unknown) {
    if (error instanceof Win64AccessViolation) return NOACCESS;
    if (error instanceof RangeError) return NOT_ENOUGH_MEMORY;
    switch ((error as { name?: string })?.name) {
        case "AbortError": return OPERATION_ABORTED;
        case "QuotaExceededError": return DISK_FULL;
        case "NotFoundError": return NO_FILE;
        case "NotAllowedError": return DENIED;
        case "NoModificationAllowedError": return SHARING_VIOLATION;
        default: return IO_ERROR;
    }
}

export function installWin64Files(machine: Win64Machine, system: Pick<System, "fileSystem">, handles: Win64Handles) {
    const { memory } = machine;
    const fs = system.fileSystem, generation = fs.mountGeneration;
    const mounted = () => fs.mountGeneration === generation;
    const opens = new Map<string, Set<OpenFile>>();
    const timestamps = new Map<string, FileTimes>();
    const standard = new Map<number, bigint>();
    const mutations = new Set<string>();
    const inFlight = new Set<Promise<unknown>>();
    let disposed = false;

    // Already accepted requests can finish after the guest stops, including a
    // CloseHandle commit chained behind a pending read on the same file object.
    function track<T>(work: Promise<T>): Promise<T> {
        inFlight.add(work);
        const settled = () => { inFlight.delete(work); };
        void work.then(settled, settled);
        return work;
    }

    function kernel(name: string, fn: Win64Handler, onFailure: Result = 0) {
        machine.imports.define("kernel32.dll", name, c => {
            try {
                if (disposed || !mounted()) return failure(memory, c.teb, OPERATION_ABORTED, onFailure);
                return fn(c);
            } catch (e) {
                if (!(e instanceof Win64AccessViolation)) throw e;
                return failure(memory, c.teb, NOACCESS, onFailure);
            }
        });
    }

    const fileOf = (handle: bigint) => handles.get<OpenFile>(handle, "file");
    const pathOf = (c: Win64Call, wide: boolean, index = 0) => nameAt(memory, c.arg(index), wide);
    const fail = (c: Win64Call, error: number, result: Result = 0) => failure(memory, c.teb, error, result);

    // An async read owns its file object's cursor until it completes. Other handles,
    // even ones to the same path, have independent queues and file positions.
    function operate(file: OpenFile, teb: bigint, action: Operation, onFailure: Result = 0) {
        const work = file.pending ? file.pending.then(() => mounted() ? action()
            : failure(memory, teb, OPERATION_ABORTED, onFailure)) : action();
        if (!(work instanceof Promise)) return work;
        const pending: Promise<Result> = work.catch(e => failure(memory, teb, errorCode(e), onFailure)).finally(() => {
            if (file.pending === pending) file.pending = undefined;
        });
        file.pending = pending;
        machine.suspendAsync(track(pending));
    }

    function open(c: Win64Call, wide: boolean) {
        const path = pathOf(c, wide);
        if (!path) return fail(c, INVALID_NAME, INVALID_HANDLE);
        const full = fs.resolvePath(path), key = full.toLowerCase();
        const access = c.u32(1), share = c.u32(2), mode = c.u32(4), flags = c.u32(5);
        if (mode < CREATE_NEW || mode > TRUNCATE_EXISTING || (share & ~7) ||
            (mode === TRUNCATE_EXISTING && !(access & (GENERIC_WRITE | GENERIC_ALL)))) {
            return fail(c, INVALID_PARAMETER, INVALID_HANDLE);
        }
        if (flags & (OVERLAPPED | DELETE_ON_CLOSE)) return fail(c, NOT_SUPPORTED, INVALID_HANDLE);
        const existing = fs.statEntry(full);
        if (existing && mode === CREATE_NEW) return fail(c, FILE_EXISTS, INVALID_HANDLE);
        if (existing?.kind === "dir" || fs.directoryExists(full)) return fail(c, DENIED, INVALID_HANDLE);
        if (mutations.has(key)) return fail(c, SHARING_VIOLATION, INVALID_HANDLE);
        const rights = permissions(access);
        const active = opens.get(key) ?? new Set<OpenFile>();
        for (const other of active) {
            if ((rights & ~other.share) || (other.rights & ~share)) return fail(c, SHARING_VIOLATION, INVALID_HANDLE);
        }
        const handle = fs.openSync(full, access, mode);
        if (!handle) return fail(c, fs.classifyOpenFailure(full, mode), INVALID_HANDLE);
        handle.sequentialFlag = !!(flags & SEQUENTIAL_SCAN);
        const times = timestamps.get(key) ?? initialTimes(existing);
        if (existing && (mode === CREATE_ALWAYS || mode === TRUNCATE_EXISTING)) times.write = win64FileTime();
        timestamps.set(key, times);
        const file: OpenFile = { handle, rights, share, times };
        active.add(file);
        opens.set(key, active);
        const h = handles.create("file", file, () => {
            function release() {
                active.delete(file);
                if (!active.size) opens.delete(key);
                if ((rights & SHARE_WRITE) && mounted()) {
                    return fs.flushFile(full).catch(error => {
                        Logger.warn(LogCategory.SYSTEM, `Win64: flushFile("${full}") failed: ${error}`);
                    });
                }
            }
            const commit = file.pending ? file.pending.then(release, release) : release();
            if (commit) track(commit);
        });
        if (mode === OPEN_ALWAYS || mode === CREATE_ALWAYS) memory.set32(c.teb + 0x68n, existing ? ALREADY_EXISTS : 0);
        return h;
    }

    function transfer(c: Win64Call, write: boolean) {
        const teb = c.teb, h = c.arg(0), buffer = c.arg(1), length = c.u32(2), count = c.arg(3);
        if (count) memory.set32(count, 0);
        if (c.arg(4)) return fail(c, NOT_SUPPORTED);
        if (!count) return fail(c, INVALID_PARAMETER);
        const file = fileOf(h);
        if (!file) {
            if (!handles.get<number>(h, "output")) return fail(c, BAD_HANDLE);
            if (!write) return fail(c, DENIED);
            if (length) debugOutputRing.push(decodeAnsiString(memory.bytes(buffer, length), 0, length,
                EmulatorConfig.getInstance().ansiCodePage));
            memory.set32(count, length);
            return 1;
        }
        const handle = file.handle;
        if (!(handle.access & (write ? GENERIC_WRITE | GENERIC_ALL | WRITE_DATA | APPEND_DATA
            : GENERIC_READ | GENERIC_ALL | READ_DATA))) return fail(c, DENIED);
        if (!length) return 1;
        const access = write ? READ : WRITE;
        if (!memory.valid(buffer, length, access)) return fail(c, NOACCESS);
        function done(size: number): Result {
            if (!mounted()) return failure(memory, teb, OPERATION_ABORTED);
            if (size < 0 || (write && size !== length)) return failure(memory, teb, write ? DISK_FULL : IO_ERROR);
            if (size && write && !file!.freezeWrite) file!.times.write = win64FileTime();
            if (size && !write && !file!.freezeAccess) file!.times.access = win64FileTime();
            memory.set32(count, size);
            return 1;
        }
        return operate(file, teb, () => {
            const bytes = memory.bytes(buffer, length, access);
            if (write) {
                const n = fs.writeSync(handle, bytes);
                return n < 0 ? fs.write(handle, bytes.slice()).then(done) : done(n);
            }
            const n = fs.readIntoSync(handle, bytes, 0, length, "park-preferred");
            if (n !== null) return done(n);
            return fs.readInto(handle, () => memory.bytes(buffer, length, WRITE), 0, length).then(done);
        });
    }

    function seek(c: Win64Call, extended: boolean) {
        const teb = c.teb, file = fileOf(c.arg(0)), out = c.arg(2), origin = c.u32(3);
        const rejected = extended ? 0 : INVALID_DWORD;
        if (!file) return fail(c, BAD_HANDLE, rejected);
        if (origin > 2) return fail(c, INVALID_PARAMETER, rejected);
        if (out && !memory.valid(out, extended ? 8 : 4, WRITE)) return fail(c, NOACCESS, rejected);
        const offset = extended ? BigInt.asIntN(64, c.arg(1)) : out
            ? BigInt.asIntN(64, (BigInt(memory.u32(out)) << 32n) | BigInt(c.u32(1))) : BigInt(c.i32(1));
        return operate(file, teb, () => {
            const base = origin === 0 ? 0 : origin === 1 ? fs.tell(file.handle) : fs.getFileSize(file.handle.path);
            const next = BigInt(base) + offset;
            if (next < 0n) return failure(memory, teb, NEGATIVE_SEEK, rejected);
            if (next > BigInt(Number.MAX_SAFE_INTEGER) || (!extended && !out && next > 0xffffffffn)) {
                return failure(memory, teb, INVALID_PARAMETER, rejected);
            }
            fs.setPosition(file.handle, Number(next), 0);
            if (extended) {
                if (out) memory.set64(out, next);
                return 1;
            }
            if (out) memory.set32(out, Number(next >> 32n));
            const low = Number(next & 0xffff_ffffn);
            if (low === INVALID_DWORD) memory.set32(teb + 0x68n, 0);
            return low;
        }, rejected);
    }

    function fillFind(c: Win64Call, out: bigint, entry: VfsEntry, wide: boolean): number {
        const bytes = memory.bytes(out, wide ? 592 : 320, WRITE);
        bytes.fill(0);
        const times = timestamps.get(entry.path.toLowerCase()) ?? initialTimes(entry);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        view.setUint32(0, entry.kind === "dir" ? DIRECTORY : ARCHIVE, true);
        view.setBigUint64(4, times.creation, true);
        view.setBigUint64(12, times.access, true);
        view.setBigUint64(20, times.write, true);
        view.setUint32(28, Math.floor(entry.size / 0x100000000), true);
        view.setUint32(32, entry.size, true);
        if (putName(memory, out + 44n, 260, wide, entry.name) > 260) {
            fail(c, NAME_TOO_LONG);
            return 0;
        }
        return 1;
    }

    // Keep paths stable across the copy + delete required by a CoW overlay.
    function changePath(c: Win64Call, wide: boolean, move: boolean, flags: number) {
        const teb = c.teb;
        const path = pathOf(c, wide), to = move ? pathOf(c, wide, 1) : "";
        if (flags & ~(MOVE_REPLACE | MOVE_COPY_ALLOWED | MOVE_WRITE_THROUGH)) return fail(c, NOT_SUPPORTED);
        if (!path || (move && !to)) return fail(c, INVALID_NAME);
        const src = fs.resolvePath(path), key = src.toLowerCase();
        const dest = move ? fs.resolvePath(to) : "", target = dest.toLowerCase();
        const entry = fs.statEntry(src);
        if (!entry) return fail(c, fs.classifyOpenFailure(src, OPEN_EXISTING));
        if (entry.kind === "dir") return fail(c, move ? NOT_SUPPORTED : DENIED);
        if (mutations.has(key) || mutations.has(target) || opens.has(key) || opens.has(target)) {
            return fail(c, SHARING_VIOLATION);
        }
        if (move) {
            if (target === key) return 1;
            if (target[0] !== key[0] && !(flags & MOVE_COPY_ALLOWED)) return fail(c, NOT_SAME_DEVICE);
            if (!fs.parentDirectoryExists(dest)) return fail(c, NO_PATH);
            const existing = fs.statEntry(dest);
            if (existing && !(flags & MOVE_REPLACE)) return fail(c, ALREADY_EXISTS);
            if (existing?.kind === "dir" || fs.directoryExists(dest)) return fail(c, DENIED);
        }
        async function change(): Promise<Result> {
            if (move) {
                const input = fs.openSync(src, GENERIC_READ, OPEN_EXISTING);
                if (!input) return failure(memory, teb, fs.classifyOpenFailure(src, OPEN_EXISTING));
                const bytes = new Uint8Array(fs.getFileSize(src));
                if (await fs.readInto(input, bytes, 0, bytes.length) !== bytes.length) return failure(memory, teb, IO_ERROR);
                if (!mounted()) return failure(memory, teb, OPERATION_ABORTED);
                if (!await fs.replaceFile(dest, bytes, !!(flags & MOVE_REPLACE))) return failure(memory, teb, DENIED);
                if (!mounted()) return failure(memory, teb, OPERATION_ABORTED);
                timestamps.set(target, timestamps.get(key) ?? initialTimes(entry));
                if (flags & MOVE_WRITE_THROUGH) await fs.flushFile(dest);
            }
            if (!mounted()) return failure(memory, teb, OPERATION_ABORTED);
            if (!await fs.deleteFile(src)) return failure(memory, teb, DENIED);
            timestamps.delete(key);
            return 1;
        }
        mutations.add(key);
        if (move) mutations.add(target);
        machine.suspendAsync(track(change().catch(e => failure(memory, teb, errorCode(e))).finally(() => {
            mutations.delete(key);
            if (move) mutations.delete(target);
        })));
    }

    for (const wide of [false, true]) {
        const suffix = wide ? "W" : "A";
        kernel("CreateFile" + suffix, c => open(c, wide), INVALID_HANDLE);
        kernel("CreateDirectory" + suffix, c => {
            const path = pathOf(c, wide);
            if (!path) return fail(c, NO_PATH);
            if (fs.statEntry(path)) return fail(c, ALREADY_EXISTS);
            const result = fs.createDirectorySync(path, track);
            return result.ok ? 1 : fail(c, result.error);
        });
        kernel("GetCurrentDirectory" + suffix, c => {
            const cwd = fs.currentDir;
            return putName(memory, c.arg(1), c.u32(0), wide, cwd.length > 3 ? cwd.replace(/\\$/, "") : cwd);
        });
        kernel("SetCurrentDirectory" + suffix, c => {
            const path = pathOf(c, wide);
            return path && fs.setCurrentDirectory(path) ? 1 : fail(c, NO_PATH);
        });
        kernel("GetFileAttributes" + suffix, c => {
            const path = pathOf(c, wide);
            if (!path) return fail(c, INVALID_NAME, INVALID_DWORD);
            const entry = fs.statEntry(path);
            if (entry) return entry.kind === "dir" ? DIRECTORY : ARCHIVE;
            if (fs.directoryExists(path)) return DIRECTORY;
            return fail(c, fs.classifyOpenFailure(path, OPEN_EXISTING), INVALID_DWORD);
        }, INVALID_DWORD);
        kernel("FindFirstFile" + suffix, c => {
            const entries = findEntries(fs, pathOf(c, wide));
            if (typeof entries === "number") return fail(c, entries, INVALID_HANDLE);
            if (!fillFind(c, c.arg(1), entries[0], wide)) return INVALID_HANDLE;
            return handles.create("find", { entries, next: 1 });
        }, INVALID_HANDLE);
        kernel("FindNextFile" + suffix, c => {
            const search = handles.get<Search>(c.arg(0), "find");
            if (!search) return fail(c, BAD_HANDLE);
            if (search.next >= search.entries.length) return fail(c, NO_MORE_FILES);
            if (!fillFind(c, c.arg(1), search.entries[search.next], wide)) return 0;
            ++search.next;
            return 1;
        });
        kernel("DeleteFile" + suffix, c => changePath(c, wide, false, 0));
        kernel("MoveFile" + suffix, c => changePath(c, wide, true, MOVE_COPY_ALLOWED));
        kernel("MoveFileEx" + suffix, c => changePath(c, wide, true, c.u32(2)));
    }
    kernel("FindClose", c => {
        const handle = c.arg(0);
        if (!handles.get<Search>(handle, "find")) return fail(c, BAD_HANDLE);
        return +handles.close(handle);
    });
    kernel("ReadFile", c => transfer(c, false));
    kernel("WriteFile", c => transfer(c, true));
    kernel("SetFilePointer", c => seek(c, false), INVALID_DWORD);
    kernel("SetFilePointerEx", c => seek(c, true));
    kernel("GetFileSize", c => {
        const file = fileOf(c.arg(0)), high = c.arg(1);
        if (!file) return fail(c, BAD_HANDLE, INVALID_DWORD);
        const size = fs.getFileSize(file.handle.path);
        if (high) memory.set32(high, Math.floor(size / 0x100000000));
        if ((size >>> 0) === INVALID_DWORD) memory.set32(c.teb + 0x68n, 0);
        return size >>> 0;
    }, INVALID_DWORD);
    kernel("GetFileSizeEx", c => {
        const file = fileOf(c.arg(0));
        if (!file) return fail(c, BAD_HANDLE);
        memory.set64(c.arg(1), BigInt(fs.getFileSize(file.handle.path)));
        return 1;
    });
    kernel("FlushFileBuffers", c => {
        const file = fileOf(c.arg(0));
        if (!file) return fail(c, BAD_HANDLE);
        if (!(file.rights & SHARE_WRITE)) return fail(c, DENIED);
        return operate(file, c.teb, () => fs.flushFile(file.handle.path).then(() => 1));
    });
    kernel("GetFileTime", c => {
        const file = fileOf(c.arg(0));
        if (!file) return fail(c, BAD_HANDLE);
        const creation = c.arg(1), access = c.arg(2), write = c.arg(3);
        if ((creation && !memory.valid(creation, 8, WRITE)) || (access && !memory.valid(access, 8, WRITE)) ||
            (write && !memory.valid(write, 8, WRITE))) return fail(c, NOACCESS);
        if (creation) memory.set64(creation, file.times.creation);
        if (access) memory.set64(access, file.times.access);
        if (write) memory.set64(write, file.times.write);
        return 1;
    });
    kernel("SetFileTime", c => {
        const file = fileOf(c.arg(0));
        if (!file) return fail(c, BAD_HANDLE);
        if (!(file.handle.access & (GENERIC_WRITE | GENERIC_ALL | WRITE_ATTRIBUTES))) return fail(c, DENIED);
        const creation = c.arg(1) && memory.u64(c.arg(1));
        const access = c.arg(2) && memory.u64(c.arg(2));
        const write = c.arg(3) && memory.u64(c.arg(3));
        if (creation && creation !== NEVER_UPDATE_TIME) file.times.creation = creation;
        if (access === NEVER_UPDATE_TIME) file.freezeAccess = true;
        else if (access) file.times.access = access;
        if (write === NEVER_UPDATE_TIME) file.freezeWrite = true;
        else if (write) file.times.write = write;
        return 1;
    });
    // The worker has redirected output and no console in its parent process.
    kernel("AttachConsole", c => fail(c, c.u32(0) === INVALID_DWORD ? BAD_HANDLE : INVALID_PARAMETER));
    kernel("GetStdHandle", c => {
        const channel = c.i32(0);
        if (channel === -10) return 0n;
        if (channel !== -11 && channel !== -12) return fail(c, INVALID_PARAMETER, INVALID_HANDLE);
        let h = standard.get(channel);
        if (!h) {
            h = BigInt(handles.create("output", channel));
            standard.set(channel, h);
        }
        return h;
    }, INVALID_HANDLE);
    kernel("GetFileType", c => {
        const h = c.arg(0);
        if (fileOf(h)) return 1;
        if (handles.get<number>(h, "output")) return 2;
        return fail(c, BAD_HANDLE);
    });
    return {
        dispose() { disposed = true; },
        async drain() {
            while (inFlight.size) await Promise.allSettled(inFlight);
        },
    };
}
