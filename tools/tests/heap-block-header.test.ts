/**
 * The bytes in front of a heap block. Windows has the block's own header there. CryNetwork's power
 * function reads the dword before its calloc buffer when a quotient is 0 and never ends if it finds a 1.
 */
import { beforeEach, expect, test } from "bun:test";
import { MEM_THUNK_DATA_BASE } from "../../src/worker/core/cpu/emulator-config";
import { AddressSpace } from "../../src/worker/core/memory/address-space";
import { MemoryManager } from "../../src/worker/core/process";

const CONTROL = 0x2000, KB = 1024, HEADER = 16;
const mem = new Uint8Array(MEM_THUNK_DATA_BASE + 0x10000);
const view = new DataView(mem.buffer);
let manager: MemoryManager;

const make = () => {
    const space = new AddressSpace(() => mem);
    space.initializeLayout(mem.length);
    const made = new MemoryManager(space, () => CONTROL);
    made.refreshLayoutBuckets();
    return made;
};
/** Size and PreviousSize, then SmallTagIndex, Flags, UnusedBytes and SegmentIndex of Windows XP's HEAP_ENTRY. */
const header = (block: number) => [view.getUint16(block - 8, true), view.getUint16(block - 6, true), ...mem.subarray(block - 4, block)];
const busy = (size: number, requested = size) => [((size + 8) >>> 3) & 0xffff, 0, 0, 1, size + 8 - requested, 0];
const frontier = () => manager.getBucketFrontier("HEAP");

beforeEach(() => {
    mem.fill(0, CONTROL, CONTROL + 0x80);
    mem.fill(0, MEM_THUNK_DATA_BASE);
    manager = make();
});

test("a header of its own is in front of every block, whatever its neighbour holds", () => {
    for (const size of [24, 5000, 5001, 70_000, 600_000, 3_000_000]) {
        const before = manager.allocHeapBlock(size), block = manager.allocHeapBlock(size), whole = (size + 7) & ~7;
        mem.fill(1, before, before + whole);
        expect(block - before).toBe(whole + HEADER);
        expect(header(block)).toEqual(busy(whole, size));
        mem.fill(0xff, block, block + whole);
        expect(header(manager.allocHeapBlock(24))).toEqual(busy(24));
    }
});

test("a block out of a free range gets its header too, and the size is the caller's", () => {
    const old = manager.allocHeapBlock(3000), guard = manager.allocHeapBlock(24);
    mem.fill(1, old, old + 3000);
    manager.free(old);
    const blocks = [manager.allocHeapBlock(1000), manager.allocHeapBlock(1000)];
    for (const block of blocks) {
        expect(block > old - HEADER && block < guard).toBe(true);
        expect(header(block)).toEqual(busy(1000));
        expect(manager.getSize(block)).toBe(1000);
        expect(mem.subarray(block, block + 1000).every(b => b === 0)).toBe(true);
    }
    expect(header(guard)).toEqual(busy(24));
});

test("a freed block gives its header back", () => {
    const start = frontier();
    const blocks = Array.from({ length: 50 }, (_, i) => manager.allocHeapBlock(100 + 137 * i));
    for (const i of blocks.keys()) if (i % 2) manager.free(blocks[i]!);
    for (const i of blocks.keys()) if (!(i % 2)) manager.free(blocks[i]!);
    expect(frontier()).toBe(start);
    expect(manager.getMetrics().currentBytes).toBe(0);

    const large = manager.allocHeapBlock(0x90000);
    manager.allocHeapBlock(24);
    manager.free(large);
    expect(manager.allocHeapBlock(0x90000)).toBe(large);
});

test("a block taken from the list of recent ones keeps its header", () => {
    const block = manager.allocHeapBlock(8 * KB);
    manager.recycle(block);
    expect(manager.allocHeapBlock(8 * KB)).toBe(block);
    expect(header(block)).toEqual(busy(8 * KB));
});

test("the list of recent blocks takes none without a header", () => {
    const block = manager.alloc(8 * KB);
    manager.recycle(block);
    expect(manager.getSize(block)).toBeUndefined();
    expect(view.getUint32(CONTROL + 0x70, true)).toBe(0);
});

test("memory at a fixed address does not go over a header", () => {
    const block = manager.allocHeapBlock(8 * KB), none = () => false;
    expect(manager.liveBlockOverlapping(block - HEADER - 0x100, 0x100, none)).toBeNull();
    expect(manager.liveBlockOverlapping(block - HEADER - 0x100, 0x101, none)).toEqual({ addr: block, size: 8 * KB });
});

test("a savestate keeps the headers, and one from before them has none", () => {
    const start = frontier()!;
    const headed = manager.allocHeapBlock(1000), plain = manager.alloc(1000);
    const state = structuredClone(manager.captureState());
    manager = make();
    manager.restoreState(state);
    expect([headed, plain].map(b => manager.getSize(b))).toEqual([1000, 1000]);
    manager.free(plain);
    manager.free(headed);
    expect(frontier()).toBe(start);

    manager = make();
    manager.restoreState({ ...state, allocs: state.allocs.map(([at, size, bucket]) => [at, size & ~1, bucket]) });
    manager.free(plain);
    manager.free(headed);
    expect(frontier()).toBe(headed);
});