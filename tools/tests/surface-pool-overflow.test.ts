import { expect, test } from "bun:test";
import { AddressSpace } from "../../src/worker/core/memory/address-space";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { MemoryManager } from "../../src/worker/core/process";
import { Logger } from "../../src/worker/core/logger";
import { System } from "../../src/worker/core/system";
import { ModuleRegistry } from "../../src/worker/core/module-registry";
import { exports as kernel32, resetHeapSlab } from "../../src/worker/modules/kernel32/memory";
import {
    MEM_HEAP_BASE, MEM_HEAP_HIGH_BASE, MEM_HEAP_SIZE, MEM_ROM_BASE, MEM_SURFACE_BASE, MEM_SURFACE_SIZE, MEM_THUNK_DATA_BASE, MEM_THUNK_DATA_SIZE,
} from "../../src/worker/core/cpu/emulator-config";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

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

test("a full low heap spills every allocation and reports the refusal once", () => {
    const ram = new Uint8Array(0x400000);
    const space = new AddressSpace(() => ram);
    const lowBase = 0x100000, lowSize = 0x10000, highBase = lowBase + lowSize;
    space.registerRegion({ base: lowBase, size: lowSize, kind: "HEAP", perms: "rw", owner: "Layout" });
    space.registerRegion({ base: highBase, size: 0x80000, kind: "HEAP_HIGH", perms: "rw", owner: "Layout" });
    const memory = new MemoryManager(space);
    memory.refreshLayoutBuckets();
    const lines: string[] = [];
    const tap = (entry: { message: string }) => { if (/expandLayoutBucket|MemoryManager/.test(entry.message)) lines.push(entry.message); };
    Logger.addLogTap(tap);
    try {
        expect(memory.alloc(lowSize, "HEAP")).toBe(lowBase);
        for (let i = 0; i < 50; i++) expect(memory.alloc(0x1000, "HEAP")).toBe(highBase + i * 0x1000);
        expect(lines).toEqual([
            `expandLayoutBucket: HEAP expansion exceeds total memory (0x${(highBase + 0x4000000).toString(16)} > 0x${ram.length.toString(16)})`,
        ]);
    } finally {
        Logger.removeLogTap(tap);
    }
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

const PAGE = 0x1000, MEM_COMMIT = 0x1000, MEM_RESERVE = 0x2000, MEM_FREE = 0x10000, OUT = 0x10000;

function withHighHeap(body: (memory: MemoryManager, query: (address: number) => { base: number; allocationBase: number; regionSize: number; state: number; type: number }, space: AddressSpace) => void, size = MEM_HEAP_HIGH_BASE + 0x400000, surfaces = MEM_SURFACE_SIZE) {
    const ram = new Uint8Array(size);
    const view = new DataView(ram.buffer);
    const space = new AddressSpace(() => ram);
    space.initializeLayout(ram.length);
    const memory = new MemoryManager(space);
    memory.refreshLayoutBuckets();
    const system = System.getInstance() as any;
    const savedProcess = system.process, savedScheduler = system.scheduler;
    Mem.bind(() => ram);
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
        if (surfaces) expect(memory.allocSurface(surfaces)).not.toBe(0);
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

test("VirtualQuery reports a heap block above the surfaces as committed and ends the free range before it", () => {
    withHighHeap((memory, query) => {
        memory.alloc(MEM_HEAP_SIZE);
        const upper = memory.allocTopDown(3 * PAGE, PAGE), lower = memory.allocTopDown(PAGE, PAGE);
        expect(lower).toBeGreaterThanOrEqual(MEM_HEAP_HIGH_BASE);
        expect(query(upper + PAGE + 5)).toMatchObject({ base: upper + PAGE, allocationBase: upper + PAGE, regionSize: PAGE, state: MEM_COMMIT });
        expect(query(lower)).toMatchObject({ regionSize: PAGE, state: MEM_COMMIT });
        const gap = query(MEM_HEAP_HIGH_BASE);
        expect([gap.state, gap.base + gap.regionSize]).toEqual([MEM_FREE, lower]);
    });
});

test("VirtualAlloc can reserve everything that VirtualQuery calls free", () => {
    const UNIT = 0x10000, MB = 0x100000, NOACCESS = 1, RELEASE = 0x8000;
    withHighHeap((memory, query, space) => {
        const ram = System.getInstance().process!.getCurrentMemory();
        const call = (name: string, ...args: number[]) => (kernel32[name] as any)({}, ram, args) >>> 0;
        const reserve = (address: number, size: number) => call("VirtualAlloc", address, size, MEM_RESERVE, NOACCESS);
        const block = memory.allocTopDown(UNIT, UNIT);
        expect(block).toBeLessThan(MEM_HEAP_HIGH_BASE);
        const heldAbove = reserve(MEM_HEAP_HIGH_BASE + 2 * MB, UNIT);
        expect(heldAbove).toBe(MEM_HEAP_HIGH_BASE + 2 * MB);

        const free: number[] = [];
        for (let address = UNIT; address < ram.length;) {
            const { base, regionSize, state } = query(address);
            if (state === MEM_FREE) {
                free.push(base);
                expect(reserve(base, regionSize)).toBe(base);
                expect(query(base).state).toBe(MEM_RESERVE);
                expect(call("VirtualFree", base, 0, RELEASE)).toBe(1);
                expect(query(base)).toMatchObject({ base, state: MEM_FREE });
            }
            // One step over what is in use below the upper heap, page by page as it is.
            address = base + regionSize === MEM_HEAP_BASE ? MEM_THUNK_DATA_BASE + MEM_THUNK_DATA_SIZE : base + regionSize;
            if (address === MEM_ROM_BASE) address = MEM_SURFACE_BASE + MEM_SURFACE_SIZE;
        }
        expect(free).toEqual([MEM_HEAP_HIGH_BASE, heldAbove + UNIT]);

        // What the claim skipped is still there for everybody else.
        memory.alloc(MEM_HEAP_SIZE - 2 * UNIT);
        const other = memory.alloc(MB);
        expect(other >= MEM_HEAP_HIGH_BASE && other + MB <= heldAbove).toBe(true);
        expect(reserve(other, UNIT)).toBe(0);
        space.registerRegion({ base: heldAbove + MB, size: UNIT, kind: "ROM", perms: "rx", owner: "PELoader", tag: "a.dll" });
        expect(reserve(heldAbove + MB, UNIT)).toBe(0);
    }, MEM_HEAP_HIGH_BASE + 8 * MB, 0);
});

test("surface backing falls back to the process heap when no upper RAM exists", () => {
    const ram = new Uint8Array(0x400000);
    const space = new AddressSpace(() => ram);
    const heapBase = 0x100000;
    const surfaceBase = 0x300000;
    const surfaceSize = 0x10000;
    space.registerRegion({ base: heapBase, size: 0x100000, kind: "HEAP", perms: "rw", owner: "Layout" });
    space.registerRegion({ base: surfaceBase, size: surfaceSize, kind: "SURFACE", perms: "rw", owner: "Layout" });
    const memory = new MemoryManager(space);
    memory.refreshLayoutBuckets();

    expect(memory.allocSurface(surfaceSize)).toBe(surfaceBase);
    const heapBlock = memory.alloc(0x2000);
    const spilled = memory.allocSurface(0x20);
    expect(spilled).toBeGreaterThanOrEqual(heapBase);
    expect(spilled + 0x1000).toBeLessThanOrEqual(heapBase + 0x100000);
    expect(space.getRegion(spilled)?.kind).toBe("SURFACE");
    expect(memory.snapshotHeapAllocations()).toEqual([{ addr: heapBlock, size: 0x2000 }]);
    ram[spilled] = 77;

    memory.free(spilled);
    expect(space.getRegion(spilled)?.kind).toBe("HEAP");
    memory.free(heapBlock);
    expect(memory.snapshotHeapAllocations()).toEqual([]);
});

test("surface backing spills into the process heap when the high heap exists but is full", () => {
    const ram = new Uint8Array(0x400000);
    const space = new AddressSpace(() => ram);
    const heapBase = 0x100000;
    const heapSize = 0x100000;
    const surfaceBase = 0x300000;
    const surfaceSize = 0x10000;
    const highBase = 0x320000;
    const highSize = 0x4000;
    space.registerRegion({ base: heapBase, size: heapSize, kind: "HEAP", perms: "rw", owner: "Layout" });
    space.registerRegion({ base: surfaceBase, size: surfaceSize, kind: "SURFACE", perms: "rw", owner: "Layout" });
    space.registerRegion({ base: highBase, size: highSize, kind: "HEAP_HIGH", perms: "rw", owner: "Layout" });
    const memory = new MemoryManager(space);
    memory.refreshLayoutBuckets();

    expect(memory.allocSurface(surfaceSize)).toBe(surfaceBase);
    const heapBlock = memory.alloc(0x2000);
    expect(heapBlock).toBeGreaterThanOrEqual(heapBase);
    expect(heapBlock).toBeLessThan(heapBase + heapSize);

    const highSpill = memory.allocSurface(highSize);
    expect(highSpill).toBe(highBase);
    expect(space.getRegion(highSpill)?.kind).toBe("SURFACE");

    const heapSpill = memory.allocSurface(0x20);
    expect(heapSpill).toBeGreaterThanOrEqual(heapBase);
    expect(heapSpill + 0x1000).toBeLessThanOrEqual(heapBase + heapSize);
    expect(heapSpill).not.toBe(heapBlock);
    expect(space.getRegion(heapSpill)?.kind).toBe("SURFACE");

    expect(memory.snapshotHeapAllocations()).toEqual([{ addr: heapBlock, size: 0x2000 }]);

    memory.free(heapSpill);
    expect(space.getRegion(heapSpill)?.kind).toBe("HEAP");
    expect(space.getRegion(highSpill)?.kind).toBe("SURFACE");
    expect(memory.snapshotHeapAllocations()).toEqual([{ addr: heapBlock, size: 0x2000 }]);

    memory.free(highSpill);
    expect(space.getRegion(highSpill)?.kind).toBe("HEAP_HIGH");
    expect(memory.snapshotHeapAllocations()).toEqual([{ addr: heapBlock, size: 0x2000 }]);

    expect(memory.allocSurface(highSize)).toBe(highSpill);
    expect(memory.allocSurface(0x20)).toBe(heapSpill);
    memory.free(heapBlock);
    expect(memory.snapshotHeapAllocations().map(entry => entry.addr)).not.toContain(heapBlock);
});

test("VirtualQuery stops the free gap at the unsigned high spill page", () => {
    const base = 0x80000000;
    withHighHeap((_memory, query, space) => {
        space.registerRegion({ base: base + 32, size: PAGE, kind: "SURFACE", perms: "rw", owner: "spill" });
        expect(query(base - 3 * PAGE)).toMatchObject({ state: MEM_FREE, regionSize: 3 * PAGE });
        expect(query(base + 32)).toMatchObject({ state: MEM_COMMIT, allocationBase: base, regionSize: 2 * PAGE });
    }, base + 4 * PAGE);
});

const MB = 1024 * 1024;

/** 1 MB of low heap, 48 MB of SURFACE and, above it, `high` bytes of HEAP_HIGH. */
function fullHeap(high = 0x10000) {
    const heapBase = MB, surfaceBase = 2 * MB, surfaceEnd = surfaceBase + 48 * MB;
    const ram = new Uint8Array(surfaceEnd + high);
    const space = new AddressSpace(() => ram);
    space.registerRegion({ base: heapBase, size: MB, kind: "HEAP", perms: "rw", owner: "Layout" });
    space.registerRegion({ base: surfaceBase, size: 48 * MB, kind: "SURFACE", perms: "rw", owner: "Layout" });
    if (high) space.registerRegion({ base: surfaceEnd, size: high, kind: "HEAP_HIGH", perms: "rw", owner: "Layout" });
    const memory = new MemoryManager(space);
    memory.refreshLayoutBuckets();
    memory.alloc(MB);
    if (high) expect(memory.alloc(high)).toBe(surfaceEnd);
    return { ram, space, memory, surfaceBase, surfaceEnd };
}

for (const high of [0x10000, 0]) {
    test(`a full heap grows into the unused top of SURFACE (${high ? "with" : "without"} upper RAM)`, () => {
        const { ram, space, memory, surfaceBase, surfaceEnd } = fullHeap(high);
        const pixels = memory.allocSurface(0x1000);
        expect(pixels).toBe(surfaceBase);
        const old = memory.allocSurface(47 * MB);
        ram.fill(0xAA, old, old + 47 * MB); // a level's surfaces, released before the heap filled up
        memory.free(old);

        const small = memory.alloc(0x100);
        const large = memory.alloc(20 * MB);
        for (const [ptr, size] of [[small, 0x100], [large, 20 * MB]] as const) {
            expect(ptr).toBeGreaterThanOrEqual(surfaceEnd - 32 * MB);
            expect(ptr + size).toBeLessThanOrEqual(surfaceEnd);
            expect(space.getRegion(ptr)?.kind).toBe("HEAP_HIGH");
            expect(ram.subarray(ptr, ptr + size).every(byte => byte === 0)).toBe(true);
        }
        expect(memory.snapshotHeapAllocations().map(entry => entry.addr)).toContain(large);

        // The next loan is what is left above the live surface, and no more than that.
        const second = memory.alloc(14 * MB);
        expect(second).toBeGreaterThan(pixels + 0x1000);
        expect(() => memory.alloc(14 * MB)).toThrow("exhausted");
        expect(space.getRegion(pixels)?.kind).toBe("SURFACE");
        memory.free(large);
        expect(memory.alloc(20 * MB)).toBe(large);
    });
}

test("SURFACE keeps working after a loan, and a savestate keeps the moved boundary", () => {
    const { ram, space, memory, surfaceBase, surfaceEnd } = fullHeap();
    const block = memory.alloc(0x4000);
    const saved = structuredClone({ space: space.captureState(), memory: memory.captureState() });

    const other = new AddressSpace(() => ram);
    other.restoreState(saved.space);
    const restored = new MemoryManager(other);
    restored.restoreState(saved.memory);
    for (const [where, heap] of [[space, memory], [other, restored]] as const) {
        expect(where.getRegion(block)?.kind).toBe("HEAP_HIGH");
        expect(heap.allocSurface(8 * MB)).toBe(surfaceBase);
        expect(where.getRegion(surfaceEnd - 32 * MB - 1)?.kind).toBe("SURFACE");
        const spilled = heap.allocSurface(10 * MB); // no longer fits below the boundary
        expect(spilled).toBeGreaterThanOrEqual(surfaceEnd - 32 * MB);
        expect(where.getRegion(spilled)?.kind).toBe("SURFACE");
    }
});

test("VirtualAlloc reaches borrowed space and VirtualQuery ends the surface pool below it", () => {
    withHighHeap((memory, query) => {
        memory.alloc(MEM_HEAP_SIZE);
        expect(memory.alloc(0x400000)).toBe(MEM_HEAP_HIGH_BASE);
        const boundary = MEM_HEAP_HIGH_BASE - 32 * MB;
        const ram = memory['addressSpace'].getMemory();
        const block = (kernel32.VirtualAlloc as any)({}, ram, [0, 0x20000, MEM_COMMIT | MEM_RESERVE, 4]) >>> 0;
        expect(block).toBeGreaterThanOrEqual(boundary);
        expect(block).toBeLessThan(MEM_HEAP_HIGH_BASE);
        expect(query(block + PAGE)).toMatchObject({ allocationBase: block, state: MEM_COMMIT });
        const pool = query(boundary - PAGE);
        expect(pool.state).toBe(MEM_RESERVE);
        expect(pool.base + pool.regionSize).toBe(boundary);
    }, MEM_HEAP_HIGH_BASE + 0x400000, 0);
});
