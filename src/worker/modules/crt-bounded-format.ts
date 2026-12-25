/**
 * The printf family that knows the size of its buffer: the `*_s` functions, the counted ones
 * and the ones that only measure, each in a narrow and a wide form and with either variadic
 * arguments or a va_list.
 */
import { crtFaultAddress } from "./crt-guest-access";
import { raiseGuestAccessViolation } from "../core/thunking/guest-fault";
import type { ThunkImplementation, X86Context } from "../core/thunking/thunk-dispatcher";
import { EmulatorConfig, getCodePageDecoder } from "../core/emulator-config-manager";
import { type ArrayVaListReader, formatCLazy, variadicArgs, VaListReader } from "./crt-format";
import { CrtReadFault, readCrtWString, withCrtReadFault } from "./crt-checked-strings";
import { readCrtUint8 } from "./crt-guest-access";
import { clearCrtText, NARROW, readCrtCString, WIDE, writeCrtText, type CrtText } from "./crt-text";

interface BoundedFormatHost {
    setErrno(code: number): void;
}

const EINVAL = 22;
const ERANGE = 34;
const TRUNCATE = 0xffffffff;
const MAX_FORMAT = 0x10000;

/** Validate every conversion before the permissive legacy formatter can consume arguments. */
function validSecureFormat(form: CrtText, ptr: number): boolean | number {
    let format = "";
    for (let i = 0; ; i++) {
        const address = ptr + i * form.bytes, unit = form.readUnit(address);
        if (unit === null) return crtFaultAddress(address, form.bytes, "r");
        if (unit === 0) break;
        format += String.fromCharCode(unit);
    }
    const conversion = /%[-+ #0]*(?:\*|\d*)(?:\.(?:\*|\d*))?(?:hh|h|ll|l|L|w|I32|I64|I|z|t|j)?[diuoxXfFeEgGaAcCsSp]/y;
    for (let i = 0; i < format.length; i++) {
        if (format[i] !== "%") continue;
        if (format[i + 1] === "%") { i++; continue; }
        conversion.lastIndex = i;
        if (!conversion.test(format)) return false;
        i = conversion.lastIndex - 1;
    }
    return true;
}

function formatUnits(form: CrtText, fmt: number, args: VaListReader | ArrayVaListReader): Uint8Array | Uint16Array {
    return form.units(formatCLazy(form.read(fmt, MAX_FORMAT), args, readCrtCString,
        { wide: form === WIDE, readWString: readCrtWString, readString: readCrtFormatString }));
}

export function registerCrtBoundedFormatExports(exports: Record<string, ThunkImplementation>, host: BoundedFormatHost): void {
    /** The arguments of the conversions start at `index`, or `index` holds a va_list. */
    const argsFrom = (ctx: X86Context, a: number[], index: number, vaList: boolean) =>
        vaList ? new VaListReader((a[index] ?? 0) >>> 0) : variadicArgs(ctx, a, index);

    // (buffer, size, [count,] format, ...): `count` limits the output below the size of the buffer.
    const secure = (form: CrtText, counted: boolean, vaList: boolean) => withCrtReadFault((ctx, mem, a) => {
        const dst = (a[0] ?? 0) >>> 0;
        const size = (a[1] ?? 0) >>> 0;
        const count = counted ? (a[2] ?? 0) >>> 0 : size;
        const fmt = (a[counted ? 3 : 2] ?? 0) >>> 0;
        if (counted && !dst && !size && !count) return 0;
        if (!dst || !size || !fmt) { host.setErrno(EINVAL); return -1; }
        const validation = validSecureFormat(form, fmt);
        if (typeof validation === "number") return raiseGuestAccessViolation(ctx, mem, validation, "r", 0);
        if (!validation) {
            const fault = clearCrtText(ctx, mem, form, dst);
            if (fault) return fault;
            host.setErrno(EINVAL);
            return -1;
        }
        const units = formatUnits(form, fmt, argsFrom(ctx, a, counted ? 4 : 3, vaList));
        const limit = counted && count < size ? count : size - 1;
        if (units.length > limit && (!counted || (count !== TRUNCATE && count >= size))) {
            const fault = clearCrtText(ctx, mem, form, dst);
            if (fault) return fault;
            host.setErrno(ERANGE);
            return -1;
        }
        const fault = writeCrtText(ctx, mem, form, dst, units.subarray(0, limit));
        if (fault) return fault;
        return units.length > limit ? -1 : units.length;
    });

    // (buffer, count, format, [locale,] va_list): `count` includes the terminator, always written.
    const conforming = (vaIndex: number) => withCrtReadFault((ctx, mem, a) => {
        const dst = (a[0] ?? 0) >>> 0, count = (a[1] ?? 0) >>> 0, fmt = (a[2] ?? 0) >>> 0;
        if (!fmt || (!dst && count)) { host.setErrno(EINVAL); return -1; }
        const units = formatUnits(WIDE, fmt, argsFrom(ctx, a, vaIndex, true));
        if (!dst) return units.length;
        if (!count) return -1;
        const fault = writeCrtText(ctx, mem, WIDE, dst, units.subarray(0, count - 1));
        if (fault) return fault;
        return units.length >= count ? -1 : units.length;
    });

    // (format, ...): the length the output would have.
    const measure = (form: CrtText, vaList: boolean) => withCrtReadFault((ctx, _mem, a) => {
        const fmt = (a[0] ?? 0) >>> 0;
        if (!fmt) { host.setErrno(EINVAL); return -1; }
        return formatUnits(form, fmt, argsFrom(ctx, a, 1, vaList)).length;
    });

    exports["sprintf_s"] = secure(NARROW, false, false);
    exports["vsprintf_s"] = secure(NARROW, false, true);
    exports["_snprintf_s"] = secure(NARROW, true, false);
    exports["_vsnprintf_s"] = secure(NARROW, true, true);
    exports["swprintf_s"] = secure(WIDE, false, false);
    exports["vswprintf_s"] = secure(WIDE, false, true);
    exports["_snwprintf_s"] = secure(WIDE, true, false);
    exports["_vsnwprintf_s"] = secure(WIDE, true, true);
    exports["_vswprintf_c"] = conforming(3);
    exports["_vswprintf_c_l"] = conforming(4);
    exports["_scprintf"] = measure(NARROW, false);
    exports["_vscprintf"] = measure(NARROW, true);
    exports["_scwprintf"] = measure(WIDE, false);
    exports["_vscwprintf"] = measure(WIDE, true);
}

/** A precision-limited string need not have a readable terminator past its output. */
function readCrtFormatString(ptr: number, wide: boolean, precision: number | null): string {
    if (precision === 0) return "";
    if (wide) return readCrtWString(ptr, precision === null ? 0x10000 : precision);
    if (precision === null) return readCrtCString(ptr, 0x100000);
    // Decode complete multibyte characters, stopping at the wide-output limit.
    // A private streaming decoder keeps an access fault from retaining decoder state.
    const codepage = getCodePageDecoder(EmulatorConfig.getInstance().ansiCodePage);
    const decoder = codepage instanceof TextDecoder ? new TextDecoder(codepage.encoding) : null;
    const byte = new Uint8Array(1);
    let text = "";
    for (let i = 0; i < 0x100000; i++) {
        const address = ptr + i, value = readCrtUint8(address);
        if (value === null) throw new CrtReadFault(address);
        if (value === 0) return (text + (decoder?.decode() ?? "")).slice(0, precision);
        byte[0] = value;
        text += decoder ? decoder.decode(byte, {stream: true}) : codepage.decode(byte);
        if (text.length >= precision) return text.slice(0, precision);
    }
    return (text + (decoder?.decode() ?? "")).slice(0, precision);
}