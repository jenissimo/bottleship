/**
 * A processor that runs guest code in another worker, as the scheduler sees it. It has at most
 * one thread. Everything a thread asks the host for is served by the scheduler's own worker, with
 * the thread current and its registers in the CPU, so the host functions see one CPU as ever.
 */
export interface SecondProcessor {
    /** Can take a thread. */
    readonly idle: boolean;
    /** Its thread waits to be served. */
    readonly calling: boolean;
    /** Runs the thread whose registers are in the main CPU. */
    start(eip: number, threadId: number): void;
    /** Does what the thread asked for. Returns where it goes on. */
    serve(): number;
    /** Lets the served thread go on there. */
    resume(eip: number): void;
    /** The served thread stays with the main CPU, which gets its registers. */
    load(eip: number): void;
    /** The served thread left the processor: it waits, or has ended. */
    release(): void;
    /** Stops the thread at its next request. Returns the address to resume it at; `load` gives its registers. */
    stop(): number;
    /** Waits for a request, for at most that long. */
    wait(ms: number): boolean;
    /** Keeps the main CPU's registers over a use of them for another thread. */
    saveRegisters(): void;
    restoreRegisters(): void;
    /** Whether the code at `eip` may run there. */
    canRun(eip: number): boolean;
    /** Forgets the ranges below. */
    clearRanges(): void;
    /** Code in this range may run on one processor at a time. */
    addLockedRange(start: number, end: number): void;
    /** Code in this range runs on the main CPU only: it shares data with host functions. */
    addHomeRange(start: number, end: number): void;
    /** The trap of a contended EnterCriticalSection, where a processor may wait a moment for the other, and where to try again. */
    setContendedEnter(trap: number, retry: number): void;
    /** For how long its thread has run and how often it was served, since the last time this was asked. */
    takeLoad(): { ms: number; calls: number };
}

export interface ThreadLoad {
    id: number;
    /** How long it ran in the window. */
    ms: number;
    /** It may not run at the same time as another thread. */
    bound?: boolean;
}

/** A thread that runs less than this share of the time does not need a processor of its own. */
const BUSY_SHARE = 0.1;
/** Moving a thread costs its translated frames, so the numbers have to differ clearly. */
const CLEARLY_MORE = 1.5;
/** After this the game may do something else, and the other thread gets another try. */
const TRIAL_VALID_MS = 10_000;

/**
 * Chooses the thread for the second processor. Being served from the main worker costs time on both
 * processors, so of the two busiest threads it gets the one that needs it less often. What a thread
 * needs only shows there: on the main CPU, native handlers answer most calls and nobody counts them.
 * So each of the two is tried for a window.
 */
export class SecondProcessorChoice {
    /** How often a thread was served per ms of its time there, and when that was measured. */
    private readonly trials = new Map<number, { rate: number; at: number }>();

    /** `calls`: how often the thread `current` (0: none) was served in this window. */
    choose(loads: readonly ThreadLoad[], windowMs: number, now: number, current: number, calls: number): number {
        const busy = loads.filter(load => load.ms >= windowMs * BUSY_SHARE).sort((a, b) => b.ms - a.ms).slice(0, 2);
        const mine = busy.find(load => load.id === current);
        if (mine) this.trials.set(current, { rate: calls / mine.ms, at: now });
        const movable = busy.filter(load => !load.bound);
        // Alone it would only be served from farther away.
        if (busy.length < 2 || movable.length === 0) return 0;
        const rate = (id: number) => {
            const trial = this.trials.get(id);
            return trial && now - trial.at < TRIAL_VALID_MS ? trial.rate : undefined;
        };
        const untried = movable.find(load => rate(load.id) === undefined);
        if (untried) return untried.id;
        const [first, second = first] = movable.map(load => ({ id: load.id, rate: rate(load.id)! }));
        const better = first.rate <= second.rate ? first : second, other = better === first ? second : first;
        return other.id === current && other.rate <= better.rate * CLEARLY_MORE ? current : better.id;
    }
}
