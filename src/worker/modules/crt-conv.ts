/**
 * CRT conversion functions (_ltoa/_ultoa/_itoa, toupper/tolower, abs/labs,
 * mbstowcs/wcstombs/wctomb, _ecvt/_fcvt); text to number is in crt-number-text.
 *
 * Host supplies codepage-aware string readers/writers and locale-aware case-fold LUT
 * addresses (toupper/tolower index the same guest tables the trap-free inline
 * stubs use — see Msvcrt.buildCaseTables). The only state is _ecvt/_fcvt's
 * per-thread _cvtbuf, forgotten with the process via resetCrtConvStatics.
 */

import { Mem } from "../core/memory/mem-accessor";
import { System } from "../core/system";
import { fltout, fptostr } from "./crt-float-digits";
import { encodeAnsi } from "./crt-format";
import { STATUS_INTEGER_DIVIDE_BY_ZERO, STATUS_INTEGER_OVERFLOW } from "../core/cpu/divide-error";
import { cpuViews } from "../core/cpu/cpu-views";
import { raiseGuestException } from "../core/thunking/guest-fault";
import { getCPU } from "../core/thunking/thunk-utils";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import type { Process } from "../core/process";

export interface CrtConvHost {
    process: Process;
    readCString(ptr: number, maxLen: number): string;
    writeCString(ptr: number, value: string): void;
    writeUint16(addr: number, value: number): void;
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

    function mbtowc(dest: number, src: number, count: number): number {
        if (!src || !count) return 0;
        const byte = Mem.readUint8(src) ?? 0;
        // The "C" locale does not convert: a byte becomes the wide character with the same number.
        if (dest) host.writeUint16(dest, host.hasCLocale() ? byte : host.readCString(src, 1).charCodeAt(0) || 0);
        return byte ? 1 : 0;
    }

    function mbstowcs(dest: number, src: number, count: number): number {
        if (!src) return 0;
        const maxChars = count >>> 0;
        const str = host.readCString(src, maxChars > 0 ? maxChars : 0x100000);
        if (!dest) return str.length;
        const writeChars = Math.min(str.length, maxChars > 0 ? maxChars : str.length);
        for (let i = 0; i < writeChars; i++) {
            host.writeUint16(dest + i * 2, str.charCodeAt(i));
        }
        if (writeChars < maxChars) {
            host.writeUint16(dest + writeChars * 2, 0);
        }
        return writeChars;
    }

    function wcstombs(dest: number, src: number, count: number): number {
        if (!src) return 0;
        const maxBytes = count >>> 0;
        const wideStr: number[] = [];
        for (let i = 0; i < 0x100000; i += 2) {
            const ch = Mem.readUint16(src + i);
            if (ch === null || ch === 0) break;
            wideStr.push(ch);
        }
        const str = String.fromCharCode(...wideStr);
        const bytes = encodeAnsi(str);
        if (!dest) return bytes.length;
        const copyLen = Math.min(bytes.length, maxBytes > 0 ? maxBytes - 1 : bytes.length);
        Mem.writeBytes(dest, bytes.subarray(0, copyLen));
        if (maxBytes > copyLen) {
            Mem.writeBytes(dest + copyLen, new Uint8Array([0]));
        }
        return copyLen;
    }

    function wctomb(dest: number, wchar: number): number {
        if (!dest) return 0;
        Mem.writeBytes(dest, new Uint8Array([wchar & 0xff]));
        return 1;
    }

    exports["_ltoa"] = (ctx, mem, args) => ltoa(args[0] ?? 0, args[1] ?? 0, args[2] ?? 10);
    exports["_ultoa"] = (ctx, mem, args) => ultoa(args[0] ?? 0, args[1] ?? 0, args[2] ?? 10);

    exports["toupper"] = (ctx, mem, args) => toupper(args[0] ?? 0);
    exports["tolower"] = (ctx, mem, args) => tolower(args[0] ?? 0);
    exports["abs"] = (ctx, mem, args) => abs(args[0] ?? 0);
    exports["labs"] = (ctx, mem, args) => abs(args[0] ?? 0);
    exports["_itoa"] = (ctx, mem, args) => ltoa(args[0] ?? 0, args[1] ?? 0, args[2] ?? 10);
    exports["div"] = exports["ldiv"] = divide;
    exports["mbtowc"] = (ctx, mem, args) => mbtowc((args[0] ?? 0) >>> 0, (args[1] ?? 0) >>> 0, (args[2] ?? 0) >>> 0);
    exports["mbstowcs"] = (ctx, mem, args) => mbstowcs(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
    exports["wcstombs"] = (ctx, mem, args) => wcstombs(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
    exports["wctomb"] = (ctx, mem, args) => wctomb(args[0] ?? 0, args[1] ?? 0);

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
