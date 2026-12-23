/**
 * Role gates (D3D8-PROFILE-DRAFT.md section 6, R7). A split FRONT answers the guest and keeps
 * guest-visible state but never touches the GPU: here its executor throws on any access. A
 * render TWIN draws but makes nothing guest-visible: no host resize, no active-presenter
 * claim, no frame pacing, no present serial — it only reports that the canvas changed.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { framePacer } from "../../src/worker/core/frame-pacer";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { D3D8TwinArena } from "../../src/worker/backends/webgpu/d3d8/d3d8-twin-arena";
import { d3d8Census, muteD3D8CensusForReplay, resetD3D8Census } from "../../src/worker/modules/d3d8/census";
import type { BitmapTextureSurface } from "../../src/worker/modules/ddraw/com-objects";

const D3D_OK = 0;
const FVF_XYZ_DIFFUSE = 0x042;

const g = globalThis as Record<string, unknown>;
g.GPUBufferUsage ??= { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32 };

let mem: Uint8Array, next: number, oldMem: unknown;
let calls: string[];
let spies: Array<{ mockRestore(): void }> = [];

function noGpu(): never {
    return new Proxy({}, { get: (_t, prop) => { throw new Error(`front touched the executor: ${String(prop)}`); } }) as never;
}

function stubExecutor() {
    return {
        renderStats: { encodedDrawCalls: 0, mergedExtraDraws: 0 }, pendingBatchDraws: 0,
        setFfpFilterVocabulary() {}, setBytesSource() {}, flush() {}, clear() {}, setGuestRequestedMsaa() {},
        updateClipPlanes() {}, canUseDirectVertexInput: () => false, scrubDraw: () => false,
        drawPrimitive() { this.renderStats.encodedDrawCalls++; calls.push("gpu:draw"); }, drawIndexedPrimitive() { calls.push("gpu:draw"); },
        syncSurfaceFromMemory() {}, finalizePendingDraws: () => null, flushVertexParams() {},
        ringBufferManager: { flushUniforms() {}, flushStorageBuffer() {}, nextFrame() {} },
        sampleFrameStats() {}, postSubmitCleanup() {}, discardPendingDraws() {}, invalidateSurfaceCache() {},
        endFrameForPresent() {},
    };
}

beforeEach(() => {
    resetD3D8Census();
    mem = new Uint8Array(0x20000); next = 0x1000; calls = [];
    oldMem = (Mem as unknown as { memoryGetter: unknown }).memoryGetter;
    Mem.bind(() => mem);
    const queue = { submit() { calls.push("gpu:submit"); }, writeBuffer() {} };
    const device = { createBuffer: () => ({ destroy() {} }), createCommandEncoder: () => ({ finish: () => ({}) }),
        queue, pushErrorScope() {}, popErrorScope: async () => null };
    const backend = {
        kind: "webgpu", getDevice: () => device, getQueue: () => queue,
        getContext: () => ({ getCurrentTexture: () => ({ width: 32, height: 32, createView: () => ({}) }) }),
        drawTexture() { calls.push("gpu:canvas"); },
    };
    const render = {
        getBackend: () => backend, getActive: () => null,
        setActive() { calls.push("setActive"); }, notifyPresent() { calls.push("notifyPresent"); },
        notifyGuestPresent() { calls.push("notifyGuestPresent"); }, notifyCanvasPresent() { calls.push("notifyCanvasPresent"); },
    };
    spies = [
        spyOn(System, "getInstance").mockReturnValue({
            process: {
                getCurrentMemory: () => mem,
                memory: { alloc: (n: number) => { const p = next; next += (n + 15) & ~15; return p; }, free() {} },
            },
            services: { render },
            gdiContext: { getOverlayCanvas: () => null },
            videoRouting: { resolvePlanePlan: () => ({ onScreen: false }) },
            requestHostResize() { calls.push("hostResize"); },
        } as unknown as System),
        spyOn(framePacer, "tryReleasePresent").mockImplementation(() => { calls.push("pacer"); return true; }),
        spyOn(framePacer, "reserveFrameSlot").mockImplementation(() => { calls.push("pacer"); }),
        spyOn(framePacer, "releaseFrameSlot").mockImplementation(() => { calls.push("pacer"); }),
    ];
});
afterEach(() => {
    for (const s of spies) s.mockRestore();
    Mem.bind(oldMem as never);
});

const RESET = { width: 64, height: 48, multiSampleType: 0, deviceWindow: 0, windowed: false, presentationInterval: 0 };

/** A frame's worth of calls, through the adapter's own API. */
function stream(a: D3D8DeviceAdapter): number[] {
    const hrs: number[] = [];
    a.setRenderState(27, 1);
    a.setTextureStageState(0, 1, 4);
    a.setTransform(256, new Float32Array(16).fill(1));
    a.setClipPlane(0, new Float32Array(4));
    hrs.push(a.applyPresentMultiSampleType(0) ? D3D_OK : 1);
    const p = a.allocateResourceStorage(16 * 8);
    a.registerVertexBuffer(0x900, p, 16 * 8, FVF_XYZ_DIFFUSE, 0, 0);
    a.markBufferDirty("vb", 0x900, 0, 0, 16 * 8);
    a.unlockGeometryBuffer("vb", 0x900);
    a.setFVF(FVF_XYZ_DIFFUSE);
    a.setStreamSource(0, 0x900, 16);
    a.beginScene();
    a.clear(1, 0xff000000, 1, 0);
    hrs.push(a.drawPrimitive(4, 0, 1));
    hrs.push(a.drawPrimitive(4, 7, 1));
    hrs.push(a.drawPrimitiveUP(4, 1, 0x8000, 16));
    a.endScene();
    hrs.push(a.present() as number);
    return hrs;
}

describe("D3D8 role gates", () => {
    test("a front runs a frame without touching its executor and answers as a single device does", () => {
        const ref = new D3D8DeviceAdapter(stubExecutor() as never, 32, 32);
        ref.renderTarget.gpuTextureView = {} as GPUTextureView;
        const refHrs = stream(ref);
        calls = [];
        resetD3D8Census();
        const front = new D3D8DeviceAdapter(noGpu(), 32, 32, {} as never, "front");
        expect(front.programmableLinkAvailable).toBe(true);
        expect(stream(front)).toEqual(refHrs);
        expect(front.reset(RESET)).toBe(D3D_OK);
        expect(calls.filter((c) => c.startsWith("gpu:"))).toEqual([]);
        expect(calls).toContain("setActive");
        expect(calls).toContain("notifyGuestPresent");
        expect(calls).toContain("pacer");
        expect(calls).toContain("hostResize");
        expect(calls).not.toContain("notifyCanvasPresent");
        expect(d3d8Census.presents).toBe(1);
    });

    test("a front counts a texture upload without decoding it", () => {
        const front = new D3D8DeviceAdapter(noGpu(), 32, 32, undefined, "front");
        const p = front.allocateResourceStorage(64);
        const tex = front.registerTexture(0xa00, { width: 4, height: 4, format: 21, renderTarget: false }, p) as BitmapTextureSurface;
        mem.fill(0x77, p, p + 64);
        const before = Array.from(tex.rgbaScratch);
        front.noteTextureCpuWrite(0xa00);
        expect(d3d8Census.texUploads).toBe(1);
        expect(Array.from(tex.rgbaScratch)).toEqual(before);
    });

    test("a twin draws and presents but makes nothing guest-visible", () => {
        const twin = new D3D8DeviceAdapter(stubExecutor() as never, 32, 32, undefined, "render");
        twin.useTwinArena(new D3D8TwinArena());
        twin.renderTarget.gpuTextureView = {} as GPUTextureView;
        twin.splitFrontResult = 0x5000;
        twin.allocateResourceStorage(16 * 8);
        twin.registerVertexBuffer(0x900, 0x5000, 16 * 8, FVF_XYZ_DIFFUSE, 0, 0);
        twin.splitFrontResult = undefined;
        twin.setFVF(FVF_XYZ_DIFFUSE);
        twin.setStreamSource(0, 0x900, 16);
        expect(twin.drawPrimitive(4, 0, 1)).toBe(D3D_OK);
        expect(twin.present()).toBe(0);
        expect(twin.lastPresentedDraws).toEqual({ requested: 1, encoded: 1, merged: 0, pending: 0 });
        expect(twin.reset(RESET)).toBe(D3D_OK);
        expect(calls).toContain("gpu:draw");
        expect(calls).toContain("gpu:canvas");
        expect(calls).toContain("notifyCanvasPresent");
        for (const guestVisible of ["setActive", "notifyGuestPresent", "notifyPresent", "pacer", "hostResize"]) {
            expect(calls).not.toContain(guestVisible);
        }
    });

    test("census counters a twin bumps during replay are put back", () => {
        d3d8Census.drawPrimitive = 5;
        muteD3D8CensusForReplay(true);
        d3d8Census.drawPrimitive += 3;
        muteD3D8CensusForReplay(true);
        d3d8Census.clears++;
        muteD3D8CensusForReplay(false);
        expect(d3d8Census.clears).toBe(1);
        muteD3D8CensusForReplay(false);
        expect(d3d8Census.drawPrimitive).toBe(5);
        expect(d3d8Census.clears).toBe(0);
    });
});
