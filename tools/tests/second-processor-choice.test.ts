import { afterEach, describe, expect, test } from "bun:test";
import { SecondProcessorChoice, type AwayLoad, type ThreadLoad } from "../../src/worker/core/scheduler/second-processor";
import { hostKeepsX86Order, processorsAreLeftToHost, resolveWwtProcessors, type ProcessorConditions } from "../../src/worker/wwt/processors/processor-count";
import { peWithImports } from "./helpers/pe-with-imports";

const WINDOW = 250;
const GAME = 1, RENDERER = 10, LOADER = 7;

type Away = Record<number, AwayLoad>;
/** Runs windows of a game where each thread, on the second processor, runs and is served that much per window. */
function playAll(choice: SecondProcessorChoice, away: Away, loads: ThreadLoad[], windows: number, from = 0, current: number[] = []): number[][] {
    const chosen: number[][] = [];
    for (let i = 0; i < windows; i++) {
        const did = new Map(current.filter(id => away[id]).map(id => [id, away[id]!]));
        chosen.push(current = choice.choose(loads, WINDOW, from + i * WINDOW, current, did));
    }
    return chosen;
}
/** The same where the processor gets one thread at most, 0 for none. */
function play(choice: SecondProcessorChoice, away: Away, loads: ThreadLoad[], windows: number, from = 0, current = 0): number[] {
    return playAll(choice, away, loads, windows, from, current ? [current] : []).map(ids => {
        expect(ids.length).toBeLessThan(2);
        return ids[0] ?? 0;
    });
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

    test("a thread that waits there for the main worker is not tried again because it does more at home", () => {
        // Served that often it runs for 40 ms of the 180 that it has at home.
        const choice = new SecondProcessorChoice(), chosen: string[] = [];
        for (let i = 0, current: number[] = []; i < 480; i++) {
            const loads = all.map(load => load.id === RENDERER && current.includes(RENDERER) ? { ...load, ms: 40 } : load);
            current = playAll(choice, halfLife, loads, 1, i * WINDOW, current)[0]!;
            chosen.push(current.join());
        }
        const changes = chosen.filter((ids, i) => i && ids !== chosen[i - 1]).length;
        // Two minutes with a try of the two others every thirty seconds.
        expect(changes).toBeLessThanOrEqual(3 + 4 * 3);
        expect(chosen.filter(ids => ids === String(GAME)).length).toBeGreaterThan(460);
    });

    test("one busy thread stays with the main CPU", () => {
        const alone = [{ id: GAME, ms: 240 }, { id: RENDERER, ms: 2 }];
        expect(play(new SecondProcessorChoice(), halfLife, alone, 5)).toEqual([0, 0, 0, 0, 0]);
        expect(play(new SecondProcessorChoice(), halfLife, alone, 5, 0, GAME)).toEqual([0, 0, 0, 0, 0]);
    });

    /** Crysis: one thread has most of the work, the sound mixer and the others a few percent each. */
    const MIXER = 7, STREAM = 18, PHYSICS = 19, crysis = [{ id: GAME, ms: 190 }, { id: MIXER, ms: 12 }, { id: STREAM, ms: 4 }, { id: PHYSICS, ms: 8 }];
    const cheap: Away = { [MIXER]: { ms: 11, calls: 60 }, [STREAM]: { ms: 4, calls: 20 }, [PHYSICS]: { ms: 8, calls: 10 } };

    test("the small threads beside one with most of the work share it", () => {
        expect(playAll(new SecondProcessorChoice(), cheap, crysis, 60)).toEqual(Array(60).fill([MIXER, STREAM, PHYSICS]));
    });

    test("so does a busy one, as long as the other has more than twice its work", () => {
        const bursts = crysis.map(load => load.id === PHYSICS ? { ...load, ms: 80 } : load);
        expect(playAll(new SecondProcessorChoice(), { ...cheap, [PHYSICS]: { ms: 80, calls: 10 } }, bursts, 5)).toEqual(Array(5).fill([MIXER, STREAM, PHYSICS]));
    });

    test("the one with most of the work goes instead if the other busy one costs too much there", () => {
        const loads = [{ id: GAME, ms: 200 }, { id: RENDERER, ms: 80 }];
        expect(play(new SecondProcessorChoice(), halfLife, loads, 12).slice(7)).toEqual(Array(5).fill(GAME));
    });

    test("loads near the limit do not make the threads change places", () => {
        const choice = new SecondProcessorChoice(), away = { ...cheap, [PHYSICS]: { ms: 80, calls: 10 } };
        for (let i = 0, current: number[] = []; i < 20; i++) {
            [current] = playAll(choice, away, [{ id: GAME, ms: 190 }, { id: PHYSICS, ms: i & 1 ? 100 : 90 }], 1, i * WINDOW, current) as [number[]];
            expect(current).toEqual([PHYSICS]);
        }
    });

    test("a small thread that costs more than it takes off goes back, and gets another try later", () => {
        const choice = new SecondProcessorChoice(), chatty = { ...cheap, [STREAM]: { ms: 4, calls: 200 } };
        const chosen = playAll(choice, chatty, crysis, 125);
        expect(chosen[3]).toEqual([MIXER, STREAM, PHYSICS]);
        expect(chosen.slice(5, 120)).toEqual(Array(115).fill([MIXER, PHYSICS]));
        expect(chosen.at(-1)).toEqual([MIXER, STREAM, PHYSICS]);
    });

    test("a small thread that has less to do for a while keeps its place, one that ended or got bound does not", () => {
        const choice = new SecondProcessorChoice(), [game, mixer, stream] = crysis as [ThreadLoad, ThreadLoad, ThreadLoad];
        const current = playAll(choice, cheap, crysis, 3).at(-1)!;
        expect(playAll(choice, {}, [game, { ...mixer, ms: 0 }, { ...stream, bound: true }], 8, 3 * WINDOW, current)).toEqual(Array(8).fill([MIXER]));
    });

    test("nobody goes there while the main CPU has little to do", () => {
        const menu = crysis.map(load => ({ ...load, ms: Math.min(load.ms, 20) }));
        expect(playAll(new SecondProcessorChoice(), cheap, menu, 3, 0, [MIXER])).toEqual([[], [], []]);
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

    const large: ProcessorConditions = { keepsX86Order: async () => true, hostProcessors: 8, isSuspect: async () => false };
    const unordered = { ...large, keepsX86Order: async () => false };
    const resolve = (wanted: unknown, conditions = large) => resolveWwtProcessors("fast", wanted, { id: "app:game" }, conditions);

    test("is two in the Fast mode unless the bundle asks for one", async () => {
        expect(await Promise.all([undefined, null, 1, 2, 3, "1"].map(wanted => resolve(wanted)))).toEqual([2, 2, 1, 2, 2, 2]);
        expect(await resolveWwtProcessors("protected", 2, { id: "app:game" }, large)).toBe(1);
        expect(await resolveWwtProcessors("fast", undefined, {}, large)).toBe(2);
    });

    test("is one on a small host, unless the bundle asks for two", async () => {
        const hosts = [1, 2, 4, 5, 6, undefined].map(hostProcessors => ({ ...large, hostProcessors }));
        expect(await Promise.all(hosts.map(host => resolve(undefined, host)))).toEqual([1, 1, 1, 1, 2, 1]);
        expect(await Promise.all(hosts.map(host => resolve(2, host)))).toEqual([2, 2, 2, 2, 2, 2]);
    });

    test("is one for a game that crashed with two, unless the bundle asks for two", async () => {
        const suspect = { ...large, isSuspect: async (gameId: string) => gameId === "app:game" };
        expect(await resolve(undefined, suspect)).toBe(1);
        expect(await resolve(2, suspect)).toBe(2);
        expect(await resolveWwtProcessors("fast", undefined, { id: "app:other" }, suspect)).toBe(2);
    });

    test("is one for a program from before Visual Studio 2005, unless the bundle asks for two", async () => {
        const linkedBy = (major: number) => ({ id: "app:game", program: peWithImports({}, major) });
        expect(await Promise.all([2, 6, 7, 8, 14].map(major => resolveWwtProcessors("fast", undefined, linkedBy(major), large)))).toEqual([1, 1, 1, 2, 2]);
        expect(await resolveWwtProcessors("fast", 2, linkedBy(7), large)).toBe(2);
        expect(await resolveWwtProcessors("fast", undefined, { program: new Uint8Array(64) }, large)).toBe(2);
    });
    test("is one where the host does not keep the order of memory accesses", async () => {
        expect(await Promise.all([undefined, 2].map(wanted => resolve(wanted, unordered)))).toEqual([1, 1]);
        const told = (architecture?: string) => hostKeepsX86Order({ userAgentData: { getHighEntropyValues: async () => ({ architecture }) } });
        expect(await Promise.all([told("x86"), told("arm"), told(""), told()])).toEqual([true, false, false, false]);
        const refused = { userAgentData: { getHighEntropyValues: () => Promise.reject(new Error("NotAllowedError")) } };
        expect(await Promise.all([undefined, {}, { userAgentData: {} }, refused].map(hostKeepsX86Order))).toEqual([false, false, false, false]);
    });

    test("the worker flag wins over the bundle and the host", async () => {
        expect([undefined, 3, 1, 2].map(processorsAreLeftToHost)).toEqual([true, true, false, false]);
        flags.__guestProcessors = 1;
        expect(await resolve(2)).toBe(1);
        flags.__guestProcessors = 2;
        expect(await resolve(1, unordered)).toBe(2);
        expect(processorsAreLeftToHost(undefined)).toBe(false);
    });
});
