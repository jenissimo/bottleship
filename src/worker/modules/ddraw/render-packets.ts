import type { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import { DDrawWebGPUExecutor } from "../../backends/webgpu/ddraw/ddraw-backend-executor";
import type { Viewport } from "../../backends/webgpu/ddraw/types";
import { readGpuTextureRgba } from "../../backends/webgpu/shared/gpu-readback";
import { getPresentRect } from "../../backends/webgpu/shared/present-geometry";
import type { RenderPacketReply } from "../../render/split/render-packets";
import type { RenderSurface } from "./com-objects";
import type { Rect } from "./helpers";
import type { DDrawGeometryPacket } from "./d3d/transfer-census";
import type { FFPLightingState } from "./d3d/ffp-lighting";

export type DDrawBackingRef = { id: number; generation: number };
type SurfaceDescription = Pick<RenderSurface, "width" | "height" | "pitch" | "caps" | "format" | "gpuTextureFormat">;
type SourceRect = { x: number; y: number; width: number; height: number };
type ClearRect = { x1: number; y1: number; x2: number; y2: number };

type DDrawCommand =
    | { type: "create"; surface: DDrawBackingRef; description: SurfaceDescription; mipCount?: number }
    | { type: "release"; surface: DDrawBackingRef }
    | { type: "upload"; surface: DDrawBackingRef; rgba: Uint8Array; mips?: Uint8Array[] }
    | { type: "depth"; surface: DDrawBackingRef; values: Float32Array }
    | { type: "stencil"; surface: DDrawBackingRef; values: Uint8Array }
    | { type: "clear"; surface: DDrawBackingRef; flags: number; color: number; depth: number;
        viewport?: SourceRect; rects?: ClearRect[]; stencil?: number }
    | { type: "draw"; surface: DDrawBackingRef; primitive: number; fvf: number; indexCount: number;
        geometry: DDrawGeometryPacket; viewport: Viewport; stages: (DDrawBackingRef | null)[];
        renderStates: Int32Array; textureStates: Int32Array; mvp?: Float32Array;
        texMatrices?: (Float32Array | null)[]; lighting?: FFPLightingState }
    | { type: "copy"; from: DDrawBackingRef; to: DDrawBackingRef }
    | { type: "blit"; from: DDrawBackingRef; to: DDrawBackingRef; src: Rect; dst: Rect;
        colorKey?: { low: number; high: number } };

export type DDrawPacket = { type: "drop" } | {
    type: "batch";
    commands: DDrawCommand[];
    finish?: { type: "flush" } | { type: "read"; surface: DDrawBackingRef; level?: number }
        | { type: "present"; surface: DDrawBackingRef; background: GPUColor };
};

type Backing = { generation: number; state: RenderSurface };
type Renderer = {
    executor: DDrawWebGPUExecutor;
    device: GPUDevice;
    surfaces: Map<number, Backing>;
};
/** @transient(render-worker surface storage, keyed by the owning DirectDraw front) */
const renderers = new Map<number, Renderer>();

function getSurface(renderer: Renderer, ref: DDrawBackingRef): RenderSurface {
    const backing = renderer.surfaces.get(ref.id);
    if (!backing || backing.generation !== ref.generation) {
        throw new Error(`invalid DirectDraw backing ${ref.id}/${ref.generation}`);
    }
    return backing.state;
}

function release(renderer: Renderer, surface: RenderSurface): void {
    renderer.executor.flush();
    renderer.executor.removeDepthForSurface(surface.surfacePtr);
    renderer.executor.invalidateSurfaceCache(surface);
    surface.gpuTexture?.destroy();
    surface.gpuTextureRGB565?.destroy();
}

function destroy(slot: number, renderer: Renderer): void {
    for (const surface of renderer.surfaces.values()) release(renderer, surface.state);
    renderer.executor.destroy();
    renderers.delete(slot);
}

function runCommand(renderer: Renderer, command: DDrawCommand): void {
    const { executor } = renderer;
    switch (command.type) {
        case "create": {
            const { surface, description } = command;
            if (!Number.isSafeInteger(surface.id) || surface.id <= 0 ||
                !Number.isSafeInteger(surface.generation) || surface.generation <= 0 ||
                renderer.surfaces.has(surface.id)) {
                throw new Error(`invalid DirectDraw backing allocation ${surface.id}/${surface.generation}`);
            }
            const state: RenderSurface = {
                ...description, surfaceType: "render_surface", surfacePtr: surface.id, attachedSurfaceAddr: 0,
                writeGeneration: 0, mode: "GPU_ONLY", version: 0, gpuDirty: false, everLocked: false, lastUploadVersion: -1,
            };
            const { mipCount } = command;
            if (mipCount !== undefined) {
                const maxMipCount = Math.floor(Math.log2(Math.max(state.width, state.height))) + 1;
                if (!Number.isInteger(mipCount) || mipCount < 1 || mipCount > maxMipCount ||
                    !executor.preparePacketMipChain(state, mipCount)) {
                    throw new Error("DirectDraw mip allocation does not match its backing extent");
                }
            }
            renderer.surfaces.set(surface.id, { generation: surface.generation, state });
            return;
        }
        case "release":
            release(renderer, getSurface(renderer, command.surface));
            renderer.surfaces.delete(command.surface.id);
            return;
        case "upload": {
            const surface = getSurface(renderer, command.surface);
            if (command.rgba.byteLength !== surface.width * surface.height * 4) {
                throw new Error("DirectDraw upload does not match its backing extent");
            }
            executor.prepareSurfaceReadback(surface);
            const pixels = new Uint8ClampedArray(command.rgba.buffer as ArrayBuffer,
                command.rgba.byteOffset, command.rgba.byteLength);
            executor.uploadImageData(surface, new ImageData(pixels, surface.width, surface.height));
            if (command.mips?.length) {
                const texture = surface.gpuTexture;
                if (!texture || texture.format !== "rgba8unorm" || command.mips.length + 1 !== texture.mipLevelCount) {
                    throw new Error("DirectDraw mip upload does not match its backing layout");
                }
                executor.flush();
                const queue = renderer.device.queue;
                for (const [i, mip] of command.mips.entries()) {
                    const level = i + 1;
                    const width = Math.max(1, surface.width >>> level);
                    const height = Math.max(1, surface.height >>> level);
                    if (mip.byteLength !== width * height * 4) throw new Error("Invalid DirectDraw mip extent");
                    queue.writeTexture({ texture, mipLevel: level }, mip as Uint8Array<ArrayBuffer>,
                        { bytesPerRow: width * 4 }, { width, height });
                }
            }
            return;
        }
        case "depth":
            executor.restorePacketDepth(getSurface(renderer, command.surface), command.values);
            return;
        case "stencil":
            executor.restorePacketStencil(getSurface(renderer, command.surface), command.values);
            return;
        case "clear":
            executor.clear(getSurface(renderer, command.surface), command.flags, command.color,
                command.depth, command.viewport, command.rects, command.stencil);
            return;
        case "draw": {
            const dst = getSurface(renderer, command.surface);
            const stages = command.stages.map(ref => ref ? getSurface(renderer, ref) : null);
            const { geometry, primitive, fvf, viewport, renderStates, textureStates, mvp, texMatrices, lighting } = command;
            if (command.indexCount) {
                executor.drawIndexedPrimitive(dst, primitive, fvf, geometry.vertexOffset, geometry.vertexCount,
                    geometry.indexOffset, command.indexCount, geometry, viewport, stages[0], renderStates,
                    textureStates, mvp, stages, texMatrices, 0, lighting);
            } else {
                executor.drawPrimitive(dst, primitive, fvf, geometry.vertexOffset, geometry.vertexCount,
                    geometry, viewport, stages[0], renderStates, textureStates, mvp, stages, texMatrices, lighting);
            }
            return;
        }
        case "copy":
            executor.copySurfaceGpuToGpu(getSurface(renderer, command.from), getSurface(renderer, command.to));
            return;
        case "blit": {
            const from = getSurface(renderer, command.from), to = getSurface(renderer, command.to);
            if (command.colorKey) executor.blitWithColorKey(from, to, command.src, command.dst, command.colorKey);
            else executor.blitWithShaderCopy(from, to, command.src, command.dst);
            return;
        }
    }
}

export async function replayDDrawPacket(
    backend: WebGPUBackend, canvas: OffscreenCanvas, slot: number, packet: DDrawPacket,
): Promise<RenderPacketReply> {
    let renderer = renderers.get(slot);
    if (packet.type === "drop") {
        if (renderer) destroy(slot, renderer);
        return { value: true, transfer: [] };
    }
    const device = backend.getDevice(), queue = backend.getQueue(), context = backend.getContext();
    if (!device || !queue || !context) throw new Error("DirectDraw render-worker device is unavailable");
    if (renderer && renderer.device !== device) {
        destroy(slot, renderer);
        throw new Error("DirectDraw backing lost on device replacement");
    }
    if (!renderer) {
        renderer = { executor: new DDrawWebGPUExecutor(backend), device, surfaces: new Map() };
        renderer.executor.setBytesSource({ isGuestMemory: false, view: () => null });
        renderers.set(slot, renderer);
    }
    for (const command of packet.commands) runCommand(renderer, command);

    const { executor } = renderer, finish = packet.finish;
    if (!finish || finish.type === "flush") {
        if (finish) executor.endFrame();
        return { value: { metrics: { ...executor.getRenderStats() } }, transfer: [] };
    }
    const target = getSurface(renderer, finish.surface);
    const texture = executor.prepareSurfaceReadback(target);
    if (!texture) throw new Error("DirectDraw backing has no texture");
    const metrics = { ...executor.getRenderStats() };
    if (finish.type === "read") {
        const level = finish.level ?? 0;
        if (!Number.isInteger(level) || level < 0 || level >= texture.mipLevelCount) {
            throw new Error("Invalid DirectDraw readback mip level");
        }
        const rgba = await readGpuTextureRgba(device, queue, texture, Math.max(1, texture.width >>> level),
            Math.max(1, texture.height >>> level), level);
        return { value: { rgba, metrics }, transfer: rgba.buffer instanceof ArrayBuffer ? [rgba.buffer] : [] };
    }
    backend.ensureCanvasConfigured();
    const out = context.getCurrentTexture();
    const encoder = device.createCommandEncoder();
    backend.drawTexture(texture.createView({ baseMipLevel: 0, mipLevelCount: 1 }), out.createView(), encoder,
        true, undefined, undefined, finish.background, undefined, {
            srcW: texture.width, srcH: texture.height, outW: out.width, outH: out.height, toCanvas: true,
        });
    queue.submit([encoder.finish()]);
    const bitmap = canvas.transferToImageBitmap();
    return { value: { bitmap, rect: getPresentRect(), metrics }, transfer: [bitmap] };
}
