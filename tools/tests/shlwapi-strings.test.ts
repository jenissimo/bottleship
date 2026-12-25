/** StrStr* and PathRemoveFileSpec*, with the cases Wine's tests run against Windows. */
import { beforeEach, describe, expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { encodeAnsi } from "../../src/worker/modules/codepage-utils";
import { Shlwapi } from "../../src/worker/modules/shlwapi";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const TEXT = 0x1000, SEARCH = 0x8000;
const shlwapi = new Shlwapi();
shlwapi.initialize({} as never);

let mem: Uint8Array;
beforeEach(() => {
    mem = new Uint8Array(0x10000);
    Mem.bind(() => mem);
});

const call = (name: string, ...args: number[]) =>
    (shlwapi.exports[name]!({} as never, mem, args) as { value: number }).value >>> 0;
function put(at: number, text: string, wide: boolean): void {
    if (!wide) return mem.set([...encodeAnsi(text), 0], at);
    const view = new DataView(mem.buffer);
    [...text, "\0"].forEach((c, i) => view.setUint16(at + i * 2, c.charCodeAt(0), true));
}
function get(at: number, wide: boolean): string {
    let text = "";
    for (let c; (c = wide ? mem[at]! | mem[at + 1]! << 8 : mem[at]!); at += wide ? 2 : 1) text += String.fromCharCode(c);
    return text;
}
/** The index of the match, or -1 for NULL. */
function find(name: string, text: string, search: string): number {
    const wide = name.endsWith("W");
    put(TEXT, text, wide);
    put(SEARCH, search, wide);
    const at = call(name, TEXT, SEARCH);
    return at ? (at - TEXT) / (wide ? 2 : 1) : -1;
}

for (const suffix of ["A", "W"]) {
    describe(`StrStr${suffix} and StrStrI${suffix}`, () => {
        test("the plain form compares case, the I form does not", () => {
            const cases: [string, number, number][] = [
                ["", -1, -1], ["DeAd", 0, 0], ["dead", -1, 0], ["AdBe", 2, 2], ["adbe", -1, 2],
                ["BeEf", 4, 4], ["beef", -1, 4], ["cafe", -1, -1],
            ];
            for (const [search, exact, folded] of cases) {
                expect(find(`StrStr${suffix}`, "DeAdBeEf", search)).toBe(exact);
                expect(find(`StrStrI${suffix}`, "DeAdBeEf", search)).toBe(folded);
            }
            expect(find(`StrStrI${suffix}`, "", "")).toBe(-1);
        });

        test("NULL on either side is NULL", () => {
            put(TEXT, "a", suffix === "W");
            expect(call(`StrStrI${suffix}`, 0, TEXT)).toBe(0);
            expect(call(`StrStrI${suffix}`, TEXT, 0)).toBe(0);
        });

        test("finds a match beyond MAX_PATH, and letters outside ASCII", () => {
            expect(find(`StrStrI${suffix}`, "x".repeat(5000) + "\u00c9t\u00e9", "\u00e9T\u00c9")).toBe(5000);
        });
    });

    describe(`PathRemoveFileSpec${suffix}`, () => {
        const wide = suffix === "W";
        const cases: [string, string, number][] = [
            ["c:\\dir\\file.txt", "c:\\dir", 1],
            ["c:\\dir\\", "c:\\dir", 1],
            ["c:\\file.txt", "c:\\", 1],
            ["c:\\", "c:\\", 0],
            ["c:", "c:", 0],
            ["c:file.txt", "c:", 1],
            ["file.txt", "", 1],
            ["", "", 0],
            ["\\", "\\", 0],
            ["\\file.txt", "\\", 1],
            ["\\\\server\\share\\dir", "\\\\server\\share", 1],
            ["dir/file.txt", "", 1],
            ["c:\\dir/sub\\file", "c:\\dir/sub", 1],
        ];
        test("cuts at the last backslash and keeps a root", () => {
            for (const [path, left, changed] of cases) {
                put(TEXT, path, wide);
                expect([path, call(`PathRemoveFileSpec${suffix}`, TEXT), get(TEXT, wide)]).toEqual([path, changed, left]);
            }
            expect(call(`PathRemoveFileSpec${suffix}`, 0)).toBe(0);
        });
    });
}

test("a double-byte character whose second byte is a backslash does not separate", () => {
    Object.defineProperty(config, "ansiCodePage", { value: 932, configurable: true, writable: true });
    const so = [0x83, 0x5c]; // KATAKANA LETTER SO in Shift-JIS
    mem.set([...so, 0x5c, ...so, 0], TEXT);
    expect(call("PathRemoveFileSpecA", TEXT)).toBe(1);
    expect([...mem.slice(TEXT, TEXT + 3)]).toEqual([...so, 0]);

    mem.set([...so, 0x41, 0], TEXT);
    mem.set([0x61, 0], SEARCH);
    expect(call("StrStrIA", TEXT, SEARCH)).toBe(TEXT + 2);
});