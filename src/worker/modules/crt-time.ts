/**
 * CRT time/date functions (time, _ftime, difftime, gmtime, mktime, asctime, _strdate,
 * _strtime, their 32- and 64-bit, wide and *_s forms, and the time zone variables).
 *
 * Coupling to Msvcrt is only via CrtTimeHost: v86 handle (difftime returns via
 * the FPU), process allocator (gmtime's static struct-tm scratch), the word
 * writer and the time zone. The scratch buffers are module statics, reset with the
 * process (resetCrtTimeStatics). These CRT entry points are wall-clock
 * (Date.now()/new Date()).
 */

import { Mem } from "../core/memory/mem-accessor";
import { fpuPush } from "../core/fpu-helper";
import { TimeService } from "../runtime/time";
import { System } from "../core/system";
import { WAIT_BLOCKED_NO_SWITCH } from "../core/scheduler/types";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import type { Process } from "../core/process";
import { returnInt64 } from "./crt-int64";
import { clearCrtText, NARROW, WIDE, writeCrtText, type CrtText } from "./crt-text";
import type { MsvcrtTimezoneState } from "./msvcrt-timezone";

export interface CrtTimeHost {
    process: Process;
    writeUint16(addr: number, value: number): void;
    setErrno(code: number): void;
    timezone(): MsvcrtTimezoneState;
}

const EINVAL = 22;
const ERANGE = 34;

const WDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * asctime's fixed 26-character form: "Www Mmm dd hh:mm:ss yyyy\n\0". The
 * weekday is part of it — callers that parse the result by COLUMN read garbage
 * without it, and ctime is specified as asctime(localtime(t)).
 */
function asctimeText([sec, min, hour, day, month, year, weekday]: readonly number[]): string {
    const two = (value: number | undefined, fill = "0"): string => String(value).padStart(2, fill);
    return `${WDAY_NAMES[weekday!] ?? "???"} ${MONTH_NAMES[month!] ?? "???"} ${two(day, " ")} ${two(hour)}:${two(min)}:${two(sec)} ${year! + 1900}\n`;
}
/** struct tm: sec, min, hour, mday, mon, year, wday, yday, isdst. */
const TM_FIELDS = 9;
/** 23:59:59 on December 31, 3000, UTC: the last time the CRT converts. */
const LAST_TIME = 32535215999;
/** The text of asctime with its line feed and its terminator. */
const TIME_TEXT_UNITS = 26;

/** The time_t at `ptr`, or null where the CRT refuses it: no pointer, before 1970, after the year 3000. */
function readTime(ptr: number, bits: 32 | 64): number | null {
    const low = ptr ? Mem.readInt32(ptr) : null, high = bits === 64 ? Mem.readInt32(ptr + 4) : 0;
    if (low === null || high === null) return null;
    const seconds = bits === 64 ? high * 0x100000000 + (low >>> 0) : low;
    return seconds >= 0 && seconds <= LAST_TIME ? seconds : null;
}

function timeFields(seconds: number, utc: boolean): number[] {
    const t = new Date(seconds * 1000);
    const [sec, min, hour, day, month, year, weekday] = utc
        ? [t.getUTCSeconds(), t.getUTCMinutes(), t.getUTCHours(), t.getUTCDate(), t.getUTCMonth(), t.getUTCFullYear(), t.getUTCDay()] as const
        : [t.getSeconds(), t.getMinutes(), t.getHours(), t.getDate(), t.getMonth(), t.getFullYear(), t.getDay()] as const;
    // Counted in UTC, where every day has 24 hours.
    const yearDay = (Date.UTC(year, month, day) - Date.UTC(year, 0, 1)) / 86400000;
    // Never daylight saving time, which is also what _daylight says (windows-timezone.ts).
    return [sec, min, hour, day, month, year - 1900, weekday, yearDay, 0];
}

function readTm(ptr: number): number[] | null {
    const fields: number[] = [];
    for (let i = 0; ptr && i < TM_FIELDS; i++) fields.push(Mem.readInt32(ptr + i * 4) ?? 0);
    return ptr ? fields : null;
}

function writeTm(ptr: number, fields: readonly number[]): void {
    fields.forEach((value, i) => Mem.writeUint32(ptr + i * 4, value >>> 0));
}

/** The checks of asctime_s: a date of the calendar, a time of the day, a weekday. */
function isRealTime([sec, min, hour, day, month, year, weekday]: number[]): boolean {
    const within = (value: number | undefined, first: number, last: number): boolean => value! >= first && value! <= last;
    return within(sec, 0, 59) && within(min, 0, 59) && within(hour, 0, 23) && within(month, 0, 11) && within(year, 0, 8099)
        && within(day, 1, new Date(Date.UTC(year! + 1900, month! + 1, 0)).getUTCDate()) && within(weekday, 0, 6);
}

/**
 * The CRT's static scratch buffers (the struct tm gmtime and localtime return, the text of
 * ctime and asctime). They live in guest memory that Process.reset() rewinds, so they must
 * be forgotten with it — a kept address would have the next process's ctime write into
 * whatever now owns those bytes. Cleared via resetCrtTimeStatics from msvcrt's
 * reregisterExports, since registration itself does not run again.
 */
// @participant(msvcrt)
let gmtimeBuf = 0;
// @participant(msvcrt)
let localtimeBuf = 0;
// @participant(msvcrt)
let textBuf = 0;
// @participant(msvcrt)
let wideTextBuf = 0;

export interface CrtTimeStatics { gmtimeBuf: number; localtimeBuf: number; textBuf: number; wideTextBuf: number }

export function captureCrtTimeStatics(): CrtTimeStatics {
    return { gmtimeBuf, localtimeBuf, textBuf, wideTextBuf };
}

export function restoreCrtTimeStatics(s: CrtTimeStatics): void {
    ({ gmtimeBuf, localtimeBuf, textBuf, wideTextBuf } = s);
}

export function resetCrtTimeStatics(): void {
    gmtimeBuf = localtimeBuf = textBuf = wideTextBuf = 0;
}
export function registerCrtTimeExports(exports: Record<string, ThunkImplementation>, host: CrtTimeHost): void {
    exports["time"] = exports["_time32"] = (_c, _m, a) => {
        const ptr = a[0] ?? 0;
        const seconds = Math.floor(Date.now() / 1000) >>> 0;
        if (ptr) Mem.writeUint32(ptr, seconds);
        return seconds;
    };

    // clock() — processor-time ticks (Windows: ms, CLOCKS_PER_SEC=1000).
    // Must advance with guest virtual time (same source as GetTickCount).
    exports["clock"] = () => TimeService.getInstance().nowMs() | 0;

    // _sleep(duration) — the CRT's alias for Sleep, and its argument is MILLISECONDS
    // (msvcrt.spec: `cdecl _sleep(long)`; the CRT maps 0 to 1 so it always yields).
    // cdecl, so the caller pops the argument: the resume ESP pops the return address only.
    exports["_sleep"] = (ctx, mem, a) => {
        const ms = ((a[0] ?? 0) >>> 0) || 1;
        const sched = System.getInstance().scheduler;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const returnAddr = view.getUint32(ctx.esp, true);
        const blocked = sched.sleepWithContext(
            ms,
            returnAddr,
            ctx.esp + 4,
            { ecx: ctx.ecx, edx: ctx.edx, ebx: ctx.ebx, ebp: ctx.ebp, esi: ctx.esi, edi: ctx.edi, eflags: ctx.eflags },
        );
        if (blocked === WAIT_BLOCKED_NO_SWITCH) {
            return { value: 0, blockedNoSwitch: true };
        }
        return 0;
    };

    /** struct _timeb: time_t (32 or 64 bits), milliseconds, minutes west of UTC, daylight saving flag. */
    const ftime = (time64: boolean): ThunkImplementation => (_c, _m, a) => {
        const ptr = (a[0] ?? 0) >>> 0;
        if (!ptr) { host.setErrno(EINVAL); return EINVAL; }
        const now = Date.now(), seconds = Math.floor(now / 1000);
        Mem.writeUint32(ptr, seconds >>> 0);
        if (time64) Mem.writeUint32(ptr + 4, Math.floor(seconds / 0x100000000));
        const rest = ptr + (time64 ? 8 : 4);
        host.writeUint16(rest, now % 1000);
        host.writeUint16(rest + 2, Math.trunc((Mem.readInt32(host.timezone().timezone) ?? 0) / 60) & 0xffff);
        // The browser reports the current offset, daylight saving included, and not whether it is in effect.
        host.writeUint16(rest + 4, 0);
        return 0;
    };
    exports["_ftime"] = exports["_ftime32"] = exports["_ftime32_s"] = ftime(false);
    exports["_ftime64"] = exports["_ftime64_s"] = ftime(true);

    exports["difftime"] = exports["_difftime32"] = (_c, _m, a) => {
        // Win32 time_t is 32-bit; difftime(time_t t1, time_t t0) — the first two
        // u32 args are the two time_t values (not halves of one double).
        const t1 = (a[0] ?? 0) >>> 0;
        const t0 = (a[1] ?? 0) >>> 0;
        fpuPush(host.process.v86, t1 - t0);
        return 0;
    };

    const alloc = (bytes: number): number => host.process.memory.alloc(bytes, "THUNK_DATA", "rw");
    const refuse = (result: number): number => { host.setErrno(EINVAL); return result; };

    exports["_time64"] = (_c, _m, a) => {
        const ptr = (a[0] ?? 0) >>> 0, seconds = Math.floor(Date.now() / 1000);
        if (ptr) {
            Mem.writeUint32(ptr, seconds >>> 0);
            Mem.writeUint32(ptr + 4, Math.floor(seconds / 0x100000000));
        }
        return returnInt64(host.process.v86, seconds);
    };

    const convert = (utc: boolean, bits: 32 | 64): ThunkImplementation => (_c, _m, a) => {
        const seconds = readTime((a[0] ?? 0) >>> 0, bits);
        if (seconds === null) return refuse(0);
        const buffer = utc ? gmtimeBuf ||= alloc(TM_FIELDS * 4) : localtimeBuf ||= alloc(TM_FIELDS * 4);
        writeTm(buffer, timeFields(seconds, utc));
        return buffer >>> 0;
    };
    exports["gmtime"] = exports["_gmtime32"] = convert(true, 32);
    exports["_gmtime64"] = convert(true, 64);
    exports["localtime"] = exports["_localtime32"] = convert(false, 32);
    exports["_localtime64"] = convert(false, 64);

    /** errno_t _gmtime64_s(struct tm*, const __time64_t*) and its relatives. A time that is refused leaves -1 in every field. */
    const convertChecked = (utc: boolean, bits: 32 | 64): ThunkImplementation => (_c, _m, a) => {
        const tm = (a[0] ?? 0) >>> 0, seconds = readTime((a[1] ?? 0) >>> 0, bits);
        if (tm) writeTm(tm, seconds === null ? new Array<number>(TM_FIELDS).fill(-1) : timeFields(seconds, utc));
        return tm && seconds !== null ? 0 : refuse(EINVAL);
    };
    exports["_gmtime32_s"] = convertChecked(true, 32);
    exports["_gmtime64_s"] = convertChecked(true, 64);
    exports["_localtime32_s"] = convertChecked(false, 32);
    exports["_localtime64_s"] = convertChecked(false, 64);

    // ctime is asctime(localtime(t)), and both return the same static text. It is never in the
    // buffer of the struct tm it is made from.
    type TimeSource = (ptr: number) => number[] | null;
    const localFields = (bits: 32 | 64): TimeSource => (ptr) => {
        const seconds = readTime(ptr, bits);
        return seconds === null ? null : timeFields(seconds, false);
    };
    const staticText = (form: CrtText, source: TimeSource): ThunkImplementation => (ctx, mem, a) => {
        const tm = source((a[0] ?? 0) >>> 0);
        if (!tm) return refuse(0);
        // A struct tm with a year of more digits than four has a longer text.
        const text = asctimeText(tm).slice(0, TIME_TEXT_UNITS - 1);
        const buffer = form === WIDE ? wideTextBuf ||= alloc(TIME_TEXT_UNITS * 2) : textBuf ||= alloc(TIME_TEXT_UNITS);
        return writeCrtText(ctx, mem, form, buffer, form.units(text)) ?? buffer >>> 0;
    };
    /** errno_t asctime_s(buffer, size, const struct tm*) and its relatives. */
    const checkedText = (form: CrtText, source: TimeSource): ThunkImplementation => (ctx, mem, a) => {
        const buffer = (a[0] ?? 0) >>> 0, size = (a[1] ?? 0) >>> 0;
        if (!buffer || !size) return refuse(EINVAL);
        const tm = size < TIME_TEXT_UNITS ? null : source((a[2] ?? 0) >>> 0);
        if (!tm || !isRealTime(tm)) return clearCrtText(ctx, mem, form, buffer) ?? refuse(EINVAL);
        return writeCrtText(ctx, mem, form, buffer, form.units(asctimeText(tm))) ?? 0;
    };
    for (const [form, prefix] of [[NARROW, "_"], [WIDE, "_w"]] as const) {
        exports[`${prefix}ctime32`] = staticText(form, localFields(32));
        exports[`${prefix}ctime64`] = staticText(form, localFields(64));
        exports[`${prefix}ctime32_s`] = checkedText(form, localFields(32));
        exports[`${prefix}ctime64_s`] = checkedText(form, localFields(64));
    }
    exports["ctime"] = exports["_ctime32"]!;
    exports["_wctime"] = exports["_wctime32"]!;
    exports["asctime"] = staticText(NARROW, readTm);
    exports["_wasctime"] = staticText(WIDE, readTm);
    exports["asctime_s"] = checkedText(NARROW, readTm);
    exports["_wasctime_s"] = checkedText(WIDE, readTm);

    /**
     * The seconds a struct tm stands for, or -1. Its fields may be outside their ranges
     * ("day 40"), and afterwards the struct holds the fields of that time, weekday included.
     */
    const makeTime = (tmPtr: number, utc: boolean, last: number): number => {
        const tm = readTm(tmPtr);
        if (!tm || tm[5]! < 69) return refuse(-1);
        const [sec, min, hour, day, month, year] = tm as [number, number, number, number, number, number];
        const ms = utc ? Date.UTC(year + 1900, month, day, hour, min, sec) : new Date(year + 1900, month, day, hour, min, sec).getTime();
        const seconds = Math.floor(ms / 1000);
        if (!(seconds >= 0 && seconds <= last)) return refuse(-1);
        writeTm(tmPtr, timeFields(seconds, utc));
        return seconds;
    };
    const make32 = (utc: boolean): ThunkImplementation => (_c, _m, a) => makeTime((a[0] ?? 0) >>> 0, utc, 0x7fffffff) >>> 0;
    const make64 = (utc: boolean): ThunkImplementation => (_c, _m, a) =>
        returnInt64(host.process.v86, makeTime((a[0] ?? 0) >>> 0, utc, LAST_TIME));
    exports["mktime"] = exports["_mktime32"] = make32(false);
    exports["_mktime64"] = make64(false);
    exports["_mkgmtime"] = exports["_mkgmtime32"] = make32(true);
    exports["_mkgmtime64"] = make64(true);

    // The variables behind the time zone: their addresses, and since VC8 checked copies of their values.
    const zone = host.timezone;
    exports["__p__timezone"] = exports["__timezone"] = () => zone().timezone;
    exports["__p__daylight"] = exports["__daylight"] = () => zone().daylight;
    exports["__p__dstbias"] = exports["__dstbias"] = () => zone().dstbias;
    exports["__p__tzname"] = exports["__tzname"] = () => zone().tzname;
    const copyOf = (address: () => number): ThunkImplementation => (_c, _m, a) => {
        const out = (a[0] ?? 0) >>> 0;
        if (!out) return refuse(EINVAL);
        Mem.writeUint32(out, Mem.readUint32(address()) ?? 0);
        return 0;
    };
    exports["_get_timezone"] = copyOf(() => zone().timezone);
    exports["_get_daylight"] = copyOf(() => zone().daylight);
    exports["_get_dstbias"] = copyOf(() => zone().dstbias);
    /** errno_t _get_tzname(size_t *needed, char *buffer, size_t size, int index); without a buffer it only counts. */
    exports["_get_tzname"] = (ctx, mem, a) => {
        const needed = (a[0] ?? 0) >>> 0, buffer = (a[1] ?? 0) >>> 0, size = (a[2] ?? 0) >>> 0, index = a[3] ?? 0;
        if ((buffer === 0) !== (size === 0)) return refuse(EINVAL);
        const fault = buffer ? clearCrtText(ctx, mem, NARROW, buffer) : undefined;
        if (fault) return fault;
        if (!needed || (index !== 0 && index !== 1)) return refuse(EINVAL);
        const units = NARROW.units(zone().name(index));
        Mem.writeUint32(needed, units.length + 1);
        if (!buffer) return 0;
        if (units.length >= size) return ERANGE;
        return writeCrtText(ctx, mem, NARROW, buffer, units) ?? 0;
    };
    /**
     * difftime over __time64_t: each argument is a 64-bit value in TWO u32 slots, so the
     * halves must be recombined — reading them as two time_t values (what the 32-bit form
     * does) silently subtracts the wrong pair.
     */
    exports["_difftime64"] = (_c, _m, a) => {
        const join = (lo: number, hi: number): number => (hi | 0) * 0x100000000 + ((lo ?? 0) >>> 0);
        fpuPush(host.process.v86, join(a[0] ?? 0, a[1] ?? 0) - join(a[2] ?? 0, a[3] ?? 0));
        return 0;
    };

    const two = (value: number): string => String(value % 100).padStart(2, "0");
    const currentDate = (): string => {
        const now = new Date();
        return `${two(now.getMonth() + 1)}/${two(now.getDate())}/${two(now.getFullYear())}`;
    };
    const currentTime = (): string => {
        const now = new Date();
        return `${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`;
    };
    const stamp = (form: CrtText, text: () => string): ThunkImplementation => (ctx, mem, a) => {
        const buffer = (a[0] ?? 0) >>> 0;
        if (!buffer) return 0;
        return writeCrtText(ctx, mem, form, buffer, form.units(text())) ?? buffer;
    };
    const checkedStamp = (form: CrtText, text: () => string): ThunkImplementation => (ctx, mem, a) => {
        const buffer = (a[0] ?? 0) >>> 0, size = (a[1] ?? 0) >>> 0;
        if (!buffer || !size) { host.setErrno(EINVAL); return EINVAL; }
        const units = form.units(text());
        if (units.length >= size) {
            const fault = clearCrtText(ctx, mem, form, buffer);
            if (fault) return fault;
            host.setErrno(ERANGE);
            return ERANGE;
        }
        return writeCrtText(ctx, mem, form, buffer, units) ?? 0;
    };
    exports["_strdate"] = stamp(NARROW, currentDate);
    exports["_strtime"] = stamp(NARROW, currentTime);
    exports["_wstrdate"] = stamp(WIDE, currentDate);
    exports["_wstrtime"] = stamp(WIDE, currentTime);
    exports["_strdate_s"] = checkedStamp(NARROW, currentDate);
    exports["_strtime_s"] = checkedStamp(NARROW, currentTime);
    exports["_wstrdate_s"] = checkedStamp(WIDE, currentDate);
    exports["_wstrtime_s"] = checkedStamp(WIDE, currentTime);
}