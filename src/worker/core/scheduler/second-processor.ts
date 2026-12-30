/** For how long a thread ran on the second processor, and how often it was served there. */
export interface AwayLoad { ms: number; calls: number }

/**
 * A processor that runs guest code in another worker, as the scheduler sees it. It has at most one
 * thread at a time. Everything a thread asks the host for is served by the scheduler's own worker,
 * with the thread current and its registers in the CPU, so the host functions see one CPU as ever.
 */
export interface SecondProcessor {
    /** Makes sure that its worker starts. Returns whether it is there. */
    prepare(): boolean;
    /** Can take a thread. */
    readonly idle: boolean;
    /** Its thread waits to be served. */
    readonly calling: boolean;
    /** Its thread signalled events that other threads wait for. */
    readonly signalled: boolean;
    /** Runs the thread whose registers are in the main CPU. */
    start(eip: number, threadId: number): void;
    /** Does what the thread asked for. Returns where it goes on. Throws if it cannot, with its registers in the main CPU. */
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
    /** Whether threads take turns there, so that one that waits has to leave. */
    setShared(shared: boolean): void;
    /** Whether one of them waits until the processor has room, so that a thread there that yields gives it up. */
    setWanted(wanted: boolean): void;
    /** The load of each thread that was there since the last time this was asked. */
    takeLoads(): Map<number, AwayLoad>;
}

export interface ThreadLoad {
    id: number;
    /** How long it ran in the window. */
    ms: number;
    /** It may not run at the same time as another thread. */
    bound?: boolean;
}

export interface ThreadChoice {
    /** How often the threads for the second processor are chosen anew. */
    readonly windowMs: number;
    /** `current`: the threads that it may run. `away`: what each did there in this window. */
    choose(loads: readonly ThreadLoad[], windowMs: number, now: number, current: readonly number[], away: ReadonlyMap<number, AwayLoad>): number[];
}

/** A thread that runs less than this share of the time does not need a processor of its own. */
const BUSY_SHARE = 0.1;
/** Next to a thread with more than this many times its load, a busy thread is a helper too, and stays one down to the second. */
const HELPER_RATIO = 2, STILL_HELPER_RATIO = 1.5;
/** A thread that runs less than this is not worth a move. */
const HELPER_SHARE = 0.01;
/** For how long the calls of a helper are counted before they are weighed against its time. */
const HELPER_TRIAL_MS = 1000;
/** What serving one call costs the main CPU beside the work asked for: two thread switches and the way back into the translated code. Measured. */
const CALL_COST_MS = 0.05;
/** Moving a thread costs its translated frames, so it has to gain at least this share of the time. */
const CLEARLY_MORE = 0.05;
/** After this the game may do something else, and the other threads get another try. */
const TRIAL_VALID_MS = 30_000;
/** So does a thread that has this many times the work it had then. */
const MORE_WORK = 2;

/**
 * Chooses the threads for the second processor. What a thread needs only shows there: on the main CPU,
 * native handlers answer most calls and nobody counts them.
 *
 * Of several busy threads it is the one that takes the most off the main CPU beside what serving it costs
 * there, or none. Each of them is tried for a window. If one thread has most of the work, that one stays
 * with the main CPU, and all others that take more off it than they cost share the second processor. But
 * if a busy one of them costs more, that one stays, and the first may be the one to go.
 */
export class SecondProcessorChoice implements ThreadChoice {
    readonly windowMs = 250;
    /** The share of the main CPU's time that a thread freed from its place there, when that was measured, and how long the thread ran then. */
    private readonly trials = new Map<number, { gain: number; at: number; ms: number }>();
    /** What a helper did on the second processor since then, or since when it may not go there. */
    private readonly helpers = new Map<number, AwayLoad & { since: number; refused: boolean }>();
    /** How long each thread on the main CPU ran in the last window. */
    private atHome = new Map<number, number>();
    private sharing = false;

    choose(loads: readonly ThreadLoad[], windowMs: number, now: number, current: readonly number[], away: ReadonlyMap<number, AwayLoad>): number[] {
        const { atHome } = this;
        this.atHome = new Map(loads.filter(({ id }) => !current.includes(id)).map(({ id, ms }) => [id, ms]));
        // A thread that is served often waits for most of its first window there, and nobody counts that. It has no less work than before.
        loads = loads.map(load => ({ ...load, ms: Math.max(load.ms, this.atHome.has(load.id) ? 0 : atHome.get(load.id) ?? 0) }));
        const busy = loads.filter(load => load.ms >= windowMs * BUSY_SHARE).sort((a, b) => b.ms - a.ms);
        // An idle main CPU has nothing to give away.
        if (busy.length === 0) return [];
        this.sharing = busy.length === 1 || busy[0]!.ms > (this.sharing ? STILL_HELPER_RATIO : HELPER_RATIO) * busy[1]!.ms;
        if (this.sharing) {
            const chosen = this.chooseHelpers(loads, busy[0]!.id, windowMs, now, current, away);
            if (!busy.some(load => this.helpers.get(load.id)?.refused)) return chosen;
        }
        // One that shared the processor could not show what it takes off.
        const chosen = this.chooseOne(busy, windowMs, now, current.length === 1 ? current[0]! : 0, away);
        return chosen ? [chosen] : [];
    }

    private chooseHelpers(loads: readonly ThreadLoad[], main: number, windowMs: number, now: number, current: readonly number[], away: ReadonlyMap<number, AwayLoad>): number[] {
        for (const id of this.helpers.keys()) if (!loads.some(load => load.id === id)) this.helpers.delete(id);
        const chosen: number[] = [];
        for (const { id, ms, bound } of loads) {
            if (id === main || bound) continue;
            let helper = this.helpers.get(id);
            if (helper?.refused && now - helper.since >= TRIAL_VALID_MS) helper = undefined;
            // It stays when it has less to do for a while: to call it back costs more.
            if (!helper && !current.includes(id) && ms < windowMs * HELPER_SHARE) continue;
            if (!helper) this.helpers.set(id, helper = { ms: 0, calls: 0, since: now, refused: false });
            const did = away.get(id);
            if (did) {
                helper.ms += did.ms;
                helper.calls += did.calls;
            }
            if (!helper.refused && now - helper.since >= HELPER_TRIAL_MS) {
                Object.assign(helper, { ms: 0, calls: 0, since: now, refused: helper.ms < helper.calls * CALL_COST_MS });
            }
            if (!helper.refused) chosen.push(id);
        }
        return chosen;
    }

    private chooseOne(busy: readonly ThreadLoad[], windowMs: number, now: number, current: number, away: ReadonlyMap<number, AwayLoad>): number {
        const tried = busy.find(load => load.id === current);
        if (tried) {
            const did = away.get(current) ?? { ms: 0, calls: 0 };
            this.trials.set(current, { gain: (did.ms - did.calls * CALL_COST_MS) / windowMs, at: now, ms: tried.ms });
        }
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
