/**
 * CRT conversion functions (_ltoa/_ultoa/_itoa, toupper/tolower, abs/labs,
 * mbstowcs/wcstombs/mbtowc/wctomb and their checked forms, _ecvt/_fcvt); text to number is in crt-number-text.
 *
 * Host supplies codepage-aware string readers/writers and locale-aware case-fold LUT
 * addresses (toupper/tolower index the same guest tables the trap-free inline
 * stubs use — see Msvcrt.buildCaseTables). The only state is _ecvt/_fcvt's
 * per-thread _cvtbuf, forgotten with the process via resetCrtConvStatics.
 */

import { Mem } from "../core/memory/mem-accessor";
import { System } from "../core/system";
import { fltout, fptostr } from "./crt-float-digits";
import { decodeAnsi } from "../core/memory/ansi-text";
import { withCrtAccessFault } from "./crt-checked-strings";
import { encodeAnsi } from "./crt-format";
import { NARROW, putUnit, readUnits, unitReader, WIDE, writeCrtText, type CrtText } from "./crt-text";
import { STATUS_INTEGER_DIVIDE_BY_ZERO, STATUS_INTEGER_OVERFLOW } from "../core/cpu/divide-error";
import { cpuViews } from "../core/cpu/cpu-views";
import { raiseGuestException } from "../core/thunking/guest-fault";
import { getCPU } from "../core/thunking/thunk-utils";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import type { Process } from "../core/process";

const EINVAL = 22, ERANGE = 34, EILSEQ = 42, STRUNCATE = 80;
const TRUNCATE = 0xffffffff;
const EOF = -1, WEOF = 0xffff;

export interface CrtConvHost {
    process: Process;
    writeCString(ptr: number, value: string): void;
    setErrno(code: number): void;
    hasCLocale(): boolean;
    /** Live guest address of the tolower LUT (0 until allocated) — see Msvcrt.buildCaseTables. */
    caseLowerTableAddr(): number;
    /** Live guest address of the toupper LUT (0 until allocated). */
    caseUpperTableAddr(): number;
}

export function registerCrtConvExports(exports: Record<string, ThunkImplementation>, host: CrtConvHost): void {

    function ltoa(value: number, buffer: number, radix: number): number {
        if (!buffer) return 0;
        const base = radix > 1 ? radix : 10;
        const signed = (base === 10);
        const val = signed ? (value | 0) : (value >>> 0);
        const text = (signed && val < 0) ? `-${Math.abs(val).toString(base)}` : val.toString(base);
        host.writeCString(buffer, text);
        return buffer >>> 0;
    }

    function ultoa(value: number, buffer: number, radix: number): number {
        if (!buffer) return 0;
        const base = radix > 1 ? radix : 10;
        host.writeCString(buffer, (value >>> 0).toString(base));
        return buffer >>> 0;
    }

    function toupper(ch: number): number {
        const c = ch & 0xff;
        const caseUpperTableAddr = host.caseUpperTableAddr();
        if (caseUpperTableAddr) {
            const v = Mem.readUint8(caseUpperTableAddr + c);
            if (v !== null) return v;
        }
        return (c >= 0x61 && c <= 0x7a) ? c - 0x20 : c;
    }

    function tolower(ch: number): number {
        const c = ch & 0xff;
        const caseLowerTableAddr = host.caseLowerTableAddr();
        if (caseLowerTableAddr) {
            const v = Mem.readUint8(caseLowerTableAddr + c);
            if (v !== null) return v;
        }
        return (c >= 0x41 && c <= 0x5a) ? c + 0x20 : c;
    }

    function abs(value: number): number {
        const v = value | 0;
        return v < 0 ? -v : v;
    }

    /** div and ldiv: div_t comes back in registers, the quotient in EAX and the remainder in EDX. */
    const divide: ThunkImplementation = (ctx, mem, args) => {
        const numerator = (args[0] ?? 0) | 0, denominator = (args[1] ?? 0) | 0;
        if (denominator === 0) return raiseGuestException(ctx, mem, STATUS_INTEGER_DIVIDE_BY_ZERO, 0);
        if (numerator === -0x80000000 && denominator === -1) return raiseGuestException(ctx, mem, STATUS_INTEGER_OVERFLOW, 0);
        const cpu = getCPU(host.process.v86);
        if (cpu) cpuViews(cpu).reg32[2] = numerator % denominator;
        return (numerator / denominator) | 0;
    };

    // The "C" locale does not convert: a byte and the wide character with the same number are one character.
    const widen = (bytes: Uint8Array): Uint16Array => (host.hasCLocale() ? Uint16Array.from(bytes) : WIDE.units(decodeAnsi(bytes)) as Uint16Array);
    /** null when a character has no byte, which the CRT reports as EILSEQ. */
    const narrow = (units: Uint16Array): Uint8Array | null => {
        if (host.hasCLocale()) return units.some((unit) => unit > 0xff) ? null : Uint8Array.from(units);
        const text = String.fromCharCode(...units), bytes = encodeAnsi(text);
        return decodeAnsi(bytes) === text ? bytes : null;
    };
    const failed = (code: number, result: number): number => { host.setErrno(code); return result; };

    /** The converted text, null after EILSEQ. Of a text without a terminator only what `count` characters can need is read. */
    const converted = (from: CrtText, src: number, count: number): Uint8Array | Uint16Array | null => {
        const units = readUnits(from, src, from === NARROW && !host.hasCLocale() ? 2 * count : count);
        const out = from === NARROW ? widen(units as Uint8Array) : narrow(units as Uint16Array);
        if (!out) host.setErrno(EILSEQ);
        return out;
    };

    /** mbstowcs and wcstombs: the length without the terminator, which is only stored if there is room. */
    const convert = (from: CrtText, to: CrtText) => withCrtAccessFault((_ctx, _mem, a) => {
        const dst = (a[0] ?? 0) >>> 0, src = (a[1] ?? 0) >>> 0, count = (a[2] ?? 0) >>> 0;
        if (dst && !count) return 0;
        if (!src) return failed(EINVAL, -1);
        const out = converted(from, src, dst ? count : Infinity);
        if (!out || !dst) return out ? out.length : -1;
        const length = Math.min(out.length, count);
        for (let i = 0; i < length; i++) putUnit(to, dst + i * to.bytes, out[i]!);
        if (length < count) putUnit(to, dst + length * to.bytes, 0);
        return length;
    });
    exports["mbstowcs"] = convert(NARROW, WIDE);
    exports["wcstombs"] = convert(WIDE, NARROW);

    /** mbstowcs_s and wcstombs_s: the length stored at the first argument counts the terminator. */
    const convertChecked = (from: CrtText, to: CrtText) => withCrtAccessFault((ctx, mem, a) => {
        const [lengthOut, dst, size, src, count] = [0, 1, 2, 3, 4].map((i) => (a[i] ?? 0) >>> 0) as [number, number, number, number, number];
        const setLength = (length: number): void => { if (lengthOut) Mem.writeUint32(lengthOut, length); };
        const refuse = (code: number): number => {
            if (dst && size) putUnit(to, dst, 0);
            return failed(code, code);
        };
        setLength(0);
        if ((dst !== 0) !== (size !== 0) || !src) return refuse(EINVAL);
        const out = converted(from, src, dst ? count : Infinity);
        if (!out) return refuse(EILSEQ);
        const wanted = Math.min(out.length, dst ? count : Infinity);
        if (dst && wanted >= size && count !== TRUNCATE) return refuse(ERANGE);
        const length = dst ? Math.min(wanted, size - 1) : wanted;
        const fault = dst ? writeCrtText(ctx, mem, to, dst, out.subarray(0, length)) : undefined;
        if (fault) return fault;
        setLength(length + 1);
        return length < wanted ? STRUNCATE : 0;
    });
    exports["mbstowcs_s"] = convertChecked(NARROW, WIDE);
    exports["wcstombs_s"] = convertChecked(WIDE, NARROW);

    /** mblen and mbtowc: 0 at the end of the text, otherwise the one byte that a character has here. */
    const characterAt = (src: number, count: number, dst: number): number => {
        if (!src || !count) return 0;
        const byte = unitReader(NARROW)(src);
        if (dst) putUnit(WIDE, dst, byte ? widen(Uint8Array.of(byte))[0]! : 0);
        return byte ? 1 : 0;
    };
    exports["mblen"] = withCrtAccessFault((_ctx, _mem, a) => characterAt((a[0] ?? 0) >>> 0, (a[1] ?? 0) >>> 0, 0));
    exports["mbtowc"] = withCrtAccessFault((_ctx, _mem, a) => characterAt((a[1] ?? 0) >>> 0, (a[2] ?? 0) >>> 0, (a[0] ?? 0) >>> 0));
    exports["wctomb"] = withCrtAccessFault((_ctx, _mem, a) => {
        const dst = (a[0] ?? 0) >>> 0;
        if (!dst) return 0;
        const bytes = narrow(Uint16Array.of(a[1] ?? 0));
        if (!bytes) return failed(EILSEQ, -1);
        bytes.forEach((byte, i) => putUnit(NARROW, dst + i, byte));
        return bytes.length;
    });
    exports["btowc"] = (_ctx, _mem, a) => {
        const byte = (a[0] ?? 0) | 0;
        return byte === EOF ? WEOF : widen(Uint8Array.of(byte))[0]!;
    };
    exports["wctob"] = (_ctx, _mem, a) => {
        const unit = (a[0] ?? 0) & 0xffff, bytes = unit === WEOF ? null : narrow(Uint16Array.of(unit));
        return bytes?.length === 1 ? bytes[0]! : EOF;
    };

    exports["_ltoa"] = (ctx, mem, args) => ltoa(args[0] ?? 0, args[1] ?? 0, args[2] ?? 10);
    exports["_ultoa"] = (ctx, mem, args) => ultoa(args[0] ?? 0, args[1] ?? 0, args[2] ?? 10);

    exports["toupper"] = (ctx, mem, args) => toupper(args[0] ?? 0);
    exports["tolower"] = (ctx, mem, args) => tolower(args[0] ?? 0);
    exports["abs"] = (ctx, mem, args) => abs(args[0] ?? 0);
    exports["labs"] = (ctx, mem, args) => abs(args[0] ?? 0);
    exports["_itoa"] = (ctx, mem, args) => ltoa(args[0] ?? 0, args[1] ?? 0, args[2] ?? 10);
    exports["div"] = exports["ldiv"] = divide;

    /** _ecvt/_fcvt: write the digits into the calling thread's _cvtbuf; *dec and *sign as the CRT reports them. */
    function cvt(lo: number, hi: number, ndigit: number, fixed: boolean, decPtr: number, signPtr: number): number {
        const flt = fltout(lo >>> 0, hi >>> 0);
        const digits = fixed ? flt.decpt + ndigit : ndigit;
        const rounded = fptostr(flt, Math.min(digits, CVTBUFSIZE - 2));
        const { decpt } = rounded;
        // _ecvt drops the extra character a carry adds ("99" -> "100" -> "10"); _fcvt's count already grew with decpt.
        const text = !fixed && digits > 0 ? rounded.text.slice(0, digits) : rounded.text;
        if (decPtr) Mem.writeUint32(decPtr, decpt);
        if (signPtr) Mem.writeUint32(signPtr, flt.negative ? 1 : 0);
        const tid = System.getInstance().scheduler.getCurrentThreadId();
        let buf = cvtBuffers.get(tid);
        if (!buf) {
            buf = host.process.memory.alloc(CVTBUFSIZE, "THUNK_DATA", "rw");
            cvtBuffers.set(tid, buf);
        }
        host.writeCString(buf, text);
        return buf >>> 0;
    }

    // The double occupies args[0..1]; then ndigit, int *dec, int *sign.
    exports["_ecvt"] = (ctx, mem, args) => cvt(args[0] ?? 0, args[1] ?? 0, (args[2] ?? 0) | 0, false, args[3] ?? 0, args[4] ?? 0);
    exports["_fcvt"] = (ctx, mem, args) => cvt(args[0] ?? 0, args[1] ?? 0, (args[2] ?? 0) | 0, true, args[3] ?? 0, args[4] ?? 0);
}

/** _CVTBUFSIZE (309 + 40): the per-thread buffer _ecvt and _fcvt share. */
const CVTBUFSIZE = 349;

/** Per-thread _cvtbuf addresses. Guest memory that Process.reset() rewinds — see resetCrtConvStatics. */
// @participant(msvcrt)
const cvtBuffers = new Map<number, number>();

export function captureCrtConvStatics(): Array<[number, number]> {
    return [...cvtBuffers];
}

export function restoreCrtConvStatics(rows: ReadonlyArray<readonly [number, number]>): void {
    cvtBuffers.clear();
    for (const [thread, addr] of rows) cvtBuffers.set(thread, addr);
}

export function resetCrtConvStatics(): void {
    cvtBuffers.clear();
}
