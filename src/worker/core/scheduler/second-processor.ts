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
    /** Code in this range may run on one processor at a time. */
    addLockedRange(start: number, end: number): void;
    /** Code in this range runs on the main CPU only: it shares data with host functions. */
    addHomeRange(start: number, end: number): void;
    /** The trap of a contended EnterCriticalSection, where a processor may wait a moment for the other, and where to try again. */
    setContendedEnter(trap: number, retry: number): void;
    /** Milliseconds that its thread has run since the last time this was asked. */
    takeBusyMs(): number;
}

export interface ThreadLoad {
    id: number;
    /** How long it ran in the window. */
    ms: number;
    /** How often it asked the host for something. */
    hostCalls: number;
}

/** A thread that runs less than this share of the time does not need a processor of its own. */
const BUSY_SHARE = 0.1;
/** Moving a thread costs its translated frames, so the numbers have to differ clearly. */
const CLEARLY_MORE = 1.5;

/**
 * The thread for the second processor, 0 for none. A host call from there costs more than one from
 * the main worker, so of the two busiest threads it gets the one that makes fewer.
 */
export function chooseSecondProcessorThread(loads: readonly ThreadLoad[], windowMs: number, current: number): number {
    const busy = loads.filter(load => load.ms >= windowMs * BUSY_SHARE).sort((a, b) => b.ms - a.ms);
    if (busy.length < 2) return current;
    const [first, second] = busy;
    const now = first.id === current ? first : second.id === current ? second : undefined;
    if (now) {
        const other = now === first ? second : first;
        return now.hostCalls > other.hostCalls * CLEARLY_MORE ? other.id : current;
    }
    return first.hostCalls < second.hostCalls ? first.id : second.id;
}
