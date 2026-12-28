import { describe, expect, it } from "bun:test";
import { processorVerdict, type ProcessorRun } from "../../src/harness/processor-verdict";

const runs = (one: number[], two: number[], second: ProcessorRun["second"] = "used"): ProcessorRun[] => [
    ...one.map(frameMs => ({ processors: 1 as const, frameMs })),
    ...two.map(frameMs => ({ processors: 2 as const, frameMs, second })),
];

describe("the verdict on a second processor", () => {
    it("keeps the default for a game that runs with two", () => {
        for (const [measured, reason] of [
            [runs([24, 23], [14, 15]), "are faster (23.5 -> 14.5 ms per frame)"],
            [runs([24, 18], [19, 14]), "as fast as one"],
            [runs([20, 20], [19.5, 19.4]), "as fast as one"],
            [runs([20, 20], [15, 15], "unused"), "no second busy thread"],
        ] as const) {
            const { needsOne, text } = processorVerdict(measured, true);
            expect(needsOne).toBe(false);
            expect(text).toStartWith("Keep the default");
            expect(text).toContain(reason);
        }
    });

    it("reports two that are slower in every run", () => {
        const { needsOne, text } = processorVerdict(runs([14, 15], [24, 23]), true);
        expect(needsOne).toBe(false);
        expect(text).toStartWith("Two processors are slower");
    });

    it("asks for one if the game fails with two processors only", () => {
        const { needsOne, text } = processorVerdict([...runs([20], []), { processors: 2, frameMs: null, failed: "access violation" }], true);
        expect(needsOne).toBe(true);
        expect(text).toContain("access violation");
    });

    it("has no answer without a fair comparison", () => {
        const noFrames: ProcessorRun = { processors: 1, frameMs: null };
        for (const [measured, sameScene] of [
            [runs([20], [10]), false],
            [runs([20], [10], "off"), true],
            [runs([20], []), true],
            [[noFrames, ...runs([], [10])], true],
        ] as [ProcessorRun[], boolean][]) {
            const { needsOne, text } = processorVerdict(measured, sameScene);
            expect(needsOne).toBe(false);
            expect(text).toStartWith("No answer");
        }
    });
});
