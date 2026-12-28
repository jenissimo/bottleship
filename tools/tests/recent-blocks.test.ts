/** The list of heap blocks that were given back lately, as MemoryManager uses it. The native side is in wwt-hypercall.test.ts. */
import { beforeEach, expect, test } from "bun:test";
import { MEM_THUNK_DATA_BASE } from "../../src/worker/core/cpu/emulator-config";
import { AddressSpace } from "../../src/worker/core/memory/address-space";
import { RECENT_BLOCKS_POINTER } from "../../src/worker/core/memory/recent-blocks";
import { MemoryManager } from "../../src/worker/core/process";
import { Msvcrt } from "../../src/worker/modules/msvcrt";

const CONTROL = 0x2000, KB = 1024;
const mem = new Uint8Array(MEM_THUNK_DATA_BASE + 0x10000);
let manager: MemoryManager, control: number;
/** The entries as [block, size, free]. */
const list = () => {
    const at = new Uint32Array(mem.buffer, CONTROL + RECENT_BLOCKS_POINTER, 1)[0]!;
    if (at === 0) return [];
    const words = new Uint32Array(mem.buffer, at, 64);
    return Array.from({ length: 32 }, (_, i) => [words[2 * i], words[2 * i + 1] & ~1, (words[2 * i + 1] & 1) !== 0] as const).filter(e => e[0]);
};

beforeEach(() => {
    mem.fill(0, CONTROL, CONTROL + 0x80);
    mem.fill(0, MEM_THUNK_DATA_BASE);
    control = CONTROL;
    const space = new AddressSpace(() => mem);
    space.initializeLayout(mem.length);
    manager = new MemoryManager(space, () => control);
    manager.refreshLayoutBuckets();
});

test("the next request of the same size gets the block, zeroed", () => {
    const block = manager.allocHeapBlock(23552);
    manager.allocHeapBlock(16);
    mem.fill(7, block, block + 23552);
    manager.recycle(block);
    expect(list()).toEqual([[block, 23552, true]]);
    expect(manager.allocHeapBlock(23560)).not.toBe(block);
    expect(manager.allocHeapBlock(23552)).toBe(block);
    expect(mem.subarray(block, block + 23552).every(b => b === 0)).toBe(true);
    expect(list()).toEqual([[block, 23552, false]]);
    expect(manager.allocHeapBlock(23552)).not.toBe(block);
});

test("a block in the list has no size and is not in a heap walk", () => {
    const block = manager.allocHeapBlock(8 * KB);
    const live = () => [manager.getSize(block), manager.snapshotHeapAllocations().some(b => b.addr === block)];
    expect(live()).toEqual([8 * KB, true]);
    manager.recycle(block);
    expect(live()).toEqual([undefined, false]);
    manager.allocHeapBlock(8 * KB);
    expect(live()).toEqual([8 * KB, true]);
});

test("a second free of a listed block changes nothing", () => {
    const block = manager.allocHeapBlock(8 * KB);
    manager.recycle(block);
    manager.recycle(block);
    manager.free(block);
    expect(list()).toEqual([[block, 8 * KB, true]]);
    expect(manager.allocHeapBlock(8 * KB)).toBe(block);
    expect(manager.allocHeapBlock(8 * KB)).not.toBe(block);
});

test("free() takes a block in use off the list", () => {
    const block = manager.allocHeapBlock(8 * KB);
    manager.recycle(block);
    manager.allocHeapBlock(8 * KB);
    manager.free(block);
    expect(list()).toEqual([]);
    expect(manager.getSize(block)).toBeUndefined();
});

test("the oldest block leaves a full list and is really freed", () => {
    const blocks = Array.from({ length: 33 }, () => manager.allocHeapBlock(8 * KB));
    expect(manager.getMetrics().allocationCount).toBe(33);
    for (const block of blocks) manager.recycle(block);
    expect(list().map(e => e[0])).toEqual(blocks.slice(1).reverse());
    // 32 blocks and the list itself.
    expect(manager.getMetrics().allocationCount).toBe(33);
});

test("a block in use that leaves the list stays allocated", () => {
    const first = manager.allocHeapBlock(12 * KB);
    manager.recycle(first);
    expect(manager.allocHeapBlock(12 * KB)).toBe(first);
    for (const block of Array.from({ length: 32 }, () => manager.allocHeapBlock(8 * KB))) manager.recycle(block);
    expect(list().some(e => e[0] === first)).toBe(false);
    expect(manager.getSize(first)).toBe(12 * KB);
    manager.recycle(first);
    expect(list()[0]).toEqual([first, 12 * KB, true]);
});

test("small and very large blocks, and those with an alignment of their own, are not listed", () => {
    for (const size of [4 * KB, 64 * KB + 8]) manager.recycle(manager.allocHeapBlock(size));
    expect(list()).toEqual([]);
    manager.recycle(manager.allocHeapBlock(8 * KB));
    const [block] = list()[0]!;
    expect(manager.alloc(8 * KB, "HEAP", "rw", 0x1000)).not.toBe(block);
});

test("a claim of a fixed address gets the room of the blocks that were given back", () => {
    const block = manager.allocHeapBlock(8 * KB), used = manager.allocHeapBlock(8 * KB);
    manager.recycle(manager.allocHeapBlock(12 * KB));
    expect(manager.allocHeapBlock(12 * KB)).toBe(list()[0]![0]);
    manager.recycle(block);
    expect(manager.liveBlockOverlapping(block, 8 * KB, () => false)).toBeNull();
    expect(manager.liveBlockOverlapping(used, 8 * KB, () => false)).toEqual({ addr: used, size: 8 * KB });
    expect(list().map(e => [e[1], e[2]])).toEqual([[12 * KB, false]]);
});

test("before the slab has a control block recycle() frees", () => {
    control = 0;    const block = manager.allocHeapBlock(8 * KB);
    manager.recycle(block);
    expect(manager.getSize(block)).toBeUndefined();
});

test("free lists a block of the CRT, and _msize knows the size it has now", () => {
    const crt = Object.assign(Object.create(Msvcrt.prototype), { process: { memory: manager }, crtAllocations: new Map(), setErrno: () => true });
    const block = crt.malloc(5001), empty = crt.malloc(0);
    expect([crt.msize(block), crt.msize(empty)]).toEqual([5001, 0]);
    crt.free(block);
    expect(list()).toEqual([[block, 5008, true]]);
    // What the native malloc does with it.
    expect(manager.alloc(5004)).toBe(block);
    expect(crt.msize(block)).toBe(5008);
    crt.free(block);
    expect(list()).toEqual([[block, 5008, true]]);
    expect(crt.malloc(5002)).toBe(block);
    expect(crt.msize(block)).toBe(5002);
});
