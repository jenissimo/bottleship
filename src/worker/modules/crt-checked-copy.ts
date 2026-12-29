import { crtFaultAddress } from "./crt-guest-access";
import { raiseGuestAccessViolation } from "../core/thunking/guest-fault";
import type { ThunkResult, ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { clearCrtText, NARROW, WIDE, type CrtText } from "./crt-text";

const EINVAL = 22;
const ERANGE = 34;
const STRUNCATE = 80;
const TRUNCATE = 0xffffffff;

export interface CrtCheckedCopyHost {
    setErrno(code: number): void;
    memcpy(dst: number, src: number, count: number): number;
    memmove(dst: number, src: number, count: number): number;
    memset(dst: number, value: number, count: number): number;
}

export function registerCrtCheckedCopyExports(exports: Record<string, ThunkImplementation>, host: CrtCheckedCopyHost): void {
    /** Sizes and counts are in units of the form. */
    const block = (form: CrtText, move: boolean): ThunkImplementation => (_ctx, _mem, a) => {
        const dst = (a[0] ?? 0) >>> 0, size = (a[1] ?? 0) >>> 0, src = (a[2] ?? 0) >>> 0, count = (a[3] ?? 0) >>> 0;
        if (count === 0) return 0;
        if (dst && src && count <= size) {
            (move ? host.memmove : host.memcpy)(dst, src, count * form.bytes);
            return 0;
        }
        // memmove_s leaves the destination alone, memcpy_s clears it.
        if (dst && !move) host.memset(dst, 0, size * form.bytes);
        const code = dst && src ? ERANGE : EINVAL;
        host.setErrno(code);
        return code;
    };
    exports["memcpy_s"] = block(NARROW, false);
    exports["wmemcpy_s"] = block(WIDE, false);
    exports["memmove_s"] = block(NARROW, true);
    exports["wmemmove_s"] = block(WIDE, true);

    const fail = (ctx: {esp: number}, mem: Uint8Array, form: CrtText, dst: number, code: number): number | ThunkResult => {
        const fault = clearCrtText(ctx, mem, form, dst);
        if (fault) return fault;
        host.setErrno(code);
        return code;
    };
    const copy = (form: CrtText, append: boolean, counted: boolean): ThunkImplementation => (ctx, mem, a) => {
        const dst = (a[0] ?? 0) >>> 0;
        const size = (a[1] ?? 0) >>> 0;
        const src = (a[2] ?? 0) >>> 0;
        const count = counted ? (a[3] ?? 0) >>> 0 : TRUNCATE;
        if (counted && count === 0 && dst === 0 && size === 0) return 0;
        if (!dst || size === 0) { host.setErrno(EINVAL); return EINVAL; }
        let used = 0;
        if (append) {
            while (used < size) {
                const ch = form.readUnit(dst + used * form.bytes);
                if (ch === null) return raiseGuestAccessViolation(ctx, mem, crtFaultAddress(dst + used * form.bytes, form.bytes, "r"), "r", 0);
                if (ch === 0) break;
                used++;
            }
            if (used === size) return fail(ctx, mem, form, dst, EINVAL);
        }
        if (counted && count === 0) {
            if (!form.writeUnit(dst + used * form.bytes, 0)) return raiseGuestAccessViolation(ctx, mem, crtFaultAddress(dst + used * form.bytes, form.bytes, "w"), "w", 0);
            return 0;
        }
        if (!src) return fail(ctx, mem, form, dst, EINVAL);
        const room = size - used - 1;
        let n = 0;
        // Read only the source prefix needed to decide whether it fits; no arbitrary string cap.
        while (n < count) {
            const ch = form.readUnit(src + n * form.bytes);
            if (ch === null) return raiseGuestAccessViolation(ctx, mem, crtFaultAddress(src + n * form.bytes, form.bytes, "r"), "r", 0);
            if (ch === 0) break;
            if (n === room) {
                if (!counted || count !== TRUNCATE) return fail(ctx, mem, form, dst, ERANGE);
                if (!form.writeUnit(dst + (used + n) * form.bytes, 0)) return raiseGuestAccessViolation(ctx, mem, crtFaultAddress(dst + (used + n) * form.bytes, form.bytes, "w"), "w", 0);
                return STRUNCATE;
            }
            if (!form.writeUnit(dst + (used + n) * form.bytes, ch)) return raiseGuestAccessViolation(ctx, mem, crtFaultAddress(dst + (used + n) * form.bytes, form.bytes, "w"), "w", 0);
            n++;
        }
        if (!form.writeUnit(dst + (used + n) * form.bytes, 0)) return raiseGuestAccessViolation(ctx, mem, crtFaultAddress(dst + (used + n) * form.bytes, form.bytes, "w"), "w", 0);
        return 0;
    };
    exports["wcscpy_s"] = copy(WIDE, false, false);
    exports["wcscat_s"] = copy(WIDE, true, false);
    exports["wcsncpy_s"] = copy(WIDE, false, true);
    exports["wcsncat_s"] = copy(WIDE, true, true);
    exports["strncat_s"] = copy(NARROW, true, true);
}
