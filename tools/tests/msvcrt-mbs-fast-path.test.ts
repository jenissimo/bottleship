/**
 * The _mbs* fast paths answer what the crt-mb.ts handlers answer under SBCS, and hand a
 * DBCS code page or an unreadable pointer back to the slow handler (null) instead of
 * guessing. Empires: Dawn of the Modern World's loader calls these ~180K times a second.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { registerFastPathMsvcrtFunctions } from "../../src/worker/modules/msvcrt";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { crtDispatchFixture } from "./helpers/crt-dispatch-fixture";

const MEM_SIZE = 0x4000;
const ESP = 0x1000;
const mem = new Uint8Array(MEM_SIZE);
const mem32 = new Uint32Array(mem.buffer);
const view = new DataView(mem.buffer);
const cpu = { reg32: new Uint32Array(8) };

const impls = new Map<string, { impl: Function; trivial: boolean }>();
registerFastPathMsvcrtFunctions({
    registerFastPath: (dll: string, fn: string, impl: Function, opts?: { trivial?: boolean }) => {
        if (dll === "msvcrt") impls.set(fn, { impl, trivial: !!opts?.trivial });
    },
} as any);

function call(fn: string, ...args: number[]): number | null {
    const entry = impls.get(fn);
    if (!entry) throw new Error(`no fast path for ${fn}`);
    args.forEach((a, i) => view.setUint32(ESP + 4 + i * 4, a >>> 0, true));
    return entry.impl(ESP, view, mem, mem32, cpu) as number | null;
}

function put(addr: number, s: string): number {
    for (let i = 0; i < s.length; i++) mem[addr + i] = s.charCodeAt(i);
    mem[addr + s.length] = 0;
    return addr;
}

const savedCp = EmulatorConfig.getInstance().ansiCodePage;
afterEach(() => { EmulatorConfig.getInstance().ansiCodePage = savedCp; });

describe("msvcrt _mbs* fast paths (SBCS)", () => {
    test("registered for every hot helper, as trivial", () => {
        for (const fn of ["_mbslen", "_mbsnbcnt", "_mbsnccnt", "_mbsninc", "_mbsinc", "_mbscmp", "_mbsnbcmp"]) {
            expect(impls.get(fn)?.trivial).toBe(true);
        }
    });

    test("counting helpers follow the slow handlers", () => {
        EmulatorConfig.getInstance().ansiCodePage = 1252;
        const s = put(0x2000, "Empires\xe9");
        expect(call("_mbslen", s)).toBe(8);
        expect(call("_mbsnbcnt", s, 3)).toBe(3);
        expect(call("_mbsnbcnt", s, 100)).toBe(8);
        expect(call("_mbsnccnt", s, 0)).toBe(0);
        expect(call("_mbsninc", s, 5)).toBe(s + 5);
        expect(call("_mbsninc", s, 100)).toBe(s + 8);
        expect(call("_mbsninc", 0, 5)).toBe(0);
        expect(call("_mbsinc", s)).toBe(s + 1);
        expect(call("_mbsinc", 0)).toBe(0);
    });

    test("_mbscmp is an unsigned byte compare", () => {
        const a = put(0x2100, "abc"), b = put(0x2200, "abd"), c = put(0x2300, "abc\xe9");
        expect(call("_mbscmp", a, a)).toBe(0);
        expect(call("_mbscmp", a, put(0x2400, "abc"))).toBe(0);
        expect(Math.sign(call("_mbscmp", a, b)!)).toBe(-1);
        expect(Math.sign(call("_mbscmp", c, a)!)).toBe(1);
    });

    test("_mbslen matches the CRT at each alignment, including a borrow past NUL", () => {
        EmulatorConfig.getInstance().ansiCodePage = 1252;
        const f = crtDispatchFixture("_mbslen");
        try {
            const fast = impls.get("_mbslen")!.impl;
            const words = new Uint32Array(f.mem.buffer);
            for (let skew = 0; skew < 4; skew++) {
                const p = 0x19000 + skew;
                for (const n of [0, 1, 2, 3, 4, 5, 6, 7, 8, 31, 256, 4097]) {
                    f.mem.fill(0x81, p, p + n);
                    f.mem.set([0, 1, 1, 1], p + n);
                    f.call([p]);
                    expect(f.cpu.reg32[0]).toBe(n);
                    expect(fast(f.esp, f.dv, f.mem, words, f.cpu)).toBe(f.cpu.reg32[0]);
                }
            }
        } finally { f.restore(); }
    });

    test("_mbslen respects a subview's last partial word and never finds NUL outside it", () => {
        EmulatorConfig.getInstance().ansiCodePage = 1252;
        const fast = impls.get("_mbslen")!.impl;
        for (let tail = 0; tail < 4; tail++) {
            const bytes = mem.subarray(4, MEM_SIZE - 4 + tail);
            const local = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length >>> 2);
            local.setUint32(ESP + 4, 0x2000, true);
            bytes.fill(0xff, 0x2000);
            mem[bytes.byteOffset + bytes.length] = 0;
            expect(fast(ESP, local, bytes, words, cpu)).toBeNull();
            bytes[bytes.length - 1] = 0;
            expect(fast(ESP, local, bytes, words, cpu)).toBe(bytes.length - 1 - 0x2000);
        }
        expect(call("_mbslen", 0xffffffff)).toBeNull();
    });

    test("_mbsnbcmp matches the CRT's exact unsigned difference, byte limit and first NUL", () => {
        EmulatorConfig.getInstance().ansiCodePage = 1252;
        const f = crtDispatchFixture("_mbsnbcmp");
        try {
            const fast = impls.get("_mbsnbcmp")!.impl;
            const words = new Uint32Array(f.mem.buffer);
            const a = 0x19001, b = 0x1a002;
            f.mem.set([0x80, 0xff, 0, 0x61], a);
            f.mem.set([0x80, 0x01, 0, 0x62], b);
            for (const [left, right, n, expected] of [
                [0, 0, 0, 0], [a, b, 1, 0], [a, b, 2, 254], [b, a, 0xffffffff, -254],
                [a + 2, b + 2, 2, 0], [a, b + 2, 1, 128],
            ] as const) {
                f.call([left, right, n]);
                expect(f.cpu.reg32[0]).toBe(expected);
                expect(fast(f.esp, f.dv, f.mem, words, f.cpu)).toBe(f.cpu.reg32[0]);
            }
        } finally { f.restore(); }
    });

    test("_mbsnbcmp stops at a valid boundary and declines invalid reads", () => {
        EmulatorConfig.getInstance().ansiCodePage = 1252;
        const end = MEM_SIZE - 1;
        mem[end] = 0xfe;
        expect(call("_mbsnbcmp", end, end, 1)).toBe(0);
        expect(call("_mbsnbcmp", end, end, 2)).toBeNull();
        expect(call("_mbsnbcmp", 0, end, 1)).toBeNull();
        expect(call("_mbsnbcmp", end, 0xffffffff, 1)).toBeNull();
        expect(impls.get("_mbsnbcmp")!.impl(MEM_SIZE - 15, view, mem, mem32, cpu)).toBeNull();
    });

    test("a pointer the slow handler would refuse goes back to it", () => {
        EmulatorConfig.getInstance().ansiCodePage = 1252;
        expect(call("_mbslen", 0)).toBeNull();
        expect(call("_mbsnbcnt", 0, 4)).toBeNull();
        mem.fill(0x41, MEM_SIZE - 8); // unterminated at the end of the view
        expect(call("_mbslen", MEM_SIZE - 8)).toBeNull();
    });

    test("a DBCS code page is left to the slow handler", () => {
        EmulatorConfig.getInstance().ansiCodePage = 932;
        const s = put(0x2000, "abc");
        expect(call("_mbslen", s)).toBeNull();
        expect(call("_mbsnbcnt", s, 2)).toBeNull();
        expect(call("_mbsninc", s, 2)).toBeNull();
        expect(call("_mbsinc", s)).toBeNull();
        expect(call("_mbsnbcmp", s, s, 1)).toBeNull();
    });

    test("_mbscmp leaves a NULL argument to the slow handler", () => {
        const a = put(0x2100, "abc");
        expect(call("_mbscmp", 0, a)).toBeNull();
        expect(call("_mbscmp", a, 0)).toBeNull();
    });
});
