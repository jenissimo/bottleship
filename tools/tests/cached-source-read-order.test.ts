import { afterEach, expect, test } from "bun:test";
import type { ReadHint, ZipSource } from "@bottleship/formats/zip";
import { CachedSource } from "../../src/worker/runtime/filesystem/cached-source";
import { decodeReadOrder, encodeReadOrder, keepReadOrder, READ_ORDER_FILE } from "../../src/worker/runtime/filesystem/read-order";
import { findFakeByName, installFakeOpfs } from "./fixtures/fake-opfs";

const BLOCK = 16;
const originalNavigator = globalThis.navigator;
afterEach(() => { (globalThis as unknown as { navigator: unknown }).navigator = originalNavigator; });

/** Async only, like a transport whose cold reads park the guest thread. */
class Transport implements ZipSource {
    readonly size = 4096 * BLOCK;
    readonly asked: Array<{ from: number; to: number; speculative: boolean }> = [];
    failing = false;
    async readRange(start: number, end: number, hint?: ReadHint): Promise<Uint8Array> {
        this.asked.push({ from: start / BLOCK, to: end / BLOCK - 1, speculative: hint?.speculative === true });
        if (this.failing && hint?.speculative) throw new Error("offline");
        return Uint8Array.from({ length: end - start }, (_, i) => Math.floor((start + i) / BLOCK) & 0xff);
    }
    ahead() { return this.asked.filter(r => r.speculative).flatMap(r => Array.from({ length: r.to - r.from + 1 }, (_, i) => r.from + i)); }
}
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const make = (order: number[], blocks = 64) => {
    const transport = new Transport();
    const cache = new CachedSource(transport, { blockSize: BLOCK, maxBytes: blocks * BLOCK });
    cache.replayReadOrder(Uint32Array.from(order));
    return { transport, cache };
};
const read = (cache: CachedSource, block: number) => cache.readRange(block * BLOCK, (block + 1) * BLOCK);
const resident = (cache: CachedSource, block: number) => cache.readRangeSync(block * BLOCK, (block + 1) * BLOCK);

test("the blocks an earlier session read next are there before the guest asks", async () => {
    const { transport, cache } = make([10, 3, 50, 51, 52, 7]);
    expect([...await read(cache, 10)]).toEqual(new Array(BLOCK).fill(10));
    await settle();
    expect(transport.asked).toEqual([
        { from: 3, to: 3, speculative: true }, { from: 50, to: 52, speculative: true }, { from: 7, to: 7, speculative: true },
        { from: 10, to: 10, speculative: false },
    ]);
    for (const block of [3, 50, 51, 52, 7]) expect([...resident(cache, block)!]).toEqual(new Array(BLOCK).fill(block));
});

test("the replay grows to a quarter of the cache while the guest follows the order", async () => {
    const order = Array.from({ length: 200 }, (_, i) => (i * 37) % 4096);
    const { transport, cache } = make(order, 64);
    await read(cache, order[0]!);
    await settle();
    expect(transport.ahead()).toEqual(order.slice(1, 9));
    let most = 0;
    for (let i = 1; i < order.length; i++) {
        expect(resident(cache, order[i]!)).not.toBeNull();
        await settle();
        most = Math.max(most, transport.ahead().length - i);
    }
    expect(most).toBe(16);
    expect(transport.ahead()).toEqual(order.slice(1));
    expect(cache.stats().prefetchEvictedUnreadBytes).toBe(0);
});

test("a detour fetches nothing, a new way starts with a small window", async () => {
    const order = Array.from({ length: 100 }, (_, i) => i * 3);
    const { transport, cache } = make(order, 64);
    await read(cache, order[0]!);
    for (let block = 1001; block < 1100; block += 2) await read(cache, block);
    await read(cache, order[60]!);
    await settle();
    expect(transport.ahead()).toEqual(order.slice(1, 9));
    await read(cache, order[61]!);
    await settle();
    expect(transport.ahead().slice(8)).toEqual(order.slice(62, 66));
});

test("blocks that were evicted and are needed again are part of the order", async () => {
    const pattern = [...Array(20).keys(), ...Array(20).keys(), 3, 2, 1];
    const play = async (order: number[]) => {
        const { cache } = make(order, 16);
        let waits = 0;
        for (const block of pattern) {
            if (!resident(cache, block)) { waits++; await read(cache, block); }
            await settle();
        }
        return { waits, order: [...cache.readOrder()] };
    };
    const first = await play([]);
    expect(first).toEqual({ waits: pattern.length, order: pattern });
    expect(await play(first.order)).toEqual({ waits: 1, order: pattern });
});
test("where the order is known, the sequential window stays out of the way", async () => {
    const run = async (order: number[]) => {
        const transport = new Transport();
        const cache = new CachedSource(transport, { blockSize: BLOCK, maxBytes: 64 * BLOCK, prefetchAheadBlocks: 4 });
        cache.replayReadOrder(Uint32Array.from(order));
        const hint = { entryStart: 100 * BLOCK, entryEnd: 200 * BLOCK, cursor: 100 * BLOCK, sequential: true };
        await cache.readRange(100 * BLOCK, 101 * BLOCK, hint);
        await settle();
        cache.readRangeSync(100 * BLOCK, 101 * BLOCK, hint);
        await settle();
        return transport.ahead();
    };
    expect(await run([100, 7])).toEqual([7]);
    expect(await run([5, 7])).toEqual([101, 102, 103, 104]);
});

test("the order kept for the next session is this one, then what it did not reach", async () => {
    const { cache } = make([5, 6, 7, 8, 5, 999_999]);
    await read(cache, 7);
    await read(cache, 100);
    await read(cache, 7);
    expect([...cache.readOrder()]).toEqual([7, 100, 5, 6, 8, 5]);
});

test("a failed replay leaves the guest's own read working", async () => {
    const { transport, cache } = make([1, 2]);
    transport.failing = true;
    await read(cache, 1);
    await settle();
    expect(resident(cache, 2)).toBeNull();
    expect([...await read(cache, 2)]).toEqual(new Array(BLOCK).fill(2));
});

test("the file belongs to one version of the bundle", () => {
    const data = encodeReadOrder("etag-1|800", Uint32Array.of(4, 2, 9));
    expect([...decodeReadOrder("etag-1|800", data)!]).toEqual([4, 2, 9]);
    expect(decodeReadOrder("etag-2|800", data)).toBeNull();
    expect(decodeReadOrder("etag-1|800", data.slice(0, 6))).toBeNull();
    expect(decodeReadOrder("etag-1|800", data.slice(0, 12))).toBeNull();
});

test("a session replays what the one before it recorded", async () => {
    const root = installFakeOpfs();
    const timers: Array<() => void> = [];
    const setTimer = globalThis.setInterval;
    globalThis.setInterval = ((run: () => void) => { timers.push(run); return 0; }) as unknown as typeof setInterval;
    try {
        const first = make([]);
        await keepReadOrder("test:order", "v1", first.cache);
        for (let block = 40; block > 20; block--) await read(first.cache, block);
        timers[0]!();
        while (!findFakeByName(root, READ_ORDER_FILE)?.data.length) await settle();
        const second = make([]);
        await keepReadOrder("test:order", "v1", second.cache);
        await read(second.cache, 40);
        await settle();
        expect(second.transport.ahead()).toEqual([39, 38, 37, 36, 35, 34, 33, 32]);
        const other = make([]);
        await keepReadOrder("test:order", "v2", other.cache);
        await read(other.cache, 40);
        await settle();
        expect(other.transport.ahead()).toEqual([]);
    } finally { globalThis.setInterval = setTimer; }
});