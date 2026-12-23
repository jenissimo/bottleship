/**
 * The profile calls that return NAMES: GetPrivateProfileSectionNames and
 * GetPrivateProfileString with a NULL section or key. Lookups ignore case, returned names keep
 * the file's spelling: a game that discovers its sections this way compares them with strstr.
 * Expected values are what kernel32 answers on Windows.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { exports as profile, resetIniCache } from "../../src/worker/modules/kernel32/profile";

const system = System.getInstance() as any;
const saved = { fileSystem: system.fileSystem };
let mem: Uint8Array;
const NAME = 0x1000, DEFAULT = 0x1200, FILE = 0x1400, OUT = 0x2000;
const INI = "C:\\G\\a.ini";
const TEXT = "[MiXed One]\r\nKeyA=1\r\nkeyb = 2 \r\nNoEquals\r\n; c\r\nKEYA=3\r\n[second]\r\nX=1\r\n[MIXED ONE]\r\n";

const files: Record<string, Uint8Array> = {};

beforeEach(() => {
    mem = new Uint8Array(1 << 16);
    Mem.bind(() => mem);
    resetIniCache();
    for (const k of Object.keys(files)) delete files[k];
    files[INI] = new TextEncoder().encode(TEXT);
    system.fileSystem = {
        resolvePath: (p: string) => p,
        openSync: (p: string) => (p in files ? { path: p } : null),
        getFileSize: (p: string) => files[p]?.length ?? 0,
        readSync: (h: { path: string }) => files[h.path],
    };
});
afterEach(() => { system.fileSystem = saved.fileSystem; resetIniCache(); });

type Api = "A" | "W";
const unit = (api: Api) => (api === "A" ? 1 : 2);

function put(api: Api, at: number, s: string): number {
    [...s, "\0"].forEach((c, i) => {
        mem[at + i * unit(api)] = c.charCodeAt(0);
        if (api === "W") mem[at + i * 2 + 1] = 0;
    });
    return at;
}

/** Call with a '~'-filled buffer; answer [return value, first `show` characters, NUL as '|']. */
function list(api: Api, name: string, size: number, show: number, args: (out: number) => number[]): [number, string] {
    mem.fill(0, OUT, OUT + 0x400);
    for (let i = 0; i < 0x200; i++) mem[OUT + i * unit(api)] = 0x7e;
    const n = (profile[name + api] as any)({}, mem, args(OUT)) as number;
    const chars = Array.from({ length: show }, (_, i) => String.fromCharCode(mem[OUT + i * unit(api)]!));
    return [n, chars.join("").replaceAll("\0", "|")];
}

const sections = (api: Api, size: number, show: number) =>
    list(api, "GetPrivateProfileSectionNames", size, show, (out) => [out, size, put(api, FILE, INI)]);
const strings = (api: Api, section: string | null, size: number, show: number, file = INI) =>
    list(api, "GetPrivateProfileString", size, show, (out) => [
        section === null ? 0 : put(api, NAME, section), 0, put(api, DEFAULT, "dflt"), out, size, put(api, FILE, file)]);

for (const api of ["A", "W"] as const) {
    test(`${api}: section names keep the file's spelling, one per header`, () => {
        expect(sections(api, 256, 29)).toEqual([27, "MiXed One|second|MIXED ONE||~"]);
        expect(strings(api, null, 256, 29)).toEqual([27, "MiXed One|second|MIXED ONE||~"]);
    });

    test(`${api}: key names keep the file's spelling and the section is found in any case`, () => {
        expect(strings(api, "mixed one", 256, 17)).toEqual([15, "KeyA|keyb|KEYA||~"]);
    });

    test(`${api}: a short buffer cuts the list at nSize-2`, () => {
        expect(sections(api, 20, 21)).toEqual([18, "MiXed One|second|M||~"]);
        expect(sections(api, 12, 13)).toEqual([10, "MiXed One|||~"]);
        expect(sections(api, 2, 3)).toEqual([0, "||~"]);
        expect(sections(api, 1, 2)).toEqual([0, "|~"]);
        expect(strings(api, "mixed one", 12, 13)).toEqual([10, "KeyA|keyb|||~"]);
        expect(strings(api, "mixed one", 1, 2)).toEqual([0, "|~"]);
    });

    test(`${api}: nothing to list from answers the default string`, () => {
        expect(strings(api, "absent", 256, 6)).toEqual([4, "dflt|~"]);
        // Twice: the second answer comes from the negative cache.
        for (let i = 0; i < 2; i++) expect(strings(api, null, 256, 6, "C:\\G\\none.ini")).toEqual([4, "dflt|~"]);
        files["C:\\G\\bare.ini"] = new TextEncoder().encode("[S]\r\nNoEquals\r\n");
        expect(strings(api, "S", 256, 1, "C:\\G\\bare.ini")).toEqual([0, "|"]);
    });
}
