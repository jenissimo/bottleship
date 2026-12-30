/**
 * Shapes, fills and their mixing modes, pixel by pixel, against what the GDI of Windows 11 made of the same calls.
 *
 * fixtures/gdi-shapes.txt has two lines for a drawing: the calls (helpers/gdi-cases.ts), and after "=" the results,
 * the current position, the colors by letter and the pixels as runs, with "." for white. "~2" at the end stands for
 * two pixels that are known to be different here.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { guestRigs } from "./helpers/both-abis";
import { draw } from "./helpers/gdi-cases";
import { useRasterCanvas } from "./helpers/raster-canvas";

useRasterCanvas();

const lines = readFileSync(new URL("./fixtures/gdi-shapes.txt", import.meta.url), "utf8").trim().split(/\r?\n/);
const recordings = Array.from({ length: lines.length / 2 }, (_, i) => ({ line: lines[2 * i]!, answer: lines[2 * i + 1]! }));

function decode(answer: string) {
    const [, results, at, legend, picture, , off] = /^= (.*) \| (.*) \| (.*) \| (\S+)( ~(\d+))?$/.exec(answer)!, pixels: string[] = [];
    for (const [, count, letter] of picture!.matchAll(/(\d*)(\D)/g)) for (let i = +(count || 1); i > 0; --i) pixels.push(letter!);
    const colors = new Map(legend!.split(" ").filter(Boolean).map(entry => [parseInt(entry.slice(1), 16), entry[0]!]));
    return { results: results!, at: at!, pixels, colors: colors.set(0xffffff, "."), off: +(off ?? 0) };
}

// TODO: AMD64 has no functions for units, origins and clip regions yet.
const LATER = /\| *(clip|exclude|mapmode|graphics|wext|vext|worg|vorg) /;

describe.each(guestRigs())("Shapes on %s", (abi, create) => {
    test("are those of Windows", () => {
        const wrong: string[] = [];
        let rig = create();
        recordings.filter(({ line }) => abi === "i386" || !LATER.test(line)).forEach(({ line, answer }, i) => {
            // The memory of a rig is enough for some of them.
            if (i % 8 === 7) rig = create();
            const real = decode(answer), mine = draw(rig, line), width = parseInt(line), drawn = Array.from(mine.pixels, color => real.colors.get(color) ?? "?");
            const off = drawn.filter((letter, k) => letter !== real.pixels[k]).length;
            if (off === real.off && String(mine.results) === real.results && String(mine.at) === real.at) return;
            const rows = Array.from({ length: drawn.length / width }, (_, y) => [real.pixels, drawn].map(all => all.slice(y * width, (y + 1) * width).join("")).join("   "));
            wrong.push([line, `Windows ${real.results} at ${real.at}, here ${mine.results} at ${mine.at}, ${off} pixels differ`, ...rows].join("\n"));
        });
        expect(wrong.join("\n\n")).toBe("");
    });
});
