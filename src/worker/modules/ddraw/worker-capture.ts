import { isValidAddress } from "../../core/memory/address-guard";
import { Logger, LogCategory } from "../../core/logger";
import { EmulatorConfig } from "../../core/emulator-config-manager";
import { acquireSplitRenderClient, getSplitRenderClient, type SplitRenderClient } from "../../render/split/render-client";
import { PacketScreen } from "../../render/split/packet-screen";
import type { PublishedPresentRect } from "../../backends/webgpu/shared/present-geometry";
import { decodeSurfaceFormatToRgba8, getSurfaceFormatLayout } from "../../backends/webgpu/shared/texture-formats";
import { readGpuTextureRgba } from "../../backends/webgpu/shared/gpu-readback";
import { gpuHoldsLatest, isBitmapTexture, isRenderSurface, type DirectDrawSurfaceState } from "./com-objects";
import { resolvePalette } from "./gpu-texture-utils";
import type { DDrawContext } from "./context";
import type { Rect } from "./helpers";
import { surfaceSyncManager } from "./surface-sync";
import { D3DTSS_MAXMIPLEVEL } from "./d3d/sampler-constants";
import { D3DCLEAR_STENCIL, D3DCLEAR_TARGET, D3DCLEAR_ZBUFFER, D3DRENDERSTATE_STENCILENABLE,
    D3DRENDERSTATE_ZENABLE, DDSCAPS_TEXTURE } from "./constants";
import type { DDrawBackingRef, DDrawPacket } from "./render-packets";
import { ddrawPacketObservers, observeDDrawBacking, type DDrawPacketObserver } from "./packet-observer";
import { ddrawTransferSamples, startDDrawTransferCensus } from "./d3d/transfer-census";

type Command = Extract<DDrawPacket, { type: "batch" }>["commands"][number];
type Draw = Extract<Command, { type: "draw" }>;
type PendingCommand = Command | Promise<Extract<Command, { type: "upload" | "depth" | "stencil" }> | null>;
type Source = { ref: DDrawBackingRef; version: number; keyLow?: number; keyHigh?: number;
    paletteVersion?: number; cpuHash?: number };
type SceneTarget = { state: DirectDrawSurfaceState; texture: GPUTexture;
    importedVersion?: number; importing?: Promise<void> };
type BlitColorKey = { low: number; high: number };
/** @transient(worker sessions, dropped with their DirectDraw context) */
export const ddrawWorkerCaptures = new WeakMap<DDrawContext, DDrawWorkerCapture>();
/** @transient(address of a live harness capture in the render worker) */
let nextSlot = 1;

/** @transient(one startup attempt per DirectDraw executor; reset on replacement) */
const runtimeWorkers = new WeakMap<DDrawContext, Promise<void> | null>();

export function startRuntimeDDrawWorker(ctx: DDrawContext): Promise<void> | undefined {
    // Opt-in: every EndScene still imports the worker's targets before the guest continues, which
    // costs more than local rendering until the front can defer that import.
    if (ctx.backend?.kind === "webgl2" || (globalThis as { __ddrawRenderWorker?: boolean }).__ddrawRenderWorker !== true ||
        typeof Worker !== "function" || typeof OffscreenCanvas !== "function" ||
        ddrawWorkerCaptures.has(ctx) || !ctx.executor || !ctx.backend?.getDevice() ||
        getSplitRenderClient()?.gpuLifecycle.isUsable() === false) return undefined;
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

/** Retire a session that can no longer keep the worker and the front in step. The executor
 * stays local until it is replaced; a fresh session would hit the same input again. */
function abandonDDrawWorkerCapture(ctx: DDrawContext, capture: DDrawWorkerCapture): void {
    if (ddrawWorkerCaptures.get(ctx) === capture) {
        ddrawWorkerCaptures.delete(ctx);
        runtimeWorkers.set(ctx, null);
    }
    void capture.dispose().catch(error =>
        Logger.warn(LogCategory.DDRAW, `Discarding DirectDraw worker resources: ${String(error)}`));
}

/** BeginScene: start the session on first use and open its scene. */
export function beginDDrawWorkerScene(ctx: DDrawContext): Promise<void> | undefined {
    const begin = () => { ddrawWorkerCaptures.get(ctx)?.beginScene(); };
    const ready = startRuntimeDDrawWorker(ctx);
    if (ready) return ready.then(begin);
    begin();
}

function workerScanoutRequested(): boolean {
    return (globalThis as { __ddrawWorkerScanout?: boolean }).__ddrawWorkerScanout === true;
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
    private depthTransfers = 0;
    private uniformDepthTransfers = 0;
    private stencilTransfers = 0;
    private uniformStencilTransfers = 0;
    private latestTarget: { ref: DDrawBackingRef; texture: GPUTexture } | null = null;
    private readonly depthClears = new Map<number, Rect[]>();
    private readonly stencilClears = new Map<number, Rect[]>();
    private readonly checkedAttachments = new Set<number>();
    private sampleCount = EmulatorConfig.getInstance().quality.msaa;
    private readonly fallbackReasons = { localScene: 0, target: 0, depth: 0, stencil: 0, texture: 0, geometry: 0 };
    private readonly firstDepthFallbacks: {
        backing: number; ptr: number; width: number; height: number;
        viewport: Draw["viewport"]; regions: Rect[]; localDepth: boolean;
    }[] = [];
    private readonly seededTargets = new Set<number>();
    private readonly localTargets = new Set<number>();
    private readonly sceneTargets = new Map<DDrawBackingRef, SceneTarget>();
    private liveDraws = 0;
    private invalidations = 0;
    private skippedDraws = 0;
    private maxPendingBatches = 0;
    private inScene = false;
    private importedScenes = 0;
    private presentedFrames = 0;
    private screen: PacketScreen | null = null;
    private readonly sceneImages = new WeakMap<object, { ref: DDrawBackingRef; version: number }>();

    private readonly unsubscribeGpu: () => void;

    private constructor(private readonly ctx: DDrawContext, private readonly client: SplitRenderClient,
        readonly live: boolean) {
        this.unsubscribeGpu = client.gpuLifecycle.subscribe({
            onDeviceLost: () => {
                if (ddrawWorkerCaptures.get(ctx) === this) resetDDrawWorkerCapture(ctx);
                else this.error = "DirectDraw render worker lost its GPU device";
            },
        });
    }

    private surface(state: DirectDrawSurfaceState): Source {
        // Aliased COM wrappers and Flip-chain slots can name the same GPU storage.
        const key = state.gpuTexture ?? state;
        const existing = this.resources.get(key);
        if (existing) return existing;
        const ref: DDrawBackingRef = { id: this.nextBackingId++, generation: 1 };
        const { width, height, caps, pitch, format, gpuTextureFormat } = state;
        // Match the sampled texture's actual storage. Inferring the descriptor from
        // guest caps can allocate unpopulated lower mips when the front has only level 0.
        const mipCount = state.gpuTexture?.mipLevelCount ?? ((caps & DDSCAPS_TEXTURE) ? 1 : undefined);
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
        this.stencilClears.delete(ref.id);
        this.checkedAttachments.delete(ref.id);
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
        const scene = resident && this.sceneTargets.get(resident.ref);
        if (resident && (this.hasSceneImage(state) || (scene && scene.importedVersion === undefined))) return resident.ref;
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
        const gpuSourced = (state.gpuTexture?.mipLevelCount ?? 1) > 1 || gpuHoldsLatest(state);
        const cpuPixels = gpuSourced ? undefined : this.decodeTexture(state, mem);
        if (cpuPixels) {
            this.commands.push({ type: "upload", surface: source.ref, rgba: cpuPixels });
        } else {
            // Formats the CPU decoder does not cover (and GPU-authored contents) are sampled
            // from the front texture the local draw would have bound.
            if (!gpuSourced && !prepared && !this.ctx.executor?.preparePacketTexture(state)) return;
            if (!this.snapshotTexture(state, source.ref)) return;
        }
        source.version = version;
        source.keyLow = key?.low;
        source.keyHigh = key?.high;
        source.paletteVersion = state.lastPaletteVersion;
        source.cpuHash = prepared?.cpuHash;
        return source.ref;
    }

    private decodeTexture(state: DirectDrawSurfaceState, mem: Uint8Array): Uint8Array | undefined {
        const { width, height, format, surfacePtr, srcColorKey: key } = state;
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
        return rgba.length === width * height * 4 ? rgba : undefined;
    }

    private snapshotTexture(state: DirectDrawSurfaceState, surface: DDrawBackingRef): boolean {
        const device = this.ctx.backend?.getDevice(), queue = this.ctx.backend?.getQueue();
        const texture = this.ctx.executor?.prepareSurfaceReadback(state);
        if (!device || !queue || !texture) return false;
        this.gpuSnapshots++;
        // Submit every level before the guest can change the source again.
        const reads = Array.from({ length: texture.mipLevelCount }, (_, level) =>
            readGpuTextureRgba(device, queue, texture, Math.max(1, state.width >>> level),
                Math.max(1, state.height >>> level), level));
        this.commands.push(Promise.all(reads)
            .then(([rgba, ...mips]) => ({ type: "upload" as const, surface, rgba: rgba!, mips }))
            .catch(error => { this.error = String(error); return null; }));
        return true;
    }

    /** The front changed this backing without the worker: refresh it before the worker next uses it. */
    private invalidate(state: DirectDrawSurfaceState, attachments = false): void {
        const key = state.gpuTexture ?? state;
        const source = this.resources.get(key);
        if (!source) return;
        source.version = -1;
        this.seededTargets.delete(source.ref.id);
        this.sceneImages.delete(key);
        if (attachments) {
            this.depthClears.delete(source.ref.id);
            this.stencilClears.delete(source.ref.id);
        }
        this.invalidations++;
    }

    /** True while the worker holds scene work for this backing that the front has not imported. */
    private holdsPendingScene(state: DirectDrawSurfaceState): boolean {
        const source = this.resources.get(state.gpuTexture ?? state);
        const target = source && this.sceneTargets.get(source.ref);
        return !!target && target.importedVersion === undefined;
    }

    beginScene(): void {
        this.inScene = true;
    }

    clear(target: DirectDrawSurfaceState, flags: number, color: number, depth: number,
        viewport?: Extract<Command, { type: "clear" }>["viewport"],
        rects?: Extract<Command, { type: "clear" }>["rects"], stencil?: number): void {
        if (this.error) return;
        if (this.live) {
            const area = viewport ? { left: viewport.x, top: viewport.y,
                right: viewport.x + viewport.width, bottom: viewport.y + viewport.height }
                : { left: 0, top: 0, right: target.width, bottom: target.height };
            const bounds = rects?.length ? rects.map(rect => ({ left: Math.max(area.left, rect.x1),
                top: Math.max(area.top, rect.y1), right: Math.min(area.right, rect.x2),
                bottom: Math.min(area.bottom, rect.y2) })) : [area];
            const fullColor = (flags & D3DCLEAR_TARGET) !== 0 && bounds.some(rect =>
                rect.left <= 0 && rect.top <= 0 && rect.right >= target.width && rect.bottom >= target.height);
            // Outside a scene a partial clear would cost a full seed readback; mark the copy stale
            // and seed once, only if a delegated draw needs it.
            if (!this.inScene && !fullColor && !this.holdsPendingScene(target)) {
                this.invalidate(target, (flags & (D3DCLEAR_ZBUFFER | D3DCLEAR_STENCIL)) !== 0);
                return;
            }
            const surface = this.surface(target).ref;
            this.checkInitialAttachments(target, surface);
            if (flags & D3DCLEAR_ZBUFFER) this.addAttachmentCoverage(this.depthClears, surface.id, bounds);
            if (flags & D3DCLEAR_STENCIL) this.addAttachmentCoverage(this.stencilClears, surface.id, bounds);
            if (fullColor) this.seededTargets.add(surface.id);
            else this.seedTarget(target, surface);
        }
        const surface = this.surface(target).ref;
        if (flags & D3DCLEAR_TARGET) this.markSceneWrite(surface);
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

    copy(src: DirectDrawSurfaceState, dst: DirectDrawSurfaceState): boolean {
        if (this.error) return false;
        // A live session lets the front own blits; mirroring would upload every changed source.
        if (this.live && !this.holdsPendingScene(dst)) { this.invalidate(dst); return false; }
        const to = this.surface(dst).ref;
        const from = this.texture(src, this.ctx.process.getCurrentMemory());
        const coversDestination = src.width >= dst.width && src.height >= dst.height;
        if (!from || (!coversDestination && !this.seedTarget(dst, to))) {
            this.unavailableCopies++;
            return false;
        }
        this.markSceneWrite(to);
        this.commands.push({ type: "copy", from, to });
        if (this.commands.length >= 256) this.flush();
        return true;
    }

    blit(src: DirectDrawSurfaceState, dst: DirectDrawSurfaceState, srcRect: Rect, dstRect: Rect,
        colorKey?: BlitColorKey): boolean {
        if (this.error) return false;
        if (this.live && !this.holdsPendingScene(dst)) { this.invalidate(dst); return false; }
        const to = this.surface(dst).ref;
        const from = this.texture(src, this.ctx.process.getCurrentMemory());
        if (!from || !this.seedTarget(dst, to)) { this.unavailableCopies++; return false; }
        this.markSceneWrite(to);
        this.commands.push({ type: "blit", from, to, src: { ...srcRect }, dst: { ...dstRect },
            colorKey: colorKey ? { ...colorKey } : undefined });
        if (this.commands.length >= 256) this.flush();
        return true;
    }

    private markSceneWrite(ref: DDrawBackingRef): void {
        const target = this.sceneTargets.get(ref);
        if (target?.importedVersion !== undefined || target?.importing) {
            this.sceneTargets.set(ref, { state: target.state, texture: target.texture });
        }
    }

    private checkInitialAttachments(target: DirectDrawSurfaceState, surface: DDrawBackingRef): void {
        const count = EmulatorConfig.getInstance().quality.msaa;
        if (count !== this.sampleCount) {
            this.sampleCount = count;
            this.depthClears.clear();
            this.stencilClears.clear();
            this.checkedAttachments.clear();
        }
        if (this.checkedAttachments.has(surface.id)) return;
        this.checkedAttachments.add(surface.id);
        if (this.ctx.executor?.hasDepthAttachment(target) !== false) return;
        // Both executors will allocate this backing on first use. Regions outside an
        // explicit clear start from the same fresh attachment on both devices.
        const full = [{ left: 0, top: 0, right: target.width, bottom: target.height }];
        this.depthClears.set(surface.id, full);
        this.stencilClears.set(surface.id, full);
    }

    private addAttachmentCoverage(coverage: Map<number, Rect[]>, id: number, bounds: Rect[]): void {
        const previous = coverage.get(id) ?? [];
        const newlyCovered = bounds.filter(rect => !previous.some(known =>
            known.left <= rect.left && known.top <= rect.top && known.right >= rect.right && known.bottom >= rect.bottom));
        if (newlyCovered.length) coverage.set(id, [...previous, ...newlyCovered].slice(-16));
    }

    private seedAttachment(target: DirectDrawSurfaceState, surface: DDrawBackingRef,
        kind: "depth" | "stencil"): boolean {
        const executor = this.ctx.executor;
        const isDepth = kind === "depth";
        const source = isDepth ? executor?.capturePacketDepth(target) : executor?.capturePacketStencil(target);
        if (source === undefined) return false;
        if (typeof source === "number") {
            const flags = isDepth ? D3DCLEAR_ZBUFFER : D3DCLEAR_STENCIL;
            this.commands.push({ type: "clear", surface, flags, color: 0,
                depth: isDepth ? source : 1, stencil: isDepth ? undefined : source });
            if (isDepth) this.uniformDepthTransfers++;
            else this.uniformStencilTransfers++;
        } else {
            this.commands.push(source.then(values => values instanceof Float32Array
                ? { type: "depth" as const, surface, values }
                : { type: "stencil" as const, surface, values })
                .catch(error => { this.error = String(error); return null; }));
            if (isDepth) this.depthTransfers++;
            else this.stencilTransfers++;
        }
        (isDepth ? this.depthClears : this.stencilClears).set(surface.id,
            [{ left: 0, top: 0, right: target.width, bottom: target.height }]);
        return true;
    }

    private fallback(surface: DDrawBackingRef, reason: keyof DDrawWorkerCapture["fallbackReasons"]): false {
        this.unavailableInputs++;
        this.fallbackReasons[reason]++;
        if (!this.live) return false;
        this.depthClears.delete(surface.id);
        this.stencilClears.delete(surface.id);
        const scene = this.sceneTargets.get(surface);
        if (scene && scene.importedVersion === undefined) {
            // The worker already owns this target for the scene, and a local draw would be
            // overwritten when the scene is imported. A locked target or invalid geometry is
            // not drawn by the executor either; anything else means the session cannot continue.
            if (reason !== "target" && reason !== "geometry") {
                this.fail(new Error(`DirectDraw ${reason} became unavailable after scene delegation`));
            }
            return false;
        }
        this.localTargets.add(surface.id);
        return false;
    }

    /** Whether the front executor may run a live draw the worker declined. */
    allowLocalDraw(target: DirectDrawSurfaceState, textures: readonly (DirectDrawSurfaceState | null)[],
        invalidGeometry: boolean): boolean {
        if (!this.live || this.closed || this.error) return true;
        if (invalidGeometry) this.fallback(this.surface(target).ref, "geometry");
        if (this.holdsPendingScene(target)) {
            this.skippedDraws++;
            return false;
        }
        if (textures.some(texture => texture && this.holdsPendingScene(texture))) {
            this.fail(new Error("A local DirectDraw draw samples a target the worker is still rendering"));
        }
        return true;
    }

    draw(target: DirectDrawSurfaceState, textures: readonly (DirectDrawSurfaceState | null)[],
        mem: Uint8Array, draw: Omit<Draw, "type" | "surface" | "stages">): boolean {
        if (this.error) return false;
        const surface = this.surface(target).ref;
        if (this.live) {
            if (this.localTargets.has(surface.id)) return this.fallback(surface, "localScene");
            if (!target.gpuTexture || target.activeLeaseId !== undefined) return this.fallback(surface, "target");
            this.checkInitialAttachments(target, surface);
            // Establish ownership for the whole attachment before the first dependent draw.
            // Later viewports can expand without re-uploading stale local depth over worker writes.
            const coversTarget = (rect: Rect) =>
                rect.left <= 0 && rect.top <= 0 && rect.right >= target.width && rect.bottom >= target.height;
            if (!this.sceneTargets.has(surface)) {
                // Once a scene is on the worker, a later depth or stencil draw cannot move back
                // without losing the worker's attachment writes. Commit only if both can follow.
                const executor = this.ctx.executor;
                if (!this.depthClears.get(surface.id)?.some(coversTarget) && !executor?.canCapturePacketDepth(target)) {
                    return this.fallback(surface, "depth");
                }
                if (!this.stencilClears.get(surface.id)?.some(coversTarget) && !executor?.canCapturePacketStencil(target)) {
                    return this.fallback(surface, "stencil");
                }
            }
            if (draw.renderStates[D3DRENDERSTATE_STENCILENABLE] &&
                !this.stencilClears.get(surface.id)?.some(coversTarget) &&
                !this.seedAttachment(target, surface, "stencil")) return this.fallback(surface, "stencil");
            const depthRegions = this.depthClears.get(surface.id) ?? [];
            if (draw.renderStates[D3DRENDERSTATE_ZENABLE] && !depthRegions.some(coversTarget) &&
                !this.seedAttachment(target, surface, "depth")) {
                if (this.firstDepthFallbacks.length < 4 && !this.firstDepthFallbacks.some(row => row.backing === surface.id)) {
                    this.firstDepthFallbacks.push({ backing: surface.id, ptr: target.surfacePtr,
                        width: target.width, height: target.height, viewport: { ...draw.viewport }, regions: depthRegions.slice(),
                        localDepth: this.ctx.executor?.hasDepthAttachment(target) ?? false });
                }
                return this.fallback(surface, "depth");
            }
            const prior = this.sceneTargets.get(surface);
            if (prior?.importedVersion !== undefined && isRenderSurface(target) && target.version !== prior.importedVersion) {
                this.seededTargets.delete(surface.id);
                if (surfaceSyncManager.needsGPUSync(target).needed) this.ctx.executor?.syncSurfaceFromMemory(target);
            }
            if (!this.seedTarget(target, surface)) return this.fallback(surface, "target");
        }
        const stages: Draw["stages"] = [];
        for (const texture of textures) {
            if (texture?.lod) {
                const at = stages.length * 32 + D3DTSS_MAXMIPLEVEL;
                draw.textureStates[at] = Math.max(draw.textureStates[at]!, texture.lod);
            }
            const ref = texture ? this.texture(texture, mem) : null;
            if (ref === undefined) {
                if (this.commands.length >= 256) this.flush();
                return this.fallback(surface, "texture");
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

    flushForInterop(...states: (DirectDrawSurfaceState | undefined)[]): Promise<void> | undefined {
        if (this.closed || this.error || !this.sceneTargets.size) return;
        const fences = new Set<Promise<void>>();
        for (const state of states) {
            const backing = state?.gpuTexture && this.resources.get(state.gpuTexture);
            if (!backing) continue;
            const target = this.sceneTargets.get(backing.ref);
            if (!target || target.importedVersion !== undefined) continue;
            target.importing ??= this.readTargets([[backing.ref, target]], false)
                .then(() => {}, error => this.fail(error))
                .finally(() => { target.importing = undefined; });
            fences.add(target.importing);
        }
        if (fences.size) return Promise.all(fences).then(() => {});
    }

    async endScene(): Promise<void> {
        this.inScene = false;
        if (!this.live || this.closed) return;
        const scene = [...this.sceneTargets];
        try {
            await Promise.all(scene.map(([, target]) => target.importing));
            const targets = scene.filter(([, target]) => target.importedVersion === undefined);
            this.seededTargets.clear();
            this.localTargets.clear();
            if (!targets.length) return;
            const imported = this.readTargets(targets, true);
            // Another guest thread can Lock or Blt a target while this thread waits here.
            const landed = imported.then(() => {}, () => {});
            for (const [, target] of targets) target.importing = landed;
            if (await imported) this.importedScenes++;
        } catch (error) {
            this.fail(error);
        } finally {
            for (const [ref, target] of scene) if (this.sceneTargets.get(ref) === target) this.sceneTargets.delete(ref);
        }
    }

    private fail(error: unknown): void {
        if (this.closed) return;
        const message = error instanceof Error ? error.message : String(error);
        Logger.warn(LogCategory.DDRAW, `DirectDraw render worker disabled for this device: ${message}`);
        this.error ??= message;
        abandonDDrawWorkerCapture(this.ctx, this);
    }

    private async readTargets(targets: Array<[DDrawBackingRef, SceneTarget]>, endFrame: boolean): Promise<boolean> {
        const versions = targets.map(([, { state }]) => isRenderSurface(state) ? state.version : undefined);
        this.flush(endFrame);
        type Reply = { rgba?: Uint8Array; error?: string };
        const pending = this.tail.then(async () => {
            if (this.error) throw new Error(this.error);
            return Promise.all(targets.map(([surface]) => this.client.packet("ddraw", this.slot, { type: "batch",
                commands: [], finish: { type: "read", surface } } satisfies DDrawPacket) as Promise<Reply>));
        });
        this.tail = pending.then(() => {}, error => { this.error = String(error); });
        const replies = await pending;
        if (this.closed) return false;
        const executor = this.ctx.executor;
        if (!executor) throw new Error("DirectDraw lost its front executor");
        executor.flush();
        for (const [index, [, { state, texture }]] of targets.entries()) {
            const reply = replies[index]!;
            if (!reply.rgba || reply.rgba.length !== state.width * state.height * 4 ||
                state.gpuTexture !== texture || state.activeLeaseId !== undefined ||
                (isRenderSurface(state) && state.version !== versions[index])) {
                this.error = reply.error ?? "DirectDraw target changed while its worker was rendering";
                throw new Error(this.error);
            }
        }
        for (const [index, [ref, target]] of targets.entries()) {
            const { state, texture } = target;
            const reply = replies[index]! as { rgba: Uint8Array };
            const rgba = new Uint8ClampedArray(reply.rgba.buffer as ArrayBuffer, reply.rgba.byteOffset, reply.rgba.byteLength);
            executor.uploadImageData(state, new ImageData(rgba, state.width, state.height));
            if (isRenderSurface(state)) {
                // The completed image already crossed the worker boundary. A Lock at this
                // content version can use the existing owned RGBA scratch without a second GPU read.
                state.rgbaScratch = reply.rgba;
                state.rgbaScratchVersion = state.version;
                target.importedVersion = state.version;
                this.sceneImages.set(texture, { ref, version: state.version });
            }
        }
        return true;
    }

    /** Worker scanout is a diagnostic: after EndScene the front already holds the same pixels. */
    scansOut(state: DirectDrawSurfaceState): boolean {
        return workerScanoutRequested() && this.hasSceneImage(state);
    }

    hasSceneImage(state: DirectDrawSurfaceState): boolean {
        if (this.closed || !this.live || this.error || !isRenderSurface(state) || state.gpuDirty || !state.gpuTexture) return false;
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
        this.pendingBatches++;
        this.maxPendingBatches = Math.max(this.maxPendingBatches, this.pendingBatches);
        this.tail = this.tail.then(async () => {
            const commands = (await Promise.all(pending)).filter(command => command !== null);
            if (this.error) return;
            const transfer: Transferable[] = [];
            for (const command of commands) {
                if (command.type === "upload") {
                    transfer.push(command.rgba.buffer);
                    for (const mip of command.mips ?? []) transfer.push(mip.buffer);
                } else if (command.type === "draw") transfer.push(command.geometry.bytes.buffer);
                else if (command.type === "depth" || command.type === "stencil") transfer.push(command.values.buffer);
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
        this.unsubscribeGpu();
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
            fallbackReasons: { ...this.fallbackReasons }, firstDepthFallbacks: this.firstDepthFallbacks.slice(),
            gpuSnapshots: this.gpuSnapshots, depthTransfers: this.depthTransfers,
            uniformDepthTransfers: this.uniformDepthTransfers, stencilTransfers: this.stencilTransfers,
            uniformStencilTransfers: this.uniformStencilTransfers, liveDraws: this.liveDraws, importedScenes: this.importedScenes,
            invalidations: this.invalidations, skippedDraws: this.skippedDraws,
            maxPendingBatches: this.maxPendingBatches,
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
