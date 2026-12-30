import { isAppleMobile } from "../../utils/apple-mobile";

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

/** A machine where a translation in the background takes its processor from the program, the renderer or the browser. */
const FEW_PROCESSORS = 4;
/** With fewer, the program needs the processor more than the next start does. */
const FEWEST_TO_IMPROVE = 4;

const processorCount = (reported: unknown) => Number.isInteger(reported) ? reported as number : 1;
const hasLittleMemory = (reported: unknown) => typeof reported === "number" && reported < FEWEST_GB;

type HostNavigator = { hardwareConcurrency?: unknown; deviceMemory?: unknown; userAgent?: string; maxTouchPoints?: number };

// @transient(what the page says about the device, applies to every session in this worker by design)
let pageIsOnAppleMobile = false;
/** The page knows an iPad, this worker does not (see isAppleMobile). */
export function noteAppleMobile(told: boolean): void { pageIsOnAppleMobile = told; }
export const onAppleMobile = () => pageIsOnAppleMobile;

/** How much of the processor the translations get that only make the next start faster. */
export interface PeAotRefreshPace {
    /** How many files one start translates again. The program's hot functions do not count. */
    most: number;
    /** They begin once no further file has asked for it for this long: the program is loaded then. */
    quietMs: number;
}

export function peAotHost(navigator: HostNavigator = globalThis.navigator ?? {}): PeAotHost {
    const { hardwareConcurrency, deviceMemory } = navigator;
    return {
        sharedMemory: typeof SharedArrayBuffer !== "undefined" && globalThis.crossOriginIsolated !== false,
        processors: hardwareConcurrency,
        // Safari does not report it, and iOS closes a page that takes too much.
        memoryGB: deviceMemory ?? (pageIsOnAppleMobile || isAppleMobile(navigator) ? 1 : undefined),
    };
}

/** Whether this host translates again what a bundle brought, or what only gets faster by it. Entries that its own translation lacks are added on any host. */
export function hostImprovesPeAot({ processors }: PeAotHost = peAotHost()): boolean {
    return processorCount(processors) >= FEWEST_TO_IMPROVE;
}

/** Whether this host finds out what a program spends its time in and translates that once more, while the program runs. */
export function hostRecordsHeat(host: PeAotHost = peAotHost()): boolean {
    return hostImprovesPeAot(host) && !hasLittleMemory(host.memoryGB);
}

/** Whether this host may build the module of hot functions from a list that it was given. That takes about 200 MB while the program runs. */
export function hostBuildsHotCode({ memoryGB }: PeAotHost = peAotHost()): boolean {
    return !hasLittleMemory(memoryGB);
}

/** The recording keeps one processor busy for 25 ms at a time. */
export function heatPauseMs({ processors }: PeAotHost = peAotHost()): number {
    return processorCount(processors) > FEW_PROCESSORS ? 200 : 800;
}

export function peAotRefreshPace({ processors, memoryGB }: PeAotHost): PeAotRefreshPace {
    // Every file that waits is held in memory, while the program loads its own.
    return processorCount(processors) > FEW_PROCESSORS && !hasLittleMemory(memoryGB) ? { most: Infinity, quietMs: 0 } : { most: 2, quietMs: 20_000 };
}

/**
 * How many threads translate a PE file of this size, the translating one included. The output does
 * not depend on it. A mode for hosts with little memory has to be chosen here too.
 */
export function peAotThreadCounts({ sharedMemory, processors, memoryGB }: PeAotHost, fileBytes: number): PeAotThreadCounts {
    const cores = processorCount(processors);
    if (!sharedMemory || cores < 2 || hasLittleMemory(memoryGB) || fileBytes < FEWEST_BYTES) return { waiting: 1, running: 1 };
    // In Chrome with 2, 4 and 8 processors, one thread for each was the fastest or within 10% of it, for files of 0.2 to 9 MB.
    return { waiting: Math.min(MOST_WAITING, cores), running: Math.min(MOST_RUNNING, Math.max(1, cores >> 2)) };
}
