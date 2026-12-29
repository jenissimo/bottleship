import { describe, expect, test } from "bun:test";
import { msvcrtModule } from "../../src/worker/api/msvcrt.api";
import { crtForEachTest, OUT } from "./helpers/booted-crt";
import { crtDispatchFixture } from "./helpers/crt-dispatch-fixture";

const EINVAL = 22, NOT_COMPARED = 0x7fffffff;
const guest = crtForEachTest();
const { call, put, putWide, putWords, text, wide, words, errno } = guest;

/** Runs a check for the narrow and the wide function of a pair. */
const both = (narrowName: string, wideName: string, check: (name: string, place: (s: string) => number, read: (at: number) => string, unit: 1 | 2) => void): void => {
    check(narrowName, put, text, 1);
    check(wideName, putWide, wide, 2);
};

describe("spans", () => {
    test("strspn, strcspn and strpbrk and their wide forms", () => {
        both("strspn", "wcsspn", (name, place) => {
            expect([call(name, place("abcabx"), place("cba")), call(name, place("abc"), place("cba")), call(name, place("abc"), place(""))]).toEqual([5, 3, 0]);
        });
        both("strcspn", "wcscspn", (name, place) => {
            expect([call(name, place("path\\file"), place("/\\")), call(name, place("file"), place("/\\")), call(name, place("file"), place(""))]).toEqual([4, 4, 4]);
        });
        both("strpbrk", "wcspbrk", (name, place, read) => {
            expect(read(call(name, place("path\\file"), place("/\\")))).toBe("\\file");
            expect([call(name, place("file"), place("/\\")), call(name, place("file"), place(""))]).toEqual([0, 0]);
        });
    });

    test("bytes above 0x7f are compared as stored", () => {
        expect([call("strcspn", put("ab\xe9"), put("\xe9")), call("strspn", put("\x81\x82x"), put("\x82\x81"))]).toEqual([2, 2]);
        expect(call("wcscspn", putWide("ab\u0141"), putWide("A"))).toBe(3);
    });
});

describe("tokens", () => {
    test("strtok and wcstok go on in the text of the first call, each in its own", () => {
        const narrow = put(",,one,two;"), wideText = putWide("eins zwei");
        expect(text(call("strtok", narrow, put(",;")))).toBe("one");
        expect(wide(call("wcstok", wideText, putWide(" ")))).toBe("eins");
        expect(text(call("strtok", 0, put(";,")))).toBe("two");
        expect(wide(call("wcstok", 0, putWide(" ")))).toBe("zwei");
        expect([call("strtok", 0, put(",")), call("wcstok", 0, putWide(" ")), call("strtok", 0, put(","))]).toEqual([0, 0, 0]);
    });

    test("the checked names keep the rest in the caller's variable, at the terminator after the last token", () => {
        for (const [name, place, read, unit] of [["strtok_s", put, text, 1], ["_mbstok_s", put, text, 1], ["wcstok_s", putWide, wide, 2]] as const) {
            const at = place("a b"), rest = putWords(0);
            expect([read(call(name, at, place(" "), rest)), words(rest, 1)[0]]).toEqual(["a", at + 2 * unit]);
            expect([read(call(name, 0, place(" "), rest)), words(rest, 1)[0]]).toEqual(["b", at + 3 * unit]);
            expect([call(name, 0, place(" "), rest), errno()]).toEqual([0, 0]);
            expect([call(name, at, 0, rest), errno(), call(name, at, place(" "), 0), errno(), call(name, 0, place(" "), putWords(0)), errno()])
                .toEqual([0, EINVAL, 0, EINVAL, 0, EINVAL]);
        }
    });
});

describe("the order of text", () => {
    test("strcoll, its case-blind and counted forms", () => {
        both("strcoll", "wcscoll", (name, place) => {
            expect([call(name, place("abc"), place("abd")), call(name, place("b"), place("abd")), call(name, place("abc"), place("abc"))]).toEqual([-1, 1, 0]);
        });
        both("_stricoll", "_wcsicoll", (name, place) => {
            expect([call(name, place("ABC"), place("abc")), call(name, place("Zz"), place("a")), call(name, place("_"), place("A"))]).toEqual([0, 1, -1]);
        });
        both("_strnicoll", "_wcsnicoll", (name, place) => {
            expect([call(name, place("ABCx"), place("abcy"), 3), call(name, place("ABCx"), place("abcy"), 4), call(name, place("a"), place("b"), 0)]).toEqual([0, -1, 0]);
        });
        expect([call("_strncoll", put("ABC"), put("abc"), 3), call("_mbscoll", put("a"), put("b")), call("_mbsicoll", put("A"), put("a"))]).toEqual([-1, -1, 0]);
        // Unsigned bytes, as in strcmp
        expect(call("strcoll", put("\xe4"), put("z"))).toBe(1);
        for (const name of ["strcoll", "_wcsicoll"]) expect([call(name, 0, put("a")), errno()]).toEqual([NOT_COMPARED, EINVAL]);
    });

    test("strxfrm copies the text and returns its length whether it fits or not", () => {
        both("strxfrm", "wcsxfrm", (name, place, read, unit) => {
            guest.mem.fill(0x55, OUT, OUT + 16);
            expect([call(name, OUT, place("abc"), 4), read(OUT), call(name, 0, place("abcdef"), 0)]).toEqual([3, "abc", 6]);
            guest.mem.fill(0x55, OUT, OUT + 16);
            expect([call(name, OUT, place("abc"), 2), guest.mem[OUT + 2 * unit]]).toEqual([3, 0x55]);
            expect([call(name, 0, place("abc"), 4), errno()]).toEqual([NOT_COMPARED, EINVAL]);
        });
    });
});

describe("changing text in place", () => {
    test("_strset, _strnset and _strrev and their wide forms", () => {
        both("_strset", "_wcsset", (name, place, read) => { const at = place("abc"); expect([call(name, at, 0x2a), read(at)]).toEqual([at, "***"]); });
        both("_strnset", "_wcsnset", (name, place, read) => {
            const at = place("abcd");
            expect([call(name, at, 0x2a, 2), read(at)]).toEqual([at, "**cd"]);
            expect([call(name, at, 0x2d, 99), read(at)]).toEqual([at, "----"]);
            expect([call(name, 0, 0x2a, 2), errno()]).toEqual([0, EINVAL]);
        });
        both("_strrev", "_wcsrev", (name, place, read) => { const at = place("abcd"); expect([call(name, at), read(at)]).toEqual([at, "dcba"]); });
    });

    test("strnlen and wcsnlen look at no more than the limit", () => {
        both("strnlen", "wcsnlen", (name, place) => {
            expect([call(name, place("abcd"), 10), call(name, place("abcd"), 2), call(name, place("abcd"), 0)]).toEqual([4, 2, 0]);
        });
    });

    test("a text that cannot be read or written is an access violation of the program", () => {
        for (const access of ["r", "w"] as const) {
            const f = crtDispatchFixture("_strset"), at = 0x20000;
            try {
                f.mem.set([0x61, 0x62, 0x63, 0], at);
                if (access === "r") f.denyRead(at); else f.deny(at);
                f.call([at, 0x2a]);
                f.expectFault(at, access);
                expect(f.mem[at]).toBe(0x61);
            } finally {
                f.restore();
            }
        }
    });
});

test("the names are declared with the argument count of the real export", () => {
    const declared = new Map(msvcrtModule.functions.map((f) => [f.name, f.params.length]));
    for (const [count, names] of [
        [1, "_strrev _wcsrev btowc wctob iswprint iswxdigit iswascii __isascii _mbsnextc _ismbcalnum"],
        [2, "wcscspn wcsspn wcspbrk wcstok strnlen wcscoll _stricoll _mbscoll _mbsicoll mblen _mbscpy _mbslwr_s"],
        [3, "strtok_s wcstok_s _mbstok_s _strnset strxfrm wcsxfrm _strnicoll"],
        [4, "_mbsnbcpy_s _mbsncpy_s"], [5, "mbstowcs_s wcstombs_s"],
    ] as const) for (const name of names.split(" ")) expect([name, declared.get(name), typeof guest.crt.exports[name]]).toEqual([name, count, "function"]);
});
