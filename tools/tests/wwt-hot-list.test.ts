import { describe, expect, test } from "bun:test";
import type { Heat } from "../../src/worker/wwt/heat-sampler";
import { decodeHotList, decodeHotLists, encodeHotList, encodeHotLists, hotListOf, mergeHotLists, outgrewCalls, placeHotList, shareOfLooks, readHotList, writeHotList,
    type HotImage } from "../../src/worker/wwt/hot-list";
import { findFakeByName, installFakeOpfs } from "./fixtures/fake-opfs";

const INSIDE = 4;
const image = (letter: string, base: number): HotImage => ({ digest: letter.repeat(64), base, end: base + 0x1000,
    functions: Uint32Array.of(base + 0x100, base + 0x180, base + 0x200, base + 0x300), facts: Uint8Array.of(0, INSIDE, 1, 0) });
const A = image("a", 0x10000), B = image("b", 0x20000), C = image("c", 0x30000);
const heat = (rows: Partial<Record<Exclude<keyof Heat, "looks">, number[]>>): Heat => ({ looks: 100, running: Uint32Array.from(rows.running ?? []),
    callers: Uint32Array.from(rows.callers ?? []), stacked: Uint32Array.from(rows.stacked ?? []), resumed: Uint32Array.from(rows.resumed ?? []), calls: Uint32Array.from(rows.calls ?? []) });
const rows = (words: Uint32Array, length: number) => Array.from({ length: words.length / length }, (_, i) => [...words.subarray(i * length, (i + 1) * length)]);

describe("the list of a recording", () => {
    const list = hotListOf(heat({
        // Two places of one function, one that has no function, one seen a single time.
        running: [A.base + 0x210, 20, A.base + 0x2ff, 10, A.base + 0x20, 50, B.base + 0x100, 40, C.base + 0x300, 1],
        callers: [A.base + 0x2f0, 8, B.base + 0x310, 1],
        // Those that wait count for less. The looks are too few for one of them.
        stacked: [B.base + 0x305, 35, B.base + 0x345, 25, A.base + 0x105, 1, B.base + 0x120, 10],
        // The second is no entry, the third is in a function that waits for others.
        resumed: [A.base + 0x180, 5, A.base + 0x240, 9, B.base + 0x180, 2, C.base + 0x180, 1],
        calls: [A.base + 0x210, B.base + 0x100, 6, A.base + 0x210, B.base + 0x200, 4, A.base + 0x220, B.base + 0x100, 5, A.base + 0x220, B.base + 0x200, 5,
            A.base + 0x230, B.base + 0x104, 9, A.base + 0x240, C.base + 0x100, 9, B.base + 0x110, A.base + 0x200, 1],
    }), [A, C, B]);

    test("holds functions, their callers and the places inside where the guest goes on, the hottest first", () => {
        expect(list.images).toEqual([A.digest, B.digest]);
        expect(rows(list.functions, 3)).toEqual([[1, 0x100, 406_250], [1, 0x180, 406_250], [0, 0x200, 380_000], [1, 0x300, 37_500], [0, 0x180, 20_000]]);
    });

    test("holds the usual targets of calls: functions, for more than half of the looks, in images that it names", () => {
        expect(rows(list.calls, 4)).toEqual([[0, 0x210, 1, 0x100]]);
    });

    test("finds its functions wherever the images are, once all are there", () => {
        const moved = { ...B, base: 0x70000, end: 0x71000 };
        const placed = placeHotList(list, [C, moved, A])!;
        expect(placed.used).toEqual([2, 1]);
        expect([...placed.places]).toEqual([0x70100, 0x70180, 0x10200, 0x70300, 0x10180]);
        expect([...placed.targets]).toEqual([0x10210, 0x70100]);
        expect(placeHotList(list, [A, C])).toBeUndefined();
        // One may stay away.
        const partly = placeHotList(list, [C, A], false)!;
        expect([partly.used, [...partly.places], [...partly.targets]]).toEqual([[1], [0x10200, 0x10180], []]);
        expect(placeHotList(list, [C], false)).toBeUndefined();
        // Addresses that the image does not have.
        expect([...placeHotList({ ...list, functions: Uint32Array.of(0, 0x1000, 9, 0, 0xfff, 8) }, [A, B])!.places]).toEqual([0x10fff]);
    });

});

test("a function goes on inside of it where its calls return to, the more worth the longer it is on the stack", () => {
    // On the stack: 80 of 100 looks at A, more than all at B (a recursion), and one look at C.
    const list = hotListOf(heat({ stacked: [A.base + 0x180, 50, A.base + 0x110, 30, B.base + 0x180, 90, B.base + 0x120, 90, C.base + 0x180, 1, C.base + 0x110, 9] }), [A, B, C]);
    expect(rows(list.functions, 3)).toEqual([[1, 0x180, 900_000], [0, 0x180, 400_000], [1, 0x100, 112_500], [0, 0x100, 50_000], [2, 0x100, 6_250]]);
    // For a few looks, the rest of the function is not translated twice.
    const rare = hotListOf({ ...heat({ stacked: [A.base + 0x180, 160] }), looks: 1_000_000 }, [A]);
    expect(rows(rare.functions, 3)).toEqual([[0, 0x100, 10]]);
});

test("functions have a share of the looks", () => {
    const looks = heat({ running: [A.base + 0x210, 30, A.base + 0x110, 10] }), starts = new Set([A.base + 0x200, B.base + 0x100]);
    expect([shareOfLooks(looks, [A, B], starts), shareOfLooks(looks, [B], starts), shareOfLooks(heat({}), [A, B], starts)]).toEqual([0.75, 0, 0]);
});

test("a merged list forgets slowly what does not run any more, and at once an image that is gone", () => {
    const old = { images: [C.digest, A.digest], functions: Uint32Array.of(0, 0x100, 900_000, 1, 0x100, 400_000, 1, 0x300, 3), calls: Uint32Array.of(1, 0x110, 1, 0x200, 1, 0x120, 0, 0x200, 1, 0x130, 1, 0x100) };
    const now = { images: [A.digest, B.digest], functions: Uint32Array.of(0, 0x200, 500_000, 1, 0x100, 300_000, 0, 0x100, 100_000), calls: Uint32Array.of(0, 0x110, 1, 0x100) };
    const merged = mergeHotLists(old, now, [A, B]);
    expect(merged.images).toEqual([A.digest, B.digest]);
    expect(rows(merged.functions, 3)).toEqual([[0, 0x100, 250_000], [0, 0x200, 250_000], [1, 0x100, 150_000]]);
    expect(rows(merged.calls, 4)).toEqual([[0, 0x110, 1, 0x100], [0, 0x130, 0, 0x100]]);
});

test("known targets of calls come along, and many new ones are worth another list", () => {
    const looks = heat({ running: [A.base + 0x200, 9, B.base + 0x200, 9], calls: [A.base + 0x210, B.base + 0x100, 6, A.base + 0x220, B.base + 0x100, 7] });
    const list = (known: [number, number][]) => hotListOf(looks, [A, B], new Map(known.map(([ret, target]) => [A.base + ret, target])));
    const before = list([]), now = list([[0x210, B.base + 0x200], [0x230, A.base + 0x100], [0x240, A.base + 0x104], [0x4000_0000, A.base + 0x100]]);
    expect(rows(before.calls, 4)).toEqual([[0, 0x220, 1, 0x100], [0, 0x210, 1, 0x100]]);
    expect(rows(now.calls, 4)).toEqual([[0, 0x220, 1, 0x100], [0, 0x210, 1, 0x200], [0, 0x230, 0, 0x100]]);
    expect([outgrewCalls(before, now), outgrewCalls(now, before), outgrewCalls(now, now), outgrewCalls(before, before)]).toEqual([true, false, false, false]);
});

describe("the file of a list", () => {
    const list = { images: [A.digest, B.digest], functions: Uint32Array.of(1, 0x300, 600_000, 0, 0x200, 5), calls: Uint32Array.of(0, 0x210, 1, 0x100) };

    test("is read again as it was written", async () => {
        const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
        try {
            const root = installFakeOpfs();
            expect(await readHotList("p".repeat(64))).toBeUndefined();
            await writeHotList("p".repeat(64), list);
            expect(await readHotList("p".repeat(64))).toEqual(list);
            const longest = { ...list, functions: new Uint32Array(8192 * 3).fill(1), calls: new Uint32Array(16384 * 4).fill(1) };
            await writeHotList("q".repeat(64), longest);
            expect(await readHotList("q".repeat(64))).toEqual(longest);
            expect(findFakeByName(root, "p".repeat(64) + ".hot")).toBeDefined();
        } finally {
            if (previous) Object.defineProperty(globalThis, "navigator", previous);
            else Reflect.deleteProperty(globalThis, "navigator");
        }
    });

    test("is refused when anything in it is not as it should be", () => {
        const good = encodeHotList(list), words = new Uint32Array(good.buffer), HEADER = 4, FUNCTIONS = HEADER + 16;
        expect(decodeHotList(good)).toEqual(list);
        const changed = (at: number, value: number) => { const copy = words.slice(); copy[at] = value; return new Uint8Array(copy.buffer); };
        const bad = [new Uint8Array(0), good.subarray(0, 12), good.subarray(0, good.length - 1), good.subarray(0, good.length - 4), Uint8Array.of(...good, 0, 0, 0, 0),
            changed(0, 1), changed(1, 0), changed(1, 65), changed(1, 0xffffffff), changed(2, 0), changed(2, 8193), changed(3, 16385), changed(3, 0),
            changed(FUNCTIONS, 2), changed(FUNCTIONS + 6, 2), changed(FUNCTIONS + 8, 2)];
        // The same image twice.
        const twice = words.slice();
        twice.copyWithin(HEADER, HEADER + 8, HEADER + 16);
        bad.push(new Uint8Array(twice.buffer));
        for (const [i, bytes] of bad.entries()) expect([i, decodeHotList(bytes)]).toEqual([i, undefined]);
    });
});

test("the lists of a bundle are read back only when they are exactly what was written", () => {
    const list = (digest: string, rva: number) => ({ images: [digest.repeat(64)], functions: Uint32Array.of(0, rva, 5), calls: Uint32Array.of(0, 1, 0, 2) });
    const lists = new Map([["1".repeat(64), list("a", 0x100)], ["0f".repeat(32), list("b", 0x200)]]), bytes = encodeHotLists(lists);
    expect(decodeHotLists(bytes)).toEqual(lists);
    const words = new Uint32Array(bytes.buffer), one = (words.length - 2) / 2;
    const changed = (at: number, value: number) => new Uint8Array(words.with(at, value).buffer);
    const wrong = [new Uint8Array(), bytes.subarray(0, 8), bytes.subarray(0, -4), bytes.subarray(0, -1), new Uint8Array([...bytes, 0, 0, 0, 0]), changed(0, 1), changed(1, 0), changed(1, 1), changed(1, 3), changed(1, 0xffffffff),
        // The length of a list, a list that is none, an image that is not there, and the same program twice.
        changed(10, one), changed(10, 0xffffffff), changed(11, 0), changed(11 + 4 + 8, 1), new Uint8Array(Uint32Array.of(words[0]!, 2, ...words.subarray(2, 2 + one), ...words.subarray(2, 2 + one)).buffer)];
    expect(wrong.map(decodeHotLists)).toEqual(wrong.map(() => undefined));
    const many = new Map(Array.from({ length: 17 }, (_, i) => [i.toString(16).padStart(64, "0"), list("a", 1)]));
    expect(() => encodeHotLists(many)).toThrow("17 programs");
});
