import type { D3D1xDeviceSource, D3D1xSink, D3D1xTarget } from "../../backends/d3d1x/commands";
import { DxbcTranslator } from "../../backends/d3d1x/translator";
import { createD3D1xCounters, D3D1xWebGpu } from "../../backends/d3d1x/webgpu";
import { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import { registerGpuDeviceObserver } from "../../core/gpu/gpu-device-lifecycle";
import { Logger, LogCategory } from "../../core/logger";
import type { System } from "../../core/system";
import type { RenderActive } from "../../runtime/runtime-services";
import { publishManagedClient, publishPresentedClient } from "../../runtime/windowing/fullscreen-window";
import { UNSUPPORTED } from "./d3d-resources";

const DEVICE_REMOVED = 0x887a0005;

async function loadCompiler(): Promise<DxbcTranslator> {
    const response = await fetch("/wwt-dxbc.wasm");
    if (!response.ok) throw new Error(`DXBC compiler HTTP ${response.status}`);
    return new DxbcTranslator(await WebAssembly.compile(await response.arrayBuffer()));
}

type Host = Pick<System, "services" | "windowManager">;

/** The guest process can outlive several GPU generations, or never use Direct3D. */
export class Win64Presenter implements D3D1xDeviceSource {
    private current?: Win64Surface;
    private disposed = false;
    private compiler?: DxbcTranslator;
    private pending?: Promise<Win64Surface | number>;
    private unregister?: () => void;
    private readonly counters = createD3D1xCounters();
    onFailure?: (error: Error) => void;
    onPresented?: (interval: number) => void;

    constructor(private readonly system: Host, private readonly load = loadCompiler) {}

    acquireDevice(): D3D1xSink | number | Promise<D3D1xSink | number> {
        if (this.disposed) return DEVICE_REMOVED;
        if (this.current) return this.current;
        const backend = this.system.services.render.getBackend();
        if (!(backend instanceof WebGPUBackend) || backend.kind !== "webgpu") return UNSUPPORTED;
        return this.pending ??= this.prepare(backend).finally(() => { this.pending = undefined; });
    }

    private async prepare(backend: WebGPUBackend): Promise<Win64Surface | number> {
        try {
            this.compiler ??= await this.load();
        } catch (error) {
            Logger.warn(LogCategory.SYSTEM, `Direct3D shader translation unavailable: ${error}`);
            return UNSUPPORTED;
        }
        if (this.disposed || !await backend.whenDeviceReady()) return DEVICE_REMOVED;
        const gpu = backend.getDevice();
        if (this.disposed || !gpu || !backend.isDeviceUsable() || this.system.services.render.getBackend() !== backend) {
            return DEVICE_REMOVED;
        }
        this.unregister ??= registerGpuDeviceObserver("Win64 D3D1x", {
            onDeviceLost: () => this.retire(),
        });
        const surface = this.current = new Win64Surface(this.system, backend, gpu, this.compiler, this.counters);
        surface.onFailure = error => this.onFailure?.(error);
        surface.onPresented = interval => this.onPresented?.(interval);
        return surface;
    }

    withValidation<T>(run: () => T): T {
        return this.current ? this.current.withValidation(run) : run();
    }

    async whenValidated(): Promise<void> {
        const surface = this.current;
        try {
            await surface?.whenValidated();
        } catch (error) {
            // Pending scopes on a retired device do not describe an error on its replacement.
            if (this.current === surface) throw error;
        }
    }

    getCounters() { return { ...this.counters, api: this.current?.api ?? 0 }; }

    private retire(): void {
        const old = this.current;
        this.current = undefined;
        old?.dispose();
    }

    dispose(): void {
        this.disposed = true;
        this.unregister?.();
        this.unregister = this.onFailure = this.onPresented = undefined;
        this.retire();
    }
}

class Win64Surface extends D3D1xWebGpu implements RenderActive {
    readonly suppressGdiOverlay = true;
    private lastDraws = 0;
    private submitted: number;
    private hwnd = 0;
    private readonly origin = { x: 0, y: 0 };
    onPresented?: (interval: number) => void;
    api = 0;

    constructor(private readonly system: Host, private readonly backend: WebGPUBackend,
        private readonly gpu: GPUDevice, compiler: DxbcTranslator, counters: ReturnType<typeof createD3D1xCounters>) {
        super(gpu, compiler, "shared", counters);
        this.submitted = counters.submittedDraws;
    }

    override beginSwapChain(target: D3D1xTarget): number {
        // The first chain can be created in the continuation of a parked import.
        return this.withValidation(() => super.beginSwapChain(target));
    }

    override present(target: D3D1xTarget, interval: number, flags: number) {
        if (this.removed || this.gpu !== this.backend.getDevice() || !this.backend.isDeviceUsable()) return DEVICE_REMOVED;
        const result = super.present(target, interval, flags);
        if (result || (flags & 1)) return result;
        this.hwnd = Number(target.hwnd ?? 0n);
        if (!this.blit()) return DEVICE_REMOVED;
        this.api = target.api;
        this.lastDraws = this.stats.submittedDraws - this.submitted;
        this.submitted = this.stats.submittedDraws;
        const { render } = this.system.services;
        render.setActive(this);
        render.notifyPresent(target.api === 110 ? "d3d11" : target.api === 101 ? "d3d10_1" : "d3d10");
        this.onPresented?.(interval);
        return 0;
    }

    private blit(): boolean {
        if (!this.presented || !this.backend.isDeviceUsable()) return false;
        const { texture, view } = this.presented;
        publishManagedClient(this.system.windowManager, this.hwnd, this.origin);
        this.backend.ensureCanvasConfigured();
        const context = this.backend.getContext();
        if (!context) return false;
        const target = context.getCurrentTexture();
        const { width, height } = target;
        const encoder = this.gpu.createCommandEncoder();
        this.backend.drawTexture(view, target.createView(), encoder, true, width, height,
            { r: 0, g: 0, b: 0, a: 1 }, undefined,
            { srcW: texture.width, srcH: texture.height, outW: width, outH: height, toCanvas: true, clientPlane: true });
        this.gpu.queue.submit([encoder.finish()]);
        return true;
    }

    getCounters() { return { ...this.stats, api: this.api }; }
    getLastPresentDrawCount(): number { return this.lastDraws; }
    repaintLastFrame(): void {
        if (this.blit()) this.backend.mirrorPresentedFrame();
    }

    async captureFrame() {
        const blob = await this.system.services.render.captureScreen();
        if (!blob) throw new Error("No Win64 frame on the canvas");
        return blob;
    }

    async capturePresentedLayer() {
        const texture = this.presented?.texture;
        if (!texture) return null;
        const { width, height } = texture;
        const data = await this.readback();
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext("2d")!;
        const image = ctx.createImageData(width, height);
        image.data.set(data);
        ctx.putImageData(image, 0, 0);
        return canvas.convertToBlob();
    }

    override dispose() {
        const { render } = this.system.services;
        if (render.getActive() === this) {
            render.setActive(null);
            publishPresentedClient(0);
        }
        this.onPresented = undefined;
        super.dispose();
    }
}
