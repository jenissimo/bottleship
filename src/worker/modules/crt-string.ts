/**
 * CRT string search/compare/case functions (strstr, strpbrk, strncmp, _strupr,
 * strtok, memcmp). Host supplies readCString / compareCString; strtok's saved
 * pointer lives here (single-stream static in C; one Msvcrt instance).
 */
import { ThunkImplementation } from '../core/thunking/thunk-dispatcher';
import { Mem } from '../core/memory/mem-accessor';
import { findString } from './crt-string-scan';
import { raiseGuestAccessViolation } from '../core/thunking/guest-fault';
import { crtFaultAddress } from './crt-guest-access';
import { clearCrtText, NARROW, WIDE, type CrtText } from './crt-text';

const EINVAL = 22;

export interface CrtStringHost {
    setErrno(code: number): void;
    readCString(ptr: number, maxLen: number): string;
    compareCString(aPtr: number, bPtr: number, ignoreCase: boolean, max: number): number;
}

export interface CrtStringState {
    strtok(): number;
    restoreStrtok(ptr: number): void;
}

export function registerCrtStringExports(exports: Record<string, ThunkImplementation>, host: CrtStringHost): CrtStringState {
    let strtokPtr = 0; // static state for strtok

    exports["strstr"] = (_c, _m, a) => {
        const haystack = a[0] ?? 0, needle = a[1] ?? 0;
        if (!haystack || !needle) return 0;
        return findString(haystack, needle, false);
    };

    exports["strpbrk"] = (_c, _m, a) => {
        const str = a[0] ?? 0, charset = a[1] ?? 0;
        if (!str || !charset) return 0;
        const s = host.readCString(str, 0x100000);
        const chars = host.readCString(charset, 256);
        for (let i = 0; i < s.length; i++) {
            if (chars.includes(s[i])) {
                return (str + i) >>> 0;
            }
        }
        return 0;
    };

    exports["strncmp"] = (_c, _m, a) =>
        ((a[2] ?? 0) >>> 0) === 0 ? 0 // compare zero chars → equal (compareCString treats 0 as unbounded)
            : host.compareCString(a[0] ?? 0, a[1] ?? 0, false, (a[2] ?? 0) >>> 0);

    /** ASCII letters only, as in the "C" locale. */
    const checkedCase = (form: CrtText, firstLetter: number, shift: number): ThunkImplementation => (ctx, mem, a) => {
        const ptr = (a[0] ?? 0) >>> 0, size = (a[1] ?? 0) >>> 0;
        if (!ptr || !size) { host.setErrno(EINVAL); return EINVAL; }
        const units: number[] = [];
        while (units.length < size) {
            const address = ptr + units.length * form.bytes, unit = form.readUnit(address);
            if (unit === null) return raiseGuestAccessViolation(ctx, mem, crtFaultAddress(address, form.bytes, "r"), "r", 0);
            if (unit === 0) break;
            units.push(unit);
        }
        if (units.length === size) {
            const fault = clearCrtText(ctx, mem, form, ptr);
            if (fault) return fault;
            host.setErrno(EINVAL);
            return EINVAL;
        }
        for (const [i, unit] of units.entries()) {
            const address = ptr + i * form.bytes;
            if (unit >= firstLetter && unit < firstLetter + 26 && !form.writeUnit(address, unit + shift)) {
                return raiseGuestAccessViolation(ctx, mem, crtFaultAddress(address, form.bytes, "w"), "w", 0);
            }
        }
        return 0;
    };
    exports["_strlwr_s"] = checkedCase(NARROW, 0x41, 0x20);
    exports["_strupr_s"] = checkedCase(NARROW, 0x61, -0x20);
    exports["_wcslwr_s"] = checkedCase(WIDE, 0x41, 0x20);
    exports["_wcsupr_s"] = checkedCase(WIDE, 0x61, -0x20);

    exports["_strupr"] = (_c, _m, a) => {
        const ptr = a[0] ?? 0;
        if (!ptr) return 0;
        let offset = 0;
        for (;;) {
            const c = Mem.readUint8(ptr + offset);
            if (c === null || c === 0) break;
            if (c >= 0x61 && c <= 0x7a) {
                Mem.writeBytes(ptr + offset, new Uint8Array([c - 0x20]));
            }
            offset++;
        }
        return ptr >>> 0;
    };

    exports["strtok"] = (_c, _m, a) => {
        const strPtr = a[0] ?? 0, delimPtr = a[1] ?? 0;
        if (!delimPtr) return 0;
        const delims = host.readCString(delimPtr, 256);
        // If strPtr is non-null, start a new tokenization
        if (strPtr) strtokPtr = strPtr;
        if (!strtokPtr) return 0;

        // Skip leading delimiters
        let pos = strtokPtr;
        while (true) {
            const c = Mem.readUint8(pos);
            if (c === null || c === 0) { strtokPtr = 0; return 0; }
            if (!delims.includes(String.fromCharCode(c))) break;
            pos++;
        }

        // Find end of token
        const tokenStart = pos;
        while (true) {
            const c = Mem.readUint8(pos);
            if (c === null || c === 0) { strtokPtr = 0; break; }
            if (delims.includes(String.fromCharCode(c))) {
                Mem.writeBytes(pos, new Uint8Array([0])); // null-terminate
                strtokPtr = pos + 1;
                break;
            }
            pos++;
        }
        return tokenStart >>> 0;
    };

    exports["memcmp"] = (_c, _m, a) => {
        const aPtr = a[0] ?? 0, bPtr = a[1] ?? 0, n = (a[2] ?? 0) >>> 0;
        if (!aPtr || !bPtr || n === 0) return 0;
        for (let i = 0; i < n; i++) {
            const av = Mem.readUint8(aPtr + i) ?? 0;
            const bv = Mem.readUint8(bPtr + i) ?? 0;
            if (av !== bv) return (av - bv) | 0;
        }
        return 0;
    };

    // int _memicmp(const void*, const void*, size_t) — memcmp over ASCII-folded bytes.
    // The fold is ASCII-only in the "C" locale, which is what the CRT does too.
    exports["_memicmp"] = (_c, _m, a) => {
        const aPtr = a[0] ?? 0, bPtr = a[1] ?? 0, n = (a[2] ?? 0) >>> 0;
        if (!aPtr || !bPtr || n === 0) return 0;
        const fold = (c: number) => (c >= 0x41 && c <= 0x5a ? c + 0x20 : c);
        for (let i = 0; i < n; i++) {
            const av = fold(Mem.readUint8(aPtr + i) ?? 0);
            const bv = fold(Mem.readUint8(bPtr + i) ?? 0);
            if (av !== bv) return (av - bv) | 0;
        }
        return 0;
    };
    exports["_memicmp_l"] = exports["_memicmp"];

    return { strtok: () => strtokPtr, restoreStrtok: (ptr) => { strtokPtr = ptr >>> 0; } };
}
