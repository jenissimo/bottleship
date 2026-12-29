/**
 * The file functions of kernel32 as a 32-bit program calls them one after the other. For thousands of
 * calls: nothing is allocated, where a rig of both-abis.ts has a thread for every call that waits.
 */
import { afterAll, beforeEach } from "bun:test";
import { Mem } from "../../../src/worker/core/memory/mem-accessor";
import { Scheduler } from "../../../src/worker/core/scheduler/scheduler";
import { System } from "../../../src/worker/core/system";
import { exports as fileIo, resetFileIoState } from "../../../src/worker/modules/kernel32/file-io";
import type { VirtualFileSystem } from "../../../src/worker/runtime/filesystem/vfs";
import { preserveMemBinding } from "./scoped-process-state";

const FROM = 0x10000, TO = 0x10400, COUNT = 0x10800, BUFFER = 0x11000;
export const BUFFER_BYTES = 0x8000;

export function fileCalls() {
    preserveMemBinding();
    const system = System.getInstance() as any, { fileSystem, scheduler, process } = system;
    const memory = new Uint8Array(BUFFER + BUFFER_BYTES);
    beforeEach(() => {
        Mem.bind(() => memory);
        system.scheduler = new Scheduler();
        system.process = {
            getCurrentMemory: () => memory,
            addressSpace: { validateRange: (at: number, size: number) => at + size <= memory.length, getRegion: () => null },
        };
    });
    afterAll(() => {
        resetFileIoState();
        Object.assign(system, { fileSystem, scheduler, process });
    });
    const store = (at: number, bytes: ArrayLike<number>): number => {
        memory.set(bytes, at);
        return at;
    };
    const name = (at: number, path: string) => store(at, [...path, "\0"].map(char => char.charCodeAt(0)));
    async function call(what: string, ...args: number[]): Promise<number> {
        const result = await (fileIo as Record<string, any>)[what]({ esp: 0x800 }, memory, args);
        return (typeof result === "number" ? result : result.value) >>> 0;
    }
    return {
        /** The program starts anew on `files`. */
        attach(files: VirtualFileSystem): void {
            system.fileSystem = files;
            resetFileIoState();
        },
        call,
        lastError: (): number => system.scheduler.getLastError(),
        /** The first and the second name of a call. */
        from: (path: string) => name(FROM, path),
        to: (path: string) => name(TO, path),
        write: (handle: number, bytes: ArrayLike<number>) => call("WriteFile", handle, store(BUFFER, bytes), bytes.length, COUNT, 0),
    };
}
