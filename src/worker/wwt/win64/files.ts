import { debugOutputRing } from "../../core/diagnostics/debug-output-ring";
import { decodeAnsiString, EmulatorConfig, encodeAnsiString } from "../../core/emulator-config-manager";
import { LogCategory, Logger } from "../../core/logger";
import type { System } from "../../core/system";
import { PARKED, type Guest } from "../../winapi/guest";
import { FILE_ATTRIBUTE_EXPORTS } from "../../winapi/kernel32/attributes";
import { CREATE_FILE_EXPORTS } from "../../winapi/kernel32/create-file";
import { DIRECTORY_EXPORTS } from "../../winapi/kernel32/directories";
import { storageError, type FileGuest, type OpenedFile } from "../../winapi/kernel32/file-guest";
import { closeFile, FileObject, rightsOf } from "../../winapi/kernel32/file-object";
import { FileSharing, SHARE_READ, SHARE_WRITE } from "../../winapi/kernel32/file-sharing";
import { FIND_EXPORTS } from "../../winapi/kernel32/find";
import { FILE_MOVE_EXPORTS } from "../../winapi/kernel32/moves";
import { FILE_NAME_EXPORTS } from "../../winapi/kernel32/names";
import { OPEN_FILE_EXPORTS } from "../../winapi/kernel32/open-files";
import type { Win64Call, Win64Handler, Win64Imports } from "./abi";
import type { Win64Handles } from "./handles";
import type { Win64Machine } from "./machine";
import { READ, WRITE, Win64AccessViolation, type Win64Memory } from "./memory";
import { defineShared } from "./shared";

const INVALID_HANDLE = -1n;
const INVALID_DWORD = 0xffffffff;
const DENIED = 5, BAD_HANDLE = 6, NOT_SUPPORTED = 50, INVALID_PARAMETER = 87;
const DISK_FULL = 112, OPERATION_ABORTED = 995, NOACCESS = 998, IO_ERROR = 1117;

type Result = number | bigint;
type Operation = () => Result | Promise<Result>;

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

    /** What a program calls after its end, or without its files, does nothing. */
    const running: Pick<Win64Imports, "define"> = {
        define: (dll, name, fn) => machine.imports.define(dll, name, c => !disposed && mounted() ? fn(c) : failure(memory, c.teb, OPERATION_ABORTED)),
    };

    function kernel(name: string, fn: Win64Handler, onFailure: Result = 0) {
        running.define("kernel32.dll", name, c => {
            try {
                return fn(c);
            } catch (e) {
                if (!(e instanceof Win64AccessViolation)) throw e;
                return failure(memory, c.teb, NOACCESS, onFailure);
            }
        });
    }

    const guest: FileGuest = {
        ...caller, files: fs, sharing: new FileSharing(),
        handles: {
            add: object => handles.add(object), get: handle => handles.object(handle), close: handle => { handles.close(handle); },
            addFile: file => file instanceof FileObject ? handles.create("file", file, () => {
                const work = closeFile(guest, file);
                return work && track(work);
            }) : handles.create("directory", file),
            file: handle => handles.get<OpenedFile>(handle, "file") ?? handles.get<OpenedFile>(handle, "directory"),
        },
        park(work) {
            machine.suspendAsync(track(work));
            return PARKED;
        },
    };
    defineShared(running, "kernel32.dll", guest, {
        ...FILE_NAME_EXPORTS, ...DIRECTORY_EXPORTS, ...FILE_ATTRIBUTE_EXPORTS, ...FIND_EXPORTS, ...FILE_MOVE_EXPORTS,
        ...CREATE_FILE_EXPORTS, ...OPEN_FILE_EXPORTS,
    });

    const fileOf = (handle: bigint) => handles.get<FileObject>(handle, "file");
    const fail = (c: Win64Call, error: number, result: Result = 0) => failure(memory, c.teb, error, result);

    // An async read owns its file object's cursor until it completes. Other handles,
    // even ones to the same path, have independent queues and file positions.
    function operate(file: FileObject, teb: bigint, action: Operation, onFailure: Result = 0) {
        const work = file.pending ? file.pending.then(() => mounted() ? action()
            : failure(memory, teb, OPERATION_ABORTED, onFailure)) : action();
        if (!(work instanceof Promise)) return work;
        const pending: Promise<Result> = work.catch(e => failure(memory, teb, errorCode(e), onFailure)).finally(() => {
            if (file.pending === pending) file.pending = undefined;
        });
        file.pending = pending;
        machine.suspendAsync(track(pending));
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
        const handle = file.vfsHandle;
        if (!(rightsOf(handle.access) & (write ? SHARE_WRITE : SHARE_READ))) return fail(c, DENIED);
        if (!length) return 1;
        const access = write ? READ : WRITE;
        if (!memory.valid(buffer, length, access)) return fail(c, NOACCESS);
        function done(size: number): Result {
            if (!mounted()) return failure(memory, teb, OPERATION_ABORTED);
            if (size < 0 || (write && size !== length)) return failure(memory, teb, write ? DISK_FULL : IO_ERROR);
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

    kernel("ReadFile", c => transfer(c, false));
    kernel("WriteFile", c => transfer(c, true));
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
        if (guest.handles.file(c.handle(0))) return 1;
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
