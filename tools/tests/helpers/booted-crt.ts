import { afterEach, beforeEach } from "bun:test";
import { Mem } from "../../../src/worker/core/memory/mem-accessor";
import { System } from "../../../src/worker/core/system";
import type { ThunkImplementation, ThunkResult } from "../../../src/worker/core/thunking/thunk-dispatcher";
import { resetCrtTimeStatics } from "../../../src/worker/modules/crt-time";
import { Msvcrt } from "../../../src/worker/modules/msvcrt";
import { preserveMemBinding } from "./scoped-process-state";

/** Stack of the calls, output of the tested function, a va_list. The strings of a test start at 0xa000, the heap at 0x20000. */
export const STACK = 0x8000, OUT = 0x9000, VA = 0x9800;

export type CrtInternals = { exports: Record<string, ThunkImplementation>; errnoAddr: number; currentLocale: string };

/**
 * A freshly booted C runtime for every test of the file, on flat memory without a process or a CPU.
 * Strings are Latin-1, so a test writes a byte as the character with its number.
 */
export function crtForEachTest(environment: ReadonlyArray<readonly [string, string]> = []) {
    preserveMemBinding();
    let mem: Uint8Array, crt: CrtInternals, next: number;
    let registers: Int32Array;
    let oldScheduler: unknown, oldProcess: unknown;

    beforeEach(() => {
        const system = System.getInstance();
        oldScheduler = system.scheduler;
        oldProcess = system.process;
        system.process = null;
        system.scheduler = { getCurrentThread: () => ({ id: 1 }), getCurrentThreadId: () => 1, isMainThread: () => true, setLastError: () => undefined } as never;
        mem = new Uint8Array(0x40000);
        Mem.bind(() => mem);
        resetCrtTimeStatics();
        next = 0xa000;
        registers = new Int32Array(8);
        let heap = 0x20000;
        const module = new Msvcrt() as unknown as CrtInternals & { initialize(process: unknown): void; registerDataExports(): void };
        module.registerDataExports = () => undefined;
        module.initialize({
            environment: new Map(environment),
            memory: {
                alloc: (size: number) => { const p = heap; heap += (size + 3) & ~3; return p; },
                allocHeapBlock(size: number) { return this.alloc(size); },
                free: () => undefined, getSize: () => undefined,
            },
            v86: { mem8: mem, cpu: { reg32: registers } },
            getCurrentMemory: () => mem,
        });
        crt = module;
        mem.fill(0x55, OUT, OUT + 0x100);
        Mem.writeUint32(crt.errnoAddr, 0);
    });
    afterEach(() => {
        const system = System.getInstance();
        system.scheduler = oldScheduler as never;
        system.process = oldProcess as never;
        system.fileSystem.reset();
    });

    const place = (bytes: Uint8Array): number => {
        const at = next = (next + 3) & ~3;
        next += bytes.length;
        mem.set(bytes, at);
        return at;
    };
    return {
        get crt() { return crt; },
        get mem() { return mem; },
        /** The high half of a 64-bit result. */
        edx: () => registers[2]!,
        /** Calls an export; the result of a handler that returns a fault or a promise is not looked into. */
        call: (name: string, ...args: number[]): number => {
            args.forEach((value, i) => Mem.writeUint32(STACK + 4 + i * 4, value >>> 0));
            const result = crt.exports[name]!({ esp: STACK } as never, mem, args);
            return typeof result === "number" ? result : (result as ThunkResult).value as number;
        },
        put: (text: string): number => place(Uint8Array.from(`${text}\0`, (c) => c.charCodeAt(0))),
        putWide: (text: string): number => place(new Uint8Array(Uint16Array.from(`${text}\0`, (c) => c.charCodeAt(0)).buffer)),
        putWords: (...values: number[]): number => place(new Uint8Array(Int32Array.from(values).buffer)),
        text: (at: number): string => { let s = ""; for (let i = at; mem[i]; i++) s += String.fromCharCode(mem[i]!); return s; },
        wide: (at: number): string => { let s = ""; for (let i = at; Mem.readUint16(i); i += 2) s += String.fromCharCode(Mem.readUint16(i)!); return s; },
        words: (at: number, count: number): number[] => Array.from({ length: count }, (_, i) => Mem.readInt32(at + i * 4)!),
        /** errno since the last look at it. */
        errno: (): number => { const e = Mem.readUint32(crt.errnoAddr)!; Mem.writeUint32(crt.errnoAddr, 0); return e; },
        vaList: (...values: number[]): number => { values.forEach((v, i) => Mem.writeUint32(VA + i * 4, v >>> 0)); return VA; },
    };
}
