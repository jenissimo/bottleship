import { describe, expect, test } from "bun:test";
import { DDrawWebGPUExecutor } from "../../src/worker/backends/webgpu/ddraw/ddraw-backend-executor";
import { System } from "../../src/worker/core/system";
import { DDSCAPS_TEXTURE } from "../../src/worker/modules/ddraw/constants";
import { surfaceSyncManager } from "../../src/worker/modules/ddraw/surface-sync";
import { useWebGpuFlags } from "./helpers/scoped-globals";

describe("DirectDraw uploads to fresh GPU textures", () => {
    useWebGpuFlags("GPUTextureUsage");

    test.each(["restored surface", "system-memory texture"])("%s uploads every pixel before using dirty rectangles", (kind) => {
        const system = System.getInstance();
        const previous = system.process;
        const memory = new Uint8Array(1024);
        system.process = { getCurrentMemory: () => memory, getModule: () => undefined } as unknown as typeof previous;
        try {
            const uploads: Array<{ origin: GPUOrigin3D | undefined; size: GPUExtent3D }> = [];
            const queue = {
                submit() {},
                writeTexture(dst: GPUTexelCopyTextureInfo, _bytes: Uint8Array, _layout: GPUTexelCopyBufferLayout, size: GPUExtent3D) {
                    uploads.push({ origin: dst.origin, size });
                },
            };
            const device = {
                createTexture: () => ({ createView: () => ({}) }),
                createCommandEncoder: () => ({ beginRenderPass: () => ({ end() {} }), finish: () => ({}) }),
            };
            const executor = Object.assign(Object.create(DDrawWebGPUExecutor.prototype) as DDrawWebGPUExecutor, {
                backend: { getDevice: () => device },
                device,
                queue,
                surfaceSync: surfaceSyncManager,
                debugFlags: { textureConverterDebugMode: 0 },
                lastStageViews: [],
                lastStageSamplerKeys: new Int32Array(1),
                textureConverter: { convertSync: () => new Uint8Array(8 * 8 * 4) },
            });
            type Surface = Parameters<DDrawWebGPUExecutor["syncSurfaceFromMemory"]>[0];
            const dirty = { left: 4, top: 4, right: 6, bottom: 6 };
            const state = {
                surfaceType: "render_surface",
                surfacePtr: 64, width: 8, height: 8, pitch: 16,
                format: { bpp: 16, flags: 0x40, rMask: 0xf800, gMask: 0x07e0, bMask: 0x001f, aMask: 0 },
                mode: "CPU", version: 1, gpuDirty: true, lastUploadVersion: 0, dirtyRegion: dirty,
                caps: kind === "system-memory texture" ? DDSCAPS_TEXTURE : 0,
            };
            if (kind === "restored surface") {
                const restored = executor as unknown as { ensureSurfaceGPUResources(state: unknown): void };
                restored.ensureSurfaceGPUResources(state);
            }
            const loss = executor as unknown as { deviceLost: boolean };
            loss.deviceLost = true;
            executor.syncSurfaceFromMemory(state as unknown as Surface);
            expect(uploads).toHaveLength(0);
            expect(state).toMatchObject({ gpuDirty: true, version: 1 });
            expect(state.lastUploadVersion).not.toBe(1);
            loss.deviceLost = false;
            executor.syncSurfaceFromMemory(state as unknown as Surface);
            expect(uploads).toHaveLength(1);
            expect(uploads[0]!.size).toMatchObject({ width: 8, height: 8 });

            state.version++;
            state.dirtyRegion = dirty;
            executor.syncSurfaceFromMemory(state as unknown as Surface);
            expect(uploads).toHaveLength(2);
            expect(uploads[1]!.size).toMatchObject({ width: 2, height: 2 });
        } finally {
            system.process = previous;
        }
    });
});
