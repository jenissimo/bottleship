/**
 * DirectDraw's GPU→CPU readbacks run on the shared readback service
 * (backends/webgpu/shared/gpu-readback.ts): the service owns staging, row alignment and the
 * stale-generation drop, DDraw supplies the landing. The compute-convert path needs the
 * service's GPU-side conversion hook, so the converted rows (already in the surface format)
 * reach the sink without a CPU convert.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import {
    readTextureRegion, textureReadbackCounters, type ReadbackConversion, type ReadbackConversionOutput,
} from "../../src/worker/backends/webgpu/shared/gpu-readback";
import { TextureConverter } from "../../src/worker/backends/webgpu/shared/texture-converter";
import { PixelFormat, convertRGBAToSurface, readSurfaceStateRGBA } from "../../src/worker/modules/ddraw/gpu-texture-utils";
import {
    readbackCounters, setAuthorityCpu, setAuthorityGpu, surfaceSyncManager,
} from "../../src/worker/modules/ddraw/surface-sync";
import { ddrawGpuWrites } from "../../src/worker/modules/ddraw/ddraw-gpu-writes";
import type { RenderSurface } from "../../src/worker/modules/ddraw/com-objects";
import { useWebGpuFlags } from "./helpers/scoped-globals";

useWebGpuFlags();

interface FakeBuffer { size: number; data: Uint8Array; destroyed: boolean; mapAsync(): Promise<void>;
    getMappedRange(o?: number, l?: number): ArrayBuffer; unmap(): void; destroy(): void }
interface FakeTexture { format: GPUTextureFormat; width: number; texels: Uint8Array }

/** A device whose queue runs copies synchronously; `hold` parks mapAsync until released. */
function fakeGpu() {
    const stats = { created: 0, textureCopies: 0, bufferCopies: 0 };
    let held: Array<() => void> | null = null;
    const device = {
        createBuffer({ size }: { size: number }): FakeBuffer {
            stats.created++;
            const data = new Uint8Array(size);
            return {
                size, data, destroyed: false,
                mapAsync: () => held ? new Promise<void>((r) => held!.push(r)) : Promise.resolve(),
                getMappedRange: (o = 0, l = size) => data.buffer.slice(o, o + l),
                unmap() {},
                destroy() { this.destroyed = true; },
            };
        },
        createCommandEncoder() {
            const ops: Array<() => void> = [];
            return {
                copyTextureToBuffer(src: { texture: FakeTexture; origin: { x: number; y: number } },
                    dst: { buffer: FakeBuffer; bytesPerRow: number }, extent: { width: number; height: number }) {
                    stats.textureCopies++;
                    ops.push(() => {
                        for (let y = 0; y < extent.height; y++) {
                            const from = ((src.origin.y + y) * src.texture.width + src.origin.x) * 4;
                            dst.buffer.data.set(src.texture.texels.subarray(from, from + extent.width * 4), y * dst.bytesPerRow);
                        }
                    });
                },
                copyBufferToBuffer(src: { data: Uint8Array }, so: number, dst: FakeBuffer, doff: number, size: number) {
                    stats.bufferCopies++;
                    ops.push(() => dst.data.set(src.data.subarray(so, so + size), doff));
                },
                finish: () => ({ ops }),
            };
        },
        queue: { submit(cmds: Array<{ ops: Array<() => void> }>) { for (const c of cmds) for (const op of c.ops) op(); } },
        pushErrorScope() {},
        popErrorScope: async () => null,
    };
    return {
        device: device as unknown as GPUDevice, stats,
        hold() { held = []; },
        release() { const h = held ?? []; held = null; for (const r of h) r(); },
    };
}

function texture(width: number, height: number, format: GPUTextureFormat): FakeTexture {
    const texels = new Uint8Array(width * height * 4);
    for (let i = 0; i < texels.length; i++) texels[i] = (i * 37 + 11) & 0xff;
    return { format, width, texels };
}

/** A conversion that "converts" to a fixed byte pattern, in the reverse shader's layout. */
function patternConversion(bytesPerPixel: number) {
    const log = { encoded: 0, released: 0 };
    const conversion: ReadbackConversion = {
        encode(_enc, _tex, region) {
            log.encoded++;
            const rowBytes = region.width * bytesPerPixel;
            const size = Math.ceil((rowBytes * region.height) / 4) * 4;
            const data = new Uint8Array(size);
            for (let i = 0; i < size; i++) data[i] = (i + 1) & 0xff;
            return { buffer: { data } as unknown as GPUBuffer, size, rowBytes };
        },
        release(_output: ReadbackConversionOutput) { log.released++; },
    };
    return { conversion, log };
}

let gpu: ReturnType<typeof fakeGpu>;
beforeEach(() => {
    gpu = fakeGpu();
    textureReadbackCounters.reset();
    readbackCounters.reset();
});

describe("readTextureRegion conversion hook", () => {
    test("hands the sink the converted rows, tightly packed, through the owner's pooled staging", async () => {
        const { conversion, log } = patternConversion(2);
        const owner = {};
        const tex = texture(8, 4, "rgba8unorm");
        const seen: Array<{ stride: number; rowBytes: number; height: number; first: number[] }> = [];
        const sink = (rows: Uint8Array, stride: number, rowBytes: number, height: number) => {
            seen.push({ stride, rowBytes, height, first: Array.from(rows.subarray(0, 4)) });
            return true;
        };
        const region = { x: 1, y: 1, width: 5, height: 3 };
        expect(await readTextureRegion(gpu.device, { owner, texture: tex as never, region, convert: conversion }, sink)).toBe(true);
        expect(await readTextureRegion(gpu.device, { owner, texture: tex as never, region, convert: conversion }, sink)).toBe(true);
        expect(seen[0]).toEqual({ stride: 10, rowBytes: 10, height: 3, first: [1, 2, 3, 4] });
        expect(gpu.stats).toMatchObject({ textureCopies: 0, bufferCopies: 2, created: 1 });
        expect(log).toEqual({ encoded: 2, released: 2 });
        expect(textureReadbackCounters).toMatchObject({ roundTrips: 2, bytesLanded: 60, failed: 0 });
    });

    test("a conversion that refuses fails the read without a copy, and a format without a layout is accepted", async () => {
        const refuse: ReadbackConversion = { encode: () => null, release: () => { throw new Error("nothing to release"); } };
        const depth = { ...texture(4, 4, "rgba8unorm"), format: "depth24plus" as GPUTextureFormat };
        expect(await readTextureRegion(gpu.device, {
            owner: {}, texture: depth as never, region: { x: 0, y: 0, width: 4, height: 4 }, convert: refuse,
        }, () => true)).toBe(false);
        expect(gpu.stats.bufferCopies).toBe(0);
        // The conversion owns the layout: the texture's own format needs none.
        const { conversion } = patternConversion(4);
        expect(await readTextureRegion(gpu.device, {
            owner: {}, texture: depth as never, region: { x: 0, y: 0, width: 4, height: 4 }, convert: conversion,
        }, () => true)).toBe(true);
    });

    test("a superseded generation drops the converted bytes and still releases the conversion", async () => {
        const { conversion, log } = patternConversion(4);
        let landed = false;
        expect(await readTextureRegion(gpu.device, {
            owner: {}, texture: texture(4, 4, "rgba8unorm") as never, region: { x: 0, y: 0, width: 4, height: 4 },
            convert: conversion, stillCurrent: () => false,
        }, () => { landed = true; return true; })).toBe(false);
        expect(landed).toBe(false);
        expect(log.released).toBe(1);
        expect(textureReadbackCounters.dropped).toBe(1);
    });
});

/** A TextureConverter over a recording device; only the reverse-conversion state is set up. */
function reverseConverter() {
    const created: Array<{ size: number; destroyed: boolean }> = [];
    const device = {
        createBuffer({ size }: { size: number }) {
            const b = { size, destroyed: false, destroy() { b.destroyed = true; } };
            created.push(b);
            return b;
        },
        createBindGroup: () => ({}),
        createBindGroupLayout: () => ({}),
        createShaderModule: () => ({}),
        createPipelineLayout: () => ({}),
        createComputePipeline: () => ({}),
    };
    const converter = Object.assign(Object.create(TextureConverter.prototype), {
        device, queue: { writeBuffer() {} },
        reverseResources: new WeakMap(), reverseConversions: new Map(),
        reversePipelineCache: new Map(), reverseBindGroupLayout: null,
    }) as TextureConverter;
    const encoder = () => {
        const rec = { clears: [] as number[][], dispatch: [] as number[][] };
        const enc = {
            clearBuffer: (_b: unknown, o: number, s: number) => rec.clears.push([o, s]),
            beginComputePass: () => ({
                setPipeline() {}, setBindGroup() {}, end() {},
                dispatchWorkgroups: (x: number, y: number) => rec.dispatch.push([x, y]),
            }),
        };
        return { enc: enc as unknown as GPUCommandEncoder, rec };
    };
    return { converter, created, encoder };
}

describe("TextureConverter.reverseConversion", () => {
    const tex = { createView: () => ({}) } as unknown as GPUTexture;

    test("16-bit targets pack two pixels per word, zeroed on the GPU first", () => {
        const { converter, encoder } = reverseConverter();
        const { enc, rec } = encoder();
        const out = converter.reverseConversion("bgra8unorm", PixelFormat.RGB565).encode(enc, tex, { x: 3, y: 2, width: 31, height: 3 })!;
        expect(out.size).toBe(Math.ceil((31 * 3) / 2) * 4);
        expect(out.rowBytes).toBe(62);
        expect(rec.clears).toEqual([[0, out.size]]);
        expect(rec.dispatch).toEqual([[2, 1]]);
    });

    test("32-bit targets need no clear; one conversion object per format pair", () => {
        const { converter, encoder } = reverseConverter();
        const { enc, rec } = encoder();
        const conv = converter.reverseConversion("rgba8unorm", PixelFormat.XRGB8888);
        expect(converter.reverseConversion("rgba8unorm", PixelFormat.XRGB8888)).toBe(conv);
        const out = conv.encode(enc, tex, { x: 0, y: 0, width: 20, height: 2 })!;
        expect(out).toMatchObject({ size: 160, rowBytes: 80 });
        expect(rec.clears).toEqual([]);
    });

    test("output buffers are pooled per shape; a concurrent read gets a throwaway freed on release", () => {
        const { converter, encoder } = reverseConverter();
        const conv = converter.reverseConversion("rgba8unorm", PixelFormat.ARGB8888);
        const region = { x: 0, y: 0, width: 16, height: 16 };
        const a = conv.encode(encoder().enc, tex, region)!;
        const b = conv.encode(encoder().enc, tex, region)!;
        expect(b.buffer).not.toBe(a.buffer);
        conv.release(b);
        expect((b.buffer as unknown as { destroyed: boolean }).destroyed).toBe(true);
        conv.release(a);
        expect((a.buffer as unknown as { destroyed: boolean }).destroyed).toBe(false);
        expect(conv.encode(encoder().enc, tex, region)!.buffer).toBe(a.buffer);
    });
});

// ── the migrated DDraw paths ────────────────────────────────────────────────────────────

const PTR = 0x2000;

function surface(width: number, height: number, pitch: number, format: RenderSurface["format"],
    tex: FakeTexture): RenderSurface {
    return {
        surfaceType: "render_surface", width, height, pitch, caps: 0, surfacePtr: PTR,
        surfacePtrAllocated: true, attachedSurfaceAddr: 0, format,
        gpuTexture: tex as unknown as GPUTexture, gpuTextureFormat: tex.format, mode: "GPU_ONLY", version: 0,
        gpuDirty: false, everLocked: false, lastUploadVersion: -1, writeGeneration: 0,
    } as unknown as RenderSurface;
}

const RGB565 = { flags: 0x40, bpp: 16, rMask: 0xf800, gMask: 0x07e0, bMask: 0x001f, aMask: 0 };
const XRGB8888 = { flags: 0x40, bpp: 32, rMask: 0xff0000, gMask: 0xff00, bMask: 0xff, aMask: 0 };

describe("surfaceSyncManager.syncToCPU on the readback service", () => {
    const system = System.getInstance() as unknown as { process: unknown };
    const mem = new Uint8Array(0x10000);
    let saved: unknown;
    beforeEach(() => {
        saved = system.process;
        mem.fill(0);
        system.process = { getCurrentMemory: () => mem };
    });
    afterEach(() => { system.process = saved; });

    test("compute-convert path: a Lock's box lands at the surface pitch, nothing outside it", async () => {
        const s = surface(8, 4, 32, RGB565, texture(8, 4, "rgba8unorm"));
        setAuthorityGpu(s);
        const { conversion } = patternConversion(2);
        const converter = { reverseConversion: () => conversion } as unknown as TextureConverter;
        const ok = await surfaceSyncManager.syncToCPU(s, gpu.device, gpu.device.queue, converter,
            { box: { left: 2, top: 1, right: 6, bottom: 3 } });
        expect(ok).toBe(true);
        const row0 = PTR + 1 * 32 + 2 * 2;
        expect(Array.from(mem.subarray(row0, row0 + 8))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
        expect(Array.from(mem.subarray(row0 + 32, row0 + 40))).toEqual([9, 10, 11, 12, 13, 14, 15, 16]);
        let written = 0;
        for (let i = PTR; i < PTR + 32 * 4; i++) if (mem[i] !== 0) written++;
        expect(written).toBe(16);
        // A partial download proves nothing about the rest of the surface.
        expect(surfaceSyncManager.needsCPUSync(s).needed).toBe(true);
        expect(ddrawGpuWrites.needsReadback(s)).toBe(true);
        expect(gpu.stats.textureCopies).toBe(0);
    });

    test("compute-convert path, whole surface: memoised in both the version authority and the ledger", async () => {
        const s = surface(8, 4, 16, RGB565, texture(8, 4, "rgba8unorm"));
        const { conversion } = patternConversion(2);
        const converter = { reverseConversion: () => conversion } as unknown as TextureConverter;
        for (let frame = 0; frame < 2; frame++) {
            setAuthorityGpu(s);
            expect(await surfaceSyncManager.syncToCPU(s, gpu.device, gpu.device.queue, converter)).toBe(true);
            expect(surfaceSyncManager.needsCPUSync(s).needed).toBe(false);
            expect(ddrawGpuWrites.needsReadback(s)).toBe(false);
        }
        expect(Array.from(mem.subarray(PTR, PTR + 4))).toEqual([1, 2, 3, 4]);
        expect(gpu.stats.created).toBe(1); // one staging buffer serves every readback of the surface
        expect(readbackCounters).toMatchObject({ roundTrips: 2, fullRoundTrips: 2, redundant: 0, ledgerDisagreements: 0 });
    });

    test("a guest write while the converted copy is in flight lands nothing and starts no second trip", async () => {
        const s = surface(8, 4, 16, RGB565, texture(8, 4, "rgba8unorm"));
        setAuthorityGpu(s);
        const { conversion } = patternConversion(2);
        const converter = { reverseConversion: () => conversion } as unknown as TextureConverter;
        gpu.hold();
        const pending = surfaceSyncManager.syncToCPU(s, gpu.device, gpu.device.queue, converter);
        await Promise.resolve();
        mem.fill(0x55, PTR, PTR + 64);
        setAuthorityCpu(s);
        gpu.release();
        expect(await pending).toBe(false);
        expect(mem[PTR]).toBe(0x55);
        expect(textureReadbackCounters.roundTrips).toBe(1);
    });

    test("copy path, BGRA → XRGB8888: rows are copied as read, across the row padding", async () => {
        const tex = texture(5, 3, "bgra8unorm");
        const s = surface(5, 3, 24, XRGB8888, tex);
        setAuthorityGpu(s);
        expect(await surfaceSyncManager.syncToCPU(s, gpu.device, gpu.device.queue)).toBe(true);
        for (let y = 0; y < 3; y++) {
            expect(Array.from(mem.subarray(PTR + y * 24, PTR + y * 24 + 20)))
                .toEqual(Array.from(tex.texels.subarray(y * 20, y * 20 + 20)));
        }
        expect(mem[PTR + 20]).toBe(0);
    });

    test("copy path, RGBA → RGB565: the bytes convertRGBAToSurface makes of the texels", async () => {
        const tex = texture(70, 2, "rgba8unorm");
        const s = surface(70, 2, 140, RGB565, tex);
        setAuthorityGpu(s);
        expect(await surfaceSyncManager.syncToCPU(s, gpu.device, gpu.device.queue)).toBe(true);
        const expected = new Uint8Array(140 * 2);
        convertRGBAToSurface(new Uint8ClampedArray(tex.texels), expected, 0, 70, 2, 140, RGB565);
        expect(Array.from(mem.subarray(PTR, PTR + 280))).toEqual(Array.from(expected));
        // The whole-surface readback also refreshed the RGBA copy: the next sync of this
        // version is answered from it.
        expect(Array.from(s.rgbaScratch!)).toEqual(Array.from(tex.texels));
        expect(s.rgbaScratchVersion).toBe(s.version);
    });
});

describe("readSurfaceStateRGBA on the readback service", () => {
    test("de-pads and swizzles a BGRA texture to top-down RGBA", async () => {
        const tex = texture(3, 2, "bgra8unorm");
        const s = surface(3, 2, 12, XRGB8888, tex);
        const out = await readSurfaceStateRGBA(s, { getDevice: () => gpu.device, getQueue: () => gpu.device.queue }, undefined, "gpu");
        expect("rgba" in out).toBe(true);
        const { rgba } = out as { rgba: Uint8Array };
        for (let i = 0; i < 6; i++) {
            expect([rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2], rgba[i * 4 + 3]])
                .toEqual([tex.texels[i * 4 + 2], tex.texels[i * 4 + 1], tex.texels[i * 4], tex.texels[i * 4 + 3]]);
        }
        expect(gpu.stats.textureCopies).toBe(1);
    });
});
