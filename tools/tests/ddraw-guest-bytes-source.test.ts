/**
 * R5 of the render-off-thread plan: every place the DDraw executor and surface sync read or
 * land guest bytes themselves goes through an injected GuestBytes source, so a render twin
 * with no guest memory can point them at its own arena. Guest memory is the default.
 *
 * The census is the guest-memory borrow probe: with an arena installed, none of these paths
 * may borrow guest memory, and the bytes they read/land are the arena's. Each case runs a
 * guest-memory arm too, which must borrow — the probe would otherwise prove nothing.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { System } from "../../src/worker/core/system";
import { setGuestMemoryBorrowProbe, toPlainGuestMemory } from "../../src/worker/core/memory/guest-memory";
import { guestMemoryBytes, type GuestBytes } from "../../src/worker/core/memory/guest-bytes";
import { DDrawWebGPUExecutor } from "../../src/worker/backends/webgpu/ddraw/ddraw-backend-executor";
import { SurfaceSyncManager, setAuthorityGpu, surfaceSyncManager } from "../../src/worker/modules/ddraw/surface-sync";
import { DDSCAPS_TEXTURE } from "../../src/worker/modules/ddraw/constants";
import type { RenderSurface } from "../../src/worker/modules/ddraw/com-objects";
import { useWebGpuFlags } from "./helpers/scoped-globals";

useWebGpuFlags();

const PTR = 0x1000, W = 64, H = 64, PITCH = W * 2;
const RGB565 = { flags: 0x40, bpp: 16, rMask: 0xf800, gMask: 0x07e0, bMask: 0x001f, aMask: 0 };

const guest = new Uint8Array(0x20000);
/** v86 hands guest RAM out as a Proxy; normalizing it is what records the guest buffer. */
const guestProxy = new Proxy(guest, {
    get(target, prop) {
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
    },
});
const arena = new Uint8Array(0x20000);
const arenaBytes: GuestBytes = { isGuestMemory: false, view: () => arena };

let borrows = 0;
const system = System.getInstance() as unknown as { process: unknown };
let savedProcess: unknown;
beforeEach(() => {
    guest.fill(0);
    arena.fill(0);
    borrows = 0;
    savedProcess = system.process;
    system.process = { getCurrentMemory: () => toPlainGuestMemory(guestProxy), getModule: () => null };
    setGuestMemoryBorrowProbe(() => { borrows++; });
});
afterEach(() => {
    setGuestMemoryBorrowProbe(null);
    system.process = savedProcess;
});

function surface(extra: Partial<RenderSurface> = {}): RenderSurface {
    return {
        surfaceType: "render_surface", width: W, height: H, pitch: PITCH, caps: 0, surfacePtr: PTR,
        surfacePtrAllocated: true, attachedSurfaceAddr: 0, format: RGB565,
        gpuTexture: { format: "rgba8unorm", createView: () => ({}) } as unknown as GPUTexture,
        gpuTextureView: {} as GPUTextureView, gpuTextureFormat: "rgba8unorm",
        mode: "GPU_ONLY", version: 0, gpuDirty: false, everLocked: false, lastUploadVersion: -1,
        writeGeneration: 0, ...extra,
    } as unknown as RenderSurface;
}

/** One opaque white RGB565 pixel at the surface origin of `mem`. */
function paint(mem: Uint8Array): void {
    mem[PTR] = 0xff;
    mem[PTR + 1] = 0xff;
}

/** A device whose texture copies read a fixed RGBA pattern and whose writes are recorded. */
function fakeGpu() {
    const writes: Uint8Array[] = [];
    const queue = {
        submit(cmds: Array<{ ops: Array<() => void> }>) { for (const c of cmds) for (const op of c.ops) op(); },
        writeTexture(_dst: unknown, data: Uint8Array) { writes.push(new Uint8Array(data.buffer, data.byteOffset, Math.min(8, data.byteLength)).slice()); },
        writeBuffer() {},
    };
    const device = {
        createBuffer({ size }: { size: number }) {
            const data = new Uint8Array(size);
            return { size, data, mapAsync: async () => {}, getMappedRange: (o = 0, l = size) => data.buffer.slice(o, o + l), unmap() {}, destroy() {} };
        },
        createCommandEncoder() {
            const ops: Array<() => void> = [];
            return {
                copyTextureToBuffer(_s: unknown, dst: { buffer: { data: Uint8Array } }) {
                    ops.push(() => dst.buffer.data.fill(0xff));
                },
                finish: () => ({ ops }),
            };
        },
        queue,
    };
    return { device: device as unknown as GPUDevice, queue: queue as unknown as GPUQueue, writes };
}

/** The executor fields the guest-bytes paths touch; the GPU-side collaborators are recorders. */
function executor(bytes: GuestBytes, gpu: ReturnType<typeof fakeGpu>) {
    const converted: Uint8Array[] = [];
    const exec = Object.assign(Object.create(DDrawWebGPUExecutor.prototype), {
        device: gpu.device, queue: gpu.queue, currentEncoder: {}, currentRenderPass: null,
        debugFlags: { textureConverterDebugMode: 0 }, renderStats: { texHashScans: 0, texHashBytes: 0 },
        textureUploadDiagCount: 0, warnedMissingGpuFormat: new Set(),
        textureConverter: {
            // Refuses, so a Lock readback also crosses the fallback to the copy path.
            reverseConversion: () => ({ encode: () => null, release() {} }),
            convertToTexture: (_e: unknown, mem: Uint8Array, ptr: number) => { converted.push(mem.subarray(ptr, ptr + 2)); },
            convertSync: (mem: Uint8Array, ptr: number, w: number, h: number) => {
                converted.push(mem.subarray(ptr, ptr + 2));
                return new Uint8Array(w * h * 4);
            },
        },
        noteRecordedTexture() {}, beforeQueueWrite() {}, flush() {}, ensureSurfaceGPUResources() {},
        shouldTraceLargeTexture: () => false,
    }) as DDrawWebGPUExecutor;
    exec.setBytesSource(bytes);
    return { exec, converted, priv: exec as unknown as Record<string, (...a: unknown[]) => unknown> };
}

const ARMS: Array<[string, GuestBytes, Uint8Array]> = [["arena", arenaBytes, arena], ["guest memory", guestMemoryBytes, guest]];

describe.each(ARMS)("with %s installed", (name, bytes, mem) => {
    const expectBorrows = () => {
        if (name === "arena") expect(borrows).toBe(0);
        else expect(borrows).toBeGreaterThan(0);
    };

    test("surface sync: CPU→GPU decode reads the source", () => {
        const gpu = fakeGpu();
        paint(mem);
        const s = surface({ mode: "CPU", gpuDirty: true });
        expect(new SurfaceSyncManager(bytes).syncToGPU(s, gpu.queue, { force: true })).toBe(true);
        expect(Array.from(gpu.writes[0]!.subarray(0, 4))).toEqual([255, 255, 255, 255]);
        expectBorrows();
    });

    test("surface sync: a GPU→CPU readback lands in the source", async () => {
        const gpu = fakeGpu();
        const s = surface();
        setAuthorityGpu(s);
        expect(await new SurfaceSyncManager(bytes).syncToCPU(s, gpu.device, gpu.queue)).toBe(true);
        expect(mem[PTR]).toBe(0xff);
        expect((mem === arena ? guest : arena)[PTR]).toBe(0);
        expectBorrows();
    });

    test("surface sync: the cached-RGBA readback lands in the source", () => {
        const s = surface();
        setAuthorityGpu(s);
        s.rgbaScratch = new Uint8Array(W * H * 4).fill(0xff);
        s.rgbaScratchVersion = s.version;
        expect(new SurfaceSyncManager(bytes).syncToCPUFromScratch(s)).toBe(true);
        expect(mem[PTR]).toBe(0xff);
        expectBorrows();
    });

    test("executor: texture upload (GPU converter path) and the blank-texture probe read the source", () => {
        const { exec, converted } = executor(bytes, fakeGpu());
        paint(mem);
        // A never-written texture: uploaded only because the source holds pixels.
        exec.syncSurfaceFromMemory(surface({ caps: DDSCAPS_TEXTURE, mode: "CPU", gpuDirty: true }));
        expect(converted.length).toBe(1);
        expect(Array.from(converted[0]!)).toEqual([0xff, 0xff]);
        expectBorrows();
    });

    test("executor: texture upload (CPU path) reads the source", () => {
        const { exec, converted } = executor(bytes, fakeGpu());
        paint(mem);
        exec.syncSurfaceFromMemory(surface({ width: 8, height: 8, pitch: 16, mode: "CPU", gpuDirty: true, version: 1 }));
        expect(converted.length).toBe(1);
        expect(Array.from(converted[0]!)).toEqual([0xff, 0xff]);
        expectBorrows();
    });

    test("executor: Lock readback, scratch readback, content hash and authored mips use the source", async () => {
        const gpu = fakeGpu();
        const { exec, priv } = executor(bytes, gpu);
        const s = surface();
        setAuthorityGpu(s);
        await exec.syncSurfaceToMemory(s);
        expect(mem[PTR]).toBe(0xff);

        const t = surface();
        setAuthorityGpu(t);
        t.rgbaScratch = new Uint8Array(W * H * 4).fill(0xff);
        t.rgbaScratchVersion = t.version;
        t.surfacePtr = PTR + 0x4000;
        expect(exec.syncSurfaceToMemoryFromScratch(t)).toBe(true);
        expect(mem[PTR + 0x4000]).toBe(0xff);

        expect(priv.hashSurfaceBytes!.call(exec, surface())).not.toBe(0);

        const root = surface({ gpuMipLevels: 2, mipSublevels: [surface({ width: 32, height: 32, pitch: 64 })] } as Partial<RenderSurface>);
        expect(priv.uploadAuthoredMips!.call(exec, root)).toBe(true);
        expect(gpu.writes.length).toBe(1);
        expectBorrows();
    });
});

test("the default executor and sync manager read guest memory", () => {
    const { exec } = executor(guestMemoryBytes, fakeGpu());
    expect(exec.bytesSource).toBe(guestMemoryBytes);
    expect(surfaceSyncManager.bytes).toBe(guestMemoryBytes);
});

test("census: neither file reaches guest memory except through its bytes source", () => {
    const root = join(import.meta.dir, "..", "..", "src", "worker");
    for (const file of ["backends/webgpu/ddraw/ddraw-backend-executor.ts", "modules/ddraw/surface-sync.ts"]) {
        const text = readFileSync(join(root, file), "utf8");
        expect({ file, sites: text.match(/getCurrentMemory\(|toPlainGuestMemory\(|borrowGuestMemory\(|\.mem8\b/g) ?? [] })
            .toEqual({ file, sites: [] });
    }
});

test("the borrow probe fires for guest memory only, however it is spelled", () => {
    const fired = () => { const before = borrows; return () => borrows - before; };
    let delta = fired();
    toPlainGuestMemory(guestProxy);
    expect(delta()).toBe(1);
    delta = fired();
    toPlainGuestMemory(guest.subarray(16)); // a plain view over the guest buffer
    expect(delta()).toBe(1);
    delta = fired();
    toPlainGuestMemory(arena);
    toPlainGuestMemory(new Uint8Array(8));
    expect(delta()).toBe(0);
});
test("the first texture upload sees sparse writes between sampled bytes", () => {
    const pitch = 2048, height = 512;
    const storage = new Uint8Array(3 + PTR + pitch * height + 1).fill(255);
    const mem = storage.subarray(3, storage.length - 1);
    const { exec, converted } = executor({ isGuestMemory: false, view: () => mem }, fakeGpu());
    const bind = () => exec.syncSurfaceFromMemory(surface({
        width: 512, height, pitch, caps: DDSCAPS_TEXTURE, mode: "CPU", gpuDirty: true,
        format: { ...RGB565, bpp: 32, rMask: 0xff0000, gMask: 0xff00, bMask: 0xff },
    }));
    mem.fill(0, PTR);
    bind();
    expect(converted).toHaveLength(0);
    for (const offset of [2, 1, pitch * height - 1]) {
        mem[PTR + offset] = 255;
        bind();
        expect(converted).toHaveLength(1);
        converted.length = 0;
        mem[PTR + offset] = 0;
    }
});
