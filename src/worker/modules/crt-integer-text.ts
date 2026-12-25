/** Integers as text: _itoa_s and its relatives, for 32 and 64 bits, narrow and wide. */
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { clearCrtText, NARROW, WIDE, writeCrtText, type CrtText } from "./crt-text";

const EINVAL = 22;
const ERANGE = 34;

export function registerCrtIntegerTextExports(
    exports: Record<string, ThunkImplementation>,
    host: { setErrno(code: number): void },
): void {
    /** (value, buffer, [size,] radix); a 64-bit value takes two arguments. */
    const convert = (form: CrtText, bits: 32 | 64, signed: boolean, secure: boolean): ThunkImplementation => (ctx, mem, args) => {
        const [low = 0, high = 0] = args;
        const [dst = 0, size = 0, secureRadix = 0] = args.slice(bits / 32).map((a) => a >>> 0);
        const radix = (secure ? secureRadix : size) | 0;
        if (!dst || (secure && size === 0)) {
            host.setErrno(EINVAL);
            return secure ? EINVAL : 0;
        }
        const refuse = (error: number) => {
            const fault = clearCrtText(ctx, mem, form, dst);
            if (fault) return fault;
            host.setErrno(error);
            return secure ? error : 0;
        };
        if (radix < 2 || radix > 36) return refuse(EINVAL);
        const bitsOnly = bits === 64 ? (BigInt(high >>> 0) << 32n) | BigInt(low >>> 0) : BigInt(low >>> 0);
        // Only decimal formats a negative value with a sign.
        const text = (signed && radix === 10 ? BigInt.asIntN(bits, bitsOnly) : bitsOnly).toString(radix);
        if (secure && text.length >= size) return refuse(ERANGE);
        return writeCrtText(ctx, mem, form, dst, form.units(text)) ?? (secure ? 0 : dst);
    };
    exports["_itoa_s"] = exports["_ltoa_s"] = convert(NARROW, 32, true, true);
    exports["_ultoa_s"] = convert(NARROW, 32, false, true);
    exports["_i64toa_s"] = convert(NARROW, 64, true, true);
    exports["_ui64toa_s"] = convert(NARROW, 64, false, true);
    exports["_i64toa"] = convert(NARROW, 64, true, false);
    exports["_ui64toa"] = convert(NARROW, 64, false, false);
    exports["_itow"] = exports["_ltow"] = convert(WIDE, 32, true, false);
    exports["_i64tow"] = convert(WIDE, 64, true, false);
    exports["_ui64tow"] = convert(WIDE, 64, false, false);
    exports["_itow_s"] = exports["_ltow_s"] = convert(WIDE, 32, true, true);
    exports["_ultow_s"] = convert(WIDE, 32, false, true);
    exports["_i64tow_s"] = convert(WIDE, 64, true, true);
    exports["_ui64tow_s"] = convert(WIDE, 64, false, true);
}