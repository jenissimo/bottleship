import { debugOutputRing } from "../../core/diagnostics/debug-output-ring";
import { decodeAnsi } from "../../core/memory/ansi-text";
import type { System } from "../../core/system";
import { PARKED } from "../../winapi/guest";
import { FILE_ATTRIBUTE_EXPORTS } from "../../winapi/kernel32/attributes";
import { COMPLETION_PORT_EXPORTS } from "../../winapi/kernel32/completion-ports";
import { CREATE_FILE_EXPORTS } from "../../winapi/kernel32/create-file";
import { DIRECTORY_EXPORTS } from "../../winapi/kernel32/directories";
import type { Device, FileGuest } from "../../winapi/kernel32/file-guest";
import { FILE_MAPPING_EXPORTS } from "../../winapi/kernel32/file-mappings";
import { closeFile } from "../../winapi/kernel32/file-object";
import { FileSharing } from "../../winapi/kernel32/file-sharing";
import { FIND_EXPORTS } from "../../winapi/kernel32/find";
import { isStandardOutput, type HandleGuest } from "../../winapi/kernel32/handles";
import { FILE_MOVE_EXPORTS } from "../../winapi/kernel32/moves";
import { FILE_NAME_EXPORTS } from "../../winapi/kernel32/names";
import { OPEN_FILE_EXPORTS } from "../../winapi/kernel32/open-files";
import { OVERLAPPED_RESULT_EXPORTS } from "../../winapi/kernel32/overlapped";
import { Sections, type ViewMemory } from "../../winapi/kernel32/sections";
import { TRANSFER_EXPORTS } from "../../winapi/kernel32/transfers";
import type { Win64Call, Win64Handler, Win64Imports } from "./abi";
import type { Win64Handles } from "./handles";
import type { Win64Machine } from "./machine";
import { Win64AccessViolation, type Win64Memory } from "./memory";
import { defineShared } from "./shared";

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

/** Views hold data only: code of this process comes from images, and nothing translates it anew. */
const viewMemory = (memory: Win64Memory): ViewMemory => ({
    allocate(size, address) {
        try {
            return Number(address ? memory.allocateAt(BigInt(address), size) : memory.allocate(size));
        } catch (error) {
            if (error instanceof RangeError) return 0;
            throw error;
        }
    },
    free(address) { memory.free(BigInt(address)); },
    blockBytes: (address, size) => memory.bytes(address, size),
});

export function installWin64Files(machine: Win64Machine, system: Pick<System, "fileSystem">, handles: Win64Handles, caller: HandleGuest) {
    const { memory } = machine;
    const fs = system.fileSystem, generation = fs.mountGeneration;
    const mounted = () => fs.mountGeneration === generation;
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

    const sections = new Sections(viewMemory(memory));
    const guest: FileGuest = {
        ...caller, files: fs, sharing: new FileSharing(), sections,
        handles, device: handle => isStandardOutput(handle) ? OUTPUT : undefined,
        park(work) {
            machine.suspendAsync(track(work));
            return PARKED;
        },
    };
    handles.closeFile = file => {
        const work = closeFile(guest, file);
        return work && track(work);
    };
    defineShared(running, "kernel32.dll", guest, {
        ...FILE_NAME_EXPORTS, ...DIRECTORY_EXPORTS, ...FILE_ATTRIBUTE_EXPORTS, ...FIND_EXPORTS, ...FILE_MOVE_EXPORTS,
        ...CREATE_FILE_EXPORTS, ...OPEN_FILE_EXPORTS, ...TRANSFER_EXPORTS, ...OVERLAPPED_RESULT_EXPORTS, ...FILE_MAPPING_EXPORTS,
    });

    // Threads that wait for packets are no work of the storage.
    defineShared(machine.imports, "kernel32.dll", { ...caller, handles }, COMPLETION_PORT_EXPORTS);

    const fail = (c: Win64Call, error: number, result: Result = 0) => failure(memory, c.teb, error, result);

    // The worker has redirected output and no console in its parent process.
    kernel("AttachConsole", c => fail(c, c.u32(0) === INVALID_DWORD ? BAD_HANDLE : INVALID_PARAMETER));
    return {
        dispose() {
            disposed = true;
            // What views have changed is in their memory only.
            void track((mounted() ? sections.flushAll(fs) : Promise.resolve()).finally(() => sections.clear()));
        },
        async drain() {
            if (mounted()) await sections.flushAll(fs);
            while (inFlight.size) await Promise.allSettled(inFlight);
        },
    };
}
