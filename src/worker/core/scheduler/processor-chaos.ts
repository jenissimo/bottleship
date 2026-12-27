import type { ThreadChoice, ThreadLoad } from "./second-processor";

/** Longer than most of what one processor does between two looks at the other. */
const LONGEST_WAIT_MS = 0.05;
/** One native handler in so many waits: a game calls them a hundred thousand times per second. */
const HANDLERS_PER_WAIT = 64;
const SHORTEST_WINDOW_MS = 2, LONGEST_WINDOW_MS = 40;

/**
 * Makes orders of two processors common that are rare otherwise, so that a race shows in a minute and not
 * once in a week: random waits wherever one processor tells the other something, and other threads on the
 * second one every few milliseconds. For tests: the worker flag `__processorChaos` switches it on.
 */
export function processorChaos(): boolean {
    return (globalThis as { __processorChaos?: unknown }).__processorChaos === true;
}

/** Keeps the processor busy for a random time. */
export function chaoticWait(): void {
    const end = performance.now() + Math.random() * LONGEST_WAIT_MS;
    while (performance.now() < end);
}

/** The native handlers with a wait before some of the calls. */
export function chaoticHandlers(dispatch: (...args: number[]) => number): (...args: number[]) => number {
    return (...args) => {
        if (Math.random() * HANDLERS_PER_WAIT < 1) chaoticWait();
        return dispatch(...args);
    };
}

/** Sends any threads to the second processor, for a short random time each. */
export class ChaoticChoice implements ThreadChoice {
    windowMs = SHORTEST_WINDOW_MS;

    choose(loads: readonly ThreadLoad[]): number[] {
        this.windowMs = SHORTEST_WINDOW_MS + Math.random() * (LONGEST_WINDOW_MS - SHORTEST_WINDOW_MS);
        return loads.filter(load => !load.bound && Math.random() < 0.5).map(load => load.id);
    }
}