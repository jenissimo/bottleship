import { expect, test } from "bun:test";
import { threadCycles, type ThreadClockLine } from "../thread-cycles";

const line = (frames: number, ms: number, threads: ThreadClockLine[3]): ThreadClockLine => [frames, ms, 0, threads];

test("per-thread cycles per frame over the window, a thread started inside it counted from zero", () => {
    const lines = [
        line(90, 1000, { "1/1": ["DedicatedWorker thread", 0, 0, 10_000, 1_000_000] }),
        line(1110, 11_000, {
            "1/1": ["DedicatedWorker thread", 0, 0, 10_210_000, 51_000_000],
            "1/2": ["DedicatedWorker thread", 5, 10_200, 0, 10_200_000],
        }),
    ];
    const r = threadCycles(lines, 100, 1100);
    expect(r.frames).toBe(1020);
    expect(r.wallMsPerFrame).toBeCloseTo(10000 / 1020);
    expect(r.threads.map((t) => t.id)).toEqual(["1/1", "1/2"]);
    expect(r.threads[0]!.cyclesPerFrame).toBeCloseTo(50_000_000 / 1020);
    expect(r.threads[0]!.cpuMsPerFrame).toBeCloseTo(1020 / 1020);
    expect(r.threads[1]).toMatchObject({ startedInWindow: true, cyclesPerFrame: 10_000 });
});

test("a window with no frames between its samples is refused", () => {
    expect(() => threadCycles([line(5, 0, {}), line(5, 1, {})], 100, 1100)).toThrow(/covers no frames/);
});
