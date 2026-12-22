import type { PeAotHelperStart, PeAotThreadMessage } from "./pe-aot-thread-protocol";
import type { WwtCompiler } from "./translator";

const START_TIMEOUT_MS = 2000;
const FAILURE_REPORT_MS = 250;

/**
 * The workers that help one PE translation. They end with the worker that started them, and nothing
 * here may terminate one: when their parent is terminated right after, Chrome keeps all of them, and
 * the shared heap, until the page is closed.
 */
export class PeAotThreads {
    private readonly failure: Promise<string>;

    private constructor(private readonly workers: readonly Worker[]) {
        this.failure = new Promise(resolve => {
            for (const worker of workers) {
                worker.onerror = event => resolve(event.message || "PE translation thread failed");
                worker.onmessage = ({ data }: MessageEvent<PeAotThreadMessage>) => {
                    if (data !== "ready") resolve(data.error);
                };
            }
        });
    }

    /**
     * Starts up to `count` workers. A browser needs the parent of a nested worker to load its script
     * and holds back messages to it until the parent has seen the script run. The parent is blocked
     * while it translates, so this waits until each worker has answered a message.
     */
    static async start(count: number): Promise<PeAotThreads | undefined> {
        const starting = Array.from({ length: count }, () => new Promise<Worker | undefined>(resolve => {
            let worker: Worker;
            try {
                worker = new Worker(new URL("./pe-aot-thread.worker.ts", import.meta.url), { type: "module" });
            } catch {
                resolve(undefined);
                return;
            }
            const give = (started: boolean) => {
                clearTimeout(timer);
                resolve(started ? worker : undefined);
            };
            const timer = setTimeout(() => give(false), START_TIMEOUT_MS);
            worker.onmessage = () => give(true);
            worker.onerror = () => give(false);
            worker.postMessage("wake");
        }));
        const workers = (await Promise.all(starting)).filter(worker => worker !== undefined);
        return workers.length ? new PeAotThreads(workers) : undefined;
    }

    /** Lets the workers help with the translations of `compiler`. */
    join(compiler: WwtCompiler, control: Int32Array<SharedArrayBuffer>): void {
        for (const worker of this.workers) worker.postMessage({ ...compiler.newThread(), control } satisfies PeAotHelperStart);
    }

    /** `error` ended a translation. If a thread caused that, its own error says more. */
    async explain(error: unknown): Promise<unknown> {
        const none = new Promise<undefined>(resolve => { setTimeout(resolve, FAILURE_REPORT_MS); });
        return await Promise.race([this.failure, none]) ?? error;
    }
}
