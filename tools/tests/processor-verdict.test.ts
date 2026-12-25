import { describe, expect, it } from "bun:test";
import { processorVerdict, type ProcessorRun } from "../../src/harness/processor-verdict";

const runs = (one: number[], two: number[], second: ProcessorRun["second"] = "used"): ProcessorRun[] => [
    ...one.map(frameMs => ({ processors: 1 as const, frameMs })),
    ...two.map(frameMs => ({ processors: 2 as const, frameMs, second })),
];

describe("the verdict on a second processor", () => {
    it("asks for two after a gain in every run", () => {
        const { worthIt, text } = processorVerdict(runs([24, 23], [14, 15]), true);
        expect(worthIt).toBe(true);
        expect(text).toContain("23.5 -> 14.5 ms");
    });

    it("keeps the default if the runs overlap or the gain is small", () => {
        for (const [measured, reason] of [
            [runs([24, 18], [19, 14]), "spread"],
            [runs([20, 20], [19.5, 19.4]), "too little"],
            [runs([20, 20], [15, 15], "unused"), "no second busy thread"],
        ] as const) {
            const { worthIt, text } = processorVerdict(measured, true);
            expect(worthIt).toBe(false);
            expect(text).toStartWith("Keep the default");
            expect(text).toContain(reason);
        }
    });

    it("keeps the default if the game fails with two processors only", () => {
        const { worthIt, text } = processorVerdict([...runs([20], []), { processors: 2, frameMs: null, failed: "access violation" }], true);
        expect(worthIt).toBe(false);
        expect(text).toMatch(/^Keep the default.*access violation/);
    });

    it("has no answer without a fair comparison", () => {
        const noFrames: ProcessorRun = { processors: 1, frameMs: null };
        for (const [measured, sameScene] of [
            [runs([20], [10]), false],
            [runs([20], [10], "off"), true],
            [runs([20], []), true],
            [[noFrames, ...runs([], [10])], true],
        ] as [ProcessorRun[], boolean][]) {
            const { worthIt, text } = processorVerdict(measured, sameScene);
            expect(worthIt).toBe(false);
            expect(text).toStartWith("No answer");
        }
    });
});
