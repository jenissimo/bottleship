/**
 * Guest-visible reads of GPU-authored D3D8 pixels go through ONE adapter path
 * (D3D8DeviceAdapter.readbackSurface): render-target LockRect, CopyRects from (or partially
 * into) a render target, and GetFrontBuffer. The front-side GpuWriteLedger decides whether
 * guest memory is current; the shared readback service (shared/gpu-readback.ts) copies the
 * texture. The GPU here is a fake that executes copyTextureToBuffer against texel arrays,
 * so "what the GPU holds" and "what guest memory holds" can differ on purpose.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { textureReadbackCounters } from "../../src/worker/backends/webgpu/shared/gpu-readback";
import { createResourcesExports } from "../../src/worker/modules/d3d8/resources";
import { createStateExports } from "../../src/worker/modules/d3d8/state";
import { registerFastPathD3D8Functions } from "../../src/worker/modules/d3d8/fast-path";
import { createComObject, devices, forgetComObject, resourceToDevice, surfaceInfo } from "../../src/worker/modules/d3d8/shared-state";
import { createTextureSurface } from "../../src/worker/backends/webgpu/shared/surface-factory";
import { d3d8Census, resetD3D8Census } from "../../src/worker/modules/d3d8/census";
import { framePacer } from "../../src/worker/core/frame-pacer";
import type { BitmapTextureSurface, RenderSurface } from "../../src/worker/modules/ddraw/com-objects";
import { D3D8TwinArena } from "../../src/worker/backends/webgpu/d3d8/d3d8-twin-arena";
import { attachD3D8Split, splitFrontExecutor } from "../../src/worker/modules/d3d8/split";
import { resetSplitStreamForTests, splitStats } from "../../src/worker/render/split/stream";
import type { WbufSplitClient } from "../../src/worker/core/thunking/thunk-dispatcher";

const D3D_OK = 0;
const D3DLOCK_READONLY = 0x10;
const D3DCLEAR_TARGET = 1;
const D3DFMT_A8R8G8B8 = 21;
const D3DFMT_X8R8G8B8 = 22;
const DEVICE = 0xd8d8;
const W = 4, H = 2;

// ── fake GPU ──────────────────────────────────────────────────────────────────────────

const gpuGlobals = globalThis as Record<string, unknown>;
gpuGlobals.GPUBufferUsage ??= { MAP_READ: 1, COPY_DST: 8 };
gpuGlobals.GPUMapMode ??= { READ: 1 };

interface FakeTexture { format: GPUTextureFormat; width: number; height: number; texels: Uint8Array; destroy(): void }

function fakeTexture(width: number, height: number, format: GPUTextureFormat = "bgra8unorm"): FakeTexture {
    return { format, width, height, texels: new Uint8Array(width * height * 4), destroy() {} };
}

/** Texel (x,y) of a 4-byte texture = [x+16y, 0x40+x, 0x80+y, alpha]. */
function paint(tex: FakeTexture, seed: number, alpha = 0x00): void {
    for (let y = 0; y < tex.height; y++) {
        for (let x = 0; x < tex.width; x++) {
            const i = (y * tex.width + x) * 4;
            tex.texels.set([(seed + x + 16 * y) & 0xff, 0x40 + x, 0x80 + y, alpha], i);
        }
    }
}

function fakeDevice() {
    const stats = { buffersCreated: 0, submits: 0, origins: [] as Array<{ x: number; y: number }>, rowPitches: [] as number[] };
    const device = {
        createBuffer({ size }: { size: number }) {
            stats.buffersCreated++;
            const data = new Uint8Array(size);
            return {
                size, data, destroyed: false,
                async mapAsync() {},
                getMappedRange: (offset = 0, length = size) => data.buffer.slice(offset, offset + length),
                unmap() {},
                destroy() { this.destroyed = true; },
            };
        },
        createCommandEncoder() {
            const ops: Array<() => void> = [];
            return {
                copyTextureToBuffer(src: { texture: FakeTexture; origin: { x: number; y: number } },
                    dst: { buffer: { data: Uint8Array }; bytesPerRow: number },
                    extent: { width: number; height: number }) {
                    stats.origins.push({ ...src.origin });
                    stats.rowPitches.push(dst.bytesPerRow);
                    ops.push(() => {
                        for (let y = 0; y < extent.height; y++) {
                            const from = ((src.origin.y + y) * src.texture.width + src.origin.x) * 4;
                            dst.buffer.data.set(src.texture.texels.subarray(from, from + extent.width * 4), y * dst.bytesPerRow);
                        }
                    });
                },
                finish: () => ({ ops }),
            };
        },
        queue: { submit(cmds: Array<{ ops: Array<() => void> }>) { stats.submits++; for (const c of cmds) for (const op of c.ops) op(); } },
        pushErrorScope() {},
        popErrorScope: async () => null,
    };
    return { device: device as unknown as GPUDevice, stats };
}

// ── fixture: a real adapter over a stub executor ──────────────────────────────────────

let mem: Uint8Array, next: number, created: number[];
let adapter: D3D8DeviceAdapter, gpu: ReturnType<typeof fakeDevice>, systemSpy: { mockRestore(): void } | null;
let oldMem: unknown;
const api = { ...createResourcesExports(), ...createStateExports() };

function stubRenderer() {
    return {
        setFfpFilterVocabulary() {},
        clear() {},
        flush() {},
        canUseDirectVertexInput: () => false,
        prepareSurfaceReadback: (s: RenderSurface) => (s.gpuTexture as unknown as GPUTexture) ?? null,
        copySurfaceGpuToGpu(src: RenderSurface, dst: RenderSurface) {
            const from = src.gpuTexture as unknown as FakeTexture;
            dst.gpuTexture ??= fakeTexture(dst.width, dst.height, from.format) as unknown as GPUTexture;
            (dst.gpuTexture as unknown as FakeTexture).texels.set(from.texels);
            dst.gpuTextureView ??= {} as GPUTextureView;
        },
        invalidateSurfaceCache() {},
        syncSurfaceFromMemory() {},
        finalizePendingDraws: () => null,
        flushVertexParams() {},
        ringBufferManager: { flushUniforms() {}, flushStorageBuffer() {}, nextFrame() {} },
        sampleFrameStats() {},
        postSubmitCleanup() {},
        discardPendingDraws() {},
    };
}

beforeEach(() => {
    resetD3D8Census();
    textureReadbackCounters.reset();
    mem = new Uint8Array(0x40000); next = 0x10000; created = [];
    oldMem = (Mem as unknown as { memoryGetter: unknown }).memoryGetter;
    Mem.bind(() => mem);
    gpu = fakeDevice();
    const backend = {
        kind: "webgpu",
        getDevice: () => gpu.device,
        getQueue: () => gpu.device.queue,
        getContext: () => ({ getCurrentTexture: () => ({ width: W, height: H, createView: () => ({}) }) }),
        drawTexture() {},
    };
    const fakeSystem = {
        process: {
            getCurrentMemory: () => mem,
            memory: {
                alloc: (size: number) => { const p = next; next += (size + 15) & ~15; return p; },
                allocSystemBlock: (size: number) => { const p = next; next += (size + 15) & ~15; return p; },
                freeSystemBlock() {}, free() {},
            },
        },
        services: { render: { getBackend: () => backend, getActive: () => adapter, setActive() {}, notifyPresent() {} } },
        gdiContext: { getOverlayCanvas: () => null },
        videoRouting: { resolvePlanePlan: () => ({ onScreen: false }) },
        requestHostResize() {},
    };
    systemSpy = spyOn(System, "getInstance").mockReturnValue(fakeSystem as unknown as System);
    adapter = new D3D8DeviceAdapter(stubRenderer() as never, W, H);
    (adapter as unknown as { presentCount: number }).presentCount = 20;
    adapter.renderTarget.gpuTexture = fakeTexture(W, H) as unknown as GPUTexture;
    adapter.renderTarget.gpuTextureView = {} as GPUTextureView;
    devices.set(DEVICE, adapter);
});

afterEach(() => {
    devices.delete(DEVICE);
    for (const p of created) { resourceToDevice.delete(p); surfaceInfo.delete(p); forgetComObject(p); }
    systemSpy?.mockRestore();
    Mem.bind(oldMem as never);
});

function backBufferCom(): number {
    const p = createComObject(0x20000); created.push(p);
    resourceToDevice.set(p, adapter);
    surfaceInfo.set(p, { texturePtr: 0, level: 0, surface: adapter.renderTarget, d3dFormat: D3DFMT_X8R8G8B8, role: "backbuffer" } as never);
    adapter.registerSurfaceAlias(p, D3D8DeviceAdapter.BACK_BUFFER_ID);
    return p;
}

function imageSurfaceCom(width: number, height: number, format = D3DFMT_X8R8G8B8): { ptr: number; surface: BitmapTextureSurface } {
    const probe = createTextureSurface(width, height, format) as BitmapTextureSurface;
    const storage = next; next += probe.pitch * height + 16;
    const p = createComObject(0x20000); created.push(p);
    const surface = adapter.registerSurface(p, { width, height, format, renderTarget: false }, storage) as BitmapTextureSurface;
    resourceToDevice.set(p, adapter);
    surfaceInfo.set(p, { texturePtr: 0, level: 0, surface, d3dFormat: format, pool: 2 } as never);
    return { ptr: p, surface };
}

const backTexture = () => adapter.renderTarget.gpuTexture as unknown as FakeTexture;
const rows = (ptr: number, pitch: number, width: number, height: number) =>
    Array.from({ length: height }, (_, y) => Array.from(mem.subarray(ptr + y * pitch, ptr + y * pitch + width * 4)));
const texRows = (tex: FakeTexture) =>
    Array.from({ length: tex.height }, (_, y) => Array.from(tex.texels.subarray(y * tex.width * 4, (y + 1) * tex.width * 4)));

function lockReadOnly(pSurf: number): number | Promise<number> {
    return api.IDirect3DSurface8_LockRect!({} as never, mem, [pSurf, 0x100, 0, D3DLOCK_READONLY]) as number | Promise<number>;
}

// ── LockRect ──────────────────────────────────────────────────────────────────────────

describe("render-target LockRect", () => {
    test("a refused draw leaves the render target's guest copy current", () => {
        const bb = backBufferCom();
        expect(adapter.drawPrimitive(4, 0, 1) >>> 0).toBe(0x8876086c);   // no vertex buffer bound
        expect(lockReadOnly(bb)).toBe(D3D_OK);
        expect(textureReadbackCounters.roundTrips).toBe(0);
        expect(d3d8Census.rtLockCpuCurrent).toBe(1);
    });

    test("is answered from guest memory while the GPU has not written the surface", () => {
        const bb = backBufferCom();
        expect(lockReadOnly(bb)).toBe(D3D_OK);
        expect(textureReadbackCounters.roundTrips).toBe(0);
        expect(d3d8Census.rtLockCpuCurrent).toBe(1);
    });

    test("reads the GPU's pixels after a Clear/draw wrote them, once per write", async () => {
        const bb = backBufferCom();
        paint(backTexture(), 0x10, 0x7f);
        adapter.clear(D3DCLEAR_TARGET, 0xff000000, 1, 0);
        const first = lockReadOnly(bb);
        expect(first).toBeInstanceOf(Promise);
        expect(await first).toBe(D3D_OK);
        const rt = adapter.renderTarget;
        expect(Mem.readUint32(0x104)).toBe(rt.surfacePtr);
        expect(rows(rt.surfacePtr, rt.pitch, W, H)).toEqual(texRows(backTexture()));
        // Nothing wrote since: the second Lock pays no trip.
        expect(lockReadOnly(bb)).toBe(D3D_OK);
        expect(textureReadbackCounters.roundTrips).toBe(1);
        expect(d3d8Census).toMatchObject({ rtLockGpuWaits: 1, readbackGpuTrips: 1, readbackCpuServed: 1 });
    });

    test("a write recorded while the readback is in flight leaves the surface dirty", async () => {
        const bb = backBufferCom();
        adapter.clear(D3DCLEAR_TARGET, 0, 1, 0);
        const pending = lockReadOnly(bb) as Promise<number>;
        adapter.clear(D3DCLEAR_TARGET, 0, 1, 0);
        await pending;
        expect(adapter.gpuWrites.needsReadback(adapter.renderTarget)).toBe(true);
    });

    test("a writable Unlock makes guest memory authoritative again", async () => {
        const bb = backBufferCom();
        adapter.clear(D3DCLEAR_TARGET, 0, 1, 0);
        expect(await api.IDirect3DSurface8_LockRect!({} as never, mem, [bb, 0x100, 0, 0])).toBe(D3D_OK);
        expect(api.IDirect3DSurface8_UnlockRect!({} as never, mem, [bb])).toBe(D3D_OK);
        expect(lockReadOnly(bb)).toBe(D3D_OK);
        expect(textureReadbackCounters.roundTrips).toBe(1);
    });
});

// ── CopyRects ─────────────────────────────────────────────────────────────────────────

describe("CopyRects", () => {
    test("from a render target copies the GPU's current pixels, not the stale guest copy", async () => {
        const bb = backBufferCom();
        const dst = imageSurfaceCom(W, H);
        paint(backTexture(), 0x20, 0x55);
        adapter.clear(D3DCLEAR_TARGET, 0, 1, 0);
        const hr = api.IDirect3DDevice8_CopyRects!({} as never, mem, [DEVICE, bb, 0, 0, dst.ptr, 0]);
        expect(hr).toBeInstanceOf(Promise);
        expect(await hr).toBe(D3D_OK);
        expect(rows(dst.surface.surfacePtr, dst.surface.pitch, W, H)).toEqual(texRows(backTexture()));
        expect(d3d8Census.copyRectsGpuWaits).toBe(1);
    });

    test("into part of a render target keeps the GPU's pixels outside the copied rect", async () => {
        const bb = backBufferCom();
        const src = imageSurfaceCom(W, H);
        mem.fill(0xee, src.surface.surfacePtr, src.surface.surfacePtr + src.surface.pitch * H);
        paint(backTexture(), 0x30, 0x66);
        adapter.clear(D3DCLEAR_TARGET, 0, 1, 0);
        Mem.writeUint32(0x200, 0); Mem.writeUint32(0x204, 0); Mem.writeUint32(0x208, 1); Mem.writeUint32(0x20c, 1);
        expect(await api.IDirect3DDevice8_CopyRects!({} as never, mem, [DEVICE, src.ptr, 0x200, 1, bb, 0])).toBe(D3D_OK);
        const rt = adapter.renderTarget;
        const expected = texRows(backTexture());
        expected[0]!.splice(0, 4, 0xee, 0xee, 0xee, 0xee);
        expect(rows(rt.surfacePtr, rt.pitch, W, H)).toEqual(expected);
        expect(adapter.gpuWrites.needsReadback(rt)).toBe(false);
    });
});

// ── GetFrontBuffer ────────────────────────────────────────────────────────────────────

describe("GetFrontBuffer", () => {
    test("returns the presented image as opaque A8R8G8B8, not what was drawn since", async () => {
        const front = imageSurfaceCom(W, H, D3DFMT_A8R8G8B8);
        adapter.setWindowed(false);
        paint(backTexture(), 0x40);
        adapter.clear(D3DCLEAR_TARGET, 0, 1, 0);
        expect(await adapter.present()).toBe(0);
        const first = await api.IDirect3DDevice8_GetFrontBuffer!({} as never, mem, [DEVICE, front.ptr]);
        expect(first).toBe(D3D_OK);
        const opaque = (tex: FakeTexture) => texRows(tex).map((r) => r.map((v, i) => (i % 4 === 3 ? 0xff : v)));
        expect(rows(front.surface.surfacePtr, front.surface.pitch, W, H)).toEqual(opaque(backTexture()));

        paint(backTexture(), 0x50);              // frame 2 …
        adapter.clear(D3DCLEAR_TARGET, 0, 1, 0);
        expect(await adapter.present()).toBe(0); // … presented
        const presented = opaque(backTexture());
        paint(backTexture(), 0x60);              // frame 3 drawn, not presented
        adapter.clear(D3DCLEAR_TARGET, 0, 1, 0);
        expect(await api.IDirect3DDevice8_GetFrontBuffer!({} as never, mem, [DEVICE, front.ptr])).toBe(D3D_OK);
        expect(rows(front.surface.surfacePtr, front.surface.pitch, W, H)).toEqual(presented);
    });

    test("places a windowed device's picture at its client origin and clips it to the destination", async () => {
        const desk = imageSurfaceCom(6, 3, D3DFMT_A8R8G8B8);
        paint(backTexture(), 0x70);
        adapter.clear(D3DCLEAR_TARGET, 0, 1, 0);
        expect(await adapter.present()).toBe(0);
        expect(await adapter.getFrontBuffer(desk.ptr, 3, 1)).toBe(true);
        const got = rows(desk.surface.surfacePtr, desk.surface.pitch, 6, 3);
        expect(got[0]).toEqual(new Array(24).fill(0));
        expect(got[1]!.slice(12, 24)).toEqual(texRows(backTexture())[0]!.slice(0, 12).map((v, i) => (i % 4 === 3 ? 0xff : v)));
        expect(got[2]!.slice(12, 24)).toEqual(texRows(backTexture())[1]!.slice(0, 12).map((v, i) => (i % 4 === 3 ? 0xff : v)));
    });

    test("refuses a destination with no RGB to receive", () => {
        const pal = imageSurfaceCom(W, H, 41 /* D3DFMT_P8 */);
        expect(api.IDirect3DDevice8_GetFrontBuffer!({} as never, mem, [DEVICE, pal.ptr])).toBe(0x8876086c);
    });
});

// ── Present ───────────────────────────────────────────────────────────────────────────

describe("Present", () => {
    test("answers synchronously when the pacer is idle (no wait, no park)", () => {
        expect(adapter.present()).toBe(0);
        expect(d3d8Census.presentParks).toBe(0);
    });

    test("completes synchronously when the pacer has nothing to wait for, parks when it has", async () => {
        const release = spyOn(framePacer, "tryReleasePresent");
        try {
            release.mockReturnValue(true);
            expect(adapter.present()).toBe(0);
            release.mockReturnValue(false);
            const parked = adapter.present();
            expect(parked).toBeInstanceOf(Promise);
            expect(await parked).toBe(0);
            expect(d3d8Census).toMatchObject({ presents: 2, presentParks: 1 });
        } finally {
            release.mockRestore();
        }
    });
});

// ── zero-alloc setters ────────────────────────────────────────────────────────────────

describe("SetTransform / SetLight storage", () => {
    test("every dispatch route rewrites the stored matrix in place, and a state block keeps its own copy", () => {
        const fast = new Map<string, Function>(), wbuf = new Map<string, Function>();

        registerFastPathD3D8Functions({
            registerFastPath: (_d: string, n: string, fn: Function) => fast.set(n, fn),
            registerWriteBufferFunction: () => {},
            registerStructCaptureWriteBufferFunction: (_d: string, n: string, _a: number, _i: number, _c: number, fn: Function) => wbuf.set(n, fn),
        } as never);
        const writeMatrix = (at: number, base: number) => { for (let i = 0; i < 16; i++) mem.set(new Uint8Array(new Float32Array([base + i]).buffer), at + i * 4); };
        writeMatrix(0x300, 1);
        expect(api.IDirect3DDevice8_SetTransform!({} as never, mem, [DEVICE, 256, 0x300])).toBe(D3D_OK);
        const stored = adapter.getTransform(256)!;
        expect(stored[0]).toBe(1);
        const block = adapter.createStateBlock(1 /* D3DSBT_ALL */);
        writeMatrix(0x300, 100);
        [DEVICE, 256, 0x300].forEach((a, i) => Mem.writeUint32(0x200 + i * 4, a));
        expect(fast.get("IDirect3DDevice8_SetTransform")!(0x1fc, new DataView(mem.buffer), mem)).toBe(D3D_OK);
        expect(adapter.getTransform(256)).toBe(stored);
        expect(stored[15]).toBe(115);
        [DEVICE, 256, 0].forEach((a, i) => Mem.writeUint32(0x400 + i * 4, a));
        new Float32Array(mem.buffer, 0x40c, 16).set(new Float32Array(16).fill(7));
        wbuf.get("IDirect3DDevice8_SetTransform")!(mem, new Uint32Array(mem.buffer), 0x400);
        expect(adapter.getTransform(256)).toBe(stored);
        expect(stored[3]).toBe(7);
        expect(adapter.applyStateBlock(block.token)).toBe(D3D_OK);
        expect(adapter.getTransform(256)).toBe(stored);
        expect(stored[15]).toBe(16);
        adapter.multiplyTransform(256, new Float32Array([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1]));
        expect(adapter.getTransform(256)).toBe(stored);
        expect(stored[0]).toBe(2);
    });

    test("SetLight rewrites the stored light in place; a captured block is not aliased to it", () => {
        const pLight = 0x500;
        const writeLight = (r: number) => { Mem.writeUint32(pLight, 1); new Float32Array(mem.buffer, pLight + 4, 25).fill(r); };
        writeLight(0.25);
        expect(api.IDirect3DDevice8_SetLight!({} as never, mem, [DEVICE, 0, pLight])).toBe(D3D_OK);
        const stored = adapter.getLight(0)!;
        const block = adapter.createStateBlock(3 /* D3DSBT_VERTEXSTATE */);
        writeLight(0.75);
        expect(api.IDirect3DDevice8_SetLight!({} as never, mem, [DEVICE, 0, pLight])).toBe(D3D_OK);
        expect(adapter.getLight(0)).toBe(stored);
        expect(stored.diffuse.r).toBe(0.75);
        expect(adapter.applyStateBlock(block.token)).toBe(D3D_OK);
        expect(adapter.getLight(0)).toBe(stored);
        expect(stored.diffuse.r).toBe(0.25);
    });
});

// ── __d3d8SourceCheck coverage ────────────────────────────────────────────────────────

describe("__d3d8SourceCheck covers every stream a draw reads", () => {
    function multiStream() {
        const a = adapter as unknown as Record<string, unknown>;
        const vb0 = { guestPtr: 0x8000, size: 256, fvf: 0, usage: 0, pool: 0 };
        const vb1 = { guestPtr: 0x9000, size: 256, fvf: 0, usage: 0, pool: 0 };
        const ib = { guestPtr: 0xa000, size: 64, format: 101, usage: 0, pool: 0 };
        adapter.vbData.set(1, vb0); adapter.vbData.set(2, vb1); adapter.ibData.set(3, ib);
        adapter.streamSources[0] = { vb: 1, stride: 16 };
        adapter.streamSources[1] = { vb: 2, stride: 8 };
        adapter.indexIB = 3;
        a.declInterleave = [{ stream: 0 }, { stream: 1 }];
        a.isDeclOnly = () => true;
        a.usesProgrammableLink = () => false;
        a.interleaveDeclStreams = () => null;
        return { vb0, vb1, ib };
    }

    test("a decl-only multi-stream draw checks stream 1, not only stream 0", () => {
        const flags = globalThis as { __d3d8SourceCheck?: boolean };
        flags.__d3d8SourceCheck = true;
        try {
            const { vb1 } = multiStream();
            adapter.drawPrimitive(4, 0, 2);                 // baseline: 6 vertices on two streams
            expect(d3d8Census.sourceCheckRanges).toBe(2);
            mem[vb1.guestPtr + 9] = 0x5a;                   // stream 1, vertex 1, no Lock
            adapter.drawPrimitive(4, 0, 2);
            expect(d3d8Census).toMatchObject({ sourceCheckRanges: 4, sourceChangedVb: 1 });
        } finally {
            delete flags.__d3d8SourceCheck;
        }
    });

    test("a decl-only indexed draw checks every stream over its vertex range, and its indices", () => {
        const flags = globalThis as { __d3d8SourceCheck?: boolean };
        flags.__d3d8SourceCheck = true;
        try {
            const { vb1, ib } = multiStream();
            adapter.drawIndexedPrimitive(4, 0, 4, 0, 2);   // 4 vertices, 6 indices
            expect(d3d8Census.sourceCheckRanges).toBe(3);
            mem[vb1.guestPtr + 3 * 8] = 0x11;               // stream 1, vertex 3
            mem[ib.guestPtr + 2] = 0x22;
            adapter.drawIndexedPrimitive(4, 0, 4, 0, 2);
            expect(d3d8Census).toMatchObject({ sourceChangedVb: 1, sourceChangedIb: 1 });
        } finally {
            delete flags.__d3d8SourceCheck;
        }
    });
});

// ── split: the front's ledger decides, the twin reads the GPU, the front lands the rows ───────

/** The WBUF queue as an in-process split uses it: payload records replayed at a fence. */
function inProcessQueue() {
    let handler: ((m8: Uint8Array, m32: Uint32Array, ptr: number) => void) | null = null;
    let client: WbufSplitClient | null = null;
    const queue: Uint8Array[] = [];
    return {
        registerQueuePayloadHandler: (h: typeof handler) => { handler = h; return 1; },
        setWbufSplitClient: (c: WbufSplitClient | null) => { client = c; },
        enqueuePayloadById: (_id: number, h0: number, h1: number, h2: number, h3: number,
            src: Uint8Array, off: number, len: number, tail: Uint8Array | null = null) => {
            const bytes = len + (tail ? tail.length : 0);
            const rec = new Uint8Array(20 + ((bytes + 3) & ~3));
            const r32 = new Uint32Array(rec.buffer);
            r32[0] = h0; r32[1] = h1; r32[2] = h2; r32[3] = h3; r32[4] = bytes;
            rec.set(src.subarray(off, off + len), 20);
            if (tail) rec.set(tail, 20 + len);
            queue.push(rec);
            return true;
        },
        executeWbufQueue: () => {
            const batch = queue.splice(0);
            client!.replayBegin();
            try { for (const rec of batch) { handler!(rec, new Uint32Array(rec.buffer), 0); rec.fill(0xee); } } finally { client!.replayEnd(); }
        },
    };
}

describe("split front", () => {
    let twin: D3D8DeviceAdapter;
    beforeEach(() => {
        resetSplitStreamForTests();
        const front = new D3D8DeviceAdapter(splitFrontExecutor(), W, H, undefined, "front");
        twin = new D3D8DeviceAdapter({ ...stubRenderer(), setBytesSource() {} } as never, W, H, undefined, "render");
        twin.useTwinArena(new D3D8TwinArena());
        (twin as unknown as { presentCount: number }).presentCount = 20;
        twin.renderTarget.gpuTexture = fakeTexture(W, H) as unknown as GPUTexture;
        twin.renderTarget.gpuTextureView = {} as GPUTextureView;
        attachD3D8Split(front, twin, inProcessQueue() as never);
        adapter = front;
        devices.set(DEVICE, front);
    });
    afterEach(() => resetSplitStreamForTests());

    test("a render-target LockRect lands the twin's GPU pixels in guest memory, once per write", async () => {
        const bb = backBufferCom();
        const gpuPixels = twin.renderTarget.gpuTexture as unknown as FakeTexture;
        paint(gpuPixels, 0x10, 0x7f);
        adapter.clear(D3DCLEAR_TARGET, 0xff000000, 1, 0);
        const first = lockReadOnly(bb);
        expect(first).toBeInstanceOf(Promise);
        expect(await first).toBe(D3D_OK);
        // The twin landed its readback in its arena, not at that offset of guest memory.
        const at = twin.renderTarget.surfacePtr;
        expect(mem.subarray(at, at + W * H * 4).every((b) => b === 0)).toBe(true);
        const rt = adapter.renderTarget;
        expect(rows(rt.surfacePtr, rt.pitch, W, H)).toEqual(texRows(gpuPixels));
        // The front's ledger says nothing wrote since: answered here, no trip to the twin.
        expect(lockReadOnly(bb)).toBe(D3D_OK);
        expect(d3d8Census).toMatchObject({ readbackGpuTrips: 1, readbackCpuServed: 1 });
        expect(textureReadbackCounters.roundTrips).toBe(1);
        expect(splitStats()!.divergences).toEqual({});
    });
});
