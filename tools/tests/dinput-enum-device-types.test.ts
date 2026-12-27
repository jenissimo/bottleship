import { describe, expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { DInput } from "../../src/worker/modules/dinput/dinput";

const CALLBACK = 0x401000;

function enumerate(name: string, filter: number): number[] {
    const mem = new Uint8Array(0x200000);
    const view = new DataView(mem.buffer);
    let next = 0x1000;
    Mem.bind(() => mem);
    const allocate = (n: number): number => { const at = next; next += (n + 15) & ~15; return at; };
    const process: any = {
        memory: { alloc: allocate, allocAt: () => undefined, free: () => undefined },
        thunkGenerator: {
            generateStubDll: (_name: string, methods: Array<{ name: string }>) => {
                const baseAddress = allocate(0x1000);
                return {
                    baseAddress,
                    stubCode: new Uint8Array(32 + methods.length * 8),
                    exportTable: new Map(methods.map((m, i) => [m.name.toLowerCase(), baseAddress + 16 + i * 8])),
                };
            },
            allocateVTableMemory: allocate,
        },
        getCurrentMemory: () => mem,
        dispatcher: new Proxy({}, { get: (_t, key) => key === "callbackManager" ? callbacks : () => undefined }),
    };
    const seen: number[] = [];
    const pending = new Map<number, any>();
    const callbacks = {
        saveSuspendedThunkContext: () => 1,
        abandonSuspendedFrame: () => undefined,
        getPendingCallback: (id: number) => pending.get(id),
        invokeCallback: (_cb: number, args: number[], _cleanup: number, done: (value: number) => number | null) => {
            const id = pending.size + 1;
            seen.push(view.getUint32(args[0] + 36, true));
            pending.set(id, { done });
            return { callbackId: id };
        },
    };
    const module = new DInput();
    module.initialize(process);
    module.exports[name]({ esp: 0x100 } as any, mem, [0x2000, filter, CALLBACK, 0, 0]);
    for (let id = 1; pending.has(id); id++) {
        const invocation = pending.get(id);
        if (invocation.done(1) === null) invocation.enumerationState.continueEnumeration();
    }
    return seen;
}

describe("EnumDevices device types follow the interface generation", () => {
    for (const name of ["IDirectInput8A_EnumDevices", "IDirectInput8W_EnumDevices"]) {
        test(`${name} reports DI8DEVTYPE values`, () => {
            expect(enumerate(name, 0)).toEqual([0x13, 0x12]);
        });
        test(`${name} filters by device class`, () => {
            expect(enumerate(name, 2)).toEqual([0x12]);
            expect(enumerate(name, 3)).toEqual([0x13]);
        });
    }
    for (const name of ["IDirectInputA_EnumDevices", "IDirectInput7A_EnumDevices"]) {
        test(`${name} keeps DIDEVTYPE values`, () => {
            expect(enumerate(name, 0)).toEqual([3, 2]);
        });
    }
});
