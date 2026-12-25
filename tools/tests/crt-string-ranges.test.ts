/** How far the CRT's string functions read and write: whole pages under one check, the exact fault address, the *_s copies. */
import { afterEach, describe, expect, test } from "bun:test";
import { crtDispatchFixture } from "./helpers/crt-dispatch-fixture";

const EINVAL = 22, ERANGE = 34, DST = 0x20000, SRC = 0x24000, END = 0x30000;
let fixture: ReturnType<typeof crtDispatchFixture> | null = null;
afterEach(() => { fixture?.restore(); fixture = null; });
const open = (name: string) => fixture = crtDispatchFixture(name);
const put = (mem: Uint8Array, at: number, text: string, end = true) => {
    const bytes = new TextEncoder().encode(text);
    mem.set(bytes, at);
    if (end) mem[at + bytes.length] = 0;
    return at;
};
const text = (mem: Uint8Array, at: number) => new TextDecoder().decode(mem.slice(at, mem.indexOf(0, at)));

describe("checked reads", () => {
    test("a text over several pages arrives whole", () => {
        const f = open("sprintf_s"), long = Array.from({ length: 9000 }, (_, i) => String.fromCharCode(0x61 + (i * 7) % 26)).join("");
        put(f.mem, SRC + 0xfff, long); put(f.mem, SRC - 0x10, "<%s>");
        f.call([DST, 0x3000, SRC - 0x10, SRC + 0xfff]);
        f.expectReturn(9002);
        expect(text(f.mem, DST)).toBe(`<${long}>`);
    });

    test("a terminator in the last readable byte is enough", () => {
        const f = open("sprintf_s");
        put(f.mem, SRC, "%s"); put(f.mem, END - 4, "abc"); f.denyRead(END);
        f.call([DST, 16, SRC, END - 4]);
        f.expectReturn(3);
        expect(text(f.mem, DST)).toBe("abc");
    });

    for (const [what, args] of [["format", [DST, 16, END - 6]], ["string argument", [DST, 16, SRC, END - 6]]] as const) {
        test(`an unterminated ${what} faults at the first byte past the memory`, () => {
            const f = open("sprintf_s");
            put(f.mem, SRC, "%s"); put(f.mem, END - 6, "abcdef", false); f.denyRead(END);
            f.call([...args]);
            f.expectFault(END, "r");
        });
    }

    test("a byte that cannot be read in the middle of a page is the fault address", () => {
        const f = open("sprintf_s");
        put(f.mem, SRC, "%s"); put(f.mem, SRC + 0x100, "abcdef");
        f.denyRead(SRC + 0x103);
        f.call([DST, 16, SRC, SRC + 0x100]);
        f.expectFault(SRC + 0x103, "r");
    });

    test("wide text: the same, unit by unit", () => {
        const f = open("swprintf_s"), long = "wide".repeat(1500);
        f.put(SRC, "%s"); f.put(SRC + 0x101, long);
        f.call([DST, 0x1c00, SRC, SRC + 0x101]);
        f.expectReturn(6000);
        expect(new TextDecoder("utf-16le").decode(f.mem.slice(DST, DST + 12000))).toBe(long);
        f.restore();
        const g = open("swprintf_s");
        g.put(SRC, "%s"); g.mem.fill(0x41, END - 6, END); g.denyRead(END);
        g.call([DST, 16, SRC, END - 6]);
        g.expectFault(END, "r");
    });
});

describe("strcpy_s and strcat_s", () => {
    const before = "\x55".repeat(12);
    const cases: Array<[name: string, dst: string, size: number, src: string | null, result: number, after: string]> = [
        ["strcpy_s", "old", 8, "new", 0, "new"], ["strcpy_s", "old", 4, "new", 0, "new"], ["strcpy_s", "old", 3, "new", ERANGE, ""],
        ["strcpy_s", "old", 8, "", 0, ""], ["strcpy_s", "old", 8, null, EINVAL, ""], ["strcpy_s", "old", 0, "new", EINVAL, "old"],
        ["strcat_s", "ab", 8, "cde", 0, "abcde"], ["strcat_s", "ab", 6, "cde", 0, "abcde"], ["strcat_s", "ab", 5, "cde", ERANGE, ""],
        ["strcat_s", "ab", 8, "", 0, "ab"], ["strcat_s", "ab", 8, null, EINVAL, ""], ["strcat_s", "ab", 2, "cde", EINVAL, ""],
        ["strcpy_s", "", 8, "\u00e9\u00e9", 0, "\u00e9\u00e9"],
    ];
    for (const [name, dst, size, src, result, after] of cases) {
        test(`${name}(${JSON.stringify(dst)}, ${size}, ${JSON.stringify(src)})`, () => {
            const f = open(name);
            f.useProductionBinding();
            f.mem.set(new TextEncoder().encode(before), DST);
            put(f.mem, DST, dst);
            if (src !== null) put(f.mem, SRC, src);
            f.call([DST, size, src === null ? 0 : SRC]);
            f.expectReturn(result, result || 123);
            expect(text(f.mem, DST)).toBe(after);
        });
    }

    test("no destination", () => {
        for (const name of ["strcpy_s", "strcat_s"]) {
            const f = open(name);
            f.call([0, 8, put(f.mem, SRC, "a")]);
            f.expectReturn(EINVAL, EINVAL);
            f.restore();
        }
    });
});
