import { isValidAddress } from "../../core/memory/address-guard";
import { Logger, LogCategory } from "../../core/logger";
import { EmulatorConfig } from "../../core/emulator-config-manager";
import { acquireSplitRenderClient, type SplitRenderClient } from "../../render/split/render-client";
import { PacketScreen } from "../../render/split/packet-screen";
import type { PublishedPresentRect } from "../../backends/webgpu/shared/present-geometry";
import { decodeSurfaceFormatToRgba8, getSurfaceFormatLayout } from "../../backends/webgpu/shared/texture-formats";
import { readGpuTextureRgba } from "../../backends/webgpu/shared/gpu-readback";
import { gpuHoldsLatest, isBitmapTexture, isRenderSurface, type DirectDrawSurfaceState } from "./com-objects";
import { resolvePalette } from "./gpu-texture-utils";
import type { DDrawContext } from "./context";
import type { Rect } from "./helpers";
import { D3DCLEAR_TARGET, D3DCLEAR_ZBUFFER, D3DRENDERSTATE_ZENABLE, DDSCAPS_TEXTURE } from "./constants";
import type { DDrawBackingRef, DDrawPacket } from "./render-packets";
import { ddrawPacketObservers, observeDDrawBacking, type DDrawPacketObserver } from "./packet-observer";
import { ddrawTransferSamples, startDDrawTransferCensus } from "./d3d/transfer-census";

type Command = Extract<DDrawPacket, { type: "batch" }>["commands"][number];
type Draw = Extract<Command, { type: "draw" }>;
type PendingCommand = Command | Promise<Extract<Command, { type: "upload" }> | null>;
type Source = { ref: DDrawBackingRef; version: number; keyLow?: number; keyHigh?: number;
    paletteVersion?: number; cpuHash?: number };
/** @transient(worker sessions, dropped with their DirectDraw context) */
export const ddrawWorkerCaptures = new WeakMap<DDrawContext, DDrawWorkerCapture>();
/** @transient(address of a live harness capture in the render worker) */
let nextSlot = 1;

/** @transient(one startup attempt per DirectDraw executor; reset on replacement) */
const runtimeWorkers = new WeakMap<DDrawContext, Promise<void> | null>();

export function startRuntimeDDrawWorker(ctx: DDrawContext): Promise<void> | undefined {
    if ((globalThis as { __ddrawRenderWorker?: boolean }).__ddrawRenderWorker !== true ||
        ddrawWorkerCaptures.has(ctx) || !ctx.executor) return undefined;
    const existing = runtimeWorkers.get(ctx);
    if (existing !== undefined) return existing ?? undefined;
    const ready = DDrawWorkerCapture.start(ctx, true).then(async capture => {
        if (runtimeWorkers.get(ctx) !== ready || ddrawWorkerCaptures.has(ctx)) {
            await capture.dispose();
            return;
        }
        ddrawWorkerCaptures.set(ctx, capture);
    }).catch(error => Logger.warn(LogCategory.DDRAW, `DirectDraw render-worker startup: ${String(error)}`))
        .finally(() => {
            if (runtimeWorkers.get(ctx) === ready) runtimeWorkers.set(ctx, null);
        });
    runtimeWorkers.set(ctx, ready);
    return ready;
}

export function resetDDrawWorkerCapture(ctx: DDrawContext): void {
    runtimeWorkers.delete(ctx);
    const capture = ddrawWorkerCaptures.get(ctx);
    ddrawWorkerCaptures.delete(ctx);
    ddrawTransferSamples.delete(ctx);
    if (capture) void capture.dispose().catch(error =>
        Logger.warn(LogCategory.DDRAW, `Discarding DirectDraw worker resources: ${String(error)}`));
}

export class DDrawWorkerCapture implements DDrawPacketObserver {
    static async start(ctx: DDrawContext, live: boolean): Promise<DDrawWorkerCapture> {
        const executor = ctx.executor;
        const client = await acquireSplitRenderClient(ctx.process.dispatcher,
            { kind: "ddraw", label: "DirectDraw", logCategory: LogCategory.DDRAW, packetOnly: true });
        if (!client) throw new Error("Shared DirectDraw render worker unavailable");
        if (!executor || ctx.executor !== executor) throw new Error("DirectDraw executor changed during worker initialization");
        const capture = new DDrawWorkerCapture(ctx, client, live);
        ddrawPacketObservers.set(executor, capture);
        return capture;
    }

    readonly geometry = startDDrawTransferCensus(0, true);
    private readonly slot = nextSlot++;
    private closed = false;
    private readonly resources = new WeakMap<object, Source>();
    private nextBackingId = 1;
    private commands: PendingCommand[] = [];
    private pendingBatches = 0;
    private tail = Promise.resolve();
    private latestMetrics: { drawReq: number; drawIndexedReq: number; skipBadRange: number; skipNoRT: number } | null = null;
    private error: string | null = null;
    private sent = 0;
    private releasedBackings = 0;
    private unavailableInputs = 0;
    private unavailableCopies = 0;
    private gpuSnapshots = 0;
    private latestTarget: { ref: DDrawBackingRef; texture: GPUTexture } | null = null;
    private readonly depthClears = new Map<number, Array<{ left: number; top: number; right: number; bottom: number }>>();
    private readonly seededTargets = new Set<number>();
    private readonly localTargets = new Set<number>();
    private readonly sceneTargets = new Map<DDrawBackingRef, { state: DirectDrawSurfaceState; texture: GPUTexture }>();
    private liveDraws = 0;
    private importedScenes = 0;
    private presentedFrames = 0;
    private screen: PacketScreen | null = null;
    private readonly sceneImages = new WeakMap<object, { ref: DDrawBackingRef; version: number }>();

    private constructor(private readonly ctx: DDrawContext, private readonly client: SplitRenderClient,
        readonly live: boolean) {}

    private surface(state: DirectDrawSurfaceState): Source {
        // Aliased COM wrappers and Flip-chain slots can name the same GPU storage.
        const key = state.gpuTexture ?? state;
        const existing = this.resources.get(key);
        if (existing) return existing;
        const ref: DDrawBackingRef = { id: this.nextBackingId++, generation: 1 };
        const { width, height, caps, pitch, format, gpuTextureFormat } = state;
        const levelCount = state.gpuTexture?.mipLevelCount ?? 1;
        const mipCount = levelCount > 1 ? levelCount : undefined;
        this.commands.push({ type: "create", surface: ref, mipCount,
            description: { width, height, caps, pitch, format: { ...format }, gpuTextureFormat } });
        const source = { ref, version: -1 };
        this.resources.set(key, source);
        observeDDrawBacking(key, this);
        return source;
    }

    retire(storage: object): void {
        const source = this.resources.get(storage);
        if (this.closed || !source) return;
        const { ref } = source;
        this.resources.delete(storage);
        this.depthClears.delete(ref.id);
        this.seededTargets.delete(ref.id);
        this.localTargets.delete(ref.id);
        this.sceneTargets.delete(ref);
        this.sceneImages.delete(storage);
        if (this.latestTarget?.ref === ref) this.latestTarget = null;
        this.commands.push({ type: "release", surface: ref });
        this.releasedBackings++;
        if (this.commands.length >= 256) this.flush();
    }

    private texture(state: DirectDrawSurfaceState, mem: Uint8Array): DDrawBackingRef | undefined {
        const resident = this.resources.get(state.gpuTexture ?? state);
        if (resident && (this.sceneTargets.has(resident.ref) || this.hasSceneImage(state))) return resident.ref;
        const sampleFromGpu = (state.caps & DDSCAPS_TEXTURE) !== 0 &&
            (state.mipSublevels?.length || (state.gpuTexture?.mipLevelCount ?? 1) > 1 ||
                (isRenderSurface(state) && state.everLocked) || EmulatorConfig.getInstance().quality.autoMipmap);
        const prepared = sampleFromGpu ? this.ctx.executor?.preparePacketTexture(state) : undefined;
        if (sampleFromGpu && !prepared) return;
        const source = this.surface(state);
        const version = isRenderSurface(state) ? state.version : state.contentVersion ?? 0;
        const { srcColorKey: key } = state;
        if (!prepared?.refreshed && source.version === version &&
            source.keyLow === key?.low && source.keyHigh === key?.high &&
            source.paletteVersion === state.lastPaletteVersion && source.cpuHash === prepared?.cpuHash) return source.ref;
        const { width, height, format, surfacePtr } = state;
        if (prepared || gpuHoldsLatest(state)) {
            const device = this.ctx.backend?.getDevice(), queue = this.ctx.backend?.getQueue();
            const texture = this.ctx.executor?.prepareSurfaceReadback(state);
            if (!device || !queue || !texture) return;
            this.gpuSnapshots++;
            // Submit every level before the guest can change the source again.
            const reads = Array.from({ length: texture.mipLevelCount }, (_, level) =>
                readGpuTextureRgba(device, queue, texture, Math.max(1, width >>> level),
                    Math.max(1, height >>> level), level));
            this.commands.push(Promise.all(reads)
                .then(([rgba, ...mips]) => ({ type: "upload" as const, surface: source.ref, rgba: rgba!, mips }))
                .catch(error => { this.error = String(error); return null; }));
        } else {
            const layout = getSurfaceFormatLayout(format, width, height);
            const pitch = Math.max(state.pitch, layout.pitch);
            let rgba: Uint8Array;
            if (isBitmapTexture(state) && !key) {
                rgba = state.rgbaScratch.slice();
            } else {
                const size = layout.rows * pitch;
                if (!surfacePtr || surfacePtr + size > mem.length || !isValidAddress(mem, surfacePtr, size, "r")) return;
                rgba = decodeSurfaceFormatToRgba8(mem, surfacePtr, width, height, pitch, format,
                    undefined, key, resolvePalette(state));
            }
            if (rgba.length !== width * height * 4) return;
            this.commands.push({ type: "upload", surface: source.ref, rgba });
        }
        source.version = version;
        source.keyLow = key?.low;
        source.keyHigh = key?.high;
        source.paletteVersion = state.lastPaletteVersion;
        source.cpuHash = prepared?.cpuHash;
        return source.ref;
    }

    clear(target: DirectDrawSurfaceState, flags: number, color: number, depth: number,
        viewport?: Extract<Command, { type: "clear" }>["viewport"],
        rects?: Extract<Command, { type: "clear" }>["rects"], stencil?: number): void {
        if (this.error) return;
        const surface = this.surface(target).ref;
        if (this.live) {
            const area = viewport ? { left: viewport.x, top: viewport.y,
                right: viewport.x + viewport.width, bottom: viewport.y + viewport.height }
                : { left: 0, top: 0, right: target.width, bottom: target.height };
            const bounds = rects?.length ? rects.map(rect => ({ left: Math.max(area.left, rect.x1),
                top: Math.max(area.top, rect.y1), right: Math.min(area.right, rect.x2),
                bottom: Math.min(area.bottom, rect.y2) })) : [area];
            if (flags & D3DCLEAR_ZBUFFER) {
                const clear = this.depthClears.get(surface.id) ?? [];
                clear.push(...bounds);
                this.depthClears.set(surface.id, clear);
            }
            const fullColor = (flags & D3DCLEAR_TARGET) !== 0 && bounds.some(rect =>
                rect.left <= 0 && rect.top <= 0 && rect.right >= target.width && rect.bottom >= target.height);
            if (fullColor) this.seededTargets.add(surface.id);
            else this.seedTarget(target, surface);
        }
        this.commands.push({ type: "clear", surface, flags, color, depth,
            viewport: viewport ? { ...viewport } : undefined, rects: rects?.map(rect => ({ ...rect })), stencil });
        if (this.commands.length >= 256) this.flush();
    }

    private seedTarget(state: DirectDrawSurfaceState, surface: DDrawBackingRef): boolean {
        if (this.seededTargets.has(surface.id) || this.hasSceneImage(state)) return true;
        const device = this.ctx.backend?.getDevice(), queue = this.ctx.backend?.getQueue();
        const texture = state.gpuTexture;
        if (!device || !queue || !texture) return false;
        this.ctx.executor?.flush();
        this.gpuSnapshots++;
        this.commands.push(readGpuTextureRgba(device, queue, texture, texture.width, texture.height)
            .then(rgba => ({ type: "upload" as const, surface, rgba }))
            .catch(error => { this.error = String(error); return null; }));
        this.seededTargets.add(surface.id);
        return true;
    }

    copy(src: DirectDrawSurfaceState, dst: DirectDrawSurfaceState): void {
        if (this.error) return;
        const source = this.surface(src).ref;
        const from = this.sceneTargets.has(source) ? source : this.texture(src, this.ctx.process.getCurrentMemory());
        if (!from) { this.unavailableCopies++; return; }
        this.commands.push({ type: "copy", from, to: this.surface(dst).ref });
        if (this.commands.length >= 256) this.flush();
    }

    blit(src: DirectDrawSurfaceState, dst: DirectDrawSurfaceState, srcRect: Rect, dstRect: Rect,
        colorKey?: { low: number; high: number }): void {
        if (this.error) return;
        const source = this.surface(src).ref, to = this.surface(dst).ref;
        const from = this.sceneTargets.has(source) ? source : this.texture(src, this.ctx.process.getCurrentMemory());
        if (!from || !this.seedTarget(dst, to)) { this.unavailableCopies++; return; }
        this.commands.push({ type: "blit", from, to, src: { ...srcRect }, dst: { ...dstRect },
            colorKey: colorKey ? { ...colorKey } : undefined });
        if (this.commands.length >= 256) this.flush();
    }

    draw(target: DirectDrawSurfaceState, textures: readonly (DirectDrawSurfaceState | null)[],
        mem: Uint8Array, draw: Omit<Draw, "type" | "surface" | "stages">): boolean {
        if (this.error) return false;
        const surface = this.surface(target).ref;
        if (this.live) {
            if (this.localTargets.has(surface.id)) {
                this.unavailableInputs++;
                return false;
            }
            const { x, y, width, height } = draw.viewport;
            const hasDepth = !draw.renderStates[D3DRENDERSTATE_ZENABLE] ||
                this.depthClears.get(surface.id)?.some(rect =>
                    rect.left <= x && rect.top <= y && rect.right >= x + width && rect.bottom >= y + height);
            if (!target.gpuTexture || target.activeLeaseId !== undefined || !hasDepth || !this.seedTarget(target, surface)) {
                this.unavailableInputs++;
                if (this.sceneTargets.has(surface)) this.error = "DirectDraw target changed after a scene was delegated";
                else this.localTargets.add(surface.id);
                return false;
            }
        }
        const stages: Draw["stages"] = [];
        for (const texture of textures) {
            const ref = texture ? this.texture(texture, mem) : null;
            if (ref === undefined) {
                this.unavailableInputs++;
                if (this.live) {
                    if (this.sceneTargets.size) this.error = "Unsupported texture after a DirectDraw scene was delegated";
                    else this.localTargets.add(surface.id);
                }
                if (this.commands.length >= 256) this.flush();
                return false;
            }
            stages.push(ref);
        }
        this.commands.push({ ...draw, type: "draw", surface, stages });
        this.seededTargets.add(surface.id);
        if (target.gpuTexture) {
            this.latestTarget = { ref: surface, texture: target.gpuTexture };
            if (this.live) {
                this.sceneTargets.set(surface, { state: target, texture: target.gpuTexture });
                this.liveDraws++;
            }
        }
        this.sent++;
        if (this.commands.length >= 256) this.flush();
        return this.live;
    }

    async endScene(): Promise<void> {
        if (!this.live) return;
        const targets = [...this.sceneTargets];
        this.sceneTargets.clear();
        this.depthClears.clear();
        this.seededTargets.clear();
        this.localTargets.clear();
        if (!targets.length) return;
        this.flush(true);
        type Reply = { rgba?: Uint8Array; error?: string };
        const pending = this.tail.then(async () => {
            if (this.error) throw new Error(this.error);
            return Promise.all(targets.map(([surface]) => this.client.packet("ddraw", this.slot, { type: "batch",
                commands: [], finish: { type: "read", surface } } satisfies DDrawPacket) as Promise<Reply>));
        });
        this.tail = pending.then(() => {}, error => { this.error = String(error); });
        const replies = await pending;
        if (this.closed) return;
        const executor = this.ctx.executor;
        if (!executor) throw new Error("DirectDraw scene lost its front executor");
        for (const [index, [ref, { state, texture }]] of targets.entries()) {
            const reply = replies[index]!;
            if (!reply.rgba || reply.rgba.length !== state.width * state.height * 4 ||
                state.gpuTexture !== texture || state.activeLeaseId !== undefined) {
                throw new Error(reply.error ?? "DirectDraw scene target changed while its worker was rendering");
            }
            executor.uploadImageData(state, new ImageData(new Uint8ClampedArray(reply.rgba), state.width, state.height));
            if (isRenderSurface(state)) {
                // The completed image already crossed the worker boundary. A Lock at this
                // content version can use the existing owned RGBA scratch without a second GPU read.
                state.rgbaScratch = reply.rgba;
                state.rgbaScratchVersion = state.version;
                this.sceneImages.set(texture, { ref, version: state.version });
            }
        }
        this.importedScenes++;
    }

    hasSceneImage(state: DirectDrawSurfaceState): boolean {
        if (this.closed || !this.live || !isRenderSurface(state) || state.gpuDirty || !state.gpuTexture) return false;
        return this.sceneImages.get(state.gpuTexture)?.version === state.version;
    }

    async present(state: DirectDrawSurfaceState, background: GPUColor,
        overlay: (view: GPUTextureView, encoder: GPUCommandEncoder) => void): Promise<boolean> {
        const backend = this.ctx.backend, texture = state.gpuTexture;
        if (!backend || !texture || !this.hasSceneImage(state)) return false;
        const image = this.sceneImages.get(texture)!;
        const result = await this.client.packet("ddraw", this.slot, { type: "batch", commands: [],
            finish: { type: "present", surface: image.ref, background } } satisfies DDrawPacket) as {
                bitmap?: ImageBitmap; rect?: PublishedPresentRect | null; error?: string;
            };
        if (!result.bitmap) {
            if (result.error) this.error = result.error;
            return false;
        }
        if (state.gpuTexture !== texture || !this.hasSceneImage(state)) {
            result.bitmap.close();
            return false;
        }
        this.screen ??= new PacketScreen(backend, false);
        if (!this.screen.import(result.bitmap, result.rect ?? null, overlay)) return false;
        this.presentedFrames++;
        return true;
    }

    private flush(finish = false): void {
        if (!this.commands.length && !finish) return;
        const pending = this.commands;
        this.commands = [];
        if (this.pendingBatches >= 32) {
            this.error = "DirectDraw capture exceeded the pending batch limit";
            return;
        }
        this.pendingBatches++;
        this.tail = this.tail.then(async () => {
            const commands = (await Promise.all(pending)).filter(command => command !== null);
            if (this.error) return;
            const transfer: Transferable[] = [];
            for (const command of commands) {
                if (command.type === "upload") {
                    transfer.push(command.rgba.buffer);
                    for (const mip of command.mips ?? []) transfer.push(mip.buffer);
                } else if (command.type === "draw") transfer.push(command.geometry.bytes.buffer);
            }
            const packet: DDrawPacket = { type: "batch", commands, finish: finish ? { type: "flush" } : undefined };
            const value = await this.client.packet("ddraw", this.slot, packet, transfer) as {
                metrics?: NonNullable<DDrawWorkerCapture["latestMetrics"]>; error?: string;
            };
            if (value.error) throw new Error(value.error);
            this.latestMetrics = value.metrics ?? null;
        }).catch(error => { this.error = String(error); }).finally(() => { this.pendingBatches--; });
    }

    private async comparePixels(): Promise<{ pixels: number; differing: number } | null> {
        const target = this.latestTarget;
        const device = this.ctx.backend?.getDevice(), queue = this.ctx.backend?.getQueue();
        if (!target || !device || !queue || this.error) return null;
        this.ctx.executor?.flush();
        const { texture, ref } = target;
        const [local, reply] = await Promise.all([
            readGpuTextureRgba(device, queue, texture, texture.width, texture.height),
            this.client.packet("ddraw", this.slot, { type: "batch", commands: [],
                finish: { type: "read", surface: ref } } satisfies DDrawPacket),
        ]);
        const value = reply as { rgba?: Uint8Array; error?: string };
        if (!value.rgba || value.rgba.length !== local.length) {
            throw new Error(value.error ?? "DirectDraw replay returned a different extent");
        }
        const left = new Uint32Array(local.buffer, local.byteOffset, local.length / 4);
        const right = new Uint32Array(value.rgba.buffer, value.rgba.byteOffset, value.rgba.length / 4);
        let differing = 0;
        for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) differing++;
        return { pixels: left.length, differing };
    }

    private detachObserver(): void {
        const executor = this.ctx.executor;
        if (executor && ddrawPacketObservers.get(executor) === this) ddrawPacketObservers.delete(executor);
    }

    async dispose(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.detachObserver();
        this.screen?.destroy();
        this.commands = [];
        this.sceneTargets.clear();
        await this.tail;
        await this.client.packet("ddraw", this.slot, { type: "drop" } satisfies DDrawPacket);
    }

    stats() {
        return { sent: this.sent, releasedBackings: this.releasedBackings,
            unavailableInputs: this.unavailableInputs, unavailableCopies: this.unavailableCopies,
            gpuSnapshots: this.gpuSnapshots, liveDraws: this.liveDraws, importedScenes: this.importedScenes,
            presentedFrames: this.presentedFrames, metrics: this.latestMetrics, error: this.error };
    }

    async finish(compare = false) {
        this.detachObserver();
        this.flush(true);
        try {
            await this.tail;
            return { ...this.stats(), pixels: compare ? await this.comparePixels() : undefined };
        } finally {
            await this.dispose();
        }
    }
}
