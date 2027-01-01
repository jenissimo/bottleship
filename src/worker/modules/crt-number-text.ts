/**
 * Numbers in guest text by the rules of the Microsoft CRT: one reader for atoi, strtol and strtod
 * and for their wide, unsigned and 64-bit forms.
 *
 * The end pointer is what a tokenizer advances by, so it is left behind the last character of the
 * number, and at the start of the text if there is none.
 */
import { Mem } from "../core/memory/mem-accessor";
import { fpuPush } from "../core/fpu-helper";
import { returnInt64 } from "./crt-int64";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import type { Process } from "../core/process";

export interface CrtNumberTextHost {
    process: Process;
    setErrno(code: number): unknown;
}

interface TextForm { wide?: boolean }
interface IntegerForm extends TextForm { unsigned?: boolean }

const EINVAL = 22, ERANGE = 34;

const unitAt = (ptr: number, wide: boolean, index: number): number =>
    (wide ? Mem.readUint16(ptr + index * 2) : Mem.readUint8(ptr + index)) ?? 0;
const isSpace = (unit: number): boolean => unit === 0x20 || (unit >= 0x09 && unit <= 0x0d);
const isSign = (unit: number): boolean => unit === 0x2b || unit === 0x2d;

function digitOf(unit: number): number {
    if (unit >= 0x30 && unit <= 0x39) return unit - 0x30;
    const letter = unit | 0x20;
    return letter >= 0x61 && letter <= 0x7a ? letter - 0x57 : 36;
}

/** Where the digits lie, in characters from `ptr`; `end === start` if there are none. */
interface Digits { negative: boolean; radix: number; start: number; end: number }

function findDigits(ptr: number, wide: boolean, base: number): Digits {
    let i = 0;
    while (isSpace(unitAt(ptr, wide, i))) i++;
    const negative = unitAt(ptr, wide, i) === 0x2d;
    if (isSign(unitAt(ptr, wide, i))) i++;
    const zero = unitAt(ptr, wide, i) === 0x30, hex = zero && (unitAt(ptr, wide, i + 1) | 0x20) === 0x78;
    const radix = base !== 0 ? base : hex ? 16 : zero ? 8 : 10;
    if (radix === 16 && hex) i += 2;
    const start = i;
    while (digitOf(unitAt(ptr, wide, i)) < radix) i++;
    return { negative, radix, start, end: i };
}

function digitsAsBigInt(ptr: number, wide: boolean, { radix, start, end }: Digits): bigint {
    let value = 0n;
    for (let i = start; i < end; i++) value = value * BigInt(radix) + BigInt(digitOf(unitAt(ptr, wide, i)));
    return value;
}

/** The digits of strtol and its forms, with the end pointer written; null where the CRT answers 0. */
function readDigits(host: CrtNumberTextHost, wide: boolean, args: ArrayLike<number>): Digits | null {
    const ptr = args[0]! >>> 0, endPtr = args[1]! >>> 0, base = args[2]! | 0;
    const known = base === 0 || (base >= 2 && base <= 36);
    if (!known) host.setErrno(EINVAL);
    const digits = known ? findDigits(ptr, wide, base) : null;
    const found = digits !== null && digits.end > digits.start;
    if (endPtr) Mem.writeUint32(endPtr, (ptr + (found ? digits.end * (wide ? 2 : 1) : 0)) >>> 0);
    return found ? digits : null;
}

/** strtol, strtoul, wcstol, wcstoul. A number out of range answers the limit; an unsigned one may have a minus. */
export function integerFromText(host: CrtNumberTextHost, { wide = false, unsigned = false }: IntegerForm = {}): ThunkImplementation {
    return (_ctx, _mem, args) => {
        const digits = readDigits(host, wide, args);
        if (!digits) return 0;
        const { negative, radix, start, end } = digits, limit = unsigned ? 0xffffffff : negative ? 0x80000000 : 0x7fffffff;
        let value = 0;
        for (let i = start; i < end && value <= limit; i++) value = value * radix + digitOf(unitAt(args[0]! >>> 0, wide, i));
        if (value > limit) { host.setErrno(ERANGE); value = limit; }
        return (negative ? -value : value) | 0;
    };
}

/** _strtoi64, _strtoui64, _wcstoi64, _wcstoui64. */
export function integer64FromText(host: CrtNumberTextHost, { wide = false, unsigned = false }: IntegerForm = {}): ThunkImplementation {
    return (_ctx, _mem, args) => {
        const digits = readDigits(host, wide, args);
        if (!digits) return returnInt64(host.process.v86, 0n);
        const limit = unsigned ? 0xffffffffffffffffn : digits.negative ? 0x8000000000000000n : 0x7fffffffffffffffn;
        let value = digitsAsBigInt(args[0]! >>> 0, wide, digits);
        if (value > limit) { host.setErrno(ERANGE); value = limit; }
        return returnInt64(host.process.v86, digits.negative ? -value : value);
    };
}

/** atoi, atol and their wide forms: decimal, and a number out of range keeps its low bits. */
export function decimalFromText({ wide = false }: TextForm = {}): ThunkImplementation {
    return (_ctx, _mem, args) => {
        const ptr = args[0]! >>> 0, { negative, start, end } = findDigits(ptr, wide, 10);
        let value = 0;
        for (let i = start; i < end; i++) value = (Math.imul(value, 10) + digitOf(unitAt(ptr, wide, i))) | 0;
        return negative ? -value | 0 : value;
    };
}

/** _atoi64 and _wtoi64. */
export function decimal64FromText(host: CrtNumberTextHost, { wide = false }: TextForm = {}): ThunkImplementation {
    return (_ctx, _mem, args) => {
        const ptr = args[0]! >>> 0, digits = findDigits(ptr, wide, 10), value = digitsAsBigInt(ptr, wide, digits);
        return returnInt64(host.process.v86, digits.negative ? -value : value);
    };
}

/** The value of the number at `ptr` and its length in characters, 0 without one. */
export function readDouble(ptr: number, wide = false): { value: number; length: number; nonZero: boolean } {
    let i = 0, digits = 0, nonZero = false, text = "";
    const take = (): void => { text += String.fromCharCode(unitAt(ptr, wide, i++)); };
    const takeDigits = (): number => {
        const from = i;
        for (let unit = unitAt(ptr, wide, i); unit >= 0x30 && unit <= 0x39; unit = unitAt(ptr, wide, i)) take();
        return i - from;
    };
    while (isSpace(unitAt(ptr, wide, i))) i++;
    if (isSign(unitAt(ptr, wide, i))) take();
    digits = takeDigits();
    if (unitAt(ptr, wide, i) === 0x2e) { take(); digits += takeDigits(); }
    if (digits === 0) return { value: 0, length: 0, nonZero };
    nonZero = /[1-9]/.test(text);
    // The exponent letter may be a D, as Fortran writes it.
    const letter = unitAt(ptr, wide, i) | 0x20;
    if (letter === 0x65 || letter === 0x64) {
        const signed = isSign(unitAt(ptr, wide, i + 1)), first = unitAt(ptr, wide, i + (signed ? 2 : 1));
        if (first >= 0x30 && first <= 0x39) {
            text += "e"; i++;
            if (signed) take();
            takeDigits();
        }
    }
    return { value: Number(text), length: i, nonZero };
}

/** strtof, strtod and wcstod: infinity with ERANGE for a number too large, zero with ERANGE for one too small. */
export function doubleFromText(host: CrtNumberTextHost, { wide = false, single = false }: TextForm & { single?: boolean } = {}): ThunkImplementation {
    return (_ctx, _mem, args) => {
        const ptr = args[0]! >>> 0, endPtr = args[1]! >>> 0, { value: parsed, length, nonZero } = readDouble(ptr, wide);
        const value = single ? Math.fround(parsed) : parsed;
        if (!Number.isFinite(value) || (value === 0 && nonZero)) host.setErrno(ERANGE);
        if (endPtr) Mem.writeUint32(endPtr, (ptr + length * (wide ? 2 : 1)) >>> 0);
        fpuPush(host.process.v86, value);
        return 0;
    };
}

/** atof and _wtof. */
export function plainDoubleFromText(host: CrtNumberTextHost, { wide = false }: TextForm = {}): ThunkImplementation {
    return (_ctx, _mem, args) => {
        fpuPush(host.process.v86, readDouble(args[0]! >>> 0, wide).value);
        return 0;
    };
}

export function registerCrtNumberTextExports(exports: Record<string, ThunkImplementation>, host: CrtNumberTextHost): void {
    const wide = true, unsigned = true;
    exports["atoi"] = exports["atol"] = decimalFromText();
    exports["_wtoi"] = exports["_wtol"] = decimalFromText({ wide });
    exports["_atoi64"] = decimal64FromText(host);
    exports["_wtoi64"] = decimal64FromText(host, { wide });
    exports["strtol"] = integerFromText(host);
    exports["strtoul"] = integerFromText(host, { unsigned });
    exports["wcstol"] = integerFromText(host, { wide });
    exports["wcstoul"] = integerFromText(host, { wide, unsigned });
    exports["strtoll"] = exports["_strtoi64"] = integer64FromText(host);
    exports["strtoull"] = exports["_strtoui64"] = integer64FromText(host, { unsigned });
    exports["_wcstoi64"] = integer64FromText(host, { wide });
    exports["_wcstoui64"] = integer64FromText(host, { wide, unsigned });
    exports["atof"] = plainDoubleFromText(host);
    exports["_wtof"] = plainDoubleFromText(host, { wide });
    exports["strtof"] = doubleFromText(host, { single: true });
    exports["strtod"] = doubleFromText(host);
    exports["wcstod"] = doubleFromText(host, { wide });
}