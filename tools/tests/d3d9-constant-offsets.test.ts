/** ConstantOffsets: an offset it returns is always that of the asked block, and nearly every block of a frame is found again. */
import { expect, test } from "bun:test";
import { ConstantOffsets } from "../../src/worker/backends/webgpu/d3d9/d3d9-backend-executor";
import { contentKeyOfWords } from "../../src/worker/backends/webgpu/shared/content-key";

test("blocks of round numbers are told apart and found again within the frame", () => {
    const offsets = new ConstantOffsets(), words = new Uint32Array(16), floats = new Float32Array(words.buffer);
    for (let frame = 0; frame < 3; frame++) {
        offsets.clear();
        const blocks = Array.from({ length: 400 }, (_, i) => {
            floats.fill(1); floats[i % 16] = (i >> 4) * 0.25 + frame;
            return { key: contentKeyOfWords(words, 16), length: i % 7 === 0 ? 16 : 32, offset: i * 256 };
        });
        const unique = new Map(blocks.map(b => [`${b.key}:${b.length}`, b]));
        for (const b of unique.values()) expect(offsets.find(b.key, b.length)).toBe(-1);
        let found = 0;
        for (const b of unique.values()) { offsets.remember(b.key, b.length, b.offset); expect(offsets.find(b.key, b.length)).toBe(b.offset); }
        for (const b of unique.values()) {
            const at = offsets.find(b.key, b.length);
            if (at >= 0) { expect(at).toBe(b.offset); found++; }
        }
        expect(found / unique.size).toBeGreaterThan(0.75);
    }
});

test("a key is known only with its length, and an empty block is no empty slot", () => {
    const offsets = new ConstantOffsets();
    expect(offsets.find(0, 0)).toBe(-1);
    offsets.remember(0, 0, 512);
    expect([offsets.find(0, 0), offsets.find(0, 4)]).toEqual([512, -1]);
    offsets.clear();
    expect(offsets.find(0, 0)).toBe(-1);
});