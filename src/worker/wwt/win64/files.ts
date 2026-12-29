import { debugOutputRing } from "../../core/diagnostics/debug-output-ring";
import { decodeAnsiString, EmulatorConfig, encodeAnsiString } from "../../core/emulator-config-manager";
import { LogCategory, Logger } from "../../core/logger";
import type { System } from "../../core/system";
import type { VfsFileHandle } from "../../runtime/filesystem/vfs";
import { PARKED, type Guest } from "../../winapi/guest";
import { FILE_ATTRIBUTE_EXPORTS } from "../../winapi/kernel32/attributes";
import { DIRECTORY_EXPORTS } from "../../winapi/kernel32/directories";
import { storageError, type FileGuest } from "../../winapi/kernel32/file-guest";
import { FileSharing, SHARE_DELETE, SHARE_READ, SHARE_WRITE, type Opening } from "../../winapi/kernel32/file-sharing";
import { fileTimeNow, FileTimeStore, type FileTimes } from "../../winapi/kernel32/file-times";
import { FIND_EXPORTS } from "../../winapi/kernel32/find";
import { FILE_MOVE_EXPORTS } from "../../winapi/kernel32/moves";
import { FILE_NAME_EXPORTS, readName } from "../../winapi/kernel32/names";
import type { Win64Call, Win64Handler } from "./abi";
import type { Win64Handles } from "./handles";
import type { Win64Machine } from "./machine";
import { READ, WRITE, Win64AccessViolation, type Win64Memory } from "./memory";
import { defineShared } from "./shared";

const INVALID_HANDLE = -1n;
const INVALID_DWORD = 0xffffffff;
const DENIED = 5, BAD_HANDLE = 6, SHARING_VIOLATION = 32, NOT_SUPPORTED = 50, FILE_EXISTS = 80, INVALID_PARAMETER = 87;
const DISK_FULL = 112, NEGATIVE_SEEK = 131, ALREADY_EXISTS = 183, OPERATION_ABORTED = 995, NOACCESS = 998, IO_ERROR = 1117;
const GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000, GENERIC_ALL = 0x10000000;
const READ_DATA = 1, WRITE_DATA = 2, APPEND_DATA = 4, WRITE_ATTRIBUTES = 0x100, DELETE = 0x10000;
const CREATE_NEW = 1, CREATE_ALWAYS = 2, OPEN_ALWAYS = 4, TRUNCATE_EXISTING = 5;
const OVERLAPPED = 0x40000000, SEQUENTIAL_SCAN = 0x08000000, DELETE_ON_CLOSE = 0x04000000;
const NEVER_UPDATE_TIME = 0xffff_ffff_ffff_ffffn;

type Result = number | bigint;
type Operation = () => Result | Promise<Result>;

interface OpenFile extends Opening {
    handle: VfsFileHandle;
    times: FileTimes;
    freezeAccess?: boolean;
    freezeWrite?: boolean;
    pending?: Promise<Result>;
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

function errorCode(error: unknown): number {
    if (error instanceof Win64AccessViolation) return NOACCESS;
    return storageError(error);
}

export function installWin64Files(machine: Win64Machine, system: Pick<System, "fileSystem">, handles: Win64Handles, caller: Guest) {
    const { memory } = machine;
    const fs = system.fileSystem, generation = fs.mountGeneration;
    const mounted = () => fs.mountGeneration === generation;
    const standard = new Map<number, bigint>();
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

    const guest: FileGuest = {
        ...caller, files: fs, sharing: new FileSharing(), times: new FileTimeStore(),
        handles: { add: object => handles.add(object), get: handle => handles.object(handle), close: handle => { handles.close(handle); } },
        settle(work) {
            const { teb } = machine.call;
            machine.suspendAsync(track(work.catch(storageError).then(error => error ? failure(memory, teb, error) : 1)));
            return PARKED;
        },
    };
    defineShared(machine.imports, "kernel32.dll", guest, {
        ...FILE_NAME_EXPORTS, ...DIRECTORY_EXPORTS, ...FILE_ATTRIBUTE_EXPORTS, ...FIND_EXPORTS, ...FILE_MOVE_EXPORTS,
    });

    const fileOf = (handle: bigint) => handles.get<OpenFile>(handle, "file");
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
        const path = readName(guest, c.ptr(0), wide);
        if (path === undefined) return INVALID_HANDLE;
        const full = fs.resolvePath(path);
        const access = c.u32(1), share = c.u32(2), mode = c.u32(4), flags = c.u32(5);
        if (mode < CREATE_NEW || mode > TRUNCATE_EXISTING || (share & ~7) ||
            (mode === TRUNCATE_EXISTING && !(access & (GENERIC_WRITE | GENERIC_ALL)))) {
            return fail(c, INVALID_PARAMETER, INVALID_HANDLE);
        }
        if (flags & (OVERLAPPED | DELETE_ON_CLOSE)) return fail(c, NOT_SUPPORTED, INVALID_HANDLE);
        const existing = fs.statEntry(full);
        if (existing && mode === CREATE_NEW) return fail(c, FILE_EXISTS, INVALID_HANDLE);
        if (existing?.kind === "dir" || fs.directoryExists(full)) return fail(c, DENIED, INVALID_HANDLE);
        const rights = permissions(access);
        if (!guest.sharing.admits(full, { rights, share })) return fail(c, SHARING_VIOLATION, INVALID_HANDLE);
        const handle = fs.openSync(full, access, mode);
        if (!handle) return fail(c, fs.classifyOpenFailure(full, mode), INVALID_HANDLE);
        handle.sequentialFlag = !!(flags & SEQUENTIAL_SCAN);
        const times = guest.times.opened(full, existing);
        if (existing && (mode === CREATE_ALWAYS || mode === TRUNCATE_EXISTING)) times.write = fileTimeNow();
        const file: OpenFile = { handle, rights, share, times }, leave = guest.sharing.enter(full, file);
        const h = handles.create("file", file, () => {
            function release() {
                leave();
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
            if (size && write && !file!.freezeWrite) file!.times.write = fileTimeNow();
            if (size && !write && !file!.freezeAccess) file!.times.access = fileTimeNow();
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

    kernel("CreateFileA", c => open(c, false), INVALID_HANDLE);
    kernel("CreateFileW", c => open(c, true), INVALID_HANDLE);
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
