import { RenderActive } from "../../runtime/runtime-services";
import { FrameDebugSnapshot } from "./index";
import { Process } from "../../core/process";
import { System } from "../../core/system";
import { profiler } from "../../core/profiler";
import { recordGpuError } from "../../core/gpu-error-log";
import { DirectDrawSurfaceState, awaitsTextureAfterRestore, isRenderSurface, textureCreatedAfterRestore } from "./com-objects";
import { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import { FrameInterpolator } from "../../backends/webgpu/frame-interpolator";
import { Logger, LogCategory } from "../../core/logger";
import { frameProfiler } from "../../core/frame-profiler";
import { framePacer } from "../../core/frame-pacer";
import {
    uploadToGPUTexture,
    uploadRGB565ToGPU,
    createRGB565Texture,
    createGPUTexture,
    resolvePalette,
} from "./gpu-texture-utils";
import {
    decodeSurfaceFormatToRgba8,
    getSurfaceFormatLayout,
} from "../../backends/webgpu/shared/texture-formats";
import { DDSCAPS_TEXTURE } from "./constants";
import { ensureGpuTextureForBlt } from "./surface-blt-flip";
import type { DDrawContext } from "./context";
import { ddrawWorkerCaptures } from "./worker-capture";
import { retireDDrawBacking } from "./packet-observer";
import { isDDrawExclusiveFullscreen } from "./gdi-visibility";
import { getOverlayCompositePlan } from "../user32/dialog-overlay";
import { getVideoPlanePlan, notifyVideoPlaneComposited } from "../../video/video-plane-policy";
import { markGpuSyncedFromCpu, surfaceSyncManager } from "./surface-sync";
import { EmulatorConfig } from "../../core/emulator-config-manager";
import { onFrameEnd as frameCaptureOnFrameEnd } from "./frame-capture";
import { statsOverlay } from "../../core/stats-overlay";
import { registerGpuDeviceObserver } from "../../core/gpu/gpu-device-lifecycle";
import { beforeQueueWrite } from "../../backends/webgpu/shared/queue-write-guard";
import { readTextureRegion, releaseReadbackStaging } from "../../backends/webgpu/shared/gpu-readback";

const LOCK_HOLD_MAX_MS = 50;
const REFRESH_BACKSTOP_MS = 50;

/** Time and refresh source of the presenter; tests inject a manual one. */
export interface PresentClock {
    now(): number;
    onRefresh(callback: () => void): () => void;
    setTimer(callback: () => void, ms: number): () => void;
}

const defaultPresentClock: PresentClock = {
    now: () => performance.now(),
    onRefresh: (callback) => framePacer.registerOnFrame(callback),
    setTimer: (callback, ms) => { const id = setTimeout(callback, ms); return () => clearTimeout(id); },
};

/**
 * Where the primary's frame goes on the canvas: source (guest) and output (canvas) sizes for the
 * post-fx chain's scaling, and whether the primary is a screen plane that shows only the host
 * view. Exclusive DirectDraw owns the whole screen whatever its window is, so it is never cropped.
 */
export function primaryPresentGeometry(
    srcW: number, srcH: number, outW: number, outH: number, ddrawContext: Parameters<typeof isDDrawExclusiveFullscreen>[0],
): { srcW: number; srcH: number; outW: number; outH: number; toCanvas: true; screenPlane: boolean } {
    return { srcW, srcH, outW, outH, toCanvas: true, screenPlane: !isDDrawExclusiveFullscreen(ddrawContext) };
}

export class DDrawPresenter implements RenderActive {
    private process: Process;
    private canvas: OffscreenCanvas | null = null;
    /** Last frame handed to the canvas — the source captureFrame() reads back. */
    private lastPresented: { view: GPUTextureView; width: number; height: number; surface: DirectDrawSurfaceState } | null = null;
    private ctx: OffscreenCanvasRenderingContext2D | null = null;
    private counters: Record<string, number> = { frames: 0 };
    private lastPresentLog = 0;
    private presentCallCount = 0;
    private presentEarlyReturns = 0;
    private lastPresentTime = 0;
    private pendingSurface: DirectDrawSurfaceState | null = null;
    private pendingOptions: { throttle?: boolean; flip?: boolean } | null = null;
    /** Pixels of the pending implicit present, copied when the guest committed them. */
    private pendingCommit: Uint8Array | null = null;
    private commitBuffers: [Uint8Array | null, Uint8Array | null] = [null, null];
    private commitInFlight: Uint8Array | null = null;
    private pendingResolvers: Array<{ resolve: () => void, reject: (reason?: unknown) => void }> = [];
    private pumpRunning = false;
    private pumpQueued = false;
    presentClock: PresentClock = defaultPresentClock;
    private latchedSince = -1;
    private lockedSince = -1;
    private refreshUnregister: (() => void) | null = null;
    private backstopCancel: (() => void) | null = null;

    // Phase-blend present mode (C). When enabled, guest Flips only SNAPSHOT into the interpolator;
    // a per-rAF callback (blendFrameUnreg) re-presents mix(prev,new,phase) at full refresh so a
    // sub-refresh guest's 2↔3 vsync judder dissolves into a smooth crossfade. Off by default —
    // the entire normal present path below is untouched unless setBlendEnabled(true) is called.
    private interpolator: FrameInterpolator | null = null;
    private blendEnabled = false;
    private blendFrameUnreg: (() => void) | null = null;
    private lastBlendWidth = 0;
    private lastBlendHeight = 0;

    constructor(process: Process) {
        this.process = process;
        // `lastPresented` is a view onto a texture the dead device owned; keeping it would let
        // repaintLastFrame / captureFrame present a handle that can never render again.
        registerGpuDeviceObserver("ddraw-presenter", {
            onDeviceLost: () => {
                this.lastPresented = null;
                this.interpolator = null;
                this.lastBlendWidth = 0;
                this.lastBlendHeight = 0;
            },
        });
    }

    /**
     * Toggle phase-blend present (present mode "blend", C). Lazily builds the interpolator and
     * registers a per-rAF re-present; disabling tears both down. Idempotent.
     */
    setBlendEnabled(on: boolean): void {
        if (on === this.blendEnabled) return;
        this.blendEnabled = on;
        if (on) {
            this.blendFrameUnreg = framePacer.registerOnFrame(() => this.presentBlend());
            Logger.log(LogCategory.SYSTEM, `[FrameInterp] blend present ENABLED`);
        } else {
            if (this.blendFrameUnreg) { this.blendFrameUnreg(); this.blendFrameUnreg = null; }
            this.interpolator?.destroy();
            this.interpolator = null;
            Logger.log(LogCategory.SYSTEM, `[FrameInterp] blend present DISABLED`);
        }
    }

    isBlendEnabled(): boolean {
        return this.blendEnabled;
    }

    reset(): void {
        const oldFrames = this.counters.frames;
        Logger.log(
            LogCategory.SYSTEM,
            `DDrawPresenter.reset: called (old frames=${oldFrames}, callCount=${this.presentCallCount}, earlyReturns=${this.presentEarlyReturns})`
        );
        this.canvas = null;
        this.ctx = null;
        this.lastPresented = null;
        this.counters = { frames: 0 };
        // Reset diagnostic counters as well
        this.lastPresentLog = 0;
        this.presentCallCount = 0;
        this.presentEarlyReturns = 0;
        this.lastPresentTime = 0;

        const pendingResolvers = this.pendingResolvers.splice(0);
        for (const resolver of pendingResolvers) {
            resolver.reject(new Error("DDrawPresenter reset during pending present"));
        }
        this.pendingSurface = null;
        this.pendingOptions = null;
        this.pendingCommit = null;
        this.commitBuffers = [null, null];
        this.commitInFlight = null;
        this.pumpRunning = false;

        // Tear down phase-blend (interpolator holds device-bound GPU textures + an rAF callback).
        this.setBlendEnabled(false);
    }

    getCounters(): Record<string, number> {
        const system = System.getInstance();
        const ddraw = system.process?.getModule("ddraw") as any;
        const snapshot = ddraw?.getFrameSnapshot() as FrameDebugSnapshot | undefined;

        return {
            ...this.counters,
            ...(snapshot?.frameCounters ?? {}),
            drawCalls: snapshot?.drawCalls ?? 0,
            presents: snapshot?.presents ?? 0,
        };
    }

    /**
     * True once a DirectDraw frame has actually reached the canvas. An existing primary
     * surface only means DirectDraw *could* display something; until a frame is presented
     * the primary holds nothing, which is what separates a game rendering fullscreen from
     * an app that took exclusive mode for the display mode and draws with GDI.
     */
    hasPresentedFrame(): boolean {
        return (this.counters.frames ?? 0) > 0;
    }

    /**
     * PNG of the screen. The canvas is the only source that includes the overlays
     * compositeFrameOverlays() blits on AFTER lastPresented is recorded (video plane,
     * live GDI dialog rects, stats) — capturing lastPresented shows the game layer
     * with a dialog missing, which reads as a plausible but wrong screenshot.
     *
     * Fallbacks, in order: the presented GPU texture (game layer only, alpha forced
     * opaque — the guest primary is an RGB565/555 mode with no alpha), then the CPU
     * path's 2D scratch canvas, which is blank for any GPU_ONLY (3D DDraw) title.
     */
    async captureFrame(): Promise<Blob> {
        const screen = await System.getInstance().services.render.tryCaptureScreen();
        if (screen) return screen;
        const layer = await this.capturePresentedLayer();
        if (layer) return layer;
        if (!this.canvas) {
            return new Blob();
        }
        return this.canvas.convertToBlob();
    }

    /** The presented guest surface alone — no video plane, no GDI dialog rects, no stats. */
    async capturePresentedLayer(): Promise<Blob | null> {
        return this.lastPresented ? this.captureFromGpu(this.lastPresented) : null;
    }

    /** From the surface and not the recorded view: its texture is gone once the game has released it. */
    redrawBeneath(): void {
        const system = System.getInstance(), backend = system.services.render.getBackend(), surface = this.lastPresented?.surface;
        if (!surface?.gpuTextureView || this.blendEnabled || !WebGPUBackend.supports(backend)) return;
        const webgpu = backend as WebGPUBackend, device = webgpu.getDevice(), queue = webgpu.getQueue(), canvas = webgpu.getContext()?.getCurrentTexture();
        if (!device || !queue || !canvas) return;
        const encoder = device.createCommandEncoder();
        webgpu.drawTexture(surface.gpuTextureView, canvas.createView(), encoder, true, undefined, undefined,
            EmulatorConfig.getInstance().screenBackgroundColor, undefined,
            primaryPresentGeometry(surface.width, surface.height, canvas.width, canvas.height, system.ddrawContext));
        queue.submit([encoder.finish()]);
    }

    private async captureFromGpu(src: { view: GPUTextureView; width: number; height: number }): Promise<Blob | null> {
        const backend = System.getInstance().services?.render?.getBackend?.() as WebGPUBackend | undefined;
        const device = backend?.getDevice?.();
        const queue = backend?.getQueue?.();
        const format = backend?.getFormat?.();
        if (!device || !queue || !format) return null;

        const { width, height } = src;
        if (!width || !height) return null;

        // Blit through the same present path (post-fx included) into a copyable
        // target — the canvas texture itself is not readable after present.
        const target = device.createTexture({
            size: { width, height, depthOrArrayLayers: 1 },
            format,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        });
        try {
            const encoder = device.createCommandEncoder();
            backend!.drawTexture(src.view, target.createView(), encoder, true, undefined, undefined, undefined, undefined,
                { srcW: width, srcH: height, outW: width, outH: height });
            queue.submit([encoder.finish()]);

            const pixels = new Uint8ClampedArray(width * height * 4);
            const swapRB = format === "bgra8unorm";
            const landed = await readTextureRegion(device, {
                owner: target, texture: target, region: { x: 0, y: 0, width, height },
            }, (mapped, stride) => {
                for (let y = 0; y < height; y++) {
                    let s = y * stride;
                    let d = y * width * 4;
                    for (let x = 0; x < width; x++, s += 4, d += 4) {
                        pixels[d] = mapped[s + (swapRB ? 2 : 0)]!;
                        pixels[d + 1] = mapped[s + 1]!;
                        pixels[d + 2] = mapped[s + (swapRB ? 0 : 2)]!;
                        pixels[d + 3] = 255;
                    }
                }
                return true;
            });
            if (!landed) throw new Error("readback did not land");

            const canvas = new OffscreenCanvas(width, height);
            const ctx = canvas.getContext("2d");
            if (!ctx) return null;
            ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
            return await canvas.convertToBlob({ type: "image/png" });
        } catch (err) {
            Logger.warn(LogCategory.SYSTEM, `DDrawPresenter.captureFrame: GPU readback failed — ${(err as Error).message}`);
            return null;
        } finally {
            releaseReadbackStaging(target);
            target.destroy();
        }
    }

    async present(surface: DirectDrawSurfaceState, _mem: Uint8Array, options: { throttle?: boolean; frameAlreadyMarked?: boolean; flip?: boolean; snapshotTextureView?: GPUTextureView; commit?: boolean; palette?: boolean } = {}): Promise<void> {
        this.presentCallCount++;
        return new Promise<void>((resolve, reject) => {
            if (this.pendingSurface || this.pendingResolvers.length > 0) {
                const supersededResolvers = this.pendingResolvers.splice(0);
                for (const resolver of supersededResolvers) {
                    resolver.resolve();
                }
            }

            const supersededFlip = this.pendingSurface !== null && this.pendingOptions?.flip === true;
            const keepCommit = options.palette === true && this.pendingSurface === surface && this.pendingCommit !== null;
            this.pendingSurface = surface;
            this.pendingOptions = supersededFlip && !options.flip ? { ...options, flip: true } : options;
            this.pendingCommit = options.commit === true && !this.pendingOptions.flip && options.throttle === true
                ? this.copyCommittedPixels(surface)
                : keepCommit && !this.pendingOptions.flip ? this.pendingCommit : null;
            this.pendingResolvers.push({ resolve, reject });
            if (this.pendingOptions.flip) {
                this.releaseRefreshLatch();
                void this.pumpLoop();
            } else {
                this.schedulePump(options.throttle === true);
            }
        });
    }

    /**
     * The primary is scanout, so its image reaches the screen once per refresh:
     * - Flip draws at once; a Flip superseded while a draw is in flight stays a Flip.
     * - An explicit present (throttle off) draws when the current guest slice returns, so
     *   presents within one slice collapse into one draw.
     * - An implicit present from Unlock, Blt or BltFast draws the pixels copied at that call,
     *   so a guest that keeps writing the front outside any lock is not sampled mid-pass.
     */
    private schedulePump(implicit: boolean): void {
        if (!implicit) {
            this.releaseRefreshLatch();
            if (this.pumpQueued) return;
            this.pumpQueued = true;
            queueMicrotask(() => {
                this.pumpQueued = false;
                void this.pumpLoop();
            });
            return;
        }
        if (this.pumpQueued) return;
        if (this.latchedSince < 0) this.latchedSince = this.presentClock.now();
        if (!this.refreshUnregister) this.refreshUnregister = this.presentClock.onRefresh(() => this.onRefresh());
        this.armBackstop();
    }

    private implicitReady(now: number): boolean {
        const locked = (this.pendingSurface as { activeLeaseId?: number } | null)?.activeLeaseId !== undefined;
        if (!locked || this.pendingCommit !== null) { this.lockedSince = -1; return true; }
        if (this.lockedSince < 0) this.lockedSince = this.latchedSince;
        return now - this.lockedSince >= LOCK_HOLD_MAX_MS;
    }

    hasPendingCommit(surface: DirectDrawSurfaceState): boolean {
        return this.pendingSurface === surface && this.pendingCommit !== null;
    }

    private onRefresh(): void {
        if (!this.pendingIsImplicit()) {
            this.releaseRefreshLatch();
            return;
        }
        if (this.pumpRunning || !this.implicitReady(this.presentClock.now())) return;
        this.releaseRefreshLatch();
        void this.pumpLoop();
    }

    private armBackstop(): void {
        if (this.backstopCancel) return;
        this.backstopCancel = this.presentClock.setTimer(() => {
            this.backstopCancel = null;
            if (!this.pendingIsImplicit()) return;
            if (this.implicitReady(this.presentClock.now())) {
                this.releaseRefreshLatch();
                void this.pumpLoop();
            } else {
                this.armBackstop();
            }
        }, REFRESH_BACKSTOP_MS);
    }

    /**
     * An implicit present from Unlock, Blt or BltFast of the primary is a commit point: the
     * guest has handed the surface back, and its pixels are what the screen shows until the
     * next commit. The latch draws at the next refresh, so it keeps a copy of them; a guest
     * that keeps writing the front outside any lock (a cached pointer after Flip) would
     * otherwise be sampled half-way through at the refresh. Only a surface whose pixels the
     * draw uploads from guest memory is copied, into one of two reused buffers: the one a
     * draw is reading and the one the pending frame holds. A buffer can be longer than the
     * surface; the pixels start at offset 0.
     */
    private copyCommittedPixels(surface: DirectDrawSurfaceState): Uint8Array | null {
        if (!isRenderSurface(surface) || !surface.gpuDirty || !surface.surfacePtr) return null;
        const bytes = surface.pitch * surface.height;
        const mem = this.process.getCurrentMemory();
        const start = surface.surfacePtr >>> 0;
        if (bytes <= 0 || start + bytes > mem.length) return null;
        const slot = this.commitBuffers[0] !== null && this.commitBuffers[0] === this.commitInFlight ? 1 : 0;
        let buf = this.commitBuffers[slot];
        if (!buf || buf.length < bytes) {
            buf = new Uint8Array(bytes);
            this.commitBuffers[slot] = buf;
        }
        buf.set(mem.subarray(start, start + bytes));
        return buf;
    }

    private pendingIsImplicit(): boolean {
        return this.pendingSurface !== null && this.pendingOptions?.throttle === true && !this.pendingOptions.flip;
    }

    private releaseRefreshLatch(): void {
        this.latchedSince = -1;
        this.refreshUnregister?.();
        this.refreshUnregister = null;
        this.backstopCancel?.();
        this.backstopCancel = null;
    }

    private async pumpLoop(): Promise<void> {
        if (this.pumpRunning) return;
        this.pumpRunning = true;
        try {
            while (true) {
                const frame = this.dequeuePendingFrame();
                if (!frame) break;
                const { surface, options, resolvers, commit } = frame;

                this.commitInFlight = commit;
                try {
                    await this.drawFrame(surface, options, commit);
                    for (const resolver of resolvers) resolver.resolve();
                } catch (err) {
                    for (const resolver of resolvers) resolver.reject(err);
                    throw err;
                } finally {
                    this.commitInFlight = null;
                }
            }
        } finally {
            this.pumpRunning = false;
            if (this.pendingSurface) {
                if (this.pendingOptions?.flip) void this.pumpLoop();
                else this.schedulePump(this.pendingOptions?.throttle === true);
            }
        }
    }

    private dequeuePendingFrame() {
        if (!this.pendingSurface) return null;
        const surface = this.pendingSurface;
        const options = this.pendingOptions;
        const commit = this.pendingCommit;
        const resolvers = this.pendingResolvers.splice(0);
        this.pendingSurface = null;
        this.pendingOptions = null;
        this.pendingCommit = null;
        return { surface, options, resolvers, commit };
    }

    private async drawFrame(surface: DirectDrawSurfaceState, options?: { throttle?: boolean; frameAlreadyMarked?: boolean; snapshotTextureView?: GPUTextureView } | null, commit: Uint8Array | null = null): Promise<void> {
        let mem = this.process.getCurrentMemory();
        profiler.start("present");
        const presentStart = frameProfiler.startTimer();
        let didPresent = false;
        // PRESENT-DIAG: phase timing to locate present stalls (>50ms).
        const _pdStart = performance.now();
        let _pdFlushAll = 0, _pdFlush = 0, _pdGetTex = 0, _pdDrawSubmit = 0;
        try {
            const now = performance.now();
            const prevPresentTime = this.lastPresentTime;

            // Check for early returns (no throttle – we're not presenting)
            if (!surface.surfacePtr || surface.width <= 0 || surface.height <= 0) {
                this.presentEarlyReturns++;
                if (now - this.lastPresentLog >= 1000) {
                    Logger.verbose(
                        LogCategory.SYSTEM,
                        `DDrawPresenter.present: calls=${this.presentCallCount} earlyReturns=${this.presentEarlyReturns} (invalid surface: ptr=${surface.surfacePtr} w=${surface.width} h=${surface.height}) frames=${this.counters.frames}`
                    );
                    this.lastPresentLog = now;
                    this.presentCallCount = 0;
                    this.presentEarlyReturns = 0;
                }
                return;
            }

            const system = System.getInstance();
            const backend = system.services.render.getBackend();

            // Exclusive-fullscreen screen ownership (real Windows): in DDSCL_EXCLUSIVE|
            // FULLSCREEN, DirectDraw owns the screen and GDI windows are NOT visible —
            // EXCEPT live native modal dialogs over a primary GDI still paints into
            // (TS "Select Campaign", BOD Setup). Only their rects are composited, never
            // the whole overlay, so stale pre-dialog/menu GDI cannot cover the game.
            // getOverlayCompositePlan owns the decision (see dialogOverlayComposites).
            const plan = getOverlayCompositePlan(this);
            const dialogRects = plan.mode === 'rects' ? plan.rects : null;
            const overlay = plan.mode === 'none' ? null : system.gdiContext.getOverlayCanvas();

            this.ensureCanvas(surface.width, surface.height);
            if (!this.ctx || !this.canvas) {
                this.presentEarlyReturns++;
                if (now - this.lastPresentLog >= 1000) {
                    Logger.log(
                        LogCategory.SYSTEM,
                        `DDrawPresenter.present: calls=${this.presentCallCount} earlyReturns=${this.presentEarlyReturns} (no ctx/canvas: ctx=${!!this.ctx} canvas=${!!this.canvas}) frames=${this.counters.frames}`
                    );
                    this.lastPresentLog = now;
                    this.presentCallCount = 0;
                    this.presentEarlyReturns = 0;
                }
                return;
            }

            let presentTextureView = options?.snapshotTextureView ?? surface.gpuTextureView;
            // [DIAG] Log present attempts for black screen debugging
            if (this.counters.frames < 10 || this.counters.frames % 50 === 0) {
                Logger.log(LogCategory.DDRAW,
                    `DDrawPresenter.drawFrame: frame=${this.counters.frames} surface=0x${surface.surfacePtr.toString(16)} ` +
                    `${surface.width}x${surface.height} bpp=${surface.format.bpp} gpuDirty=${isRenderSurface(surface) ? (surface as any).gpuDirty : '?'} ` +
                    `gpuTex=${!!surface.gpuTexture} gpuTexView=${!!surface.gpuTextureView} backend=${backend?.kind ?? 'none'}`);
            }
            if (WebGPUBackend.supports(backend)) {
                const webgpu = backend as WebGPUBackend;
                const device = webgpu.getDevice();
                const queue = webgpu.getQueue();
                const gpuContext = webgpu.getContext();
                if (!device || !queue || !gpuContext) {
                    Logger.warn(LogCategory.DDRAW,
                        `DDrawPresenter.drawFrame: WebGPU path SKIPPED: device=${!!device} queue=${!!queue} gpuContext=${!!gpuContext}`);
                }
                if (device && queue && gpuContext) {
                    // OPTIMIZATION: GPU-based RGB565→RGBA conversion (Phase 1)
                    // For RGB565 surfaces, use GPU shader instead of CPU conversion (141ms → <1ms!)
                    const isRGB565 = isRenderSurface(surface) &&
                        surface.format.bpp === 16 &&
                        surface.format.rMask === 0xF800 &&
                        surface.format.gMask === 0x07E0 &&
                        surface.format.bMask === 0x001F;

                    // OPTIMIZATION: GPU-based PALETTE8→RGBA conversion (Phase 2)
                    // For 8-bit palettized surfaces, use TextureConverter compute shader (~92ms → <1ms)
                    const isPalette8 = isRenderSurface(surface) &&
                        surface.format.bpp === 8 &&
                        !!(surface.format.flags & 0x20);

                    if (isRGB565) {
                        // Only upload from CPU if GPU needs sync (CPU has newer data).
                        // When Flip copies via GPU blit, GPU already has correct data (gpuDirty=false).
                        // Uploading from CPU would overwrite valid GPU pixels with stale/empty memory.
                        if (surface.gpuDirty) {
                            profiler.start("present:rgb565Upload");
                            this.uploadRGB565SurfaceToGPU(surface, commit ?? mem, device, queue, commit ? 0 : surface.surfacePtr);
                            profiler.end("present:rgb565Upload");
                        }
                    } else if (isPalette8) {
                        if (surface.gpuDirty) {
                            profiler.start("present:palette8Upload");
                            this.uploadPalette8SurfaceToGPU(surface, commit ?? mem, device, queue, commit ? 0 : surface.surfacePtr);
                            profiler.end("present:palette8Upload");
                        }
                    } else if (isRenderSurface(surface) && !surface.gpuTexture && awaitsTextureAfterRestore(surface)) {
                        const ddrawContext = (system.process?.getModule("ddraw") as { context?: DDrawContext } | undefined)?.context;
                        if (ddrawContext && ensureGpuTextureForBlt(surface, ddrawContext, mem, webgpu.getFormat() ?? "bgra8unorm")) {
                            textureCreatedAfterRestore(surface);
                        }
                    } else if (isRenderSurface(surface) && surface.mode === "CPU" && !surface.gpuTexture && !presentTextureView) {
                        const format = webgpu.getFormat() ?? "bgra8unorm";
                        const result = createGPUTexture(device, queue, surface.width, surface.height,
                            GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC |
                            GPUTextureUsage.RENDER_ATTACHMENT, format);
                        if (result) {
                            surface.gpuTexture = result.texture;
                            surface.gpuTextureView = result.view;
                            surface.gpuTextureFormat = format;
                            surface.gpuDirty = true;
                            surface.lastUploadVersion = -1;
                            surface.dirtyRegion = undefined;
                        }
                    }

                    // DEFERRED UPLOAD: Batch upload all dirty surfaces accumulated during frame
                    // This includes primary surface (backbuffer) - avoid duplicate upload below
                    profiler.start("present:deferredUploads");
                    const ddrawModule = system.process?.getModule("ddraw") as any;
                    if (ddrawModule?.context?.deferredUploadManager) {
                        // Mark primary surface as dirty before flush (ensures it's included in batch)
                        const isRenderSurf = isRenderSurface(surface);
                        if (isRenderSurf && surface.gpuDirty && !isRGB565 && !isPalette8) {
                            ddrawModule.context.deferredUploadManager.markDirty(surface);
                        }
                        if (this.counters.frames < 10) Logger.log(LogCategory.DDRAW, `drawFrame: before flushAll frame=${this.counters.frames}`);
                        const _fa = performance.now();
                        await ddrawModule.context.deferredUploadManager.flushAll(queue, mem, commit ? { surface, bytes: commit } : undefined);
                        // Other guest threads may grow WASM memory while the upload awaits.
                        mem = this.process.getCurrentMemory();
                        _pdFlushAll += performance.now() - _fa;
                        if (this.counters.frames < 10) Logger.log(LogCategory.DDRAW, `drawFrame: after flushAll frame=${this.counters.frames}`);
                    }
                    profiler.end("present:deferredUploads");

                    // OPTIMIZATION: Skip redundant upload - primary surface was already uploaded in batch above
                    // Keeping old code commented for reference:
                    // const needsUpload = surfaceSyncManager.needsGPUSync(surface);
                    // if (needsUpload.needed && !skipForGpuOnly) {
                    //     this.uploadSurfaceToGPU(surface, mem, queue);
                    //     markGpuSyncedFromCpu(surface);
                    // }
                    const _fl = performance.now();
                    if (ddrawModule?.context?.executor?.endFrameForPresent) {
                        ddrawModule.context.executor.endFrameForPresent();
                    } else if (ddrawModule?.context?.executor) {
                        ddrawModule.context.executor.flush();
                    }
                    _pdFlush += performance.now() - _fl;

                    // Refresh texture view: uploadRGB565SurfaceToGPU may have recreated
                    // surface.gpuTexture (bgra8unorm → rgba8unorm format change), making
                    // the view captured before the upload stale/destroyed.
                    presentTextureView = surface.gpuTextureView ?? options?.snapshotTextureView ?? presentTextureView;
                    if (!presentTextureView) {
                        Logger.warn(LogCategory.DDRAW,
                            `DDrawPresenter.drawFrame: NO presentTextureView after uploads! surface=0x${surface.surfacePtr.toString(16)} gpuTex=${!!surface.gpuTexture}`);
                        return;
                    }

                    // Phase-blend present (C): the guest Flip only SNAPSHOTS the finished frame into
                    // the interpolator's history; the actual canvas present is done at full refresh by
                    // presentBlend() (per-rAF). notifyPresent is emitted there, so flipCadence then
                    // measures the real ~60 Hz display cadence rather than the guest's sparse flips.
                    if (this.blendEnabled) {
                        if (!this.interpolator) {
                            const fmt = webgpu.getFormat();
                            if (fmt) this.interpolator = new FrameInterpolator(device, queue, fmt);
                        }
                        if (this.interpolator) {
                            this.interpolator.snapshot(presentTextureView, surface.width, surface.height, now);
                            this.lastBlendWidth = surface.width;
                            this.lastBlendHeight = surface.height;
                            this.counters.frames += 1;
                            return;
                        }
                    }

                    const clearColor = EmulatorConfig.getInstance().screenBackgroundColor;
                    const context = system.ddrawContext;
                    const capture = context && ddrawWorkerCaptures.get(context);
                    const remotePresented = capture?.scansOut(surface) &&
                        presentTextureView === surface.gpuTextureView && isDDrawExclusiveFullscreen(context)
                        ? await capture.present(surface, clearColor,
                            (view, encoder) => this.compositeFrameOverlays(webgpu, view, encoder, false))
                        : false;
                    if (!remotePresented) {
                        // Error scopes for first 10 frames to catch silent GPU failures
                        const useErrorScopes = this.counters.frames < 10;
                        if (useErrorScopes) {
                            device.pushErrorScope("out-of-memory");
                            device.pushErrorScope("validation");
                        }

                        const encoder = device.createCommandEncoder();
                        const _gt = performance.now();
                        const canvasTex = gpuContext.getCurrentTexture();
                        _pdGetTex += performance.now() - _gt;
                        const targetView = canvasTex.createView();

                        webgpu.drawTexture(
                            presentTextureView,
                            targetView,
                            encoder,
                            true,
                            undefined,
                            undefined,
                            clearColor,
                            undefined,
                            // Source (guest) + output (canvas) dims → post-fx chain does
                            // integer/aspect scaling + FXAA texel sizing.
                            primaryPresentGeometry(surface.width, surface.height, canvasTex.width, canvasTex.height, system.ddrawContext)
                        );

                        // Composite overlays (video plane → GDI → worker FPS). Shared with presentBlend.
                        this.compositeFrameOverlays(webgpu, targetView, encoder, false);

                        const submitStart = frameProfiler.startTimer();
                        const _ds = performance.now();
                        queue.submit([encoder.finish()]);
                        _pdDrawSubmit += performance.now() - _ds;
                        frameProfiler.endTimer("gpu", submitStart);

                        // Pop error scopes and log any GPU errors
                        if (useErrorScopes) {
                            const frameNum = this.counters.frames;
                            device.popErrorScope().then(err => {
                                if (!err) return;
                                recordGpuError("scope", "ddrawPresent.validation", err.message);
                                Logger.error(LogCategory.DDRAW, `[PRESENT] Validation error frame=${frameNum}: ${err.message}`);
                            });
                            device.popErrorScope().then(err => {
                                if (!err) return;
                                recordGpuError("scope", "ddrawPresent.oom", err.message);
                                Logger.error(LogCategory.DDRAW, `[PRESENT] OOM error frame=${frameNum}: ${err.message}`);
                            });
                        }
                    }
                    this.lastPresented = { view: presentTextureView, width: surface.width, height: surface.height, surface };

                    // Flush pending GPU resource destruction at end of frame
                    // WebGPU queue.submit() only sends commands but doesn't guarantee completion.
                    // We destroy textures here (after frame presentation) to ensure GPU has finished reading them.
                    // This is safer than destroying in executor.flush() which may be called multiple times per frame.
                    if (system.gpuResourceManager) {
                        system.gpuResourceManager.flushPendingDestruction();
                    }

                    if (system.services.render.getActive() !== this) {
                        system.services.render.setActive(this);
                    }
                    this.counters.frames += 1;
                    // [DIAG] Log first few successful presents
                    if (this.counters.frames <= 10) {
                        Logger.log(LogCategory.DDRAW,
                            `DDrawPresenter.drawFrame: GPU SUBMIT OK frame=${this.counters.frames} texView=${!!presentTextureView} ` +
                            `surface=0x${surface.surfacePtr.toString(16)} gpuFmt=${surface.gpuTextureFormat ?? 'unknown'}`);
                    }
                    system.services.render.notifyPresent("ddraw");
                    didPresent = true;

                    // Inter-present interval. The clock is stamped HERE, not at entry:
                    // drawFrame has several early returns that present nothing, and resetting
                    // it there shortens the next interval and over-reports fps.
                    if (prevPresentTime > 0) {
                        statsOverlay.updateMetrics(now - prevPresentTime);
                    }
                    this.lastPresentTime = now;

                    // Frame capture: finalize captured draw calls
                    frameCaptureOnFrameEnd();

                    // Update frame snapshot for debug panel
                    const ddraw = system.process?.getModule("ddraw") as any;
                    if (ddraw?.updateFrameSnapshotOnPresent) {
                        ddraw.updateFrameSnapshotOnPresent(surface);
                    }

                    // Throttled diagnostic logging (1 second)
                    const threadId = system.scheduler?.getCurrentThreadId?.() ?? 0;
                    if (now - this.lastPresentLog >= 1000) {
                        Logger.verbose(
                            LogCategory.SYSTEM,
                            `[TID=${threadId}] DDrawPresenter.present: calls=${this.presentCallCount} earlyReturns=${this.presentEarlyReturns} (GPU path) frames=${this.counters.frames}`
                        );
                        this.lastPresentLog = now;
                        this.presentCallCount = 0;
                        this.presentEarlyReturns = 0;
                    }
                    return; // GPU path complete
                } else {
                    // GPU path requested but not available - fallback to 2D (not an early return, continues below)
                    // Log fallback but don't count as early return since execution continues
                    if (now - this.lastPresentLog >= 1000) {
                        Logger.verbose(
                            LogCategory.SYSTEM,
                            `DDrawPresenter.present: calls=${this.presentCallCount} earlyReturns=${this.presentEarlyReturns} (GPU unavailable, falling back to 2D: device=${!!device} queue=${!!queue} context=${!!gpuContext}) frames=${this.counters.frames}`
                        );
                        this.lastPresentLog = now;
                        this.presentCallCount = 0;
                        this.presentEarlyReturns = 0;
                    }
                    // Continue to 2D path below
                }
            }

            const imageData = this.surfaceToImageData(surface, mem, commit);
            this.ctx.putImageData(imageData, 0, 0);

            // Asked HERE, not at the top of present(): the GPU path returns long before this
            // and asks for itself, and a plan taken for a composite that never happens counts
            // a frame the plane did not actually cover.
            const videoPlan = getVideoPlanePlan();
            if (videoPlan.onScreen) {
                // The video plane covers the screen, same as on the GPU path — drawn 1:1 it
                // would sit in a corner whenever the movie is smaller than the mode.
                this.ctx.drawImage(videoPlan.canvas!, 0, 0, this.canvas!.width, this.canvas!.height);
                notifyVideoPlaneComposited(videoPlan);
            }

            if (overlay) {
                // The overlay plane is guest-space and the scratch is the surface, so both
                // branches place it the same way: scaled from plane space into the scratch.
                const ox = this.canvas!.width / Math.max(1, overlay.width);
                const oy = this.canvas!.height / Math.max(1, overlay.height);
                if (dialogRects?.length) {
                    // Flip chain owns the screen: composite only live dialog rects.
                    for (const r of dialogRects) {
                        if (r.w > 0 && r.h > 0) {
                            this.ctx.drawImage(overlay, r.x, r.y, r.w, r.h,
                                r.x * ox, r.y * oy, r.w * ox, r.h * oy);
                        }
                    }
                } else {
                    this.ctx.drawImage(overlay, 0, 0, this.canvas!.width, this.canvas!.height);
                }
                if (system.gdiContext.isOverlayDirty()) {
                    system.gdiContext.clearOverlayDirty();
                }
            }

            if (backend) {
                backend.composite(this.canvas);
            } else if (this.process.canvas) {
                const screenCtx = this.process.canvas.getContext("2d");
                if (screenCtx) {
                    // No WebGPU: this 2D path is the present, so it owes the same stretch the
                    // GPU one does — the canvas is host-sized and the scratch is guest-sized.
                    screenCtx.drawImage(
                        this.canvas, 0, 0, this.process.canvas.width, this.process.canvas.height);
                }
            }

            if (system.services.render.getActive() !== this) {
                system.services.render.setActive(this);
            }

            this.counters.frames += 1;
            system.services.render.notifyPresent("ddraw");
            didPresent = true;

            // Frame capture: finalize captured draw calls
            frameCaptureOnFrameEnd();

            // Update frame snapshot for debug panel
            const ddraw = system.process?.getModule("ddraw") as any;
            if (ddraw?.updateFrameSnapshotOnPresent) {
                ddraw.updateFrameSnapshotOnPresent(surface);
            }

            // Throttled diagnostic logging (1 second) for 2D path
            if (now - this.lastPresentLog >= 1000) {
                Logger.verbose(
                    LogCategory.SYSTEM,
                    `DDrawPresenter.present: calls=${this.presentCallCount} earlyReturns=${this.presentEarlyReturns} (2D path) frames=${this.counters.frames}`
                );
                this.lastPresentLog = now;
                this.presentCallCount = 0;
                this.presentEarlyReturns = 0;
            }
        } finally {
            const _pdTot = performance.now() - _pdStart;
            if (_pdTot > 50) {
                Logger.log(LogCategory.DDRAW,
                    `PRESENT-DIAG SLOW drawFrame total=${_pdTot.toFixed(1)}ms flushAll=${_pdFlushAll.toFixed(1)} flush/endFrame=${_pdFlush.toFixed(1)} getCurrentTexture=${_pdGetTex.toFixed(1)} submit=${_pdDrawSubmit.toFixed(1)} blend=${this.blendEnabled} present=${didPresent}`);
            }
            profiler.end("present");
            frameProfiler.endTimer("present", presentStart);

            // Mark frame if not already marked by caller (e.g., Flip marks synchronously)
            // This ensures 2D DDraw games that don't use Flip (FlipToGDISurface, ReleaseDC, direct Blt)
            // still get frame profiling
            if (didPresent && !options?.frameAlreadyMarked) {
                frameProfiler.markFrame("ddraw_present");
            }

            // Release frame slot for FramePacer
            framePacer.releaseFrameSlot();
        }
    }

    /**
     * Composite the per-frame overlays (video plane → GDI → worker FPS) onto an already-drawn
     * target view. Recomputes overlay sources/visibility internally so it can be called from both
     * the normal present (drawFrame) and the per-rAF phase-blend present (presentBlend).
     */
    private compositeFrameOverlays(
        webgpu: WebGPUBackend,
        targetView: GPUTextureView,
        encoder: GPUCommandEncoder,
        wholePlane: boolean,
    ): void {
        const system = System.getInstance();
        const videoPlan = getVideoPlanePlan();
        const plan = getOverlayCompositePlan(this);
        const dialogRects = plan.mode === 'rects' ? plan.rects : null;
        const overlay = plan.mode === 'none' ? null : system.gdiContext.getOverlayCanvas();

        // 1. Video overlay plane (fallback sink).
        if (videoPlan.onScreen) {
            webgpu.blit(videoPlan.canvas!, targetView, encoder, wholePlane);
            notifyVideoPlaneComposited(videoPlan);
        }

        // 2. GDI overlay on top (whole overlay, or only live dialog rects when the flip chain owns screen).
        if (overlay && system.gdiContext.hasOverlayContent()) {
            if (dialogRects?.length) {
                webgpu.blitRects(overlay, targetView, encoder, dialogRects, wholePlane);
            } else {
                webgpu.blit(overlay, targetView, encoder, wholePlane);
            }
            if (system.gdiContext.isOverlayDirty()) {
                system.gdiContext.clearOverlayDirty();
            }
        }

        // 3. Stats overlay (worker-side FPS display).
        if (statsOverlay.isEnabled()) {
            const statsCanvas = statsOverlay.getCanvas();
            if (statsCanvas) {
                if (statsOverlay.isDirty()) {
                    webgpu.updateStatsTexture(statsCanvas);
                    statsOverlay.clearDirty();
                }
                webgpu.renderStatsOverlay(targetView, encoder);
            }
        }
    }

    /**
     * Per-rAF phase-blend present (present mode "blend", C). Draws the interpolated frame
     * (crossfade of the two newest guest snapshots by sub-frame phase) to the canvas at the
     * display's full refresh, then composites overlays. No-op until a frame has been snapshotted.
     * Registered as a framePacer onFrame callback while blend mode is enabled.
     */
    private presentBlend(): void {
        if (!this.blendEnabled || !this.interpolator || !this.interpolator.hasFrame()) return;
        const system = System.getInstance();
        const backend = system.services.render.getBackend();
        if (!WebGPUBackend.supports(backend)) return;
        const webgpu = backend as WebGPUBackend;
        const device = webgpu.getDevice();
        const queue = webgpu.getQueue();
        const gpuContext = webgpu.getContext();
        if (!device || !queue || !gpuContext) return;

        const now = performance.now();
        const encoder = device.createCommandEncoder();
        let targetView: GPUTextureView;
        try {
            targetView = gpuContext.getCurrentTexture().createView();
        } catch {
            return; // canvas not configured / lost this frame
        }

        const clearColor = EmulatorConfig.getInstance().screenBackgroundColor;
        this.interpolator.present(targetView, encoder, now, clearColor);
        // The interpolated frame is drawn uncropped, so its overlays are not cropped to the view either.
        this.compositeFrameOverlays(webgpu, targetView, encoder, true);
        queue.submit([encoder.finish()]);

        if (system.gpuResourceManager) {
            system.gpuResourceManager.flushPendingDestruction();
        }
        if (system.services.render.getActive() !== this) {
            system.services.render.setActive(this);
        }
        system.services.render.notifyPresent("ddraw");
    }

    private ensureCanvas(width: number, height: number): void {
        if (!this.canvas || this.canvas.width !== width || this.canvas.height !== height) {
            this.canvas = new OffscreenCanvas(width, height);
            this.ctx = this.canvas.getContext("2d");
        }
    }

    private uploadSurfaceToGPU(surface: DirectDrawSurfaceState, mem: Uint8Array, queue: GPUQueue): void {
        if (!surface.gpuTexture) return;

        const { width, height, pitch, format, surfacePtr } = surface;
        const bytesPerPixel = Math.max(1, format.bpp >> 3);
        // Use stored pitch only if >= computed (allows row padding, rejects invalid)
        const computedPitch = width * bytesPerPixel;
        const effectivePitch = (pitch && pitch >= computedPitch) ? pitch : computedPitch;

        // For bitmap textures loaded from BMP files, rgbaScratch contains fresh RGBA data
        // from parseBMPPixels. Use it directly instead of converting from surface memory
        // (which would lose precision and potentially swap colors incorrectly).
        const isTexture = (surface.caps & DDSCAPS_TEXTURE) !== 0;
        const expectedSize = width * height * 4;
        // For bitmap textures, rgbaScratch contains fresh RGBA data from parseBMPPixels.
        // Use it directly even if authority='cpu' (setAuthorityCpu is called after setting rgbaScratch).
        const hasFreshRGBA = isTexture &&
            surface.rgbaScratch !== undefined &&
            surface.rgbaScratch.length === expectedSize;

        let rgbaData: Uint8Array;
        if (hasFreshRGBA && surface.rgbaScratch) {
            // Use rgbaScratch directly for bitmap textures (already in RGBA format)
            rgbaData = surface.rgbaScratch;
        } else {
            // Convert from surface memory (for surfaces modified by game or without rgbaScratch)
            const palette = resolvePalette(surface);
            rgbaData = decodeSurfaceFormatToRgba8(mem, surfacePtr, width, height, effectivePitch, format, surface.rgbaScratch, surface.srcColorKey, palette);
        }
        surface.rgbaScratch = rgbaData;

        // Format conversion (RGBA/BGRA) is handled at upload time in uploadToGPUTexture

        const unpaddedBPR = width * 4;
        const alignedBPR = (unpaddedBPR + 255) & ~255;
        const needsPadding = alignedBPR !== unpaddedBPR && height > 1;
        let padScratch: Uint8Array | undefined;
        if (needsPadding) {
            const required = alignedBPR * height;
            if (!surface.rgbaPaddedScratch || surface.rgbaPaddedScratch.length !== required) {
                surface.rgbaPaddedScratch = new Uint8Array(required);
            }
            padScratch = surface.rgbaPaddedScratch;
        }
        uploadToGPUTexture(
            queue,
            surface.gpuTexture,
            rgbaData,
            width,
            height,
            padScratch,
            surface.gpuTextureFormat ?? "rgba8unorm"
        );
    }

    private surfaceToImageData(surface: DirectDrawSurfaceState, mem: Uint8Array, commit: Uint8Array | null = null): ImageData {
        const { width, height, pitch, format, surfacePtr } = surface;
        // Use stored pitch only if >= computed (allows row padding, rejects invalid)
        const computedPitch = getSurfaceFormatLayout(format, width, height).pitch;
        const effectivePitch = (pitch && pitch >= computedPitch) ? pitch : computedPitch;
        const fromCommit = commit !== null && effectivePitch * height <= commit.length;

        const palette = resolvePalette(surface);
        const rgbaData = decodeSurfaceFormatToRgba8(fromCommit ? commit : mem, fromCommit ? 0 : surfacePtr, width, height, effectivePitch, format, surface.rgbaScratch, surface.srcColorKey, palette);
        surface.rgbaScratch = rgbaData;

        return new ImageData(new Uint8ClampedArray(rgbaData), width, height);
    }

    /**
     * GPU-accelerated PALETTE8 upload (Phase 2 optimization)
     * Uses TextureConverter compute shader for palette→RGBA lookup on GPU
     * Performance: ~92ms → <1ms for 800×600 surface
     */
    private uploadPalette8SurfaceToGPU(
        surface: DirectDrawSurfaceState,
        mem: Uint8Array,
        device: GPUDevice,
        queue: GPUQueue,
        surfacePtr: number,
    ): void {
        const { width, height, pitch, format } = surface;

        // Ensure RGBA target texture exists
        const needsRecreate = !surface.gpuTexture ||
            surface.gpuTexture.width !== width ||
            surface.gpuTexture.height !== height ||
            surface.gpuTextureFormat !== "rgba8unorm";

        // Get executor early (needed for cache invalidation if texture is recreated)
        const system = System.getInstance();
        const ddrawModule = system.process?.getModule("ddraw") as any;
        const executor = ddrawModule?.context?.executor;

        if (needsRecreate) {
            // Invalidate executor caches BEFORE destroying old texture
            // flushBatch inside invalidateSurfaceCache may emit draw commands that reference
            // the old texture — must happen while texture is still valid
            if (executor?.invalidateSurfaceCache) {
                executor.invalidateSurfaceCache(surface);
            }

            if (surface.gpuTexture) {
                // Use deferred destruction to avoid "Destroyed texture used in submit"
                if (system.gpuResourceManager) {
                    system.gpuResourceManager.enqueueForDestruction(surface.gpuTexture);
                } else {
                    retireDDrawBacking(surface.gpuTexture);
                    surface.gpuTexture.destroy();
                }
            }

            // Keep COPY_SRC: this REPLACES a render target created with it (directdraw.ts
            // CreateSurface), and the rest of the system may still copy out of the surface
            // (present-path readback, GetDIBits, dumpSurface). Dropping a usage flag while
            // swapping the texture silently downgrades the surface.
            const result = createGPUTexture(device, queue, width, height,
                GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
                "rgba8unorm");
            if (!result) {
                Logger.error(LogCategory.DDRAW, "Failed to create RGBA texture for PALETTE8");
                return;
            }

            surface.gpuTexture = result.texture;
            surface.gpuTextureView = result.view;
            surface.gpuTextureFormat = "rgba8unorm";
            Logger.log(LogCategory.DDRAW, `Created RGBA texture for PALETTE8: ${width}×${height}`);
        }
        if (!executor?.getTextureConverter) {
            Logger.error(LogCategory.DDRAW, "PALETTE8 GPU path: no TextureConverter available");
            return;
        }

        if (device.limits?.maxStorageBufferBindingSize === 0) {
            executor.flush();
            const pixels = decodeSurfaceFormatToRgba8(mem, surfacePtr, width, height, pitch, format,
                surface.rgbaScratch, surface.srcColorKey, resolvePalette(surface));
            surface.rgbaScratch = pixels;
            uploadToGPUTexture(queue, surface.gpuTexture!, pixels, width, height, undefined, "rgba8unorm");
            if (isRenderSurface(surface)) {
                surface.gpuDirty = false;
                surface.lastUploadVersion = surface.version;
            }
            return;
        }
        const textureConverter = executor.getTextureConverter();
        const palette = resolvePalette(surface);
        if (!palette) {
            Logger.error(LogCategory.DDRAW, "PALETTE8 GPU path: no palette available");
            return;
        }

        // The converter is shared with the executor. Submit its pending commands before
        // retiring conversion buffers after this presenter's separate upload submission.
        executor.flush();
        const encoder = device.createCommandEncoder();
        textureConverter.convertToTexture(
            encoder,
            mem,
            surfacePtr,
            width,
            height,
            pitch,
            format,
            surface.gpuTexture!,
            surface.srcColorKey,
            "rgba8unorm",
            palette
        );
        try {
            queue.submit([encoder.finish()]);
        } finally {
            textureConverter.destroyPendingAfterSubmit();
        }

        // Mark as uploaded
        if (isRenderSurface(surface)) {
            surface.gpuDirty = false;
            surface.lastUploadVersion = surface.version;
        }

        Logger.verbose(LogCategory.DDRAW,
            `GPU PALETTE8 upload: ${width}×${height} (${(width * height / 1024).toFixed(1)}KB)`
        );
    }

    /**
     * GPU-accelerated RGB565 upload (Phase 1 optimization)
     * Uploads RGB565 directly as r16uint, converts to RGBA using GPU shader
     * Performance: 141ms → <1ms for 800×600 surface (140× speedup!)
     */
    private uploadRGB565SurfaceToGPU(
        surface: DirectDrawSurfaceState,
        mem: Uint8Array,
        device: GPUDevice,
        queue: GPUQueue,
        surfacePtr: number,
    ): void {
        const { width, height, pitch } = surface;

        // Get executor early (needed for cache invalidation if texture is recreated)
        const system = System.getInstance();
        const ddrawModule = system.process?.getModule("ddraw") as any;
        const executor = ddrawModule?.context?.executor;

        // Create r16uint source texture (RGB565 format)
        if (!surface.gpuTextureRGB565 ||
            surface.gpuTextureRGB565.width !== width ||
            surface.gpuTextureRGB565.height !== height) {

            if (surface.gpuTextureRGB565) {
                surface.gpuTextureRGB565.destroy();
            }

            const result = createRGB565Texture(device, width, height);
            if (!result) {
                Logger.error(LogCategory.DDRAW, "Failed to create RGB565 texture, falling back to CPU path");
                return;
            }

            surface.gpuTextureRGB565 = result.texture;
            surface.gpuTextureRGB565View = result.view;
            Logger.log(LogCategory.DDRAW, `Created RGB565 texture: ${width}×${height}`);
        }

        // Create RGBA target texture if needed
        // Must be rgba8unorm format (not bgra8unorm!) for RGB565 pipeline
        const needsRecreate = !surface.gpuTexture ||
            surface.gpuTexture.width !== width ||
            surface.gpuTexture.height !== height ||
            surface.gpuTextureFormat !== "rgba8unorm";

        if (needsRecreate) {
            // Invalidate executor caches BEFORE destroying old texture
            // flushBatch inside invalidateSurfaceCache may emit draw commands that reference
            // the old texture — must happen while texture is still valid
            if (executor?.invalidateSurfaceCache) {
                executor.invalidateSurfaceCache(surface);
            }

            if (surface.gpuTexture) {
                Logger.verbose(LogCategory.DDRAW,
                    `Destroying old texture: format=${surface.gpuTextureFormat} (need rgba8unorm for RGB565)`);
                // Use deferred destruction to avoid "Destroyed texture used in submit"
                if (system.gpuResourceManager) {
                    system.gpuResourceManager.enqueueForDestruction(surface.gpuTexture);
                } else {
                    retireDDrawBacking(surface.gpuTexture);
                    surface.gpuTexture.destroy();
                }
            }

            // Keep COPY_SRC — see the PALETTE8 path above.
            const result = createGPUTexture(device, queue, width, height,
                GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT,
                "rgba8unorm");
            if (!result) {
                Logger.error(LogCategory.DDRAW, "Failed to create RGBA texture");
                return;
            }

            surface.gpuTexture = result.texture;
            surface.gpuTextureView = result.view;
            surface.gpuTextureFormat = "rgba8unorm";
            Logger.log(LogCategory.DDRAW, `Created RGBA texture: ${width}×${height} format=rgba8unorm`);
        }

        // Upload RGB565 data (no CPU conversion!)
        profiler.start("present:rgb565Upload:writeTexture");
        uploadRGB565ToGPU(queue, surface.gpuTextureRGB565, mem, surfacePtr, width, height, pitch);
        profiler.end("present:rgb565Upload:writeTexture");

        // Convert RGB565→RGBA using GPU shader
        profiler.start("present:rgb565Upload:gpuConvert");
        const backend = system.services.render.getBackend();
        if (WebGPUBackend.supports(backend)) {
            const webgpu = backend as WebGPUBackend;
            const encoder = device.createCommandEncoder();

            if (surface.gpuTextureRGB565View && surface.gpuTextureView) {
                webgpu.convertRGB565ToRGBA(
                    surface.gpuTextureRGB565View,
                    surface.gpuTextureView,
                    encoder
                );
            }

            // This submit writes the surface texture ahead of the executor's recorded work.
            beforeQueueWrite(surface.gpuTexture);
            queue.submit([encoder.finish()]);
        }
        profiler.end("present:rgb565Upload:gpuConvert");

        // Mark as uploaded
        if (isRenderSurface(surface)) {
            surface.gpuDirty = false;
            surface.lastUploadVersion = surface.version;
        }

        Logger.verbose(LogCategory.DDRAW,
            `⚡ GPU RGB565 upload: ${width}×${height} (${(width * height * 2 / 1024).toFixed(1)}KB)`
        );
    }
}
