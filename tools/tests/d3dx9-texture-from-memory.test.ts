import { afterEach, beforeEach, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { D3dx9 } from "../../src/worker/modules/d3dx9";
import { makeRig, scopeRigToFile, type Rig } from "./helpers/d3d9-savestate-rig";
import { preserveComReleaseTracking, preserveComVtableOwners } from "./helpers/scoped-process-state";

scopeRigToFile();
preserveComReleaseTracking();
preserveComVtableOwners();

const D3D_OK = 0, INVALIDCALL = 0x8876086c, DXT1 = 0x31545844, DXT5 = 0x35545844;
const CUBE = 0xfe00, VOLUME = 0x200000;
const NAME = "D3DXCreateTextureFromFileInMemory";
const INVALIDDATA = 0x88760b59, DEFAULT = 0xffffffff, FROM_FILE = 0xfffffffd;
const OUT = 0x300, DESC = 0x380, LOCK = 0x3c0, PATH = 0x3000, FILE = 0x4000;
const system = System.getInstance();
const scheduler = system.scheduler;
const fileSystem = system.fileSystem;
const files = new Map<string, Uint8Array>();
let rig: Rig;

beforeEach(async () => {
    rig = await makeRig({ split: false });
    system.scheduler = { getCurrentThreadId: () => 1 } as never;
    files.clear();
    system.fileSystem = {
        open: async (path: string) => files.has(path) ? { path } : null,
        getFileSize: (path: string) => files.get(path)?.length ?? 0,
        read: async (file: { path: string }, length: number) => files.get(file.path)!.slice(0, length),
    } as never;
    const d3dx = new D3dx9();
    d3dx.initialize(system.process!);
    Object.assign(rig.exports, d3dx.exports);
});
afterEach(() => {
    rig.off();
    system.scheduler = scheduler;
    system.fileSystem = fileSystem;
});

const call = async (name: string, ...args: number[]): Promise<number> => await rig.call(name, ...args) >>> 0;

function dds(width: number, height: number, mips: number, format: number, caps2 = 0, depth = 0): Uint8Array {
    const block = format === DXT1 ? 8 : 16;
    const images = caps2 & CUBE ? 6 : 1;
    const chain = Array.from({ length: mips }, (_, level) =>
        Math.max(1, Math.ceil((width >> level) / 4)) * Math.max(1, Math.ceil((height >> level) / 4)) * block * Math.max(1, depth >> level));
    const file = new Uint8Array(128 + images * chain.reduce((sum, bytes) => sum + bytes, 0));
    const header = new DataView(file.buffer);
    for (const [at, value] of [
        [0, 0x20534444], [4, 124], [12, height], [16, width], [24, depth], [28, mips], [76, 32], [80, 4], [84, format], [112, caps2],
    ] as const) {
        header.setUint32(at, value, true);
    }
    let at = 128;
    for (let image = 0; image < images; image++) chain.forEach((bytes, level) => {
        file.fill(level + 1, at, at + bytes);
        at += bytes;
    });
    return file;
}

function writeDds(...shape: Parameters<typeof dds>): number {
    const file = dds(...shape);
    rig.mem.set(file, FILE);
    return file.length;
}

/** Writes the path the way an A or a W function takes it and returns its address. */
function path(name: string, wide: boolean): number {
    const step = wide ? 2 : 1;
    rig.mem.fill(0, PATH, PATH + (name.length + 1) * step);
    [...name].forEach((char, i) => { rig.mem[PATH + i * step] = char.charCodeAt(0); });
    return PATH;
}

for (const [name, format] of [["DXT1", DXT1], ["DXT5", DXT5]] as const) {
    test(`the short form keeps a ${name} file in its own format, level for level`, async () => {
        const size = writeDds(32, 16, 4, format);
        expect(await call(NAME, rig.devicePtr, FILE, size, OUT)).toBe(D3D_OK);
        const texture = rig.u32(OUT);
        expect(await call("IDirect3DTexture9_GetLevelCount", texture)).toBe(4);
        for (let level = 0; level < 4; level++) {
            expect(await call("IDirect3DTexture9_GetLevelDesc", texture, level, DESC)).toBe(D3D_OK);
            expect(rig.u32(DESC)).toBe(format);
            expect(await call("IDirect3DTexture9_LockRect", texture, level, LOCK, 0, 0)).toBe(D3D_OK);
            const bits = rig.u32(LOCK + 4);
            expect(rig.mem[bits]).toBe(level + 1);
            expect(rig.mem[bits + 7]).toBe(level + 1);
            expect(await call("IDirect3DTexture9_UnlockRect", texture, level)).toBe(D3D_OK);
        }
    });
}

test("a missing argument or a file that is no image is refused", async () => {
    const size = writeDds(8, 8, 1, DXT1);
    expect(await call(NAME, 0, FILE, size, OUT)).toBe(INVALIDCALL);
    expect(await call(NAME, rig.devicePtr, 0, size, OUT)).toBe(INVALIDCALL);
    expect(await call(NAME, rig.devicePtr, FILE, 0, OUT)).toBe(INVALIDCALL);
    expect(await call(NAME, rig.devicePtr, FILE, size, 0)).toBe(INVALIDCALL);
    rig.mem.fill(0, FILE, FILE + 128);
    rig.mem.fill(0xff, OUT, OUT + 4);
    expect(await call(NAME, rig.devicePtr, FILE, size, OUT)).toBe(INVALIDDATA);
    expect(rig.u32(OUT)).toBe(0);
});

for (const suffix of ["A", "W", "ExA", "ExW"]) {
    const ex = suffix.startsWith("Ex"), wide = suffix.endsWith("W");
    const INFO = 0x3400;
    /** Width, Height and so on up to the palette, as the short form fills them in. */
    const argsOf = (kind: string): number[] => ex
        ? [...Array(kind === "Texture" ? 3 : kind === "CubeTexture" ? 2 : 4).fill(DEFAULT), 0, 0, 1, DEFAULT, DEFAULT, 0, INFO, 0]
        : [];

    test(`the ${suffix} forms read a file and keep its format`, async () => {
        files.set("tex/a.dds", dds(32, 16, 4, DXT5));
        files.set("tex/cube.dds", dds(8, 8, 2, DXT1, CUBE));
        files.set("tex/volume.dds", dds(8, 8, 2, DXT1, VOLUME, 4));
        for (const [kind, name, levels, format, type] of [
            ["Texture", "tex\\a.dds", 4, DXT5, 3], ["CubeTexture", "tex\\cube.dds", 2, DXT1, 5], ["VolumeTexture", "tex\\volume.dds", 2, DXT1, 4],
        ] as const) {
            expect(await call(`D3DXCreate${kind}FromFile${suffix}`, rig.devicePtr, path(name, wide), ...argsOf(kind), OUT)).toBe(D3D_OK);
            const texture = rig.u32(OUT);
            const iface = `IDirect3D${kind}9`;
            expect(await call(`${iface}_GetLevelCount`, texture)).toBe(levels);
            expect(await call(`${iface}_GetLevelDesc`, texture, 0, DESC)).toBe(D3D_OK);
            expect(rig.u32(DESC)).toBe(format);
            if (ex) expect([3, 4, 5].map(i => rig.u32(INFO + i * 4))).toEqual([levels, format, type]);
        }
        const image = `D3DXGetImageInfoFromFile${wide ? "W" : "A"}`;
        expect(await call(image, path("tex\\a.dds", wide), INFO)).toBe(D3D_OK);
        expect(Array.from({ length: 7 }, (_, i) => rig.u32(INFO + i * 4))).toEqual([32, 16, 1, 4, DXT5, 3, 4]);
    });

    test(`the ${suffix} forms answer a missing file and one that is no image with INVALIDDATA`, async () => {
        files.set("noise", new Uint8Array(16).fill(7));
        for (const name of ["missing.dds", "noise"]) {
            for (const kind of ["Texture", "CubeTexture", "VolumeTexture"]) {
                expect(await call(`D3DXCreate${kind}FromFile${suffix}`, rig.devicePtr, path(name, wide), ...argsOf(kind), OUT)).toBe(INVALIDDATA);
            }
            expect(await call(`D3DXGetImageInfoFromFile${wide ? "W" : "A"}`, path(name, wide), INFO)).toBe(INVALIDDATA);
        }
        expect(await call(`D3DXCreateTextureFromFile${suffix}`, rig.devicePtr, 0, ...argsOf("Texture"), OUT)).toBe(INVALIDCALL);
    });
}

test("a TGA has one level, and D3DX_FROM_FILE creates one", async () => {
    const tga = new Uint8Array(18 + 8 * 8 * 4);
    tga[2] = 2; tga[12] = 8; tga[14] = 8; tga[16] = 32; tga[17] = 0x28;
    tga.set([10, 20, 30, 0], 18);
    const INFO = 0x3400;
    rig.mem.set(tga, FILE);
    expect(await call("D3DXGetImageInfoFromFileInMemory", FILE, tga.length, INFO)).toBe(D3D_OK);
    expect(rig.u32(INFO + 12)).toBe(1);
    for (const [mips, levels] of [[DEFAULT, 4], [FROM_FILE, 1]] as const) {
        expect(await call(`${NAME}Ex`, rig.devicePtr, FILE, tga.length, DEFAULT, DEFAULT, mips, 0, 0, 1, DEFAULT, DEFAULT, 0, 0, 0, OUT)).toBe(D3D_OK);
        const texture = rig.u32(OUT);
        expect(await call("IDirect3DTexture9_GetLevelCount", texture)).toBe(levels);
        expect(await call("IDirect3DTexture9_LockRect", texture, 0, LOCK, 0, 0)).toBe(D3D_OK);
        // A texel with alpha 0 keeps its colour.
        expect(rig.u32(rig.u32(LOCK + 4))).toBe(0x001e140a);
        await call("IDirect3DTexture9_UnlockRect", texture, 0);
    }
});
