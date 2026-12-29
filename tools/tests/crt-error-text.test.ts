import { describe, expect, test } from "bun:test";
import { crtForEachTest, OUT } from "./helpers/booted-crt";

const EINVAL = 22, UNKNOWN = "Unknown error";
const { call, put, text, wide, words, errno } = crtForEachTest();

describe("the text of an error number", () => {
    test("strerror and _wcserror return it in a buffer of their own", () => {
        const narrow = call("strerror", 2), wideText = call("_wcserror", 2);
        expect([text(narrow), wide(wideText)]).toEqual(["No such file or directory", "No such file or directory"]);
        expect([call("strerror", 34), call("_wcserror", 34)]).toEqual([narrow, wideText]);
        expect([text(narrow), wide(wideText)]).toEqual(["Result too large", "Result too large"]);
        for (const [number, want] of [[0, "No error"], [15, UNKNOWN], [42, "Illegal byte sequence"], [43, UNKNOWN], [80, UNKNOWN], [-1, UNKNOWN]] as const) {
            expect([number, text(call("strerror", number))]).toEqual([number, want]);
        }
    });

    test("the checked names cut a text that does not fit and touch nothing behind the buffer", () => {
        expect([call("strerror_s", OUT, 64, 13), text(OUT)]).toEqual([0, "Permission denied"]);
        expect([call("strerror_s", OUT + 0x40, 5, 13), text(OUT + 0x40), words(OUT + 0x48, 1)[0]]).toEqual([0, "Perm", 0x55555555]);
        expect([call("_wcserror_s", OUT + 0x80, 5, 13), wide(OUT + 0x80), words(OUT + 0x8c, 1)[0]]).toEqual([0, "Perm", 0x55555555]);
        expect(errno()).toBe(0);
        for (const [name, ...args] of [["strerror_s", 0, 8, 2], ["strerror_s", OUT, 0, 2], ["_wcserror_s", 0, 8, 2]] as const) {
            expect([call(name, ...args), errno()]).toEqual([EINVAL, EINVAL]);
        }
    });

    test("_strerror puts the caller's text in front of the text of errno", () => {
        call("_wcserror_s", 0, 0, 0);
        expect(text(call("_strerror", put("load")))).toBe("load: Invalid argument\n");
    });

    test("a program finds the same texts through __sys_errlist and __sys_nerr", () => {
        const [count] = words(call("__sys_nerr"), 1), list = words(call("__sys_errlist"), count! + 1);
        expect(count).toBe(43);
        expect(list.map((at) => text(at))).toEqual(list.map((_, i) => text(call("strerror", i))));
    });
});
