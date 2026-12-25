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
    /** Its thread signalled events that other threads wait for. */
    readonly signalled: boolean;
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
    /** The handles of the events signalled since the last call. */
    takeSignals(): number[];
    /** Whether its thread waits there for the event, and will take a signal by itself. */
    waitsFor(handle: number): boolean;
    /** Waits for a request or a signal, for at most that long. */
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
/** What serving one call costs the main CPU beside the work asked for: two thread switches and the way back into the translated code. Measured. */
const CALL_COST_MS = 0.05;
/** Moving a thread costs its translated frames, so it has to gain at least this share of the time. */
const CLEARLY_MORE = 0.05;
/** After this the game may do something else, and the other threads get another try. */
const TRIAL_VALID_MS = 30_000;
/** So does a thread that has this many times the work it had then. */
const MORE_WORK = 2;

/**
 * Chooses the thread for the second processor: of the busy ones the one that takes the most off the
 * main CPU beside what serving it costs there, or none. What a thread needs only shows there: on the main
 * CPU, native handlers answer most calls and nobody counts them. So each of them is tried for a window.
 */
export class SecondProcessorChoice {
    /** The share of the main CPU's time that a thread freed from its place there, when that was measured, and how long the thread ran then. */
    private readonly trials = new Map<number, { gain: number; at: number; ms: number }>();

    /** `away`: how long the thread `current` (0: none) ran on the second processor in this window, and how often it was served. */
    choose(loads: readonly ThreadLoad[], windowMs: number, now: number, current: number, away: { ms: number; calls: number }): number {
        const busy = loads.filter(load => load.ms >= windowMs * BUSY_SHARE).sort((a, b) => b.ms - a.ms);
        const tried = busy.find(load => load.id === current);
        if (tried) this.trials.set(current, { gain: (away.ms - away.calls * CALL_COST_MS) / windowMs, at: now, ms: tried.ms });
        // Alone it would only be served from farther away.
        if (busy.length < 2) return 0;
        const gains = new Map([[0, 0]]);
        for (const { id, ms, bound } of busy) {
            if (bound) continue;
            const trial = this.trials.get(id);
            if (!trial || now - trial.at >= TRIAL_VALID_MS || ms > trial.ms * MORE_WORK) return id;
            gains.set(id, trial.gain);
        }
        const [best, gain] = [...gains].reduce((a, b) => b[1] > a[1] ? b : a);
        const kept = gains.get(current);
        return kept !== undefined && gain - kept <= CLEARLY_MORE ? current : best;
    }
}
