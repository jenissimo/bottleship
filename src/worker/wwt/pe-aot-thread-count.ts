export interface PeAotHost {
    /** Several workers can use one WebAssembly memory. */
    sharedMemory: boolean;
    /** What the browser reports, which may be missing or odd. */
    processors: unknown;
    memoryGB: unknown;
}

export interface PeAotThreadCounts {
    /** While the player waits for the translation. */
    waiting: number;
    /** While the program runs. */
    running: number;
}

// A smaller file takes one thread less time than loading the threaded compiler does.
const FEWEST_BYTES = 128 << 10;
// Threads took 40 to 175 MB more, for files of 0.2 to 9 MB.
const FEWEST_GB = 4;
const MOST_WAITING = 8;
const MOST_RUNNING = 3;

type HostNavigator = { hardwareConcurrency?: unknown; deviceMemory?: unknown; userAgent?: string };

export function peAotHost(navigator: HostNavigator = globalThis.navigator ?? {}): PeAotHost {
    const { hardwareConcurrency, deviceMemory, userAgent = "" } = navigator;
    return {
        sharedMemory: typeof SharedArrayBuffer !== "undefined" && globalThis.crossOriginIsolated !== false,
        processors: hardwareConcurrency,
        // Safari does not report it, and iOS closes a page that takes too much.
        memoryGB: deviceMemory ?? (/iPhone|iPad|iPod/.test(userAgent) ? 1 : undefined),
    };
}

/**
 * How many threads translate a PE file of this size, the translating one included. The output does
 * not depend on it. A mode for hosts with little memory has to be chosen here too.
 */
export function peAotThreadCounts({ sharedMemory, processors, memoryGB }: PeAotHost, fileBytes: number): PeAotThreadCounts {
    const cores = Number.isInteger(processors) ? processors as number : 1;
    const littleMemory = typeof memoryGB === "number" && memoryGB < FEWEST_GB;
    if (!sharedMemory || cores < 2 || littleMemory || fileBytes < FEWEST_BYTES) return { waiting: 1, running: 1 };
    // In Chrome with 2, 4 and 8 processors, one thread for each was the fastest or within 10% of it, for files of 0.2 to 9 MB.
    return { waiting: Math.min(MOST_WAITING, cores), running: Math.min(MOST_RUNNING, Math.max(1, cores >> 2)) };
}
