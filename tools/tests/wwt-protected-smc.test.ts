import { expect, test } from "bun:test";
import { runSmcPage } from "../../src/worker/wwt/protected-smc";

const ENTRY = 0x1000;

function makeLoop() {
    const bytes = new Uint8Array(0x4000);
    bytes.set([
        0x05, 1, 0, 0, 0,                 // add eax, 1
        0x81, 0x05, 1, 0x10, 0, 0,      // add dword [ENTRY+1], 1
        1, 0, 0, 0,
        0x49,                           // dec ecx
        0x75, 0xee,                     // jnz ENTRY
        0xc3,                           // the translator handles ret
    ], ENTRY);
    const regs = new Int32Array(8);
    regs[1] = 4;
    return { memory: new DataView(bytes.buffer), regs };
}

test("the protected SMC loop reads the newly written immediate on every iteration", () => {
    const { memory, regs } = makeLoop();
    const result = runSmcPage(memory, regs, ENTRY, 0, 64, () => true);
    expect(result).toEqual({ pc: ENTRY + 18, flags: 0x44, retired: 16, writtenPages: new Set([1]) });
    expect(regs[0]).toBe(10);
    expect(regs[1]).toBe(0);
    expect(memory.getUint32(ENTRY + 1, true)).toBe(5);
});

test("a protected SMC batch leaves a rejected store for the translator", () => {
    const { memory, regs } = makeLoop();
    const result = runSmcPage(memory, regs, ENTRY, 0, 64, (_address, write) => !write);
    expect(result).toEqual({ pc: ENTRY + 5, flags: 0, retired: 1, writtenPages: new Set() });
    expect(regs[0]).toBe(1);
    expect(regs[1]).toBe(4);
    expect(memory.getUint32(ENTRY + 1, true)).toBe(1);
});

test("a protected SMC batch resumes at the next instruction when its budget runs out", () => {
    const { memory, regs } = makeLoop();
    const first = runSmcPage(memory, regs, ENTRY, 0, 2, () => true);
    expect(first.retired).toBe(2);
    expect(first.pc).toBe(ENTRY + 15);
    const rest = runSmcPage(memory, regs, first.pc, first.flags, 64, () => true);
    expect(rest.retired).toBe(14);
    expect(rest.pc).toBe(ENTRY + 18);
    expect(regs[0]).toBe(10);
});
