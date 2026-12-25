import { afterEach, describe, expect, test } from "bun:test";
import { SecondProcessorChoice, type ThreadLoad } from "../../src/worker/core/scheduler/second-processor";
import { resolveWwtProcessors } from "../../src/worker/wwt/mode";

const WINDOW = 250;
const GAME = 1, RENDERER = 10, LOADER = 7;

/** Runs windows of a game where each thread, on the second processor, is served `rates` times per ms. */
function play(choice: SecondProcessorChoice, rates: Record<number, number>, loads: ThreadLoad[], windows: number, from = 0, current = 0): number[] {
    const chosen: number[] = [];
    for (let i = 0; i < windows; i++) {
        const mine = loads.find(load => load.id === current);
        current = choice.choose(loads, WINDOW, from + i * WINDOW, current, mine ? mine.ms * rates[current]! : 0);
        chosen.push(current);
    }
    return chosen;
}
const both = [{ id: GAME, ms: 200 }, { id: RENDERER, ms: 180 }, { id: LOADER, ms: 60 }];

describe("the thread for the second processor", () => {
    test("each of the two busiest gets a try, then the one that is served less often stays", () => {
        const chosen = play(new SecondProcessorChoice(), { [GAME]: 9, [RENDERER]: 3 }, both, 12);
        expect(chosen.slice(0, 2).sort()).toEqual([GAME, RENDERER]);
        expect(new Set(chosen.slice(2))).toEqual(new Set([RENDERER]));
    });

    test("two that need about the same do not take turns", () => {
        const chosen = play(new SecondProcessorChoice(), { [GAME]: 8, [RENDERER]: 7 }, both, 30);
        expect(new Set(chosen.slice(2)).size).toBe(1);
    });

    test("a thread that starts to need the main worker more often loses it", () => {
        const choice = new SecondProcessorChoice();
        const before = play(choice, { [GAME]: 9, [RENDERER]: 3 }, both, 6);
        expect(before.at(-1)).toBe(RENDERER);
        const after = play(choice, { [GAME]: 9, [RENDERER]: 40 }, both, 3, 6 * WINDOW, RENDERER);
        expect(after.at(-1)).toBe(GAME);
    });

    test("one busy thread stays with the main CPU", () => {
        const alone = [{ id: GAME, ms: 240 }, { id: RENDERER, ms: 5 }];
        expect(play(new SecondProcessorChoice(), { [GAME]: 1 }, alone, 5)).toEqual([0, 0, 0, 0, 0]);
        expect(play(new SecondProcessorChoice(), { [GAME]: 1 }, alone, 5, 0, GAME)).toEqual([0, 0, 0, 0, 0]);
    });

    test("a thread that is bound to the processor of another one never gets it", () => {
        const bound = both.map(load => ({ ...load, bound: load.id === RENDERER }));
        expect(new Set(play(new SecondProcessorChoice(), { [GAME]: 9, [RENDERER]: 3 }, bound, 12))).toEqual(new Set([GAME]));
        const all = both.map(load => ({ ...load, bound: true }));
        expect(play(new SecondProcessorChoice(), { [GAME]: 9, [RENDERER]: 3 }, all, 3, 0, GAME)).toEqual([0, 0, 0]);
    });

    test("a pair of other threads replaces one that has gone quiet", () => {
        const choice = new SecondProcessorChoice();
        play(choice, { [GAME]: 9, [RENDERER]: 3 }, both, 6);
        const loading = [{ id: GAME, ms: 200 }, { id: LOADER, ms: 200 }];
        expect(play(choice, { [GAME]: 9, [LOADER]: 2 }, loading, 6, 6 * WINDOW, RENDERER).at(-1)).toBe(LOADER);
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
