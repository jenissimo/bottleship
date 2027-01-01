import { expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { hypercallDataManager } from "../../src/worker/core/cpu/hypercall-data";
import { allocateHeapSlab, maybeGrowHeapSlab, resetHeapSlab, slabReport } from "../../src/worker/modules/kernel32/memory";

const MiB = 1024 * 1024;

function grow(high: number, low: number) {
    const system = System.getInstance();
    const saved = system.process;
    const sizes: number[] = [];
    const memory = {
        getBucketStats: () => [
            { kind: "HEAP", base: 0, limit: 64 * MiB, free: low },
            { kind: "HEAP_HIGH", free: sizes.length ? high : 4 * MiB },
        ],
        allocSlabArena(size: number) {
            sizes.push(size);
            return sizes.length === 1 ? 128 * MiB : 64 * MiB - size;
        },
    };
    const stats = spyOn(hypercallDataManager, "getSlabStats").mockReturnValue({
        capacity: 4 * MiB, used: 4 * MiB, allocs: 1, frees: 0, fallbacks: 1,
    });
    const clock = spyOn(performance, "now").mockReturnValue(1000);
    try {
        Object.assign(system, { process: { memory } });
        resetHeapSlab();
        allocateHeapSlab();
        maybeGrowHeapSlab();
        expect(slabReport().generations.length).toBe(sizes.length);
        return sizes.map(bytes => bytes / MiB);
    } finally {
        clock.mockRestore();
        stats.mockRestore();
        resetHeapSlab();
        Object.assign(system, { process: saved });
    }
}

test("a high tail smaller than one slab still permits growth in the low heap", () => {
    expect(grow(2112, 24 * MiB)).toEqual([4, 8]);
    expect(grow(4 * MiB - 1, 20 * MiB)).toEqual([4, 4]);
    expect(grow(0, 24 * MiB)).toEqual([4, 8]);
});

test("do not combine gaps or spend the low heap reserve", () => {
    expect(grow(3 * MiB, 19 * MiB)).toEqual([4]);
    expect(grow(2112, 20 * MiB - 1)).toEqual([4]);
});

test("fit a smaller slab upstairs before spending low memory", () => {
    expect(grow(4 * MiB, 48 * MiB)).toEqual([4, 4]);
    expect(grow(8 * MiB, 0)).toEqual([4, 8]);
});
