import { describe, expect, test } from "bun:test";
import { msvcrtModule } from "../../src/worker/api/msvcrt.api";
import { crtForEachTest, OUT } from "./helpers/booted-crt";

const EINVAL = 22, ERANGE = 34;
const guest = crtForEachTest();
const { call, put, words, errno } = guest;
const bytes = (at: number, count: number): string => String.fromCharCode(...guest.mem.subarray(at, at + count));

describe("memcpy_s and memmove_s", () => {
    test("copy when the block fits, and count wide units in the wmem forms", () => {
        const from = put("abcdefgh");
        for (const name of ["memcpy_s", "memmove_s"]) expect([call(name, OUT, 4, from, 4), bytes(OUT, 5)]).toEqual([0, "abcdU"]);
        for (const name of ["wmemcpy_s", "wmemmove_s"]) expect([call(name, OUT, 3, from, 3), bytes(OUT, 7)]).toEqual([0, "abcdefU"]);
        const overlap = put("0123456789");
        expect([call("memmove_s", overlap + 2, 8, overlap, 8), bytes(overlap, 10)]).toEqual([0, "0101234567"]);
        expect(errno()).toBe(0);
    });

    test("a block that does not fit is ERANGE, and only memcpy_s clears the destination", () => {
        const from = put("abcdefgh");
        expect([call("memmove_s", OUT, 4, from, 5), errno(), bytes(OUT, 5)]).toEqual([ERANGE, ERANGE, "UUUUU"]);
        expect([call("memcpy_s", OUT, 4, from, 5), errno(), bytes(OUT, 5)]).toEqual([ERANGE, ERANGE, "\0\0\0\0U"]);
        expect([call("wmemcpy_s", OUT + 8, 2, from, 3), errno(), bytes(OUT + 8, 5)]).toEqual([ERANGE, ERANGE, "\0\0\0\0U"]);
    });

    test("a missing block is EINVAL unless nothing is to be copied", () => {
        const from = put("abcdefgh");
        for (const name of ["memcpy_s", "memmove_s"]) {
            expect([call(name, 0, 0, 0, 0), call(name, OUT, 4, 0, 0), errno()]).toEqual([0, 0, 0]);
            expect([call(name, 0, 4, from, 4), errno()]).toEqual([EINVAL, EINVAL]);
        }
        expect([call("memmove_s", OUT, 4, 0, 4), errno(), bytes(OUT, 4)]).toEqual([EINVAL, EINVAL, "UUUU"]);
        expect([call("memcpy_s", OUT, 4, 0, 4), errno(), bytes(OUT, 4)]).toEqual([EINVAL, EINVAL, "\0\0\0\0"]);
    });
});

test("the allocators of the runtime's own code", () => {
    const zeroed = call("_calloc_crt", 3, 4);
    expect(words(zeroed, 3)).toEqual([0, 0, 0]);
    expect(call("_calloc_crt", 0x10000, 0x10000)).toBe(0);
    expect(call("_realloc_crt", 0, 16)).not.toBe(0);
    expect(words(call("_recalloc_crt", 0, 2, 4), 2)).toEqual([0, 0]);
});

test("the names are declared with the argument count of the real export", () => {
    const declared = new Map(msvcrtModule.functions.map((f) => [f.name, f.params.length]));
    for (const [count, ...names] of [[4, "memcpy_s", "memmove_s", "wmemcpy_s", "wmemmove_s"], [2, "_calloc_crt", "_realloc_crt"], [3, "_recalloc_crt"],
        [1, "strerror", "_wcserror"], [3, "strerror_s", "_wcserror_s"], [0, "__sys_nerr", "__sys_errlist", "_getpid"]] as Array<[number, ...string[]]>) {
        for (const name of names) expect([name, declared.get(name)]).toEqual([name, count]);
    }
});
