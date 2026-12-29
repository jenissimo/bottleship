/**
 * The pre-UCRT time-locale helpers MSVCP60 calls: _Getdays/_Getmonths/_Gettnames return
 * caller-owned malloc'd copies (cdecl, no arguments) and _Strftime(dest, max, fmt, tm,
 * timeData) formats with an explicit locale block.
 *
 * The narrow time-data block is 43 string pointers, LCID, calendar flag and refcount (the
 * __lc_time_data layout; only that narrow prefix is produced). The names and the patterns are
 * those of the LC_TIME locale from the tables that GetLocaleInfo answers with, never the host's.
 * Dates are of the Gregorian calendar in every locale.
 * https://learn.microsoft.com/en-us/cpp/c-runtime-library/reference/strftime-wcsftime-strftime-l-wcsftime-l
 */
import { Mem } from "../core/memory/mem-accessor";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { encodeCrtFileChar } from "./crt-file-codec";
import { resolveCrtLocale } from "./crt-locale";
import { localeInfo, localeText } from "./kernel32/locale-data";
import { localeString } from "./kernel32/locale-db";
import { LocaleField } from "./kernel32/locale-db-schema";

export interface MsvcrtTimeLocaleHost {
    alloc(bytes: number): number;
    /** The name that setlocale has for LC_TIME. */
    timeLocale(): string;
    setErrno(value: number): void;
    timezoneName?(isDst: number): string;
}
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];
const C_NAMES = [
    ...DAYS.map(s => s.slice(0, 3)),
    ...DAYS,
    ...MONTHS.map(s => s.slice(0, 3)),
    ...MONTHS,
    "AM",
    "PM",
    "MM/dd/yy",
    "dddd, MMMM dd, yyyy",
    "HH:mm:ss",
];
const TIME_PREFIX_SIZE = 46 * 4;

interface TimeLocale {
    /** The 43 texts of the time-data block. */
    names: readonly string[];
    lcid: number;
    calendar: number;
    /** A text as the bytes of the locale, one character per byte. */
    narrow(text: string): string;
}
const C_TIME: TimeLocale = { names: C_NAMES, lcid: 9, calendar: 1, narrow: (text) => text };

function loadTimeLocale(name: string): TimeLocale {
    const found = resolveCrtLocale(name);
    if (!found) return C_TIME;
    const { entry, codePage } = found;
    const text = (type: number): string => localeText(entry, type) ?? "";
    // The types of the days start at Monday, the block at Sunday.
    const days = (first: number) => DAYS.map((_, day) => text(first + ((day + 6) % 7)));
    const months = (first: number) => MONTHS.map((_, month) => text(first + month));
    const era = `'${localeString(entry.locale, LocaleField.SEraString)}'`;
    const picture = (type: number) => text(type).replace(/'[^']*'|g+/g, (run) => (run[0] === "g" ? era : run));
    return {
        names: [...days(0x31), ...days(0x2a), ...months(0x44), ...months(0x38), text(0x28), text(0x29), picture(0x1f), picture(0x20), picture(0x1003)],
        lcid: entry.lcid,
        calendar: localeInfo(entry, 0x1009) as number,
        // The patterns have narrow spaces that a code page may lack. Windows fits those to the plain one.
        narrow: (wide) => Array.from(wide.split(""), (unit) =>
            String.fromCharCode(...(encodeCrtFileChar(unit.charCodeAt(0), codePage) ?? [/\s/.test(unit) ? 0x20 : 0x3f]))).join(""),
    };
}

class InvalidTime extends Error {}

/** One character per byte or, in the wide form, per UTF-16 unit. */
function readTimeString(ptr: number, wide = false): string {
    if (!ptr) throw new InvalidTime("NULL time string");
    let out = "";
    for (let i = 0; i < 0x100000; i++) {
        const value = wide ? Mem.readUint16(ptr + 2 * i) : Mem.readUint8(ptr + i);
        if (value == null) throw new Error("msvcrt: unreadable time string");
        if (value === 0) return out;
        out += String.fromCharCode(value);
    }
    throw new Error("msvcrt: unterminated time string");
}
function writeTimeString(ptr: number, text: string, wide = false): void {
    const units = wide ? new Uint16Array(text.length + 1) : new Uint8Array(text.length + 1);
    for (let i = 0; i < text.length; i++) units[i] = text.charCodeAt(i);
    if (Mem.writeBytes(ptr, new Uint8Array(units.buffer)) !== units.byteLength) throw new Error("msvcrt: time string write failed");
}

function writeTimeWord(ptr: number, value: number): void {
    if (!Mem.writeUint32(ptr, value)) throw new Error("msvcrt: time-data write failed");
}
function clearTimeString(ptr: number, wide: boolean): void {
    if (!(wide ? Mem.writeUint16(ptr, 0) : Mem.writeUint8(ptr, 0))) throw new Error("msvcrt: time terminator write failed");
}

/** One function call's tm fields are consumed without normalizing the date. */
function formatTime(
    format: string,
    tmPtr: number,
    names: readonly string[],
    encode: (text: string) => string,
    timezoneName?: (isDst: number) => string
): string {
    const field = (index: number, low: number, high: number): number => {
        if (!tmPtr) throw new InvalidTime("NULL tm");
        const raw = Mem.readUint32(tmPtr + 4 * index);
        if (raw == null) throw new Error("msvcrt: unreadable tm");
        const value = raw | 0;
        if (value < low || value > high) throw new InvalidTime("tm field outside range");
        return value;
    };
    // The pre-UCRT runtime accepts seconds 0..59; the leap second is a UCRT extension.
    const sec = () => field(0, 0, 59),
        min = () => field(1, 0, 59),
        hour = () => field(2, 0, 23);
    const day = () => field(3, 1, 31),
        month = () => field(4, 0, 11),
        year = () => field(5, 0, 8099) + 1900;
    const wday = () => field(6, 0, 6),
        yday = () => field(7, 0, 365);
    const number = (n: number, width: number, alternate = false) =>
        String(n).padStart(alternate ? 0 : width, "0");
    const halfOfDay = () => names[hour() < 12 ? 38 : 39]!;
    // A picture of GetDateFormat or GetTimeFormat. Unlike those, the runtime never takes the genitive of a month.
    const picture = (text: string) => text.replace(/'([^']*)'|d+|M+|y+|h+|H+|m+|s+|t+/g, (run, quoted?: string) => {
        if (quoted !== undefined) return quoted;
        const n = run.length, digits = Math.min(n, 2);
        switch (run[0]) {
            case "d": return n > 2 ? names[(n > 3 ? 7 : 0) + wday()]! : number(day(), n);
            case "M": return n > 2 ? names[(n > 3 ? 26 : 14) + month()]! : number(month() + 1, n);
            case "y": return n > 2 ? number(year(), 4) : number(year() % 100, n);
            case "h": return number(hour() % 12 || 12, digits);
            case "H": return number(hour(), digits);
            case "m": return number(min(), digits);
            case "s": return number(sec(), digits);
            default: return n > 1 ? halfOfDay() : halfOfDay().slice(0, 1);
        }
    });
    const shortDate = () => picture(names[40]!), longDate = () => picture(names[41]!), clock = () => picture(names[42]!);
    let output = "";
    for (let i = 0; i < format.length; i++) {
        if (format[i] !== "%") {
            output += format[i];
            continue;
        }
        i++;
        const alternate = format[i] === "#";
        if (alternate) i++;
        let part: string;
        switch (format[i]) {
            case "a":
                part = names[wday()]!;
                break;
            case "A":
                part = names[7 + wday()]!;
                break;
            case "b":
                part = names[14 + month()]!;
                break;
            case "B":
                part = names[26 + month()]!;
                break;
            case "c":
                part = (alternate ? longDate() : shortDate()) + " " + clock();
                break;
            case "d":
                part = number(day(), 2, alternate);
                break;
            case "H":
                part = number(hour(), 2, alternate);
                break;
            case "I":
                part = number(hour() % 12 || 12, 2, alternate);
                break;
            case "j":
                part = number(yday() + 1, 3, alternate);
                break;
            case "m":
                part = number(month() + 1, 2, alternate);
                break;
            case "M":
                part = number(min(), 2, alternate);
                break;
            case "p":
                part = halfOfDay();
                break;
            case "S":
                part = number(sec(), 2, alternate);
                break;
            case "U":
                part = number(Math.floor((yday() + 7 - wday()) / 7), 2, alternate);
                break;
            case "W":
                part = number(Math.floor((yday() + 7 - ((wday() + 6) % 7)) / 7), 2, alternate);
                break;
            case "w":
                part = String(wday());
                break;
            case "x":
                part = alternate ? longDate() : shortDate();
                break;
            case "X":
                part = clock();
                break;
            case "y":
                part = number(year() % 100, 2, alternate);
                break;
            case "Y":
                part = number(year(), 4, alternate);
                break;
            // The pre-UCRT runtime prints _tzname for both, unlike UCRT's numeric %z.
            case "z":
            case "Z": {
                if (!timezoneName)
                    throw new Error("msvcrt: VC6 timezone formatting requires _tzset/_tzname state");
                output += timezoneName(field(8, -0x80000000, 0x7fffffff));
                continue;
            }
            case "%":
                part = "%";
                break;
            default:
                throw new InvalidTime("invalid VC6 time conversion");
        }
        output += encode(part);
    }
    return output;
}

export function registerMsvcrtTimeLocaleExports(
    exports: Record<string, ThunkImplementation>,
    host: MsvcrtTimeLocaleHost
): void {
    const allocate = (size: number): number => {
        const p = host.alloc(size) >>> 0;
        if (!p) host.setErrno(12); // ENOMEM
        return p;
    };
    const ownedString = (text: string): number => {
        const p = allocate(text.length + 1);
        if (p) writeTimeString(p, text);
        return p;
    };
    const loaded = new Map<string, TimeLocale>([["C", C_TIME]]);
    const current = (): TimeLocale => {
        const name = host.timeLocale();
        let locale = loaded.get(name);
        if (!locale) loaded.set(name, (locale = loadTimeLocale(name)));
        return locale;
    };
    /** ":short:long" for each of `count` names, whose short forms start at `first`. */
    const nameList = (first: number, count: number): number => {
        const { names, narrow } = current();
        return ownedString(narrow(names.slice(first, first + count).map((short, i) => `:${short}:${names[first + count + i]}`).join("")));
    };
    exports["_Getdays"] = () => nameList(0, 7);
    exports["_Getmonths"] = () => nameList(14, 12);
    exports["_Gettnames"] = () => {
        const { names, lcid, calendar, narrow } = current(), texts = names.map(narrow);
        const size = TIME_PREFIX_SIZE + texts.reduce((n, s) => n + s.length + 1, 0);
        const p = allocate(size);
        if (!p) return 0;
        let data = p + TIME_PREFIX_SIZE;
        texts.forEach((s, i) => {
            writeTimeWord(p + 4 * i, data);
            writeTimeString(data, s);
            data += s.length + 1;
        });
        writeTimeWord(p + 172, lcid);
        writeTimeWord(p + 176, calendar);
        writeTimeWord(p + 180, 0xffffffff); // C locale snapshot's refcount field.
        return p;
    };
    const format = (dest: number, size: number, fmt: number, tm: number, data: number, wide: boolean): number => {
        size >>>= 0;
        if (!dest || !size || !fmt) {
            host.setErrno(22);
            return 0;
        }
        const locale = current();
        // The texts of a block are bytes of its locale already.
        const names = data
            ? C_NAMES.map((_, i) => {
                  const p = Mem.readUint32(data + 4 * i);
                  if (p == null) throw new Error("msvcrt: unreadable time-data prefix");
                  return readTimeString(p);
              })
            : locale.names;
        try {
            const output = formatTime(readTimeString(fmt, wide), tm, names, wide || data ? (text) => text : locale.narrow, host.timezoneName);
            if (output.length >= size) {
                clearTimeString(dest, wide);
                host.setErrno(34);
                return 0;
            }
            writeTimeString(dest, output, wide);
            return output.length;
        } catch (error) {
            if (!(error instanceof InvalidTime)) throw error;
            clearTimeString(dest, wide);
            host.setErrno(22);
            return 0;
        }
    };
    exports["_Strftime"] = (_c, _m, a) => format(a[0] ?? 0, a[1] ?? 0, a[2] ?? 0, a[3] ?? 0, a[4] ?? 0, false);
    // The locale the _l forms take behind these four is not looked at: no function here creates one.
    exports["strftime"] = exports["_strftime_l"] = (_c, _m, a) => format(a[0] ?? 0, a[1] ?? 0, a[2] ?? 0, a[3] ?? 0, 0, false);
    exports["wcsftime"] = exports["_wcsftime_l"] = (_c, _m, a) => format(a[0] ?? 0, a[1] ?? 0, a[2] ?? 0, a[3] ?? 0, 0, true);
}
