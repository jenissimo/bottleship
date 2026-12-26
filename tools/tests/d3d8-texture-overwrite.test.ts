/**
 * A Direct3D 8 shader draw samples its textures as they were when it was called.
 *
 * Such a draw waits in a batch. A texture upload reaches the queue at once, or as a conversion in
 * the encoder that is submitted ahead of the batch, so a batch that samples the texture is submitted
 * before either. The fake GPU here orders writes and submits the way the queue does and reports what
 * each draw sampled.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { guestMemoryBytes } from "../../src/worker/core/memory/guest-bytes";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { DDrawWebGPUExecutor } from "../../src/worker/backends/webgpu/ddraw/ddraw-backend-executor";
import {
    registerQueueWriteGuard, unregisterQueueWriteGuard,
} from "../../src/worker/backends/webgpu/shared/queue-write-guard";
import { uploadToGPUTexture } from "../../src/worker/modules/ddraw/gpu-texture-utils";
import { setAuthorityCpu } from "../../src/worker/modules/ddraw/surface-sync";
import { DDSCAPS_TEXTURE } from "../../src/worker/modules/ddraw/constants";
import { useWebGpuFlags } from "./helpers/scoped-globals";

useWebGpuFlags("GPUBufferUsage", "GPUTextureUsage");

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type FakeTexture = { format: string; width: number; height: number; texel: number };
type FakeBuffer = { size: number; bytes: Uint8Array; destroyed: boolean };

const VB = 0x900, IB = 0x920, STRIDE = 16, VERTICES = 64;
const TRIANGLES = 4, FAN = 6, D3DFMT_INDEX16 = 101, D3DUSAGE_DYNAMIC = 0x200, D3DLOCK_DISCARD = 0x2000;
const UP_DATA = 0x4000;

let mem: Uint8Array, next: number, oldMem: unknown, systemSpy: { mockRestore(): void };
let guard: DDrawWebGPUExecutor | null = null;

const queue = {
    writeTexture: (dst: { texture: FakeTexture }, data: Uint8Array) => { dst.texture.texel = data[0]!; },
    writeBuffer(buffer: FakeBuffer, offset: number, data: ArrayBuffer | Uint8Array, from = 0, size?: number) {
        const all = data instanceof Uint8Array ? data : new Uint8Array(data);
        buffer.bytes.set(all.subarray(from, size === undefined ? undefined : from + size), offset);
    },
};
const device = {
    queue,
    createBuffer: ({ size }: { size: number }): FakeBuffer & { destroy(): void } =>
        ({ size, bytes: new Uint8Array(size), destroyed: false, destroy() { this.destroyed = true; } }),
    createSampler: () => ({}),
    createCommandEncoder: (): (() => void)[] => [],
};
const backend = { kind: "webgpu", getDevice: () => device, getQueue: () => queue };

beforeEach(() => {
    mem = new Uint8Array(1024 * 1024); next = 0x8000;
    oldMem = (Mem as Any).memoryGetter;
    Mem.bind(() => mem);
    systemSpy = spyOn(System, "getInstance").mockReturnValue({
        process: {
            getModule: () => null,
            getCurrentMemory: () => mem,
            memory: { alloc: (n: number) => { const p = next; next += (n + 15) & ~15; return p; }, free() {} },
        },
        services: { render: { getBackend: () => backend } },
    } as unknown as System);
});
afterEach(() => {
    if (guard) unregisterQueueWriteGuard(guard);
    guard = null;
    systemSpy.mockRestore();
    Mem.bind(oldMem as never);
});

/** A bound texture whose guest copy is one value; `guest` differs from the GPU copy until it is uploaded. */
function surface(texel: number): Any {
    const gpuTexture: FakeTexture = { format: "rgba8unorm", width: 1, height: 1, texel: 0 };
    return { surfaceType: "bitmap_texture", guest: texel, uploaded: 0, gpuTexture, gpuTextureView: { of: gpuTexture } };
}

function upload(texture: FakeTexture, texel: number): void {
    uploadToGPUTexture(queue as unknown as GPUQueue, texture as unknown as GPUTexture, new Uint8Array(4).fill(texel), 1, 1);
}

/** The same as a surface that the real executor uploads: 64x64 and larger are converted on the GPU. */
function convertedSurface(size: number, texel: number): Any {
    const ptr = next; next += size * size * 4;
    const gpuTexture: FakeTexture = { format: "rgba8unorm", width: size, height: size, texel: 0 };
    const s = {
        surfaceType: "render_surface", width: size, height: size, pitch: size * 4, caps: DDSCAPS_TEXTURE, surfacePtr: ptr,
        surfacePtrAllocated: true, attachedSurfaceAddr: 0,
        format: { flags: 0x41, bpp: 32, rMask: 0xff0000, gMask: 0xff00, bMask: 0xff, aMask: 0xff000000 },
        gpuTexture, gpuTextureView: { of: gpuTexture }, gpuTextureFormat: "rgba8unorm",
        mode: "CPU_ONLY", version: 0, gpuDirty: false, everLocked: true, lastUploadVersion: -1, writeGeneration: 0,
        write(value: number) {
            mem.fill(value, ptr, ptr + size * size * 4);
            s.version++;
            setAuthorityCpu(s as Any);
        },
    };
    s.write(texel);
    return s;
}

function setup() {
    /** Per submitted batch, per draw: the texel each bound stage sampled, then the first vertex byte. */
    const batches: number[][][] = [];
    const vertices: number[] = [];
    const executor = Object.create(DDrawWebGPUExecutor.prototype) as Any;
    const realPrepare = DDrawWebGPUExecutor.prototype.prepareTexture as Any;
    for (const [k, value] of Object.entries({
        deviceLost: false, currentEncoder: null, currentRenderPass: null, currentBatch: null,
        encoderEpoch: 1, textureEpochs: new WeakMap(), debugFlags: { disableTextureOverwriteSubmit: false, disableCpuTextureHash: true },
        waitingDraws: null, device, queue,
        backend: { kind: "webgpu" }, renderStats: { texSyncs: 0 }, textureUploadDiagCount: 0, textureDrawDiagCount: 0,
        resetBindFastPath() {}, shouldTraceLargeTexture: () => false,
        textureConverter: {
            convertToTexture(encoder: (() => void)[], bytes: Uint8Array, ptr: number, _w: number, _h: number, _pitch: number, _format: unknown, texture: FakeTexture) {
                const texel = bytes[ptr]!;
                encoder.push(() => { texture.texel = texel; });
            },
            convertSync: (bytes: Uint8Array, ptr: number, w: number, h: number) => new Uint8Array(w * h * 4).fill(bytes[ptr]!),
        },
        setFfpFilterVocabulary() {}, scrubDraw: () => false,
        flush() {
            for (const run of executor.currentEncoder ?? []) run();
            executor.currentEncoder = null; executor.encoderEpoch++;
        },
        createDepthStencilForProgrammable: () => ({}),
        tryAdoptFreshAliasUpload() {}, regenerateMipsIfNeeded() {},
        prepareTexture(stage: number, s: Any) {
            if (s.surfaceType === "render_surface") { realPrepare.call(executor, stage, s); return; }
            if (s.uploaded === s.guest) return;
            upload(s.gpuTexture, s.guest);
            s.uploaded = s.guest;
        },
    })) Object.defineProperty(executor, k, { value, writable: true, configurable: true });
    executor.setBytesSource(guestMemoryBytes);
    guard = executor;
    registerQueueWriteGuard(executor);

    const d = new D3D8DeviceAdapter(executor, 32, 32, backend as never) as Any;
    const vs = { decl: [{ stream: 0 }], streamStrides: [STRIDE], compiled: { analysis: { constantCount: 4 } } };
    Object.assign(d.shaders, { isProgrammable: () => true, isDeclOnly: () => false, getActiveVs: () => vs, getActivePs: () => null });
    const stages: Any[] = [];
    Object.assign(d, { stageTexForDraw: (stage: number) => stages[stage] ?? null });
    d.activeRenderTarget.gpuTextureView = {};
    const p = d.programmable;
    p.resolveProgrammablePipeline = () => 0;
    p.samplerCache = { tryAcquire: () => null };
    p.backendExecutor = {
        execute(frame: Any) {
            const drawn: number[][] = [];
            for (let i = 0; i < frame.drawStateCount; i++) {
                const views = frame.drawStates[i].textures as ({ of: FakeTexture } | null)[];
                drawn.push(views.filter((v) => v !== null).map((v) => v!.of.texel));
            }
            batches.push(drawn);
            const recorded = d.recordedVertexBuffers as { buffer: FakeBuffer; offset: number }[];
            for (const { buffer, offset } of recorded.splice(0)) vertices.push(buffer.bytes[offset]!);
        },
    };
    d.recordedVertexBuffers = [];
    const recorder = p.getCommandRecorder();
    const { recordDraw, recordDrawIndexed } = recorder;
    recorder.recordDraw = (c: Any) => { d.recordedVertexBuffers.push({ buffer: c.gpuBuffer, offset: c.bufferOffset }); recordDraw.call(recorder, c); };
    recorder.recordDrawIndexed = (c: Any) => { d.recordedVertexBuffers.push({ buffer: c.vbGpuBuffer, offset: c.vbOffset }); recordDrawIndexed.call(recorder, c); };

    d.registerVertexBuffer(VB, d.allocateResourceStorage(VERTICES * STRIDE), VERTICES * STRIDE, 0, D3DUSAGE_DYNAMIC, 0);
    d.registerIndexBuffer(IB, d.allocateResourceStorage(64), 64, D3DFMT_INDEX16, 0, 0);
    d.setStreamSource(0, VB, STRIDE);
    d.setIndices(IB, 0);
    return {
        d, stages, vertices,
        submit: (): number[][][] => { d.submitProgrammablePending(); return batches.splice(0); },
    };
}

const DRAWS: Record<string, (d: Any) => number> = {
    DrawPrimitive: (d) => d.drawPrimitive(TRIANGLES, 0, 1),
    DrawIndexedPrimitive: (d) => d.drawIndexedPrimitive(TRIANGLES, 0, 3, 0, 1),
    DrawPrimitiveUP: (d) => d.drawPrimitiveUP(TRIANGLES, 1, UP_DATA, STRIDE),
    DrawIndexedPrimitiveUP: (d) => d.drawIndexedPrimitiveUP(TRIANGLES, 0, 3, 1, UP_DATA + 0x800, false, UP_DATA, STRIDE),
    "a fan": (d) => d.drawPrimitive(FAN, 0, 2),
};

describe("a Direct3D 8 shader draw samples its textures as they were when it was called", () => {
    for (const [name, draw] of Object.entries(DRAWS)) {
        test(`${name}, with the texture written between two draws`, () => {
            const s = setup();
            const glyphs = s.stages[0] = surface(1);
            expect(draw(s.d)).toBe(0);
            glyphs.guest = 2;
            expect(draw(s.d)).toBe(0);
            expect(s.submit()).toEqual([[[1]], [[2]]]);
        });
    }

    test("a texture of a later stage, while the first one stays", () => {
        const s = setup();
        s.stages[0] = surface(5);
        const light = s.stages[1] = surface(1);
        DRAWS.DrawPrimitive!(s.d);
        light.guest = 2;
        DRAWS.DrawPrimitive!(s.d);
        expect(s.submit()).toEqual([[[5, 1]], [[5, 2]]]);
    });

    for (const size of [16, 64]) {
        test(`a ${size}x${size} texture through the executor's own upload`, () => {
            const s = setup();
            const tex = s.stages[0] = convertedSurface(size, 1);
            DRAWS.DrawPrimitive!(s.d);
            tex.write(2);
            DRAWS.DrawPrimitive!(s.d);
            DRAWS.DrawPrimitive!(s.d);
            expect(s.submit()).toEqual([[[1]], [[2], [2]]]);
        });
    }

    test("a write that no later draw asked for: a copy into the texture", () => {
        const s = setup();
        const tex = s.stages[0] = surface(1);
        DRAWS.DrawPrimitive!(s.d);
        upload(tex.gpuTexture, 9);
        expect(s.submit()).toEqual([[[1]]]);
    });

    test("textures that no waiting draw samples are uploaded without a submit", () => {
        const s = setup();
        const a = surface(1), b = surface(2);
        s.stages[0] = a; DRAWS.DrawPrimitive!(s.d);
        s.stages[0] = b; DRAWS.DrawPrimitive!(s.d);
        s.stages[0] = a; DRAWS.DrawPrimitive!(s.d);
        expect(s.submit()).toEqual([[[1], [2], [1]]]);
        // Submitted: writing it now cannot change those draws.
        b.guest = 3;
        DRAWS.DrawPrimitive!(s.d);
        s.stages[0] = b; DRAWS.DrawPrimitive!(s.d);
        expect(s.submit()).toEqual([[[1], [3]]]);
    });

    test("the vertices, rewritten together with the texture, stay with their draws", () => {
        const s = setup();
        const tex = s.stages[0] = surface(1);
        for (const [vertex, texel] of [[11, 1], [12, 2], [13, 2]] as const) {
            const at = s.d.vbData.get(VB).guestPtr;
            mem.fill(vertex, at, at + 3 * STRIDE);
            s.d.markBufferDirty("vb", VB, 0, 3 * STRIDE, VERTICES * STRIDE, D3DLOCK_DISCARD);
            tex.guest = texel;
            DRAWS.DrawPrimitive!(s.d);
        }
        expect(s.submit()).toEqual([[[1]], [[2], [2]]]);
        expect(s.vertices).toEqual([11, 12, 13]);
    });
});