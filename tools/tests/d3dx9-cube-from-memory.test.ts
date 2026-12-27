import { afterEach, beforeEach, expect, test } from "bun:test";
import { d3dx9Module } from "../../src/worker/api/d3dx9.api";
import { System } from "../../src/worker/core/system";
import { D3dx9 } from "../../src/worker/modules/d3dx9";
import { makeRig, scopeRigToFile, type Rig } from "./helpers/d3d9-savestate-rig";
import { preserveComReleaseTracking, preserveComVtableOwners } from "./helpers/scoped-process-state";

scopeRigToFile();
preserveComReleaseTracking();
preserveComVtableOwners();

const D3D_OK = 0, INVALIDCALL = 0x8876086c, DXT1 = 0x31545844, CUBE_CAPS = 0xfe00;
const NAME = "D3DXCreateCubeTextureFromFileInMemory";
const OUT = 0x300, LOCK = 0x3c0, FILE = 0x4000;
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

function writeDds(edge: number, mips: number, caps2: number): number {
    const chain = Array.from({ length: mips }, (_, level) => Math.max(1, Math.ceil((edge >> level) / 4)) ** 2 * 8);
    const faceBytes = chain.reduce((sum, bytes) => sum + bytes, 0);
    const file = new Uint8Array(128 + faceBytes * 6);
    const header = new DataView(file.buffer);
    for (const [at, value] of [[0, 0x20534444], [4, 124], [12, edge], [16, edge], [28, mips], [76, 32], [80, 4], [84, DXT1], [112, caps2]] as const) {
        header.setUint32(at, value, true);
    }
    for (let face = 0; face < 6; face++) {
        let at = 128 + face * faceBytes;
        chain.forEach((bytes, level) => {
            file.fill(face * 16 + level + 1, at, at + bytes);
            at += bytes;
        });
    }
    rig.mem.set(file, FILE);
    return file.length;
}

test("the short form creates the cube with every face and level of the file", async () => {
    const size = writeDds(16, 3, CUBE_CAPS);
    expect(await call(NAME, rig.devicePtr, FILE, size, OUT)).toBe(D3D_OK);
    const cube = rig.u32(OUT);
    expect(cube).not.toBe(0);
    expect(await call("IDirect3DCubeTexture9_GetLevelCount", cube)).toBe(3);
    for (let face = 0; face < 6; face++) {
        expect(await call("IDirect3DCubeTexture9_LockRect", cube, face, 0, LOCK, 0, 0)).toBe(D3D_OK);
        expect(rig.mem[rig.u32(LOCK + 4)]).toBe(face * 16 + 1);
        expect(await call("IDirect3DCubeTexture9_UnlockRect", cube, face, 0)).toBe(D3D_OK);
    }
});

test("a missing argument or a file that is no image is refused", async () => {
    const size = writeDds(8, 1, CUBE_CAPS);
    expect(await call(NAME, 0, FILE, size, OUT)).toBe(INVALIDCALL);
    expect(await call(NAME, rig.devicePtr, 0, size, OUT)).toBe(INVALIDCALL);
    expect(await call(NAME, rig.devicePtr, FILE, 0, OUT)).toBe(INVALIDCALL);
    expect(await call(NAME, rig.devicePtr, FILE, size, 0)).toBe(INVALIDCALL);
    rig.mem.fill(0, FILE, FILE + 128);
    expect(await call(NAME, rig.devicePtr, FILE, size, OUT)).not.toBe(D3D_OK);
});

test("it is declared with four arguments", () => {
    expect(d3dx9Module.functions.filter((f) => f.name === NAME)).toHaveLength(1);
    expect(d3dx9Module.functions.find((f) => f.name === NAME)!.params).toHaveLength(4);
});
