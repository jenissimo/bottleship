import { describe, expect, test } from "bun:test";
import { isAppleMobile } from "../../src/utils/apple-mobile";
import { hostBuildsHotCode, hostImprovesPeAot, hostRecordsHeat, noteAppleMobile, peAotHost, peAotRefreshPace, peAotThreadCounts, type PeAotHost } from "../../src/worker/wwt/pe-aot-thread-count";

const LARGE = 4 << 20;
const counts = (host: Partial<PeAotHost>, bytes = LARGE) => {
    const { waiting, running } = peAotThreadCounts({ sharedMemory: true, processors: 8, memoryGB: undefined, ...host }, bytes);
    return [waiting, running];
};

describe("threads of a PE translation", () => {
    test.each([[1, 1, 1], [2, 2, 1], [3, 3, 1], [4, 4, 1], [6, 6, 1], [8, 8, 2], [12, 8, 3], [24, 8, 3], [128, 8, 3]])(
        "%i processors: %i while the player waits, %i beside the program", (processors, waiting, running) => {
            expect(counts({ processors })).toEqual([waiting, running]);
        });

    test.each([undefined, null, 0, -4, 2.5, NaN, Infinity, "8", {}])("an odd processor count means one thread: %p", processors => {
        expect(counts({ processors })).toEqual([1, 1]);
    });

    test("few or unknown processors, or little memory, translate again little, and only once the program is loaded", () => {
        const pace = (processors: unknown, memoryGB: unknown = 8) => peAotRefreshPace({ sharedMemory: true, processors, memoryGB });
        const little = { most: 2, quietMs: 20_000 }, all = { most: Infinity, quietMs: 0 };
        for (const processors of [1, 2, 4, undefined, "8"]) expect(pace(processors)).toEqual(little);
        for (const processors of [5, 6, 8, 24]) expect(pace(processors)).toEqual(all);
        for (const memoryGB of [0.5, 2]) expect(pace(8, memoryGB)).toEqual(little);
        for (const memoryGB of [4, 8, null, NaN]) expect(pace(8, memoryGB)).toEqual(all);
        const iPhone = peAotHost({ hardwareConcurrency: 6, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15" });
        expect(peAotRefreshPace(iPhone)).toEqual(little);
        expect(peAotRefreshPace(peAotHost({ hardwareConcurrency: 8, userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0" }))).toEqual(all);
    });

    test("what a bundle brought is translated again from four processors on", () => {
        const improves = (processors: unknown) => hostImprovesPeAot({ sharedMemory: true, processors, memoryGB: 8 });
        expect([undefined, "8", 1, 2, 3, 4, 24].map(improves)).toEqual([false, false, false, false, false, true, true]);
    });

    test("threads need shared memory", () => {
        expect(counts({ sharedMemory: false })).toEqual([1, 1]);
    });

    test("a device known to have little memory keeps to one thread, an unknown one does not", () => {
        for (const memoryGB of [0.5, 2]) expect(counts({ memoryGB })).toEqual([1, 1]);
        for (const memoryGB of [4, 8, 32, undefined, NaN, "2"]) expect(counts({ memoryGB })).toEqual([8, 2]);
    });

    test("an iPhone does not report its memory and counts as a device with little", () => {
        const safari = (system: string) => peAotHost({ hardwareConcurrency: 6, userAgent: `Mozilla/5.0 (${system}) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15` });
        expect(counts({ ...safari("iPhone; CPU iPhone OS 18_5 like Mac OS X"), sharedMemory: true })).toEqual([1, 1]);
        expect(counts({ ...safari("Macintosh; Intel Mac OS X 10_15_7"), sharedMemory: true })).toEqual([6, 1]);
    });

    test("an iPad presents itself as a Mac, which only the page can tell", () => {
        const safari = { hardwareConcurrency: 8, userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15" };
        expect([0, 5].map(maxTouchPoints => isAppleMobile({ ...safari, maxTouchPoints }))).toEqual([false, true]);
        // The worker's navigator has no touch points.
        expect(peAotHost(safari).memoryGB).toBeUndefined();
        noteAppleMobile(true);
        try {
            const iPad = peAotHost(safari);
            expect(iPad.memoryGB).toBe(1);
            expect(counts({ ...iPad, sharedMemory: true })).toEqual([1, 1]);
            expect([hostRecordsHeat(iPad), hostBuildsHotCode(iPad)]).toEqual([false, false]);
            expect(peAotHost({ ...safari, deviceMemory: 8 }).memoryGB).toBe(8);
        } finally {
            noteAppleMobile(false);
        }
        expect(peAotHost(safari).memoryGB).toBeUndefined();
    });

    test("a small file is done before helpers would have started", () => {
        expect(counts({}, 0)).toEqual([1, 1]);
        expect(counts({}, 50 << 10)).toEqual([1, 1]);
        expect(counts({}, 512 << 10)).toEqual([8, 2]);
    });
});
