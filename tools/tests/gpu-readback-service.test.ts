/**
 * The API-agnostic halves of a readback fence: the front-side GpuWriteLedger (core/gpu) and
 * the render-side readback service (backends/webgpu/shared/gpu-readback.ts), plus the frame
 * pacer's no-wait release that lets a Present complete without parking the guest.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GpuWriteLedger } from "../../src/worker/core/gpu/gpu-write-ledger";
import {
    readTextureRegion, releaseReadbackStaging, textureReadbackCounters,
} from "../../src/worker/backends/webgpu/shared/gpu-readback";
import { framePacer } from "../../src/worker/core/frame-pacer";

const gpuGlobals = globalThis as Record<string, unknown>;
gpuGlobals.GPUBufferUsage ??= { MAP_READ: 1, COPY_DST: 8 };
gpuGlobals.GPUMapMode ??= { READ: 1 };

interface FakeTexture { format: GPUTextureFormat; width: number; height: number; texels: Uint8Array }

function fakeTexture(width: number, height: number, format: GPUTextureFormat): FakeTexture {
    const texels = new Uint8Array(width * height * 4);
    for (let i = 0; i < texels.length; i++) texels[i] = (i * 7) & 0xff;
    return { format, width, height, texels };
}

function fakeDevice() {
    const stats = { buffersCreated: 0, origins: [] as Array<{ x: number; y: number }>, rowPitches: [] as number[] };
    const device = {
        createBuffer({ size }: { size: number }) {
            stats.buffersCreated++;
            const data = new Uint8Array(size);
            return {
                size, data,
                async mapAsync() {},
                getMappedRange: (offset = 0, length = size) => data.buffer.slice(offset, offset + length),
                unmap() {},
                destroy() {},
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
        queue: { submit(cmds: Array<{ ops: Array<() => void> }>) { for (const c of cmds) for (const op of c.ops) op(); } },
    };
    return { device: device as unknown as GPUDevice, stats };
}

let gpu: ReturnType<typeof fakeDevice>;
beforeEach(() => {
    textureReadbackCounters.reset();
    gpu = fakeDevice();
});

// ── the ledger ────────────────────────────────────────────────────────────────────────

describe("GpuWriteLedger", () => {
    test("a resource needs a readback only after a GPU write its CPU copy has not caught up with", () => {
        const ledger = new GpuWriteLedger(), a = {}, b = {};
        expect(ledger.needsReadback(a)).toBe(false);
        ledger.noteGpuWrite(a);
        expect(ledger.needsReadback(a)).toBe(true);
        expect(ledger.needsReadback(b)).toBe(false);
        ledger.noteCpuWrite(a);
        expect(ledger.needsReadback(a)).toBe(false);
    });

    test("a write after a readback's checkpoint keeps the resource dirty, even in a run of writes", () => {
        const ledger = new GpuWriteLedger(), a = {};
        ledger.noteGpuWrite(a);
        const token = ledger.checkpoint();
        ledger.noteGpuWrite(a);              // same resource as the last write: must still count
        ledger.completeReadback(a, token);
        expect(ledger.needsReadback(a)).toBe(true);
        const token2 = ledger.checkpoint();
        ledger.completeReadback(a, token2);
        expect(ledger.needsReadback(a)).toBe(false);
    });

    test("a CPU write after the last GPU write keeps the same resource recordable", () => {
        const ledger = new GpuWriteLedger(), a = {};
        ledger.noteGpuWrite(a);
        ledger.noteCpuWrite(a);
        ledger.noteGpuWrite(a);
        expect(ledger.needsReadback(a)).toBe(true);
        const mark = ledger.checkpoint();
        expect(ledger.changedSince(a, mark)).toBe(false);
        ledger.noteCpuWrite(a);
        expect(ledger.changedSince(a, mark)).toBe(true);
        expect(ledger.gpuWroteSince(a, mark)).toBe(false);
    });
});

// ── the shared readback service ───────────────────────────────────────────────────────

describe("readTextureRegion", () => {
    test("copies the region with 256-byte rows and reuses one staging buffer per owner", async () => {
        const tex = fakeTexture(70, 3, "rgba8unorm");
        const owner = {};
        const got: number[][] = [];
        const sink = (r: Uint8Array, stride: number, rowBytes: number, height: number) => {
            for (let y = 0; y < height; y++) got.push(Array.from(r.subarray(y * stride, y * stride + rowBytes)));
            return true;
        };
        const region = { x: 2, y: 1, width: 65, height: 2 };
        expect(await readTextureRegion(gpu.device, { owner, texture: tex as never, region }, sink)).toBe(true);
        expect(gpu.stats.rowPitches[0]).toBe(512);                 // 65 * 4 = 260 → 512
        expect(gpu.stats.origins[0]).toEqual({ x: 2, y: 1, z: 0 });
        expect(got[0]).toEqual(Array.from(tex.texels.subarray((70 + 2) * 4, (70 + 2 + 65) * 4)));
        await readTextureRegion(gpu.device, { owner, texture: tex as never, region: { x: 0, y: 0, width: 8, height: 1 } }, () => true);
        expect(gpu.stats.buffersCreated).toBe(1);                  // smaller read reuses the slot
        releaseReadbackStaging(owner);
        expect(textureReadbackCounters).toMatchObject({ roundTrips: 2, stagingCreated: 1, failed: 0 });
    });

    test("drops the bytes of a superseded generation and refuses a format it has no layout for", async () => {
        const tex = fakeTexture(4, 4, "bgra8unorm");
        let landed = false;
        const sink = () => { landed = true; return true; };
        expect(await readTextureRegion(gpu.device, {
            owner: {}, texture: tex as never, region: { x: 0, y: 0, width: 4, height: 4 }, stillCurrent: () => false,
        }, sink)).toBe(false);
        expect(landed).toBe(false);
        const depth = { ...tex, format: "depth24plus" as GPUTextureFormat };
        expect(await readTextureRegion(gpu.device, { owner: {}, texture: depth as never, region: { x: 0, y: 0, width: 4, height: 4 } }, sink)).toBe(false);
        expect(textureReadbackCounters).toMatchObject({ dropped: 1, failed: 1, roundTrips: 1 });
    });
});

describe("FramePacer.tryReleasePresent", () => {
    const pacer = framePacer as unknown as {
        running: boolean; permitAvailable: boolean; totalWaits: number; immediatePresents: number;
        immediateCount: number; immediateTick: number; rafTick: number; stop(): void;
    };
    let saved: Record<string, unknown>;
    beforeEach(() => {
        saved = { running: pacer.running, permitAvailable: pacer.permitAvailable };
        pacer.running = true;
    });
    afterEach(() => {
        pacer.stop();
        Object.assign(pacer, saved);
    });

    test("interval ONE takes a pending permit, and consumes nothing when it must wait", () => {
        pacer.permitAvailable = true;
        const waits = pacer.totalWaits;
        expect(framePacer.tryReleasePresent(1)).toBe(true);
        expect(pacer.permitAvailable).toBe(false);
        expect(pacer.totalWaits).toBe(waits + 1);
        expect(framePacer.tryReleasePresent(1)).toBe(false);
        expect(pacer.totalWaits).toBe(waits + 1);
        expect(framePacer.tryReleasePresent(2)).toBe(false);
    });

    test("IMMEDIATE releases up to the per-refresh bound, and the parked one is counted once", () => {
        pacer.immediateTick = pacer.rafTick; pacer.immediateCount = 0;
        const before = pacer.immediatePresents;
        for (let i = 0; i < 8; i++) expect(framePacer.tryReleasePresent(0)).toBe(true);
        expect(framePacer.tryReleasePresent(0)).toBe(false);
        expect(pacer.immediatePresents).toBe(before + 8);
        void framePacer.waitForPresentInterval(0);
        expect(pacer.immediatePresents).toBe(before + 9);
        expect(pacer.immediateCount).toBe(9);
    });
});
