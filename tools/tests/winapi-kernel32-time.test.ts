/**
 * The clocks and the forms of a time for both ABIs. The expected values are those of Windows 11.
 * https://learn.microsoft.com/en-us/windows/win32/sysinfo/time-functions
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { TimeService } from "../../src/worker/runtime/time";
import { guestRigs, type GuestRig } from "./helpers/both-abis";

type Fields = readonly number[];
const FROM_1601 = 11_644_473_600_000;
const NONE = 0xffffffff;

const fileTime = (...[year, month, day, hour, minute, second]: [number, number, number, number, number, number]) =>
    BigInt(Date.UTC(year, month - 1, day, hour, minute, second) + FROM_1601) * 10_000n;

describe.each(guestRigs())("time, %s", (abi, create) => {
    const clock = TimeService.getInstance(), hostZone = process.env.TZ;
    let rig: GuestRig, from: number, to: number;
    beforeEach(() => {
        rig = create();
        from = rig.data(16);
        to = rig.data(16);
    });
    afterEach(() => {
        clock.resetForGameSwitch();
        if (hostZone === undefined) delete process.env.TZ;
        else process.env.TZ = hostZone;
    });

    const words = (address: number, count: number) => Array.from({ length: count }, (_, i) => rig.memory.u16(address + i * 2));
    const setWords = (address: number, values: Fields) => { values.forEach((value, i) => rig.memory.data().setUint16(address + i * 2, value, true)); };
    const large = (address: number) => rig.memory.data().getBigUint64(address, true);
    const setLarge = (address: number, value: bigint) => { rig.memory.data().setBigUint64(address, value, true); };
    /** What a conversion returns: its result, or its error when it is FALSE. */
    const convert = <Result>(name: string, args: number[], result: () => Result): Result | { error: number } => {
        rig.kernel.setLastError(777);
        const done = rig.call(name, ...args), error = rig.lastError();
        expect(done === 1 ? error : 777).toBe(777);
        return done === 1 ? result() : { error };
    };

    const toFileTime = (...fields: number[]) => {
        setWords(from, fields);
        return convert("SystemTimeToFileTime", [from, to], () => large(to));
    };
    const toSystemTime = (ticks: bigint) => {
        setLarge(from, ticks);
        return convert("FileTimeToSystemTime", [from, to], () => words(to, 8));
    };

    test("SystemTimeToFileTime takes every time that exists from 1601 to 30827 and looks at no weekday", () => {
        expect(toFileTime(2020, 2, 9, 29, 1, 2, 3, 4)).toBe(132274117230040000n);
        expect(toFileTime(1601, 1, 0, 1, 0, 0, 0, 0)).toBe(0n);
        expect(toFileTime(30827, 12, 0, 31, 23, 59, 59, 999)).toBe(9223149887999990000n);
        for (const wrong of [
            [2021, 2, 0, 29, 1, 2, 3, 4], [1600, 12, 0, 31, 23, 59, 59, 999], [30828, 1, 0, 1, 0, 0, 0, 0], [2020, 0, 0, 1, 0, 0, 0, 0], [2020, 13, 0, 1, 0, 0, 0, 0],
            [2020, 1, 0, 0, 0, 0, 0, 0], [2020, 1, 0, 32, 0, 0, 0, 0], [2020, 1, 0, 1, 24, 0, 0, 0], [2020, 1, 0, 1, 0, 60, 0, 0], [2020, 1, 0, 1, 0, 0, 60, 0], [2020, 1, 0, 1, 0, 0, 0, 1000],
        ]) expect([wrong, toFileTime(...wrong)]).toEqual([wrong, { error: 87 }]);
    });

    test("FileTimeToSystemTime drops what is less than a millisecond", () => {
        expect(toSystemTime(0n)).toEqual([1601, 1, 1, 1, 0, 0, 0, 0]);
        expect(toSystemTime(9999n)).toEqual([1601, 1, 1, 1, 0, 0, 0, 0]);
        expect(toSystemTime(132274117230049999n)).toEqual([2020, 2, 6, 29, 1, 2, 3, 4]);
        expect(toSystemTime((1n << 63n) - 1n)).toEqual([30828, 9, 4, 14, 2, 48, 5, 477]);
        expect(toSystemTime(1n << 63n)).toEqual({ error: 87 });
    });

    test("CompareFileTime compares all 64 bits", () => {
        const compare = (one: bigint, other: bigint) => {
            setLarge(from, one);
            setLarge(to, other);
            return rig.call("CompareFileTime", from, to) | 0;
        };
        expect([compare(1n, 2n), compare(2n, 1n), compare(5n, 5n), compare(1n << 32n, 5n), compare(5n, 1n << 63n)]).toEqual([-1, 1, 0, 1, -1]);
    });

    test("a FILETIME moves by the difference of today, which can lead over either end", () => {
        process.env.TZ = "Asia/Tokyo";
        const hours = 9n * 36_000_000_000n, shift = (name: string, ticks: bigint) => {
            setLarge(from, ticks);
            return convert(name, [from, to], () => large(to));
        };
        expect(shift("FileTimeToLocalFileTime", 1n)).toBe(hours + 1n);
        expect(shift("LocalFileTimeToFileTime", hours + 1n)).toBe(1n);
        expect(shift("LocalFileTimeToFileTime", 0n)).toBe((1n << 64n) - hours);
        expect(shift("FileTimeToLocalFileTime", (1n << 64n) - 1n)).toBe(hours - 1n);
    });

    const toDos = (ticks: bigint) => {
        setLarge(from, ticks);
        return convert("FileTimeToDosDateTime", [from, to, to + 8], () => {
            const date = rig.memory.u16(to), time = rig.memory.u16(to + 8);
            return [(date >> 9) + 1980, date >> 5 & 15, date & 31, time >> 11, time >> 5 & 63, (time & 31) * 2];
        });
    };

    test("FileTimeToDosDateTime rounds up to two seconds and stays in the same time zone", () => {
        process.env.TZ = "Asia/Tokyo";
        expect(toDos(fileTime(2020, 1, 2, 3, 4, 4))).toEqual([2020, 1, 2, 3, 4, 4]);
        expect(toDos(fileTime(2020, 1, 2, 3, 4, 4) + 1n)).toEqual([2020, 1, 2, 3, 4, 6]);
        expect(toDos(fileTime(2020, 1, 2, 3, 4, 5))).toEqual([2020, 1, 2, 3, 4, 6]);
        expect(toDos(fileTime(2020, 12, 31, 23, 59, 59))).toEqual([2021, 1, 1, 0, 0, 0]);
        expect(toDos(fileTime(1979, 12, 31, 23, 59, 59))).toEqual([1980, 1, 1, 0, 0, 0]);
        expect(toDos(fileTime(2107, 12, 31, 23, 59, 58))).toEqual([2107, 12, 31, 23, 59, 58]);
        for (const ticks of [0n, fileTime(1979, 12, 31, 23, 59, 57), fileTime(2107, 12, 31, 23, 59, 59)]) expect(toDos(ticks)).toEqual({ error: 87 });
    });

    test("DosDateTimeToFileTime refuses what is no time", () => {
        process.env.TZ = "Asia/Tokyo";
        const fromDos = (date: number, time: number) => convert("DosDateTimeToFileTime", [date, time, to], () => large(to));
        const day = 40 << 9 | 1 << 5 | 2;
        expect(fromDos(day, 3 << 11 | 4 << 5 | 2)).toBe(fileTime(2020, 1, 2, 3, 4, 4));
        expect(fromDos(day | 0x70000, 0)).toBe(fileTime(2020, 1, 2, 0, 0, 0));
        expect(fromDos(127 << 9 | 12 << 5 | 31, 23 << 11 | 59 << 5 | 29)).toBe(fileTime(2107, 12, 31, 23, 59, 58));
        for (const [date, time] of [[0, 0], [40 << 9 | 2 << 5 | 30, 0], [40 << 9 | 13 << 5 | 1, 0], [day, 30], [day, 24 << 11], [day, 60 << 5]] as const) {
            expect(fromDos(date, time)).toEqual({ error: 87 });
        }
    });

    /** A TIME_ZONE_INFORMATION. */
    const zone = (bias: number, standardBias: number, daylightBias: number, standard: Fields = [], daylight: Fields = []) => {
        const at = rig.data(172), { memory } = rig;
        memory.setU32(at, bias);
        setWords(at + 68, standard);
        memory.setU32(at + 84, standardBias);
        setWords(at + 152, daylight);
        memory.setU32(at + 168, daylightBias);
        return at;
    };
    const change = (name: string, at: number, fields: Fields) => {
        setWords(from, [...fields, 0, 0, 0, 0].slice(0, 8));
        return convert(name, [at, from, to], () => words(to, 7));
    };
    const toLocal = (at: number, ...fields: number[]) => change("SystemTimeToTzSpecificLocalTime", at, fields);
    const toUtc = (at: number, ...fields: number[]) => change("TzSpecificLocalTimeToSystemTime", at, fields);

    test("a zone without dates has only its bias", () => {
        const fixed = zone(-90, 10, 20);
        expect(toLocal(fixed, 2020, 7, 0, 1)).toEqual([2020, 7, 3, 1, 1, 30, 0]);
        expect(toUtc(fixed, 2020, 7, 0, 1)).toEqual([2020, 6, 2, 30, 22, 30, 0]);
        expect(toLocal(zone(0, 0, -60, [], [0, 3, 0, 5, 1]), 2020, 7, 0, 1)).toEqual([2020, 7, 3, 1, 0, 0, 0]);
    });

    test("the clocks change by the dates of the zone", () => {
        const east = zone(300, 0, -60, [0, 11, 0, 1, 2], [0, 3, 0, 2, 2]);
        expect(toLocal(east, 2020, 3, 0, 8, 6, 59, 59)).toEqual([2020, 3, 0, 8, 1, 59, 59]);
        expect(toLocal(east, 2020, 3, 0, 8, 7)).toEqual([2020, 3, 0, 8, 3, 0, 0]);
        expect(toLocal(east, 2020, 11, 0, 1, 5, 59, 59)).toEqual([2020, 11, 0, 1, 1, 59, 59]);
        expect(toLocal(east, 2020, 11, 0, 1, 6)).toEqual([2020, 11, 0, 1, 1, 0, 0]);
        expect(toUtc(east, 2020, 3, 0, 8, 1, 59, 59)).toEqual([2020, 3, 0, 8, 6, 59, 59]);
        // An hour that no clock shows, and one that they show twice.
        expect(toUtc(east, 2020, 3, 0, 8, 2, 30)).toEqual([2020, 3, 0, 8, 6, 30, 0]);
        expect(toUtc(east, 2020, 11, 0, 1, 1)).toEqual([2020, 11, 0, 1, 5, 0, 0]);
        expect(toUtc(east, 2020, 11, 0, 1, 2)).toEqual([2020, 11, 0, 1, 7, 0, 0]);
    });

    test("in the south summer goes over the end of the year", () => {
        const sydney = zone(-600, 0, -60, [0, 4, 0, 1, 3], [0, 10, 0, 1, 2]);
        expect(toLocal(sydney, 2020, 1, 0, 15, 12)).toEqual([2020, 1, 3, 15, 23, 0, 0]);
        expect(toLocal(sydney, 2020, 7, 0, 15, 12)).toEqual([2020, 7, 3, 15, 22, 0, 0]);
        expect(toLocal(sydney, 2020, 4, 0, 4, 15, 59)).toEqual([2020, 4, 0, 5, 2, 59, 0]);
        expect(toLocal(sydney, 2020, 4, 0, 4, 16)).toEqual([2020, 4, 0, 5, 2, 0, 0]);
        expect(toUtc(sydney, 2020, 12, 0, 31, 23)).toEqual([2020, 12, 4, 31, 12, 0, 0]);
    });

    test("a date can be the last such day of a month, or one of a year", () => {
        const last = zone(0, 0, -60, [0, 10, 0, 5, 2], [0, 3, 0, 5, 1]);
        expect(toLocal(last, 2020, 3, 0, 29, 0, 59)).toEqual([2020, 3, 0, 29, 0, 59, 0]);
        expect(toLocal(last, 2020, 3, 0, 29, 1)).toEqual([2020, 3, 0, 29, 2, 0, 0]);
        const once = zone(0, 0, -60, [2020, 10, 0, 5, 2], [2020, 3, 0, 5, 1]);
        expect(toLocal(once, 2020, 7, 0, 1)).toEqual([2020, 7, 3, 1, 1, 0, 0]);
        expect(toLocal(once, 2021, 7, 0, 1)).toEqual([2021, 7, 4, 1, 0, 0, 0]);
    });

    test("no such time, no such date and nothing before 1601", () => {
        const wrong = zone(0, 0, -60, [0, 10, 0, 6, 2], [0, 3, 0, 5, 1]);
        expect(toLocal(wrong, 2020, 7, 0, 1)).toEqual({ error: 87 });
        expect(toUtc(wrong, 2020, 7, 0, 1)).toEqual({ error: 87 });
        expect(toLocal(0, 2020, 2, 0, 30)).toEqual({ error: 87 });
        expect(toLocal(zone(300, 0, 0), 1601, 1, 0, 1)).toEqual({ error: 87 });
        expect(toUtc(zone(300, 0, 0), 1601, 1, 0, 1)).toEqual([1601, 1, 1, 1, 5, 0, 0]);
    });

    test("without a zone the one of the host counts, as it was then", () => {
        process.env.TZ = "Europe/Moscow";
        expect(toLocal(0, 2020, 7, 0, 1)).toEqual([2020, 7, 3, 1, 3, 0, 0]);
        expect(toLocal(0, 2010, 7, 0, 1)).toEqual([2010, 7, 4, 1, 4, 0, 0]);
        expect(toUtc(0, 2010, 7, 0, 1)).toEqual([2010, 6, 3, 30, 20, 0, 0]);
    });

    test.each([
        ["Asia/Tokyo", -540, [], 0, [], [0, 0]],
        ["America/New_York", 300, [0, 11, 0, 1, 2, 0], -60, [0, 3, 0, 2, 2, 0], [1, 2]],
        ["Europe/London", 0, [0, 10, 0, 5, 2, 0], -60, [0, 3, 0, 5, 1, 0], [1, 2]],
        ["Australia/Sydney", -600, [0, 4, 0, 1, 3, 0], -60, [0, 10, 0, 1, 2, 0], [2, 1]],
    ] as const)("GetTimeZoneInformation tells the rules of %s", (name, bias, standard, daylightBias, daylight, seasons) => {
        process.env.TZ = name;
        const at = rig.data(172), date = (address: number) => words(address, 6);
        for (const [i, month] of [0, 6].entries()) {
            clock.setManualTime(0, Date.UTC(2024, month, 15));
            rig.memory.setU32(at + 4, NONE);
            expect(rig.call("GetTimeZoneInformation", at)).toBe(seasons[i]!);
            expect([rig.memory.i32(at), rig.memory.u32(at + 4), rig.memory.i32(at + 84), rig.memory.i32(at + 168)]).toEqual([bias, 0, 0, daylightBias]);
            expect([date(at + 68), date(at + 152)]).toEqual([standard, daylight].map(rule => rule.length ? [...rule] : [0, 0, 0, 0, 0, 0]));
        }
        // What it told gives the same answers as the host's own zone.
        for (let day = 1; day <= 366; ++day) {
            const date = new Date(Date.UTC(2024, 0, day)), noon = [2024, date.getUTCMonth() + 1, 0, date.getUTCDate(), 12];
            expect(toLocal(at, ...noon)).toEqual(toLocal(0, ...noon));
        }
    });

    test("the fourth such day of a month is not the last when there is a fifth", () => {
        process.env.TZ = "Asia/Jerusalem";
        clock.setManualTime(0, Date.UTC(2023, 6, 1));
        const at = rig.data(172);
        expect(rig.call("GetTimeZoneInformation", at)).toBe(2);
        expect([words(at + 68, 6), words(at + 152, 6)]).toEqual([[0, 10, 0, 5, 2, 0], [0, 3, 5, 4, 2, 0]]);
    });

    test("every clock shows the same instant", () => {
        process.env.TZ = "Asia/Tokyo";
        const unix = Date.UTC(2024, 1, 29, 23, 59, 58, 123);
        clock.setManualTime(1234.5, unix);
        rig.call("GetSystemTime", to);
        expect(words(to, 8)).toEqual([2024, 2, 4, 29, 23, 59, 58, 123]);
        rig.call("GetLocalTime", to);
        expect(words(to, 8)).toEqual([2024, 3, 5, 1, 8, 59, 58, 123]);
        for (const name of ["GetSystemTimeAsFileTime", "GetSystemTimePreciseAsFileTime"]) {
            rig.call(name, to);
            expect(large(to)).toBe(BigInt(unix + FROM_1601) * 10_000n);
        }
        expect(convert("QueryPerformanceCounter", [to], () => large(to))).toBe(1_234_500n);
        expect(convert("QueryPerformanceFrequency", [to], () => large(to))).toBe(1_000_000n);
        rig.call("SetLocalTime", from);
        rig.call("SetSystemTime", from);
        rig.call("GetSystemTime", to);
        expect(words(to, 1)).toEqual([2024]);
    });

    test("the ticks since the start take 64 bits, and GetTickCount has the lower half", () => {
        const ticks = 3 * 0x100000000 + 5;
        clock.setManualTime(ticks - TimeService.GUEST_BOOT_UPTIME_MS + 0.7, 0);
        expect(rig.call("GetTickCount")).toBe(5);
        const all = rig.pointer("GetTickCount64");
        const upper = abi === "i386" ? (System.getInstance().process as unknown as { v86: { cpu: { reg32: Int32Array } } }).v86.cpu.reg32[2]! : Math.floor(all / 0x100000000);
        expect([all >>> 0, upper]).toEqual([5, 3]);
    });

    test("an address where no memory is", () => {
        const bad = abi === "i386" ? 0x7ffffff0 : 8;
        for (const [name, ...args] of [
            ["SystemTimeToFileTime", from, bad], ["FileTimeToSystemTime", from, bad], ["FileTimeToLocalFileTime", from, bad],
            ["DosDateTimeToFileTime", 0x21, 0, bad], ["QueryPerformanceCounter", bad], ["SystemTimeToTzSpecificLocalTime", 0, from, bad],
        ] as [string, ...number[]][]) {
            setWords(from, [2020, 1, 0, 1, 0, 0, 0, 0]);
            if (abi === "AMD64") expect(() => rig.call(name, ...args)).toThrow("access violation");
            else expect([name, convert(name, args, () => 0)]).toEqual([name, { error: 998 }]);
        }
        if (abi === "i386") {
            expect(rig.call("GetTimeZoneInformation", bad)).toBe(NONE);
            expect(rig.call("GetSystemTime", bad)).toBe(0);
        }
    });
});
