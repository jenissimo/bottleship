/**
 * WritePrivateProfileSectionA/W replace, create or remove one whole section and leave the rest
 * of the file byte for byte. The expected files, return values and last errors are what
 * kernel32 produces on Windows for the same input ('~' stands for CRLF).
 */

import { afterAll, beforeEach, expect, test } from "bun:test";
import type { ZipArchive } from "@bottleship/formats/zip";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { exports as profile, resetIniCache } from "../../src/worker/modules/kernel32/profile";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { installFakeOpfs } from "./fixtures/fake-opfs";

const system = System.getInstance() as any;
const saved = { fileSystem: system.fileSystem, scheduler: system.scheduler, navigator: globalThis.navigator };
const SECTION = 0x1000, LIST = 0x1400, FILE = 0x1800, OUT = 0x2000;
const INI = "C:\\G\\a.ini", UNTOUCHED = 0xBEEF;
let mem: Uint8Array;
let vfs: VirtualFileSystem;
let lastError = 0;

async function mount(): Promise<void> {
    vfs = new VirtualFileSystem();
    vfs.mountRom(null as unknown as ZipArchive, "rom", new Map());
    await vfs.initOverlay("test:profile-section");
    await vfs.ensureOverlayIndex();
    system.fileSystem = vfs;
    resetIniCache();
}

beforeEach(async () => {
    installFakeOpfs();
    await mount();
    vfs.createDirectorySync("C:\\G");
    mem = new Uint8Array(1 << 16);
    Mem.bind(() => mem);
    system.scheduler = { setLastError: (code: number) => { lastError = code; } };
});
afterAll(() => {
    system.fileSystem = saved.fileSystem;
    system.scheduler = saved.scheduler;
    (globalThis as any).navigator = saved.navigator;
    resetIniCache();
});

type Api = "A" | "W";
function put(api: Api, at: number, s: string | null): number {
    if (s === null) return 0;
    const unit = api === "A" ? 1 : 2;
    mem.fill(0, at, at + 0x400);
    [...s].forEach((c, i) => {
        mem[at + i * unit] = c.charCodeAt(0) & 0xff;
        if (api === "W") mem[at + i * 2 + 1] = c.charCodeAt(0) >> 8;
    });
    return at;
}
const text = (s: string): string => s.replaceAll("~", "\r\n");
const store = (path: string, s: string): void => {
    vfs.writeSync(vfs.openSync(path, 0x40000000, 2)!, Buffer.from(text(s), "latin1"));
};
function load(path = INI): string | null {
    const handle = vfs.openSync(path, 0x80000000, 3);
    if (!handle) return null;
    const size = vfs.getFileSize(path);
    return size ? Buffer.from(vfs.readSync(handle, size)!).toString("latin1") : "";
}
/** Answers [return value, last error]. `list` separates its entries with '|'. */
function write(api: Api, section: string | null, list: string | null, file: string | null = INI): [number, number] {
    lastError = UNTOUCHED;
    const result = (profile[`WritePrivateProfileSection${api}`] as any)({}, mem, [
        put(api, SECTION, section), put(api, LIST, list?.replaceAll("|", "\0") ?? null), put(api, FILE, file)]);
    return [result, lastError];
}
function read(api: Api, section: string): string {
    const n = (profile[`GetPrivateProfileSection${api}`] as any)({}, mem, [put(api, SECTION, section), OUT, 0x400, put(api, FILE, INI)]);
    const bytes = mem.slice(OUT, OUT + n * (api === "A" ? 1 : 2));
    return new TextDecoder(api === "A" ? "latin1" : "utf-16le").decode(bytes).replaceAll("\0", "|");
}

const FULL = "; top~[one]~; inside~A=1~Z=9~~[two]~Q=1~";
const cases: [name: string, before: string | null, section: string, list: string | null, after: string][] = [
    ["replaces the entries, keeps the header's spelling", FULL, "ONE", "A=2| B = 3 |bare", "; top~[one]~A=2~ B = 3 ~bare~~[two]~Q=1~"],
    ["creates the file", null, "one", "A=2", "[one]~A=2~"],
    ["an empty list leaves an empty section", FULL, "one", "", "; top~[one]~~[two]~Q=1~"],
    ["an empty list creates an absent section", "[two]~Q=1~", "one", "", "[two]~Q=1~[one]~"],
    ["NULL removes the section", FULL, "one", null, "; top~~[two]~Q=1~"],
    ["NULL for an absent section changes nothing", FULL, "zzz", null, FULL],
    ["NULL for an absent file creates an empty one", null, "one", null, ""],
    ["appends at the end, ending an open last line", "[two]~Q=1", " one ", "A=2", "[two]~Q=1~[one]~A=2~"],
    ["appends after the file's own blank lines", "[two]~Q=1~~~", "one", "A=2", "[two]~Q=1~~~[one]~A=2~"],
    ["ends a header that is the last line", "[one]", "one", "A=2", "[one]~A=2~"],
    ["replaces an open last line", "[one]~Q=1", "one", "A=2", "[one]~A=2~"],
    ["keeps the other lines' LF", "; c\n[one]\nQ=1\n\n[two]\nX=1\n", "one", "A=2", "; c\n[one]\nA=2~\n[two]\nX=1\n"],
    ["edits the first of two equal sections", "[one]~Q=1~[two]~X=1~[one]~R=1~", "one", "A=2", "[one]~A=2~[two]~X=1~[one]~R=1~"],
    ["keeps comments after the last entry", "[one]~; c1~Q=1~; c2~R=2~~; two:~[two]~X=1~", "one", "A=2", "[one]~A=2~~; two:~[two]~X=1~"],
    ["a comment with '=' is not an entry, '#' is", "[one]~#a=1~; b=1~[two]~", "one", "A=2", "[one]~A=2~; b=1~[two]~"],
    ["a line without '=' after the entries stays", "[one]~Q=1~bare~[two]~", "one", "A=2", "[one]~A=2~bare~[two]~"],
    ["but goes when the section is removed", "[one]~Q=1~bare~; c~[two]~", "one", null, "; c~[two]~"],
    ["a last section ending in a blank line goes to the end", "[one]~Q=1~; c~~", "one", "A=2", "[one]~A=2~"],
    ["one that does not keeps its tail", "[one]~Q=1~; c3~~; c4~", "one", "A=2", "[one]~A=2~; c3~~; c4~"],
    ["bytes outside ASCII survive on both sides", "[a]~X=\xE9\xF0~", "one", "K=\xE9\xF0", "[a]~X=\xE9\xF0~[one]~K=\xE9\xF0~"],
];

for (const api of ["A", "W"] as const) {
    for (const [name, before, section, list, after] of cases) {
        test(`${api}: ${name}`, () => {
            if (before !== null) store(INI, before);
            expect(write(api, section, list)).toEqual([1, UNTOUCHED]);
            expect(load()).toBe(text(after));
        });
    }

    test(`${api}: failures return 0 with the Win32 error and leave the disk alone`, () => {
        store(INI, FULL);
        expect(write(api, null, "A=2")).toEqual([0, 2]);
        expect(write(api, "one", "A=2", "C:\\nodir\\a.ini")).toEqual([0, 3]);
        expect(write(api, "one", "A=2", "C:\\G")).toEqual([0, 5]);
        expect(load()).toBe(text(FULL));
        expect(vfs.directoryExists("C:\\nodir")).toBe(false);
    });

    test(`${api}: the profile reads see it at once and the disk has it after a restart`, async () => {
        store(INI, FULL);
        expect(read(api, "one")).toBe("A=1|Z=9|");
        write(api, "one", "A=2|New=x");
        write(api, "three", "T=3");
        expect(read(api, "one")).toBe("A=2|New=x|");
        await vfs.flushAll();
        await mount();
        const bytes = await vfs.read(vfs.openSync(INI, 0x80000000, 3)!, vfs.getFileSize(INI));
        expect(Buffer.from(bytes).toString("latin1")).toBe(text("; top~[one]~A=2~New=x~~[two]~Q=1~[three]~T=3~"));
    });
}
