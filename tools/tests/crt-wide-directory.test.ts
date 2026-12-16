import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { registerCrtPathExports } from "../../src/worker/modules/crt-path";
import { FIND_LAYOUTS, registerVc9IoExports, type Vc9IoHost } from "../../src/worker/modules/crt-vc9-io";
import type { VfsEntry } from "../../src/worker/runtime/filesystem/vfs";
import type { ThunkImplementation } from "../../src/worker/core/thunking/thunk-dispatcher";

const EINVAL = 22, ENOENT = 2, EEXIST = 17, ERANGE = 34, ENOTEMPTY = 41;
const SPEC = 0x100, DATA = 0x1000, BUF = 0x2000;

const ENTRIES: VfsEntry[] = [
    { path: "C:\\Game\\Save\\slot1.sav", name: "slot1.sav", kind: "file", size: 0x1234, source: "rom" },
    { path: "C:\\Game\\Save\\Ünïcode Größe.sav", name: "Ünïcode Größe.sav", kind: "file", size: 7, source: "rom" },
    { path: "C:\\Game\\Save\\old", name: "old", kind: "dir", size: 0, source: "rom" },
];

describe("msvcrt wide directory functions", () => {
    let mem: Uint8Array;
    let exports: Record<string, ThunkImplementation>;
    let errno: number[];
    let dirs: Set<string>;
    let cwd: string;
    let next: number;
    const system = System.getInstance();
    const savedFs = system.fileSystem;

    const call = (name: string, ...args: number[]) => (exports[name] as (c: unknown, m: Uint8Array, a: number[]) => number)({ esp: 0 }, mem, args);
    const wide = (ptr: number, text: string) => {
        for (let i = 0; i < text.length; i++) Mem.writeUint16(ptr + i * 2, text.charCodeAt(i));
        Mem.writeUint16(ptr + text.length * 2, 0);
        return ptr;
    };
    const readWide = (ptr: number) => {
        let s = "";
        for (let i = 0; ; i++) {
            const c = Mem.readUint16(ptr + i * 2)!;
            if (!c) return s;
            s += String.fromCharCode(c);
        }
    };
    const u32 = (ptr: number) => Mem.readUint32(ptr)! >>> 0;

    beforeEach(() => {
        mem = new Uint8Array(0x10000);
        Mem.bind(() => mem);
        exports = {};
        errno = [];
        next = 0x8000;
        dirs = new Set(["C:\\", "C:\\Game", "C:\\Game\\Save", "C:\\Game\\Save\\old"]);
        cwd = "C:\\Game";
        const abs = (p: string) => /^[A-Za-z]:/.test(p) ? p : `${cwd}\\${p}`;
        Object.assign(system, {
            fileSystem: {
                get currentDir() { return cwd; },
                listDirectory: (dir: string) => abs(dir) === "C:\\Game\\Save" ? ENTRIES : [],
                statEntry: (path: string) => ENTRIES.find(e => e.path.toLowerCase() === abs(path).toLowerCase()) ?? null,
                createDirectorySync: (path: string) => {
                    const p = abs(path);
                    if (dirs.has(p)) return { ok: false, error: 183 };
                    if (!dirs.has(p.slice(0, p.lastIndexOf("\\")))) return { ok: false, error: 3 };
                    dirs.add(p);
                    return { ok: true };
                },
                removeDirectory: async (path: string) => {
                    const p = abs(path);
                    if (!dirs.has(p)) return { ok: false, error: 2 };
                    if ([...dirs].some(d => d.startsWith(p + "\\"))) return { ok: false, error: 145 };
                    dirs.delete(p);
                    return { ok: true };
                },
                setCurrentDirectory: (path: string) => {
                    const p = abs(path);
                    if (!dirs.has(p)) return false;
                    cwd = p;
                    return true;
                },
            },
        });
        const io: Vc9IoHost = {
            process: { v86: null },
            readCString: () => "",
            setErrno: (code) => { errno.push(code); return true; },
            statImpl: () => 0, fseek: () => 0, ftell: () => 0, filelength: () => 0,
            malloc: (n) => { const p = next; next += n + 8; return p; },
            writeCString: () => undefined,
            memset: (ptr, val, size) => { mem.fill(val & 0xff, ptr, ptr + size); return ptr; },
        };
        registerVc9IoExports(exports, io);
        registerCrtPathExports(exports, {
            readCString: () => "", writeCString: () => undefined,
            malloc: (n) => { const p = next; next += n + 8; return p; },
            setErrno: (code) => { errno.push(code); return true; }, nextTempnamSeq: () => 1,
        });
    });
    afterEach(() => Object.assign(system, { fileSystem: savedFs }));

    test("_wfindfirst/_wfindnext walk a directory into struct _wfinddata_t (540 bytes, UTF-16 name at +20)", () => {
        mem.fill(0xcc, DATA, DATA + 600);
        const h = call("_wfindfirst", wide(SPEC, "Save\\*.*"), DATA);
        expect(h).toBeGreaterThan(0);
        expect(readWide(DATA + 20)).toBe("slot1.sav");
        expect(u32(DATA)).toBe(0x20);
        expect(u32(DATA + 16)).toBe(0x1234);
        expect(mem[DATA + 540]).toBe(0xcc);
        expect(call("_wfindnext", h, DATA)).toBe(0);
        expect(readWide(DATA + 20)).toBe("Ünïcode Größe.sav");
        expect(call("_wfindnext", h, DATA)).toBe(0);
        expect(readWide(DATA + 20)).toBe("old");
        expect(u32(DATA)).toBe(0x10);
        expect(call("_wfindnext", h, DATA)).toBe(-1);
        expect(call("_findclose", h)).toBe(0);
        expect(call("_findclose", h)).toBe(-1);
    });

    test("each wide and 64-bit layout puts size and name where the CRT headers do and stays in bounds", () => {
        for (const [first, layout] of [
            ["_wfindfirst64", FIND_LAYOUTS.wfinddata64], ["_wfindfirst64i32", FIND_LAYOUTS.wfinddata64i32],
            ["_wfindfirsti64", FIND_LAYOUTS.wfinddatai64],
        ] as const) {
            mem.fill(0xcc, DATA, DATA + 600);
            const h = call(first, wide(SPEC, "C:\\Game\\Save\\slot*"), DATA);
            expect(h).toBeGreaterThan(0);
            expect(u32(DATA + layout.size)).toBe(0x1234);
            if (layout.size64) expect(u32(DATA + layout.size + 4)).toBe(0);
            expect(readWide(DATA + layout.name)).toBe("slot1.sav");
            expect(mem[DATA + layout.bytes]).toBe(0xcc);
            expect(call(first.replace("first", "next"), h, DATA)).toBe(-1);
            expect(call("_findclose", h)).toBe(0);
        }
        expect(exports["_findfirst64"]).toBeDefined();
        expect(exports["_findnexti64"]).toBeDefined();
    });

    test("no match and bad arguments set errno and return -1", () => {
        expect(call("_wfindfirst", wide(SPEC, "Save\\*.cfg"), DATA)).toBe(-1);
        expect(call("_wfindfirst", 0, DATA)).toBe(-1);
        expect(call("_wfindnext", 0x7777, DATA)).toBe(-1);
        expect(errno).toEqual([ENOENT, EINVAL, 18]);
    });

    test("_wmkdir, _wchdir, _wgetcwd, _wgetdcwd and _wrmdir go through the same file system as the narrow forms", async () => {
        expect(call("_wmkdir", wide(SPEC, "C:\\Game\\Neu Größe"))).toBe(0);
        expect(dirs.has("C:\\Game\\Neu Größe")).toBe(true);
        expect(call("_wmkdir", wide(SPEC, "C:\\Game\\Neu Größe"))).toBe(-1);
        expect(call("_wmkdir", wide(SPEC, "C:\\Fehlt\\x"))).toBe(-1);
        expect(call("_wchdir", wide(SPEC, "C:\\Game\\Neu Größe"))).toBe(0);
        expect(call("_wchdir", wide(SPEC, "C:\\Nirgends"))).toBe(-1);

        expect(call("_wgetcwd", BUF, 260)).toBe(BUF);
        expect(readWide(BUF)).toBe("C:\\Game\\Neu Größe");
        expect(call("_wgetcwd", BUF, 5)).toBe(0);
        const owned = call("_wgetcwd", 0, 300);
        expect(readWide(owned)).toBe("C:\\Game\\Neu Größe");
        expect(next - owned).toBeGreaterThanOrEqual(600);
        expect(call("_wgetdcwd", 3, BUF, 260)).toBe(BUF);
        expect(call("_wgetdcwd", 4, BUF, 260)).toBe(0);

        expect(await call("_wrmdir", wide(SPEC, "C:\\Game\\Save"))).toBe(-1);
        expect(await call("_wrmdir", wide(SPEC, "C:\\Game\\Save\\old"))).toBe(0);
        expect(dirs.has("C:\\Game\\Save\\old")).toBe(false);
        expect(errno).toEqual([EEXIST, ENOENT, ENOENT, ERANGE, ENOENT, ENOTEMPTY]);
    });

    test("an unreadable wide path raises an access violation instead of reading garbage", () => {
        const result = call("_wmkdir", 0xfffffff0) as unknown as { exception?: unknown } | number;
        expect(typeof result === "number" ? result : "fault").not.toBe(0);
    });
});
