import { expect, test } from "bun:test";
import { AddressSpace } from "../../src/worker/core/memory/address-space";
import { MemoryManager } from "../../src/worker/core/process";
import { System } from "../../src/worker/core/system";
import { ModuleRegistry } from "../../src/worker/core/module-registry";
import { exports as kernel32, resetHeapSlab } from "../../src/worker/modules/kernel32/memory";
import { MEM_HEAP_HIGH_BASE, MEM_SURFACE_SIZE } from "../../src/worker/core/cpu/emulator-config";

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

const PAGE = 0x1000, MEM_COMMIT = 0x1000, MEM_FREE = 0x10000, OUT = 0x10000;

function withHighHeap(body: (memory: MemoryManager, query: (address: number) => { base: number; allocationBase: number; regionSize: number; state: number; type: number }, space: AddressSpace) => void, size = MEM_HEAP_HIGH_BASE + 0x400000) {
    const ram = new Uint8Array(size);
    const view = new DataView(ram.buffer);
    const space = new AddressSpace(() => ram);
    space.initializeLayout(ram.length);
    const memory = new MemoryManager(space);
    memory.refreshLayoutBuckets();
    const system = System.getInstance() as any;
    const savedProcess = system.process, savedScheduler = system.scheduler;
    system.process = { addressSpace: space, memory, moduleRegistry: new ModuleRegistry(), getCurrentMemory: () => ram };
    system.scheduler = { setLastError: () => {}, findStackReservation: () => null };
    resetHeapSlab();
    const query = (address: number) => {
        expect((kernel32.VirtualQuery as any)({}, ram, [address, OUT, 28])).toBe(28);
        const [base, allocationBase, , regionSize, state, , type] =
            Array.from({ length: 7 }, (_, i) => view.getUint32(OUT + i * 4, true));
        return { base, allocationBase, regionSize, state, type };
    };
    try {
        expect(memory.allocSurface(MEM_SURFACE_SIZE)).not.toBe(0);
        body(memory, query, space);
    } finally {
        resetHeapSlab();
        system.process = savedProcess;
        system.scheduler = savedScheduler;
    }
}

test("VirtualQuery reports spilled surface pages as committed and bounds free runs at them", () => {
    withHighHeap((memory, query) => {
        const first = memory.allocSurface(3 * PAGE);
        const second = memory.allocSurface(PAGE);
        expect(first).toBeGreaterThanOrEqual(MEM_HEAP_HIGH_BASE);
        expect(second).toBe(first + 3 * PAGE);
        expect(query(first)).toMatchObject({ base: first, allocationBase: first, regionSize: 3 * PAGE, state: MEM_COMMIT });
        expect(query(first + PAGE)).toMatchObject({ base: first + PAGE, allocationBase: first, regionSize: 2 * PAGE, state: MEM_COMMIT });
        expect(query(first + 3 * PAGE - 1)).toMatchObject({ allocationBase: first, regionSize: PAGE, state: MEM_COMMIT });
        expect(query(second)).toMatchObject({ allocationBase: second, regionSize: PAGE, state: MEM_COMMIT });

        memory.free(first);
        const gap = query(first + PAGE);
        expect(gap.state).toBe(MEM_FREE);
        expect(gap.base + gap.regionSize).toBe(second);
        expect(query(second).state).toBe(MEM_COMMIT);

        memory.free(second);
        for (const address of [first, first + PAGE, second]) {
            const freed = query(address);
            expect(freed.state).toBe(MEM_FREE);
            expect(freed.regionSize).toBeGreaterThan(3 * PAGE);
        }
    });
});

test("VirtualQuery keeps a spill that starts inside a page committed after the surface before it is freed", () => {
    withHighHeap((memory, query) => {
        const first = memory.allocSurface(0x20);
        const second = memory.allocSurface(PAGE);
        expect(first).toBeGreaterThanOrEqual(MEM_HEAP_HIGH_BASE);
        expect(first & 0xFFF).toBe(0);
        expect(second).toBe(first + 0x20);
        const secondEnd = second + PAGE;
        const lastPage = (secondEnd - 1) & ~0xFFF;
        const checkLive = () => {
            for (const address of [second, secondEnd - 1]) {
                const q = query(address);
                expect(q.state).toBe(MEM_COMMIT);
                expect(q.regionSize).toBeGreaterThanOrEqual(PAGE);
                expect(q.base & 0xFFF).toBe(0);
                expect(q.base + q.regionSize).toBeGreaterThan(address);
            }
            expect(query(lastPage).state).toBe(MEM_COMMIT);
        };
        checkLive();

        memory.free(first);
        checkLive();
        expect(query(first).state).toBe(MEM_COMMIT);

        const walked: number[] = [];
        for (let address = first - 2 * PAGE; address < secondEnd + PAGE; ) {
            const q = query(address);
            expect(q.regionSize).toBeGreaterThanOrEqual(PAGE);
            expect(q.regionSize % PAGE).toBe(0);
            walked.push(q.state);
            address = q.base + q.regionSize;
        }
        expect(walked).toContain(MEM_COMMIT);

        memory.free(second);
        for (const address of [first, second, secondEnd - 1]) {
            const freed = query(address);
            expect(freed.state).toBe(MEM_FREE);
            expect(freed.regionSize).toBeGreaterThanOrEqual(PAGE);
        }
    });
});

test("VirtualQuery stops the free gap at the unsigned high spill page", () => {
    const base = 0x80000000;
    withHighHeap((_memory, query, space) => {
        space.registerRegion({ base: base + 32, size: PAGE, kind: "SURFACE", perms: "rw", owner: "spill" });
        expect(query(base - 3 * PAGE)).toMatchObject({ state: MEM_FREE, regionSize: 3 * PAGE });
        expect(query(base + 32)).toMatchObject({ state: MEM_COMMIT, allocationBase: base, regionSize: 2 * PAGE });
    }, base + 4 * PAGE);
});
