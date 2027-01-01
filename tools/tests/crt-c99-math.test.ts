import { expect, test } from "bun:test";
import { FPU_ST_OFFSET, F80_SIZE, fpuPush, xmmGetLowDouble, xmmSetLowDouble } from "../../src/worker/core/fpu-helper";
import { registerCrtMathExports } from "../../src/worker/modules/crt-math";
import { msvcrtModule } from "../../src/worker/api/msvcrt.api";
import type { ThunkImplementation } from "../../src/worker/core/thunking/thunk-dispatcher";

test("C99 math takes float words and double pairs and returns through ST(0), EAX or XMM0", () => {
    const v86 = { cpu: { wasm_memory: new WebAssembly.Memory({ initial: 1 }) } };
    const view = new DataView(new ArrayBuffer(8)), mem = new Uint8Array(1);
    const word = (n: number) => { view.setFloat32(0, n); return view.getUint32(0); };
    const pair = (n: number) => { view.setFloat64(0, n); return [view.getUint32(4), view.getUint32(0)]; };
    const handlers: Record<string, ThunkImplementation> = {};
    let errno = 0;
    registerCrtMathExports(handlers, {
        process: { v86 } as never,
        setErrno(n) { errno = n; },
        u32PairToDouble(lo, hi) { view.setUint32(4, lo); view.setUint32(0, hi); return view.getFloat64(0); },
    });
    function call(name: string, ...args: number[]) {
        expect(msvcrtModule.functions.find(f => f.name === name)?.params.length).toBe(args.length);
        return handlers[name]!({} as never, mem, args);
    }
    function check(expected: number, name: string, ...args: number[]) {
        const buf = new Uint8Array(v86.cpu.wasm_memory.buffer);
        const slot = FPU_ST_OFFSET + 7 * F80_SIZE;
        buf[1032] = 0;
        fpuPush(v86, expected);
        const bits = buf.slice(slot, slot + F80_SIZE);
        buf.fill(0, slot, slot + F80_SIZE);
        buf[1032] = 0;
        call(name, ...args);
        expect(buf[1032]).toBe(7);
        expect(buf.slice(slot, slot + F80_SIZE)).toEqual(bits);
    }
    check(-2, "round", ...pair(-1.5));
    check(1, "roundf", word(0.5));
    check(-2, "trunc", ...pair(-2.75));
    check(0, "truncf", word(0.9));
    check(-3.125, "copysign", ...pair(3.125), ...pair(-0));
    check(-8, "copysignf", word(8), word(-0));
    check(2 ** 1022, "scalbn", ...pair(0.25), 1024);
    check(2 ** -52, "scalbn", ...pair(2 ** 1023), -1075);
    check(1 / 32, "scalbnf", word(1), -5);
    expect(call("lround", ...pair(-2.5))).toBe(-3);
    expect(call("lroundf", word(2.5))).toBe(3);
    expect(call("lround", ...pair(-2147483648))).toBe(-2147483648);
    expect(call("lround", ...pair(2147483647))).toBe(2147483647);
    expect(errno).toBe(0);
    for (const value of [NaN, Infinity, -Infinity, 2147483647.5, -2147483648.5]) {
        errno = 0;
        expect(call("lround", ...pair(value))).toBe(0);
        expect(errno).toBe(33);
    }
    errno = 0;
    expect(call("lroundf", word(Infinity))).toBe(0);
    expect(errno).toBe(33);
    errno = 0;
    expect(call("lroundf", word(-2147483648))).toBe(-2147483648);
    expect(errno).toBe(0);
    check(Infinity, "scalbnf", word(1), 128);
    expect(errno).toBe(34);
    for (const [name, x, y] of [["asin", 1, Math.PI / 2], ["log10", 100, 2]] as const) {
        expect(xmmSetLowDouble(v86, 0, x)).toBe(true);
        call("_libm_sse2_" + name + "_precise");
        expect(xmmGetLowDouble(v86, 0)).toBe(y);
    }
});
