import { debugOutputRing } from "../../core/diagnostics/debug-output-ring";
import { decodeAnsi } from "../../core/memory/ansi-text";
import type { System } from "../../core/system";
import { PARKED, type Guest } from "../../winapi/guest";
import { FILE_ATTRIBUTE_EXPORTS } from "../../winapi/kernel32/attributes";
import { CREATE_FILE_EXPORTS } from "../../winapi/kernel32/create-file";
import { DIRECTORY_EXPORTS } from "../../winapi/kernel32/directories";
import type { Device, FileGuest, OpenedFile } from "../../winapi/kernel32/file-guest";
import { closeFile, FileObject } from "../../winapi/kernel32/file-object";
import { FileSharing } from "../../winapi/kernel32/file-sharing";
import { FIND_EXPORTS } from "../../winapi/kernel32/find";
import { FILE_MOVE_EXPORTS } from "../../winapi/kernel32/moves";
import { FILE_NAME_EXPORTS } from "../../winapi/kernel32/names";
import { OPEN_FILE_EXPORTS } from "../../winapi/kernel32/open-files";
import { OVERLAPPED_RESULT_EXPORTS } from "../../winapi/kernel32/overlapped";
import { TRANSFER_EXPORTS } from "../../winapi/kernel32/transfers";
import type { Win64Call, Win64Handler, Win64Imports } from "./abi";
import type { Win64Handles } from "./handles";
import type { Win64Machine } from "./machine";
import { Win64AccessViolation, type Win64Memory } from "./memory";
import { defineShared } from "./shared";

const INVALID_HANDLE = -1n;
const INVALID_DWORD = 0xffffffff;
const BAD_HANDLE = 6, INVALID_PARAMETER = 87, OPERATION_ABORTED = 995, NOACCESS = 998;

type Result = number | bigint;

function failure(memory: Win64Memory, teb: bigint, error: number, result: Result = 0): Result {
    memory.set32(teb + 0x68n, error);
    return result;
}

/** Standard output and errors, which a program can write to only. */
const OUTPUT: Device = {
    read: () => undefined,
    write(bytes) {
        if (bytes.length) debugOutputRing.push(decodeAnsi(bytes));
        return bytes.length;
    },
};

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
        device: handle => handles.get<number>(handle, "output") ? OUTPUT : undefined,
        park(work) {
            machine.suspendAsync(track(work));
            return PARKED;
        },
    };
    defineShared(running, "kernel32.dll", guest, {
        ...FILE_NAME_EXPORTS, ...DIRECTORY_EXPORTS, ...FILE_ATTRIBUTE_EXPORTS, ...FIND_EXPORTS, ...FILE_MOVE_EXPORTS,
        ...CREATE_FILE_EXPORTS, ...OPEN_FILE_EXPORTS, ...TRANSFER_EXPORTS, ...OVERLAPPED_RESULT_EXPORTS,
    });

    const fail = (c: Win64Call, error: number, result: Result = 0) => failure(memory, c.teb, error, result);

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
