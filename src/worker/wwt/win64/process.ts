import type { D3D1xTarget } from "../../backends/d3d1x/commands";
import { DxbcTranslator } from "../../backends/d3d1x/translator";
import { D3D1xWebGpu } from "../../backends/d3d1x/webgpu";
import { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import type { System } from "../../core/system";
import type { RenderActive, RenderService } from "../../runtime/runtime-services";
import { WWT_ABI11_SHA256 } from "../cpu-provider";
import { WwtCompiler } from "../translator";
import { debugOutputRing } from "../../core/diagnostics/debug-output-ring";
import { Win64Machine } from "./machine";
import { installWin64Runtime } from "./runtime";

const DXGI_ERROR_DEVICE_REMOVED = 0x887a0005;
const hex = (n: bigint) => "0x" + n.toString(16);

class Win64Presenter extends D3D1xWebGpu implements RenderActive {
    readonly suppressGdiOverlay = true;
    private lastDraws = 0;
    private submitted = 0;
    onPresented?: (interval: number) => void;
    api = 0;
    constructor(private readonly backend: WebGPUBackend, private readonly render: RenderService,
        private readonly gpu: GPUDevice, compiler: DxbcTranslator) {
        super(gpu, compiler);
    }

    override present(target: D3D1xTarget, interval: number, flags: number) {
        if (this.gpu !== this.backend.getDevice() || !this.backend.isDeviceUsable()) return DXGI_ERROR_DEVICE_REMOVED;
        const result = super.present(target, interval, flags);
        if (result || (flags & 1)) return result;
        if (!this.presented) return DXGI_ERROR_DEVICE_REMOVED;
        this.api = target.api;
        this.lastDraws = this.stats.submittedDraws - this.submitted;
        this.submitted = this.stats.submittedDraws;
        this.render.setActive(this);
        if (!this.blit()) return DXGI_ERROR_DEVICE_REMOVED;
        this.render.notifyPresent(target.api === 110 ? "d3d11" : target.api === 101 ? "d3d10_1" : "d3d10");
        this.onPresented?.(interval);
        return 0;
    }

    private blit(): boolean {
        if (!this.presented || !this.backend.isDeviceUsable()) return false;
        const { texture, view } = this.presented;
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
        const blob = await this.render.captureScreen();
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
        if (this.render.getActive() === this) this.render.setActive(null);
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
    private faultResources?: { threads: ReturnType<Win64Process["runtime"]["threads"]["snapshot"]>; handles: number };
    private trace?: { frames: { rip: string; rsp: string }[]; reason?: string };
    private readonly runtime: ReturnType<typeof installWin64Runtime>;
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
        this.runtime = installWin64Runtime(machine, system, screen, file, system.executablePath, this.wake);
        try {
            this.entry = machine.load(file);
            let last = 0;
            screen.onPresented = interval => {
                const now = performance.now();
                last = interval ? Math.max(now, last + interval * 1000 / 60) : now;
                machine.suspend({ kind: "sleep", milliseconds: last - now });
            };
        } catch (error) {
            this.runtime.dispose();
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
            cpu: { ...this.machine.stats }, desktop: { ...this.runtime.desktop.stats },
            heap: this.runtime.heap.snapshot(), threads: this.faultResources?.threads ?? this.runtime.threads.snapshot(),
            handles: this.faultResources?.handles ?? this.runtime.handles.count, audio: { ...this.runtime.audio.stats },
            resolved: this.runtime.modules.resolved(), unresolved: this.runtime.modules.unresolved(),
            debug: debugOutputRing.recent(12),
            regs: Object.fromEntries(registers.map((name, i) => [name, hex(this.machine.call.reg(i))])),
            teb: hex(this.machine.call.teb), lastThunks: this.machine.imports.recent(),
            com: { ...this.runtime.com }, gpu: this.screen.getCounters(), modules: this.runtime.modules.snapshot(), trace: this.trace,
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

    private readonly wake = () => {
        if (this.disposed || this.ended || this.exiting) return;
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = undefined;
        this.waitUntil = 0;
        this.schedule();
    };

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
            const edge = this.screen.withValidation(() => this.runtime.threads.run());
            if (edge.kind === "exit") {
                this.exiting = true;
                this.pause();
                await this.screen.whenValidated();
                if (this.disposed || this.ended) return;
                this.ended = true;
                this.exitCode = edge.exitCode;
                this.runtime.dispose();
                this.system.isExiting = true;
                this.system.postProcessExitWhenDurable({ exitCode: edge.exitCode, crashed: false });
                return;
            }
            this.waitUntil = edge.milliseconds === 0xffffffff ? Infinity : performance.now() + edge.milliseconds;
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
        this.faultResources = { threads: this.runtime.threads.snapshot(), handles: this.runtime.handles.count };
        this.runtime.dispose();
        this.system.reportGuestCrash({ reason: `Win64: ${this.fault}${trace ? " at " + trace : ""}`, eip: 0, threadId: this.machine.activeContext.tid });
    }

    dispose() {
        this.disposed = true;
        this.pause();
        this.runtime.dispose();
        this.screen.dispose();
    }
}
