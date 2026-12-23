import { expect, test } from "bun:test";
import { AddressSpace } from "../../src/worker/core/memory/address-space";
import { MemoryManager } from "../../src/worker/core/process";

const MEM_SIZE = 0x40000000;
const GRANULARITY = 0x10000;

function makeManager(): MemoryManager {
    const mem = new Uint8Array(MEM_SIZE);
    const space = new AddressSpace(() => mem);
    space.initializeLayout(MEM_SIZE);
    const manager = new MemoryManager(space);
    manager.refreshLayoutBuckets();
    return manager;
}

test("an image is not placed over a live fixed-address reservation above the bump frontier", () => {
    const manager = makeManager();
    const heap = (manager as unknown as { bucketState: Map<string, { limit: number; slabTop?: number }> }).bucketState.get("HEAP")!;
    const ceiling = heap.slabTop ?? heap.limit;
    const reserved = ceiling - 0x1000000;
    const size = 0x10000;
    expect(manager.canPlaceImageAt(reserved, size)).toBe(true);
    manager.allocAt(reserved + 0x8000, 0x4000);
    expect(manager.canPlaceImageAt(reserved, size)).toBe(false);
    expect(manager.canPlaceImageAt(reserved + 0x10000, size)).toBe(true);
    expect(manager.canPlaceImageAt(reserved - GRANULARITY, size)).toBe(true);
});
