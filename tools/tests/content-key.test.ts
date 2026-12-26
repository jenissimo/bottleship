/** Blocks of round numbers get keys of their own: the caches that take these keys never compare
 *  the words, so two blocks with one key draw with each other's constants. */

import { expect, test } from "bun:test";
import { contentKeyOfWords, extendContentKey } from "../../src/worker/backends/webgpu/shared/content-key";
import { withPixelCenterVersion } from "../../src/worker/backends/webgpu/pixel-center";

const ROUND = [0, 1, -1, 2, 0.5, 0.25, 0.75, 0.125, 0.625, 0.0625, 128, 1024];
const words = new Uint32Array(8), floats = new Float32Array(words.buffer);

test("every rectangle of round numbers has its own key, wherever it stands in the block", () => {
    for (const at of [0, 2, 4]) {
        const keys = new Set<number>();
        floats.fill(1);
        for (const a of ROUND) for (const b of ROUND) for (const c of ROUND) for (const d of ROUND) {
            floats.set([a, b, c, d], at);
            keys.add(contentKeyOfWords(words, words.length));
        }
        expect(keys.size).toBe(ROUND.length ** 4);
    }
});

test("the key is exact, and depends on the length and on nothing past it", () => {
    floats.set([1, 2, 3, 4, 5, 6, 7, 8]);
    const four = contentKeyOfWords(words, 4);
    expect(Number.isSafeInteger(four) && four >= 0).toBe(true);
    floats[4] = 99;
    expect(contentKeyOfWords(words, 4)).toBe(four);
    words.fill(0);
    expect(contentKeyOfWords(words, 4)).not.toBe(contentKeyOfWords(words, 5));
});

test("viewports of round sizes keep their versions apart", () => {
    const sizes = [32, 64, 128, 256, 512, 1024, 2048, 4096], keys = new Set<number>();
    for (const w of sizes) for (const h of sizes) keys.add(withPixelCenterVersion(12345, 1 / w, -1 / h));
    expect(keys.size).toBe(sizes.length ** 2);
});

test("a key that is extended tells apart both what it had and what is added", () => {
    const keys = new Set<number>(), bases = [contentKeyOfWords(words.fill(0), 4), contentKeyOfWords(words.fill(1), 4)];
    for (const base of bases) for (const a of ROUND) for (const b of ROUND) for (const c of ROUND) {
        floats.set([a, b, c], 4);
        keys.add(extendContentKey(base, words, 4, 7));
    }
    expect(keys.size).toBe(2 * ROUND.length ** 3);
    for (const key of keys) expect(Number.isSafeInteger(key) && key >= 0).toBe(true);
    expect(extendContentKey(bases[0]!, words, 4, 6)).not.toBe(extendContentKey(bases[0]!, words, 4, 7));
});
