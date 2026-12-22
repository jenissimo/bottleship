import type { PeAotWork } from "./pe-aot-progress";
import { CONTROL_CELLS, HELPER_FAILED, HELPERS_ALLOWED } from "./pe-aot-thread-protocol";
import type { CodeWrites } from "./translator";

interface PeAotTranslation {
    module: WebAssembly.Module;
    cacheId: string;
    file: Uint8Array<ArrayBuffer>;
    profile: number[];
    inlineProfile?: Uint8Array<ArrayBuffer>;
    guestLimit: number;
    codeWrites?: CodeWrites;
}

export interface PeAotCompileRequest extends PeAotTranslation {
    /** Loads the same compiler built with threads, whose output is the same. Nothing means one thread. */
    loadThreaded?: () => Promise<WebAssembly.Module | undefined>;
}

export interface PeAotWorkerRequest extends PeAotTranslation {
    threads?: { module: WebAssembly.Module; count: number; control: Int32Array<SharedArrayBuffer> };
}

export interface PeAotCompileUpdate {
    type: "compiling";
    startedAt: number;
    work?: PeAotWork;
}

export type PeAotCompileMessage =
    | PeAotCompileUpdate
    | { type: "done"; wasm: Uint8Array<ArrayBuffer> }
    | { type: "error"; error: string };

// A cold linked translation is optional. Keep a pathological PE from delaying
// guest entry indefinitely; demand translation remains available on ABI 11.
const COLD_COMPILE_BUDGET_MS = 120_000;

export class PeAotCompileTimeoutError extends Error {
    constructor(readonly budgetMs: number) {
        super(`Cold PE translation exceeded ${budgetMs} ms; using demand translation`);
    }
}

export class PeAotCompileSkippedError extends Error {
    constructor() {
        super("Starting without foreground PE translation");
    }
}

const BACKGROUND_COMPILE_BUDGET_MS = 120_000;

interface CompileOptions {
    key?: string;
    publish?: (wasm: Uint8Array<ArrayBuffer>) => Promise<void>;
    budgetMs?: number;
    skipSignal?: AbortSignal;
    backgroundBudgetMs?: number;
    trackBackground?: (task: Promise<void>) => void;
}

interface CompileJob {
    result: Promise<Uint8Array<ArrayBuffer>>;
    stop: () => void;
    /** The program runs from now on: leave the processor to it. */
    yieldToGuest: () => void;
}

const FOREGROUND_THREADS = 12;
const BACKGROUND_THREADS = 3;
// A slow download must not take longer than what the threads save.
const THREADED_LOAD_BUDGET_MS = 3000;
// How long a translation whose helper trapped may take to say so itself.
const FAILURE_GRACE_MS = 1000;

/** Threads for a translation the player waits for, and for one beside the running program. */
export function peAotThreads(): { foreground: number; background: number } {
    if (typeof SharedArrayBuffer === "undefined" || globalThis.crossOriginIsolated === false) return { foreground: 1, background: 1 };
    const cores = (globalThis as { __wwtPeAotThreads?: number }).__wwtPeAotThreads ?? globalThis.navigator?.hardwareConcurrency ?? 1;
    return { foreground: Math.min(FOREGROUND_THREADS, cores), background: Math.min(BACKGROUND_THREADS, Math.max(1, cores >> 2)) };
}

/** Resolves when a helping thread has trapped, where the browser can tell. */
async function helperFailure(control: Int32Array<SharedArrayBuffer>): Promise<void> {
    const { waitAsync } = Atomics as unknown as { waitAsync?: (cells: Int32Array, index: number, value: number) => { value: unknown } };
    if (!waitAsync) return new Promise(() => {});
    await waitAsync(control, HELPER_FAILED, 0).value;
}

/** One worker's attempt at a translation. It has a control when threads may help, once their compiler is loaded. */
function startWorker(translation: PeAotTranslation, control: Int32Array<SharedArrayBuffer> | undefined,
    threaded: Promise<WebAssembly.Module | undefined> | undefined, onProgress: (update: PeAotCompileUpdate) => void): Omit<CompileJob, "yieldToGuest"> {
    const worker = new Worker(new URL("./pe-aot-compiler.worker.ts", import.meta.url), { type: "module" });
    let cancel!: () => void;
    let stopped = false;
    const result = new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
        cancel = () => reject(new Error("PE translation cancelled"));
        worker.onmessage = (event: MessageEvent<PeAotCompileMessage>) => {
            const message = event.data;
            switch (message.type) {
                case "compiling": onProgress(message); break;
                case "done": resolve(message.wasm); break;
                case "error": reject(new Error(message.error)); break;
            }
        };
        worker.onerror = event => reject(new Error(event.message || "PE translation worker failed"));
        worker.onmessageerror = () => reject(new Error("Could not read PE translation worker result"));
        // Keep the original bytes for the mapped-image verification before installation.
        if (!control) {
            worker.postMessage(translation satisfies PeAotWorkerRequest);
            return;
        }
        void threaded!.then(module => {
            if (stopped) return;
            // Fewer when the wait for this translation has ended meanwhile.
            const threads = module && { module, count: Atomics.load(control, HELPERS_ALLOWED) + 1, control };
            worker.postMessage({ ...translation, threads } satisfies PeAotWorkerRequest);
        });
        void helperFailure(control).then(() => {
            if (!stopped) setTimeout(() => reject(new Error("A thread of the PE translation failed")), FAILURE_GRACE_MS);
        });
    });
    const stop = () => {
        if (stopped) return;
        stopped = true;
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
        worker.terminate();
        cancel();
        // Ends the wait for a failure.
        if (control) Atomics.notify(control, HELPER_FAILED);
    };
    void result.then(stop, stop);
    return { result, stop };
}

function startCompile({ loadThreaded, ...translation }: PeAotCompileRequest, waiting: boolean,
    onProgress?: (update: PeAotCompileUpdate) => void): CompileJob {
    const { foreground, background } = peAotThreads();
    const count = waiting ? foreground : background;
    const report = (update: PeAotCompileUpdate) => onProgress?.(update);
    let control: Int32Array<SharedArrayBuffer> | undefined;
    let threaded: Promise<WebAssembly.Module | undefined> | undefined;
    if (loadThreaded && count > 1) {
        control = new Int32Array(new SharedArrayBuffer(CONTROL_CELLS * 4));
        control[HELPERS_ALLOWED] = count - 1;
        const late = new Promise<undefined>(resolve => { setTimeout(resolve, THREADED_LOAD_BUDGET_MS); });
        threaded = Promise.race([loadThreaded(), late]).catch(() => undefined);
    }
    let stopped = false;
    let attempt = startWorker(translation, control, threaded, report);
    const result = attempt.result.catch(async (error: unknown) => {
        if (stopped || !await threaded || stopped) throw error;
        // Threads take more memory and have stacks of their own: one thread may well succeed.
        console.warn(`[WWT AOT] translating again on one thread: ${String(error)}`);
        attempt = startWorker(translation, undefined, undefined, report);
        return attempt.result;
    });
    return {
        result,
        stop: () => {
            stopped = true;
            attempt.stop();
        },
        yieldToGuest: () => {
            onProgress = undefined;
            if (control) Atomics.store(control, HELPERS_ALLOWED, background - 1);
        },
    };
}

export class PeAotCompiler {
    private backgroundKey: string | undefined;
    private readonly active = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();

    private keepInBackground(job: CompileJob, key: string, publish: NonNullable<CompileOptions["publish"]>,
        budgetMs: number): Promise<void> {
        this.backgroundKey = key;
        const timer = setTimeout(job.stop, budgetMs);
        return job.result.then(
            async wasm => { clearTimeout(timer); await publish(wasm); },
            () => { clearTimeout(timer); },
        ).finally(() => {
            this.active.delete(key);
            this.backgroundKey = undefined;
        });
    }

    compile(request: PeAotCompileRequest, onProgress?: (update: PeAotCompileUpdate) => void,
        options: CompileOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
        const { key, publish, skipSignal, budgetMs = (globalThis as { __wwtPeAotBudgetMs?: number }).__wwtPeAotBudgetMs ?? COLD_COMPILE_BUDGET_MS, backgroundBudgetMs = BACKGROUND_COMPILE_BUDGET_MS } = options;
        if (skipSignal?.aborted) return Promise.reject(new PeAotCompileSkippedError());
        const existing = key === undefined ? undefined : this.active.get(key);
        if (existing) return existing;
        const job = startCompile(request, true, onProgress);
        const foreground = new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
            const finishWaiting = () => {
                clearTimeout(timer);
                skipSignal?.removeEventListener("abort", skip);
            };
            const defer = (reason: Error) => {
                finishWaiting();
                job.yieldToGuest();
                if (key !== undefined && publish && this.backgroundKey === undefined) {
                    const task = this.keepInBackground(job, key, publish, backgroundBudgetMs);
                    void task.catch(() => undefined);
                    options.trackBackground?.(task);
                } else {
                    if (key !== undefined) this.active.delete(key);
                    job.stop();
                }
                reject(reason);
            };
            const skip = () => defer(new PeAotCompileSkippedError());
            const timer = setTimeout(() => defer(new PeAotCompileTimeoutError(budgetMs)), budgetMs);
            skipSignal?.addEventListener("abort", skip, { once: true });
            void job.result.then(async wasm => {
                finishWaiting();
                if (key !== undefined && this.backgroundKey === key) return;
                resolve(wasm);
                try {
                    if (publish) await publish(wasm);
                } finally {
                    if (key !== undefined) this.active.delete(key);
                }
            }, error => {
                finishWaiting();
                reject(error);
                if (key !== undefined && this.active.get(key) === foreground && this.backgroundKey !== key) this.active.delete(key);
            }).catch(() => undefined);
        });
        if (key !== undefined) this.active.set(key, foreground);
        return foreground;
    }

    refresh(request: PeAotCompileRequest, key: string,
        publish: NonNullable<CompileOptions["publish"]>, budgetMs = BACKGROUND_COMPILE_BUDGET_MS): Promise<void> | undefined {
        if (this.backgroundKey !== undefined || this.active.has(key)) return;
        const job = startCompile(request, false);
        const defer = Promise.reject<Uint8Array<ArrayBuffer>>(new PeAotCompileTimeoutError(COLD_COMPILE_BUDGET_MS));
        void defer.catch(() => undefined);
        this.active.set(key, defer);
        return this.keepInBackground(job, key, publish, budgetMs);
    }
}
