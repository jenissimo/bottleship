/**
 * IDirect3DBaseTexture8::SetLOD names the most detailed level the managed pool keeps in video
 * memory, and only that level and the smaller ones can be sampled. A game that streams textures
 * fills the small levels first and lowers the LOD as the larger ones arrive.
 */

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { D3D8TwinArena } from "../../src/worker/backends/webgpu/d3d8/d3d8-twin-arena";
import { createResourcesExports } from "../../src/worker/modules/d3d8/resources";
import { resourceToDevice, textureLevelSurfaces, textureMeta } from "../../src/worker/modules/d3d8/shared-state";
import { attachD3D8Split, splitFrontExecutor } from "../../src/worker/modules/d3d8/split";
import { resetSplitStreamForTests } from "../../src/worker/render/split/stream";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const TEX = 0xa00, LEVEL = [0xa10, 0xa14, 0xa18, 0xa1c];
const A8R8G8B8 = 21, FVF_XYZ_DIFFUSE = 0x042, TRIANGLES = 4;
const POOL_DEFAULT = 0, POOL_MANAGED = 1, POOL_SYSTEMMEM = 2;

const api = createResourcesExports();
const setLod = (lod: number) => api["IDirect3DTexture8_SetLOD"]!({} as never, mem, [TEX, lod]);
const getLod = () => api["IDirect3DTexture8_GetLOD"]!({} as never, mem, [TEX]);

let mem: Uint8Array, next: number, oldMem: unknown;
let systemSpy: { mockRestore(): void };

beforeEach(() => {
    resetSplitStreamForTests();
    mem = new Uint8Array(0x20000); next = 0x1000;
    oldMem = (Mem as Any).memoryGetter;
    Mem.bind(() => mem);
    systemSpy = spyOn(System, "getInstance").mockReturnValue({
        process: {
            getCurrentMemory: () => mem,
            memory: { alloc: (n: number) => { const p = next; next += (n + 15) & ~15; return p; }, free() {} },
        },
        services: { render: { getBackend: () => null } },
    } as unknown as System);
});
afterEach(() => {
    for (const map of [resourceToDevice, textureMeta, textureLevelSurfaces]) map.delete(TEX);
    systemSpy.mockRestore();
    Mem.bind(oldMem as never);
    resetSplitStreamForTests();
});

/** An 8x8 texture of four levels, and the largest level each draw may sample: its edge and first byte. */
function setup(pool = POOL_MANAGED, split = false) {
    const sampled: Array<{ edge: number; first: number } | null> = [];
    const executor = {
        renderStats: {}, setFfpFilterVocabulary() {}, setBytesSource() {}, flush() {}, scrubDraw: () => false,
        updateClipPlanes() {}, canUseDirectVertexInput: () => false,
        drawPrimitive(...args: Any[]) {
            const texture = args[7], lod = texture?.lod ?? 0;
            const level = lod ? texture.mipSublevels[lod - 1] : texture;
            sampled.push(level ? { edge: level.width, first: level.rgbaScratch[0] } : null);
        },
    };
    const drawing = new D3D8DeviceAdapter(executor as never, 32, 32, undefined, split ? "render" : "both");
    let device = drawing, replay = (): void => {};
    if (split) {
        const queue: Uint8Array[] = [];
        let handler: Any, client: Any;
        drawing.useTwinArena(new D3D8TwinArena());
        device = new D3D8DeviceAdapter(splitFrontExecutor(), 32, 32, undefined, "front");
        const dispatcher = {
            registerQueuePayloadHandler: (h: Any) => { handler = h; return 1; },
            setWbufSplitClient: (c: Any) => { client = c; },
            enqueuePayloadById: (_id: number, h0: number, h1: number, h2: number, h3: number,
                src: Uint8Array, off: number, len: number, tail: Uint8Array | null = null) => {
                const bytes = len + (tail?.length ?? 0);
                const rec = new Uint8Array(20 + ((bytes + 3) & ~3));
                new Uint32Array(rec.buffer).set([h0, h1, h2, h3, bytes]);
                rec.set(src.subarray(off, off + len), 20);
                if (tail) rec.set(tail, 20 + len);
                queue.push(rec);
                return true;
            },
            executeWbufQueue: () => {
                client.replayBegin();
                try { for (const rec of queue.splice(0)) { handler(rec, new Uint32Array(rec.buffer), 0); rec.fill(0xee); } } finally { client.replayEnd(); }
            },
        };
        attachD3D8Split(device, drawing, dispatcher as never);
        replay = dispatcher.executeWbufQueue;
    }
    const storage = LEVEL.map((_, level) => device.allocateResourceStorage((8 >> level) ** 2 * 4));
    const describe = (level: number) => ({ width: 8 >> level, height: 8 >> level, format: A8R8G8B8, renderTarget: false });
    device.registerTexture(TEX, describe(0), storage[0]!);
    device.registerSurfaceAlias(LEVEL[0]!, TEX);
    for (let level = 1; level < 4; level++) {
        device.registerSurface(LEVEL[level]!, describe(level), storage[level]!);
        device.attachTextureLevel(TEX, level, LEVEL[level]!);
    }
    resourceToDevice.set(TEX, device);
    textureMeta.set(TEX, { width: 8, height: 8, levels: 4, usage: 0, pool, format: A8R8G8B8, lod: 0 });
    textureLevelSurfaces.set(TEX, new Map(LEVEL.map((ptr, level) => [level, ptr])));
    const vb = device.allocateResourceStorage(48);
    device.registerVertexBuffer(0x900, vb, 48, FVF_XYZ_DIFFUSE, 0, 0);
    device.setFVF(FVF_XYZ_DIFFUSE);
    device.setStreamSource(0, 0x900, 16);
    return {
        device,
        fill: (level: number) => {
            mem.fill(0x10 + level, storage[level]!, storage[level]! + (8 >> level) ** 2 * 4);
            device.noteTextureCpuWrite(LEVEL[level]!);
        },
        /** What a draw with the texture as it is bound now samples. */
        draw: () => {
            expect(device.drawPrimitive(TRIANGLES, 0, 1)).toBe(0);
            replay();
            return sampled.splice(0).at(-1);
        },
    };
}

for (const split of [false, true]) {
    test(`a draw samples the texture from its LOD on${split ? ", through a split device's render twin" : ""}`, () => {
        const s = setup(POOL_MANAGED, split);
        s.fill(2);
        s.fill(3);
        expect(setLod(2)).toBe(0);
        s.device.setTextureByPtr(0, TEX);
        expect(s.draw()).toEqual({ edge: 2, first: 0x12 });

        // The larger level arrives while the texture is bound.
        s.fill(1);
        expect(s.draw()).toEqual({ edge: 2, first: 0x12 });
        expect(setLod(1)).toBe(2);
        expect(s.draw()).toEqual({ edge: 4, first: 0x11 });

        s.fill(0);
        expect(setLod(0)).toBe(1);
        expect(s.draw()).toEqual({ edge: 8, first: 0x10 });
        s.device.setTextureByPtr(0, 0);
        s.device.setTextureByPtr(0, TEX);
        expect(s.draw()).toEqual({ edge: 8, first: 0x10 });
    });
}

test("SetLOD returns the previous LOD and stops at the last level", () => {
    setup();
    expect(getLod()).toBe(0);
    expect(setLod(1)).toBe(0);
    expect(setLod(99)).toBe(1);
    expect(getLod()).toBe(3);
    expect(setLod(0xffffffff)).toBe(3);
    expect(setLod(0)).toBe(3);
    expect(getLod()).toBe(0);
});

for (const [name, pool] of [["default", POOL_DEFAULT], ["system memory", POOL_SYSTEMMEM]] as const) {
    test(`a texture in the ${name} pool has no LOD`, () => {
        const s = setup(pool);
        s.fill(0);
        s.device.setTextureByPtr(0, TEX);
        expect(setLod(2)).toBe(0);
        expect(setLod(1)).toBe(0);
        expect(getLod()).toBe(0);
        expect(s.draw()).toEqual({ edge: 8, first: 0x10 });
    });
}

test("a released texture takes its LOD along, and a new one at its address starts at level 0", () => {
    const s = setup();
    setLod(2);
    s.device.setTextureByPtr(0, TEX);
    s.device.releaseTexture(TEX);
    expect(s.draw()).toBe(null);
    s.device.registerTexture(TEX, { width: 16, height: 16, format: A8R8G8B8, renderTarget: false }, s.device.allocateResourceStorage(1024));
    s.device.setTextureByPtr(0, TEX);
    expect(s.draw()!.edge).toBe(16);
});
