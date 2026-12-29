import { afterEach, describe, expect, test } from "bun:test";
import { msvcrtModule } from "../../src/worker/api/msvcrt.api";
import { crtForEachTest, OUT } from "./helpers/booted-crt";

const EINVAL = 22, ERANGE = 34;
const guest = crtForEachTest([["TZ", "XST5XDT"]]);
const { call, put, putWide, putWords, text, wide, words, errno, edx } = guest;

/** 2024-02-29 13:05:09 UTC, a Thursday, the 60th day of the year. */
const LEAP_DAY = 1709211909, LEAP_DAY_TM = [9, 5, 13, 29, 1, 124, 4, 59, 0];
const time64 = (seconds: number): number => putWords(seconds | 0, Math.floor(seconds / 0x100000000));
const UNSET = new Array(9).fill(-1);

const zone = process.env.TZ;
afterEach(() => { process.env.TZ = zone ?? "UTC"; });

describe("struct tm from a time_t", () => {
    test("the 32-bit and the 64-bit names return the same fields", () => {
        process.env.TZ = "UTC";
        for (const [name, time] of [["gmtime", putWords(LEAP_DAY)], ["_gmtime32", putWords(LEAP_DAY)], ["_gmtime64", time64(LEAP_DAY)],
            ["localtime", putWords(LEAP_DAY)], ["_localtime32", putWords(LEAP_DAY)], ["_localtime64", time64(LEAP_DAY)]] as const) {
            expect({ name, tm: words(call(name, time), 9) }).toEqual({ name, tm: LEAP_DAY_TM });
        }
        expect(errno()).toBe(0);
    });

    test("the checked names fill the caller's struct and return 0", () => {
        process.env.TZ = "UTC";
        for (const [name, time] of [["_gmtime32_s", putWords(LEAP_DAY)], ["_gmtime64_s", time64(LEAP_DAY)],
            ["_localtime32_s", putWords(LEAP_DAY)], ["_localtime64_s", time64(LEAP_DAY)]] as const) {
            guest.mem.fill(0x55, OUT, OUT + 40);
            expect({ name, error: call(name, OUT, time), tm: words(OUT, 10) }).toEqual({ name, error: 0, tm: [...LEAP_DAY_TM, 0x55555555] });
        }
    });

    test("a time the CRT refuses: NULL and EINVAL, or -1 in every field", () => {
        const [last, past] = [32535215999, 32535216000];
        expect(words(call("_gmtime64", time64(last)), 6)).toEqual([59, 59, 23, 31, 11, 1100]);
        for (const [name, time] of [["_gmtime64", time64(past)], ["_gmtime64", time64(-1)], ["_localtime64", 0], ["gmtime", putWords(-1)], ["localtime", 0]] as const) {
            expect([name, call(name, time), errno()]).toEqual([name, 0, EINVAL]);
        }
        for (const time of [0, time64(-1), time64(past)]) {
            guest.mem.fill(0x55, OUT, OUT + 40);
            expect([call("_gmtime64_s", OUT, time), errno(), words(OUT, 9)]).toEqual([EINVAL, EINVAL, UNSET]);
        }
        expect([call("_localtime64_s", 0, time64(LEAP_DAY)), errno()]).toEqual([EINVAL, EINVAL]);
    });

    test("the day of the year does not lose the hour of daylight saving time", () => {
        process.env.TZ = "America/New_York";
        const firstOfJuly = Date.UTC(2024, 6, 1, 4, 30) / 1000;
        expect(words(call("_localtime64", time64(firstOfJuly)), 9)).toEqual([0, 30, 0, 1, 6, 124, 1, 182, 0]);
    });
});

describe("a time_t from a struct tm", () => {
    test("fields outside their ranges carry over, and the struct gets the real date", () => {
        process.env.TZ = "UTC";
        for (const name of ["mktime", "_mktime32", "_mktime64", "_mkgmtime", "_mkgmtime32", "_mkgmtime64"]) {
            const tm = putWords(9, 5, 13, 60, 0, 124, -1, -1, -1); // the 60th of January
            expect([name, call(name, tm), words(tm, 9)]).toEqual([name, LEAP_DAY, LEAP_DAY_TM]);
        }
        const back = putWords(9, 5, 13, -1, 2, 124, 0, 0, 0); // two days before the first of March
        expect(call("mktime", back)).toBe(Date.UTC(2024, 1, 28, 13, 5, 9) / 1000);
        expect(words(back, 9)).toEqual([9, 5, 13, 28, 1, 124, 3, 58, 0]);
    });

    test("a time out of range is -1 and leaves the struct alone", () => {
        for (const [name, year] of [["mktime", 60], ["mktime", 138], ["_mktime64", 60], ["_mktime64", 1200], ["_mkgmtime", 139]] as const) {
            const tm = putWords(0, 0, 0, 20, 0, year, 7, 7, 7);
            expect([name, year, call(name, tm) | 0, errno(), words(tm, 9)]).toEqual([name, year, -1, EINVAL, [0, 0, 0, 20, 0, year, 7, 7, 7]]);
        }
        expect([call("_mktime64", 0) | 0, edx(), errno()]).toEqual([-1, -1, EINVAL]);
        const later = putWords(0, 0, 0, 20, 0, 139, 0, 0, 0);
        process.env.TZ = "UTC";
        expect(call("_mktime64", later) + edx() * 0x100000000).toBe(Date.UTC(2039, 0, 20) / 1000);
    });
});

describe("a time as text", () => {
    const TEXT = "Thu Feb 29 13:05:09 2024\n";

    test("ctime and asctime share one static text, the wide ones another", () => {
        process.env.TZ = "UTC";
        const narrow = call("ctime", putWords(LEAP_DAY));
        expect(text(narrow)).toBe(TEXT);
        const tm = call("_localtime64", time64(LEAP_DAY + 1));
        expect([call("asctime", tm), text(narrow)]).toEqual([narrow, TEXT.replace("09", "10")]);
        for (const [name, time] of [["_ctime32", putWords(LEAP_DAY)], ["_ctime64", time64(LEAP_DAY)]] as const) {
            expect([name, call(name, time), text(narrow)]).toEqual([name, narrow, TEXT]);
        }
        for (const [name, source] of [["_wctime", putWords(LEAP_DAY)], ["_wctime32", putWords(LEAP_DAY)], ["_wctime64", time64(LEAP_DAY)], ["_wasctime", putWords(...LEAP_DAY_TM)]] as const) {
            const at = call(name, source);
            expect([name, at === narrow, wide(at)]).toEqual([name, false, TEXT]);
        }
        expect([call("ctime", putWords(-1)), errno()]).toEqual([0, EINVAL]);
        expect([call("asctime", 0), errno()]).toEqual([0, EINVAL]);
    });

    test("the checked names need 26 characters and a date of the calendar", () => {
        process.env.TZ = "UTC";
        const tm = putWords(...LEAP_DAY_TM);
        for (const [name, source, read] of [["asctime_s", tm, text], ["_ctime32_s", putWords(LEAP_DAY), text], ["_ctime64_s", time64(LEAP_DAY), text],
            ["_wasctime_s", tm, wide], ["_wctime32_s", putWords(LEAP_DAY), wide], ["_wctime64_s", time64(LEAP_DAY), wide]] as const) {
            expect([name, call(name, OUT, 26, source), read(OUT)]).toEqual([name, 0, TEXT]);
            expect([name, call(name, OUT, 25, source), read(OUT), errno()]).toEqual([name, EINVAL, "", EINVAL]);
            guest.mem.fill(0x55, OUT, OUT + 8);
            expect([name, call(name, OUT, 26, 0), read(OUT), errno()]).toEqual([name, EINVAL, "", EINVAL]);
            guest.mem.fill(0x55, OUT, OUT + 8);
            expect([name, call(name, OUT, 0, source), guest.mem[OUT], errno()]).toEqual([name, EINVAL, 0x55, EINVAL]);
        }
        const thirtieth = putWords(9, 5, 13, 30, 1, 124, 4, 59, 0);
        expect([call("asctime_s", OUT, 26, thirtieth), errno()]).toEqual([EINVAL, EINVAL]);
    });

    test("wcsftime formats wide text and counts characters", () => {
        const tm = putWords(...LEAP_DAY_TM);
        expect([call("wcsftime", OUT, 32, putWide("%Y-%m-%d \u0416 %A"), tm), wide(OUT)]).toEqual([21, "2024-02-29 \u0416 Thursday"]);
        expect([call("wcsftime", OUT, 4, putWide("%Y"), tm), wide(OUT), errno()]).toEqual([0, "", ERANGE]);
        expect([call("_wcsftime_l", OUT, 5, putWide("%Y"), tm, 0), wide(OUT)]).toEqual([4, "2024"]);
        expect([call("_strftime_l", OUT, 5, put("%Y"), tm, 0), text(OUT)]).toEqual([4, "2024"]);
        expect([call("wcsftime", OUT, 8, putWide("%Q"), tm), wide(OUT), errno()]).toEqual([0, "", EINVAL]);
    });
});

describe("the time zone", () => {
    test("the variables by their functions and by checked copies", () => {
        expect(["__timezone", "__daylight", "__dstbias"].map((name) => words(call(name), 1)[0])).toEqual([5 * 3600, 1, -3600]);
        for (const name of ["timezone", "daylight", "dstbias"]) {
            expect([name, call(`_get_${name}`, OUT), words(OUT, 1)]).toEqual([name, 0, words(call(`__p__${name}`), 1)]);
        }
        expect([call("_get_timezone", 0), errno()]).toEqual([EINVAL, EINVAL]);
        expect(words(call("__tzname"), 2).map(text)).toEqual(["XST", "XDT"]);
        expect(call("__p__tzname")).toBe(call("__tzname"));
    });

    test("_get_tzname counts without a buffer and refuses one that is too small", () => {
        const needed = OUT + 0x40;
        expect([call("_get_tzname", needed, 0, 0, 1), words(needed, 1)]).toEqual([0, [4]]);
        expect([call("_get_tzname", needed, OUT, 4, 1), text(OUT)]).toEqual([0, "XDT"]);
        expect([call("_get_tzname", needed, OUT, 3, 0), text(OUT)]).toEqual([ERANGE, ""]);
        expect([call("_get_tzname", needed, OUT, 4, 2), errno()]).toEqual([EINVAL, EINVAL]);
        expect([call("_get_tzname", needed, 0, 4, 0), errno()]).toEqual([EINVAL, EINVAL]);
        expect([call("_get_tzname", 0, OUT, 4, 0), errno()]).toEqual([EINVAL, EINVAL]);
    });
});

test("_time64 stores 64 bits and returns them", () => {
    const now = Math.floor(Date.now() / 1000), low = call("_time64", OUT);
    expect(low).toBeGreaterThanOrEqual(now);
    expect([words(OUT, 3), edx()]).toEqual([[low, 0, 0x55555555], 0]);
    expect(call("_time32", 0)).toBeGreaterThanOrEqual(low);
});

test("every name has a descriptor with the slots of its arguments", () => {
    const slots = new Map(msvcrtModule.functions.map((f) => [f.name, f.params.length]));
    const declared = {
        0: ["__timezone", "__daylight", "__dstbias", "__tzname", "__p__timezone", "__p__daylight", "__p__dstbias", "__p__tzname"],
        1: ["_time32", "_time64", "_gmtime32", "_gmtime64", "_localtime32", "_localtime64", "_mktime32", "_mktime64", "_mkgmtime32", "_mkgmtime64", "_ctime32", "_ctime64",
            "_wctime", "_wctime32", "_wctime64", "asctime", "_wasctime", "_get_timezone", "_get_daylight", "_get_dstbias"],
        2: ["_gmtime32_s", "_gmtime64_s", "_localtime32_s", "_localtime64_s", "_difftime32"],
        3: ["asctime_s", "_wasctime_s", "_ctime32_s", "_ctime64_s", "_wctime32_s", "_wctime64_s"],
        4: ["strftime", "wcsftime", "_get_tzname"],
        5: ["_strftime_l", "_wcsftime_l"],
    };
    for (const [count, names] of Object.entries(declared)) for (const name of names) {
        expect([name, slots.get(name), typeof guest.crt.exports[name]]).toEqual([name, Number(count), "function"]);
    }
});
