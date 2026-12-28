/** The pipeline library builds side by side only what the driver compiles side by side. */
import { expect, test } from "bun:test";
import { BuildWidth } from "../../src/worker/backends/webgpu/shared/build-width";

/** Builds until nothing changes any more; `cost` is what a build takes at a width. */
function widths(processors: number, cost: (width: number, build: number) => number): number[] {
    const width = new BuildWidth(processors), seen = [width.value];
    for (let i = 0; i < 200; i++) {
        width.built(cost(width.value, i), width.value);
        if (seen.at(-1) !== width.value) seen.push(width.value);
    }
    return seen;
}
/** Shaders take from half to twice the usual time. */
const varied = (ms: number, build: number) => ms * 2 ** (((build * 7) % 11) / 5 - 1);

test("as wide as the machine allows with a driver that compiles in parallel", () => {
    expect(widths(24, (_, i) => varied(130, i))).toEqual([2, 4, 8]);
    expect(widths(64, () => 130)).toEqual([2, 4, 8]);
    expect(widths(16, () => 130)).toEqual([2, 4, 5]);
    expect(widths(8, () => 130)).toEqual([2]);
    expect(widths(0, () => 130)).toEqual([2]);
});

test("a driver that takes one shader after another gets no more than two", () => {
    expect(widths(24, (width, i) => varied(500 * width, i))).toEqual([2, 4, 2]);
    // And one that stops at four of them.
    expect(widths(24, (width) => 130 * Math.max(1, width / 4))).toEqual([2, 4, 8, 4]);
});

test("shaders from the browser's cache, and builds of an earlier width, say nothing", () => {
    expect(widths(24, () => 3)).toEqual([2]);
    const width = new BuildWidth(24);
    for (let i = 0; i < 100; i++) width.built(100, 4);
    expect(width.value).toBe(2);
});