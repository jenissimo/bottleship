import type { HeatSource } from "./heat-sampler";
import { publishWwtWallTick } from "./wall-clock-tick";

export const WWT_WALL_QUANTUM_MS = 20;
// Returning control to the worker for timers and messages need not rotate guest threads.
export const WWT_SLICE_MS = 5;

export function wwtSliceMs(timerBudgetMs: number): number {
    return timerBudgetMs > 0 ? Math.min(timerBudgetMs, WWT_SLICE_MS) : WWT_SLICE_MS;
}

// The fast preemption check compares unsigned millisecond values.
// Rotate the epoch between guest slices, while no translated code is active.
const EPOCH_END = 0xffff0000;

export class WwtWallClock {
    private worker?: Worker;
    private error?: Error;
    private resetting = false;
    private running = false;
    /** `performance.now()` when the tick was 0. */
    origin = 0;
    private readonly cell: Uint32Array;

    constructor(memory: WebAssembly.Memory, readonly address: number) {
        this.cell = new Uint32Array(memory.buffer, address, 1);
    }

    async init(): Promise<void> {
        const worker = new Worker(new URL("./wall-clock.worker.ts", import.meta.url), { type: "module" });
        this.worker = worker;
        try {
            await new Promise<void>((resolve, reject) => {
                const timeout = setTimeout(() => reject(new Error("WWT clock did not initialize")), 5000);
                worker.onmessage = ({ data }) => {
                    if (data !== "ready") return;
                    clearTimeout(timeout);
                    this.resetting = false;
                    this.publish(performance.now());
                    resolve();
                };
                worker.onerror = event => {
                    clearTimeout(timeout);
                    this.error = new Error(event.message || "WWT clock worker failed");
                    reject(this.error);
                };
                this.origin = performance.now();
                worker.postMessage({ buffer: this.cell.buffer, address: this.address });
            });
        } catch (error) {
            this.dispose();
            throw error;
        }
    }

    recordHeat(source: HeatSource): void { this.worker?.postMessage({ heat: source }); }

    takeHeat(): Promise<unknown> {
        const { worker } = this;
        return new Promise(resolve => {
            const listener = ({ data }: MessageEvent) => {
                if (!data?.heat) return;
                worker!.removeEventListener("message", listener);
                resolve(data.heat);
            };
            worker!.addEventListener("message", listener);
            worker!.postMessage("heat");
        });
    }

    setRunning(running: boolean): void {
        if (this.running === running) return;
        this.running = running;
        this.worker?.postMessage(running ? "resume" : "pause");
    }

    arm(durationMs: number): number | undefined {
        if (this.error) throw this.error;
        if (this.resetting) return undefined;
        const now = this.now();
        if (now >= EPOCH_END) {
            this.reset();
            return undefined;
        }
        return now + Math.ceil(durationMs);
    }

    now(): number { return Atomics.load(this.cell, 0); }

    publish(now: number): void {
        if (this.worker && !this.resetting) publishWwtWallTick(this.cell, now - this.origin);
    }

    reset(): void {
        if (this.resetting) return;
        if (!this.worker) {
            Atomics.store(this.cell, 0, 0);
            return;
        }
        this.resetting = true;
        this.origin = performance.now();
        this.worker.postMessage("reset");
    }

    dispose(): void {
        this.worker?.terminate();
        this.worker = undefined;
        this.running = false;
    }
}
