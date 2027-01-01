/**
 * CRT math intrinsics (FPU fallbacks).
 *
 * Two flavours, both JS fallbacks for when the WASM math hypercalls (Tier 2)
 * don't fire:
 *   - `_CI*` (Microsoft __cdecl FPU-calling-convention helpers): operands arrive
 *     on the x87 stack (ST(0)/ST(1)); the result replaces ST(0).
 *   - the libc-style entries (`sqrt`, `pow`, `sin`, …): the double argument(s)
 *     arrive as (lo, hi) u32 pairs on the integer stack and the result is
 *     returned via ST(0) (`fpuPush`), matching how the guest's `_ftol`/`fld`
 *     prologue expects a returned double.
 *
 * Pure compute over the host's v86 FPU; no other msvcrt state.
 */

import { Mem } from "../core/memory/mem-accessor";
import { Logger, LogCategory } from "../core/logger";
import { fpuGetST, fpuPop, fpuPush, fpuSetST0, xmmGetLowDouble, xmmSetLowDouble } from "../core/fpu-helper";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import type { Process } from "../core/process";
import { besselJ } from "./crt-bessel";
import { crtFmod } from "./crt-math-functions";

export interface CrtMathHost {
    process: Process;
    /** Reinterpret two u32 halves (lo, hi) as an IEEE-754 double. */
    u32PairToDouble(lo: number, hi: number): number;
    setErrno(value: number): void;
}

/** A `_CI*` helper's whole effect on the x87 stack. `cpu` is anything the FPU helpers accept
 *  (the v86 instance or its CPU); nothing else is read or written, so the thunk and the fast
 *  path run this same function and cannot disagree. */
export type X87Leaf = (cpu: unknown) => void;

const unaryLeaf = (fn: (x: number) => number): X87Leaf => (cpu) => fpuSetST0(cpu, fn(fpuGetST(cpu, 0)));

/** fn(ST(1), ST(0)); ST(0) is popped and the result replaces the new ST(0). */
const binaryLeaf = (fn: (st1: number, st0: number) => number): X87Leaf => (cpu) => {
    const result = fn(fpuGetST(cpu, 1), fpuGetST(cpu, 0));
    fpuPop(cpu);
    fpuSetST0(cpu, result);
};

/** [export name, operation, ST(0) left behind when the FPU is unavailable]. */
export const CI_X87_LEAVES: ReadonlyArray<readonly [string, X87Leaf, number]> = [
    ["_CIsqrt", unaryLeaf(Math.sqrt), 0],
    ["_CIlog", unaryLeaf(Math.log), 0],
    ["_CIcos", unaryLeaf(Math.cos), 0],
    ["_CIsin", unaryLeaf(Math.sin), 0],
    ["_CItan", unaryLeaf(Math.tan), 0],
    ["_CIexp", unaryLeaf(Math.exp), 0],
    ["_CIacos", unaryLeaf(Math.acos), 0],
    ["_CIasin", unaryLeaf(Math.asin), 0],
    ["_CIlog10", unaryLeaf(Math.log10), 0],
    ["_CIsinh", unaryLeaf(Math.sinh), 0],
    ["_CIcosh", unaryLeaf(Math.cosh), 1],
    ["_CItanh", unaryLeaf(Math.tanh), 0],
    ["_CIpow", binaryLeaf((base, exponent) => Math.pow(base, exponent)), 1],
    ["_CIatan2", binaryLeaf((y, x) => Math.atan2(y, x)), 0],
    ["_CIfmod", binaryLeaf(crtFmod), 0],
];

/** The thunk body for one x87 leaf: run it on the process FPU, or leave `fallback` in ST(0). */
export function x87LeafThunk(dll: string, name: string, leaf: X87Leaf, fallback: number, v86: () => unknown): ThunkImplementation {
    return () => {
        try {
            leaf(v86());
        } catch (e) {
            Logger.log(LogCategory.SYSTEM, `${dll}.${name} failed: ${e}`);
            try { fpuSetST0(v86(), fallback); } catch { /* FPU gone */ }
        }
        return 0;
    };
}

export function registerCrtMathExports(exports: Record<string, ThunkImplementation>, host: CrtMathHost): void {
    // --- _CI* : operands/result on the x87 stack -----------------------------
    for (const [name, leaf, fallback] of CI_X87_LEAVES) {
        exports[name] = x87LeafThunk("msvcrt", name, leaf, fallback, () => host.process.v86);
    }

    // --- MSVC 2015+ /arch:SSE2 entries: operands and result in XMM, NOTHING on ---
    // --- the stack. Same computation as the libc-style block below; only how the -
    // --- operand travels differs, so the stub must pop 0 bytes.                  -
    const sse2Unary = (fn: (x: number) => number): ThunkImplementation => () => {
        const x = xmmGetLowDouble(host.process.v86, 0);
        if (x === null) {
            Logger.warn(LogCategory.SYSTEM, "msvcrt._libm_sse2_*: no SSE state available");
            return 0;
        }
        xmmSetLowDouble(host.process.v86, 0, fn(x));
        return 0;
    };
    exports["_libm_sse2_asin_precise"] = sse2Unary(Math.asin);
    exports["_libm_sse2_log10_precise"] = sse2Unary(Math.log10);
    exports["_libm_sse2_acos_precise"] = sse2Unary(Math.acos);
    exports["_libm_sse2_atan_precise"] = sse2Unary(Math.atan);
    exports["_libm_sse2_cos_precise"] = sse2Unary(Math.cos);
    exports["_libm_sse2_exp_precise"] = sse2Unary(Math.exp);
    exports["_libm_sse2_log_precise"] = sse2Unary(Math.log);
    exports["_libm_sse2_sin_precise"] = sse2Unary(Math.sin);
    exports["_libm_sse2_sqrt_precise"] = sse2Unary(Math.sqrt);
    exports["_libm_sse2_tan_precise"] = sse2Unary(Math.tan);
    exports["_libm_sse2_pow_precise"] = () => {
        const base = xmmGetLowDouble(host.process.v86, 0);
        const exponent = xmmGetLowDouble(host.process.v86, 1);
        if (base === null || exponent === null) {
            Logger.warn(LogCategory.SYSTEM, "msvcrt._libm_sse2_pow_precise: no SSE state available");
            return 0;
        }
        xmmSetLowDouble(host.process.v86, 0, Math.pow(base, exponent));
        return 0;
    };

    /**
     * The FP-error reporting hook the _libm_sse2_* routines call when a computation
     * raised an exception, returning the (possibly substituted) result in ST(0). We
     * compute exactly and never unmask an FP exception, so the caller's own `res`
     * stands — the branch the real _except1 takes when nothing is unmasked.
     *
     * double _except1(DWORD fpe, int op, double arg, double res, DWORD cw, void *unk)
     */
    exports["_except1"] = (_c, _m, a) => {
        fpuPush(host.process.v86, host.u32PairToDouble(a[4] ?? 0, a[5] ?? 0));
        return 0;
    };

    /** _FPCLASS_* (float.h). */
    exports["_fpclass"] = (_c, _m, a) => {
        const x = host.u32PairToDouble(a[0] ?? 0, a[1] ?? 0);
        if (Number.isNaN(x)) return 0x0002;                       // _FPCLASS_QNAN
        if (x === Infinity) return 0x0200;                        // _FPCLASS_PINF
        if (x === -Infinity) return 0x0004;                       // _FPCLASS_NINF
        const negative = x < 0 || Object.is(x, -0);
        if (x === 0) return negative ? 0x0020 : 0x0040;           // _FPCLASS_NZ / _PZ
        const subnormal = Math.abs(x) < 2.2250738585072014e-308;  // < DBL_MIN
        if (negative) return subnormal ? 0x0010 : 0x0008;         // _FPCLASS_ND / _NN
        return subnormal ? 0x0080 : 0x0100;                       // _FPCLASS_PD / _PN
    };

    // --- libc-style: double args as (lo,hi) u32, result via ST(0) ------------
    /** Generic unary math function: takes double as (lo,hi) u32, returns via FPU ST(0). */
    const mathUnary = (fn: (x: number) => number, lo: number, hi: number): number => {
        const value = host.u32PairToDouble(lo, hi);
        const result = fn(value);
        fpuPush(host.process.v86, result);
        return (result | 0) >>> 0;
    };

    exports["sqrt"] = (_c, _m, a) => mathUnary(Math.sqrt, a[0] ?? 0, a[1] ?? 0);
    exports["sin"] = (_c, _m, a) => mathUnary(Math.sin, a[0] ?? 0, a[1] ?? 0);
    exports["cos"] = (_c, _m, a) => mathUnary(Math.cos, a[0] ?? 0, a[1] ?? 0);
    exports["acos"] = (_c, _m, a) => mathUnary(Math.acos, a[0] ?? 0, a[1] ?? 0);
    exports["asin"] = (_c, _m, a) => mathUnary(Math.asin, a[0] ?? 0, a[1] ?? 0);
    exports["atan"] = (_c, _m, a) => mathUnary(Math.atan, a[0] ?? 0, a[1] ?? 0);
    exports["tan"] = (_c, _m, a) => mathUnary(Math.tan, a[0] ?? 0, a[1] ?? 0);
    exports["sinh"] = (_c, _m, a) => mathUnary(Math.sinh, a[0] ?? 0, a[1] ?? 0);
    exports["cosh"] = (_c, _m, a) => mathUnary(Math.cosh, a[0] ?? 0, a[1] ?? 0);
    exports["tanh"] = (_c, _m, a) => mathUnary(Math.tanh, a[0] ?? 0, a[1] ?? 0);
    exports["fabs"] = (_c, _m, a) => mathUnary(Math.abs, a[0] ?? 0, a[1] ?? 0);
    exports["log"] = (_c, _m, a) => mathUnary(Math.log, a[0] ?? 0, a[1] ?? 0);
    exports["log10"] = (_c, _m, a) => mathUnary(Math.log10, a[0] ?? 0, a[1] ?? 0);
    exports["exp"] = (_c, _m, a) => mathUnary(Math.exp, a[0] ?? 0, a[1] ?? 0);

    exports["pow"] = (_c, _m, a) => {
        const x = host.u32PairToDouble(a[0] ?? 0, a[1] ?? 0);
        const y = host.u32PairToDouble(a[2] ?? 0, a[3] ?? 0);
        fpuPush(host.process.v86, Math.pow(x, y));
        return 0;
    };

    exports["atan2"] = (_c, _m, a) => {
        const y = host.u32PairToDouble(a[0] ?? 0, a[1] ?? 0);
        const x = host.u32PairToDouble(a[2] ?? 0, a[3] ?? 0);
        fpuPush(host.process.v86, Math.atan2(y, x));
        return 0;
    };

    const bits = new DataView(new ArrayBuffer(4));
    const float = (word: number): number => {
        bits.setUint32(0, word);
        return bits.getFloat32(0);
    };
    const away = (x: number) => x < 0 ? -Math.round(-x) : Math.round(x);
    const asLong = (x: number) => {
        const n = away(x);
        if (n >= -0x80000000 && n <= 0x7fffffff) return n | 0;
        host.setErrno(33);
        return -0x80000000;
    };
    const push = (n: number) => { fpuPush(host.process.v86, n); return 0; };
    const scale = (x: number, power: number, single: boolean) => {
        let n = power | 0;
        if (!x || !Number.isFinite(x)) return push(x);
        while (n > 1023 && Number.isFinite(x)) { x *= 2 ** 1023; n -= 1023; }
        while (n < -1022 && x) { x *= 2 ** -969; n += 969; }
        const product = x * 2 ** n;
        const result = single ? Math.fround(product) : product;
        if (!Number.isFinite(result) || !result) host.setErrno(34);
        return push(result);
    };

    exports["round"] = (_c, _m, a) => push(away(host.u32PairToDouble(a[0]!, a[1]!)));
    exports["roundf"] = (_c, _m, a) => push(away(float(a[0]!)));
    exports["lround"] = (_c, _m, a) => asLong(host.u32PairToDouble(a[0]!, a[1]!));
    exports["lroundf"] = (_c, _m, a) => asLong(float(a[0]!));
    exports["trunc"] = (_c, _m, a) => push(Math.trunc(host.u32PairToDouble(a[0]!, a[1]!)));
    exports["truncf"] = (_c, _m, a) => push(Math.trunc(float(a[0]!)));
    exports["scalbn"] = (_c, _m, a) => scale(host.u32PairToDouble(a[0]!, a[1]!), a[2]!, false);
    exports["scalbnf"] = (_c, _m, a) => scale(float(a[0]!), a[1]!, true);
    exports["copysignf"] = (_c, _m, a) => push(float((a[0]! & 0x7fffffff) | (a[1]! & 0x80000000)));
    exports["copysign"] = exports["_copysign"] = (_c, _m, a) => {
        fpuPush(host.process.v86, host.u32PairToDouble(a[0] ?? 0, ((a[1] ?? 0) & 0x7fffffff) | ((a[3] ?? 0) & 0x80000000)));
        return 0;
    };

    exports["_hypot"] = (_c, _m, a) => {
        const x = host.u32PairToDouble(a[0] ?? 0, a[1] ?? 0);
        const y = host.u32PairToDouble(a[2] ?? 0, a[3] ?? 0);
        const result = Math.hypot(x, y);
        if (result === Infinity && Number.isFinite(x) && Number.isFinite(y)) host.setErrno(34); // ERANGE
        fpuPush(host.process.v86, result);
        return 0;
    };

    exports["_j0"] = (_c, _m, a) => mathUnary((x) => besselJ(0, x), a[0] ?? 0, a[1] ?? 0);
    exports["_j1"] = (_c, _m, a) => mathUnary((x) => besselJ(1, x), a[0] ?? 0, a[1] ?? 0);

    exports["fmod"] = (_c, _m, a) => {
        const x = host.u32PairToDouble(a[0] ?? 0, a[1] ?? 0);
        const y = host.u32PairToDouble(a[2] ?? 0, a[3] ?? 0);
        fpuPush(host.process.v86, crtFmod(x, y));
        return 0;
    };

    exports["ldexp"] = (_c, _m, a) => {
        const x = host.u32PairToDouble(a[0] ?? 0, a[1] ?? 0);
        fpuPush(host.process.v86, x * Math.pow(2, (a[2] ?? 0) | 0));
        return 0;
    };

    exports["frexp"] = (_c, _m, a) => {
        const x = host.u32PairToDouble(a[0] ?? 0, a[1] ?? 0);
        const expPtr = a[2] ?? 0;
        if (x === 0) {
            if (expPtr) Mem.writeUint32(expPtr, 0);
            fpuPush(host.process.v86, 0);
            return 0;
        }
        const exp = Math.floor(Math.log2(Math.abs(x))) + 1;
        const mantissa = x / Math.pow(2, exp);
        if (expPtr) Mem.writeUint32(expPtr, exp | 0);
        fpuPush(host.process.v86, mantissa);
        return 0;
    };

    exports["modf"] = (_c, _m, a) => {
        const x = host.u32PairToDouble(a[0] ?? 0, a[1] ?? 0);
        const intPtr = a[2] ?? 0;
        const intPart = Math.trunc(x);
        const fracPart = x - intPart;
        if (intPtr) {
            const buf = new ArrayBuffer(8);
            const f64 = new Float64Array(buf);
            const u32 = new Uint32Array(buf);
            f64[0] = intPart;
            Mem.writeUint32(intPtr, u32[0]);
            Mem.writeUint32(intPtr + 4, u32[1]);
        }
        fpuPush(host.process.v86, fracPart);
        return 0;
    };
}
