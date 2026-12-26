/**
 * The D3D8 profile end to end over the real split stream (render/split/stream.ts) with an
 * in-process twin: the front records, the queue replays at Present, and afterwards the
 * records and replays balance, no answer diverged, every audited getter agrees, and the twin
 * drew the guest's vertices out of its own arena without reading guest memory.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { framePacer } from "../../src/worker/core/frame-pacer";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { D3D8TwinArena } from "../../src/worker/backends/webgpu/d3d8/d3d8-twin-arena";
import { attachD3D8Split, d3d8SplitAudit, splitFrontExecutor } from "../../src/worker/modules/d3d8/split";
import { resetSplitStreamForTests, splitStats } from "../../src/worker/render/split/stream";
import type { WbufSplitClient } from "../../src/worker/core/thunking/thunk-dispatcher";
import { createComObject, forgetComObject, resourceToDevice } from "../../src/worker/modules/d3d8/shared-state";
import { releaseBufferReference } from "../../src/worker/modules/d3d8/buffer-lifetime";

const FVF_XYZ_DIFFUSE = 0x042;
const g = globalThis as Record<string, unknown>;
g.GPUBufferUsage ??= { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32 };

let mem: Uint8Array, next: number, guestReads: number, oldMem: unknown;
let spies: Array<{ mockRestore(): void }> = [];
const drawn: number[][] = [];

/** A dispatcher whose queue holds payload records and replays them, bracketed, on demand. */
function dispatcher() {
    let handler: ((m8: Uint8Array, m32: Uint32Array, ptr: number) => void) | null = null;
    let client: WbufSplitClient | null = null;
    const queue: Uint8Array[] = [];
    return {
        client: () => client!,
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
            const bytes = batch.reduce((n, rec) => n + rec.length, 0);
            if (client!.ship?.(new Uint8Array(bytes), bytes)) return;
            client!.replayBegin();
            try {
                for (const rec of batch) { handler!(rec, new Uint32Array(rec.buffer), 0); rec.fill(0xee); }
            } finally {
                client!.replayEnd();
            }
        },
    };
}

beforeEach(() => {
    resetSplitStreamForTests();
    drawn.length = 0;
    mem = new Uint8Array(0x20000); next = 0x1000; guestReads = 0;
    oldMem = (Mem as unknown as { memoryGetter: unknown }).memoryGetter;
    Mem.bind(() => mem);
    const queue = { submit() {}, writeBuffer() {} };
    const device = { createCommandEncoder: () => ({ finish: () => ({}) }), queue, pushErrorScope() {}, popErrorScope: async () => null };
    const backend = {
        kind: "webgpu", getDevice: () => device, getQueue: () => queue,
        getContext: () => ({ getCurrentTexture: () => ({ width: 32, height: 32, createView: () => ({}) }) }),
        drawTexture() {},
    };
    spies = [
        spyOn(System, "getInstance").mockReturnValue({
            process: {
                getCurrentMemory: () => { guestReads++; return mem; },
                memory: { alloc: (n: number) => { const p = next; next += (n + 15) & ~15; return p; }, free() {},
                    allocSystemBlock: (n: number) => { const p = next; next += (n + 15) & ~15; return p; }, freeSystemBlock() {} },
            },
            services: { render: { getBackend: () => backend, getActive: () => null, setActive() {}, notifyGuestPresent() {}, notifyCanvasPresent() {}, notifyPresent() {} } },
            gdiContext: { getOverlayCanvas: () => null },
            videoRouting: { resolvePlanePlan: () => ({ onScreen: false }) },
            requestHostResize() {},
        } as unknown as System),
        spyOn(framePacer, "tryReleasePresent").mockImplementation(() => true),
        spyOn(framePacer, "reserveFrameSlot").mockImplementation(() => {}),
        spyOn(framePacer, "releaseFrameSlot").mockImplementation(() => {}),
    ];
});
afterEach(() => {
    for (const s of spies) s.mockRestore();
    Mem.bind(oldMem as never);
    resetSplitStreamForTests();
});

function twinExecutor() {
    return {
        renderStats: { encodedDrawCalls: 0, mergedExtraDraws: 0 }, pendingBatchDraws: 0,
        setFfpFilterVocabulary() {}, setBytesSource() {}, flush() {}, clear() {}, setGuestRequestedMsaa() {},
        updateClipPlanes() {}, canUseDirectVertexInput: () => false, scrubDraw: () => false,
        drawPrimitive(_rt: unknown, _pt: number, _fvf: number, addr: number, count: number, view: Uint8Array, ...rest: unknown[]) {
            const stride = rest[8] as number;
            drawn.push(Array.from(view.subarray(addr, addr + count * stride)));
        },
        drawIndexedPrimitive() {}, syncSurfaceFromMemory() {}, finalizePendingDraws: () => null, flushVertexParams() {},
        ringBufferManager: { flushUniforms() {}, flushStorageBuffer() {}, nextFrame() {} },
        sampleFrameStats() {}, postSubmitCleanup() {}, discardPendingDraws() {}, invalidateSurfaceCache() {},
        endFrameForPresent() {},
    };
}

test("a split frame: recorded == replayed, no divergence, audited state equal, twin reads only its arena", () => {
    const front = new D3D8DeviceAdapter(splitFrontExecutor(), 32, 32, undefined, "front");
    const twin = new D3D8DeviceAdapter(twinExecutor() as never, 32, 32, undefined, "render");
    twin.useTwinArena(new D3D8TwinArena());
    twin.renderTarget.gpuTextureView = {} as GPUTextureView;
    attachD3D8Split(front, twin, dispatcher() as never);

    // Resource creation and a Lock/Unlock, as the module handlers drive them.
    const vbStorage = front.allocateResourceStorage(16 * 6);
    front.registerVertexBuffer(0x900, vbStorage, 16 * 6, FVF_XYZ_DIFFUSE, 8, 0);
    front.markBufferDirty("vb", 0x900, 0, 0, 16 * 6);
    for (let i = 0; i < 16 * 6; i++) mem[vbStorage + i] = i + 1;
    front.unlockGeometryBuffer("vb", 0x900);
    const texStorage = front.allocateResourceStorage(64);
    front.registerTexture(0xa00, { width: 4, height: 4, format: 21, renderTarget: false }, texStorage);
    mem.fill(0x5a, texStorage, texStorage + 64);
    front.noteTextureCpuWrite(0xa00);

    front.setRenderState(27, 1);
    front.setTextureStageState(0, 1, 4);
    front.setTransform(256, Float32Array.from({ length: 16 }, (_, i) => i));
    front.setFVF(FVF_XYZ_DIFFUSE);
    front.setStreamSource(0, 0x900, 16);
    front.setTextureByPtr(0, 0xa00);
    front.beginScene();
    front.clear(1, 0xff000000, 1, 0);
    expect(front.drawPrimitive(4, 0, 1)).toBe(0);
    expect(front.drawPrimitive(4, 9, 1) >>> 0).toBe(0x8876086c);
    const up = 0x8000;
    for (let i = 0; i < 48; i++) mem[up + i] = 0x80 + i;
    expect(front.drawPrimitiveUP(4, 1, up, 16)).toBe(0);
    front.endScene();
    expect(drawn).toHaveLength(0);

    guestReads = 0;
    expect(front.present()).toBe(0);
    expect(guestReads).toBe(0);

    expect(drawn).toEqual([
        Array.from(mem.subarray(vbStorage, vbStorage + 48)),
        Array.from(mem.subarray(up, up + 48)),
    ]);
    const stats = splitStats()!;
    expect(stats.divergences).toEqual({});
    expect(stats.replayErrors).toEqual({});
    expect(stats.encodeErrors).toEqual({});
    expect(stats.replayed).toBe(stats.recorded);
    // Only Present brought the twin current: the front's own internal calls never fence.
    expect(stats.fences).toBe(1);
    expect(stats.replayedByMethod.drawPrimitive).toBe(2);
    expect(stats.replayedByMethod.drawPrimitiveUPBytes).toBe(1);
    expect(stats.replayedByMethod.unlockGeometryBufferBytes).toBe(1);
    expect(stats.replayedByMethod.unlockTextureBytes).toBe(1);
    const audit = d3d8SplitAudit([front]);
    expect(audit.devices).toBe(1);
    expect(audit.checked).toBeGreaterThan(30);
    expect(audit.differences).toEqual([]);
});

test("the audit sees a twin that missed a call", () => {
    const front = new D3D8DeviceAdapter(splitFrontExecutor(), 32, 32, undefined, "front");
    const twin = new D3D8DeviceAdapter(twinExecutor() as never, 32, 32, undefined, "render");
    twin.useTwinArena(new D3D8TwinArena());
    attachD3D8Split(front, twin, dispatcher() as never);
    front.setRenderState(27, 1);
    twin.setRenderState(28, 1);
    expect(d3d8SplitAudit([front]).differences.some((d) => d.startsWith("getAllRenderStates"))).toBe(true);
});

test("a split front that reaches for its executor fails loudly", () => {
    expect(() => (splitFrontExecutor() as unknown as { flush(): void }).flush()).toThrow(/split front reached its executor/);
});

test("a buffer the front retires inside another call is retired on the twin too", () => {
    const front = new D3D8DeviceAdapter(splitFrontExecutor(), 32, 32, undefined, "front");
    const twin = new D3D8DeviceAdapter(twinExecutor() as never, 32, 32, undefined, "render");
    twin.useTwinArena(new D3D8TwinArena());
    twin.renderTarget.gpuTextureView = {} as GPUTextureView;
    attachD3D8Split(front, twin, dispatcher() as never);
    const vb = createComObject(0x10000);
    resourceToDevice.set(vb, front);
    try {
        front.registerVertexBuffer(vb, front.allocateResourceStorage(64), 64, FVF_XYZ_DIFFUSE, 0, 0);
        front.setStreamSource(0, vb, 16);
        expect(releaseBufferReference(vb, "vb")).toBe(0);   // public count 0; the binding keeps it
        expect(front.vbData.has(vb)).toBe(true);
        front.setStreamSource(0, 0, 0);                      // the last reference goes inside this call
        expect(front.vbData.has(vb)).toBe(false);
        front.present();
        // Told, not derived: the twin has no COM counts of its own.
        expect(splitStats()!.replayedByMethod.destroyBuffer).toBe(1);
        expect(twin.vbData.has(vb)).toBe(false);
        expect(d3d8SplitAudit([front]).differences).toEqual([]);
    } finally {
        resourceToDevice.delete(vb);
        forgetComObject(vb);
    }
});
test("__splitDropReplay: the front records and answers as before, nothing replays", () => {
    const flags = globalThis as { __splitDropReplay?: boolean };
    flags.__splitDropReplay = true;
    try {
        const front = new D3D8DeviceAdapter(splitFrontExecutor(), 32, 32, undefined, "front");
        const twin = new D3D8DeviceAdapter(twinExecutor() as never, 32, 32, undefined, "render");
        twin.useTwinArena(new D3D8TwinArena());
        attachD3D8Split(front, twin, dispatcher() as never);
        front.setRenderState(27, 1);
        front.setFVF(FVF_XYZ_DIFFUSE);
        expect(front.drawPrimitive(4, 0, 1) >>> 0).toBe(0x8876086c);
        expect(front.present()).toBe(0);
        const stats = splitStats()!;
        expect(stats.recorded).toBeGreaterThan(0);
        expect(stats.replayed).toBe(0);
        expect(stats.droppedBytes).toBeGreaterThan(0);
        expect(front.getRenderState(27)).toBe(1);
        expect(twin.getRenderState(27)).toBe(0);
    } finally {
        delete flags.__splitDropReplay;
    }
});

test("a draw the guest ring carried under an open write Lock reaches the twin with the locked bytes", () => {
    const queue = dispatcher();
    const front = new D3D8DeviceAdapter(splitFrontExecutor(), 32, 32, undefined, "front");
    const twin = new D3D8DeviceAdapter(twinExecutor() as never, 32, 32, undefined, "render");
    const arena = new D3D8TwinArena();
    twin.useTwinArena(arena);
    twin.renderTarget.gpuTextureView = {} as GPUTextureView;
    attachD3D8Split(front, twin, queue as never);
    const storage = front.allocateResourceStorage(48);
    front.registerVertexBuffer(0x900, storage, 48, FVF_XYZ_DIFFUSE, 8, 0);
    front.setFVF(FVF_XYZ_DIFFUSE);
    front.setStreamSource(0, 0x900, 16);
    front.markBufferDirty("vb", 0x900, 0, 0, 48);            // Lock for write, never unlocked
    for (let i = 0; i < 48; i++) mem[storage + i] = 0x40 + i;
    queue.client().drainBegin();                              // the ring handler's draw
    expect(front.drawPrimitive(4, 0, 1)).toBe(0);
    queue.client().drainEnd();
    queue.client().drainBegin();                              // a drain without a draw adds nothing
    queue.client().drainEnd();
    front.present();
    const stats = splitStats()!;
    expect(stats.replayedByMethod.syncGeometryBufferBytes).toBe(1);
    expect(stats.divergences).toEqual({});
    const at = twin.vbData.get(0x900)!.guestPtr;
    expect(Array.from(arena.view().subarray(at, at + 48))).toEqual(Array.from(mem.subarray(storage, storage + 48)));
});
