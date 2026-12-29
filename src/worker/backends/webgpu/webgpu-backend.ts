import { RenderBackend } from "../../runtime/runtime-services";
import { withGpuTimeout } from "../../../gpu-timeout";
import { Logger, LogCategory } from "../../core/logger";
import { recordGpuError } from "../../core/gpu-error-log";
import { gpuDeviceLifecycle } from "../../core/gpu/gpu-device-lifecycle";
import { EmulatorConfig } from "../../core/emulator-config-manager";
import { PostFxChain } from "./postfx/post-fx-chain";
import { desktopBackground } from "../../runtime/desktop-background";
import { probeD3D9WebGpuCapabilities } from "./shared/capability-probe";
import { setD3D9FloatCapabilityContract } from "./shared/float-format-policy";
import { setD3D9VolumeCapabilityContract } from "./shared/volume-policy";
import { setD3D9MsaaCapabilityContract } from "./d3d9/multisample";
import { setD3D9WebGpuCapabilityLimits } from "./shared/webgpu-capability-limits";
import {
    appendOverlayRectQuads, coversTarget, guestViewOnPlane, overlayDestRect, presentedClientPlacement, publishComputedPresentRect, wholePlaneView,
} from "./shared/present-geometry";

import { instrumentGpuDeviceCensus } from "./shared/gpu-memory-census";
import { pipelineLibrary } from "./shared/pipeline-library";

/** A placement with no area: nothing of the source is drawn. */
const NOTHING: readonly [number, number, number, number] = [0, 0, 0, 0];

/** Backoff between requestDevice attempts while recovering, in ms. The list also fixes how
 *  many attempts there are: a GPU that has not come back by ~4s is gone, and retrying past
 *  that only keeps the guest polling a device that will never arrive. */
const RECREATE_BACKOFF_MS = [0, 100, 250, 500, 1000, 2000];

/** What a colour of four bytes counts in maxColorAttachmentBytesPerSample. */
const COLOR_BYTES_PER_SAMPLE = 8;

/** Reused scratch for the positioned overlay quad (6 verts x [x,y,u,v]). */
const OVERLAY_DEST_SCRATCH = new Float32Array(24);

export class WebGPUBackend implements RenderBackend {
    static supports(backend: RenderBackend | null | undefined): backend is WebGPUBackend {
        return backend?.kind === "webgpu" || backend?.kind === "webgl2";
    }

    private webgl2 = false;
    private renewWebGL2: (() => Promise<GPUDevice>) | null = null;
    get kind(): "webgpu" | "webgl2" { return this.webgl2 ? "webgl2" : "webgpu"; }

    async initializeWebGL2(canvas: OffscreenCanvas, handoff = false): Promise<void> {
        const { createWebGL2Device } = await import("../webgl2/device");
        const { context, device, renew } = await createWebGL2Device(canvas, handoff);
        this.renewWebGL2 = renew;
        this.webgl2 = true;
        this.context = context;
        this.format = "rgba8unorm";
        this.useWebGL2Device(device);
    }

    private useWebGL2Device(device: GPUDevice): void {
        this.adopting = device;
        void device.lost.then((info) => this.handleDeviceLost(device, info));
        this.publishDevice(device);
    }

    private publishDevice(device: GPUDevice): void {
        if (this.adopting !== device) return;
        this.adopting = null;
        this.device = device;
        this.queue = device.queue;
        this.bcSupported = !this.webgl2 && device.features.has("texture-compression-bc");
        this.maxTextureSize = device.limits.maxTextureDimension2D;
        // The WebGL2 device does not tell, and has at least what every WebGPU device has.
        const { maxColorAttachments = 8, maxColorAttachmentBytesPerSample = 32 } = device.limits as Partial<GPUSupportedLimits>;
        this.maxDrawBuffers = Math.min(maxColorAttachments, Math.floor(maxColorAttachmentBytesPerSample / COLOR_BYTES_PER_SAMPLE));
        this.configureContext();
        this.createDeviceResources();
    }

    private device: GPUDevice | null = null;
    private adopting: GPUDevice | null = null;
    private queue: GPUQueue | null = null;
    private context: GPUCanvasContext | null = null;
    private format: GPUTextureFormat | null = null;
    private bcSupported = false;
    /** Edge of the largest texture. Every WebGPU device has the first value; a lost device keeps its own. */
    private maxTextureSize = 8192;
    /** Images that one pass of OpenGL can draw into. */
    private maxDrawBuffers = 4;
    /** Readable copy of the last presented canvas image (see mirrorPresentedFrame). */
    private screenMirror: GPUTexture | null = null;

    // Compositing resources
    private overlayPipeline: GPURenderPipeline | null = null;
    private overlayPipelineOpaque: GPURenderPipeline | null = null;
    private overlayPipelineFormat: GPUTextureFormat | null = null;
    private overlayTexture: GPUTexture | null = null;
    private overlayTextureView: GPUTextureView | null = null;
    private overlaySampler: GPUSampler | null = null;
    private overlayNearestSampler: GPUSampler | null = null;
    private overlayVertexBuffer: GPUBuffer | null = null;
    private overlayBindGroup: GPUBindGroup | null = null;
    /** Positioned quad for an overlay plane that does not cover the whole target. */
    private overlayDestVertexBuffer: GPUBuffer | null = null;
    /** The rect the quad above currently holds — it only moves on a resize/mode change. */
    private overlayDestVertexRect = { x: -1, y: -1, w: -1, h: -1, outW: -1, outH: -1, u0: 0, v0: 0, u1: 1, v1: 1 };
    /** UV rectangle of a cropped screen-plane present, reused. */
    private readonly screenPlaneUv: [number, number, number, number] = [0, 0, 1, 1];
    /** getCanvasSize result, reused: it is read several times per frame. */
    private canvasSize = { width: 0, height: 0 };
    
    // Growable vertex buffer for blitRects (N sub-rect quads per call)
    private rectsVertexBuffer: GPUBuffer | null = null;
    private rectsVertexBufferCapacity = 0;

    // Stats overlay resources (positioned quad at bottom-left)
    private statsTexture: GPUTexture | null = null;
    private statsTextureView: GPUTextureView | null = null;
    private statsBindGroup: GPUBindGroup | null = null;
    private statsVertexBuffer: GPUBuffer | null = null;

    // BindGroup cache for drawTexture to avoid per-frame allocations
    private bindGroupCache = new WeakMap<GPUTextureView, GPUBindGroup>();
    private nearestBindGroupCache = new WeakMap<GPUTextureView, GPUBindGroup>();

    // RGB565 conversion pipeline and resources
    private rgb565Pipeline: GPURenderPipeline | null = null;
    private rgb565BindGroupCache = new WeakMap<GPUTextureView, GPUBindGroup>();

    // Unified present / post-process chain (gamma, user color grade, FXAA, scaling, post-FX).
    // Owns what the old per-backend gamma pipeline used to. Created in initialize().
    private postFx: PostFxChain | null = null;
    private gammaLut: Float32Array | null = null;


    /** Set while a replacement device is being requested — the retry is single-flight. */
    private recreating: Promise<boolean> | null = null;
    /** Set while a harness-forced destroy is in flight, so the loss can be labelled as ours. */
    private forcingLoss = false;

    async initialize(canvas: OffscreenCanvas): Promise<void> {
        if (!navigator.gpu) {
            throw new Error("WebGPU unavailable: navigator.gpu is absent — this browser/worker does not expose the WebGPU API.");
        }
        const device = await this.requestDevice();
        await this.adoptDevice(device);

        this.context = canvas.getContext("webgpu") as GPUCanvasContext | null;
        if (!this.context) {
            throw new Error("WebGPU unavailable: OffscreenCanvas.getContext('webgpu') returned null despite a valid device.");
        }

        this.format = navigator.gpu.getPreferredCanvasFormat();
        this.publishDevice(device);
    }

    /** Replace only the presentation surface: textures, pipelines and guest state survive. */
    attachCanvas(canvas: OffscreenCanvas): void {
        if (this.webgl2) {
            (this.context as GPUCanvasContext & { attach(target: OffscreenCanvas): void }).attach(canvas);
            this.screenMirror?.destroy();
            this.screenMirror = null;
            return;
        }
        const context = canvas.getContext('webgpu') as GPUCanvasContext | null;
        if (!context || !this.device) throw new Error('Cannot attach child display without a WebGPU context/device');
        this.context?.unconfigure();
        this.context = context;
        this.configureContext();
        this.screenMirror?.destroy();
        this.screenMirror = null;
    }

    /** requestAdapter + requestDevice. Throws with the reason a caller can act on. */
    private async requestDevice(): Promise<GPUDevice> {
        const adapter = await withGpuTimeout("requestAdapter()", navigator.gpu.requestAdapter());
        if (!adapter) {
            throw new Error("WebGPU unavailable: requestAdapter() returned no adapter — no usable GPU (hardware acceleration disabled, GPU blocklisted, or VM/Remote Desktop with no GPU).");
        }

        // Request BC (DXT/S3TC) texture compression when the adapter supports it so
        // the D3D9 backend can upload DXT1/3/5 textures as native bc1/2/3-rgba-unorm
        // (hardware-decoded, like a real driver). Universally available on desktop;
        // when absent the D3D9 path falls back to CPU block decode.
        const requiredFeatures: GPUFeatureName[] = [];
        if (adapter.features.has("texture-compression-bc")) {
            requiredFeatures.push("texture-compression-bc");
        }
        // 32-bit float textures are filterable on the SM3 hardware D3D9 games were written
        // against; without this feature WebGPU would only allow a non-filtering sampler for
        // them, which is a different bind-group layout and a different picture. Enabling it
        // keeps r32float/rgba32float on exactly the same sampling path as every other format.
        if (adapter.features.has("float32-filterable")) {
            requiredFeatures.push("float32-filterable");
        }
        if (adapter.features.has("float32-blendable" as GPUFeatureName)) {
            requiredFeatures.push("float32-blendable" as GPUFeatureName);
        }
        // A program can draw into eight images at once. The limit that comes by default is enough for four of RGBA8.
        const bytes = Math.min(adapter.limits.maxColorAttachmentBytesPerSample, 8 * COLOR_BYTES_PER_SAMPLE);
        return await withGpuTimeout("requestDevice()", adapter.requestDevice({ requiredFeatures, requiredLimits: { maxColorAttachmentBytesPerSample: bytes } }));
    }

    /** Take ownership of a device: capabilities and the two error channels. */
    private async adoptDevice(device: GPUDevice): Promise<void> {
        // Byte census for harness `footprint` (estimates; see gpu-memory-census.ts).
        instrumentGpuDeviceCensus(device);
        pipelineLibrary.attach(device);
        this.adopting = device;

        // Capability answers start conservative for every new device.  The
        // asynchronous probe publishes a contract only after the actual
        // texture/upload/readback operations succeed; bind the identity so a
        // late result from a lost device cannot bless its replacement.
        setD3D9MsaaCapabilityContract(null);
        setD3D9FloatCapabilityContract(null);
        setD3D9VolumeCapabilityContract(null);
        setD3D9WebGpuCapabilityLimits({
            maxTextureDimension2D: device.limits.maxTextureDimension2D,
            maxTextureDimension3D: device.limits.maxTextureDimension3D,
        });

        // `lost` resolves once per device and never rejects. Bind the device it belongs to so
        // a late resolution from a PREVIOUS device cannot tear down the current one.
        void device.lost.then((info) => this.handleDeviceLost(device, info));

        // Async validation errors never throw, so this is the only thing standing between a
        // silently dropped draw call and nobody knowing. Counted as well as logged: the log
        // ring is far too short to still hold it by the time a picture looks wrong.
        device.onuncapturederror = (event: GPUUncapturedErrorEvent) => {
            recordGpuError("uncaptured", "device", event.error.message);
            Logger.error(LogCategory.DDRAW,
                `[WEBGPU] Uncaptured error: ${event.error.message}`);
        };

        // Do not expose D3D9 creation/caps entry points until the device-specific
        // contracts have been measured. Before this await the only honest answer
        // is refusal, which would make a title cache a permanently false result.
        await probeD3D9WebGpuCapabilities(device, () => this.adopting === device);
    }

    private configureContext(): void {
        if (!this.context || !this.device || !this.format) return;
        this.context.configure({
            device: this.device,
            format: this.format,
            alphaMode: "opaque",
            // COPY_SRC so the presented frame can be mirrored into a readable texture:
            // once presented, the canvas image belongs to the compositor and is no longer
            // reliably readable (see mirrorPresentedFrame).
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
        });
    }

    ensureCanvasConfigured(): void {
        if (!this.context || !this.device || !this.format) return;
        try {
            this.context.getCurrentTexture();
        } catch (error) {
            if (!(error instanceof DOMException) || error.name !== "InvalidStateError") throw error;
            this.configureContext();
        }
    }

    /** The backend's own eagerly-built resources. Everything else here is lazy. */
    private createDeviceResources(): void {
        if (!this.device || !this.format) return;
        this.postFx = new PostFxChain(this.device, () => EmulatorConfig.getInstance().quality);
        this.postFx.setFormat(this.format);
        this.postFx.updateGammaLut(this.gammaLut);
    }

    /**
     * Every handle this class holds is derived from the device, so on loss they are all
     * dead references. Nulled rather than destroyed — destroy() on a lost device's resource
     * is meaningless, and the getters below recreate lazily from these nulls.
     */
    private dropDeviceResources(): void {
        this.adopting = null;
        this.device = null;
        this.queue = null;
        this.screenMirror = null;
        this.overlayPipeline = null;
        this.overlayPipelineOpaque = null;
        this.overlayPipelineFormat = null;
        this.overlayTexture = null;
        this.overlayTextureView = null;
        this.overlaySampler = null;
        this.overlayNearestSampler = null;
        this.overlayVertexBuffer = null;
        this.overlayBindGroup = null;
        this.overlayDestVertexBuffer = null;
        this.overlayDestVertexRect = { x: -1, y: -1, w: -1, h: -1, outW: -1, outH: -1, u0: 0, v0: 0, u1: 1, v1: 1 };
        this.rectsVertexBuffer = null;
        this.rectsVertexBufferCapacity = 0;
        this.statsTexture = null;
        this.statsTextureView = null;
        this.statsBindGroup = null;
        this.statsVertexBuffer = null;
        this.bindGroupCache = new WeakMap();
        this.nearestBindGroupCache = new WeakMap();
        this.rgb565Pipeline = null;
        this.rgb565BindGroupCache = new WeakMap();
        this.postFx = null;
        setD3D9MsaaCapabilityContract(null);
        setD3D9FloatCapabilityContract(null);
        setD3D9VolumeCapabilityContract(null);
        setD3D9WebGpuCapabilityLimits(null);
    }

    /**
     * The device died. Drop everything derived from it, tell every other cache to do the
     * same, then go get another one.
     *
     * Ordering matters: the invalidation fan-out runs SYNCHRONOUSLY here, before any await,
     * so no stale handle can be used by a frame that starts while we are asking for the
     * replacement.
     */
    private handleDeviceLost(device: GPUDevice, info: GPUDeviceLostInfo): void {
        if (device !== this.device && device !== this.adopting) return; // a previous device, already replaced
        const forced = this.forcingLoss;
        this.forcingLoss = false;

        recordGpuError("deviceLost", "device", `reason=${info.reason} ${info.message}`);
        Logger.error(LogCategory.SYSTEM,
            `[WEBGPU] Device LOST! reason=${info.reason} forced=${forced} message="${info.message}"`);

        this.dropDeviceResources();
        gpuDeviceLifecycle.notifyLost(forced ? "forced" : info.reason, info.message);
        void this.recreateDevice();
    }

    /**
     * Ask for a replacement device and republish it. Single-flight: a second loss while a
     * recreation is in flight joins the one already running rather than racing it.
     */
    private recreateDevice(): Promise<boolean> {
        if (this.recreating) return this.recreating;
        this.recreating = (async () => {
            for (let attempt = 0; attempt < RECREATE_BACKOFF_MS.length; attempt++) {
                const wait = RECREATE_BACKOFF_MS[attempt]!;
                if (wait > 0) await new Promise((r) => setTimeout(r, wait));
                try {
                    let device: GPUDevice;
                    if (this.renewWebGL2) {
                        device = await this.renewWebGL2();
                        this.useWebGL2Device(device);
                    } else {
                        device = await this.requestDevice();
                        await this.adoptDevice(device);
                        // The canvas configuration belongs to the OLD device; a swap chain is not
                        // transferable, so publishing configures it again before getCurrentTexture.
                        this.publishDevice(device);
                    }
                    if (this.device !== device) throw new Error("replacement device was lost too");
                    gpuDeviceLifecycle.notifyRecreated(device);
                    return true;
                } catch (err) {
                    gpuDeviceLifecycle.countFailedAttempt();
                    Logger.warn(LogCategory.SYSTEM,
                        `[WEBGPU] device recreation attempt ${attempt + 1}/${RECREATE_BACKOFF_MS.length} failed: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
            gpuDeviceLifecycle.notifyUnavailable(
                `requestDevice failed ${RECREATE_BACKOFF_MS.length}x — the adapter is gone`);
            return false;
        })().finally(() => { this.recreating = null; });
        return this.recreating;
    }

    /**
     * Lose the device on purpose (harness `gpuLoseDevice`). destroy() resolves `lost` with
     * reason "destroyed" and everything downstream is the code path a real loss takes; the flag
     * only lets the census label the loss as ours instead of the driver's.
     */
    async forceDeviceLoss(): Promise<boolean> {
        const device = this.device;
        if (!device) return false;
        this.forcingLoss = true;
        device.destroy();
        // `lost` resolves a task later, so the caller has to wait for it or it observes the
        // state from BEFORE the loss and reads a successful destroy as "nothing happened".
        // handleDeviceLost is registered on this same promise first, so it has already run
        // (synchronously, through the invalidation fan-out) when this await resumes.
        await device.lost;
        return await this.whenDeviceReady();
    }

    /** True while a device exists. Every GPU path's one question. */
    isDeviceUsable(): boolean {
        return this.device !== null && gpuDeviceLifecycle.isUsable();
    }

    /** Resolves once the in-flight recreation settles; true when a device is live. */
    async whenDeviceReady(): Promise<boolean> {
        if (this.recreating) return await this.recreating;
        return this.device !== null;
    }

    /**
     * Reconfigure the WebGPU canvas context after canvas.width/height change.
     * Setting canvas dimensions resets the OffscreenCanvas drawing surface,
     * which unconfigures the GPUCanvasContext. Without reconfiguration,
     * getCurrentTexture() may return textures that render to a detached
     * swap chain — GPU commands succeed silently but pixels never appear.
     */
    reconfigure(): void {
        if (!this.context || !this.device || !this.format) return;
        this.context.configure({
            device: this.device,
            format: this.format,
            alphaMode: "opaque",
            // COPY_SRC so the presented frame can be mirrored into a readable texture:
            // once presented, the canvas image belongs to the compositor and is no longer
            // reliably readable (see mirrorPresentedFrame).
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
        });
        // Invalidate bind group caches — old texture views are now stale
        this.bindGroupCache = new WeakMap();
        this.nearestBindGroupCache = new WeakMap();
        this.postFx?.invalidate();
    }

    getDevice(): GPUDevice | null {
        return this.device;
    }

    getQueue(): GPUQueue | null {
        return this.queue;
    }

    getContext(): GPUCanvasContext | null {
        return this.context;
    }

    getScreenCanvas(): OffscreenCanvas | null {
        return (this.context?.canvas as OffscreenCanvas | undefined) ?? null;
    }

    /**
     * Copy the frame just submitted to the canvas into a mirror texture we own.
     *
     * A presented WebGPU canvas is NOT reliably readable: once the compositor takes the
     * swap image, createImageBitmap() yields a 0x0 bitmap and convertToBlob() throws
     * "Readback of the source image has failed" — measured on a static GDI screen and on
     * every paused frame. This copy, encoded while the texture is still the current one,
     * is the only exact record of what the user saw. Called from RenderService.notifyPresent
     * (every present path funnels through it) and only while a screenshot consumer has
     * armed it, so a normal run pays nothing.
     */
    mirrorPresentedFrame(): boolean {
        // Returns whether a copy actually happened. The caller stamps the mirror's serial from
        // this: stamping unconditionally makes a stale mirror claim to be the current frame,
        // and `shot()` then hands back the previous frame labelled as the latest.
        const device = this.device, queue = this.queue, ctx = this.context, format = this.format;
        if (!device || !queue || !ctx || !format) return false;
        let tex: GPUTexture;
        try {
            tex = ctx.getCurrentTexture();
        } catch {
            return false; // canvas unconfigured this frame
        }
        if (!tex.width || !tex.height) return false;
        if (!this.screenMirror || this.screenMirror.width !== tex.width || this.screenMirror.height !== tex.height) {
            this.screenMirror?.destroy();
            this.screenMirror = device.createTexture({
                size: { width: tex.width, height: tex.height, depthOrArrayLayers: 1 },
                format,
                usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT,
            });
        }
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToTexture(
            { texture: tex }, { texture: this.screenMirror },
            { width: tex.width, height: tex.height, depthOrArrayLayers: 1 },
        );
        queue.submit([encoder.finish()]);
        return true;
    }

    /** PNG of the mirrored frame (see mirrorPresentedFrame); null until one was mirrored. */
    async captureMirroredFrame(): Promise<Blob | null> {
        const device = this.device, queue = this.queue, mirror = this.screenMirror;
        if (!device || !queue || !mirror) return null;
        const width = mirror.width, height = mirror.height;
        const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
        const readback = device.createBuffer({
            size: bytesPerRow * height,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        try {
            const encoder = device.createCommandEncoder();
            encoder.copyTextureToBuffer(
                { texture: mirror }, { buffer: readback, bytesPerRow },
                { width, height, depthOrArrayLayers: 1 },
            );
            queue.submit([encoder.finish()]);
            await queue.onSubmittedWorkDone();
            await readback.mapAsync(GPUMapMode.READ);
            const mapped = new Uint8Array(readback.getMappedRange());
            const pixels = new Uint8ClampedArray(width * height * 4);
            const swapRB = this.format === "bgra8unorm";
            for (let y = 0; y < height; y++) {
                let s = y * bytesPerRow, d = y * width * 4;
                for (let x = 0; x < width; x++, s += 4, d += 4) {
                    pixels[d] = mapped[s + (swapRB ? 2 : 0)]!;
                    pixels[d + 1] = mapped[s + 1]!;
                    pixels[d + 2] = mapped[s + (swapRB ? 0 : 2)]!;
                    pixels[d + 3] = 255; // the canvas is alphaMode:"opaque"
                }
            }
            readback.unmap();
            const canvas = new OffscreenCanvas(width, height);
            const ctx2d = canvas.getContext("2d");
            if (!ctx2d) return null;
            ctx2d.putImageData(new ImageData(pixels, width, height), 0, 0);
            return await canvas.convertToBlob({ type: "image/png" });
        } finally {
            readback.destroy();
        }
    }

    getFormat(): GPUTextureFormat | null {
        return this.format;
    }

    /** True when the device exposes BC (DXT/S3TC) compressed texture formats. */
    supportsBC(): boolean {
        return this.bcSupported;
    }

    getMaxTextureSize(): number {
        return this.maxTextureSize;
    }

    getMaxDrawBuffers(): number {
        return this.maxDrawBuffers;
    }

    /**
     * Check if overlay texture exists
     */
    hasOverlayTexture(): boolean {
        return this.overlayTexture !== null && this.overlayTextureView !== null;
    }

    /**
     * Get debug info for debug panel
     */
    getDebugInfo(): {
        overlayTexture?: {
            width: number;
            height: number;
            format: string;
        };
        deviceInfo: {
            format: string;
            hasDevice: boolean;
            hasQueue: boolean;
            hasContext: boolean;
        };
    } {
        return {
            overlayTexture: this.overlayTexture ? {
                width: this.overlayTexture.width,
                height: this.overlayTexture.height,
                format: this.overlayTexture.format,
            } : undefined,
            deviceInfo: {
                format: this.format || "unknown",
                hasDevice: !!this.device,
                hasQueue: !!this.queue,
                hasContext: !!this.context,
            },
        };
    }

    /**
     * Composite an overlay canvas onto the main canvas.
     * 
     * Note: By default, this method does NOT clear the swapchain (loadOp: "load").
     * This allows compositing UI/overlay on top of existing 3D scene rendered by DDraw backend.
     * 
     * If clearScreen=true, performs explicit clear pass first (for GDI-only mode or full-screen UI).
     * 
     * @param overlay - Canvas to composite on top
     * @param clearScreen - If true, clear swapchain before compositing (default: false)
     */
    composite(overlay: OffscreenCanvas, clearScreen: boolean = false): void {
        if (!this.device || !this.context || !this.queue) return;

        const encoder = this.device.createCommandEncoder();
        const targetView = this.context.getCurrentTexture().createView();

        // If clearScreen is requested (GDI mode), do explicit clear pass
        // Otherwise, renderOverlay will use loadOp: "load" to preserve existing content
        if (clearScreen) {
            const clearPass = encoder.beginRenderPass({
                colorAttachments: [{
                    view: targetView,
                    clearValue: desktopBackground.getClearColor(),
                    loadOp: "clear",
                    storeOp: "store",
                }],
            });
            clearPass.end();
        }

        // Render overlay on top (loadOp: "load" inside renderOverlay preserves 3D scene)
        this.blit(overlay, targetView, encoder);
        
        this.queue.submit([encoder.finish()]);
    }

    /**
     * Composite specific sub-rects of an overlay canvas onto a target. Used for live native
     * dialogs over a DDraw flip chain: only the dialog windows' rects are composited so
     * stale GDI overlay content elsewhere never bleeds over the game frame.
     *
     * The rects arrive in GUEST window coordinates, which is also the overlay plane's own
     * space — the DESTINATION is the content rect the frame was presented into, so a rect
     * lands over the pixels it was drawn for whatever the host canvas size is.
     *
     * Appends to an existing encoder (presenter frame path).
     */
    blitRects(
        overlay: OffscreenCanvas,
        target: GPUTextureView,
        encoder: GPUCommandEncoder,
        rects: Array<{ x: number; y: number; w: number; h: number }>,
        wholePlane = false,
    ): void {
        if (!this.device || !this.queue || rects.length === 0) return;

        const screenW = overlay.width;
        const screenH = overlay.height;
        if (screenW <= 0 || screenH <= 0) return;

        const { width: outW, height: outH } = this.getCanvasSize();
        if (outW <= 0 || outH <= 0) return;
        const dest = overlayDestRect(outW, outH);
        this.updateOverlayTexture(overlay);
        if (!this.overlayTextureView) return;

        if (!this.overlayPipeline || this.overlayPipelineFormat !== this.format) {
            this.createOverlayPipeline();
            this.overlayPipelineFormat = this.format;
            this.overlayBindGroup = null;
        }

        const verts: number[] = [];
        appendOverlayRectQuads(verts, rects, screenW, screenH,
            wholePlane ? wholePlaneView(screenW, screenH) : guestViewOnPlane(screenW, screenH), dest, outW, outH);
        if (verts.length === 0) return;

        const vertices = new Float32Array(verts);
        if (!this.rectsVertexBuffer || this.rectsVertexBufferCapacity < vertices.byteLength) {
            this.rectsVertexBuffer?.destroy();
            this.rectsVertexBufferCapacity = Math.max(vertices.byteLength, 16 * 6 * 4 * 4);
            this.rectsVertexBuffer = this.device.createBuffer({
                size: this.rectsVertexBufferCapacity,
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
            });
        }
        this.queue.writeBuffer(this.rectsVertexBuffer, 0, vertices);

        if (!this.overlayBindGroup) {
            this.overlayBindGroup = this.device.createBindGroup({
                layout: this.overlayPipeline!.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: this.getSampler() },
                    { binding: 1, resource: this.overlayTextureView },
                ],
            });
        }

        const renderPass = encoder.beginRenderPass({
            colorAttachments: [{
                view: target,
                loadOp: "load",
                storeOp: "store",
            }],
        });
        renderPass.setPipeline(this.overlayPipeline!);
        renderPass.setBindGroup(0, this.overlayBindGroup);
        renderPass.setVertexBuffer(0, this.rectsVertexBuffer);
        renderPass.draw(vertices.length / 4, 1, 0, 0);
        renderPass.end();
    }

    /** blitRects with its own encoder + submit (GDI present loop path). */
    compositeRects(
        overlay: OffscreenCanvas,
        rects: Array<{ x: number; y: number; w: number; h: number }>,
    ): void {
        if (!this.device || !this.context || !this.queue || rects.length === 0) return;
        const encoder = this.device.createCommandEncoder();
        const targetView = this.context.getCurrentTexture().createView();
        this.blitRects(overlay, targetView, encoder, rects);
        this.queue.submit([encoder.finish()]);
    }

    /**
     * Update the overlay texture from an external canvas.
     * WebGPU guarantees command ordering in the queue, so the copy will complete
     * before any subsequent render commands that use this texture.
     */
    updateOverlayTexture(source: OffscreenCanvas): void {
        if (!this.device || !this.queue) return;

        const width = source.width;
        const height = source.height;
        if (width === 0 || height === 0) return;

        // Recreate texture if size changed
        if (!this.overlayTexture ||
            this.overlayTexture.width !== width ||
            this.overlayTexture.height !== height) {
            if (this.overlayTexture) this.overlayTexture.destroy();
            this.overlayTexture = this.device.createTexture({
                size: [width, height],
                format: "rgba8unorm",
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
            });
            this.overlayTextureView = this.overlayTexture.createView();
            // Invalidate bind group when texture changes
            this.overlayBindGroup = null;
        }

        // Copy canvas to texture.
        // Canvas 2D uses premultiplied alpha, so we preserve it as-is.
        // Use sRGB color space (default, but explicit for clarity).
        this.queue.copyExternalImageToTexture(
            { source, flipY: false },
            { texture: this.overlayTexture!, premultipliedAlpha: true, colorSpace: "srgb" },
            { width, height }
        );
    }

    /**
     * Publish where a `srcW x srcH` guest picture lands on the canvas. GDI-only titles never
     * run a 3D present, so the window plane is the only thing that knows the guest size —
     * every other backend publishes from PostFxChain.present.
     */
    publishGuestPresentRect(srcW: number, srcH: number): void {
        const { width, height } = this.getCanvasSize();
        if (width <= 0 || height <= 0) return;
        publishComputedPresentRect(srcW, srcH, width, height, EmulatorConfig.getInstance().quality);
    }

    /** Backing-buffer size of the canvas this backend presents to. Callers must not retain
     *  the object: it is one reused record (read several times per frame). */
    getCanvasSize(): { width: number; height: number } {
        const canvas = this.context?.canvas as OffscreenCanvas | undefined;
        this.canvasSize.width = canvas?.width ?? 0;
        this.canvasSize.height = canvas?.height ?? 0;
        return this.canvasSize;
    }

    /**
     * Render the overlay texture onto a target.
     * Should be called after updateOverlayTexture in the same frame.
     *
     * The overlay planes (GDI/window output, the video plane) are GUEST-space images, so they
     * are placed in the same content rect the presented frame went to — not stretched over the
     * whole host canvas, which is sized from the host container and is a different space.
     */
    renderOverlay(target: GPUTextureView, encoder: GPUCommandEncoder, wholePlane = false): void {
        if (!this.device || !this.overlayTextureView) {
            return;
        }

        const { width: outW, height: outH } = this.getCanvasSize();
        const dest = overlayDestRect(outW, outH);
        const planeW = this.overlayTexture?.width ?? 0, planeH = this.overlayTexture?.height ?? 0;
        const view = wholePlane ? wholePlaneView(planeW, planeH) : guestViewOnPlane(planeW, planeH);
        const full = coversTarget(dest, outW, outH) && view.whole;
        const u0 = view.whole ? 0 : view.x / planeW, u1 = view.whole ? 1 : (view.x + view.w) / planeW;
        const v0 = view.whole ? 0 : view.y / planeH, v1 = view.whole ? 1 : (view.y + view.h) / planeH;

        // Ensure pipeline exists (recreate if format changed)
        if (!this.overlayPipeline || this.overlayPipelineFormat !== this.format) {
            this.createOverlayPipeline();
            this.overlayPipelineFormat = this.format;
            // Invalidate bind group when pipeline changes
            this.overlayBindGroup = null;
        }

        const renderPass = encoder.beginRenderPass({
            colorAttachments: [{
                view: target,
                loadOp: "load",
                storeOp: "store",
            }],
        });

        renderPass.setPipeline(this.overlayPipeline!);
        // Cache bind group - only recreate when texture or pipeline changes
        if (!this.overlayBindGroup) {
            this.overlayBindGroup = this.device.createBindGroup({
                layout: this.overlayPipeline!.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: this.getSampler() },
                    { binding: 1, resource: this.overlayTextureView! },
                ],
            });
        }
        renderPass.setBindGroup(0, this.overlayBindGroup);
        renderPass.setVertexBuffer(0, full
            ? this.getVertexBuffer()
            : this.getOverlayDestVertexBuffer(dest, outW, outH, u0, v0, u1, v1));
        renderPass.draw(6, 1, 0, 0);
        renderPass.end();
    }

    /** A quad positioned at `dest` (pixels) inside a `outW x outH` target, sampling the given UV rect. */
    private getOverlayDestVertexBuffer(
        dest: { x: number; y: number; w: number; h: number }, outW: number, outH: number,
        u0: number, v0: number, u1: number, v1: number,
    ): GPUBuffer {
        const x0 = (dest.x / outW) * 2 - 1;
        const x1 = ((dest.x + dest.w) / outW) * 2 - 1;
        const y1 = 1 - (dest.y / outH) * 2;
        const y0 = 1 - ((dest.y + dest.h) / outH) * 2;
        const c = this.overlayDestVertexRect;
        if (this.overlayDestVertexBuffer && c.x === dest.x && c.y === dest.y &&
            c.w === dest.w && c.h === dest.h && c.outW === outW && c.outH === outH &&
            c.u0 === u0 && c.v0 === v0 && c.u1 === u1 && c.v1 === v1) {
            return this.overlayDestVertexBuffer;
        }
        const verts = OVERLAY_DEST_SCRATCH;
        verts[0] = x0; verts[1] = y0; verts[2] = u0; verts[3] = v1;
        verts[4] = x1; verts[5] = y0; verts[6] = u1; verts[7] = v1;
        verts[8] = x1; verts[9] = y1; verts[10] = u1; verts[11] = v0;
        verts[12] = x0; verts[13] = y0; verts[14] = u0; verts[15] = v1;
        verts[16] = x1; verts[17] = y1; verts[18] = u1; verts[19] = v0;
        verts[20] = x0; verts[21] = y1; verts[22] = u0; verts[23] = v0;
        if (!this.overlayDestVertexBuffer) {
            this.overlayDestVertexBuffer = this.device!.createBuffer({
                size: verts.byteLength,
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
            });
        }
        this.queue!.writeBuffer(this.overlayDestVertexBuffer, 0, verts);
        const c2 = this.overlayDestVertexRect;
        c2.x = dest.x; c2.y = dest.y; c2.w = dest.w; c2.h = dest.h; c2.outW = outW; c2.outH = outH;
        c2.u0 = u0; c2.v0 = v0; c2.u1 = u1; c2.v1 = v1;
        return this.overlayDestVertexBuffer;
    }

    /**
     * Blit an external canvas onto a target texture view (Combined operation)
     */
    blit(source: OffscreenCanvas, target: GPUTextureView, encoder: GPUCommandEncoder, wholePlane = false): void {
        this.updateOverlayTexture(source);
        this.renderOverlay(target, encoder, wholePlane);
    }

    /**
     * Draw a GPU texture onto a target view.
     * viewportWidth/Height: set viewport/scissor for 1:1 (avoids 2x stretch on HiDPI).
     * clearColor: optional; when provided, clear target before draw (avoids load garbage).
     */
    drawTexture(
        textureView: GPUTextureView,
        target: GPUTextureView,
        encoder: GPUCommandEncoder,
        opaque: boolean = false,
        viewportWidth?: number,
        viewportHeight?: number,
        clearColor?: GPUColor,
        useNearestFilter?: boolean,
        present?: {
            srcW?: number; srcH?: number; outW?: number; outH?: number; toCanvas?: boolean;
            /** The source is an image of the whole guest screen: show the host view's part of it. */
            screenPlane?: boolean;
            /** The source is an image of a windowed device's client area: show it where that lies in the host view. */
            clientPlane?: boolean;
        }
    ): void {
        if (!this.device || !this.format) return;
        Logger.verbose(LogCategory.SYSTEM, `WebGPUBackend: drawTexture opaque=${opaque}`);

        const useViewport = viewportWidth != null && viewportHeight != null && viewportWidth > 0 && viewportHeight > 0;

        // Final-frame present (opaque) → unified post-process chain: game gamma + user color
        // grade + FXAA + integer/aspect scaling + post effects. A neutral config collapses to
        // a single passthrough pass, byte-identical to the legacy present. This is the one
        // present path shared by EVERY backend's "blit final frame" (ddraw/d3d8/opengl/glide).
        if (opaque && this.postFx) {
            // Only THE CANVAS PRESENT defines where the guest picture landed. drawTexture(opaque)
            // is also an off-canvas blit (readback capture, Glide's LFB upscale into its own
            // offscreen), and publishing from those made the rect alternate between two spaces.
            // Opt-in, and cross-checked against the canvas: a flag on a target that is not the
            // canvas publishes nothing, which degrades to the full-canvas fallback.
            let srcW = present?.srcW, srcH = present?.srcH;
            let sourceUv: readonly [number, number, number, number] | undefined;
            let destPlace: readonly [number, number, number, number] | undefined;
            if (present?.clientPlane) {
                const placed = presentedClientPlacement();
                if (!placed.whole) {
                    srcW = placed.viewW; srcH = placed.viewH;
                    destPlace = placed.empty ? NOTHING : placed.place;
                    sourceUv = placed.uv;
                }
            } else if (present?.screenPlane && srcW && srcH) {
                const view = guestViewOnPlane(srcW, srcH);
                if (!view.whole) {
                    const uv = this.screenPlaneUv;
                    uv[0] = view.x / srcW; uv[1] = view.y / srcH;
                    uv[2] = (view.x + view.w) / srcW; uv[3] = (view.y + view.h) / srcH;
                    sourceUv = uv;
                    srcW = view.w; srcH = view.h;
                }
            }
            if (present?.toCanvas) {
                const canvas = this.getCanvasSize();
                if (present.outW === canvas.width && present.outH === canvas.height) {
                    publishComputedPresentRect(
                        srcW ?? 0, srcH ?? 0, canvas.width, canvas.height,
                        EmulatorConfig.getInstance().quality,
                    );
                }
            }
            this.postFx.present(textureView, target, encoder, {
                clearColor,
                nearest: useNearestFilter,
                viewport: useViewport ? { width: viewportWidth!, height: viewportHeight! } : undefined,
                sourceWidth: srcW,
                sourceHeight: srcH,
                outputWidth: present?.outW,
                outputHeight: present?.outH,
                sourceUv,
                destPlace,
            });
            return;
        }

        // Overlay blit (non-opaque alpha-blended composite), or opaque fallback before the
        // post-fx chain exists.
        if (!this.overlayPipeline || this.overlayPipelineFormat !== this.format) {
            this.createOverlayPipeline();
            this.overlayPipelineFormat = this.format;
        }
        const activePipeline = opaque ? this.overlayPipelineOpaque! : this.overlayPipeline!;

        const renderPass = encoder.beginRenderPass({
            colorAttachments: [{
                view: target,
                ...(clearColor
                    ? { loadOp: "clear" as const, clearValue: clearColor, storeOp: "store" as const }
                    : { loadOp: "load" as const, storeOp: "store" as const }),
            }],
        });

        if (useViewport) {
            // NOTE: Viewport always starts at (0,0). For "picture-in-picture" or sprite positioning,
            // caller should provide x/y offsets or use separate render pass with scissor rect.
            renderPass.setViewport(0, 0, viewportWidth!, viewportHeight!, 0, 1);
            renderPass.setScissorRect(0, 0, viewportWidth!, viewportHeight!);
        }

        const sampler = useNearestFilter ? this.getNearestSampler() : this.getSampler();
        const bgCache = useNearestFilter ? this.nearestBindGroupCache : this.bindGroupCache;

        let bindGroup = bgCache.get(textureView);
        if (!bindGroup) {
            bindGroup = this.device.createBindGroup({
                layout: activePipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: sampler },
                    { binding: 1, resource: textureView },
                ],
            });
            bgCache.set(textureView, bindGroup);
        }

        renderPass.setPipeline(activePipeline);
        renderPass.setBindGroup(0, bindGroup);
        renderPass.setVertexBuffer(0, this.getVertexBuffer());
        renderPass.draw(6, 1, 0, 0);
        renderPass.end();
    }

    /**
     * Update the stats overlay texture from an OffscreenCanvas.
     */
    updateStatsTexture(source: OffscreenCanvas): void {
        if (!this.device || !this.queue) return;
        const width = source.width;
        const height = source.height;
        if (width === 0 || height === 0) return;

        if (!this.statsTexture ||
            this.statsTexture.width !== width ||
            this.statsTexture.height !== height) {
            if (this.statsTexture) this.statsTexture.destroy();
            this.statsTexture = this.device.createTexture({
                size: [width, height],
                format: "rgba8unorm",
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
            });
            this.statsTextureView = this.statsTexture.createView();
            this.statsBindGroup = null;
        }

        this.queue.copyExternalImageToTexture(
            { source, flipY: false },
            { texture: this.statsTexture!, premultipliedAlpha: true, colorSpace: "srgb" },
            { width, height }
        );
    }

    /**
     * Render the stats overlay at the top-right corner of the target.
     */
    renderStatsOverlay(target: GPUTextureView, encoder: GPUCommandEncoder): void {
        // Sized in HOST pixels: it is a debug HUD, not part of the guest picture.
        const { width: canvasWidth, height: canvasHeight } = this.getCanvasSize();
        if (!this.device || !this.statsTextureView || !canvasWidth || !canvasHeight) return;

        if (!this.overlayPipeline || this.overlayPipelineFormat !== this.format) {
            this.createOverlayPipeline();
            this.overlayPipelineFormat = this.format;
            this.statsBindGroup = null;
        }

        // NDC quad at top-right with 8px margin, sized by the panel the overlay drew.
        const overlayW = this.statsTexture?.width ?? 0;
        const overlayH = this.statsTexture?.height ?? 0;
        if (!overlayW || !overlayH) return;
        const marginX = 8;
        const marginY = 8;

        // NDC: x=-1 is left, x=+1 is right, y=-1 is bottom, y=+1 is top
        const x1 = 1 - (marginX / canvasWidth) * 2;             // right edge
        const x0 = 1 - ((marginX + overlayW) / canvasWidth) * 2; // left edge
        const y1 = 1 - (marginY / canvasHeight) * 2;             // top edge
        const y0 = 1 - ((marginY + overlayH) / canvasHeight) * 2; // bottom edge

        // Recreate vertex buffer if canvas size changed (NDC positions depend on it)
        // We always recreate since canvas size may change (fullscreen toggle etc.)
        const vertices = new Float32Array([
            // pos (x,y), uv (u,v)
            x0, y0, 0, 1,   // bottom-left
            x1, y0, 1, 1,   // bottom-right
            x1, y1, 1, 0,   // top-right
            x0, y0, 0, 1,   // bottom-left
            x1, y1, 1, 0,   // top-right
            x0, y1, 0, 0,   // top-left
        ]);

        if (!this.statsVertexBuffer) {
            this.statsVertexBuffer = this.device.createBuffer({
                size: vertices.byteLength,
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
            });
        }
        this.queue!.writeBuffer(this.statsVertexBuffer, 0, vertices);

        if (!this.statsBindGroup) {
            this.statsBindGroup = this.device.createBindGroup({
                layout: this.overlayPipeline!.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: this.getSampler() },
                    { binding: 1, resource: this.statsTextureView },
                ],
            });
        }

        const renderPass = encoder.beginRenderPass({
            colorAttachments: [{
                view: target,
                loadOp: "load",
                storeOp: "store",
            }],
        });

        renderPass.setPipeline(this.overlayPipeline!);
        renderPass.setBindGroup(0, this.statsBindGroup);
        renderPass.setVertexBuffer(0, this.statsVertexBuffer);
        renderPass.draw(6, 1, 0, 0);
        renderPass.end();
    }

    private createOverlayPipeline(): void {
        if (!this.device || !this.format) return;

        const shaderCode = `
            struct VertexOutput {
                @builtin(position) position: vec4f,
                @location(0) uv: vec2f,
            }

            @vertex
            fn vs_main(@location(0) pos: vec2f, @location(1) uv: vec2f) -> VertexOutput {
                var out: VertexOutput;
                out.position = vec4f(pos, 0.0, 1.0);
                out.uv = uv;
                return out;
            }

            @group(0) @binding(0) var texSampler: sampler;
            @group(0) @binding(1) var tex: texture_2d<f32>;

            @fragment
            fn fs_main(in: VertexOutput) -> @location(0) vec4f {
                return textureSample(tex, texSampler, in.uv);
            }
        `;

        const shader = this.device.createShaderModule({ code: shaderCode });
        
        const pipelineDesc: GPURenderPipelineDescriptor = {
            layout: "auto",
            vertex: {
                module: shader,
                entryPoint: "vs_main",
                buffers: [{
                    arrayStride: 16,
                    attributes: [
                        { shaderLocation: 0, offset: 0, format: "float32x2" },
                        { shaderLocation: 1, offset: 8, format: "float32x2" },
                    ],
                }],
            },
            fragment: {
                module: shader,
                entryPoint: "fs_main",
                targets: [{
                    format: this.format,
                    blend: {
                        color: {
                            srcFactor: "one",
                            dstFactor: "one-minus-src-alpha",
                            operation: "add"
                        },
                        alpha: {
                            srcFactor: "one",
                            dstFactor: "one-minus-src-alpha",
                            operation: "add"
                        },
                    },
                }],
            },
            primitive: { topology: "triangle-list" },
        };

        this.overlayPipeline = this.device.createRenderPipeline(pipelineDesc);

        // Opaque version
        const targets = pipelineDesc.fragment!.targets as GPUColorTargetState[];
        if (targets[0]) {
            targets[0].blend = undefined;
        }
        this.overlayPipelineOpaque = this.device.createRenderPipeline(pipelineDesc);
    }

    /**
     * Update the gamma LUT texture from normalized float arrays.
     * Called from SetGammaRamp thunk handler.
     */
    updateGammaLUT(red: Float32Array, green: Float32Array, blue: Float32Array, isIdentity: boolean): void {
        if (isIdentity) {
            this.clearGammaLUT();
            return;
        }

        // Faithful RAMDAC-LUT semantics: apply the ramp as authored. The ONLY guard is a
        // fully-collapsed ramp — max value ~0 across all three channels — which a real
        // brightness/gamma curve can never produce (index 255 is the brightest entry). That
        // pattern means the guest handed us an uninitialized brightness (e.g. UE1 reading
        // UViewport.Brightness=0.0 → d3ddrv emits an all-zero ramp). On real hardware that
        // would black the screen; we pass through + warn instead of bricking the frame.
        const maxR = red[255], maxG = green[255], maxB = blue[255];
        if (maxR < 0.01 && maxG < 0.01 && maxB < 0.01) {
            Logger.warn(LogCategory.SYSTEM,
                `[GAMMA] Degenerate all-zero ramp (max r/g/b=${maxR.toFixed(3)}/${maxG.toFixed(3)}/${maxB.toFixed(3)}); ` +
                `suspected uninitialized guest brightness — passing through (faithful HW behavior would be a black screen).`);
            this.clearGammaLUT();
            return;
        }

        // Pack R[256], G[256], B[256] contiguously — matches color-grade's LUT layout
        // (array<vec4f,192>: R=[0..63], G=[64..127], B=[128..191]). Guard NaN/range so a
        // malformed ramp can't poison the shader.
        const data = new Float32Array(768);
        data.set(red, 0);
        data.set(green, 256);
        data.set(blue, 512);
        for (let i = 0; i < 768; i++) {
            const v = data[i];
            if (!(v >= 0)) data[i] = 0;      // NaN or negative → 0
            else if (v > 1) data[i] = 1;
        }
        this.gammaLut = data;
        this.postFx?.updateGammaLut(data);
        Logger.log(LogCategory.SYSTEM,
            `[GAMMA] ramp applied (r255=${maxR.toFixed(3)} g255=${maxG.toFixed(3)} b255=${maxB.toFixed(3)})`);
    }

    clearGammaLUT(): void {
        this.gammaLut = null;
        this.postFx?.updateGammaLut(null);
    }

    private getSampler(): GPUSampler {
        if (!this.overlaySampler) {
            this.overlaySampler = this.device!.createSampler({ magFilter: "linear", minFilter: "linear" });
        }
        return this.overlaySampler;
    }

    private getNearestSampler(): GPUSampler {
        if (!this.overlayNearestSampler) {
            this.overlayNearestSampler = this.device!.createSampler({ magFilter: "nearest", minFilter: "nearest" });
        }
        return this.overlayNearestSampler;
    }

    private getVertexBuffer(): GPUBuffer {
        if (!this.overlayVertexBuffer) {
            const vertices = new Float32Array([
                -1, -1, 0, 1,
                 1, -1, 1, 1,
                 1,  1, 1, 0,
                -1, -1, 0, 1,
                 1,  1, 1, 0,
                -1,  1, 0, 0,
            ]);
            this.overlayVertexBuffer = this.device!.createBuffer({
                size: vertices.byteLength,
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
            });
            this.queue!.writeBuffer(this.overlayVertexBuffer, 0, vertices);
        }
        return this.overlayVertexBuffer;
    }

    /**
     * Create RGB565→RGBA conversion pipeline
     * Converts r16uint texture to rgba8unorm using GPU shader
     */
    private createRGB565Pipeline(): void {
        if (!this.device || !this.format) return;

        const shaderCode = `
            @vertex
            fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4f {
                // Fullscreen triangle (covers entire viewport)
                var pos = array<vec2f, 3>(
                    vec2f(-1.0, -1.0),
                    vec2f(3.0, -1.0),
                    vec2f(-1.0, 3.0)
                );
                return vec4f(pos[idx], 0.0, 1.0);
            }

            @group(0) @binding(0) var tex: texture_2d<u32>;

            @fragment
            fn fs_main(@builtin(position) pos: vec4f) -> @location(0) vec4f {
                let coords = vec2u(u32(pos.x), u32(pos.y));
                let rgb565 = textureLoad(tex, coords, 0).r;

                // Unpack RGB565: RRRRRGGGGGGBBBBB
                let r5 = (rgb565 >> 11u) & 0x1Fu;
                let g6 = (rgb565 >> 5u) & 0x3Fu;
                let b5 = rgb565 & 0x1Fu;

                // Expand to 8-bit with proper scaling
                // 5-bit: (val << 3) | (val >> 2) - maps 0-31 to 0-255
                // 6-bit: (val << 2) | (val >> 4) - maps 0-63 to 0-255
                let r8 = f32((r5 << 3u) | (r5 >> 2u)) / 255.0;
                let g8 = f32((g6 << 2u) | (g6 >> 4u)) / 255.0;
                let b8 = f32((b5 << 3u) | (b5 >> 2u)) / 255.0;

                return vec4f(r8, g8, b8, 1.0);
            }
        `;

        const shader = this.device.createShaderModule({ code: shaderCode });

        this.rgb565Pipeline = this.device.createRenderPipeline({
            layout: "auto",
            vertex: {
                module: shader,
                entryPoint: "vs_main",
            },
            fragment: {
                module: shader,
                entryPoint: "fs_main",
                targets: [{
                    format: "rgba8unorm", // Always output RGBA (independent of canvas format!)
                }],
            },
            primitive: { topology: "triangle-list" },
        });

        Logger.log(LogCategory.SYSTEM, "RGB565 conversion pipeline created (rgba8unorm output)");
    }

    /**
     * Convert RGB565 texture to RGBA using GPU shader
     * @param rgb565Texture - Source texture in r16uint format
     * @param targetTexture - Target texture in rgba8unorm format
     * @param encoder - Command encoder to record commands
     */
    convertRGB565ToRGBA(
        rgb565Texture: GPUTextureView,
        targetTexture: GPUTextureView,
        encoder: GPUCommandEncoder
    ): void {
        if (!this.device) return;

        // Ensure pipeline exists (only create once, format is always rgba8unorm)
        if (!this.rgb565Pipeline) {
            this.createRGB565Pipeline();
        }

        if (!this.rgb565Pipeline) {
            Logger.error(LogCategory.SYSTEM, "RGB565 pipeline creation failed");
            return;
        }

        // Cache bind group per texture view
        let bindGroup = this.rgb565BindGroupCache.get(rgb565Texture);
        if (!bindGroup) {
            bindGroup = this.device.createBindGroup({
                layout: this.rgb565Pipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: rgb565Texture },
                ],
            });
            this.rgb565BindGroupCache.set(rgb565Texture, bindGroup);
        }

        const renderPass = encoder.beginRenderPass({
            colorAttachments: [{
                view: targetTexture,
                loadOp: "clear",
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
                storeOp: "store",
            }],
        });

        renderPass.setPipeline(this.rgb565Pipeline);
        renderPass.setBindGroup(0, bindGroup);
        renderPass.draw(3); // Fullscreen triangle
        renderPass.end();

        Logger.verbose(LogCategory.DDRAW, "RGB565→RGBA GPU conversion executed");
    }
}
