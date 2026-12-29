/**
 * What printf prints on Windows, for msvcrt.dll and for the Universal CRT.
 *
 * Ground truth: the tables of Wine's dlls/msvcrt/tests/printf.c and
 * dlls/ucrtbase/tests/printf.c, which pass on real Windows. Crysis names the variants of its
 * compiled shaders with "(RT%I64x)": without the high word two variants share one name.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import type { ThunkImplementation } from "../../src/worker/core/thunking/thunk-dispatcher";
import { ArrayVaListReader, formatCLazy, type FormatCLazyOptions } from "../../src/worker/modules/crt-format";
import type { PrintfDialect } from "../../src/worker/modules/crt-format-number";
import { registerCrtBoundedFormatExports } from "../../src/worker/modules/crt-bounded-format";
import { scanfCore, countScanfSlots } from "../../src/worker/modules/crt-scanf";
import { variadicSlots } from "../../src/worker/modules/crt-format";
import { expandMessage } from "../../src/worker/modules/kernel32/format-message";
import { preserveMemBinding } from "./helpers/scoped-process-state";

const IND = [0, 0xfff80000];
const NAN = [0, 0x7ff80000];
const double = (value: number): number[] => [...new Uint32Array(new Float64Array([value]).buffer)];
const int64 = (value: bigint): number[] => [Number(value & 0xffffffffn), Number((value >> 32n) & 0xffffffffn)];
const format = (text: string, args: number[], opts?: FormatCLazyOptions): string =>
    formatCLazy(text, new ArrayVaListReader(args, 0), () => "foo", opts);

describe("printf of msvcrt", () => {
    test.each<[string, bigint, string]>([
        ["(RT%I64x)", 0x4004000001n, "(RT4004000001)"],
        ["%I64d", -8589934591n, "-8589934591"],
        ["%lld", -8589934591n, "-8589934591"],
        ["%I64d", -(1n << 63n), "-9223372036854775808"],
        ["%+10.8I64d", 100n, " +00000100"],
        ["%05I64d", -100n, "-0100"],
        ["%-8.5I64d", -100n, "-00100  "],
        ["%.0I64d", 0n, ""],
        ["%#+21.18I64x", -100n, " 0x00ffffffffffffff9c"],
        ["%#+18.21I64X", -100n, "0X00000FFFFFFFFFFFFFF9C"],
        ["%#+24.20I64o", -100n, " 01777777777777777777634"],
        ["%#+25.22I64u", -1n, "   0018446744073709551615"],
        ["%jd", -1n, "-1"],
        ["%I64D", -1n, "D"],
    ])("%s of the 64-bit %p is %p", (text, value, expected) => {
        expect(format(text, int64(value))).toBe(expected);
    });

    test("a 64-bit argument takes both of its slots", () => {
        expect(format("%I64x %d %llu %s", [...int64(0x4004000001n), 7, ...int64(1n << 32n), 1])).toBe("4004000001 7 4294967296 foo");
    });

    test.each<[string, number, string]>([
        ["%hx", 0x12345, "2345"], ["%hd", 0xffff, "-1"], ["%hhx", 0x12345, "2345"], ["%ld", -1, "-1"],
        ["%I32d", 1, "1"], ["%Ix", 0x123456, "123456"], ["%zx", 1, "1"], ["%tx", 1, "1"],
        ["%#012x", 1, "0x0000000001"], ["%#012x", 0, "000000000000"], ["%#04.8x", 0, "00000000"],
        ["%#-08.2x", 1, "0x01    "], ["%#.0x", 0, ""], ["%#08o", 1, "00000001"], ["%#o", 0, "0"],
        ["%04c", 0x31, "0001"], ["%-04c", 0x31, "1   "], ["%+ d", 1, "+1"],
        ["%#012p", 57, "  0X00000039"], ["%#-012p", 57, "0X00000039  "],
        ["%04s", 1, "0foo"], ["%.1s", 1, "f"], ["%Ls", 1, "foo"],
        ["%Iq", 1, "Iq"], ["%I0d", 1, "I0d"], ["%k%m%q%r%t%v%y%z", 0, "kmqrtvyz"], ["%3h", 0, ""], ["%F", 0, ""], ["%", 0, ""],
    ])("%s of %p is %p", (text, value, expected) => {
        expect(format(text, [value])).toBe(expected);
    });

    test.each<[string, number, string]>([
        ["%.3g", 1, "1"], ["%g", 100, "100"], ["%g", 0, "0"], ["%g", 0.0005, "0.0005"], ["%g", 0.00005, "5e-005"],
        ["%g", 999999999999999, "1e+015"], ["%.15g", 999999999999999, "999999999999999"], ["%2.4g", 8.6, "8.6"],
        ["%#1.1g", 789456123, "8.e+008"], ["%#.20g", 123, "123.00000000000000000"], ["%G", 1e-10, "1E-010"],
        ["%#23.15e", 789456123, " 7.894561230000000e+008"], ["%e", 0, "0.000000e+000"], ["%E", 1.23e123, "1.230000E+123"],
        ["% 014.4e", 8.6, " 008.6000e+000"],
        ["%.0f", 0.5, "1"], ["%.0f", -0.5, "-1"], ["%.0f", 2.5, "3"], ["%.2f", 0.006, "0.01"], ["%.2f", 0.001, "0.00"],
        ["%.30f", 1 / 3, "0.333333333333333310000000000000"], ["%f", 1e22, "10000000000000000000000.000000"],
    ])("%s of the double %p is %p", (text, value, expected) => {
        expect(format(text, double(value))).toBe(expected);
    });

    test("infinity and NaN are rounded like digits", () => {
        expect(["%lf", "%le", "%lg", "%010.2lf"].map(f => format(f, IND))).toEqual(["-1.#IND00", "-1.#IND00e+000", "-1.#IND", "-000001.#J"]);
        expect(["%lf", "%le", "%lg", "%.2g"].map(f => format(f, NAN))).toEqual(["1.#QNAN0", "1.#QNAN0e+000", "1.#QNAN", "1.$"]);
        expect(["%lf", "%.0e"].map(f => format(f, double(Infinity)))).toEqual(["1.#INF00", "1e+000"]);
    });

    test("%*1d and %0*0d go on with the digits behind the star", () => {
        expect([format("%*1d", [1, 3]), format("%0*0d", [1, 2])]).toEqual(["          3", "0000000002"]);
    });
});

describe("printf of the Universal CRT", () => {
    const ucrt = (over: Partial<PrintfDialect> = {}): FormatCLazyOptions =>
        ({ dialect: { universal: true, legacyNames: false, exponentDigits: 2, tiesToEven: false, wideStrings: true, ...over } });

    test.each<[string, number, string]>([
        ["%g", 0.00005, "5e-05"], ["%E", 1.23, "1.230000E+00"], ["%E", 1.23e123, "1.230000E+123"],
        ["%.30f", 1 / 3, "0.333333333333333314829616256247"], ["%.0g", 9.8949714229143402e-05, "0.0001"],
        ["%#.20g", 0, "0.0000000000000000000"], ["%F", 1.5, "1.500000"],
        ["%a", 0.1, "0x1.999999999999ap-4"], ["%024a", 0.1, "0x00001.999999999999ap-4"], ["%.2a", 0.1, "0x1.9ap-4"],
        ["%.0a", 1.99, "0x2p+0"], ["%#.0a", 1.5, "0x2.p+0"], ["%A", 0, "0X0.0000000000000P+0"], ["%a", 5e-324, "0x0.0000000000001p-1022"],
        ["%20e", Infinity, "                 inf"], ["%06f", -Infinity, "  -inf"], ["%G", Infinity, "INF"],
    ])("%s of %p is %p", (text, value, expected) => {
        expect(format(text, double(value), ucrt())).toBe(expected);
    });

    test("NaN has its name, and the options word brings the old output back", () => {
        expect([format("%f", IND, ucrt()), format("%F", NAN, ucrt())]).toEqual(["-nan(ind)", "NAN"]);
        expect(format("%.21a", NAN, ucrt({ legacyNames: true }))).toBe("0x1.#QNAN0000000000000000p+0");
        expect(format("%g", double(0.00005), ucrt({ exponentDigits: 3 }))).toBe("5e-005");
    });

    test("a tie goes up, or to the even digit when asked", () => {
        expect(["%.0f", "%#.1a"].map(f => format(f, double(f === "%.0f" ? 2.5 : 1.03125), ucrt()))).toEqual(["3", "0x1.1p+0"]);
        expect(["%.0f", "%#.1a"].map(f => format(f, double(f === "%.0f" ? 2.5 : 1.03125), ucrt({ tiesToEven: true })))).toEqual(["2", "0x1.0p+0"]);
    });

    test("hh is a char, and %s of a wide function follows the options word", () => {
        expect(format("%hhx", [0x12345], ucrt())).toBe("45");
        const wide = { wide: true, readWString: () => "wide" };
        expect(format("%s %S", [1, 1], { ...ucrt(), ...wide })).toBe("wide foo");
        expect(format("%s %S", [1, 1], { ...ucrt({ wideStrings: false }), ...wide })).toBe("foo wide");
    });
});

describe("the arguments of a printf call", () => {
    const mem = new Uint8Array(0x4000);
    const view = new DataView(mem.buffer);
    let restoreMem: (() => void) | undefined;
    const ESP = 0x2000, OUT = 0x1000, TEXT = 0x3000;
    beforeEach(() => { restoreMem = preserveMemBinding(); Mem.bind(() => mem); mem.fill(0); });
    afterEach(() => { restoreMem?.(); });
    const put = (addr: number, text: string): number => { mem.set(new TextEncoder().encode(text + "\0"), addr); return addr; };
    const read = (addr: number): string => new TextDecoder().decode(mem.subarray(addr, mem.indexOf(0, addr)));

    test("a matrix has more slots than the export declares", () => {
        const exports: Record<string, ThunkImplementation> = {};
        registerCrtBoundedFormatExports(exports, { setErrno: () => {} });
        const values = Array.from({ length: 16 }, (_, i) => i + 0.5);
        const args = [OUT, 0x400, put(TEXT, "%g ".repeat(16)), ...values.flatMap(double)];
        args.forEach((value, i) => view.setUint32(ESP + 4 + i * 4, value, true));
        exports["sprintf_s"]!({ esp: ESP } as never, mem, args.slice(0, 16));
        expect(read(OUT)).toBe(values.join(" ") + " ");
    });

    test("scanf writes through every target, and a secure one skips the sizes", () => {
        const targets = Array.from({ length: 16 }, (_, i) => 0x100 + i * 4);
        [1, 2, ...targets].forEach((value, i) => view.setUint32(ESP + 4 + i * 4, value, true));
        const pattern = "%d ".repeat(16);
        const slots = variadicSlots({ esp: ESP }, [1, 2], 2, countScanfSlots(pattern));
        expect(scanfCore(targets.map((_, i) => i + 1).join(" "), pattern, slots, 2).assigned).toBe(16);
        expect(targets.map(t => view.getUint32(t, true))).toEqual(targets.map((_, i) => i + 1));
        expect(countScanfSlots("%s %d", true)).toBe(4);
    });

    test("%S of a narrow function reads the whole wide string", () => {
        [..."wide"].forEach((c, i) => view.setUint16(TEXT + i * 2, c.charCodeAt(0), true));
        expect(format("[%S] [%ls] [%.2ws]", [TEXT, TEXT, TEXT])).toBe("[wide] [wide] [wi]");
    });

    test("%hn stores a short", () => {
        view.setUint32(0x100, 0x55555555, true);
        format("abc%hn", [0x100]);
        expect(view.getUint32(0x100, true)).toBe(0x55550003);
    });

    test("%c is a byte of the ANSI code page", () => {
        const config = EmulatorConfig.getInstance();
        const before = config.ansiCodePage;
        try {
            config.ansiCodePage = 1251;
            expect(format("%c%c", [0xcf, 0xe8])).toBe("\xcf\xe8");
            expect(format("%C%c", [0xcf, 0x418], { wide: true })).toBe("\u041f\u0418");
        } finally { config.ansiCodePage = before; }
    });

    test("FormatMessage inserts take 64-bit specifications", () => {
        const slots = [...int64(0x4004000001n), 5];
        expect(expandMessage("%1!I64x! %3!d!", { ignoreInserts: false, maxWidth: 0 },
            { readSlot: i => slots[i] ?? 0, readCString: () => "", wide: false })).toBe("4004000001 5");
    });
});
