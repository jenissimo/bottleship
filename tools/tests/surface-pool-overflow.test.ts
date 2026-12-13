import { expect, test } from "bun:test";
import { AddressSpace } from "../../src/worker/core/memory/address-space";
import { MemoryManager } from "../../src/worker/core/process";

test("the CPU tail guard is reserved outside the high heap", () => {
    const ramEnd = 0x40100000;
    const tailGuardSize = 0x1000;
    const ram = new Uint8Array(ramEnd);
    const space = new AddressSpace(() => ram);
    space.initializeLayout(ramEnd, tailGuardSize);

    expect(space.getRegion(ramEnd - tailGuardSize - 1)?.kind).toBe("HEAP_HIGH");
    const guard = space.getRegion(ramEnd - tailGuardSize);
    expect(guard?.kind).toBe("RESERVED");
    expect(guard?.perms).toBe("noaccess");
    expect(space.expandLayoutBucket("HEAP_HIGH", 0x100000)).toBe(0);
});

test("surface backing can use upper RAM while retaining its own lifetime", () => {
    const ram = new Uint8Array(0x400000);
    const space = new AddressSpace(() => ram);
    const surfaceBase = 0x100000;
    const surfaceSize = 0x10000;
    const upperBase = surfaceBase + surfaceSize;
    space.registerRegion({ base: surfaceBase, size: surfaceSize, kind: "SURFACE", perms: "rw", owner: "Layout" });
    space.registerRegion({ base: upperBase, size: 0x80000, kind: "HEAP_HIGH", perms: "rw", owner: "Layout" });
    const memory = new MemoryManager(space);
    memory.refreshLayoutBuckets();

    expect(memory.allocSurface(surfaceSize)).toBe(surfaceBase);
    const spilled = memory.allocSurface(0x1000);
    expect(spilled).toBe(upperBase);
    expect(space.getRegion(spilled)?.kind).toBe("SURFACE");
    expect(memory.snapshotHeapAllocations()).toEqual([]);
    ram[spilled] = 123;

    memory.free(spilled);
    expect(space.getRegion(spilled)?.kind).toBe("HEAP_HIGH");
    expect(memory.allocSurface(0x1000)).toBe(spilled);
    expect(ram[spilled]).toBe(0);
});
