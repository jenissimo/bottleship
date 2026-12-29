/** The texts of errno: strerror and its checked, wide and prefixed forms, _sys_errlist and _sys_nerr. */

import { Mem } from "../core/memory/mem-accessor";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import type { CrtGuestDataField } from "./crt-guest-data";
import { NARROW, WIDE, writeCrtText, type CrtText } from "./crt-text";

const EINVAL = 22;

/** _sys_errlist: a text for every number below _sys_nerr, and the last one for all others. */
export const CRT_ERROR_TEXTS = [
    "No error", "Operation not permitted", "No such file or directory", "No such process", "Interrupted function call",
    "Input/output error", "No such device or address", "Arg list too long", "Exec format error", "Bad file descriptor",
    "No child processes", "Resource temporarily unavailable", "Not enough space", "Permission denied", "Bad address",
    "Unknown error", "Resource device", "File exists", "Improper link", "No such device", "Not a directory", "Is a directory",
    "Invalid argument", "Too many open files in system", "Too many open files", "Inappropriate I/O control operation",
    "Unknown error", "File too large", "No space left on device", "Invalid seek", "Read-only file system", "Too many links",
    "Broken pipe", "Domain error", "Result too large", "Unknown error", "Resource deadlock avoided", "Unknown error",
    "Filename too long", "No locks available", "Function not implemented", "Directory not empty", "Illegal byte sequence",
    "Unknown error",
] as const;
const ERROR_COUNT = CRT_ERROR_TEXTS.length - 1;

export const crtErrorText = (errnum: number): string => CRT_ERROR_TEXTS[Math.min(errnum >>> 0, ERROR_COUNT)]!;

export const CRT_ERROR_TEXT_BYTES = CRT_ERROR_TEXTS.reduce((bytes, text) => bytes + text.length + 1, 0);

/** Units of the buffer that strerror or _wcserror returns. */
export const CRT_ERROR_BUFFER_UNITS = 128;

export function writeCrtErrorTable(at: (field: CrtGuestDataField) => number): void {
    Mem.writeUint32(at("sysNerr"), ERROR_COUNT);
    let text = at("errorTexts");
    CRT_ERROR_TEXTS.forEach((value, i) => {
        Mem.writeUint32(at("sysErrlist") + 4 * i, text);
        Mem.writeBytes(text, Uint8Array.from(`${value}\0`, (c) => c.charCodeAt(0)));
        text += value.length + 1;
    });
}

export interface CrtErrorTextHost {
    errno(): number;
    setErrno(code: number): void;
    readCString(ptr: number, maxLen: number): string;
    /** The buffer of strerror and _strerror. */
    narrowBuffer(): number;
    guestData(field: CrtGuestDataField): number;
}

export function registerCrtErrorTextExports(exports: Record<string, ThunkImplementation>, host: CrtErrorTextHost): void {
    const inBuffer = (form: CrtText, buffer: () => number, text: (arg: number) => string): ThunkImplementation => (ctx, mem, a) => {
        const at = buffer();
        return writeCrtText(ctx, mem, form, at, form.units(text(a[0] ?? 0))) ?? at;
    };
    exports["_get_errno"] = (_ctx, _mem, a) => {
        if (!a[0]) { host.setErrno(EINVAL); return EINVAL; }
        Mem.writeUint32(a[0], host.errno());
        return 0;
    };

    const wideBuffer = () => host.guestData("wideErrorText");
    exports["strerror"] = inBuffer(NARROW, host.narrowBuffer, crtErrorText);
    exports["_wcserror"] = inBuffer(WIDE, wideBuffer, crtErrorText);
    exports["_strerror"] = inBuffer(NARROW, host.narrowBuffer, (prefixPtr) => {
        const prefix = prefixPtr ? host.readCString(prefixPtr, 95) : "";
        if (prefix.length > 94) throw new Error("_strerror: prefix exceeds 94 characters");
        return `${prefix ? `${prefix}: ` : ""}${crtErrorText(host.errno())}\n`;
    });

    const checked = (form: CrtText): ThunkImplementation => (ctx, mem, a) => {
        const dst = (a[0] ?? 0) >>> 0, size = (a[1] ?? 0) >>> 0;
        if (!dst || !size) { host.setErrno(EINVAL); return EINVAL; }
        // A text that does not fit is cut, and that is no error here.
        return writeCrtText(ctx, mem, form, dst, form.units(crtErrorText(a[2] ?? 0)).subarray(0, size - 1)) ?? 0;
    };
    exports["strerror_s"] = checked(NARROW);
    exports["_wcserror_s"] = checked(WIDE);

    exports["__sys_nerr"] = () => host.guestData("sysNerr");
    exports["__sys_errlist"] = () => host.guestData("sysErrlist");
}
