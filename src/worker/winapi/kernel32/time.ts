/** The clocks of the system, and the forms that a time can have. */
import { LogCategory, Logger } from "../../core/logger";
import { fileTimeNow } from "../../runtime/filesystem/file-time";
import { TimeService } from "../../runtime/time";
import { fail, setLarge, type Guest, type GuestMemory, type SharedExports } from "../guest";

const INVALID_PARAMETER = 87, NOACCESS = 998;

/** Milliseconds from 1601, where a FILETIME starts, to 1970, where a Date does. */
const TO_1970 = 11_644_473_600_000;
const MINUTE = 60_000, TICKS = 10_000n;

const FIRST_YEAR = 1601, LAST_YEAR = 30827;

/** The fields of a SYSTEMTIME are 16 bits each: year, month, day of the week, day, hour, minute, second, millisecond. */
const SYSTEM_TIME_SIZE = 16;

/** Milliseconds since 1970, NaN when no clock and calendar can show it. */
function timeOf(year: number, month: number, day: number, hour: number, minute: number, second: number, ms: number): number {
    if (year < FIRST_YEAR || year > LAST_YEAR || hour > 23 || minute > 59 || second > 59 || ms > 999) return NaN;
    const time = Date.UTC(year, month - 1, day, hour, minute, second, ms), date = new Date(time);
    // Date.UTC takes February 30 for a day in March.
    return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? time : NaN;
}

/** As timeOf. The day of the week does not count. */
function readSystemTime(memory: GuestMemory, address: number): number {
    const at = (field: number) => memory.u16(address + field * 2);
    return timeOf(at(0), at(1), at(3), at(4), at(5), at(6), at(7));
}

function writeSystemTime({ memory }: Guest, address: number, time: number): void {
    const date = new Date(time), data = memory.data();
    const fields = [
        date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDay(), date.getUTCDate(),
        date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds(),
    ];
    for (let i = 0; i < fields.length; ++i) data.setUint16(address + i * 2, fields[i]!, true);
}

const readFileTime = (memory: GuestMemory, address: number): bigint => BigInt(memory.u32(address + 4)) << 32n | BigInt(memory.u32(address));

/** The host's clock at `time`, as milliseconds since 1970 that a UTC clock would show then. */
const local = (time: number): number => time - new Date(time).getTimezoneOffset() * MINUTE;

const giveClock = (form: (time: number) => number) => (guest: Guest, to: number): number => {
    if (guest.memory.usable(to, SYSTEM_TIME_SIZE)) writeSystemTime(guest, to, form(TimeService.getInstance().nowUnixMs()));
    return 0;
};

function giveFileTime({ memory }: Guest, to: number): number {
    if (memory.usable(to, 8)) memory.data().setBigUint64(to, fileTimeNow(), true);
    return 0;
}

/** Hands the program the FILETIME of `time`. */
function answerFileTime(guest: Guest, to: number, time: number): number {
    if (Number.isNaN(time)) return fail(guest, INVALID_PARAMETER);
    if (!guest.memory.usable(to, 8)) return fail(guest, NOACCESS);
    guest.memory.data().setBigUint64(to, BigInt(time + TO_1970) * TICKS, true);
    return 1;
}

const systemTimeToFileTime = (guest: Guest, from: number, to: number): number => answerFileTime(guest, to, readSystemTime(guest.memory, from));

function fileTimeToSystemTime(guest: Guest, from: number, to: number): number {
    const ticks = readFileTime(guest.memory, from);
    if (ticks >> 63n) return fail(guest, INVALID_PARAMETER);
    if (!guest.memory.usable(to, SYSTEM_TIME_SIZE)) return fail(guest, NOACCESS);
    writeSystemTime(guest, to, Number(ticks / TICKS) - TO_1970);
    return 1;
}

/** With the difference between the clocks of today, also when it was another one at that time. */
const shiftFileTime = (direction: 1 | -1) => (guest: Guest, from: number, to: number): number => {
    const { memory } = guest, ticks = readFileTime(memory, from);
    if (!memory.usable(to, 8)) return fail(guest, NOACCESS);
    memory.data().setBigUint64(to, ticks + BigInt(direction * new Date().getTimezoneOffset() * MINUTE) * TICKS, true);
    return 1;
};

function compareFileTime({ memory }: Guest, one: number, other: number): number {
    return Math.sign(memory.u32(one + 4) - memory.u32(other + 4) || memory.u32(one) - memory.u32(other));
}

/** MS-DOS counts years from 1980 and seconds in twos. What lies between two of them is rounded up. */
function fileTimeToDosDateTime(guest: Guest, from: number, toDate: number, toTime: number): number {
    const { memory } = guest, twos = (readFileTime(memory, from) + 19_999_999n) / 20_000_000n;
    const date = new Date(Number(twos) * 2000 - TO_1970), year = date.getUTCFullYear() - 1980;
    if (!(year >= 0 && year < 128)) return fail(guest, INVALID_PARAMETER);
    if (!memory.usable(toDate, 2) || !memory.usable(toTime, 2)) return fail(guest, NOACCESS);
    const data = memory.data();
    data.setUint16(toDate, year << 9 | date.getUTCMonth() + 1 << 5 | date.getUTCDate(), true);
    data.setUint16(toTime, date.getUTCHours() << 11 | date.getUTCMinutes() << 5 | date.getUTCSeconds() >> 1, true);
    return 1;
}

const dosDateTimeToFileTime = (guest: Guest, date: number, time: number, to: number): number => answerFileTime(guest, to, timeOf(
    1980 + (date >> 9 & 127), date >> 5 & 15, date & 31, time >> 11 & 31, time >> 5 & 63, (time & 31) * 2, 0));

/**
 * TIME_ZONE_INFORMATION. A bias is what UTC is ahead of a clock, in minutes. The dates are SYSTEMTIMEs: when
 * the clocks change to the time that the date is named after.
 */
const ZONE = { bias: 0, standardDate: 68, standardBias: 84, daylightDate: 152, daylightBias: 168, size: 172 };

/** The day of the month that is the `count`th of its weekday, and the last one when there are not so many. */
function dayOf(year: number, month: number, weekday: number, count: number): number {
    const first = 1 + (weekday - new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 7) % 7;
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return Math.min(first + (count - 1) * 7, first + Math.floor((days - first) / 7) * 7);
}

/** When the clocks change by the date at `address`, shown by a clock that has not changed yet. NaN for no date. */
function changeOf(memory: GuestMemory, address: number, year: number): number {
    // With a year it is a date. Without, the day tells which one of the weekday in the month it is, and 5 is the last.
    if (memory.u16(address)) return readSystemTime(memory, address);
    const at = (field: number) => memory.u16(address + field * 2), month = at(1), count = at(3);
    return count < 1 || count > 5 ? NaN : timeOf(year, month, dayOf(year, month, at(2), count), at(4), at(5), at(6), at(7));
}

/** The bias of the zone at `zone` at `time`, which a UTC clock or one of the zone shows. NaN for a wrong zone. */
function biasOf(memory: GuestMemory, zone: number, time: number, utc: boolean): number {
    const bias = memory.i32(zone + ZONE.bias);
    if (!memory.u16(zone + ZONE.standardDate + 2) || !memory.u16(zone + ZONE.daylightDate + 2)) return bias;
    const standard = bias + memory.i32(zone + ZONE.standardBias), daylight = bias + memory.i32(zone + ZONE.daylightBias);
    const year = new Date(time).getUTCFullYear();
    let start = changeOf(memory, zone + ZONE.daylightDate, year), end = changeOf(memory, zone + ZONE.standardDate, year);
    if (Number.isNaN(start + end)) return NaN;
    if (utc) {
        start += standard * MINUTE;
        end += daylight * MINUTE;
    }
    // In the south, summer goes over the end of the year.
    return (start < end ? time >= start && time < end : time >= start || time < end) ? daylight : standard;
}

/** The bias of the host at `time`, which a UTC clock or its own shows. */
function hostBias(time: number, utc: boolean): number {
    const date = new Date(time);
    return (utc ? date : new Date(
        date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), 0,
    )).getTimezoneOffset();
}

const changeZone = (fromUtc: boolean) => (guest: Guest, zone: number, from: number, to: number): number => {
    const { memory } = guest, time = readSystemTime(memory, from);
    const bias = Number.isNaN(time) ? NaN : zone ? biasOf(memory, zone, time, fromUtc) : hostBias(time, fromUtc);
    const result = fromUtc ? time - bias * MINUTE : time + bias * MINUTE;
    if (!(result >= -TO_1970)) return fail(guest, INVALID_PARAMETER);
    if (!memory.usable(to, SYSTEM_TIME_SIZE)) return fail(guest, NOACCESS);
    writeSystemTime(guest, to, result);
    return 1;
};

const offsetAt = (time: number): number => new Date(time).getTimezoneOffset();

/** Writes the rule by which the clocks of the host leave the bias `from` in `year`. */
function giveChange(memory: GuestMemory, address: number, year: number, from: number): void {
    let month = 0;
    while (month < 11 && !(offsetAt(Date.UTC(year, month)) === from && offsetAt(Date.UTC(year, month + 1)) !== from)) ++month;
    let before = Date.UTC(year, month), after = Date.UTC(year, month + 1);
    while (after - before > MINUTE) {
        const middle = before + Math.floor((after - before) / (2 * MINUTE)) * MINUTE;
        if (offsetAt(middle) === from) before = middle;
        else after = middle;
    }
    const change = new Date(after - from * MINUTE), day = change.getUTCDate(), data = memory.data();
    const last = day + 7 > new Date(Date.UTC(year, change.getUTCMonth() + 1, 0)).getUTCDate();
    const fields = [0, change.getUTCMonth() + 1, change.getUTCDay(), last ? 5 : Math.ceil(day / 7), change.getUTCHours(), change.getUTCMinutes()];
    for (let i = 0; i < fields.length; ++i) data.setUint16(address + i * 2, fields[i]!, true);
}

/** TIME_ZONE_ID_UNKNOWN when the clocks do not change in this year, _STANDARD or _DAYLIGHT otherwise. The zone gets no names. */
function getTimeZoneInformation(guest: Guest, to: number): number {
    const { memory } = guest;
    if (!memory.usable(to, ZONE.size)) return fail(guest, NOACCESS, 0xffffffff);
    const now = TimeService.getInstance().nowUnixMs(), year = new Date(now).getFullYear();
    const offsets = Array.from({ length: 12 }, (_, month) => offsetAt(Date.UTC(year, month)));
    const standard = Math.max(...offsets), daylight = Math.min(...offsets);
    for (let at = 0; at < ZONE.size; at += 4) memory.setU32(to + at, 0);
    memory.setU32(to + ZONE.bias, standard);
    if (standard === daylight) return 0;
    memory.setU32(to + ZONE.daylightBias, daylight - standard);
    giveChange(memory, to + ZONE.daylightDate, year, standard);
    giveChange(memory, to + ZONE.standardDate, year, daylight);
    return offsetAt(now) === standard ? 1 : 2;
}

/** The clock belongs to the host. */
const setClock = (name: string) => (): number => {
    Logger.warn(LogCategory.KERNEL32, `${name}: ignored`);
    return 1;
};

const giveLarge = (value: () => number) => (guest: Guest, to: number): number => {
    if (!guest.memory.usable(to, 8)) return fail(guest, NOACCESS);
    setLarge(guest.memory, to, value());
    return 1;
};

const upTime = (): number => Math.floor(TimeService.getInstance().guestTickMs());

export const getTickCount = (): number => upTime() >>> 0;

export const TIME_EXPORTS: SharedExports = {
    GetSystemTime: ["p:u", giveClock(time => time)], GetLocalTime: ["p:u", giveClock(local)],
    SetSystemTime: ["p:u", setClock("SetSystemTime")], SetLocalTime: ["p:u", setClock("SetLocalTime")],
    GetSystemTimeAsFileTime: ["p:u", giveFileTime], GetSystemTimePreciseAsFileTime: ["p:u", giveFileTime],
    SystemTimeToFileTime: ["pp:u", systemTimeToFileTime], FileTimeToSystemTime: ["pp:u", fileTimeToSystemTime],
    FileTimeToLocalFileTime: ["pp:u", shiftFileTime(-1)], LocalFileTimeToFileTime: ["pp:u", shiftFileTime(1)],
    CompareFileTime: ["pp:i", compareFileTime],
    FileTimeToDosDateTime: ["ppp:u", fileTimeToDosDateTime], DosDateTimeToFileTime: ["uup:u", dosDateTimeToFileTime],
    GetTimeZoneInformation: ["p:u", getTimeZoneInformation],
    SystemTimeToTzSpecificLocalTime: ["ppp:u", changeZone(true)], TzSpecificLocalTimeToSystemTime: ["ppp:u", changeZone(false)],
    GetTickCount: [":u", getTickCount], GetTickCount64: [":q", upTime],
    QueryPerformanceCounter: ["p:u", giveLarge(() => TimeService.getInstance().nowMicros())],
    QueryPerformanceFrequency: ["p:u", giveLarge(() => 1_000_000)],
};
