// D3DX surface, texture and shader-reflection entry points over the real D3D9 device model and a GPU
// that only stores bytes. Argument errors follow what Microsoft's d3dx9 answers.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { System } from "../../src/worker/core/system";
import { D3dx9 } from "../../src/worker/modules/d3dx9";
import { d3dx9Module } from "../../src/worker/api/d3dx9.api";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { makeRig, scopeRigToFile, type Rig } from "./helpers/d3d9-savestate-rig";
import { PS_TOKENS, VS_TOKENS } from "./helpers/d3d9-savestate-scene";
import { preserveComReleaseTracking, preserveComVtableOwners } from "./helpers/scoped-process-state";

scopeRigToFile();
preserveComReleaseTracking();
preserveComVtableOwners();

const D3D_OK = 0, INVALIDCALL = 0x8876086c, INVALIDDATA = 0x88760b59, E_FAIL = 0x80004005, DEFAULT = 0xffffffff;
const POOL_DEFAULT = 0, MANAGED = 1, RENDERTARGET = 1;
const A8R8G8B8 = 21, R5G6B5 = 23, X8R8G8B8 = 22, DXT1 = 0x31545844, P8 = 41, CxV8U8 = 117;
const NONE = 1, POINT = 2, BOX = 5;
const BMP = 0, DDS = 4, PFM = 8;

const OUT = 0x300, RECT = 0x380, RECT2 = 0x3a0, LOCK = 0x3c0, NAME = 0x600, TOKENS = 0x800, PICTURE = 0x4000, ESP = 0x2000;

const system = System.getInstance();
const saved = { scheduler: system.scheduler, fileSystem: system.fileSystem };
let rig: Rig;
let files: Map<string, Uint8Array>;
let guestCalls: { fn: number; args: number[]; complete(eax: number): number | null }[];

beforeEach(async () => {
    rig = await makeRig({ split: false });
    files = new Map();
    guestCalls = [];
    const callbackManager = {
        invokeCallback: (fn: number, args: number[], ...rest: unknown[]) => {
            const options = rest[5] as { directThunkReturn: { complete(eax: number): number | null } };
            guestCalls.push({ fn, args, complete: options.directThunkReturn.complete });
            return { callbackId: guestCalls.length };
        },
    };
    Object.assign(system.process!, { dispatcher: { callbackManager }, resetGeneration: 0 });
    system.fileSystem = { replaceFile: async (path: string, bytes: Uint8Array) => !!files.set(path, bytes) } as never;
    system.scheduler = { getCurrentThreadId: () => 1 } as never;
    const d3dx = new D3dx9();
    d3dx.initialize(system.process!);
    Object.assign(rig.exports, d3dx.exports);
    new DataView(rig.mem.buffer).setUint32(ESP, 0x1000, true);
});
afterEach(() => {
    rig.off();
    system.scheduler = saved.scheduler;
    system.fileSystem = saved.fileSystem;
});

const call = async (name: string, ...args: number[]): Promise<number> => await rig.call(name, ...args) >>> 0;
const poke = (at: number, ...words: number[]): number => {
    words.forEach((w, i) => new DataView(rig.mem.buffer).setUint32(at + i * 4, w, true));
    return at;
};
const rect = (at: number, l: number, t: number, r: number, b: number): number => poke(at, l, t, r, b);
const cstr = (text: string): number => { rig.mem.set([...text].map((c) => c.charCodeAt(0)).concat(0), NAME); return NAME; };

async function create(kind: "Texture" | "CubeTexture" | "VolumeTexture", ...args: number[]): Promise<number> {
    expect(await call(`D3DXCreate${kind}`, rig.devicePtr, ...args, OUT)).toBe(D3D_OK);
    return rig.u32(OUT);
}
const texture = (w: number, h: number, levels = 1, format = A8R8G8B8, pool = MANAGED, usage = 0) => create("Texture", w, h, levels, usage, format, pool);
async function surfaceOf(tex: number, level = 0): Promise<number> {
    expect(await call("IDirect3DTexture9_GetSurfaceLevel", tex, level, OUT)).toBe(D3D_OK);
    return rig.u32(OUT);
}
async function desc(tex: number, level = 0) {
    expect(await call("IDirect3DTexture9_GetLevelDesc", tex, level, OUT)).toBe(D3D_OK);
    const [format, , , pool, , , width, height] = Array.from({ length: 8 }, (_u, i) => rig.u32(OUT + i * 4));
    return { format, pool, width, height, levels: await call("IDirect3DTexture9_GetLevelCount", tex) };
}
async function texels(tex: number, level = 0, prefix = "IDirect3DTexture9", ...face: number[]): Promise<number[]> {
    const { width, height } = await desc(tex, level).catch(() => ({ width: 0, height: 0 }));
    expect(await call(`${prefix}_LockRect`, tex, ...face, level, LOCK, 0, 0)).toBe(D3D_OK);
    const pitch = rig.u32(LOCK), bits = rig.u32(LOCK + 4);
    const out: number[] = [];
    for (let y = 0; y < height!; y++) for (let x = 0; x < width!; x++) out.push(rig.u32(bits + y * pitch + x * 4));
    expect(await call(`${prefix}_UnlockRect`, tex, ...face, level)).toBe(D3D_OK);
    return out;
}

describe("D3DXCreate*Texture", () => {
    test("fills in the defaults and hands back a texture the device can hold", async () => {
        expect(await desc(await texture(DEFAULT, DEFAULT, 0, 0))).toEqual({ format: A8R8G8B8, pool: MANAGED, width: 256, height: 256, levels: 9 });
        expect(await desc(await texture(0, 0, 20))).toMatchObject({ width: 1, height: 1, levels: 1 });
        expect(await desc(await texture(DEFAULT, 64, 9))).toMatchObject({ width: 64, height: 64, levels: 7 });
        expect(await desc(await texture(9, 2, 1, DXT1))).toMatchObject({ format: DXT1, width: 12, height: 4 });
    });

    test("a NULL device or result and the usages of vertex buffers are invalid", async () => {
        expect(await call("D3DXCreateTexture", 0, 4, 4, 1, 0, 0, MANAGED, OUT)).toBe(INVALIDCALL);
        expect(await call("D3DXCreateTexture", rig.devicePtr, 4, 4, 1, 0, 0, MANAGED, 0)).toBe(INVALIDCALL);
        for (const usage of [0x8, 0x20, 0x40, 0x80, 0x100]) {
            expect(await call("D3DXCreateTexture", rig.devicePtr, 4, 4, 1, usage, 0, MANAGED, OUT)).toBe(INVALIDCALL);
        }
    });

    test("cubes and volumes have their own shape", async () => {
        const cube = await create("CubeTexture", 8, 0, 0, A8R8G8B8, MANAGED);
        expect(await call("IDirect3DCubeTexture9_GetLevelCount", cube)).toBe(4);
        const volume = await create("VolumeTexture", 8, 4, DEFAULT, 0, 0, A8R8G8B8, MANAGED);
        expect(await call("IDirect3DVolumeTexture9_GetLevelDesc", volume, 0, OUT)).toBe(D3D_OK);
        expect([rig.u32(OUT + 16), rig.u32(OUT + 20), rig.u32(OUT + 24)]).toEqual([8, 4, 1]);
    });

    test("the requirement checks write back what creation would use", async () => {
        poke(0x700, DEFAULT, 63, 0, 0);
        expect(await call("D3DXCheckTextureRequirements", rig.devicePtr, 0x700, 0x704, 0x708, 0, 0x70c, POOL_DEFAULT)).toBe(D3D_OK);
        expect([0x700, 0x704, 0x708, 0x70c].map((at) => rig.u32(at))).toEqual([63, 63, 6, A8R8G8B8]);
        expect(await call("D3DXCheckTextureRequirements", 0, 0, 0, 0, DEFAULT, 0, POOL_DEFAULT)).toBe(INVALIDCALL);
        // Formats the device refuses: the replacement has alpha if the wish had it.
        const instead = async (format: number) => {
            poke(0x70c, format);
            expect(await call("D3DXCheckTextureRequirements", rig.devicePtr, 0, 0, 0, 0, 0x70c, POOL_DEFAULT)).toBe(D3D_OK);
            return rig.u32(0x70c);
        };
        expect([await instead(P8), await instead(CxV8U8)]).toEqual([A8R8G8B8, X8R8G8B8]);
    });
});

describe("D3DXLoadSurfaceFromMemory", () => {
    test("converts into the rectangle and leaves the rest alone", async () => {
        const tex = await texture(4, 4), surface = await surfaceOf(tex);
        new Uint16Array(rig.mem.buffer, PICTURE, 4).set([0xf800, 0x07e0, 0x001f, 0xffff]);
        const load = (...o: number[]) => call("D3DXLoadSurfaceFromMemory", surface, 0, o[0]!, PICTURE, R5G6B5, 4, 0, o[1]!, NONE, 0);
        expect(await load(rect(RECT, 1, 1, 3, 3), rect(RECT2, 0, 0, 2, 2))).toBe(D3D_OK);
        expect(await texels(tex)).toEqual([
            0, 0, 0, 0, 0, 0xffff0000, 0xff00ff00, 0, 0, 0xff0000ff, 0xffffffff, 0, 0, 0, 0, 0,
        ]);
    });

    test("a source rectangle may start before the pointer", async () => {
        const tex = await texture(1, 1), surface = await surfaceOf(tex);
        poke(PICTURE, 0x11111111, 0x22222222, 0x33333333, 0x44444444);
        expect(await call("D3DXLoadSurfaceFromMemory", surface, 0, 0, PICTURE + 12, A8R8G8B8, 8, 0, rect(RECT, -1, -1, 0, 0), NONE, 0)).toBe(D3D_OK);
        expect(await texels(tex)).toEqual([0x11111111]);
    });

    test("writing only a lower level is enough to upload the texture again", async () => {
        const tex = await texture(4, 4, 0), lower = await surfaceOf(tex, 1);
        const store = (rig.device as unknown as { textures: { getIndex(p: number): number; isDirty(i: number): boolean; setDirty(i: number, on: boolean): void } }).textures;
        const index = store.getIndex(tex);
        store.setDirty(index, false);
        poke(PICTURE, 1, 2, 3, 4);
        expect(await call("D3DXLoadSurfaceFromMemory", lower, 0, 0, PICTURE, A8R8G8B8, 8, 0, rect(RECT, 0, 0, 2, 2), NONE, 0)).toBe(D3D_OK);
        expect(await texels(tex, 1)).toEqual([1, 2, 3, 4]);
        expect(store.isDirty(index)).toBe(true);
    });

    test("argument errors", async () => {
        const surface = await surfaceOf(await texture(256, 256));
        const whole = rect(RECT2, 0, 0, 2, 2);
        const load = (o: { dest?: number; to?: number; mem?: number; format?: number; from?: number; filter?: number }) => call("D3DXLoadSurfaceFromMemory",
            o.dest ?? surface, 0, o.to ?? 0, o.mem ?? PICTURE, o.format ?? A8R8G8B8, 8, 0, o.from ?? whole, o.filter ?? NONE, 0);
        expect(await load({ dest: 0 })).toBe(INVALIDCALL);
        expect(await load({ mem: 0 })).toBe(INVALIDCALL);
        expect(await load({ from: 0 })).toBe(INVALIDCALL);
        expect(await load({ format: 0 })).toBe(E_FAIL);
        for (const filter of [0, 6, 0xffff, 0xfffffffe]) expect(await load({ filter })).toBe(INVALIDCALL);
        for (const [l, t, r, b] of [[1, 0, 0, 1], [0, 0, 257, 1], [-1, 0, 1, 1], [257, 257, 257, 257]] as const) {
            expect(await load({ to: rect(RECT, l, t, r, b) })).toBe(INVALIDCALL);
        }
        const empty = rect(RECT, 0, 0, 0, 0);
        expect(await load({ to: empty })).toBe(D3D_OK);
        expect(await load({ to: empty, filter: POINT })).toBe(E_FAIL);
    });
});

describe("D3DXLoadSurfaceFromSurface", () => {
    test("scales between textures and honours the colour key", async () => {
        const from = await surfaceOf(await texture(2, 1)), tex = await texture(4, 1), to = await surfaceOf(tex);
        poke(PICTURE, 0xffff00ff, 0xff123456);
        expect(await call("D3DXLoadSurfaceFromMemory", from, 0, 0, PICTURE, A8R8G8B8, 8, 0, rect(RECT, 0, 0, 2, 1), NONE, 0)).toBe(D3D_OK);
        expect(await call("D3DXLoadSurfaceFromSurface", to, 0, 0, from, 0, 0, POINT, 0xffff00ff)).toBe(D3D_OK);
        expect(await texels(tex)).toEqual([0, 0, 0xff123456, 0xff123456]);
        expect(await call("D3DXLoadSurfaceFromSurface", 0, 0, 0, from, 0, 0, POINT, 0)).toBe(INVALIDCALL);
        expect(await call("D3DXLoadSurfaceFromSurface", to, 0, 0, 0, 0, 0, POINT, 0)).toBe(INVALIDCALL);
        expect(await call("D3DXLoadSurfaceFromSurface", to, 0, 0, from, 0, 0, 0, 0)).toBe(INVALIDCALL);
    });

    test("a render target is read back from the GPU first", async () => {
        const target = await surfaceOf(await texture(8, 8, 1, A8R8G8B8, POOL_DEFAULT, RENDERTARGET));
        const drawn = rig.gpu.textures.at(-1)!;
        for (let i = 0; i < 64; i++) drawn.data.set([i, 100 + i, 200 - i, 255], i * 4);
        const tex = await texture(8, 8), to = await surfaceOf(tex);
        expect(await call("D3DXLoadSurfaceFromSurface", to, 0, 0, target, 0, 0, NONE, 0)).toBe(D3D_OK);
        const [first, last] = drawn.format.startsWith("bgra") ? [0xffc86400, 0xff89a33f] : [0xff0064c8, 0xff3fa389];
        const copied = await texels(tex);
        expect([copied[0], copied[63]]).toEqual([first, last]);
    });
});

describe("D3DXFilterTexture", () => {
    test("builds every level below the chosen one", async () => {
        const tex = await texture(4, 4, 0), top = await surfaceOf(tex);
        poke(PICTURE, ...Array.from({ length: 16 }, (_u, i) => (i % 4 < 2 ? 0xff000000 : 0xff404040)));
        expect(await call("D3DXLoadSurfaceFromMemory", top, 0, 0, PICTURE, A8R8G8B8, 16, 0, rect(RECT, 0, 0, 4, 4), NONE, 0)).toBe(D3D_OK);
        expect(await call("D3DXFilterTexture", tex, 0, DEFAULT, BOX)).toBe(D3D_OK);
        expect(await texels(tex, 1)).toEqual([0xff000000, 0xff404040, 0xff000000, 0xff404040]);
        expect(await texels(tex, 2)).toEqual([0xff202020]);
        expect(await call("D3DXFilterTexture", tex, 0, 3, BOX)).toBe(INVALIDCALL);
        expect(await call("D3DXFilterTexture", tex, 0, 0, 0)).toBe(INVALIDCALL);
        expect(await call("D3DXFilterTexture", 0, 0, 0, BOX)).toBe(INVALIDCALL);
    });

    test("other formats go through the general filter", async () => {
        const tex = await texture(2, 2, 0, R5G6B5), top = await surfaceOf(tex);
        poke(PICTURE, 0xffff0000, 0xffff0000, 0xffff0000, 0xffff0000);
        expect(await call("D3DXLoadSurfaceFromMemory", top, 0, 0, PICTURE, A8R8G8B8, 8, 0, rect(RECT, 0, 0, 2, 2), NONE, 0)).toBe(D3D_OK);
        expect(await call("D3DXFilterTexture", tex, 0, 0, DEFAULT)).toBe(D3D_OK);
        expect((await texels(tex, 1))[0]! & 0xffff).toBe(0xf800);
    });
});

describe("D3DXSave*", () => {
    const painted = async (levels = 1): Promise<number> => {
        const tex = await texture(2, 2, levels);
        poke(PICTURE, 0xffff0000, 0xff00ff00, 0xff0000ff, 0x80ffffff);
        await call("D3DXLoadSurfaceFromMemory", await surfaceOf(tex), 0, 0, PICTURE, A8R8G8B8, 8, 0, rect(RECT, 0, 0, 2, 2), NONE, 0);
        return tex;
    };

    test("writes the rectangle under the ANSI or wide name", async () => {
        const surface = await surfaceOf(await painted());
        expect(await call("D3DXSaveSurfaceToFileA", cstr("a.bmp"), BMP, surface, 0, rect(RECT, 1, 0, 2, 2))).toBe(D3D_OK);
        const file = files.get("a.bmp")!;
        expect([...new Uint32Array(file.slice(54).buffer)]).toEqual([0x80ffffff, 0xff00ff00]);
        rig.mem.set([0x62, 0, 0x2e, 0, 0x70, 0, 0, 0], NAME);
        expect(await call("D3DXSaveSurfaceToFileW", NAME, DDS, surface, 0, 0)).toBe(D3D_OK);
        expect(files.get("b.p")!.length).toBe(128 + 16);
    });

    test("argument errors", async () => {
        const surface = await surfaceOf(await painted());
        const save = (name: number, format: number, from: number, at = 0) => call("D3DXSaveSurfaceToFileA", name, format, from, 0, at);
        expect(await save(0, BMP, surface)).toBe(INVALIDCALL);
        expect(await save(cstr("x"), BMP, 0)).toBe(INVALIDCALL);
        expect(await save(NAME, PFM + 1, surface)).toBe(INVALIDCALL);
        for (const [l, t, r, b] of [[0, 0, 4, 4], [2, 0, 1, 2], [0, 2, 2, 1], [-1, -1, 2, 2]] as const) {
            expect(await save(NAME, BMP, surface, rect(RECT, l, t, r, b))).toBe(INVALIDCALL);
        }
        expect(await save(NAME, BMP, surface, rect(RECT, 0, 0, 0, 0))).toBe(D3D_OK);
        expect(files.size).toBe(1);
    });

    test("a texture goes into a DDS with all of its levels, into anything else with the first", async () => {
        const tex = await painted(0);
        expect(await call("D3DXFilterTexture", tex, 0, 0, BOX)).toBe(D3D_OK);
        expect(await call("D3DXSaveTextureToFileA", cstr("t.dds"), DDS, tex, 0)).toBe(D3D_OK);
        expect([files.get("t.dds")!.length, files.get("t.dds")![28]]).toEqual([128 + 16 + 4, 2]);
        expect(await call("D3DXSaveTextureToFileA", cstr("t.bmp"), BMP, tex, 0)).toBe(D3D_OK);
        expect(files.get("t.bmp")!.length).toBe(54 + 16);
        const cube = await create("CubeTexture", 4, 1, 0, A8R8G8B8, MANAGED);
        expect(await call("D3DXSaveTextureToFileA", cstr("c.dds"), DDS, cube, 0)).toBe(D3D_OK);
        expect(files.get("c.dds")!.length).toBe(128 + 6 * 64);
        const volume = await create("VolumeTexture", 4, 4, 4, 1, 0, A8R8G8B8, MANAGED);
        expect(await call("D3DXSaveTextureToFileA", cstr("v.dds"), DDS, volume, 0)).toBe(D3D_OK);
        expect(files.get("v.dds")!.length).toBe(128 + 4 * 64);
    });
});

describe("D3DXFill*Texture", () => {
    /** Runs the pending guest calls on the shipped x86 translator until the API returns. */
    async function runGuest(): Promise<number> {
        const wasm = fileURLToPath(new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url));
        const machine = new BottleShipMachine(await WwtCompiler.fromBytes(await Bun.file(wasm).arrayBuffer(), "fast"), rig.mem.length);
        await machine.init();
        try {
            machine.codeEnd = () => rig.mem.length;
            machine.onPreempt = () => false;
            machine.onFault = (_cpu, code, eip) => { throw new Error(`fault 0x${(code >>> 0).toString(16)} at 0x${eip.toString(16)}`); };
            for (;;) {
                const { fn, args, complete } = guestCalls.shift()!;
                for (let at = args[0]!; at < args[1]!; at += 32) asked.push({ position: vector(at + 16), size: vector(args[2]!) });
                const ram = new Uint8Array(machine.memory.buffer, 0, rig.mem.length), view = new DataView(machine.memory.buffer);
                ram.set(rig.mem.subarray(0x1000), 0x1000);
                const cpu = machine.newCpu(), registers = cpu + machine.abi.cpu.GPR;
                const esp = STACK - 4 * (args.length + 1);
                [machine.stopAddress, ...args].forEach((v, i) => view.setUint32(esp + i * 4, v, true));
                [0, 1, 2, 3, esp, 5, 6, 7].forEach((v, i) => view.setUint32(registers + i * 4, v, true));
                view.setUint32(cpu + machine.abi.cpu.PREEMPT_AT, 0xffffffff, true);
                expect(machine.run(cpu, fn)).toBe(machine.stopAddress);
                // The callee pops its arguments and gives back ebx, ebp, esi and edi.
                expect([3, 4, 5, 6, 7].map((i) => view.getUint32(registers + i * 4, true))).toEqual([3, STACK, 5, 6, 7]);
                rig.mem.set(new Uint8Array(machine.memory.buffer, 0x1000, rig.mem.length - 0x1000), 0x1000);
                const hr = complete(0);
                if (hr !== null) return hr >>> 0;
            }
        } finally {
            machine.dispose();
        }
    }

    /** Position and texel size of every texel the guest was asked for. */
    let asked: { position: number[]; size: number[] }[];
    const FUNCTION = 0x300000, COUNTER = 0x301000, STACK = 0x310000;
    /** out = (position.x, position.y, position.z, size.x); ++*pData; with `third` false z is size.y instead. */
    function writeFunction(third: boolean): void {
        rig.mem.set([
            0x8b, 0x44, 0x24, 0x04, 0x8b, 0x4c, 0x24, 0x08,                 // mov eax, [esp+4]; mov ecx, [esp+8]
            0x8b, 0x11, 0x89, 0x10, 0x8b, 0x51, 0x04, 0x89, 0x50, 0x04,     // eax[0..1] = ecx[0..1]
            0x8b, 0x51, 0x08, 0x89, 0x50, 0x08,                             // eax[2] = ecx[2]
            0x8b, 0x4c, 0x24, 0x0c, 0x8b, 0x11, 0x89, 0x50, 0x0c,           // mov ecx, [esp+12]; eax[3] = ecx[0]
            ...(third ? [] : [0x8b, 0x51, 0x04, 0x89, 0x50, 0x08]),         // eax[2] = ecx[1]
            0x8b, 0x4c, 0x24, 0x10, 0xff, 0x01, 0xc2, 0x10, 0x00,           // mov ecx, [esp+16]; inc [ecx]; ret 16
        ], FUNCTION);
        poke(COUNTER, 0);
        asked = [];
    }
    const vector = (at: number): number[] => [...new Float32Array(rig.mem.slice(at, at + 12).buffer)].map((v) => v + 0);

    test("asks for every texel of every level at its centre", async () => {
        writeFunction(false);
        const tex = await texture(4, 2, 0, A8R8G8B8);
        await rig.call("D3DXFillTexture", tex, FUNCTION, COUNTER);
        expect(await runGuest()).toBe(D3D_OK);
        expect(rig.u32(COUNTER)).toBe(8 + 2 + 1);
        const byte = (v: number): number => Math.trunc(v * 255 + 0.5);
        const color = (w: number, h: number) => Array.from({ length: w * h }, (_u, i) =>
            ((byte(1 / w) << 24 | byte((i % w + 0.5) / w) << 16 | byte((Math.floor(i / w) + 0.5) / h) << 8 | byte(1 / h)) >>> 0));
        expect(await texels(tex, 0)).toEqual(color(4, 2));
        expect(await texels(tex, 1)).toEqual(color(2, 1));
        expect(await texels(tex, 2)).toEqual(color(1, 1));
    });

    test("a cube asks for directions, face by face", async () => {
        writeFunction(true);
        const cube = await create("CubeTexture", 1, 1, 0, A8R8G8B8, MANAGED);
        await rig.call("D3DXFillCubeTexture", cube, FUNCTION, COUNTER);
        expect(await runGuest()).toBe(D3D_OK);
        expect(rig.u32(COUNTER)).toBe(6);
        expect(asked.map((a) => a.position)).toEqual([[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]);
        // One texel is two units wide, except along the axis the face looks at.
        expect(asked.map((a) => a.size)).toEqual([[0, 2, 2], [0, 2, 2], [2, 0, 2], [2, 0, 2], [2, 2, 0], [2, 2, 0]]);
        const stored = [];
        for (let face = 0; face < 6; face++) {
            expect(await call("IDirect3DCubeTexture9_LockRect", cube, face, 0, LOCK, 0, 0)).toBe(D3D_OK);
            stored.push(rig.u32(rig.u32(LOCK + 4)));
            await call("IDirect3DCubeTexture9_UnlockRect", cube, face, 0);
        }
        expect(stored).toEqual([0x00ff0000, 0, 0xff00ff00, 0xff000000, 0xff0000ff, 0xff000000]);
        guestCalls = [];
        asked = [];
        const wide = await create("CubeTexture", 2, 1, 0, A8R8G8B8, MANAGED);
        await rig.call("D3DXFillCubeTexture", wide, FUNCTION, COUNTER);
        expect(await runGuest()).toBe(D3D_OK);
        // The first texel, top left, of each face.
        expect(asked.filter((_a, i) => i % 4 === 0).map((a) => a.position)).toEqual([
            [1, 0.5, 0.5], [-1, 0.5, -0.5], [-0.5, 1, -0.5], [-0.5, -1, 0.5], [-0.5, 0.5, 1], [0.5, 0.5, -1],
        ]);
    });

    test("a volume adds the depth, and must be one the application could lock", async () => {
        writeFunction(true);
        const volume = await create("VolumeTexture", 2, 1, 4, 1, 0, A8R8G8B8, MANAGED);
        await rig.call("D3DXFillVolumeTexture", volume, FUNCTION, COUNTER);
        expect(await runGuest()).toBe(D3D_OK);
        expect(await call("IDirect3DVolumeTexture9_LockBox", volume, 0, LOCK, 0, 0)).toBe(D3D_OK);
        const slice = rig.u32(LOCK + 4), bits = rig.u32(LOCK + 8);
        expect(asked[0]).toEqual({ position: [0.25, 0.5, 0.125], size: [0.5, 1, 0.25] });
        expect(asked[7]!.position).toEqual([0.75, 0.5, 0.875]);
        expect([rig.u32(bits), rig.u32(bits + 3 * slice + 4)]).toEqual([0x80408020, 0x80bf80df]);
        const hidden = await create("VolumeTexture", 2, 1, 4, 1, 0, A8R8G8B8, POOL_DEFAULT);
        expect(await call("D3DXFillVolumeTexture", hidden, FUNCTION, 0)).toBe(INVALIDCALL);
    });

    test("NULL and the wrong kind of texture are invalid", async () => {
        const tex = await texture(1, 1);
        expect(await call("D3DXFillTexture", 0, FUNCTION, 0)).toBe(INVALIDCALL);
        expect(await call("D3DXFillTexture", tex, 0, 0)).toBe(INVALIDCALL);
        expect(await call("D3DXFillCubeTexture", tex, FUNCTION, 0)).toBe(INVALIDCALL);
        expect(await call("D3DXFillVolumeTexture", tex, FUNCTION, 0)).toBe(INVALIDCALL);
        expect(guestCalls).toHaveLength(0);
    });
});

describe("shader semantics", () => {
    const DCL = 0x0200001f, dcl = (usage: number, index: number, register: number) => [DCL, (0x80000000 | index << 16 | usage) >>> 0, register];
    async function semantics(which: "Input" | "Output", tokens: number[]): Promise<number[][]> {
        poke(TOKENS, ...tokens);
        expect(await call(`D3DXGetShader${which}Semantics`, TOKENS, 0, OUT)).toBe(D3D_OK);
        const count = rig.u32(OUT);
        poke(OUT, 0);
        expect(await call(`D3DXGetShader${which}Semantics`, TOKENS, PICTURE, OUT)).toBe(D3D_OK);
        expect(rig.u32(OUT)).toBe(count);
        return Array.from({ length: count }, (_u, i) => [rig.u32(PICTURE + i * 8), rig.u32(PICTURE + i * 8 + 4)]);
    }

    test("a vertex shader: declared inputs, outputs by what their registers mean", async () => {
        expect(await semantics("Input", VS_TOKENS)).toEqual([[0, 0]]);
        expect(await semantics("Output", VS_TOKENS)).toEqual([[0, 0]]);
        const MOV = 0x02000001, V0 = 0x90e40000;
        const outputs = [0xfffe0200, ...dcl(3, 1, 0x900f0000),
            MOV, 0xc00f0002, V0, MOV, 0xc00f0000, V0, MOV, 0xc00f0001, V0, MOV, 0xd00f0001, V0, MOV, 0xe00f0000, V0, 0xffff];
        expect(await semantics("Input", outputs)).toEqual([[3, 1]]);
        // oT0, oD1, oPos, oFog, oPts: native lists them by register file, whatever the code's order.
        expect(await semantics("Output", outputs)).toEqual([[5, 0], [10, 1], [0, 0], [11, 0], [4, 0]]);
        const model3 = [0xfffe0300, ...dcl(0, 0, 0x900f0000), ...dcl(5, 3, 0xe00f0000), ...dcl(0, 0, 0xe00f0001), MOV, 0xe00f0001, V0, 0xffff];
        expect(await semantics("Output", model3)).toEqual([[5, 3], [0, 0]]);
    });

    test("a pixel shader: colours, coordinates and depth", async () => {
        expect(await semantics("Output", PS_TOKENS)).toEqual([[10, 0]]);
        const model1 = [0xffff0101, 0x00000042, 0xb00f0000, 0x00000002, 0x800f0000, 0x90e40000, 0xb0e40000, 0xffff];
        expect(await semantics("Input", model1)).toEqual([[5, 0], [10, 0]]);
        expect(await semantics("Output", model1)).toEqual([[10, 0]]);
        const model3 = [0xffff0300, ...dcl(5, 2, 0x900f0000), ...dcl(0, 0, 0x90031000),
            0x02000001, 0x800f0801, 0x90e40000, 0x02000001, 0x900f0800, 0x90ff0000, 0xffff];
        expect(await semantics("Input", model3)).toEqual([[5, 2]]);     // vPos is no semantic
        expect(await semantics("Output", model3)).toEqual([[10, 1], [12, 0]]);
    });

    test("NULL, no shader at all, and a version nobody knows", async () => {
        expect(await call("D3DXGetShaderInputSemantics", 0, 0, 0)).toBe(INVALIDCALL);
        expect(await call("D3DXGetShaderInputSemantics", poke(TOKENS, 0x00000200), 0, 0)).toBe(INVALIDDATA);
        expect(await semantics("Input", [0xfffe0400, 0xffff])).toEqual([]);
    });
});

test("D3DXFloat32To16Array and back: exponent 31 is one more binade, not infinity (native)", async () => {
    const singles = [0x479c4000, 0x477fdf00, 0x477ff000, 0x47800000, 0xc79c4000, 0x7f800000, 0xff800000, 0x80000000, 0x330007ff, 0x3f800000];
    poke(PICTURE, ...singles);
    expect(await call("D3DXFloat32To16Array", OUT, PICTURE, singles.length)).toBe(OUT);
    const halves = [...new Uint16Array(rig.mem.slice(OUT, OUT + singles.length * 2).buffer)];
    expect(halves).toEqual([0x7ce2, 0x7bff, 0x7c00, 0x7c00, 0xfce2, 0x7fff, 0xffff, 0x8000, 0, 0x3c00]);
    expect(await call("D3DXFloat16To32Array", PICTURE, OUT, singles.length)).toBe(PICTURE);
    expect([...new Float32Array(rig.mem.slice(PICTURE, PICTURE + 40).buffer)])
        .toEqual([80000, 65504, 65536, 65536, -80000, 131008, -131008, -0, 0, 1]);
    expect(await call("D3DXFloat16To32Array", PICTURE, 0, 0)).toBe(PICTURE);
});

test("every new entry point is declared and implemented", () => {
    const names = d3dx9Module.functions.map((f) => f.name);
    for (const name of ["D3DXCreateTexture", "D3DXFillVolumeTexture", "D3DXSaveTextureToFileInMemory", "D3DXGetShaderOutputSemantics"]) {
        expect(names).toContain(name);
    }
    expect(new Set(names).size).toBe(names.length);
});
