import type { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import type { OpenGLFrameInput } from "../../backends/webgpu/opengl/opengl-types";
import type { ReadbackRect } from "../../backends/webgpu/opengl/opengl-readback";
import type { GLWorkExecutorAudit } from "./work-digest";
import { CMD_I32, CMD_F32, type OpenGLContext } from "./context";
import type { GLFramePacket } from "./frame-data";
import { noSamples } from "./queries";
import { isPatch } from "./texture-changes";
import { forgetTextures, snapshotTexture, type GLTextureObject } from "./texture-object";
import { repaintLocalOpenGLSlot, replayOpenGLPacket, type OpenGLPacket, type OpenGLFrameReply } from "./render-packets";
import { OpenGLBackendExecutor } from "../../backends/webgpu/opengl/opengl-backend-executor";
import { acquireSplitRenderClient, type SplitRenderClient } from "../../render/split/render-client";
import { PacketScreen } from "../../render/split/packet-screen";
import { Logger, LogCategory } from "../../core/logger";
import { System } from "../../core/system";

const owner = { kind: "opengl", label: "OpenGL", logCategory: LogCategory.SYSTEM, packetOnly: true };
/** @transient(render address, unique for each executor as long as this worker exists) */
let nextSlot = 1;

/** Frames whose vertices are on their way at the same time, and how much more than it needs a small frame may hold on to. */
const SPARE_FRAMES = 3, SPARE_FLOATS = 65536;

/** A new executor has none of the objects that an earlier one had. */
export function createOpenGLExecutor(ctx: OpenGLContext, backend: WebGPUBackend): OpenGLRemoteExecutor | OpenGLBackendExecutor {
    const executor = chooseExecutor(ctx, backend);
    connectExecutor(ctx, executor);
    return executor;
}

export function connectExecutor(ctx: OpenGLContext, executor: OpenGLRemoteExecutor | OpenGLBackendExecutor): void {
    executor.onObjectsLost = () => ctx.frame.forget();
    executor.onTexturesLost = () => forgetTextures(ctx.textures.values());
    executor.onQueryResults = samples => { if (samples) ctx.objects.queryAnswers.accept(samples); else ctx.objects.queryAnswers.lose(); };
    executor.onObjectsLost();
    executor.onTexturesLost();
    executor.onQueryResults(null);
}

function chooseExecutor(ctx: OpenGLContext, backend: WebGPUBackend): OpenGLRemoteExecutor | OpenGLBackendExecutor {
    if (backend.kind !== "webgl2" && (globalThis as { __openglRenderWorker?: boolean }).__openglRenderWorker !== false &&
        typeof OffscreenCanvas !== "undefined" && typeof OffscreenCanvas.prototype.transferToImageBitmap === "function") {
        return new OpenGLRemoteExecutor(backend, acquireSplitRenderClient(ctx.process.dispatcher, owner),
            () => System.getInstance().services.render.getActive() === ctx.presenter);
    }
    return new OpenGLBackendExecutor(backend);
}

/** Texels of a packet: the array of a live image goes as a copy, any other one as it is. */
function texelOwner(textures: ReadonlyMap<number, GLTextureObject>, transfer: Transferable[]): (id: number, texels: Uint8Array) => Uint8Array {
    const owned = new Map<Uint8Array, Uint8Array>();
    return (id, texels) => {
        let mine = owned.get(texels);
        if (!mine) {
            mine = textures.get(id)?.images.some(image => image?.data === texels) ? texels.slice() : texels;
            owned.set(texels, mine);
            transfer.push(mine.buffer);
        }
        return mine;
    };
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
    onTexturesLost: (() => void) | null = null;
    onQueryResults: OpenGLBackendExecutor["onQueryResults"] = null;
    /** They come when the GPU has counted, long after the reply to their frame. */
    private queryAnswers: MessagePort | null = null;
    private readonly slot = nextSlot++;
    private readonly screen: PacketScreen;
    /** Versions of the textures that the renderer has. */
    private readonly textures = new Map<number, number>();
    /** Vertex memory that the renderer has given back. */
    private readonly spares: Float32Array[] = [];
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

    /** Memory for the vertices of every frame anew would be cleared by the system and given back at once. */
    private copyVertices(arena: Float32Array, used: number): Float32Array {
        let memory = this.spares.pop();
        if (!memory || memory.length < used || memory.length > used * 4 + SPARE_FLOATS) memory = new Float32Array(used + (used >> 2));
        const vertices = memory.subarray(0, used);
        vertices.set(arena.subarray(0, used));
        return vertices;
    }

    executeFrame(input: OpenGLFrameInput, audit?: GLWorkExecutorAudit, present = true): Promise<boolean> {
        const { commands, vertArena } = input;
        const [width, height] = this.getDrawableSize();
        const i32 = commands.i32.slice(0, commands.count * CMD_I32);
        const f32 = commands.f32.slice(0, commands.count * CMD_F32);
        const vertices = this.copyVertices(vertArena, input.usedVertices ?? vertArena.length);
        const transfer: Transferable[] = [i32.buffer, f32.buffer, vertices.buffer];
        const changed: GLTextureObject[] = [], removed: number[] = [];
        const { list, bases } = commands.textureChanges;
        const own = texelOwner(input.textures, transfer);
        const ownImages = (texture: GLTextureObject): GLTextureObject => ({
            ...texture, images: texture.images.map(image => image?.data ? { ...image, data: own(texture.id, image.data) } : image),
        });
        for (const [id, tex] of input.textures) {
            if (this.textures.get(id) === tex.version) continue;
            this.textures.set(id, tex.version);
            changed.push(ownImages(snapshotTexture(tex)));
            for (const image of tex.images) if (image) image.dirty = false;
        }
        // The renderer has every live texture by now, so more than those means that some are gone.
        if (this.textures.size !== input.textures.size) {
            for (const id of this.textures.keys()) {
                if (!input.textures.has(id)) { this.textures.delete(id); removed.push(id); }
            }
        }
        const textureChanges = bases.size ? {
            bases: new Map([...bases].map(([id, base]) => [id, ownImages(base)])),
            list: list.map(change => isPatch(change) ? { ...change, texels: own(change.id, change.texels) }
                : { ...change, object: change.object && ownImages(change.object) }),
        } : undefined;
        this.pendingPresentation = !present;
        const { queries } = input;
        let queryAnswers: MessagePort | undefined;
        if (queries && !this.queryAnswers) {
            const { port1, port2 } = new MessageChannel();
            port1.onmessage = ({ data }) => this.onQueryResults?.(data as Uint32Array<ArrayBuffer>);
            this.queryAnswers = port1;
            transfer.push(queryAnswers = port2);
        }
        const resetTextures = this.resetTextures;
        this.resetTextures = false;
        return this.enqueue({ type: "frame", width, height, present, audit: !!audit,
            count: commands.count, i32, f32, vertices, changed, removed, resetTextures,
            textureChanges, programs: input.programs && ownPacket(input.programs, transfer), queries, queryAnswers }, transfer).then(raw => {
            const reply = raw as OpenGLFrameReply;
            if (reply.vertices && this.spares.length < SPARE_FRAMES) this.spares.push(new Float32Array(reply.vertices.buffer as ArrayBuffer));
            this.renderSpace = reply.space;
            if (reply.objectsLost) this.onObjectsLost?.();
            if (reply.texturesLost) this.onTexturesLost?.();
            if (audit && reply.audit) Object.assign(audit, reply.audit);
            if (!reply.bitmap) return reply.submitted;
            this.workerFrames++;
            if (this.destroyed || !this.isActive()) { reply.bitmap.close(); return false; }
            return this.screen.import(reply.bitmap, reply.rect);
        }, error => {
            // The worker may not hold the textures this frame carried: replace its whole set.
            this.textures.clear();
            this.resetTextures = true;
            this.onTexturesLost?.();
            if (input.programs) this.onObjectsLost?.();
            if (queries) this.onQueryResults?.(noSamples(queries));
            // It may have been on its way with this frame.
            if (queryAnswers) this.closeAnswers();
            throw error;
        });
    }

    private closeAnswers(): void {
        this.queryAnswers?.close();
        this.queryAnswers = null;
    }

    readTexture(id: number, index: number, part?: ReadbackRect): Promise<Uint8Array | null> {
        return this.enqueue({ type: "texture-read", id, index, part }) as Promise<Uint8Array | null>;
    }

    readPixels(x: number, y: number, width: number, height: number): Promise<Uint8Array | null> {
        return this.enqueue({ type: "read", x, y, width, height, depth: false }) as Promise<Uint8Array | null>;
    }

    readDepth(x: number, y: number, width: number, height: number): Promise<Uint8Array | null> {
        return this.enqueue({ type: "read", x, y, width, height, depth: true }) as Promise<Uint8Array | null>;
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
        this.closeAnswers();
        this.onQueryResults?.(null);
        void this.enqueue({ type: "drop" }).catch(error =>
            Logger.warn(LogCategory.SYSTEM, `OpenGL drop: ${String(error)}`));
    }
}
