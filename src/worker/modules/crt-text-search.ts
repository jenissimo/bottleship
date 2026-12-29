/**
 * Searching, splitting, comparing and filling text, each written once over a CrtText. The units are taken
 * as they are stored. Only the order of the "C" locale exists here, where strcoll is strcmp and strxfrm a copy.
 */
import { Mem } from "../core/memory/mem-accessor";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { withCrtAccessFault } from "./crt-checked-strings";
import { NARROW, putUnit, readUnits, unitReader, WIDE, writeCrtText, type CrtText } from "./crt-text";

const EINVAL = 22;
const INT_MAX = 0x7fffffff;
/** _NLSCMPERROR, what a comparison returns when it cannot compare. */
const NOT_COMPARED = INT_MAX;

export interface CrtTextSearchHost {
    setErrno(code: number): void;
    /** The place where wcstok keeps the rest of the text. */
    wideTokenCursor(): number;
}

export interface CrtTextSearchState {
    strtok(): number;
    restoreStrtok(ptr: number): void;
}

export function registerCrtTextSearchExports(exports: Record<string, ThunkImplementation>, host: CrtTextSearchHost): CrtTextSearchState {
    const invalid = (result: number): number => { host.setErrno(EINVAL); return result; };
    const unitOf = (form: CrtText, value: number): number => value & (form.bytes === 1 ? 0xff : 0xffff);

    /** The first unit of the text that is not in the set, or with `inside` false the first one that is. */
    const scan = (form: CrtText, text: number, set: number, inside: boolean): number => {
        const read = unitReader(form), units = new Set<number>(readUnits(form, set));
        let at = text;
        for (let unit = read(at); unit !== 0 && units.has(unit) === inside; unit = read(at)) at += form.bytes;
        return at;
    };
    const span = (form: CrtText, inside: boolean) => withCrtAccessFault((_c, _m, a) => {
        const text = (a[0] ?? 0) >>> 0, set = (a[1] ?? 0) >>> 0;
        return text && set ? (scan(form, text, set, inside) - text) / form.bytes : 0;
    });
    const firstOf = (form: CrtText) => withCrtAccessFault((_c, _m, a) => {
        const text = (a[0] ?? 0) >>> 0, set = (a[1] ?? 0) >>> 0;
        if (!text || !set) return 0;
        const at = scan(form, text, set, false);
        return unitReader(form)(at) ? at : 0;
    });
    exports["strspn"] = span(NARROW, true);
    exports["wcsspn"] = span(WIDE, true);
    exports["strcspn"] = span(NARROW, false);
    exports["wcscspn"] = span(WIDE, false);
    exports["strpbrk"] = firstOf(NARROW);
    exports["wcspbrk"] = firstOf(WIDE);

    /** The next token. The rest of the text is kept where the function's own rule says: in the caller's variable or in ours. */
    const token = (form: CrtText, load: (args: number[]) => number, store: (args: number[], rest: number) => void, needsContext: boolean) =>
        withCrtAccessFault((_c, _m, a) => {
            const delimiters = (a[1] ?? 0) >>> 0;
            if (!delimiters || (needsContext && !a[2])) return invalid(0);
            let at = (a[0] ?? 0) >>> 0 || load(a);
            if (!at) return invalid(0);
            const read = unitReader(form), stops = new Set<number>(readUnits(form, delimiters));
            let unit = read(at);
            while (unit !== 0 && stops.has(unit)) unit = read(at += form.bytes);
            const start = at;
            while (unit !== 0 && !stops.has(unit)) unit = read(at += form.bytes);
            const found = at !== start;
            if (unit !== 0) { putUnit(form, at, 0); at += form.bytes; }
            store(a, at);
            return found ? start : 0;
        });
    const pointerAt = (address: number): number => (Mem.readUint32(address) ?? 0) >>> 0;
    const inContext = (form: CrtText) => token(form, (a) => pointerAt(a[2]!), (a, rest) => { Mem.writeUint32(a[2]!, rest); }, true);
    let narrowRest = 0;
    exports["strtok"] = token(NARROW, () => narrowRest, (_a, rest) => { narrowRest = rest; }, false);
    exports["wcstok"] = token(WIDE, () => pointerAt(host.wideTokenCursor()), (_a, rest) => { Mem.writeUint32(host.wideTokenCursor(), rest); }, false);
    exports["strtok_s"] = inContext(NARROW);
    exports["_mbstok_s"] = inContext(NARROW);
    exports["wcstok_s"] = inContext(WIDE);

    const lower = (unit: number): number => (unit >= 0x41 && unit <= 0x5a ? unit + 0x20 : unit);
    const collate = (form: CrtText, ignoreCase: boolean, counted: boolean) => withCrtAccessFault((_c, _m, a) => {
        const left = (a[0] ?? 0) >>> 0, right = (a[1] ?? 0) >>> 0, count = counted ? (a[2] ?? 0) >>> 0 : Infinity;
        if (!left || !right || (counted && count > INT_MAX)) return invalid(NOT_COMPARED);
        const readLeft = unitReader(form), readRight = unitReader(form);
        for (let i = 0; i < count; i++) {
            let l = readLeft(left + i * form.bytes), r = readRight(right + i * form.bytes);
            if (ignoreCase) { l = lower(l); r = lower(r); }
            if (l !== r) return l < r ? -1 : 1;
            if (l === 0) break;
        }
        return 0;
    });
    for (const [plain, folded, counted, countedFolded, form] of [
        ["strcoll", "_stricoll", "_strncoll", "_strnicoll", NARROW], ["wcscoll", "_wcsicoll", "_wcsncoll", "_wcsnicoll", WIDE],
    ] as const) {
        exports[plain] = collate(form, false, false);
        exports[folded] = collate(form, true, false);
        exports[counted] = collate(form, false, true);
        exports[countedFolded] = collate(form, true, true);
    }
    exports["_mbscoll"] = exports["strcoll"]!;
    exports["_mbsicoll"] = exports["_stricoll"]!;

    const transform = (form: CrtText) => withCrtAccessFault((ctx, mem, a) => {
        const dst = (a[0] ?? 0) >>> 0, src = (a[1] ?? 0) >>> 0, count = (a[2] ?? 0) >>> 0;
        if (!src || (count && !dst) || count > INT_MAX) return invalid(INT_MAX);
        const units = readUnits(form, src);
        if (units.length < count) return writeCrtText(ctx, mem, form, dst, units) ?? units.length;
        // The text does not fit: the caller learns that from the length and may not read what is stored.
        for (let i = 0; i < count; i++) putUnit(form, dst + i * form.bytes, units[i]!);
        return units.length;
    });
    exports["strxfrm"] = transform(NARROW);
    exports["wcsxfrm"] = transform(WIDE);

    const fill = (form: CrtText, counted: boolean) => withCrtAccessFault((_c, _m, a) => {
        const text = (a[0] ?? 0) >>> 0, unit = unitOf(form, a[1] ?? 0), count = counted ? (a[2] ?? 0) >>> 0 : Infinity;
        if (!text) return invalid(0);
        const read = unitReader(form);
        for (let i = 0; i < count && read(text + i * form.bytes) !== 0; i++) putUnit(form, text + i * form.bytes, unit);
        return text;
    });
    exports["_strset"] = fill(NARROW, false);
    exports["_wcsset"] = fill(WIDE, false);
    exports["_strnset"] = fill(NARROW, true);
    exports["_wcsnset"] = fill(WIDE, true);

    const reverse = (form: CrtText) => withCrtAccessFault((_c, _m, a) => {
        const text = (a[0] ?? 0) >>> 0;
        if (!text) return invalid(0);
        readUnits(form, text).reverse().forEach((unit, i) => putUnit(form, text + i * form.bytes, unit));
        return text;
    });
    exports["_strrev"] = reverse(NARROW);
    exports["_wcsrev"] = reverse(WIDE);

    const boundedLength = (form: CrtText) => withCrtAccessFault((_c, _m, a) => {
        const text = (a[0] ?? 0) >>> 0, max = (a[1] ?? 0) >>> 0, read = unitReader(form);
        let length = 0;
        while (length < max && read(text + length * form.bytes) !== 0) length++;
        return length;
    });
    exports["strnlen"] = boundedLength(NARROW);
    exports["wcsnlen"] = boundedLength(WIDE);

    return { strtok: () => narrowRest, restoreStrtok: (ptr) => { narrowRest = ptr >>> 0; } };
}
