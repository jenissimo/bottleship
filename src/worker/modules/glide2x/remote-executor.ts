import type { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import type { GlideExecutorMetrics, GlideFrameInput } from "../../backends/webgpu/glide/glide-types";
import { GlideBackendExecutor } from "../../backends/webgpu/glide/glide-backend-executor";
import { LEGACY3D_CMD_STRIDE, LEGACY3D_VERTEX_FLOATS } from "../../backends/webgpu/legacy3d/command-stream";
import { acquireSplitRenderClient, type SplitRenderClient } from "../../render/split/render-client";
import { PacketScreen } from "../../render/split/packet-screen";
import { Logger, LogCategory } from "../../core/logger";
import { System } from "../../core/system";
import type { GlideContext } from "./context";
import { replayGlidePacket, type GlideFrameReply, type GlidePacket, type GlidePixels } from "./render-packets";

const owner = { kind: "glide", label: "Glide", logCategory: LogCategory.SYSTEM, packetOnly: true };
/** @transient(render address, unique for each executor as long as this worker exists) */
let nextSlot = 1;

export function createGlideExecutor(ctx: GlideContext, backend: WebGPUBackend) {
    if ((globalThis as { __glideRenderWorker?: boolean }).__glideRenderWorker !== false &&
        typeof OffscreenCanvas !== "undefined" && typeof OffscreenCanvas.prototype.transferToImageBitmap === "function") {
        return new GlideRemoteExecutor(backend, acquireSplitRenderClient(ctx.process.dispatcher, owner),
            () => System.getInstance().services.render.getActive() === ctx.presenter);
    }
    return new GlideBackendExecutor(backend);
}

type Overlays = Pick<GlideFrameInput, "videoOverlayCanvas" | "gdiOverlayCanvas" | "gdiOverlayRects">;

export class GlideRemoteExecutor {
    private readonly slot = nextSlot++;
    private readonly screen: PacketScreen;
    private tail: Promise<void> = Promise.resolve();
    private mirrorEnabled = false;
    private mirror: GlidePixels | null = null;
    private pendingPresentation = false;
    private destroyed = false;
    private workerFrames = 0;
    private workerReads = 0;
    private metrics: GlideExecutorMetrics = { frames: 0, draws: 0, pipelineSets: 0, textureUploads: 0,
        bindGroupHits: 0, bindGroupMisses: 0, mergedDraws: 0, uniformSlices: 0 };
    private cache = { hits: 0, misses: 0, size: 0 };

    constructor(private readonly backend: WebGPUBackend, private readonly ready: Promise<SplitRenderClient | null>,
        private readonly isActive: () => boolean) {
        this.screen = new PacketScreen(backend);
    }

    getTransportStats(): { frames: number; reads: number } {
        return { frames: this.workerFrames, reads: this.workerReads };
    }
    enableFramebufferMirror(): void { this.mirrorEnabled = true; }
    getFramebufferMirror(): GlidePixels | null { return this.mirror; }
    getMetrics(): GlideExecutorMetrics { return this.metrics; }
    getPipelineCacheStats() { return this.cache; }
    hasPendingPresentation(): boolean { return this.pendingPresentation; }

    private enqueue(packet: GlidePacket, transfer: Transferable[] = [], overlays?: Overlays): Promise<unknown> {
        const next = this.tail.then(async () => {
            const client = await this.ready;
            if (!client) return (await replayGlidePacket(this.backend, null, this.slot, packet, overlays)).value;
            const value = await client.packet("glide", this.slot, packet, transfer);
            if (value && typeof value === "object" && "error" in value) throw new Error(String(value.error));
            if (packet.type === "read" && value) this.workerReads++;
            return value;
        });
        this.tail = next.then(() => {}, () => {});
        return next;
    }

    private send(packet: GlidePacket, transfer: Transferable[] = []): void {
        void this.enqueue(packet, transfer).catch(error => Logger.warn(LogCategory.SYSTEM, `Glide ${packet.type}: ${String(error)}`));
    }

    uploadTexture(handle: number, width: number, height: number, format: number, source: Uint8Array[]): void {
        const levels = source.map(level => level.slice());
        this.send({ type: "upload", handle, width, height, format, levels }, levels.map(level => level.buffer));
    }

    deleteTexture(handle: number): void { this.send({ type: "delete", handle }); }

    executeFrame(input: GlideFrameInput, present = true): Promise<boolean> {
        const { stream, videoOverlayCanvas, gdiOverlayCanvas, gdiOverlayRects, ...state } = input;
        const commands = stream.commands.slice(0, stream.commandCount * LEGACY3D_CMD_STRIDE);
        const vertices = stream.vertexU32.slice(0, stream.getVertexCount() * LEGACY3D_VERTEX_FLOATS);
        const fogTable = state.fogTable.slice(), lfbPixels = state.lfbPixels?.slice();
        const transfer: Transferable[] = [commands.buffer, vertices.buffer, fogTable.buffer];
        if (lfbPixels) transfer.push(lfbPixels.buffer);
        this.pendingPresentation = !present;
        return this.enqueue({ type: "frame", frame: { ...state, fogTable, lfbPixels },
            commands, vertices, present, mirror: this.mirrorEnabled }, transfer,
            { videoOverlayCanvas, gdiOverlayCanvas, gdiOverlayRects }).then(raw => {
            const reply = raw as GlideFrameReply;
            this.metrics = reply.metrics;
            this.cache = reply.cache;
            if (reply.mirror) this.mirror = reply.mirror;
            if (!reply.bitmap) return reply.submitted;
            this.workerFrames++;
            if (this.destroyed || !this.isActive()) { reply.bitmap.close(); return false; }
            return this.screen.import(reply.bitmap, reply.rect, (view, encoder) => {
                if (videoOverlayCanvas) this.backend.blit(videoOverlayCanvas, view, encoder);
                if (!gdiOverlayCanvas) return;
                if (gdiOverlayRects === undefined) this.backend.blit(gdiOverlayCanvas, view, encoder);
                else if (gdiOverlayRects.length) this.backend.blitRects(gdiOverlayCanvas, view, encoder, gdiOverlayRects);
            });
        });
    }

    redrawBeneath(): void {
        this.screen.repaint();
    }

    readBackFramebuffer(): Promise<GlidePixels | null> {
        return this.enqueue({ type: "read" }) as Promise<GlidePixels | null>;
    }

    captureFrame(): Promise<Blob> {
        return this.enqueue({ type: "capture" }) as Promise<Blob>;
    }

    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        this.screen.destroy();
        this.mirror = null;
        this.send({ type: "drop" });
    }
}
