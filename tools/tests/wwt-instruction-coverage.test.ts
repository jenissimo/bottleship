// The x87 packed-BCD, decimal-adjust and other rarely used user-mode instructions that both WWT
// compilers translate. One guest image runs on each compiler and, where the vendor build is
// present, on BottleShip's v86 (the reference the games were brought up on) in relaxed and exact
// x87 modes. Each engine must equal an independent oracle; where WWT's binary64 registers cannot
// hold what an 80-bit register holds, the expectation says which engine class keeps the exact value.

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { runGuest } from "./helpers/run-guest";

const LIB = fileURLToPath(new URL("../../vendor/v86/build/libv86.mjs", import.meta.url));
const V86_WASM = fileURLToPath(new URL("../../vendor/v86/build/v86.wasm", import.meta.url));
const HAVE_V86 = existsSync(LIB) && existsSync(V86_WASM);

const COMPILERS = {
    fast: process.env.BOTTLESHIP_TEST_WWT_FAST_COMPILER
        ?? fileURLToPath(new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url)),
    protected: process.env.BOTTLESHIP_TEST_WWT_COMPILER
        ?? fileURLToPath(new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url)),
};
type Kind = keyof typeof COMPILERS;
/** fast keeps abi11's exact 64-bit integers through FILD/FBLD → FISTP/FBSTP, as an 80-bit register does. */
type Engine = Kind | "v86";

const RAM = 4 << 20;
const BASE = 0x100000, IMG = 0x20000;
const DRIVER = BASE + 0x100, CODE = BASE + 0x1000, INPUT = BASE + 0x8000, OUTPUT = BASE + 0x14000;
const STACK = BASE + 0x1f000;

// ---- oracles ------------------------------------------------------------------------------

const INDEFINITE = [0, 0, 0, 0, 0, 0, 0, 0xc0, 0xff, 0xff];
const TEN18 = 10n ** 18n;

function bcd(value: bigint, negative = value < 0n): number[] {
    let m = value < 0n ? -value : value;
    const out: number[] = [];
    for (let i = 0; i < 9; i++) {
        const lo = Number(m % 10n); m /= 10n;
        const hi = Number(m % 10n); m /= 10n;
        out.push(hi << 4 | lo);
    }
    out.push(negative ? 0x80 : 0);
    return out;
}

/** Each nibble at its decimal weight (digits above 9 included), sign in byte 9 bit 7. */
function bcdValue(bytes: number[]): bigint {
    let value = 0n, scale = 1n;
    for (let i = 0; i < 9; i++) {
        value += BigInt(bytes[i] & 15) * scale; scale *= 10n;
        value += BigInt(bytes[i] >> 4) * scale; scale *= 10n;
    }
    return bytes[9] & 0x80 ? -value : value;
}

function roundRc(x: number, rc: number): number {
    if (rc === 1) return Math.floor(x);
    if (rc === 2) return Math.ceil(x);
    if (rc === 3) return Math.trunc(x);
    const f = Math.floor(x), d = x - f;
    return d < 0.5 ? f : d > 0.5 ? f + 1 : (f % 2 === 0 ? f : f + 1);
}

const signBit = (x: number) => x < 0 || Object.is(x, -0);
const storeExact = (v: bigint) => (v < 0n ? -v : v) < TEN18 ? bcd(v) : INDEFINITE;
function storeDouble(x: number, rc = 0): number[] {
    const r = roundRc(x, rc);
    return Math.abs(r) < 1e18 ? bcd(BigInt(Math.abs(r)), signBit(x)) : INDEFINITE;
}

const CF = 1, PF = 4, AF = 0x10, ZF = 0x40, SF = 0x80, OF = 0x800, ARITH = 0x8d5;
function szp(al: number): number {
    let bits = al, ones = 0;
    while (bits) { ones += bits & 1; bits >>= 1; }
    return (al === 0 ? ZF : 0) | (al & SF) | (ones % 2 === 0 ? PF : 0);
}

type Adjust = (ax: number, f: number) => [number, number];
const ADJUST: Record<string, { bytes: number[]; run: Adjust }> = {
    daa: { bytes: [0x27], run: (ax, f) => {
        const al = ax & 255, c1 = (al & 15) > 9 || (f & AF) !== 0, c2 = al > 0x99 || (f & CF) !== 0;
        const a1 = c1 ? (al + 6) & 255 : al, a2 = c2 ? (a1 + 0x60) & 255 : a1;
        return [(ax & 0xff00) | a2, (c2 ? CF : 0) | (c1 ? AF : 0) | (f & OF) | szp(a2)];
    } },
    das: { bytes: [0x2f], run: (ax, f) => {
        const al = ax & 255, c1 = (al & 15) > 9 || (f & AF) !== 0, c2 = al > 0x99 || (f & CF) !== 0;
        const a1 = c1 ? (al - 6) & 255 : al, a2 = c2 ? (a1 - 0x60) & 255 : a1;
        const cf = (c1 && ((f & CF) !== 0 || al < 6)) || c2;
        return [(ax & 0xff00) | a2, (cf ? CF : 0) | (c1 ? AF : 0) | (f & OF) | szp(a2)];
    } },
    aaa: { bytes: [0x37], run: (ax, f) => {
        const c = (ax & 15) > 9 || (f & AF) !== 0;
        const r = c ? (ax + 6 + 0x100) & 0xffff : ax;
        return [r & 0xff0f, (f & ARITH & ~(CF | AF)) | (c ? CF | AF : 0)];
    } },
    aas: { bytes: [0x3f], run: (ax, f) => {
        const c = (ax & 15) > 9 || (f & AF) !== 0;
        const r = c ? (ax - 6 - 0x100) & 0xffff : ax;
        return [r & 0xff0f, (f & ARITH & ~(CF | AF)) | (c ? CF | AF : 0)];
    } },
    ...Object.fromEntries([10, 16].map(base => [`aam ${base}`, { bytes: [0xd4, base], run: (ax: number) => {
        const al = ax & 255;
        return [((al / base | 0) << 8) | al % base, szp(al % base)] as [number, number];
    } }])),
    ...Object.fromEntries([10, 7].map(base => [`aad ${base}`, { bytes: [0xd5, base], run: (ax: number) => {
        const al = ((ax & 255) + (ax >> 8) * base) & 255;
        return [al, szp(al)] as [number, number];
    } }])),
    salc: { bytes: [0xd6], run: (ax, f) => [(ax & 0xff00) | (f & CF ? 0xff : 0), f & ARITH] },
};
const ADJUST_AL = [0x00, 0x05, 0x09, 0x0a, 0x0f, 0x10, 0x66, 0x99, 0x9a, 0xa5, 0xf9, 0xff];
const ADJUST_AH = [0x00, 0x12, 0xff];
const ADJUST_FLAGS = [0, CF, AF, CF | AF, OF | SF | ZF | PF, ARITH];
const ADJUST_INPUTS = ADJUST_AL.flatMap(al => ADJUST_AH.flatMap(ah => ADJUST_FLAGS.map(f => [0x5a5a0000 | ah << 8 | al, f])));

// ---- guest image --------------------------------------------------------------------------

interface Case {
    name: string;
    body: number[];
    input: number[];
    output: number;
    prefill?: number;
    /** Expected output bytes per engine; undefined skips that engine. */
    expect(engine: Engine): number[] | undefined;
}

const le32 = (v: number) => [v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255];
const f64 = (x: number) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, x, true); return [...b]; };
const i64 = (x: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, x, true); return [...b]; };
const u16 = (v: number) => [v & 255, v >>> 8];
const exactlyDouble = (v: bigint) => BigInt(Number(v)) === v;

const FNINIT = [0xdb, 0xe3];
const cases: Case[] = [];

// fbld; fstp qword: WWT rounds to nearest, as x87 does under the default control word. v86
// narrows an 80-bit value by truncation, so it is compared only where binary64 is exact.
for (const v of [123456789n, -987654321012345n, 2n ** 53n - 1n, -(TEN18 - 1n), 123456789012345678n, 0n]) {
    cases.push({
        name: `fbld ${v}`, body: [...FNINIT, 0xdf, 0x26, 0xdd, 0x1f], input: bcd(v), output: 8,
        expect: e => e === "v86" && !exactlyDouble(v) ? undefined : f64(Number(v)),
    });
}
const invalidDigits = [0xab, 0xff, 0x0f, 0xf0, 0x99, 0xa0, 0x0a, 0xff, 0x09, 0x80];
cases.push({
    name: "fbld weighs digits above 9", body: [...FNINIT, 0xdf, 0x26, 0xdd, 0x1f], input: invalidDigits, output: 8,
    expect: e => e === "v86" ? undefined : f64(Number(bcdValue(invalidDigits))),
});
cases.push({
    name: "fbld negative zero loads zero", body: [...FNINIT, 0xdf, 0x26, 0xdd, 0x1f], input: bcd(0n, true), output: 8,
    expect: () => f64(0),
});

// Precision control: with PC=00 (what Direct3D sets) an add, subtract, multiply, divide or square
// root keeps 24 significand bits and the register's exponent range; PC=10 keeps binary64.
function round24(x: number): number {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, x);
    const bits = view.getBigUint64(0);
    const sign = bits & (1n << 63n);
    let mag = bits & ~(1n << 63n);
    const exp = mag >> 52n;
    if (exp === 0x7ffn || mag === 0n) return x;
    const shift = (exp === 0n ? BigInt(mag.toString(2).length) : 53n) - 24n;
    if (shift <= 0n) return x;
    const unit = 1n << shift;
    mag = (mag + (unit >> 1n) - 1n + ((mag >> shift) & 1n)) & ~(unit - 1n);
    view.setBigUint64(0, sign | mag);
    return view.getFloat64(0);
}
const f32 = (x: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, x, true); return [...b]; };
const PRECISION: Array<[string, number[], number[], (r: (x: number) => number) => number]> = [
    ["fdivp 1/3", [0xd9, 0xe8, 0xdd, 0x06, 0xde, 0xf9], f64(3), r => r(1 / 3)],
    ["fsqrt 2", [0xdd, 0x06, 0xd9, 0xfa], f64(2), r => r(Math.SQRT2)],
    ["fadd/fmul float", [0xd9, 0x06, 0xd8, 0x46, 0x04, 0xd8, 0x4e, 0x08], [...f32(0.1), ...f32(0.2), ...f32(0.5), 0, 0, 0, 0],
        r => r(r(Math.fround(0.1) + Math.fround(0.2)) * 0.5)],
    ["fadd 1+2^-30", [0xdd, 0x06, 0xdc, 0x46, 0x08], [...f64(1), ...f64(2 ** -30)], r => r(1 + 2 ** -30)],
    ["fmul keeps the exponent", [0xdd, 0x06, 0xdc, 0x4e, 0x08], [...f64(1e300), ...f64(3)], r => r(3e300)],
    // Results that are not normal binary32 values take the exact rounding; the rest round through binary32.
    ["fdiv binary64 subnormal", [0xdd, 0x06, 0xdc, 0x76, 0x08], [...f64(2 ** -1030), ...f64(3)], r => r(2 ** -1030 / 3)],
    ["fdiv binary32 subnormal range", [0xdd, 0x06, 0xdc, 0x76, 0x08], [...f64(2 ** -130), ...f64(3)], r => r(2 ** -130 / 3)],
    ["fmul above binary32 max", [0xdd, 0x06, 0xdc, 0x4e, 0x08], [...f64(3.4028234663852886e38), ...f64(1 + 2 ** -20)],
        r => r(3.4028234663852886e38 * (1 + 2 ** -20))],
    ["fmul binary64 max carries to infinity", [0xdd, 0x06, 0xdc, 0x4e, 0x08], [...f64(Number.MAX_VALUE), ...f64(1)],
        r => r(Number.MAX_VALUE)],
    ["fmul infinity", [0xdd, 0x06, 0xdc, 0x4e, 0x08], [...f64(-Infinity), ...f64(3)], () => -Infinity],
    ["fadd NaN", [0xdd, 0x06, 0xdc, 0x46, 0x08], [...f64(NaN), ...f64(1)], () => NaN],
    ["fmul negative zero", [0xdd, 0x06, 0xdc, 0x4e, 0x08], [...f64(-0), ...f64(5)], () => -0],
    ["fsub to zero", [0xdd, 0x06, 0xdc, 0x66, 0x08], [...f64(1.5), ...f64(1.5)], () => 0],
    ["fdiv negative", [0xdd, 0x06, 0xdc, 0x76, 0x08], [...f64(-1), ...f64(3)], r => r(-1 / 3)],
    ["fadd tie rounds to even", [0xdd, 0x06, 0xdc, 0x46, 0x08], [...f64(1), ...f64(2 ** -24)], r => r(1 + 2 ** -24)],
    ["fadd tie rounds up to even", [0xdd, 0x06, 0xdc, 0x46, 0x08], [...f64(1 + 2 ** -23), ...f64(2 ** -24)],
        r => r(1 + 2 ** -23 + 2 ** -24)],
];
// Seeded operands whose products and quotients span the binary64 range, subnormals and overflow included.
{
    let seed = 0x2545f491;
    const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0);
    const operand = () => {
        const view = new DataView(new ArrayBuffer(8));
        view.setUint32(0, (next() & 0x800fffff) | (next() % 0x7ff) << 20);
        view.setUint32(4, next());
        return view.getFloat64(0);
    };
    for (let i = 0; i < 48; i++) {
        const a = operand(), b = operand();
        const [ops, value] = i & 1 ? [[0xdd, 0x06, 0xdc, 0x76, 0x08], a / b] : [[0xdd, 0x06, 0xdc, 0x4e, 0x08], a * b];
        PRECISION.push([`${i & 1 ? "fdiv" : "fmul"} ${a} ${b}`, ops, [...f64(a), ...f64(b)], r => r(value)]);
    }
}
for (const [name, ops, data, expected] of PRECISION) {
    for (const [pc, cw, round] of [["24", 0x07f, round24], ["53", 0x27f, (x: number) => x]] as const) {
        cases.push({
            name: `PC=${pc} ${name}`, output: 8,
            body: [...FNINIT, 0xd9, 0x6e, 0x10, ...ops, 0xdd, 0x1f],    // fldcw [esi+16]; ...; fstp qword [edi]
            input: [...data, ...Array(16 - data.length).fill(0), ...u16(cw)],
            expect: () => f64(expected(round)),
        });
    }
}

// fldcw [esi+16] (PC=24); fld1; fdiv qword [esi]; fldcw [esi+18] (PC=53); fdiv qword [esi]; fstp qword [edi]:
// each operation rounds by the control word in force when it runs, within one block.
cases.push({
    name: "precision control changes between operations", output: 8,
    body: [...FNINIT, 0xd9, 0x6e, 0x10, 0xd9, 0xe8, 0xdc, 0x36, 0xd9, 0x6e, 0x12, 0xdc, 0x36, 0xdd, 0x1f],
    input: [...f64(3), ...Array(8).fill(0), ...u16(0x07f), ...u16(0x27f)],
    expect: () => f64(round24(1 / 3) / 3),
});

// fld a; fadd b; fmul a; fdiv b; fsqrt; fsub a; fstp: every result of a straight-line run is rounded.
for (const [pc, cw, round] of [["24", 0x07f, round24], ["53", 0x27f, (x: number) => x]] as const) {
    const [a, b] = [1.1, 2.3];
    cases.push({
        name: `PC=${pc} run of six operations`, output: 8,
        body: [...FNINIT, 0xd9, 0x6e, 0x10, 0xdd, 0x06, 0xdc, 0x46, 0x08, 0xdc, 0x0e, 0xdc, 0x76, 0x08, 0xd9, 0xfa, 0xdc, 0x26,
            0xdd, 0x1f],
        input: [...f64(a), ...f64(b), ...u16(cw)],
        expect: () => f64(round(round(Math.sqrt(round(round(round(a + b) * a) / b))) - a)),
    });
}

// fldcw PC=24; fld a; fadd b; fmul a; fldcw PC=53; fdiv b; fadd a; fstp: the run splits where the control word changes.
cases.push({
    name: "precision control changes inside a run", output: 8,
    body: [...FNINIT, 0xd9, 0x6e, 0x10, 0xdd, 0x06, 0xdc, 0x46, 0x08, 0xdc, 0x0e, 0xd9, 0x6e, 0x12, 0xdc, 0x76, 0x08, 0xdc, 0x06,
        0xdd, 0x1f],
    input: [...f64(1.1), ...f64(2.3), ...u16(0x07f), ...u16(0x27f)],
    expect: () => f64(round24(round24(1.1 + 2.3) * 1.1) / 2.3 + 1.1),
});

// fbld; fbstp: an 18-digit value survives where the register is exact.
for (const v of [TEN18 - 1n, -123456789012345678n, 42n, -(2n ** 53n)]) {
    cases.push({
        name: `fbld/fbstp ${v}`, body: [...FNINIT, 0xdf, 0x26, 0xdf, 0x37], input: bcd(v), output: 10,
        expect: () => storeExact(v),
    });
}
cases.push({
    name: "fbld/fbstp out-of-range digits store the indefinite", body: [...FNINIT, 0xdf, 0x26, 0xdf, 0x37],
    input: Array(9).fill(0xff).concat(0), output: 10, expect: () => INDEFINITE,
});

// fild qword; fbstp: the classic 64-bit integer to decimal conversion.
for (const v of [123456789012345678n, -1n, 0n, TEN18, -(TEN18 - 1n), -(2n ** 63n)]) {
    cases.push({
        name: `fild/fbstp ${v}`, body: [...FNINIT, 0xdf, 0x2e, 0xdf, 0x37], input: i64(v), output: 10,
        expect: () => storeExact(v),
    });
}

// FST/FSTP use the old TOP to copy both the value and the exact-integer shadow.
const wide = 2n ** 53n + 1n;
const fild = [0xdf, 0x2e];    // fild qword [esi]
const fistp = [0xdf, 0x3f];   // fistp qword [edi]
const fstCopies: Array<[string, number[], bigint, bigint[]]> = [
    ["FST ST(0) preserves its own shadow",
        [...fild, 0xdd, 0xd0, ...fistp], wide, [wide]],
    ["FST ST(1) copies the shadow and keeps its source",
        [0xd9, 0xee, ...fild, 0xdd, 0xd1, ...fistp, 0xdf, 0x7f, 0x08], -wide, [-wide, -wide]],
    ["FSTP ST(1) copies the shadow across the TOP wrap",
        [0xd9, 0xf7, 0xd9, 0xee, ...fild, 0xdd, 0xd9, ...fistp], wide, [wide]],
    ["FSTP ST(0) pops and preserves the exact neighbor",
        [...fild, 0xd9, 0xe8, 0xdd, 0xd8, ...fistp], wide, [wide]],
    ["FST ST(1) overwrites a stale shadow with a floating value",
        [...fild, 0xd9, 0xe8, 0xdd, 0xd1, ...fistp, 0xdf, 0x7f, 0x08], wide, [1n, 1n]],
    ["FSTP ST(1) overwrites a stale shadow before popping",
        [...fild, 0xd9, 0xe8, 0xdd, 0xd9, ...fistp], wide, [1n]],
];
for (const [name, ops, value, stored] of fstCopies) {
    cases.push({
        name, body: [...FNINIT, ...ops], input: i64(value), output: 8 * stored.length,
        expect: e => e === "v86" ? undefined : stored.flatMap(i64),
    });
}


// fldcw; fld qword; fbstp; fnstsw: rounding control, signs, range and the invalid-operation flag.
const STORE_CASES: Array<[number, number]> = [
    [1234.5, 0], [1235.5, 0], [-2.5, 0], [-0.25, 0], [-0, 0], [0.5, 0], [2.5, 1], [-2.5, 1], [2.1, 2], [-2.9, 3],
    [999999999999999872, 0], [-999999999999999872, 2], [1e18, 0], [-1e18, 0],
    [NaN, 0], [Infinity, 0], [-Infinity, 0], [2 ** 53 + 2, 0], [1e300, 3],
];
for (const [x, rc] of STORE_CASES) {
    const body = [...FNINIT, 0xd9, 0x6e, 0x08, 0xdd, 0x06, 0xdf, 0x37, 0xdf, 0xe0, 0x66, 0x89, 0x47, 0x0c];
    cases.push({
        name: `fbstp ${Object.is(x, -0) ? "-0" : x} rc=${rc}`, body, input: [...f64(x), ...u16(0x37f | rc << 10)], output: 14,
        expect: () => {
            const stored = storeDouble(x, rc);
            const invalid = stored === INDEFINITE ? 1 : 0;
            return [...stored, 0, 0, ...u16(invalid)];
        },
    });
}

// Decimal adjustments over a table of AX/flags inputs, in a guest loop.
for (const [name, op] of Object.entries(ADJUST)) {
    const n = ADJUST_INPUTS.length;
    const body = [
        0x31, 0xdb,                                     // xor ebx, ebx
        0xff, 0x74, 0xde, 0x04,                         // push dword [esi+ebx*8+4]
        0x9d,                                           // popfd
        0x8b, 0x04, 0xde,                               // mov eax, [esi+ebx*8]
        ...op.bytes,
        0x9c, 0x59,                                     // pushfd; pop ecx
        0x89, 0x04, 0xdf,                               // mov [edi+ebx*8], eax
        0x89, 0x4c, 0xdf, 0x04,                         // mov [edi+ebx*8+4], ecx
        0x43,                                           // inc ebx
        0x81, 0xfb, ...le32(n),                         // cmp ebx, n
    ];
    body.push(0x0f, 0x82, ...le32(-(body.length - 2 + 6) >>> 0)); // jb loop
    cases.push({
        name, body, input: ADJUST_INPUTS.flatMap(([eax, f]) => [...le32(eax), ...le32(0x202 | f)]), output: n * 8,
        expect: () => ADJUST_INPUTS.flatMap(([eax, f]) => {
            const [ax, flags] = op.run(eax & 0xffff, f);
            return [...le32(((eax & ~0xffff) | ax) >>> 0), ...le32(0x202 | flags)];
        }),
    });
}

// F3 0F BC/BD on a CPU that reports neither BMI1 nor LZCNT: the prefix is ignored and they run as
// bsf/bsr, leaving the destination unchanged for a zero source. CF and ZF are compared (CF set going in).
for (const [name, prefix, op, src] of [
    ["rep bsf", [], 0xbc, 0x00000080], ["rep bsf", [], 0xbc, 0], ["rep bsf", [], 0xbc, 0x80000000],
    ["rep bsr", [], 0xbd, 0x00000080], ["rep bsr", [], 0xbd, 0], ["rep bsr", [], 0xbd, 0x00000001],
    ["rep bsr", [0x66], 0xbd, 0xffff0100], ["rep bsf", [0x66], 0xbc, 0x12340000],
] as const) {
    const word = prefix.length > 0;
    const old = 0x5a5a5a5a;
    cases.push({
        name: `${word ? "16-bit " : ""}${name} 0x${src.toString(16)}`,
        body: [
            0x68, ...le32(0x203), 0x9d,                     // CF set
            0x8b, 0x06, 0x8b, 0x4e, 0x04,                   // mov eax, [esi]; mov ecx, [esi+4]
            ...prefix, 0xf3, 0x0f, op, 0xc1,                // rep bsf/bsr (e)ax, (e)cx
            0x9c, 0x5a, 0x81, 0xe2, ...le32(0x41),          // pushfd; pop edx; and edx, ZF|CF
            0x89, 0x07, 0x89, 0x57, 0x04,                   // mov [edi], eax; mov [edi+4], edx
        ],
        input: [...le32(old), ...le32(src)], output: 8,
        expect: () => {
            const s = word ? src & 0xffff : src;
            const index = s === 0 ? undefined : op === 0xbc ? 31 - Math.clz32(s & -s) : 31 - Math.clz32(s);
            const eax = index === undefined ? old : word ? (old & ~0xffff) | index : index;
            return [...le32(eax >>> 0), ...le32(s === 0 ? 0x40 : 0)];
        },
    });
}

// enter with a nesting level: frame pointers copied from the enclosing frames, then the new one.
// v86's enter32 copies them before reserving the slot for EBP, so its first copy is overwritten
// by the saved EBP; it is held to the SDM layout here only through the WWT engines.
const enterRecord = (level: number, size: number, record: number[]) => [
    0x55, 0x89, 0xe2,                                   // push ebp; mov edx, esp
    0x8d, 0x6e, 0x20,                                   // lea ebp, [esi+0x20]
    0xc8, size, 0, level,                               // enter size, level
    0x89, 0xd0, 0x29, 0xe0, 0x89, 0x07,                 // [edi] = edx - esp
    0x89, 0xd0, 0x29, 0xe8, 0x89, 0x47, 0x04,           // [edi+4] = edx - ebp
    0x8b, 0x45, 0x00, 0x29, 0xf0, 0x89, 0x47, 0x08,     // [edi+8] = [ebp] - esi
    ...record,
    0x89, 0xd4, 0x5d,                                   // mov esp, edx; pop ebp
];
const frames = [...Array(0x18).fill(0), ...le32(0x22222222), ...le32(0x11111111)];
cases.push({
    name: "enter 0x10, 3", input: frames, output: 24,
    body: enterRecord(3, 0x10, [
        0x8b, 0x45, 0xfc, 0x89, 0x47, 0x0c,             // [edi+12] = [ebp-4]
        0x8b, 0x45, 0xf8, 0x89, 0x47, 0x10,             // [edi+16] = [ebp-8]
        0x8b, 0x45, 0xf4, 0x29, 0xd0, 0x89, 0x47, 0x14, // [edi+20] = [ebp-12] - edx
    ]),
    expect: e => e === "v86" ? undefined : [32, 4, 0x20, 0x11111111, 0x22222222, -4].flatMap(v => le32(v >>> 0)),
});
cases.push({
    name: "enter 8, 1", input: frames, output: 16,
    body: enterRecord(1, 8, [0x8b, 0x45, 0xfc, 0x29, 0xd0, 0x89, 0x47, 0x0c]), // [edi+12] = [ebp-4] - edx
    expect: e => e === "v86" ? undefined : [16, 4, 0x20, -4].flatMap(v => le32(v >>> 0)),
});

// arpl adjusts the destination's RPL upward and reports it in ZF.
for (const [dst, src] of [[0x0010, 0x0023], [0x002b, 0x0008], [0x1233, 0x0001]]) {
    cases.push({
        name: `arpl ${dst.toString(16)}, ${src.toString(16)}`,
        body: [0x68, ...le32(0x202), 0x9d, 0x8b, 0x06, 0x8b, 0x4e, 0x04, 0x63, 0xc8, 0x9c, 0x5a, 0x89, 0x07, 0x89, 0x57, 0x04],
        input: [...le32(0xabcd0000 | dst), ...le32(src)], output: 8,
        expect: () => {
            const raise = (dst & 3) < (src & 3);
            const out = raise ? (dst & ~3) | (src & 3) : dst;
            return [...le32((0xabcd0000 | out) >>> 0), ...le32(0x202 | (raise ? ZF : 0))];
        },
    });
}

// 0x67 on loop/loope/loopne in 32-bit code counts in cx and leaves the upper half of ecx alone.
for (const [name, opcode, count, iterations, left] of [
    ["loop", 0xe2, 3, 3, 0],
    ["loop from cx = 0 wraps within cx", 0xe2, 0, 0x10000, 0],
    ["loope stops when ZF is clear", 0xe1, 3, 1, 2],
    ["loopne runs while ZF is clear", 0xe0, 3, 3, 0],
] as const) {
    cases.push({
        name: `addr16 ${name}`, input: [], output: 8,
        body: [
            0xb9, ...le32(0x12340000 | count),              // mov ecx, 0x1234nnnn
            0x31, 0xc0,                                     // xor eax, eax
            0x40,                                           // inc eax (leaves ZF clear)
            0x67, opcode, 0xfc,                             // loop cx, back to inc
            0x89, 0x07, 0x89, 0x4f, 0x04,                   // mov [edi], eax; mov [edi+4], ecx
        ],
        expect: () => [...le32(iterations), ...le32((0x12340000 | left) >>> 0)],
    });
}

// maskmovq / maskmovdqu: only bytes whose mask byte has bit 7 set are written at ds:[edi].
const MASK = [0x80, 0x00, 0xff, 0x7f, 0x81, 0x01, 0xc0, 0x40, 0x00, 0x80, 0x7f, 0xfe, 0x01, 0x80, 0x00, 0xff];
const DATA = Array.from({ length: 16 }, (_, i) => 0x10 + i);
const masked = (n: number) => DATA.slice(0, n).map((b, i) => MASK[i] & 0x80 ? b : 0xee);
cases.push({
    name: "maskmovq", body: [0x0f, 0x6f, 0x06, 0x0f, 0x6f, 0x4e, 0x08, 0x0f, 0xf7, 0xc1, 0x0f, 0x77],
    input: [...DATA.slice(0, 8), ...MASK.slice(0, 8)], output: 16, prefill: 0xee,
    expect: () => [...masked(8), ...Array(8).fill(0xee)],
});
cases.push({
    name: "maskmovdqu", body: [0xf3, 0x0f, 0x6f, 0x06, 0xf3, 0x0f, 0x6f, 0x4e, 0x10, 0x66, 0x0f, 0xf7, 0xc1],
    input: [...DATA, ...MASK], output: 16, prefill: 0xee, expect: () => masked(16),
});

// ffreep, the fstp alias D9 D8+i and the 8087/287 mode controls.
cases.push({
    name: "ffreep, fstp1, fneni/fndisi/fnsetpm",
    body: [
        ...FNINIT, 0xdd, 0x06, 0xdd, 0x46, 0x08, 0xdd, 0x46, 0x10, // fld [esi]; fld [esi+8]; fld [esi+16]
        0xdf, 0xc0,                                     // ffreep st(0): drops 7.0
        0xd9, 0xd9,                                     // fstp1 st(1): st(1) = 5.0, pop
        0xdb, 0xe0, 0xdb, 0xe1, 0xdb, 0xe4,             // fneni; fndisi; fnsetpm
        0xdf, 0xe0, 0x66, 0x89, 0x07,                   // fnstsw ax; mov [edi], ax
        0xdd, 0x5f, 0x08,                               // fstp qword [edi+8]
        0xdf, 0xe0, 0x66, 0x89, 0x47, 0x10,             // fnstsw ax; mov [edi+16], ax
    ],
    input: [...f64(3), ...f64(5), ...f64(7)], output: 18,
    expect: () => [...u16(7 << 11), 0, 0, 0, 0, 0, 0, ...f64(5), ...u16(0)],
});

// The tag word as each reader sees it (FNSTENV's full word, FXSAVE's abridged byte, FXAM's
// class) after pushes, FFREE, EMMS and a push in a callee, with block edges between them.
cases.push({
    name: "x87 tag word through ffree, emms and a call",
    body: [
        ...FNINIT, 0x55, 0x89, 0xe5,                    // push ebp; mov ebp, esp
        0x81, 0xec, ...le32(0x220), 0x83, 0xe4, 0xf0,   // sub esp, 0x220; and esp, -16
        0xdd, 0x06, 0xdd, 0x46, 0x08, 0xeb, 0x00,       // fld [esi]; fld [esi+8]; jmp $+2
        0xd9, 0x34, 0x24, 0x66, 0x8b, 0x44, 0x24, 0x08, // fnstenv [esp]; mov ax, [esp+8]
        0x66, 0x89, 0x07,                               // mov [edi], ax
        0xdd, 0xc1, 0xeb, 0x00,                         // ffree st(1); jmp $+2
        0xd9, 0x34, 0x24, 0x66, 0x8b, 0x44, 0x24, 0x08, // fnstenv [esp]; mov ax, [esp+8]
        0x66, 0x89, 0x47, 0x02,                         // mov [edi+2], ax
        0x0f, 0x77, 0xeb, 0x00,                         // emms; jmp $+2
        0xd9, 0x34, 0x24, 0x66, 0x8b, 0x44, 0x24, 0x08, // fnstenv [esp]; mov ax, [esp+8]
        0x66, 0x89, 0x47, 0x04,                         // mov [edi+4], ax
        0xeb, 0x04, 0xdd, 0x46, 0x10, 0xc3,             // jmp over; inner: fld [esi+16]; ret
        0xe8, ...le32(-9 >>> 0),                        // over: call inner
        0x0f, 0xae, 0x04, 0x24,                         // fxsave [esp]
        0x0f, 0xb6, 0x44, 0x24, 0x04, 0x66, 0x89, 0x47, 0x06, // movzx eax, byte [esp+4]; mov [edi+6], ax
        0xd9, 0x34, 0x24, 0x66, 0x8b, 0x44, 0x24, 0x08, // fnstenv [esp]; mov ax, [esp+8]
        0x66, 0x89, 0x47, 0x08,                         // mov [edi+8], ax
        0xd9, 0xe5, 0xdf, 0xe0, 0x66, 0x89, 0x47, 0x0a, // fxam; fnstsw ax; mov [edi+10], ax
        0xdd, 0x5f, 0x0c,                               // fstp qword [edi+12]
        0x89, 0xec, 0x5d,                               // mov esp, ebp; pop ebp
    ],
    input: [...f64(3), ...f64(5), ...f64(7)], output: 20,
    // Physical registers 7 and 6, then 6 alone, then none; the callee's push lands in 5.
    expect: () => [...u16(0x0fff), ...u16(0xcfff), ...u16(0xffff), ...u16(0x20), ...u16(0xf3ff),
        ...u16(5 << 11 | 0x400), ...f64(7)],
});

/** The image every engine runs: a v86 entry, a driver calling each case, and the cases. */
function buildImage(): { image: Uint8Array; at: Map<string, number> } {
    const mem = new Uint8Array(IMG);
    const dv = new DataView(mem.buffer);
    [0x1badb002, 0x10000, (-0x1badb002 - 0x10000) >>> 0, BASE, BASE, BASE + IMG, BASE + IMG, BASE + 0x40]
        .forEach((v, i) => dv.setUint32(i * 4, v, true));
    // The cases set IF through popfd; cli lets the final hlt stop v86.
    mem.set([0xbc, ...le32(STACK), 0xe8, ...le32(DRIVER - (BASE + 0x40 + 10)), 0xfa, 0xf4], 0x40);
    let code = CODE, input = INPUT, output = OUTPUT, driver = DRIVER;
    const at = new Map<string, number>();
    for (const c of cases) {
        const fn = [0xbe, ...le32(input), 0xbf, ...le32(output), ...c.body, 0xc3];
        mem.set(fn, code - BASE);
        mem.set(c.input, input - BASE);
        if (c.prefill !== undefined) mem.fill(c.prefill, output - BASE, output - BASE + c.output);
        mem.set([0xe8, ...le32(code - (driver + 5))], driver - BASE);
        at.set(c.name, output);
        driver += 5;
        code += fn.length;
        input += (c.input.length + 15) & ~15;
        output += (c.output + 15) & ~15;
    }
    mem[driver - BASE] = 0xc3;
    if (driver >= CODE || code >= INPUT || input >= OUTPUT || output >= STACK - 0x1000) throw new Error("image overflow");
    return { image: mem, at };
}

async function runWwt(kind: Kind, image: Uint8Array): Promise<Uint8Array> {
    const fast = kind === "fast";
    const compiler = await WwtCompiler.fromBytes(await Bun.file(COMPILERS[kind]).arrayBuffer(), kind);
    const machine = new BottleShipMachine(compiler, RAM);
    await machine.init();
    try {
        const mem = new Uint8Array(machine.memory.buffer);
        const view = new DataView(machine.memory.buffer);
        mem.set(image, BASE);
        machine.codeEnd = () => BASE + IMG;
        const cpu = machine.newCpu();
        const A = machine.abi.cpu;
        view.setUint32(cpu + A.GPR + 16, STACK - 4, true);
        view.setUint32(STACK - 4, machine.stopAddress, true);
        view.setUint32(cpu + A.PREEMPT_AT, fast ? 0xffffffff : 0x70000000, true);
        machine.onPreempt = () => false;
        machine.onFault = (_cpu, code, eip) => {
            throw new Error(`fault 0x${(code >>> 0).toString(16)} at 0x${eip.toString(16)}`);
        };
        expect(machine.run(cpu, DRIVER)).toBe(machine.stopAddress);
        return mem.slice(BASE, BASE + IMG);
    } finally { machine.dispose(); }
}

async function runV86(relaxed: boolean, image: Uint8Array): Promise<Uint8Array> {
    const g = globalThis as { window?: unknown };
    const had = "window" in g, saved = g.window;
    if (had) delete g.window;
    try {
        const { V86 } = await import(LIB);
        const em = new V86({ autostart: false, memory_size: 16 << 20, wasm_path: V86_WASM, log_level: 0, disable_jit: 1 });
        await new Promise<void>(r => em.add_listener("emulator-loaded", r));
        try {
            const c = em.v86.cpu;
            c.reboot_internal(); c.reset_memory(); c.load_multiboot(image.slice().buffer);
            c.wm.exports.set_relaxed_fpu(relaxed ? 1 : 0);
            await new Promise<void>((resolve, reject) => {
                const t = setTimeout(() => { em.stop(); reject(new Error("guest did not halt")); }, 60000);
                em.bus.register("cpu-event-halt", () => { clearTimeout(t); em.stop(); resolve(); });
                em.run();
            });
            const out = new Uint8Array(IMG);
            const words = new DataView(out.buffer);
            for (let i = 0; i < IMG; i += 4) words.setUint32(i, c.read32s(BASE + i) >>> 0, true);
            return out;
        } finally {
            await em.destroy();
            await new Promise(r => setTimeout(r, 0));
        }
    } finally {
        if (had) g.window = saved;
    }
}

function mismatches(engine: Engine, result: Uint8Array, at: Map<string, number>): string[] {
    const bad: string[] = [];
    for (const c of cases) {
        const want = c.expect(engine);
        if (!want) continue;
        const from = at.get(c.name)! - BASE;
        const got = [...result.subarray(from, from + want.length)];
        if (got.some((b, i) => b !== want[i])) {
            const hex = (bytes: number[]) => bytes.map(b => b.toString(16).padStart(2, "0")).join(" ");
            bad.push(`${c.name}: got ${hex(got.slice(0, 32))} want ${hex(want.slice(0, 32))}`);
        }
    }
    return bad;
}

describe("WWT instruction coverage", () => {
    const { image, at } = buildImage();

    for (const kind of ["fast", "protected"] as const) {
        test(`${kind} compiler matches the oracle`, async () => {
            expect(mismatches(kind, await runWwt(kind, image), at)).toEqual([]);
        });
    }

    describe.skipIf(!HAVE_V86)("BottleShip v86 reference", () => {
        for (const relaxed of [true, false]) {
            test(`v86 (relaxed x87=${relaxed}) matches the same oracle`, async () => {
                expect(mismatches("v86", await runV86(relaxed, image), at)).toEqual([]);
            }, 120000);
        }
    });
});

// ---- faults -------------------------------------------------------------------------------

const PARK = 0x20000;

async function faultsOf(kind: Kind, code: number[], regs: Partial<Record<number, number>> = {}, data: number[] = []) {
    const fast = kind === "fast";
    const compiler = await WwtCompiler.fromBytes(await Bun.file(COMPILERS[kind]).arrayBuffer(), kind);
    const machine = new BottleShipMachine(compiler, RAM);
    await machine.init();
    try {
        const mem = new Uint8Array(machine.memory.buffer);
        const view = new DataView(machine.memory.buffer);
        mem.set([...code, 0xc3], PARK);
        mem.set(data, PARK + 0x1000);
        machine.codeEnd = () => PARK + code.length + 1;
        const cpu = machine.newCpu();
        const A = machine.abi.cpu;
        for (const [r, v] of Object.entries(regs)) view.setUint32(cpu + A.GPR + Number(r) * 4, v!, true);
        view.setUint32(cpu + A.GPR + 6 * 4, PARK + 0x1000, true);
        view.setUint32(cpu + A.GPR + 16, STACK, true);
        view.setUint32(STACK, machine.stopAddress, true);
        view.setUint32(cpu + A.PREEMPT_AT, fast ? 0xffffffff : 0x70000000, true);
        const faults: Array<[number, number]> = [];
        machine.onFault = (_cpu, c, eip) => { faults.push([c >>> 0, eip]); return machine.stopAddress; };
        expect(machine.run(cpu, PARK)).toBe(machine.stopAddress);
        return { faults, abi: machine.abi.fault };
    } finally { machine.dispose(); }
}

describe.each(["fast", "protected"] as const)("%s compiler faults", kind => {
    test("aam 0 raises a divide error at the instruction", async () => {
        const { faults, abi } = await faultsOf(kind, [0xd4, 0x00]);
        expect(faults).toEqual([[abi.INTEGER_DIVIDE_BY_ZERO, PARK]]);
    });

    test("bound passes an index inside the bounds and raises #BR outside them", async () => {
        const limits = [...le32(-3 >>> 0), ...le32(10)];
        for (const [index, inside] of [[-3, true], [10, true], [11, false], [-4, false]] as const) {
            const { faults, abi } = await faultsOf(kind, [0x62, 0x06], { 0: index >>> 0 }, limits);
            expect(faults).toEqual(inside ? [] : [[abi.ARRAY_BOUNDS_EXCEEDED, PARK]]);
        }
        const words = [...u16(-3 & 0xffff), ...u16(10)];
        const { faults, abi } = await faultsOf(kind, [0x66, 0x62, 0x06], { 0: 0x7fff000b }, words);
        expect(faults).toEqual([[abi.ARRAY_BOUNDS_EXCEEDED, PARK]]);
    });

    test("an instruction the compiler cannot translate reports UNSUPPORTED at its address", async () => {
        const { faults, abi } = await faultsOf(kind, [0x90, 0xf2, 0x0f, 0x7c, 0xc1]); // nop; haddps
        expect(faults).toEqual([[abi.UNSUPPORTED, PARK + 1]]);
    });
});

/** The guest IDT path: an untranslatable instruction reaches the #UD gate like any CPU without it. */
describe.each(["fast", "protected"] as const)("%s WwtCpu exception delivery", kind => {
    async function deliver(code: number[], registers: Record<number, number> = {}) {
        const fast = kind === "fast";
        const host = new BottleShipMachine(await WwtCompiler.fromBytes(await Bun.file(COMPILERS[kind]).arrayBuffer(), kind), RAM);
        await host.init();
        const cpuState = host.nativeAlloc(4096, 4096);
        const wasm = (name: string) => Bun.file(new URL("../../public/" + name, import.meta.url)).arrayBuffer();
        const hooks = await installWwtHypercall(host, RAM, cpuState, {
            hypercall: await wasm("wwt-hypercall.wasm"), d3d9Arena: await wasm("wwt-d3d9-arena.wasm"),
        });
        const core = new WwtCpu(host, RAM, hooks, cpuState);
        if (fast) core.setCodePermissionReader(() => true);
        const view = new DataView(core.mem8.buffer);
        const gdt = 0x8000, idt = 0x9000, handlers = 0xa000, entry = 0x30000, stack = 0x58000;
        view.setUint32(gdt + 8, 0x0000ffff, true); view.setUint32(gdt + 12, 0x00cf9a00, true);
        for (const sel of [0x10, 0x18]) { view.setUint32(gdt + sel, 0x0000ffff, true); view.setUint32(gdt + sel + 4, 0x00cf9200, true); }
        for (const vector of [0, 4, 5, 6]) {
            const handler = handlers + vector * 16;
            core.mem8.set([0xb8, vector, 0, 0, 0, 0xef, 0xeb, 0xfe], handler); // mov eax, vector; out dx, eax; jmp $
            view.setUint32(idt + vector * 8, (handler & 0xffff) | 0x80000, true);
            view.setUint32(idt + vector * 8 + 4, (handler & 0xffff0000) | 0x8e00, true);
        }
        core.enterProtectedMode({ eip: entry, esp: stack, gdtBase: gdt, idtBase: idt });
        core.registerCodeRange(handlers, handlers + 0x1000, !fast);
        core.registerCodeRange(entry, entry + 0x1000, !fast);
        const options = globalThis as { __wwtPeAot?: unknown };
        const aot = options.__wwtPeAot;
        options.__wwtPeAot = false;
        try {
            await core.registerPeImage("probe.exe", entry - 0x1000, 0x3000, new Uint8Array(0));
        } finally {
            if (aot === undefined) delete options.__wwtPeAot; else options.__wwtPeAot = aot;
        }
        core.mem8.set(code, entry);
        core.mem8.set([...le32(0), ...le32(4)], entry + 0x800);
        const received: number[] = [];
        core.io.register_write(0x1234, null, undefined, undefined, value => { received.push(value); core.requestYield(); });
        for (const [r, v] of Object.entries(registers)) core.reg32[Number(r)] = v;
        core.reg32[2] = 0x1234;
        core.reg32[6] = entry + 0x800;
        const warnings: string[] = [];
        const warn = console.warn;
        console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
        try {
            // A slice may end at the delivery itself; the handler runs in the next one.
            runGuest(core, () => received.length > 0);
        } finally { console.warn = warn; }
        const esp = core.reg32[4] >>> 0;
        return { received, frame: [view.getUint32(esp, true), view.getUint32(esp + 4, true) & 0xffff], esp, stack, warnings, core };
    }

    test("an untranslatable instruction is delivered to the #UD gate with the faulting EIP", async () => {
        const { received, frame, esp, stack, warnings, core } = await deliver([0x90, 0xf2, 0x0f, 0x7c, 0xc1]);
        expect(received).toEqual([6]);
        expect(frame).toEqual([0x30001, 0x08]);
        expect(esp).toBe(stack - 12);
        expect(warnings.filter(w => w.includes("untranslatable instruction at probe.exe+0x1001 bytes=[f2 0f 7c c1"))).toHaveLength(1);
        expect(core.getTranslationStats().untranslatable).toEqual([0x30001]);
    });

    test("descriptor-table reads answer from the boot GDT and IDT with their access checks", async () => {
        const flags = (at: number) => [0x9c, 0x58, 0x89, 0x46, at];  // pushfd; pop eax; mov [esi+at], eax
        const { received, core } = await deliver([
            0x0f, 0x01, 0x06,                               // sgdt [esi]
            0x0f, 0x01, 0x4e, 0x08,                         // sidt [esi+8]
            0xb8, ...le32(-1 >>> 0), 0x0f, 0x00, 0xc0,      // mov eax, -1; sldt eax
            0x89, 0x46, 0x10,                               // mov [esi+16], eax
            0xc7, 0x46, 0x14, ...le32(0xaaaaaaaa),          // mov dword [esi+20], 0xaaaaaaaa
            0x0f, 0x00, 0x4e, 0x14,                         // str [esi+20]
            0xbb, ...le32(0x08), 0x0f, 0x02, 0xd3,          // mov ebx, 8; lar edx, ebx
            0x89, 0x56, 0x18, ...flags(0x1c),               // mov [esi+24], edx
            0x0f, 0x03, 0xc3, 0x89, 0x46, 0x20,             // lsl eax, ebx; mov [esi+32], eax
            0x0f, 0x00, 0xe3, ...flags(0x24),               // verr bx
            0x0f, 0x00, 0xeb, ...flags(0x28),               // verw bx
            0xbb, ...le32(0x10), 0x0f, 0x00, 0xeb, ...flags(0x2c), // mov ebx, 0x10; verw bx
            0xbb, ...le32(0x23), 0xba, ...le32(0x55555555), // mov ebx, 0x23; mov edx, 0x55555555
            0x0f, 0x02, 0xd3, 0x89, 0x56, 0x30, ...flags(0x34), // lar edx, ebx; mov [esi+48], edx
            0xba, ...le32(0x1234), 0xb8, ...le32(0x77), 0xef, // out 0x1234, 0x77
        ]);
        expect(received).toEqual([0x77]);
        const view = new DataView(core.mem8.buffer, 0x30800);
        const zf = (at: number) => (view.getUint32(at, true) & 0x40) !== 0;
        expect([view.getUint16(0, true), view.getUint32(2, true), view.getUint16(8, true), view.getUint32(10, true)])
            .toEqual([31, 0x8000, 2047, 0x9000]);
        expect([view.getUint32(16, true), view.getUint32(20, true)]).toEqual([0, 0xaaaa0000]);
        expect([view.getUint32(24, true), zf(28), view.getUint32(32, true)]).toEqual([0x00c09a00, true, 0xffffffff]);
        expect([zf(36), zf(40), zf(44)]).toEqual([true, false, true]);
        expect([view.getUint32(48, true), zf(52)]).toEqual([0x55555555, false]);
    });

    // EDX is the probe port (0x1234), so div ecx with ECX=1 has a quotient that does not fit.
    test("a zero divisor and a quotient that does not fit are both delivered to the #DE gate at the instruction", async () => {
        for (const ecx of [0, 1]) {
            const { received, frame } = await deliver([0xf7, 0xf1], { 1: ecx });
            expect(received).toEqual([0]);
            expect(frame).toEqual([0x30000, 0x08]);
        }
    });

    test("into traps to the #OF gate after itself only when OF is set", async () => {
        const clear = await deliver([0x31, 0xc0, 0xce, 0xb8, ...le32(0x77), 0xef]);   // xor eax, eax; into; out 0x1234, 0x77
        expect(clear.received).toEqual([0x77]);
        const set = await deliver([0xb0, 0x7f, 0x04, 0x01, 0xce]);                  // mov al, 0x7f; add al, 1; into
        expect(set.received).toEqual([4]);
        expect(set.frame).toEqual([0x30005, 0x08]);
    });

    test("bound outside the bounds is delivered to the #BR gate", async () => {
        const { received, frame } = await deliver([0x62, 0x06], { 0: 9 });
        expect(received).toEqual([5]);
        expect(frame).toEqual([0x30000, 0x08]);
    });
});
