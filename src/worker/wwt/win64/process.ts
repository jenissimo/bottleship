import type { D3D1xTarget } from "../../backends/d3d1x/commands";
import { DxbcTranslator } from "../../backends/d3d1x/translator";
import { D3D1xWebGpu } from "../../backends/d3d1x/webgpu";
import { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import type { System } from "../../core/system";
import type { RenderActive, RenderService } from "../../runtime/runtime-services";
import { WWT_ABI11_SHA256 } from "../cpu-provider";
import { WwtCompiler } from "../translator";
import { installD3D1x } from "./d3d";
import { installWin64Desktop } from "./desktop";
import { Win64Machine } from "./machine";
import { installWin64Modules } from "./modules";

const DXGI_ERROR_DEVICE_REMOVED = 0x887a0005;
const hex = (n: bigint) => "0x" + n.toString(16);

class Win64Presenter extends D3D1xWebGpu implements RenderActive {
    readonly suppressGdiOverlay = true;
    private last?: GPUTexture;
    private source?: GPUTextureView;
    private lastDraws = 0;
    private submitted = 0;
    api = 0;
    constructor(private readonly backend: WebGPUBackend, private readonly render: RenderService,
        private readonly gpu: GPUDevice, compiler: DxbcTranslator) {
        super(gpu, compiler);
    }

    override present(target: D3D1xTarget, interval: number, flags: number) {
        if (this.gpu !== this.backend.getDevice() || !this.backend.isDeviceUsable()) return DXGI_ERROR_DEVICE_REMOVED;
        const result = super.present(target, interval, flags);
        if (result || (flags & 1)) return result;
        const texture = this.currentTexture;
        if (!texture) return DXGI_ERROR_DEVICE_REMOVED;
        if (this.last !== texture) {
            this.last = texture;
            this.source = texture.createView();
        }
        this.api = target.api;
        this.lastDraws = this.stats.submittedDraws - this.submitted;
        this.submitted = this.stats.submittedDraws;
        this.render.setActive(this);
        if (!this.blit()) return DXGI_ERROR_DEVICE_REMOVED;
        this.render.notifyPresent(target.api === 110 ? "d3d11" : target.api === 101 ? "d3d10_1" : "d3d10");
        return 0;
    }

    private blit(): boolean {
        if (!this.source || !this.last || this.last !== this.currentTexture || !this.backend.isDeviceUsable()) return false;
        this.backend.ensureCanvasConfigured();
        const context = this.backend.getContext();
        if (!context) return false;
        const target = context.getCurrentTexture();
        const { width, height } = target;
        const encoder = this.gpu.createCommandEncoder();
        this.backend.drawTexture(this.source, target.createView(), encoder, true, width, height,
            { r: 0, g: 0, b: 0, a: 1 }, undefined,
            { srcW: this.last.width, srcH: this.last.height, outW: width, outH: height, toCanvas: true, clientPlane: true });
        this.gpu.queue.submit([encoder.finish()]);
        return true;
    }

    getCounters() { return { ...this.stats, api: this.api }; }
    getLastPresentDrawCount(): number { return this.lastDraws; }
    repaintLastFrame(): void {
        if (this.blit()) this.backend.mirrorPresentedFrame();
    }

    async captureFrame() {
        const blob = await this.render.captureScreen();
        if (!blob) throw new Error("No Win64 frame on the canvas");
        return blob;
    }

    async capturePresentedLayer() {
        const texture = this.currentTexture;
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
        if (this.render.getActive() === this) this.render.setActive(null);
        this.last = this.source = undefined;
        super.dispose();
    }
}

/** The outer worker owns full game switching. Only this process schedules the live AMD64 register file. */
export class Win64Process {
    private timer?: ReturnType<typeof setTimeout>;
    private paused = true;
    private exiting = false;
    private ended = false;
    private disposed = false;
    private waitUntil = 0;
    private exitCode: number | null = null;
    private fault: string | null = null;
    private trace?: { frames: { rip: string; rsp: string }[]; reason?: string };
    private readonly modules: ReturnType<typeof installWin64Modules>;
    private readonly desktop: ReturnType<typeof installWin64Desktop>;
    private readonly com: ReturnType<typeof installD3D1x>;
    private readonly entry: bigint;
    private slices = 0;

    static async load(system: System, file: Uint8Array, guestMiB: number): Promise<Win64Process> {
        const backend = system.services.render.getBackend();
        if (!(backend instanceof WebGPUBackend) || backend.kind !== "webgpu" || !await backend.whenDeviceReady()) {
            throw new Error("Win64 Direct3D requires WebGPU");
        }
        const [compiler, shader] = await Promise.all([
            WwtCompiler.load("/wwt-provider/wwt_abi11.wasm", "fast"),
            fetch("/wwt-dxbc.wasm").then(async r => {
                if (!r.ok) throw new Error(`DXBC compiler HTTP ${r.status}`);
                return WebAssembly.compile(await r.arrayBuffer());
            }),
        ]);
        if (compiler.cacheId !== WWT_ABI11_SHA256) throw new Error("Unexpected Win64 WWT provider");
        const device = backend.getDevice();
        if (!device) throw new Error("Win64 WebGPU device lost during load");
        const machine = new Win64Machine(compiler, { guestMiB, maxPolls: 4096 });
        const screen = new Win64Presenter(backend, system.services.render, device, new DxbcTranslator(shader));
        try {
            const process = new Win64Process(system, machine, screen, file);
            screen.onFailure = error => process.fail(error);
            return process;
        } catch (error) {
            screen.dispose();
            throw error;
        }
    }

    private constructor(private readonly system: System, private readonly machine: Win64Machine,
        private readonly screen: Win64Presenter, file: Uint8Array) {
        this.com = installD3D1x(machine.imports, machine.memory, screen, hwnd => {
            const w = system.windowManager.getWindow(Number(hwnd));
            return w && { width: w.rect.w, height: w.rect.h };
        });
        this.desktop = installWin64Desktop(machine, system);
        try {
            this.modules = installWin64Modules(machine, file, system.executablePath);
            this.entry = machine.load(file);
        } catch (error) {
            this.desktop.dispose();
            throw error;
        }
    }

    status() {
        const registers = ["rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi",
            "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15"];
        return {
            architecture: "amd64", memory64: this.machine.memory64, entry: hex(this.entry),
            resume: hex(this.machine.resumeAddress), rsp: hex(this.machine.call.rsp), slices: this.slices,
            paused: this.paused, ended: this.ended, exitCode: this.exitCode, fault: this.fault,
            cpu: { ...this.machine.stats }, desktop: { ...this.desktop.stats },
            regs: Object.fromEntries(registers.map((name, i) => [name, hex(this.machine.call.reg(i))])),
            teb: hex(this.machine.call.teb), lastThunks: this.machine.imports.recent(),
            com: { ...this.com }, gpu: this.screen.getCounters(), modules: this.modules.snapshot(), trace: this.trace,
        };
    }

    pause() {
        this.paused = true;
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = undefined;
    }

    resume() {
        if (!this.paused || this.exiting || this.ended || this.disposed) return;
        this.paused = false;
        this.schedule();
    }

    private schedule() {
        if (this.paused || this.ended || this.disposed || this.waitUntil === Infinity) return;
        const delay = Math.min(0x7fffffff, Math.max(0, Math.ceil(this.waitUntil - performance.now())));
        this.timer = setTimeout(this.run, delay);
    }

    private readonly run = async () => {
        this.timer = undefined;
        if (this.paused || this.ended || this.disposed) return;
        if (this.waitUntil > performance.now()) return this.schedule();
        try {
            ++this.slices;
            const edge = this.screen.withValidation(() => this.machine.runSlice());
            if (edge.kind === "exit") {
                this.exiting = true;
                this.pause();
                await this.screen.whenValidated();
                if (this.disposed || this.ended) return;
                this.ended = true;
                this.exitCode = edge.exitCode;
                this.desktop.dispose();
                this.system.isExiting = true;
                this.system.postProcessExitWhenDurable({ exitCode: edge.exitCode, crashed: false });
                return;
            }
            this.waitUntil = edge.kind === "sleep"
                ? (edge.milliseconds === 0xffffffff ? Infinity : performance.now() + edge.milliseconds)
                : 0;
            this.schedule();
        } catch (error) {
            this.fail(error);
        }
    };

    private fail(error: unknown) {
        if (this.disposed || this.ended) return;
        this.ended = true;
        this.pause();
        this.fault = error instanceof Error ? error.message : String(error);
        try {
            const stack = this.machine.faultStack();
            if (stack) this.trace = {
                frames: stack.frames.map(f => ({ rip: hex(f.rip), rsp: hex(f.rsp) })), reason: stack.reason,
            };
        } catch (e) {
            this.trace = { frames: [], reason: String(e) };
        }
        const trace = this.trace?.frames.map(f => f.rip).join(" ← ");
        this.system.reportGuestCrash({ reason: `Win64: ${this.fault}${trace ? " at " + trace : ""}`, eip: 0, threadId: 0x14 });
    }

    dispose() {
        this.disposed = true;
        this.pause();
        this.desktop.dispose();
        this.screen.dispose();
    }
}
