/** The limits of the working set are what a 32-bit program gets from Windows 11 for the same calls. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { captureProcessApiState, exports as api, resetProcessApiState, restoreProcessApiState } from "../../src/worker/modules/kernel32/process/process";

const SELF = 0xffffffff, MIN = 0x100, MAX = 0x104;
let memory: Uint8Array, lastError: number, errors: { mockRestore(): void };

beforeEach(() => {
    memory = new Uint8Array(0x1000);
    Mem.bind(() => memory);
    lastError = 0;
    errors = spyOn(System.getInstance().scheduler, "setLastError").mockImplementation(code => { lastError = code; });
    resetProcessApiState();
});
afterEach(() => {
    errors.mockRestore();
    resetProcessApiState();
});

const call = (name: string, ...args: number[]): number => {
    const result = api[name]!({} as never, memory, args) as number | { value: number };
    return typeof result === "number" ? result : result.value;
};
const limits = (): number[] => {
    expect(call("GetProcessWorkingSetSize", SELF, MIN, MAX)).toBe(1);
    return [Mem.readUint32(MIN)!, Mem.readUint32(MAX)!];
};

test("a process starts with 50 and 345 pages", () => {
    expect(limits()).toEqual([0x32000, 0x159000]);
});

test("the limits are kept in whole pages, 20 at least", () => {
    for (const [min, max, ...kept] of [
        [0x100000, 0x400000, 0x100000, 0x400000], [0x100001, 0x400fff, 0x100000, 0x400000], [0x100000, 0x100000, 0x100000, 0x100000],
        [0x1000, 0x400000, 0x14000, 0x400000], [0x1000, 0x4000, 0x14000, 0x14000], [0x100, 0x20000, 0x14000, 0x20000],
    ] as const) {
        expect(call("SetProcessWorkingSetSize", SELF, min, max)).toBe(1);
        expect(limits()).toEqual(kept);
    }
});

test("a refused call and a request to empty the working set leave the limits", () => {
    call("SetProcessWorkingSetSize", SELF, 0x100000, 0x400000);
    for (const [min, max] of [[0x400000, 0x100000], [0, 0], [0, 0x400000], [0x100000, 0], [0xffffffff, 0x400000]] as const) {
        lastError = 0;
        expect([call("SetProcessWorkingSetSize", SELF, min, max), lastError]).toEqual([0, 87]);
    }
    expect([call("SetProcessWorkingSetSize", 0x7777, 0x200000, 0x400000), lastError]).toEqual([0, 6]);
    expect(call("SetProcessWorkingSetSize", SELF, 0xffffffff, 0xffffffff)).toBe(1);
    expect(limits()).toEqual([0x100000, 0x400000]);
});

test("a savestate has the limits, and an older one without them is read", () => {
    call("SetProcessWorkingSetSize", SELF, 0x100000, 0x400000);
    const saved = captureProcessApiState();
    resetProcessApiState();
    expect(limits()).toEqual([0x32000, 0x159000]);
    restoreProcessApiState(structuredClone(saved));
    expect(limits()).toEqual([0x100000, 0x400000]);
    restoreProcessApiState({ priorityClass: saved.priorityClass, executionState: saved.executionState });
    expect(limits()).toEqual([0x32000, 0x159000]);
});