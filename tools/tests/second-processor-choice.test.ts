import { afterEach, describe, expect, test } from "bun:test";
import { SecondProcessorChoice, type ThreadLoad } from "../../src/worker/core/scheduler/second-processor";
import { resolveWwtProcessors } from "../../src/worker/wwt/mode";

const WINDOW = 250;
const GAME = 1, RENDERER = 10, LOADER = 7;

type Away = Record<number, { ms: number; calls: number }>;
/** Runs windows of a game where each thread, on the second processor, runs and is served that much per window. */
function play(choice: SecondProcessorChoice, away: Away, loads: ThreadLoad[], windows: number, from = 0, current = 0): number[] {
    const chosen: number[] = [];
    for (let i = 0; i < windows; i++) {
        current = choice.choose(loads, WINDOW, from + i * WINDOW, current, away[current] ?? { ms: 0, calls: 0 });
        chosen.push(current);
    }
    return chosen;
}
const all = [{ id: GAME, ms: 200 }, { id: RENDERER, ms: 180 }, { id: LOADER, ms: 60 }];
/** Half-Life 2: the renderer is served 1.4 times as often per ms of its load, but hardly gets to run in between. */
const halfLife: Away = { [GAME]: { ms: 131, calls: 1560 }, [RENDERER]: { ms: 25, calls: 2250 } };

describe("the thread for the second processor", () => {
    test("each busy thread gets a try, then the one that takes the most off the main CPU stays", () => {
        const chosen = play(new SecondProcessorChoice(), halfLife, all, 12);
        expect(new Set(chosen.slice(0, 3))).toEqual(new Set([GAME, RENDERER, LOADER]));
        expect(new Set(chosen.slice(3))).toEqual(new Set([GAME]));
    });

    test("it need not be one of the two busiest", () => {
        const chosen = play(new SecondProcessorChoice(), { ...halfLife, [GAME]: { ms: 40, calls: 1500 }, [LOADER]: { ms: 55, calls: 100 } }, all, 12);
        expect(new Set(chosen.slice(3))).toEqual(new Set([LOADER]));
    });

    test("the result does not depend on who had it first", () => {
        for (const first of [GAME, RENDERER]) {
            expect(play(new SecondProcessorChoice(), halfLife, all, 12, 0, first).at(-1)).toBe(GAME);
        }
    });

    test("two that gain about the same do not take turns", () => {
        const chosen = play(new SecondProcessorChoice(), { [GAME]: { ms: 100, calls: 200 }, [RENDERER]: { ms: 105, calls: 250 } }, all, 30);
        expect(new Set(chosen.slice(3)).size).toBe(1);
    });

    test("none gets it if serving them costs more than they take off", () => {
        const choice = new SecondProcessorChoice(), costly = { [GAME]: { ms: 40, calls: 1500 }, [RENDERER]: { ms: 25, calls: 2250 }, [LOADER]: { ms: 10, calls: 700 } };
        expect(new Set(play(choice, costly, all, 40).slice(3))).toEqual(new Set([0]));
        // Later each gets another try.
        expect(new Set(play(choice, costly, all, 120, 40 * WINDOW))).toEqual(new Set([0, GAME, RENDERER, LOADER]));
    });

    test("a thread that starts to need the main worker more often loses it", () => {
        const choice = new SecondProcessorChoice();
        expect(play(choice, halfLife, all, 6).at(-1)).toBe(GAME);
        expect(play(choice, { ...halfLife, [GAME]: { ms: 60, calls: 3000 } }, all, 1, 6 * WINDOW, GAME)).toEqual([0]);
    });

    test("one busy thread stays with the main CPU", () => {
        const alone = [{ id: GAME, ms: 240 }, { id: RENDERER, ms: 5 }];
        expect(play(new SecondProcessorChoice(), halfLife, alone, 5)).toEqual([0, 0, 0, 0, 0]);
        expect(play(new SecondProcessorChoice(), halfLife, alone, 5, 0, GAME)).toEqual([0, 0, 0, 0, 0]);
    });

    test("a thread that is bound to the processor of another one never gets it", () => {
        const bound = all.map(load => ({ ...load, bound: load.id === RENDERER }));
        expect(new Set(play(new SecondProcessorChoice(), halfLife, bound, 12))).toEqual(new Set([GAME, LOADER]));
        const everyone = all.map(load => ({ ...load, bound: true }));
        expect(play(new SecondProcessorChoice(), halfLife, everyone, 3, 0, GAME)).toEqual([0, 0, 0]);
    });

    test("a thread that has much more work than before gets another try at once", () => {
        const choice = new SecondProcessorChoice();
        play(choice, halfLife, all, 6);
        const loading = [{ id: RENDERER, ms: 200 }, { id: LOADER, ms: 200 }];
        expect(play(choice, { ...halfLife, [LOADER]: { ms: 150, calls: 500 } }, loading, 6, 6 * WINDOW, GAME).at(-1)).toBe(LOADER);
    });
});
describe("the number of processors", () => {
    const flags = globalThis as { __guestProcessors?: unknown };
    afterEach(() => { delete flags.__guestProcessors; });

    test("is one unless the bundle asks for two in the Fast mode", () => {
        expect([undefined, 1, 2, 3, "2"].map(wanted => resolveWwtProcessors("fast", wanted))).toEqual([1, 1, 2, 1, 1]);
        expect(resolveWwtProcessors("protected", 2)).toBe(1);
    });

    test("the worker flag wins over the bundle", () => {
        flags.__guestProcessors = 1;
        expect(resolveWwtProcessors("fast", 2)).toBe(1);
        flags.__guestProcessors = 2;
        expect(resolveWwtProcessors("fast", undefined)).toBe(2);
    });
});
