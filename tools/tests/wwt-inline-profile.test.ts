import { expect, test } from "bun:test";
import { buildInlineProfile } from "../wwt-inline-profile";

const digest = "ab".repeat(32);
const image = { name: "game", base: 0xff000000, end: 2 ** 32, digest };
const stats = { peImages: [image] };
function frame(id: number, functionName: string, children: number[] = [], url = "wasm://wasm/1234") {
    return { id, children, callFrame: { functionName, url } };
}

test("aggregate adjacent Wasm samples, excluding the first and clipping time at both boundaries", () => {
    const profile = {
        nodes: [frame(1, "x86_ff000020", [2, 3]), frame(2, "?method@@@FF000010"), frame(3, "x86_ffffffff")],
        samples: [2, 3, 2, 3, 2], timeDeltas: [5000, 6, 1, -1, 4],
    };
    const pairs = (from: number, to: number) => buildInlineProfile(profile, stats, { from, to }).images[digest];
    expect(pairs(0, 1)).toEqual([[32, 16], [32, 0xffffff]]);
    expect(pairs(0, 0.4)).toEqual([[32, 0xffffff]]);
    expect(pairs(0.8, 1)).toEqual([[32, 16]]);
    expect(() => pairs(0.8, 0.7)).toThrow();
});

test("keep the full worker denominator and reject JS, cross-image, unknown and recursive edges", () => {
    const profile = {
        nodes: [
            frame(1, "x86_ff001000", [2, 3, 4, 5, 6, 7, 8, 9]),
            frame(2, "x86_ff002000"), frame(3, "x86_ff002100"), frame(4, "x86_ff001000"),
            frame(5, "x86_ff003000", [10], "worker.js"), frame(6, "x86_404000"),
            frame(7, "x86_12345678"), frame(8, "x86_1ff002000"), frame(9, "(idle)", [], ""),
            frame(10, "x86_ff003100"),
        ],
        samples: [1, 2, 3, 4, 5, 6, 7, 8, 10, 9], timeDeltas: [9000, 2, 1, 10, 10, 10, 10, 10, 10, 4937],
    };
    const other = { ...image, base: 0x400000, end: 0x500000 };
    expect(buildInlineProfile(profile, { peImages: [image, other] }))
        .toEqual({ version: 1, images: { [digest]: [[0x1000, 0x2000]] } });
    for (const invalid of [{ ...image, end: 2 ** 32 + 1 }, { ...image, base: -1 }, { ...image, digest: "?" }]) {
        expect(() => buildInlineProfile(profile, { peImages: [invalid] })).toThrow();
    }
    expect(() => buildInlineProfile(profile, { peImages: [image, image] })).toThrow();
    expect(() => buildInlineProfile({ ...profile, timeDeltas: [] }, stats)).toThrow();
});

test("limit equally weighted edges by increasing RVAs independently per digest", () => {
    const ids = Array.from({ length: 513 }, (_, i) => 514 - i);
    const profile = {
        nodes: [frame(1, "x86_ff000001", ids), ...ids.map(i => frame(i, "x86_" + (image.base + i).toString(16))),
            frame(515, "x86_400001", [516]), frame(516, "x86_400002")],
        samples: [1, ...ids, 516], timeDeltas: Array(515).fill(1),
    };
    const other = { ...image, base: 0x400000, end: 0x500000, digest: "c".repeat(64) };
    const result = buildInlineProfile(profile, { peImages: [image, other] });
    expect(result.images[digest].length).toBe(512);
    expect(result.images[digest][0]).toEqual([1, 2]);
    expect(result.images[digest][511]).toEqual([1, 513]);
    expect(result.images[other.digest]).toEqual([[1, 2]]);
});
