import type { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import { GlideBackendExecutor } from "../../backends/webgpu/glide/glide-backend-executor";
import type { GlideExecutorMetrics, GlideFrameInput } from "../../backends/webgpu/glide/glide-types";
import { Legacy3DCommandStream } from "../../backends/webgpu/legacy3d/command-stream";
import { getPresentRect, type PublishedPresentRect } from "../../backends/webgpu/shared/present-geometry";
import type { RenderPacketReply } from "../../render/split/render-packets";

export type GlideFramePacket = Omit<GlideFrameInput, "stream" | "videoOverlayCanvas" | "gdiOverlayCanvas" | "gdiOverlayRects">;
export type GlidePixels = NonNullable<ReturnType<GlideBackendExecutor["getFramebufferMirror"]>>;
export type GlidePacket =
    | { type: "frame"; frame: GlideFramePacket; commands: Int32Array; vertices: Uint32Array;
        present: boolean; mirror: boolean }
    | { type: "upload"; handle: number; width: number; height: number; format: number; levels: Uint8Array[] }
    | { type: "delete"; handle: number }
    | { type: "read" }
    | { type: "capture" }
    | { type: "drop" };

export interface GlideFrameReply {
    submitted: boolean;
    bitmap: ImageBitmap | null;
    rect: PublishedPresentRect | null;
    mirror: GlidePixels | null;
    metrics: GlideExecutorMetrics;
    cache: ReturnType<GlideBackendExecutor["getPipelineCacheStats"]>;
}

type Renderer = { executor: GlideBackendExecutor; stream: Legacy3DCommandStream; sentMirrorSerial: number };
/** @transient(render-worker resources keyed by the lifetime of a front executor) */
const renderers = new Map<number, Renderer>();

export async function replayGlidePacket(
    backend: WebGPUBackend, canvas: OffscreenCanvas | null, slot: number, packet: GlidePacket,
    overlays?: Pick<GlideFrameInput, "videoOverlayCanvas" | "gdiOverlayCanvas" | "gdiOverlayRects">,
): Promise<RenderPacketReply> {
    let renderer = renderers.get(slot);
    if (packet.type === "drop") {
        renderer?.executor.destroy();
        renderers.delete(slot);
        return { value: true, transfer: [] };
    }
    if (!renderer) {
        renderer = { executor: new GlideBackendExecutor(backend), stream: new Legacy3DCommandStream(), sentMirrorSerial: -1 };
        renderers.set(slot, renderer);
    }

    const { executor, stream } = renderer;
    switch (packet.type) {
        case "upload":
            executor.uploadTexture(packet.handle, packet.width, packet.height, packet.format, packet.levels);
            return { value: true, transfer: [] };
        case "delete":
            executor.deleteTexture(packet.handle);
            return { value: true, transfer: [] };
        case "read": {
            const pixels = await executor.readBackFramebuffer();
            return { value: pixels, transfer: pixels?.rgba.buffer instanceof ArrayBuffer ? [pixels.rgba.buffer] : [] };
        }
        case "capture":
            return { value: await executor.captureFrame(), transfer: [] };
        case "frame": {
            if (packet.mirror) executor.enableFramebufferMirror();
            stream.restore(packet.commands, packet.vertices);
            if (canvas && packet.present) backend.ensureCanvasConfigured();
            const submitted = executor.executeFrame({ ...packet.frame, ...overlays, stream }, packet.present);
            const bitmap = submitted && packet.present ? canvas?.transferToImageBitmap() ?? null : null;
            // Send the mirror only when a readback replaced it; the front keeps the last copy.
            const serial = executor.getFramebufferMirrorSerial();
            const mirror = serial !== renderer.sentMirrorSerial ? executor.getFramebufferMirror() : null;
            if (mirror) renderer.sentMirrorSerial = serial;
            // Keep the mirror's backing store for later reads on this worker.
            const copy = mirror ? { ...mirror, rgba: mirror.rgba.slice() } : null;
            const value: GlideFrameReply = { submitted, bitmap, mirror: copy,
                rect: bitmap ? getPresentRect() : null, metrics: { ...executor.getMetrics() },
                cache: executor.getPipelineCacheStats() };
            const transfer: Transferable[] = bitmap ? [bitmap] : [];
            if (copy) transfer.push(copy.rgba.buffer);
            return { value, transfer };
        }
    }
}
