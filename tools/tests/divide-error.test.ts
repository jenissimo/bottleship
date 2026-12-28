// The NT status a #DE is raised as: zero divisor -> STATUS_INTEGER_DIVIDE_BY_ZERO, any other
// divide error (a quotient that does not fit) -> STATUS_INTEGER_OVERFLOW, decided from the
// operand the faulting DIV/IDIV/AAM names, as Windows' trap handler does.

import { describe, expect, test } from "bun:test";
import { divideErrorStatus, STATUS_INTEGER_DIVIDE_BY_ZERO as ZERO, STATUS_INTEGER_OVERFLOW as OVERFLOW } from "../../src/worker/core/cpu/divide-error";

import { unhandledFaultReason } from "../../src/worker/core/memory/fault-recorder";

const EIP = 0x1000;
function status(code: number[], regs: number[] = [], memory: Record<number, number[]> = {}, segmentBases = [0, 0, 0, 0, 0, 0]): number {
    const bytes = new Map<number, number>();
    code.forEach((b, i) => bytes.set(EIP + i, b));
    for (const [at, data] of Object.entries(memory)) data.forEach((b, i) => bytes.set(Number(at) + i, b));
    const all = [...regs, 0, 0, 0, 0, 0, 0, 0, 0].slice(0, 8);
    return divideErrorStatus({
        regs: all,
        segmentBases,
        read: (address, size) => {
            let v = 0;
            for (let i = size - 1; i >= 0; i--) {
                const b = bytes.get(address + i);
                if (b === undefined) return null;
                v = v * 256 + b;
            }
            return v;
        },
    }, EIP);
}
const le32 = (v: number) => [v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255];

test("the crash reason names the exception that nothing handled", () => {
    expect(unhandledFaultReason({ errorCode: ZERO })).toBe("Unhandled division by zero");
    expect(unhandledFaultReason({ errorCode: OVERFLOW })).toBe("Unhandled integer overflow");
    expect(unhandledFaultReason({ errorCode: 0xC000001D })).toBe("Unhandled illegal instruction");
    expect(unhandledFaultReason({ errorCode: 0xC000001D, missingImport: "a:b" })).toContain("a:b");
    for (const pageFault of [0, 4, 6, 7]) expect(unhandledFaultReason({ errorCode: pageFault })).toBe("Unhandled access violation");
    expect(unhandledFaultReason(null)).toBe("Unhandled access violation");
});

describe("divide error status", () => {
    test("a register divisor: zero divides by zero, anything else overflows", () => {
        expect(status([0xf7, 0xf1], [0, 0])).toBe(ZERO);                     // div ecx
        expect(status([0xf7, 0xf9], [0x80000000, -1, -1])).toBe(OVERFLOW);   // idiv ecx: INT_MIN / -1
        expect(status([0xf7, 0xf0], [5])).toBe(OVERFLOW);                    // div eax
    });

    test("the operand size picks the divisor's bits", () => {
        expect(status([0x66, 0xf7, 0xf3], [0, 0, 0, 0x10000])).toBe(ZERO);   // div bx: BX is 0
        expect(status([0xf6, 0xf3], [0, 0, 0, 0x100])).toBe(ZERO);           // div bl
        expect(status([0xf6, 0xf7], [0, 0, 0, 0x100])).toBe(OVERFLOW);       // div bh
        expect(status([0xf6, 0xf4], [0x00ff])).toBe(ZERO);                   // div ah
    });

    test("a memory divisor is read where the instruction addresses it", () => {
        expect(status([0xf7, 0x76, 0x08], [0, 0, 0, 0, 0, 0, 0x2000], { 0x2008: le32(0) })).toBe(ZERO);  // div [esi+8]
        expect(status([0xf7, 0x76, 0x08], [0, 0, 0, 0, 0, 0, 0x2000], { 0x2008: le32(3) })).toBe(OVERFLOW);
        expect(status([0xf7, 0x35, ...le32(0x3000)], [], { 0x3000: le32(0) })).toBe(ZERO);               // div [0x3000]
        expect(status([0xf7, 0x74, 0x24, 0x04], [0, 0, 0, 0, 0x4000], { 0x4004: le32(7) })).toBe(OVERFLOW); // div [esp+4]
        expect(status([0xf7, 0x3c, 0x8b], [0, 2, 0, 0x5000], { 0x5008: le32(0) })).toBe(ZERO);          // idiv [ebx+ecx*4]
        expect(status([0xf6, 0x76, 0xfc], [0, 0, 0, 0, 0, 0, 0x2004], { 0x2000: [1, 2, 3, 0] })).toBe(OVERFLOW); // div byte [esi-4]
    });

    test("a segment override adds that segment's base", () => {
        const bases = [0, 0, 0, 0, 0x7000, 0];
        expect(status([0x64, 0xf7, 0x35, ...le32(0x18)], [], { 0x7018: le32(0), 0x18: le32(9) }, bases)).toBe(ZERO);
        expect(status([0xf7, 0x35, ...le32(0x18)], [], { 0x7018: le32(0), 0x18: le32(9) }, bases)).toBe(OVERFLOW);
    });

    test("16-bit addressing", () => {
        expect(status([0x67, 0xf7, 0x30], [0, 0, 0, 0x100, 0, 0, 0x20], { 0x120: le32(0) })).toBe(ZERO);   // div [bx+si]
        expect(status([0x67, 0xf7, 0x36, 0x40, 0x01], [], { 0x140: le32(1) })).toBe(OVERFLOW);            // div [0x140]
    });

    test("aam names its divisor as an immediate", () => {
        expect(status([0xd4, 0x00])).toBe(ZERO);
        expect(status([0xd4, 0x0a])).toBe(OVERFLOW);
    });

    test("an instruction it cannot decode or a divisor it cannot read counts as zero", () => {
        expect(status([0x90])).toBe(ZERO);
        expect(status([0xf7, 0xe1])).toBe(ZERO);                             // mul ecx
        expect(status([0xf7, 0x35, ...le32(0x9000)], [])).toBe(ZERO);        // unmapped divisor
        expect(status([])).toBe(ZERO);
    });
});
