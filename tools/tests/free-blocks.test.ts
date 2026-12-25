/** The free ranges of a bucket against a plain list that is searched from end to end. */
import { describe, expect, test } from "bun:test";
import { AddressSpace } from "../../src/worker/core/memory/address-space";
import { FreeBlocks, type FreeBlock } from "../../src/worker/core/memory/free-blocks";
import { MemoryManager } from "../../src/worker/core/process";

const up = (value: number, alignment: number) => Math.ceil(value / alignment) * alignment;

/** The specification: every range is looked at. */
class PlainList {
    blocks: FreeBlock[] = [];
    add(addr: number, size: number): void {
        this.blocks.push({ addr, size });
        this.blocks.sort((a, b) => a.addr - b.addr);
        for (let i = 1; i < this.blocks.length;) {
            const a = this.blocks[i - 1]!, b = this.blocks[i]!;
            if (a.addr + a.size === b.addr) { a.size += b.size; this.blocks.splice(i, 1); } else i++;
        }
    }
    take(size: number, alignment: number, maxWaste: number, minLeftover: number): number {
        let best = -1, bestWaste = Infinity;
        this.blocks.forEach((block, i) => {
            const waste = block.addr + block.size - up(block.addr, alignment) - size;
            if (waste >= 0 && waste <= maxWaste && waste < bestWaste) { best = i; bestWaste = waste; }
        });
        if (best < 0) return 0;
        const { addr, size: whole } = this.blocks.splice(best, 1)[0]!, end = addr + whole;
        const at = Math.max(Math.floor((end - size) / alignment) * alignment, up(addr, alignment));
        if (at - addr >= minLeftover) this.add(addr, at - addr);
        if (end - at - size >= minLeftover) this.add(at + size, end - at - size);
        return at;
    }
    claim(addr: number, size: number): void {
        const end = addr + size;
        this.blocks = this.blocks.flatMap((b) => {
            const to = b.addr + b.size;
            if (to <= addr || b.addr >= end) return [b];
            return [...(b.addr < addr ? [{ addr: b.addr, size: addr - b.addr }] : []), ...(to > end ? [{ addr: end, size: to - end }] : [])];
        });
    }
}

function random(seed: number): (below: number) => number {
    let state = seed;
    return (below) => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 8) % below; };
}

describe("FreeBlocks", () => {
    for (const [name, base] of [["low addresses", 0x100000], ["addresses past 2^31", 0xa0000000]] as const) {
        test(`takes, merges and claims as a search of the whole list does (${name})`, () => {
            const next = random(base + 7), list = new FreeBlocks(), plain = new PlainList();
            const live: FreeBlock[] = [];
            let frontier = base, taken = 0;
            for (let step = 0; step < 6000; step++) {
                const what = next(10);
                if (what < 5) {
                    const size = 8 * (1 + next(next(4) === 0 ? 2000 : 40)), alignment = [8, 8, 8, 16, 64, 4096][next(6)]!;
                    const waste = [Infinity, 0x1000, 64][next(3)]!;
                    const got = list.takeBestFit(size, alignment, waste, 16);
                    expect([step, got]).toEqual([step, plain.take(size, alignment, waste, 16)]);
                    if (got) taken++;
                    live.push({ addr: got || frontier, size });
                    if (!got) frontier += size + 8 * next(3);
                } else if (what < 9 && live.length) {
                    const [block] = live.splice(next(live.length), 1);
                    expect(list.conflict(block!.addr)).toBeUndefined();
                    const merged = list.add(block!.addr, block!.size);
                    plain.add(block!.addr, block!.size);
                    expect(plain.blocks).toContainEqual({ ...merged });
                } else if (list.length > 4) {
                    const from = list.entries[next(list.length)]!, addr = from.addr + 8 * next(4), size = 8 * (1 + next(60));
                    // Whatever a claim runs over and is not free stays with its owner.
                    list.claim(addr, size);
                    plain.claim(addr, size);
                }
                if (step % 50 === 0) expect(list.entries.map((b) => ({ ...b }))).toEqual(plain.blocks);
            }
            expect(list.entries.map((b) => ({ ...b }))).toEqual(plain.blocks);
            expect(taken).toBeGreaterThan(500);
        });
    }

    test("names the range that a second free runs into", () => {
        const list = FreeBlocks.from([{ addr: 0x3000, size: 0x100 }, { addr: 0x1000, size: 0x100 }]);
        expect(list.conflict(0x1000)).toEqual({ addr: 0x1000, size: 0x100 });
        expect(list.conflict(0x10f8)).toEqual({ addr: 0x1000, size: 0x100 });
        expect([list.conflict(0x1100), list.conflict(0xff8), list.conflict(0x2000)]).toEqual([undefined, undefined, undefined]);
    });

    test("a list built from saved ranges finds the same fits", () => {
        const saved = [{ addr: 0x9000, size: 0x40 }, { addr: 0x1000, size: 0x200 }, { addr: 0x5000, size: 0x40 }];
        const list = FreeBlocks.from(saved);
        expect([list.takeBestFit(0x40, 8, Infinity, 16), list.takeBestFit(0x40, 8, Infinity, 16), list.takeBestFit(0x40, 8, Infinity, 16)])
            .toEqual([0x5000, 0x9000, 0x11c0]);
        expect([...list.entries]).toEqual([{ addr: 0x1000, size: 0x1c0 }]);
        expect([list.pop(), list.pop(), list.length, list.takeBestFit(8, 8, Infinity, 16)]).toEqual([{ addr: 0x1000, size: 0x1c0 }, undefined, 0, 0]);
    });
});

describe("MemoryManager over it", () => {
    const manager = () => {
        const mem = new Uint8Array(0x40000000), space = new AddressSpace(() => mem);
        space.initializeLayout(mem.length);
        const m = new MemoryManager(space);
        m.refreshLayoutBuckets();
        return { m, mem };
    };
    const heap = (m: MemoryManager) => m.getBucketStats().find((b) => b.kind === "HEAP")!;

    test("a freed block comes back zeroed, and freeing everything returns the frontier", () => {
        const { m, mem } = manager(), start = heap(m).next;
        const blocks = Array.from({ length: 2000 }, (_, i) => { const size = 0x1008 + 8 * (i % 300); return { size, addr: m.alloc(size) }; });
        for (const b of blocks) mem.fill(0xaa, b.addr, b.addr + b.size);
        for (let i = 0; i < blocks.length; i += 2) m.free(blocks[i]!.addr);
        expect(heap(m).freeBlocks).toBeGreaterThan(900);
        const again = m.alloc(blocks[0]!.size);
        expect(mem.slice(again, again + blocks[0]!.size).every((b) => b === 0)).toBe(true);
        expect(again).toBeLessThan(blocks[1999]!.addr);
        m.free(again);
        for (let i = 1; i < blocks.length; i += 2) m.free(blocks[i]!.addr);
        expect([heap(m).next, heap(m).freeBlocks]).toEqual([start, 0]);
    });

    test("a saved state finds the same blocks", () => {
        const { m } = manager(), blocks = Array.from({ length: 300 }, (_, i) => m.alloc(0x1008 + 16 * (i % 50)));
        for (let i = 0; i < 300; i += 3) m.free(blocks[i]!);
        const state = structuredClone(m.captureState()), sizes = Array.from({ length: 80 }, (_, i) => 0x1008 + 16 * ((i * 7) % 50));
        const first = sizes.map((s) => m.alloc(s));
        m.restoreState(state);
        expect(sizes.map((s) => m.alloc(s))).toEqual(first);
    });
});
