import { describe, expect, test } from "bun:test";
import { crtForEachTest, OUT } from "./helpers/booted-crt";

const EINVAL = 22, ERANGE = 34, EILSEQ = 42, STRUNCATE = 80, TRUNCATE = -1;
const guest = crtForEachTest();
const { call, put, putWide, putWords, text, wide, words, errno } = guest;
const units = (at: number, count: number): number[] => Array.from(new Uint16Array(guest.mem.slice(at, at + count * 2).buffer));

describe("mbstowcs and wcstombs", () => {
    test("return the length and store the terminator only if there is room", () => {
        expect([call("mbstowcs", OUT, put("abc"), 8), wide(OUT)]).toEqual([3, "abc"]);
        guest.mem.fill(0x55, OUT, OUT + 16);
        expect([call("mbstowcs", OUT, put("abc"), 3), units(OUT, 4)]).toEqual([3, [0x61, 0x62, 0x63, 0x5555]]);
        guest.mem.fill(0x55, OUT, OUT + 16);
        expect([call("wcstombs", OUT, putWide("abc"), 3), words(OUT, 1)]).toEqual([3, [0x55636261]]);
        expect([call("wcstombs", OUT, putWide("abc"), 4), text(OUT)]).toEqual([3, "abc"]);
        expect([call("mbstowcs", 0, put("abcd"), 0), call("wcstombs", 0, putWide("abcd"), 0)]).toEqual([4, 4]);
        guest.mem.fill(0x55, OUT, OUT + 4);
        expect([call("mbstowcs", OUT, put("abc"), 0), words(OUT, 1)]).toEqual([0, [0x55555555]]);
    });

    test("the C locale keeps the number of a byte and has no byte for a character above 0xff", () => {
        expect([call("mbstowcs", OUT, put("\x80\xe9"), 8), units(OUT, 3)]).toEqual([2, [0x80, 0xe9, 0]]);
        expect([call("wcstombs", OUT, putWide("\x80\xe9"), 8), text(OUT)]).toEqual([2, "\x80\xe9"]);
        expect([call("wcstombs", OUT, putWide("a\u20ac"), 8), errno()]).toEqual([-1, EILSEQ]);
        expect([call("wctomb", OUT, 0x20ac), errno(), call("wctomb", OUT, 0xe9), guest.mem[OUT]]).toEqual([-1, EILSEQ, 1, 0xe9]);
        expect([call("btowc", 0xe9), call("btowc", -1), call("wctob", 0xe9), call("wctob", 0x20ac), call("wctob", 0xffff)]).toEqual([0xe9, 0xffff, 0xe9, -1, -1]);
    });

    test("another locale converts through the code page", () => {
        guest.crt.currentLocale = "English_United States.1252";
        expect([call("mbstowcs", OUT, put("\x80"), 8), units(OUT, 2)]).toEqual([1, [0x20ac, 0]]);
        expect([call("wcstombs", OUT, putWide("\u20ac"), 8), text(OUT)]).toEqual([1, "\x80"]);
        expect([call("wcstombs", OUT, putWide("\u0416"), 8), errno()]).toEqual([-1, EILSEQ]);
        expect([call("mbtowc", OUT, put("\x80"), 1), units(OUT, 1)]).toEqual([1, [0x20ac]]);
    });
});

describe("the checked forms", () => {
    for (const [name, place, read] of [["mbstowcs_s", put, wide], ["wcstombs_s", putWide, text]] as const) {
        test(name, () => {
            const length = putWords(-1);
            const run = (...args: [number, number, number, number]) => ({ error: call(name, length, ...args), length: words(length, 1)[0], errno: errno() });
            expect([run(OUT, 8, place("abc"), TRUNCATE), read(OUT)]).toEqual([{ error: 0, length: 4, errno: 0 }, "abc"]);
            expect([run(OUT, 8, place("abcdef"), 2), read(OUT)]).toEqual([{ error: 0, length: 3, errno: 0 }, "ab"]);
            expect([run(OUT, 3, place("abcdef"), TRUNCATE), read(OUT)]).toEqual([{ error: STRUNCATE, length: 3, errno: 0 }, "ab"]);
            expect([run(OUT, 3, place("abcdef"), 3), read(OUT)]).toEqual([{ error: ERANGE, length: 0, errno: ERANGE }, ""]);
            expect(run(0, 0, place("abcdef"), 2)).toEqual({ error: 0, length: 7, errno: 0 });
            expect(run(OUT, 0, place("abc"), 2)).toEqual({ error: EINVAL, length: 0, errno: EINVAL });
            expect([run(OUT, 8, 0, 2), read(OUT)]).toEqual([{ error: EINVAL, length: 0, errno: EINVAL }, ""]);
            expect([call(name, 0, OUT, 8, place("x"), 1), read(OUT)]).toEqual([0, "x"]);
        });
    }

    test("a character without a byte leaves an empty text", () => {
        expect([call("wcstombs_s", 0, OUT, 8, putWide("a\u20ac"), TRUNCATE), errno(), text(OUT)]).toEqual([EILSEQ, EILSEQ, ""]);
    });
});

describe("the class of a character", () => {
    test("wide characters above 0xff have classes too, in every locale", () => {
        const classes = (unit: number): string => ["alpha", "upper", "lower", "digit", "xdigit", "space", "punct", "alnum", "print", "graph", "cntrl"]
            .filter((name) => call(`isw${name}`, unit) !== 0).join(" ");
        expect(classes(0x41)).toBe("alpha upper xdigit alnum print graph");
        expect(classes(0x416)).toContain("alpha");
        expect([classes(0x20), classes(0xa0), classes(0x85), classes(0xd7), classes(0xffff)]).toEqual(["space print", "space print", "cntrl", "punct print graph", ""]);
        // GetStringTypeW calls these letters.
        expect([classes(0xaa), classes(0xb5), classes(0xe9)]).toEqual(["punct print graph", "punct print graph", "alpha lower alnum print graph"]);
        expect([call("iswspace", 0x4120), call("iswctype", 0x4120, 8), call("iswctype", 0x20, 8)]).toEqual([0, 0, 8]);
        expect([call("iswascii", 0x7f), call("iswascii", 0x80), call("__isascii", 0x7f), call("__isascii", -1)]).toEqual([1, 0, 1, 0]);
    });

    test("multibyte names on a single-byte code page", () => {
        expect(["alnum", "lower", "upper", "print", "digit"].map((name) => call(`_ismbc${name}`, 0x61) !== 0)).toEqual([true, true, false, true, false]);
        const at = put("ab");
        expect([call("_mbsnextc", at), call("_mbscpy", OUT, at), call("_mbscat", OUT, at), text(OUT)]).toEqual([0x61, OUT, OUT, "abab"]);
        expect([call("_mbsupr_s", at, 3), text(at), call("_mbslwr_s", at, 3), text(at)]).toEqual([0, "AB", 0, "ab"]);
        expect([call("_mbsnbcpy_s", OUT, 8, put("xyz"), 2), text(OUT), call("_mbsncpy_s", OUT, 2, put("xyz"), 3), errno()]).toEqual([0, "xy", ERANGE, ERANGE]);
    });
});
