/** RenderFrame.queueUpload: what the flush reads back is what was queued, whatever happens to the source meanwhile. */
import { expect, test } from "bun:test";
import { RenderFrame } from "../../src/worker/backends/webgpu/render-frame";

const MAX = 4 << 20;
const buffer = (id: number) => ({ id, size: 1 << 24 }) as unknown as GPUBuffer;
const queued = (frame: RenderFrame) => frame.uploadBuffers.map((target, i) => ({
    target, offset: frame.uploadOffsets[i], bytes: frame.uploadSources[i]!.slice(frame.uploadStarts[i]!, frame.uploadStarts[i]! + frame.uploadLengths[i]!),
}));

test("uploads of every size keep their bytes, padded with zeros to a multiple of four", () => {
    const frame = new RenderFrame();
    // The second round reuses the chunk, which is full of the first round's bytes.
    for (const fill of [0xff, 0x11]) {
        frame.reset();
        const source = new Uint8Array(MAX + 5);
        const sizes = [1, 2, 3, 4, 5, 0, 64 << 10, 7, (128 << 10) + 1, 300_001, 6, MAX, 9, MAX + 1, 10, MAX - 3];
        sizes.forEach((size, i) => {
            source.fill(fill ^ i, 0, size);
            frame.queueUpload(buffer(i), source.subarray(0, size), i * 4);
            source.fill(0xaa);
        });
        const all = queued(frame);
        expect(all.length).toBe(sizes.length);
        all.forEach(({ target, offset, bytes }, i) => {
            const size = sizes[i]!, expected = new Uint8Array((size + 3) & ~3).fill(fill ^ i, 0, size);
            expect([(target as unknown as { id: number }).id, offset, bytes.length]).toEqual([i, i * 4, expected.length]);
            expect(Buffer.compare(bytes, expected)).toBe(0);
        });
    }
});

test("a frame like the last one allocates nothing for its uploads", () => {
    const frame = new RenderFrame(), data = new Uint8Array(30_000).fill(3);
    const run = () => { frame.reset(); for (let i = 0; i < 100; i++) frame.queueUpload(buffer(i), data); return new Set(frame.uploadSources); };
    for (let i = 0; i < 8; i++) run();
    const settled = run();
    expect(settled.size).toBe(1);
    expect(run()).toEqual(settled);
    expect([...run()][0]).toBe([...settled][0]!);
    expect([...settled][0]!.length).toBeLessThanOrEqual(MAX);
});