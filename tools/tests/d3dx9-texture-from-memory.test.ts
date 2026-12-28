import { afterEach, beforeEach, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { D3dx9 } from "../../src/worker/modules/d3dx9";
import { makeRig, scopeRigToFile, type Rig } from "./helpers/d3d9-savestate-rig";
import { preserveComReleaseTracking, preserveComVtableOwners } from "./helpers/scoped-process-state";

scopeRigToFile();
preserveComReleaseTracking();
preserveComVtableOwners();

const D3D_OK = 0, INVALIDCALL = 0x8876086c, DXT1 = 0x31545844, DXT5 = 0x35545844;
const NAME = "D3DXCreateTextureFromFileInMemory";
const OUT = 0x300, DESC = 0x380, LOCK = 0x3c0, FILE = 0x4000;
const system = System.getInstance();
const scheduler = system.scheduler;
let rig: Rig;

beforeEach(async () => {
    rig = await makeRig({ split: false });
    system.scheduler = { getCurrentThreadId: () => 1 } as never;
    const d3dx = new D3dx9();
    d3dx.initialize(system.process!);
    Object.assign(rig.exports, d3dx.exports);
});
afterEach(() => {
    rig.off();
    system.scheduler = scheduler;
});

const call = async (name: string, ...args: number[]): Promise<number> => await rig.call(name, ...args) >>> 0;

function writeDds(width: number, height: number, mips: number, format: number): number {
    const block = format === DXT1 ? 8 : 16;
    const chain = Array.from({ length: mips }, (_, level) =>
        Math.max(1, Math.ceil((width >> level) / 4)) * Math.max(1, Math.ceil((height >> level) / 4)) * block);
    const file = new Uint8Array(128 + chain.reduce((sum, bytes) => sum + bytes, 0));
    const header = new DataView(file.buffer);
    for (const [at, value] of [[0, 0x20534444], [4, 124], [12, height], [16, width], [28, mips], [76, 32], [80, 4], [84, format]] as const) {
        header.setUint32(at, value, true);
    }
    let at = 128;
    chain.forEach((bytes, level) => {
        file.fill(level + 1, at, at + bytes);
        at += bytes;
    });
    rig.mem.set(file, FILE);
    return file.length;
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
    expect(await call(NAME, rig.devicePtr, FILE, size, OUT)).not.toBe(D3D_OK);
});
