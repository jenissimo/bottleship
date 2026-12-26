/**
 * A Direct3D 8 texture keeps the pixels the game gave each of its levels, in a shader draw and in a
 * fixed-function one alike: every level is a mip of one GPU texture, and a write to a smaller one
 * reaches it without a write to level 0.
 */

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { guestMemoryBytes } from "../../src/worker/core/memory/guest-bytes";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { DDrawWebGPUExecutor } from "../../src/worker/backends/webgpu/ddraw/ddraw-backend-executor";
import { useWebGpuFlags } from "./helpers/scoped-globals";

useWebGpuFlags("GPUBufferUsage", "GPUTextureUsage");

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
/** The first texel of each level, as RGBA, and how often it was written. */
type FakeTexture = { format: string; mipLevelCount: number; width: number; height: number; texels: number[][]; writes: number };

const TEX = 0xa00, A8R8G8B8 = 21, P8 = 41;

let mem: Uint8Array, next: number, oldMem: unknown, systemSpy: { mockRestore(): void };
const queue = {
    submit() {},
    writeTexture(to: { texture: FakeTexture; mipLevel?: number }, data: Uint8Array) {
        to.texture.texels[to.mipLevel ?? 0] = [...data.subarray(0, 4)];
        to.texture.writes++;
    },
};
const device = {
    queue,
    createTexture: (d: { size: number[]; format: string; mipLevelCount: number }): Any => {
        const texture: Any = { format: d.format, mipLevelCount: d.mipLevelCount, width: d.size[0], height: d.size[1], texels: [], writes: 0 };
        texture.createView = (range?: { mipLevelCount?: number }) => ({ of: texture, levels: range?.mipLevelCount ?? d.mipLevelCount });
        return texture;
    },
    createCommandEncoder: () => ({ beginRenderPass: () => ({ end() {} }), finish: () => ({}) }),
};
const backend = { kind: "webgpu", getDevice: () => device, getQueue: () => queue };

beforeEach(() => {
    mem = new Uint8Array(0x40000); next = 0x1000;
    oldMem = (Mem as Any).memoryGetter;
    Mem.bind(() => mem);
    systemSpy = spyOn(System, "getInstance").mockReturnValue({
        process: {
            getModule: () => null, getCurrentMemory: () => mem,
            memory: { alloc: (n: number) => { const p = next; next += (n + 15) & ~15; return p; }, free() {} },
        },
        services: { render: { getBackend: () => backend } },
    } as unknown as System);
});
afterEach(() => { systemSpy.mockRestore(); Mem.bind(oldMem as never); });

function setup(width: number, height: number, format = A8R8G8B8) {
    const executor = Object.create(DDrawWebGPUExecutor.prototype) as Any;
    for (const [k, value] of Object.entries({
        deviceLost: false, currentEncoder: null, currentRenderPass: null, currentBatch: null, waitingDraws: null,
        encoderEpoch: 1, frameSerial: 1, textureEpochs: new WeakMap(), chainVersions: new WeakMap(), sampleViewCache: new WeakMap(), cpuHashFrame: new Map(),
        cpuContentHashes: new Map(), debugFlags: {}, renderStats: { texSyncs: 0 }, textureDrawDiagCount: 0,
        backend, device, queue,
        swapChainFormat: "bgra8unorm", setFfpFilterVocabulary() {}, resetBindFastPath() {}, tryAdoptFreshAliasUpload() {}, flush() {},
    })) Object.defineProperty(executor, k, { value, writable: true, configurable: true });
    executor.setBytesSource(guestMemoryBytes);
    const d = new D3D8DeviceAdapter(executor, 32, 32, backend as never) as Any;
    const bytes = format === P8 ? 1 : 4, storage: number[] = [];
    for (let level = 0; Math.max(width >> level, height >> level) >= 1; level++) {
        const w = Math.max(1, width >> level), h = Math.max(1, height >> level);
        storage[level] = d.allocateResourceStorage(w * h * bytes);
        const desc = { width: w, height: h, format, renderTarget: false };
        if (level === 0) { d.registerTexture(TEX, desc, storage[0]); d.registerSurfaceAlias(TEX + 4, TEX); continue; }
        d.registerSurface(TEX + 4 + level * 4, desc, storage[level]);
        d.attachTextureLevel(TEX, level, TEX + 4 + level * 4);
    }
    d.setTextureByPtr(0, TEX);
    return {
        d, executor, levels: storage.length,
        fill(level: number, value: number) {
            const size = Math.max(1, width >> level) * Math.max(1, height >> level) * bytes;
            mem.fill(value, storage[level]!, storage[level]! + size);
            d.noteTextureCpuWrite(TEX + 4 + level * 4);
        },
        /** What a shader draw samples now: the view's levels and the GPU texture behind it. */
        sample(): { levels: number; of: FakeTexture } {
            d.bakeTexturePalettes();
            d.programmable.syncTextures(d, executor);
            return d.programmable.stageViews[0];
        },
    };
}
const texel = (v: number): number[] => [v, v, v, v];

test("every level is a mip of one GPU texture, with the pixels the game wrote", () => {
    const s = setup(8, 8);
    for (let level = 0; level < s.levels; level++) s.fill(level, 0x10 + level);
    const view = s.sample();
    expect(view.levels).toBe(4);
    expect(view.of.mipLevelCount).toBe(4);
    expect(view.of.texels).toEqual([0x10, 0x11, 0x12, 0x13].map(texel));
    // The same texture, up to date: the next draw uploads nothing.
    const writes = view.of.writes;
    expect(s.sample()).toBe(view);
    expect(view.of.writes).toBe(writes);
    // The fixed-function path prepares its textures through the same call.
    s.executor.prepareStageTexture(0, s.d.stageTexForDraw(0));
    expect(view.of.writes).toBe(writes);
});

test("a smaller level written later reaches the GPU, without a write to level 0", () => {
    const s = setup(8, 8);
    for (let level = 0; level < s.levels; level++) s.fill(level, 1);
    const { of } = s.sample();
    mem.fill(0x77, s.d.stageTexForDraw(0).surfacePtr, s.d.stageTexForDraw(0).surfacePtr + 4);
    s.fill(2, 0x22);
    s.sample();
    expect(of.texels).toEqual([1, 1, 0x22, 1].map(texel));
});

test("a texture one texel high has all of its levels", () => {
    const s = setup(8, 1);
    for (let level = 0; level < s.levels; level++) s.fill(level, 0x20 + level);
    expect(s.sample().of.texels).toEqual([0x20, 0x21, 0x22, 0x23].map(texel));
});

test("a palette set after the pixels colours every level", () => {
    const s = setup(4, 4, P8);
    for (let level = 0; level < s.levels; level++) s.fill(level, level);
    const palette = Uint32Array.from({ length: 256 }, (_, i) => 0xff000000 | (0x40 + i));
    s.d.setPaletteEntries(0, palette);
    s.d.setCurrentTexturePalette(0);
    expect(s.sample().of.texels.map((t) => t[0])).toEqual([0x40, 0x41, 0x42]);
    s.d.setPaletteEntries(0, palette.map((c) => c + 0x10));
    expect(s.sample().of.texels.map((t) => t[0])).toEqual([0x50, 0x51, 0x52]);
});

test("a render target texture samples its full-size level", () => {
    const s = setup(8, 8);
    s.d.registerTexture(TEX + 0x100, { width: 8, height: 8, format: A8R8G8B8, renderTarget: true }, 0);
    s.d.registerSurface(TEX + 0x104, { width: 4, height: 4, format: A8R8G8B8, renderTarget: false }, s.d.allocateResourceStorage(64));
    s.d.attachTextureLevel(TEX + 0x100, 1, TEX + 0x104);
    s.d.setTextureByPtr(0, TEX + 0x100);
    expect(s.sample().levels).toBe(1);
});