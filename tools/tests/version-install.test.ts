import { afterEach, beforeEach, expect, test } from "bun:test";
import { expandInstallFile, verInstallFile } from "../../src/worker/modules/version-install";
import { System } from "../../src/worker/core/system";
import { buildVersionBlock } from "../../src/worker/core/version-block";
import { versionModule } from "../../src/worker/api/version.api";
import { calculateStackCleanup } from "../../src/worker/api/types";
import { buildHleModuleImage } from "../../src/worker/core/hle-module-image";
import { HLE_IMAGE_SLOT_SIZE } from "../../src/worker/core/cpu/emulator-config";

const header = [0x53, 0x5a, 0x44, 0x44, 0x88, 0xf0, 0x27, 0x33, 0x41, 0, 6, 0, 0, 0];

test("expands SZDD literals and an overlapping dictionary reference", () => {
    const input = Uint8Array.from([...header, 1, 65, 0xf0, 0xf2]);
    expect(expandInstallFile(input)).toEqual(new TextEncoder().encode("AAAAAA"));
});

test("rejects a truncated or oversized SZDD stream", () => {
    expect(expandInstallFile(Uint8Array.from([...header, 1, 65, 0xf0]))).toBeNull();
    expect(expandInstallFile(Uint8Array.from([...header, 1, 65, 0xf0, 0xf3]))).toBeNull();
});

test("keeps ordinary uncompressed files byte-for-byte", () => {
    const input = Uint8Array.of(0x4d, 0x5a, 0x00);
    expect(expandInstallFile(input)).toBe(input);
});

function peWithVersion(ms: number, ls: number): Uint8Array {
    const block = buildVersionBlock({
        fixed: { fileVersionMS: ms, fileVersionLS: ls, productVersionMS: ms, productVersionLS: ls,
            fileFlagsMask: 0x3f, fileFlags: 0, fileOS: 4, fileType: 2, fileSubtype: 0 },
        strings: [],
        translations: [{ lang: 0x0409, codePage: 0x04b0 }],
    }, true);
    const out = new Uint8Array(0x400);
    const v = new DataView(out.buffer);
    out[0] = 0x4d; out[1] = 0x5a; v.setUint32(0x3c, 0x40, true);
    v.setUint32(0x40, 0x4550, true);
    v.setUint16(0x44, 0x14c, true); v.setUint16(0x46, 1, true); v.setUint16(0x54, 224, true); v.setUint16(0x56, 0x2102, true);
    const oh = 0x58;
    v.setUint16(oh, 0x10b, true); v.setUint32(oh + 0x1c, 0x10000000, true);
    v.setUint32(oh + 0x20, 0x1000, true); v.setUint32(oh + 0x24, 0x200, true);
    v.setUint32(oh + 0x38, 0x2000, true); v.setUint32(oh + 0x3c, 0x200, true);
    v.setUint32(oh + 0x5c, 16, true);
    v.setUint32(oh + 0x60 + 2 * 8, 0x1000, true); v.setUint32(oh + 0x60 + 2 * 8 + 4, 0x100, true);
    const section = oh + 224;
    out.set([0x2e, 0x72, 0x73, 0x72, 0x63], section);
    v.setUint32(section + 8, 0x200, true); v.setUint32(section + 12, 0x1000, true);
    v.setUint32(section + 16, 0x200, true); v.setUint32(section + 20, 0x200, true);
    v.setUint32(section + 36, 0x40000040, true);
    const r = 0x200;
    v.setUint16(r + 14, 1, true); v.setUint32(r + 16, 16, true); v.setUint32(r + 20, 0x80000018, true);
    v.setUint16(r + 0x18 + 14, 1, true); v.setUint32(r + 0x18 + 16, 1, true); v.setUint32(r + 0x18 + 20, 0x80000030, true);
    v.setUint16(r + 0x30 + 14, 1, true); v.setUint32(r + 0x30 + 16, 0x409, true); v.setUint32(r + 0x30 + 20, 0x48, true);
    v.setUint32(r + 0x48, 0x1060, true); v.setUint32(r + 0x4c, block.length, true);
    out.set(block, r + 0x60);
    return out;
}

const OLD = peWithVersion(0x00010000, 0x00010000);
const NEW = peWithVersion(0x00020000, 0x00010000);

class FakeVfs {
    files = new Map<string, Uint8Array>();
    dirs = new Set<string>(["c:\\dest", "c:\\cur", "c:\\src"]);
    resolvePath(path: string) { return path.replace(/\//g, "\\").toLowerCase(); }
    fileExists(path: string) { return this.files.has(this.resolvePath(path)); }
    directoryExists(path: string) { return this.dirs.has(this.resolvePath(path).replace(/\\+$/, "")); }
    getFileSize(path: string) { return this.files.get(this.resolvePath(path))?.length ?? -1; }
    openSync(path: string) { return this.fileExists(path) ? { path: this.resolvePath(path) } : null; }
    async read(handle: { path: string }, length: number) { return this.files.get(handle.path)!.slice(0, length); }
    async replaceFile(path: string, bytes: Uint8Array, overwrite = true) {
        const key = this.resolvePath(path);
        if (!overwrite && this.files.has(key)) return false;
        this.files.set(key, bytes.slice());
        return true;
    }
    async deleteFile(path: string) { return this.files.delete(this.resolvePath(path)); }
    bytes(path: string) { return this.files.get(this.resolvePath(path)); }
    list() { return [...this.files.keys()].sort(); }
}

const system = System.getInstance() as any;
let saved: { fs: unknown; process: unknown };
let vfs: FakeVfs;
const mem = new Uint8Array(0x40000);
let cleared: number;

beforeEach(() => {
    saved = { fs: system.fileSystem, process: system.process };
    vfs = new FakeVfs();
    system.fileSystem = vfs;
    system.process = { resetGeneration: 0, getCurrentMemory: () => mem };
    mem.fill(0);
    cleared = 0;
});
afterEach(() => { system.fileSystem = saved.fs; system.process = saved.process; });

const ADDR = { src: 0x20000, dst: 0x20100, srcDir: 0x20200, dstDir: 0x20300, curDir: 0x20400, temp: 0x21000, len: 0x20500 };

function put(at: number, text: string, wide: boolean) {
    for (let i = 0; i < text.length; i++) {
        if (wide) { mem[at + i * 2] = text.charCodeAt(i); mem[at + i * 2 + 1] = 0; } else mem[at + i] = text.charCodeAt(i);
    }
    mem[at + text.length * (wide ? 2 : 1)] = 0;
    if (wide) mem[at + text.length * 2 + 1] = 0;
}

async function install(wide: boolean, flags: number, opts: { cur?: string; temp?: string; capacity?: number } = {}) {
    put(ADDR.src, "app.dll", wide); put(ADDR.dst, "app.dll", wide);
    put(ADDR.srcDir, "C:\\src", wide); put(ADDR.dstDir, "C:\\dest", wide);
    if (opts.cur !== undefined) put(ADDR.curDir, opts.cur, wide);
    if (opts.temp !== undefined) put(ADDR.temp, opts.temp, wide);
    new DataView(mem.buffer).setUint32(ADDR.len, opts.capacity ?? 260, true);
    const args = [flags, ADDR.src, ADDR.dst, ADDR.srcDir, ADDR.dstDir, opts.cur !== undefined ? ADDR.curDir : 0, ADDR.temp, ADDR.len];
    const result = await verInstallFile(wide, () => { cleared++; })({} as any, mem, args) as number;
    const length = new DataView(mem.buffer).getUint32(ADDR.len, true);
    const temp = new TextDecoder(wide ? "utf-16le" : "latin1").decode(mem.slice(ADDR.temp, ADDR.temp + length * (wide ? 2 : 1))).replace(/\0.*$/, "");
    return { result: result >>> 0, length, temp };
}

for (const wide of [false, true]) {
    const tag = wide ? "W" : "A";
    test(`VerInstallFile${tag}: a newer file in the current directory blocks the install and stays untouched`, async () => {
        vfs.files.set("c:\\src\\app.dll", OLD);
        vfs.files.set("c:\\cur\\app.dll", NEW);
        const { result, length, temp } = await install(wide, 0, { cur: "C:\\cur" });
        expect(result & 0x0001).toBe(0x0001);
        expect(result & 0x0002).toBe(0x0002);
        expect(result & 0x0004).toBe(0x0004);
        expect(temp).toMatch(/^ver[0-9a-f]+\.tmp$/);
        expect(length).toBe(temp.length + 1);
        expect(vfs.bytes("c:\\cur\\app.dll")).toEqual(NEW);
        expect(vfs.bytes("c:\\dest\\app.dll")).toBeUndefined();
        expect(vfs.bytes("c:\\dest\\" + temp)).toEqual(OLD);
        expect(cleared).toBe(0);
    });

    test(`VerInstallFile${tag}: a newer file in the destination blocks the install and keeps both files`, async () => {
        vfs.files.set("c:\\src\\app.dll", OLD);
        vfs.files.set("c:\\dest\\app.dll", NEW);
        vfs.files.set("c:\\cur\\app.dll", OLD);
        const { result, temp } = await install(wide, 0, { cur: "C:\\cur" });
        expect(result & 0x0003).toBe(0x0003);
        expect(vfs.bytes("c:\\dest\\app.dll")).toEqual(NEW);
        expect(vfs.bytes("c:\\cur\\app.dll")).toEqual(OLD);
        expect(vfs.bytes("c:\\dest\\" + temp)).toEqual(OLD);
    });

    test(`VerInstallFile${tag}: forced retry installs the kept temp file and removes the old one`, async () => {
        vfs.files.set("c:\\src\\app.dll", OLD);
        vfs.files.set("c:\\cur\\app.dll", NEW);
        const first = await install(wide, 0, { cur: "C:\\cur" });
        expect(first.temp).not.toBe("");
        const retry = await install(wide, 1, { cur: "C:\\cur", temp: first.temp });
        expect(retry.result).toBe(0);
        expect(vfs.bytes("c:\\dest\\app.dll")).toEqual(OLD);
        expect(vfs.bytes("c:\\dest\\" + first.temp)).toBeUndefined();
        expect(vfs.bytes("c:\\cur\\app.dll")).toBeUndefined();
        expect(cleared).toBe(1);
    });

    test(`VerInstallFile${tag}: VIFF_DONTDELETEOLD keeps the file in the current directory`, async () => {
        vfs.files.set("c:\\src\\app.dll", NEW);
        vfs.files.set("c:\\cur\\app.dll", OLD);
        const kept = await install(wide, 2, { cur: "C:\\cur" });
        expect(kept.result).toBe(0);
        expect(vfs.bytes("c:\\dest\\app.dll")).toEqual(NEW);
        expect(vfs.bytes("c:\\cur\\app.dll")).toEqual(OLD);
        vfs.files.delete("c:\\dest\\app.dll");
        const removed = await install(wide, 0, { cur: "C:\\cur" });
        expect(removed.result).toBe(0);
        expect(vfs.bytes("c:\\dest\\app.dll")).toEqual(NEW);
        expect(vfs.bytes("c:\\cur\\app.dll")).toBeUndefined();
    });
}

test("version.dll declares both VerInstallFile exports as stdcall with eight arguments", () => {
    for (const name of ["VerInstallFileA", "VerInstallFileW"]) {
        const fn = versionModule.functions.find(f => f.name === name)!;
        expect(fn.callingConvention).toBe("stdcall");
        expect(fn.params).toHaveLength(8);
        expect(calculateStackCleanup(fn.params!)).toBe(32);
    }
});

test("the version.dll PE export table lists both VerInstallFile exports", () => {
    const exports = versionModule.functions.map((fn, i) => ({ name: fn.name, code: new Uint8Array(16).fill(0x90), ordinal: undefined as number | undefined, i }));
    const image = buildHleModuleImage("version", 0x2b000000, HLE_IMAGE_SLOT_SIZE, exports.map(({ name, code }) => ({ name, code })));
    expect(image.exportAddresses.has("VerInstallFileA")).toBe(true);
    expect(image.exportAddresses.has("VerInstallFileW")).toBe(true);
    expect(image.exportAddresses.has("VerInstallFileX")).toBe(false);
});
