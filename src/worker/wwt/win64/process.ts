import type { System } from "../../core/system";
import { GuestTick } from "../../core/host-task";
import { TimeService } from "../../runtime/time";
import { D3D1xPresenter } from "../../backends/d3d1x/presenter";
import { Win64AccessViolation } from "./memory";
import { WWT_ABI11_SHA256 } from "../cpu-provider";
import { WwtCompiler } from "../translator";
import { debugOutputRing } from "../../core/diagnostics/debug-output-ring";
import { Win64Machine } from "./machine";
import { installWin64Runtime } from "./runtime";

const hex = (n: bigint) => "0x" + n.toString(16);

export class Win64Process {
    private readonly clock = TimeService.getInstance();
    private readonly tick = new GuestTick(() => { void this.run(); });
    private detachClock?: () => void;
    private restoreVirtual = false;
    private faultAddress?: string;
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
    private entry = 0n;
    private slices = 0;

    static async load(system: System, file: Uint8Array, guestMiB: number): Promise<Win64Process> {
        const compiler = await WwtCompiler.load("/wwt-provider/wwt_abi11.wasm", "fast");
        if (compiler.cacheId !== WWT_ABI11_SHA256) throw new Error("Unexpected Win64 WWT provider");
        const machine = new Win64Machine(compiler, { guestMiB });
        const screen = new D3D1xPresenter(system);
        let process: Win64Process | undefined;
        try {
            await machine.initClock();
            process = new Win64Process(system, machine, screen, file);
            system.guests.enter(process);
            process.start(file);
            return process;
        } catch (error) {
            if (process && system.guests.amd64 === process) await system.guests.close();
            else if (process) process.dispose();
            else {
                machine.wallClock?.dispose();
                screen.dispose();
            }
            throw error;
        }
    }

    private constructor(private readonly system: System, private readonly machine: Win64Machine,
        private readonly screen: D3D1xPresenter, file: Uint8Array) {
        this.runtime = installWin64Runtime(machine, system, screen, file, system.executablePath, this.wake);
        screen.onFailure = error => this.fail(error);
    }

    private start(file: Uint8Array): void {
        // TLS callbacks already see this session's TID, GS and time source.
        this.restoreVirtual = this.clock.isVirtualTimeActive();
        this.clock.useWallTime();
        this.detachClock = this.clock.onClockChange(this.wake);
        this.entry = this.machine.load(file, undefined, "scheduled");
        let last = 0;
        this.screen.onPresented = interval => {
            const now = this.clock.nowMs();
            last = interval ? Math.max(now, last + interval * 1000 / 60) : now;
            this.machine.suspend({ kind: "sleep", milliseconds: last - now });
        };
    }

    currentThreadId(): number { return this.machine.activeContext.tid; }
    get quit() { return this.runtime.desktop.quit; }
    drainFiles(): Promise<void> { return this.runtime.drainFiles(); }

    status() {
        const registers = ["rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi",
            "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15"];
        return {
            architecture: "amd64", memory64: this.machine.memory64, entry: hex(this.entry),
            tid: this.currentThreadId(), rip: hex(this.machine.instructionPointer), faultAddress: this.faultAddress,
            resume: hex(this.machine.resumeAddress), rsp: hex(this.machine.call.rsp), slices: this.slices,
            paused: this.paused, ended: this.ended, exitCode: this.exitCode, fault: this.fault,
            cpu: { ...this.machine.stats }, desktop: { ...this.runtime.desktop.stats },
            heap: this.runtime.heap.snapshot(), threads: this.faultResources?.threads ?? this.runtime.threads.snapshot(),
            handles: this.faultResources?.handles ?? this.handleCount(), audio: { ...this.runtime.audio.stats },
            resolved: this.runtime.modules.resolved(), unresolved: this.runtime.modules.unresolved(),
            debug: debugOutputRing.recent(12),
            regs: Object.fromEntries(registers.map((name, i) => [name, hex(this.machine.call.reg(i))])),
            teb: hex(this.machine.call.teb), lastThunks: this.machine.imports.recent(),
            com: { ...this.runtime.com }, gpu: this.screen.getCounters(), modules: this.runtime.modules.snapshot(), trace: this.trace,
        };
    }

    pause() {
        this.paused = true;
        this.tick.cancel();
        this.machine.wallClock?.setRunning(false);
    }

    private handleCount(): number { return this.runtime.handles.count + this.runtime.threads.syncObjects.describeAll().length; }

    private stop() {
        this.pause();
        this.machine.wallClock?.dispose();
    }

    resume() {
        if (!this.paused || this.exiting || this.ended || this.disposed) return;
        this.paused = false;
        this.schedule();
    }

    private readonly wake = () => {
        if (this.disposed || this.ended || this.exiting) return;
        this.waitUntil = 0;
        this.schedule();
    };

    private schedule() {
        if (this.paused || this.ended || this.disposed) return;
        this.tick.schedule(this.waitUntil - this.clock.nowMs(), this.clock.getMode() === "manual");
    }

    private readonly run = async () => {
        if (this.paused || this.ended || this.disposed) return;
        if (this.waitUntil > this.clock.nowMs()) return this.schedule();
        try {
            ++this.slices;
            const edge = this.screen.withValidation(() => this.runtime.threads.run());
            if (edge.kind === "exit") {
                this.exiting = true;
                this.stop();
                await this.screen.whenValidated();
                if (this.disposed || this.ended) return;
                this.ended = true;
                this.exitCode = edge.exitCode;
                this.runtime.dispose();
                this.system.isExiting = true;
                this.system.postProcessExitWhenDurable({ exitCode: edge.exitCode, crashed: false });
                return;
            }
            this.waitUntil = edge.milliseconds === 0xffffffff ? Infinity : this.clock.nowMs() + edge.milliseconds;
            if (this.waitUntil === Infinity || (edge.milliseconds > 0 && this.clock.getMode() === "manual")) {
                this.machine.wallClock?.setRunning(false);
            }
            this.schedule();
        } catch (error) {
            this.fail(error);
        }
    };

    private fail(error: unknown) {
        if (this.disposed || this.ended) return;
        this.ended = true;
        this.stop();
        if (error instanceof Win64AccessViolation) this.faultAddress = hex(error.address);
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
        this.faultResources = { threads: this.runtime.threads.snapshot(), handles: this.handleCount() };
        this.system.reportGuestCrash({ reason: `Win64: ${this.fault}${trace ? " at " + trace : ""}`, eip: 0, threadId: this.machine.activeContext.tid });
    }

    dispose() {
        if (this.disposed) return;
        this.disposed = true;
        this.detachClock?.();
        if (this.restoreVirtual) this.clock.enableVirtualTime();
        this.stop();
        this.runtime.dispose();
        this.screen.dispose();
    }
}
