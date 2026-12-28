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
            const { ask, text } = processorVerdict(measured, true);
            expect(ask).toBeNull();
            expect(text).toStartWith("Keep the default");
            expect(text).toContain(reason);
        }
    });

    it("reports two that are slower in every run", () => {
        const { ask, text } = processorVerdict(runs([14, 15], [24, 23]), true);
        expect(ask).toBeNull();
        expect(text).toStartWith("Two processors are slower");
    });

    it("asks for one if the game fails with two processors only", () => {
        const { ask, text } = processorVerdict([...runs([20], []), { processors: 2, frameMs: null, failed: "access violation" }], true);
        expect(ask).toBe(1);
        expect(text).toContain("access violation");
    });

    it("asks for two only if a program that gets one by its age is faster with them", () => {
        const faster = processorVerdict(runs([24, 23], [14, 15]), true, 1);
        expect(faster.ask).toBe(2);
        expect(faster.text).toContain("23.5 -> 14.5 ms");
        const crashed: ProcessorRun = { processors: 2, frameMs: null, failed: "access violation" };
        for (const measured of [runs([14, 15], [24, 23]), runs([20, 20], [19.5, 19.4]), runs([20, 20], [15, 15], "unused"), [...runs([20], []), crashed]]) {
            const { ask, text } = processorVerdict(measured, true, 1);
            expect(ask).toBeNull();
            expect(text).toContain("Keep the default");
        }
    });
    it("has no answer without a fair comparison", () => {
        const noFrames: ProcessorRun = { processors: 1, frameMs: null };
        for (const [measured, sameScene] of [
            [runs([20], [10]), false],
            [runs([20], [10], "off"), true],
            [runs([20], []), true],
            [[noFrames, ...runs([], [10])], true],
        ] as [ProcessorRun[], boolean][]) {
            const { ask, text } = processorVerdict(measured, sameScene);
            expect(ask).toBeNull();
            expect(text).toStartWith("No answer");
        }
    });
});
