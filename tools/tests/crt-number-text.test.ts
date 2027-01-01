/** Text to number as the Microsoft CRT does it: limits, signs, prefixes, end pointers, errno. */
import { beforeEach, expect, test } from "bun:test";
import { F80_SIZE, FPU_ST_OFFSET, fpuPush } from "../../src/worker/core/fpu-helper";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { msvcrtModule } from "../../src/worker/api/msvcrt.api";
import { readDouble, registerCrtNumberTextExports } from "../../src/worker/modules/crt-number-text";

const TEXT = 0x100, WIDE = 0x800, END = 0x40, ERANGE = 34, EINVAL = 22;
const mem = new Uint8Array(0x1000), reg32 = new Int32Array(8), exports: Record<string, any> = {};
let errno = 0;

beforeEach(() => {
    Mem.bind(() => mem);
    errno = 0;
    registerCrtNumberTextExports(exports, { process: { v86: { cpu: { reg32 } } } as never, setErrno: code => { errno = code; } });
});

function put(text: string): void {
    mem.fill(0, TEXT);
    for (let i = 0; i < text.length; i++) {
        mem[TEXT + i] = text.charCodeAt(i);
        new DataView(mem.buffer).setUint16(WIDE + i * 2, text.charCodeAt(i), true);
    }
}

/** [value, characters read, errno] of a strtol form; its wide twin must answer the same. */
function parse(narrow: string, wide: string, text: string, base: number, bits: 32 | 64 = 32): [number | bigint, number, number] {
    put(text);
    const [a, b] = [[narrow, TEXT, 1], [wide, WIDE, 2]].map(([name, at, size]) => {
        errno = 0;
        const low = exports[name as string]({}, mem, [at as number, END, base]);
        const value = bits === 64 ? (BigInt(reg32[2]!) << 32n) | BigInt(low >>> 0) : low | 0;
        return [value, (Mem.readUint32(END)! - (at as number)) / (size as number), errno] as [number | bigint, number, number];
    });
    expect(b).toEqual(a!);
    return a!;
}
const strtol = (text: string, base = 10) => parse("strtol", "wcstol", text, base);
const strtoul = (text: string, base = 10) => parse("strtoul", "wcstoul", text, base);
const strtoi64 = (text: string, base = 10) => parse("_strtoi64", "_wcstoi64", text, base, 64);
const strtoui64 = (text: string, base = 10) => parse("_strtoui64", "_wcstoui64", text, base, 64);

test("strtol: spaces, sign, prefix, base, and where it stopped", () => {
    expect(strtol(" \t\n-42abc")).toEqual([-42, 6, 0]);
    expect(strtol("+7")).toEqual([7, 2, 0]);
    expect(strtol("0x1fz", 0)).toEqual([31, 4, 0]);
    expect(strtol("0X1F", 16)).toEqual([31, 4, 0]);
    expect(strtol("0x1f", 10)).toEqual([0, 1, 0]);
    expect(strtol("0778", 0)).toEqual([63, 3, 0]);
    expect(strtol("zz", 36)).toEqual([1295, 2, 0]);
    expect(strtol("0", 0)).toEqual([0, 1, 0]);
});

test("without a digit the end pointer is the start of the text", () => {
    for (const text of ["", "   abc", "-", "+-1", "@"]) expect(strtol(text)).toEqual([0, 0, 0]);
    expect(strtol("  0xg", 16)).toEqual([0, 0, 0]);
    expect(strtol("12", 1)).toEqual([0, 0, EINVAL]);
    expect(strtol("12", 37)).toEqual([0, 0, EINVAL]);
});

test("a number out of range is the limit, and the end pointer is still behind it", () => {
    expect(strtol("2147483647")).toEqual([0x7fffffff, 10, 0]);
    expect(strtol("2147483648")).toEqual([0x7fffffff, 10, ERANGE]);
    expect(strtol("-2147483648")).toEqual([-0x80000000, 11, 0]);
    expect(strtol("-99999999999999999999 ")).toEqual([-0x80000000, 21, ERANGE]);
    expect(strtol("ffffffff", 16)).toEqual([0x7fffffff, 8, ERANGE]);
    expect(strtoul("ffffffff", 16)).toEqual([-1, 8, 0]);
    expect(strtoul("4294967296")).toEqual([-1, 10, ERANGE]);
    expect(strtoul("-1")).toEqual([-1, 2, 0]);
});

test("the 64-bit forms", () => {
    expect(strtoi64("-9223372036854775808")).toEqual([-0x8000000000000000n, 20, 0]);
    expect(strtoi64("9223372036854775808")).toEqual([0x7fffffffffffffffn, 19, ERANGE]);
    expect(strtoi64("0x123456789abcdef", 0)).toEqual([0x123456789abcdefn, 17, 0]);
    expect(strtoui64("18446744073709551615")).toEqual([-1n, 20, 0]);
    expect(strtoui64("18446744073709551616")).toEqual([-1n, 20, ERANGE]);
    expect(strtoi64("x")).toEqual([0n, 0, 0]);
});

test("atoi and its forms wrap and never touch errno", () => {
    for (const [text, value] of [[" -12x", -12], ["4294967297", 1], ["2147483648", -0x80000000], ["abc", 0], ["0x10", 0]] as const) {
        put(text);
        for (const [name, at] of [["atoi", TEXT], ["atol", TEXT], ["_wtoi", WIDE], ["_wtol", WIDE]] as const) expect(exports[name]({}, mem, [at])).toBe(value);
    }
    put("-1234567890123");
    for (const [name, at] of [["_atoi64", TEXT], ["_wtoi64", WIDE]] as const) {
        const low = exports[name]({}, mem, [at]);
        expect((BigInt(reg32[2]!) << 32n) | BigInt(low >>> 0)).toBe(-1234567890123n);
    }
    expect(errno).toBe(0);
});

test("strtod reads what a C number is and no more", () => {
    const cases: [string, number, number][] = [
        ["  3.25abc", 3.25, 6], ["-.5", -0.5, 3], ["1.", 1, 2], ["1e3x", 1000, 3], ["1e", 1, 1], ["1e+", 1, 1], ["2d2", 200, 3],
        [".", 0, 0], ["-", 0, 0], ["Infinity", 0, 0], ["nan", 0, 0], ["1.5.5", 1.5, 3], ["1.#INF", 1, 2], ["0x10", 0, 1],
        ["0.1", 0.1, 3], ["123456789012345678", 123456789012345678, 18],
    ];
    for (const [text, value, length] of cases) {
        put(text);
        expect([text, readDouble(TEXT)]).toEqual([text, expect.objectContaining({ value, length })]);
        expect(readDouble(WIDE, true)).toEqual(readDouble(TEXT));
        exports["strtod"]({}, mem, [TEXT, END]);
        expect(Mem.readUint32(END)).toBe(TEXT + length);
        exports["wcstod"]({}, mem, [WIDE, END]);
        expect(Mem.readUint32(END)).toBe(WIDE + length * 2);
    }
    expect(errno).toBe(0);
    for (const [text, value] of [["1e999", Infinity], ["-1e999", -Infinity], ["1e-999", 0]] as const) {
        put(text); errno = 0;
        expect(readDouble(TEXT).value).toBe(value);
        exports["strtod"]({}, mem, [TEXT, 0]);
        expect(errno).toBe(ERANGE);
    }
});

test("C99 integer conversions return both words and strtof checks the float range", () => {
    expect(parse("strtoll", "_wcstoi64", "-0x100000001!", 0, 64)).toEqual([-4294967297n, 12, 0]);
    expect(parse("strtoull", "_wcstoui64", "0xffffffffffffffff", 0, 64)).toEqual([-1n, 18, 0]);
    expect(parse("strtoull", "_wcstoui64", "-18446744073709551616!", 10, 64)).toEqual([-1n, 21, ERANGE]);
    expect(parse("strtoull", "_wcstoui64", "-18446744073709551615!", 10, 64)).toEqual([1n, 21, 0]);
    expect(strtoul("-4294967296!")).toEqual([-1, 11, ERANGE]);
    expect(strtoul("-4294967295!")).toEqual([1, 11, 0]);
    for (const text of ["1e39", "1e-49"]) {
        put(text);
        errno = 0;
        exports["strtof"]({}, mem, [TEXT, END]);
        expect(Mem.readUint32(END)).toBe(TEXT + text.length);
        expect(errno).toBe(ERANGE);
    }
});

test("strtof rounds to float before pushing ST(0)", () => {
    const v86 = { cpu: { wasm_memory: new WebAssembly.Memory({ initial: 1 }) } };
    registerCrtNumberTextExports(exports, { process: { v86 } as never, setErrno: code => { errno = code; } });
    const buf = new Uint8Array(v86.cpu.wasm_memory.buffer), slot = FPU_ST_OFFSET + 7 * F80_SIZE;
    fpuPush(v86, 16777216);
    const bits = buf.slice(slot, slot + F80_SIZE);
    buf.fill(0, slot, slot + F80_SIZE);
    buf[1032] = 0;
    put("16777217!");
    exports["strtof"]({}, mem, [TEXT, END]);
    expect(Mem.readUint32(END)).toBe(TEXT + 8);
    expect(buf.slice(slot, slot + F80_SIZE)).toEqual(bits);
});

test("every form is exported with the arguments it takes", () => {
    const counts = Object.fromEntries(Object.keys(exports).map(name => [name, msvcrtModule.functions.find(f => f.name === name)?.params.length]));
    expect(counts).toEqual(Object.fromEntries(Object.keys(exports).map(name => [name, /to(ll?|ull?|i64|ui64)$/.test(name) && !/^_?(w|a)to/.test(name) ? 3 : /^(str|wcs)to[df]$/.test(name) ? 2 : 1])));
});

test("strtof follows UCRT syntax, end pointers and single rounding", () => {
    const v86 = { cpu: { wasm_memory: new WebAssembly.Memory({ initial: 1 }) } };
    registerCrtNumberTextExports(exports, { process: { v86 } as never, setErrno: code => { errno = code; } });
    const buf = new Uint8Array(v86.cpu.wasm_memory.buffer), slot = FPU_ST_OFFSET + 7 * F80_SIZE;
    for (const [text, value, count, code] of [
        ["1D2!", 1, 1, 17], ["0x1.8p+1!", 3, 8, 17], ["INF!", Infinity, 3, 17],
        [" -Infinity!", -Infinity, 10, 17], ["NaN(x)!", NaN, 6, 17], ["0x!", 0, 1, 17],
        ["1.0000000596046448!", 1.0000001192092896, 18, 17],
        ["1.000000059604644775390625!", 1, 26, 17], ["1.e+!", 1, 2, 17],
        ["0x1p128!", Infinity, 7, ERANGE], ["0x1p-150!", 0, 8, ERANGE],
        ["0x1p-149!", 2 ** -149, 8, 17], [" -.!", 0, 0, 17],
    ] as const) {
        buf.fill(0);
        fpuPush(v86, value);
        const bits = buf.slice(slot, slot + F80_SIZE);
        buf.fill(0);
        put(text);
        errno = 17;
        exports["strtof"]({}, mem, [TEXT, END]);
        expect([text, Mem.readUint32(END)! - TEXT, errno, buf.slice(slot, slot + F80_SIZE)]).toEqual([text, count, code, bits]);
    }
    put("1D2!");
    expect(readDouble(TEXT)).toMatchObject({ value: 100, length: 3 });
});
