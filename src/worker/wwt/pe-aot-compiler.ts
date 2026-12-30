import type { PeAotWork } from "./pe-aot-progress";
import { peAotHost, peAotRefreshPace, peAotThreadCounts } from "./pe-aot-thread-count";
import type { PeAotHelperRequest, PeAotThreadError } from "./pe-aot-thread-protocol";
import type { CodeWrites, HotCodeInput } from "./translator";

interface HotTranslation {
    module: WebAssembly.Module;
    cacheId: string;
    hot: HotCodeInput;
    guestLimit: number;
    atomics?: boolean;
}

interface PeAotTranslation {
    module: WebAssembly.Module;
    cacheId: string;
    file: Uint8Array<ArrayBuffer>;
    profile: number[];
    inlineProfile?: Uint8Array<ArrayBuffer>;
    usualTargets?: Uint8Array<ArrayBuffer>;
    guestLimit: number;
    codeWrites?: CodeWrites;
    /** WwtCompiler.atomics */
    atomics?: boolean;
    /** WwtCompiler.recordCalls */
    recordCalls?: boolean;
}

export interface PeAotCompileRequest extends PeAotTranslation {
    /** Loads the same compiler built with threads, whose output is the same. Nothing means one thread. */
    loadThreaded?: () => Promise<WebAssembly.Module | undefined>;
}

/** Always on one thread: it takes a second, and the program runs meanwhile. */
export interface HotCompileRequest extends HotTranslation {
    loadThreaded?: undefined;
}

export type PeAotWorkerRequest = HotTranslation | PeAotImageRequest;

export interface PeAotImageRequest extends PeAotTranslation {
    /** A port to each helping thread. */
    threads?: { module: WebAssembly.Module; ports: MessagePort[] };
}

export interface PeAotCompileUpdate {
    type: "compiling";
    startedAt: number;
    work?: PeAotWork;
}

export type PeAotCompileMessage =
    | PeAotCompileUpdate
    | { type: "done"; wasm: Uint8Array<ArrayBuffer> }
    /** `refused`: the compiler looked at the file and cannot translate it. */
    | { type: "error"; error: string; refused?: boolean };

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

class PeAotRefusedError extends Error {}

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

// A slow download must not take longer than what the threads save.
const LOAD_BUDGET_MS_PER_MB = 500;

/** The threads that may help with a translation, once their compiler is loaded. */
interface Helpers {
    allowed: Int32Array<SharedArrayBuffer>;
    module: Promise<WebAssembly.Module | undefined>;
}

/** One attempt at a translation, with workers of its own. */
function startWorkers(translation: PeAotTranslation | HotTranslation, helpers: Helpers | undefined,
    onProgress: (update: PeAotCompileUpdate) => void): Omit<CompileJob, "yieldToGuest"> {
    const worker = new Worker(new URL("./pe-aot-compiler.worker.ts", import.meta.url), { type: "module" });
    const workers = [worker];
    let stop!: () => void;
    const result = new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
        let stopped = false;
        stop = () => {
            if (stopped) return;
            stopped = true;
            for (const started of workers) {
                started.onmessage = started.onerror = started.onmessageerror = null;
                started.terminate();
            }
            reject(new Error("PE translation cancelled"));
        };
        // Not from the translation's worker: Chrome can keep a worker that ends together with its own
        // workers, and with it the shared heap, until the page is closed. The heap does not pass
        // through here either, where it would live until the next garbage collection.
        const startHelper = (allowed: Helpers["allowed"]): MessagePort => {
            const helper = new Worker(new URL("./pe-aot-thread.worker.ts", import.meta.url), { type: "module" });
            const { port1, port2 } = new MessageChannel();
            helper.onmessage = ({ data }: MessageEvent<PeAotThreadError>) => reject(new Error(data.error));
            helper.postMessage({ port: port1, allowed } satisfies PeAotHelperRequest, [port1]);
            workers.push(helper);
            return port2;
        };
        worker.onmessage = (event: MessageEvent<PeAotCompileMessage>) => {
            const message = event.data;
            switch (message.type) {
                case "compiling": onProgress(message); break;
                case "done": resolve(message.wasm); break;
                case "error": reject(message.refused ? new PeAotRefusedError(message.error) : new Error(message.error)); break;
            }
        };
        worker.onerror = event => reject(new Error(event.message || "PE translation worker failed"));
        worker.onmessageerror = () => reject(new Error("Could not read PE translation worker result"));
        // Keep the original bytes for the mapped-image verification before installation.
        if (!helpers) {
            worker.postMessage(translation satisfies PeAotWorkerRequest);
            return;
        }
        void helpers.module.then(module => {
            if (stopped) return;
            // Fewer when the wait for this translation has ended meanwhile.
            const count = module ? Atomics.load(helpers.allowed, 0) : 0;
            const ports = Array.from({ length: count }, () => startHelper(helpers.allowed));
            const threads = module && count ? { module, ports } : undefined;
            worker.postMessage({ ...translation, threads } satisfies PeAotWorkerRequest, ports);
        });
    });
    void result.then(stop, stop);
    return { result, stop };
}

function startCompile({ loadThreaded, ...translation }: PeAotCompileRequest | HotCompileRequest, waiting: boolean,
    onProgress: ((update: PeAotCompileUpdate) => void) | undefined, onThreadsFailed: () => void): CompileJob {
    const forced = (globalThis as { __wwtPeAotThreads?: number }).__wwtPeAotThreads;
    const fileBytes = "hot" in translation ? 0 : translation.file.length;
    const counts = forced ? { waiting: forced, running: forced } : peAotThreadCounts(peAotHost(), fileBytes);
    const count = waiting ? counts.waiting : counts.running;
    const report = (update: PeAotCompileUpdate) => onProgress?.(update);
    let helpers: Helpers | undefined;
    if (loadThreaded && count > 1) {
        const late = new Promise<undefined>(resolve => { setTimeout(resolve, fileBytes / 2 ** 20 * LOAD_BUDGET_MS_PER_MB); });
        helpers = {
            allowed: new Int32Array(new SharedArrayBuffer(4)).fill(count - 1),
            module: Promise.race([loadThreaded(), late]).catch(() => undefined),
        };
    }
    let stopped = false;
    let attempt = startWorkers(translation, helpers, report);
    const result = attempt.result.catch(async (error: unknown) => {
        if (stopped || error instanceof PeAotRefusedError || !await helpers?.module || stopped) throw error;
        // Threads take more memory and have stacks of their own: one thread may well succeed.
        onThreadsFailed();
        console.warn(`[WWT AOT] translating again on one thread: ${String(error)}`);
        attempt = startWorkers(translation, undefined, report);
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
            if (helpers) Atomics.store(helpers.allowed, 0, counts.running - 1);
        },
    };
}

interface QueuedRefresh {
    /** What the next start gains by it, for comparison only. */
    gain: number;
    /** One of those that `PeAotRefreshPace.most` counts. */
    counted: boolean;
    start: () => void;
    drop: () => void;
}

export class PeAotCompiler {
    private backgroundKey: string | undefined;
    private readonly active = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();
    private readonly queued = new Map<string, QueuedRefresh>();
    private refreshes = 0;
    private quietTimer: ReturnType<typeof setTimeout> | undefined;
    // What stopped them, mostly a lack of memory, would stop them again with the next file.
    private threadsFailed = false;

    constructor(private readonly pace = peAotRefreshPace(peAotHost())) {}

    private start(request: PeAotCompileRequest | HotCompileRequest, waiting: boolean, onProgress?: (update: PeAotCompileUpdate) => void): CompileJob {
        const allowed = this.threadsFailed ? { ...request, loadThreaded: undefined } : request;
        return startCompile(allowed, waiting, onProgress, () => { this.threadsFailed = true; });
    }

    private keepInBackground(job: CompileJob, key: string, publish: NonNullable<CompileOptions["publish"]>,
        budgetMs: number): Promise<void> {
        this.backgroundKey = key;
        const timer = setTimeout(job.stop, budgetMs);
        return job.result.then(
            async wasm => { clearTimeout(timer); await publish(wasm); },
            error => { clearTimeout(timer); console.warn(`[WWT AOT] no translation in the background: ${String(error)}`); },
        ).finally(() => {
            this.active.delete(key);
            this.backgroundKey = undefined;
            if (this.quietTimer === undefined) this.startQueued();
        });
    }

    compile(request: PeAotCompileRequest, onProgress?: (update: PeAotCompileUpdate) => void,
        options: CompileOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
        const { key, publish, skipSignal, budgetMs = (globalThis as { __wwtPeAotBudgetMs?: number }).__wwtPeAotBudgetMs ?? COLD_COMPILE_BUDGET_MS, backgroundBudgetMs = BACKGROUND_COMPILE_BUDGET_MS } = options;
        if (skipSignal?.aborted) return Promise.reject(new PeAotCompileSkippedError());
        const existing = key === undefined ? undefined : this.active.get(key);
        if (existing) return existing;
        const job = this.start(request, true, onProgress);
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

    /**
     * Translates a file again while the program runs, for the next start. One at a time, the largest
     * gain first. Resolves once it is stored or this start will not get to it. This start already gains
     * by its hot functions, so they come on top of the files.
     */
    refresh(request: PeAotCompileRequest | HotCompileRequest, key: string, publish: NonNullable<CompileOptions["publish"]>,
        gain = 0, budgetMs = BACKGROUND_COMPILE_BUDGET_MS): Promise<void> | undefined {
        if (this.active.has(key) || this.queued.has(key)) return;
        return new Promise(resolve => {
            const start = () => {
                const job = this.start(request, false);
                const defer = Promise.reject<Uint8Array<ArrayBuffer>>(new PeAotCompileTimeoutError(COLD_COMPILE_BUDGET_MS));
                void defer.catch(() => undefined);
                this.active.set(key, defer);
                resolve(this.keepInBackground(job, key, publish, budgetMs));
            };
            this.queued.set(key, { gain, counted: !("hot" in request), start, drop: resolve });
            // A waiting one holds its whole file in memory.
            if (this.countedInQueue().length > this.pace.most - this.refreshes) this.dropLeast();
            clearTimeout(this.quietTimer);
            this.quietTimer = undefined;
            if (!this.pace.quietMs) return this.startQueued();
            this.quietTimer = setTimeout(() => {
                this.quietTimer = undefined;
                this.startQueued();
            }, this.pace.quietMs);
        });
    }

    private startQueued(): void {
        if (this.backgroundKey !== undefined || !this.queued.size) return;
        const [key, next] = [...this.queued].reduce((best, entry) => entry[1].gain > best[1].gain ? entry : best);
        this.queued.delete(key);
        if (next.counted) this.refreshes++;
        next.start();
    }

    private countedInQueue(): [string, QueuedRefresh][] {
        return [...this.queued].filter(([, { counted }]) => counted);
    }

    private dropLeast(): void {
        const [key, { drop }] = this.countedInQueue().reduce((least, entry) => entry[1].gain < least[1].gain ? entry : least);
        this.queued.delete(key);
        drop();
    }

    /** The program has ended: what it queued is not worth the processor of the next one. */
    endProgram(): void {
        clearTimeout(this.quietTimer);
        this.quietTimer = undefined;
        for (const { drop } of this.queued.values()) drop();
        this.queued.clear();
        this.refreshes = 0;
    }
}
