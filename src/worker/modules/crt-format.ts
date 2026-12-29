/**
 * Shared C runtime formatting utilities for crtdll and msvcrt.
 * Provides VaListReader (lazy arg reading from va_list) and ANSI encoding.
 */

import { doubleBytePage } from "../core/double-byte-page";
import { bytesToText } from "../core/memory/ansi-text";
import { Mem } from "../core/memory/mem-accessor";
import { encodeAnsiString, getCodePageDecoder } from "../core/emulator-config-manager";
import { EmulatorConfig } from "../core/emulator-config-manager";
import {
    formatFloat, formatInteger, MSVCRT_PRINTF, padConversion, type ConversionSpec, type PrintfDialect,
} from "./crt-format-number";

/** Lazy reader for va_list — reads uint32 values on demand from guest memory */
export class VaListReader {
    private offset = 0;
    constructor(private baseAddr: number) {}
    /** Read next uint32 from va_list and advance pointer */
    nextUint32(): number {
        if (!this.baseAddr) return 0;
        const val = Mem.readUint32(this.baseAddr + this.offset) ?? 0;
        this.offset += 4;
        return val;
    }
}

/** The same over an array of argument slots; a slot the array does not have reads as 0. */
export class ArrayVaListReader {
    private offset: number;
    constructor(private args: number[], startIndex: number) {
        this.offset = startIndex;
    }
    nextUint32(): number {
        return this.args[this.offset++] ?? 0;
    }
}

/** Where a call's arguments are: [esp] is the return address while a thunk runs. */
type CallFrame = { esp?: number } | null | undefined;

/**
 * The arguments of a `...` call from slot `index` on. A caller may push any number of them,
 * while `args` holds only as many as the export declares, so they are read from the stack.
 */
export function variadicArgs(ctx: CallFrame, args: number[], index: number): VaListReader | ArrayVaListReader {
    return ctx?.esp ? new VaListReader(ctx.esp + 4 + index * 4) : new ArrayVaListReader(args, index);
}

/** `args` with `count` slots from slot `index` on, taken from the stack like {@link variadicArgs}. */
export function variadicSlots(ctx: CallFrame, args: number[], index: number, count: number): number[] {
    const reader = variadicArgs(ctx, args, index);
    const slots = args.slice(0, index);
    for (let i = 0; i < count; i++) slots.push(reader.nextUint32() >>> 0);
    return slots;
}

/** Encode string as ANSI using the active code page. */
export function encodeAnsi(text: string): Uint8Array {
    return encodeAnsiString(text, EmulatorConfig.getInstance().ansiCodePage);
}

/** The character a byte of the active code page stands for. */
function ansiChar(byte: number): string {
    return byte < 0x80 ? String.fromCharCode(byte)
        : getCodePageDecoder(EmulatorConfig.getInstance().ansiCodePage).decode(Uint8Array.of(byte));
}

/** Wide text as the byte text that a narrow function prints, at most `limit` bytes and no half of a character. */
function narrowText(text: string, limit: number | null): string {
    const bytes = encodeAnsi(text);
    if (limit === null || bytes.length <= limit) return bytesToText(bytes);
    return bytesToText(bytes.subarray(0, doubleBytePage(EmulatorConfig.getInstance().ansiCodePage)?.wholeCharacters(bytes, limit) ?? limit));
}

function readWideString(addr: number, maxChars: number): string {
    let text = "";
    for (let i = 0; i < maxChars; i++) {
        const unit = Mem.readUint16(addr + i * 2);
        if (!unit) break;
        text += String.fromCharCode(unit);
    }
    return text;
}

/** Options for {@link formatCLazy}. */
export interface FormatCLazyOptions {
    /** A function of the wide printf family (swprintf, _vsnwprintf, ...). */
    wide?: boolean;
    /** Secure callers can bound checked string reads by the output precision. */
    readString?: (addr: number, wide: boolean, precision: number | null) => string;
    /** Reader for wide (UTF-16) guest strings, when the plain one is not wanted. */
    readWString?: (addr: number, maxChars: number) => string;
    /** The runtime whose output is wanted; msvcrt unless given. */
    dialect?: PrintfDialect;
}

const MAX_STRING = 0x100000;
const INTEGER_CONVERSION = /[diouxX]/;

/**
 * Format a C printf-style string with lazy arg reading from VaListReader.
 *
 * The SAME engine serves both the narrow and the wide CRT printf families: %s of a wide
 * function is a wide string and %S a narrow one, in a narrow function it is the reverse,
 * and h, l and w name the width themselves.
 *
 * A narrow function has byte text (see ansi-text.ts) for its format, for the strings `readCString`
 * gives it and for its result; a wide one has Unicode text for all of them.
 *
 * On the x86 stack a double and a 64-bit integer take TWO slots, everything else one.
 */
export function formatCLazy(
    format: string,
    reader: VaListReader | ArrayVaListReader,
    readCString: (addr: number, maxLen: number) => string,
    opts?: FormatCLazyOptions
): string {
    const wideApi = opts?.wide === true;
    const readWString = opts?.readWString ?? readWideString;
    const dialect = opts?.dialect ?? MSVCRT_PRINTF;
    let result = "";
    const digitAt = (at: number): number => {
        const digit = format.charCodeAt(at) - 48;
        return digit >= 0 && digit <= 9 ? digit : -1;
    };

    let i = 0;
    while (i < format.length) {
        const percent = format.indexOf("%", i);
        if (percent !== i) {
            const end = percent < 0 ? format.length : percent;
            result += format.slice(i, end);
            i = end;
            continue;
        }
        i++;
        if (format[i] === "%") { result += "%"; i++; continue; }

        const spec: ConversionSpec = {
            left: false, zero: false, plus: false, space: false, alt: false, width: 0, precision: null,
        };
        for (; i < format.length; i++) {
            const flag = format[i];
            if (flag === "-") spec.left = true;
            else if (flag === "0") spec.zero = true;
            else if (flag === "+") spec.plus = true;
            else if (flag === " ") spec.space = true;
            else if (flag === "#") spec.alt = true;
            else break;
        }

        if (format[i] === "*") {
            i++;
            spec.width = reader.nextUint32() | 0;
            if (spec.width < 0) { spec.left = true; spec.width = -spec.width; }
            if (dialect.universal && digitAt(i) >= 0) spec.width = 0;
        }
        for (; digitAt(i) >= 0; i++) spec.width = spec.width * 10 + digitAt(i);

        if (format[i] === ".") {
            i++;
            if (format[i] === "*") {
                i++;
                spec.precision = reader.nextUint32() | 0;
                if (spec.precision < 0) spec.precision = null; // negative precision is ignored per C
            } else {
                spec.precision = 0;
                for (; digitAt(i) >= 0; i++) spec.precision = spec.precision * 10 + digitAt(i);
            }
        }

        // Length modifiers. The runtime takes any number of them, in any order.
        let short = false, char = false, long = false, wide = false, int64 = false;
        for (; i < format.length; i++) {
            const m = format[i];
            const next = format[i + 1] ?? "";
            if (m === "l" && next === "l") { int64 = true; i++; }
            else if (m === "l") long = true;
            else if (m === "h" && next === "h" && dialect.universal) { char = true; i++; }
            else if (m === "h") short = true;
            else if (m === "w") wide = true;
            else if (m === "j") int64 = true;
            else if (m === "I" && format.startsWith("64", i + 1)) { int64 = true; i += 2; }
            else if (m === "I" && format.startsWith("32", i + 1)) i += 2;
            else if ((m === "I" || m === "z" || m === "t") && INTEGER_CONVERSION.test(next)) continue;
            else if (m !== "L" && !(dialect.legacyNames && (m === "F" || m === "N"))) break;
        }

        const conv = format[i++];
        if (conv === undefined) break;

        /** Whether the string or character of this conversion is a wide one. */
        const isWide = (): boolean => {
            if (wide || long) return true;
            if (short || char) return false;
            return (conv === "s" || conv === "c") === (wideApi && dialect.wideStrings);
        };

        switch (conv) {
            case "s": case "S": {
                const addr = reader.nextUint32();
                const { precision } = spec;
                const useWide = isWide();
                // The precision counts units of the output, so only a string of the same width ends there.
                const limit = precision !== null && useWide === wideApi ? precision : MAX_STRING;
                let text: string;
                if (!addr) text = "(null)";
                else if (opts?.readString) text = opts.readString(addr, useWide, precision);
                else if (limit === 0) text = "";
                else if (useWide) text = readWString(addr, limit);
                else text = readCString(addr, limit);
                if (useWide && !wideApi) text = narrowText(text, precision);
                result += padConversion("", precision === null ? text : text.slice(0, precision), spec);
                break;
            }
            case "c": case "C": {
                const code = reader.nextUint32();
                let text: string;
                if (isWide()) text = wideApi ? String.fromCharCode(code & 0xffff) : narrowText(String.fromCharCode(code & 0xffff), null);
                else text = wideApi ? ansiChar(code & 0xff) : String.fromCharCode(code & 0xff);
                result += padConversion("", text, spec);
                break;
            }
            case "d": case "i": case "u": case "x": case "X": case "o": {
                const signed = conv === "d" || conv === "i";
                const lo = reader.nextUint32() >>> 0;
                let value: number | bigint;
                if (int64) {
                    const bits = (BigInt(reader.nextUint32() >>> 0) << 32n) | BigInt(lo);
                    value = signed ? BigInt.asIntN(64, bits) : bits;
                } else {
                    const unused = char ? 24 : short ? 16 : 0;
                    value = signed ? (lo << unused) >> unused : (lo << unused) >>> unused;
                }
                result += formatInteger(value, conv, spec);
                break;
            }
            case "p":
                result += formatInteger(reader.nextUint32() >>> 0, "X", { ...spec, precision: 8 });
                break;
            case "f": case "F": case "e": case "E": case "g": case "G": case "a": case "A": {
                const lo = reader.nextUint32() >>> 0;
                result += formatFloat(lo, reader.nextUint32() >>> 0, conv, spec, dialect);
                break;
            }
            case "n": {
                const addr = reader.nextUint32();
                if (addr && short) Mem.writeUint16(addr, result.length & 0xffff);
                else if (addr) Mem.writeUint32(addr, result.length);
                break;
            }
            default:
                // Not a conversion: the runtime drops the '%' and prints from this character on.
                if (conv === "%") i--;
                else result += conv;
                break;
        }
    }
    return result;
}
