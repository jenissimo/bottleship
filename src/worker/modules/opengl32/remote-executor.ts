import type { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import type { OpenGLFrameInput } from "../../backends/webgpu/opengl/opengl-types";
import type { GLWorkExecutorAudit } from "./work-digest";
import { CMD_I32, CMD_F32, type GLTextureObject, type OpenGLContext } from "./context";
import type { GLFramePacket } from "./frame-data";
import { isPatch } from "./texture-changes";
import { repaintLocalOpenGLSlot, replayOpenGLPacket, type OpenGLPacket, type OpenGLFrameReply } from "./render-packets";
import { OpenGLBackendExecutor } from "../../backends/webgpu/opengl/opengl-backend-executor";
import { acquireSplitRenderClient, type SplitRenderClient } from "../../render/split/render-client";
import { PacketScreen } from "../../render/split/packet-screen";
import { Logger, LogCategory } from "../../core/logger";
import { System } from "../../core/system";

const owner = { kind: "opengl", label: "OpenGL", logCategory: LogCategory.SYSTEM, packetOnly: true };
/** @transient(render address, unique for each executor as long as this worker exists) */
let nextSlot = 1;

/** A new executor has none of the objects that an earlier one had. */
export function createOpenGLExecutor(ctx: OpenGLContext, backend: WebGPUBackend): OpenGLRemoteExecutor | OpenGLBackendExecutor {
    const executor = chooseExecutor(ctx, backend);
    executor.onObjectsLost = () => ctx.frame.forget();
    ctx.frame.forget();
    return executor;
}

function chooseExecutor(ctx: OpenGLContext, backend: WebGPUBackend): OpenGLRemoteExecutor | OpenGLBackendExecutor {
    if (backend.kind !== "webgl2" && (globalThis as { __openglRenderWorker?: boolean }).__openglRenderWorker !== false &&
        typeof OffscreenCanvas !== "undefined" && typeof OffscreenCanvas.prototype.transferToImageBitmap === "function") {
        return new OpenGLRemoteExecutor(backend, acquireSplitRenderClient(ctx.process.dispatcher, owner),
            () => System.getInstance().services.render.getActive() === ctx.presenter);
    }
    return new OpenGLBackendExecutor(backend);
}

/** The arrays of a packet are views of memory that the next batch writes to. */
function ownPacket(packet: GLFramePacket, transfer: Transferable[]): GLFramePacket {
    const bytes = packet.bytes.slice(), links = packet.links.slice(), uploads = packet.uploads.slice();
    transfer.push(bytes.buffer, links.buffer, uploads.buffer);
    return { ...packet, bytes, links, uploads };
}

export class OpenGLRemoteExecutor {
    /** Called when the renderer does not have what a frame counted on. */
    onObjectsLost: (() => void) | null = null;
    readonly gpuCopies = new WeakSet<GLTextureObject>();
    private readonly slot = nextSlot++;
    private readonly screen: PacketScreen;
    private readonly textures = new Map<number, GLTextureObject>();
    private tail: Promise<void> = Promise.resolve();
    private width = 0;
    private height = 0;
    private pendingPresentation = false;
    private destroyed = false;
    private local = false;
    private resetTextures = false;
    private renderSpace: OpenGLFrameReply["space"] | null = null;
    private workerFrames = 0;
    private workerReads = 0;

    getTransportStats(): { frames: number; reads: number } {
        return { frames: this.workerFrames, reads: this.workerReads };
    }

    constructor(private readonly backend: WebGPUBackend, private readonly ready: Promise<SplitRenderClient | null>,
        private readonly isActive: () => boolean) {
        this.screen = new PacketScreen(backend);
    }

    setDrawableSize(width: number, height: number): void {
        if (width > 0 && height > 0) { this.width = width; this.height = height; }
    }

    getDrawableSize(): [number, number] {
        if (this.width > 0 && this.height > 0) return [this.width, this.height];
        const canvas = this.backend.getCanvasSize();
        return [canvas.width, canvas.height];
    }

    getRenderSpace(): OpenGLFrameReply["space"] {
        const [guestW, guestH] = this.getDrawableSize();
        return this.renderSpace ?? { guestW, guestH, renderW: 0, renderH: 0, scale: 1 };
    }

    hasPendingPresentation(): boolean { return this.pendingPresentation; }

    private enqueue(packet: OpenGLPacket, transfer: Transferable[] = []): Promise<unknown> {
        const next = this.tail.then(async () => {
            const client = await this.ready;
            if (!client) {
                this.local = true;
                return (await replayOpenGLPacket(this.backend, null, this.slot, packet)).value;
            }
            const value = await client.packet("opengl", this.slot, packet, transfer);
            if (value && typeof value === "object" && "error" in value) throw new Error(String(value.error));
            if (packet.type === "read" && value instanceof Uint8Array) this.workerReads++;
            return value;
        });
        this.tail = next.then(() => {}, () => {});
        return next;
    }

    executeFrame(input: OpenGLFrameInput, audit?: GLWorkExecutorAudit, present = true): Promise<boolean> {
        const { commands, vertArena } = input;
        const [width, height] = this.getDrawableSize();
        const i32 = commands.i32.slice(0, commands.count * CMD_I32);
        const f32 = commands.f32.slice(0, commands.count * CMD_F32);
        const vertices = vertArena.slice(0, input.usedVertices);
        const transfer: Transferable[] = [i32.buffer, f32.buffer, vertices.buffer];
        const changed: GLTextureObject[] = [], removed: number[] = [];
        const { list, bases } = commands.textureChanges;
        const own = (data: Uint8Array | null, tex: GLTextureObject | undefined): Uint8Array | null => {
            const mine = data && data === tex?.data ? data.slice() : data;
            if (mine) transfer.push(mine.buffer);
            return mine;
        };
        for (const id of this.textures.keys()) {
            if (!input.textures.has(id)) { this.textures.delete(id); removed.push(id); }
        }
        for (const [id, tex] of input.textures) {
            const old = this.textures.get(id);
            if (old?.gpuVersion === tex.gpuVersion && old.data === tex.data &&
                old.width === tex.width && old.height === tex.height && old.internalFormat === tex.internalFormat &&
                old.wrapS === tex.wrapS && old.wrapT === tex.wrapT &&
                old.minFilter === tex.minFilter && old.magFilter === tex.magFilter && old.maxAnisotropy === tex.maxAnisotropy) continue;
            this.textures.set(id, { ...tex, dirty: false });
            // Every image between the draws goes with the changes, if the worker has or gets the first one.
            const base = bases.get(id);
            changed.push({ ...tex, data: base && (base.data || old) ? null : own(tex.data, tex) });
            tex.dirty = false;
        }
        const textureChanges = list.length ? {
            bases: new Map([...bases].map(([id, base]) => [id, { ...base, data: own(base.data, input.textures.get(id)) }])),
            list: list.map(change => {
                if (isPatch(change)) return { ...change, rgba: own(change.rgba, undefined)! };
                const { object } = change;
                return { ...change, object: object && { ...object, data: own(object.data, input.textures.get(change.id)) } };
            }),
        } : undefined;
        this.pendingPresentation = !present;
        const resetTextures = this.resetTextures;
        this.resetTextures = false;
        return this.enqueue({ type: "frame", width, height, present, audit: !!audit,
            count: commands.count, i32, f32, vertices, changed, removed, resetTextures,
            textureChanges, programs: input.programs && ownPacket(input.programs, transfer) }, transfer).then(raw => {
            const reply = raw as OpenGLFrameReply;
            this.renderSpace = reply.space;
            if (reply.objectsLost) this.onObjectsLost?.();
            if (audit && reply.audit) Object.assign(audit, reply.audit);
            if (!reply.bitmap) return reply.submitted;
            this.workerFrames++;
            if (this.destroyed || !this.isActive()) { reply.bitmap.close(); return false; }
            return this.screen.import(reply.bitmap, reply.rect);
        }, error => {
            // The worker may not hold the textures this frame carried: replace its whole set.
            this.textures.clear();
            this.resetTextures = true;
            if (input.programs) this.onObjectsLost?.();
            throw error;
        });
    }

    readTexture(id: number): Promise<Uint8Array | null> {
        return this.enqueue({ type: "texture-read", id }) as Promise<Uint8Array | null>;
    }

    readPixels(x: number, y: number, width: number, height: number): Promise<Uint8Array | null> {
        return this.enqueue({ type: "read", x, y, width, height }) as Promise<Uint8Array | null>;
    }

    seedColor(rgba: Uint8Array, width: number, height: number): void {
        const copy = rgba.slice();
        void this.enqueue({ type: "seed", rgba: copy, width, height }, [copy.buffer]).catch(error =>
            Logger.warn(LogCategory.SYSTEM, `OpenGL seed: ${String(error)}`));
    }

    repaintLastFrame(): void {
        if (this.pendingPresentation || this.destroyed) return;
        if (this.local) repaintLocalOpenGLSlot(this.slot);
        else this.screen.repaint();
    }

    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        this.screen.destroy();
        this.textures.clear();
        void this.enqueue({ type: "drop" }).catch(error =>
            Logger.warn(LogCategory.SYSTEM, `OpenGL drop: ${String(error)}`));
    }
}
