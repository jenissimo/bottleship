import { afterEach, describe, expect, test } from "bun:test";
import { d3d8SplitWanted } from "../../src/worker/modules/d3d8/split";

const g = globalThis as { __d3d8Split?: boolean };
const saved = g.__d3d8Split;

describe("D3D8 split boot flag", () => {
    afterEach(() => {
        if (saved === undefined) delete g.__d3d8Split;
        else g.__d3d8Split = saved;
    });

    test("an unset flag splits the device", () => {
        delete g.__d3d8Split;
        expect(d3d8SplitWanted()).toBe(true);
    });

    test("only an explicit false opts out", () => {
        g.__d3d8Split = false;
        expect(d3d8SplitWanted()).toBe(false);
        g.__d3d8Split = true;
        expect(d3d8SplitWanted()).toBe(true);
    });
});
