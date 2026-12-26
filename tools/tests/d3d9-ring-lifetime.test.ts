/**
 * Object lifetime while bindings wait in the write-buffer ring and guest code counts AddRef and
 * Release at once: an object is destroyed exactly when neither the app nor a binding holds it,
 * whatever else shared its drain. The dispatcher and the reference registry are the real ones.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { ThunkDispatcher } from "../../src/worker/core/thunking/thunk-dispatcher";
import { bindHeldSetters } from "../../src/worker/core/thunking/ring-drain";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import {
    addBindingRef, D3D9_COM_REFCOUNT_OFFSET, dropComRefsForRestore, getComRefCount, pinGuestRefcountStore,
    releaseBindingRef, releaseComRef, trackComObject, unpinGuestRefcountStoreForTests,
} from "../../src/worker/modules/d3d9/com-refs";

const RING_CTRL = 0x3000, RING_DATA = 0x3010, RING_CAP = 0x4000, OBJECTS = 0x10000;
const BIND = 21, TARGET = 22, SLOTS = 2;

function guest() {
    const mem = new Uint8Array(1 << 20);
    const m32 = new Uint32Array(mem.buffer);
    Mem.bind(() => mem);
    const stub = { dllName: "d3d9", functionName: "Bind", functionId: BIND, address: 0x1000, argCount: 2, stackCleanupBytes: 8 };
    const generator = {
        findStubsByName: (_d: string, fn: string) => fn.toLowerCase() === "bind" ? [stub] : [],
        getAllStubs: () => [stub],
        getStubById: (id: number) => id === BIND ? stub : undefined,
    };
    const d = new ThunkDispatcher({ add_listener: () => {} } as any, generator as any) as any;
    d.cachedMem8 = mem;
    d.cachedDataView = new DataView(mem.buffer);
    d.cachedMem32 = m32;
    d.cachedWasmBuffer = mem.buffer;
    d.memLength = mem.length;
    d.getMemory = () => mem;
    let bump = 0x8000;
    d.thunkMemoryManager = { stubAllocator: { alloc: (n: number) => { const a = bump; bump += (n + 15) & ~15; return a; } } };
    d.writeBufControlAddr = RING_CTRL;
    d.writeBufDataBase = RING_DATA;
    d.writeBufCapacity = RING_CAP;
    for (let i = 0; i < 32; i++) d.writeBufTrampolineAddrs[i] = 0x2000 + i * 0x40;
    d.register("d3d9", "Bind", () => 0);

    const held = new Array<number>(SLOTS).fill(0);
    let refused = 0;
    // The device's own order: the new reference first, then the old one dropped.
    d.registerWriteBufferFunction("d3d9", "Bind", 2, (_m8: Uint8Array, r32: Uint32Array, at: number) => {
        const slot = r32[at >> 2]!, next = r32[(at >> 2) + 1]!;
        if (held[slot] === next) return;
        if (next !== 0 && !addBindingRef(next)) { refused++; return; }
        if (held[slot] !== 0) releaseBindingRef(held[slot]!);
        held[slot] = next;
    });

    const destroyed: number[] = [];
    const word = (ptr: number) => (ptr + D3D9_COM_REFCOUNT_OFFSET) >> 2;
    let next = OBJECTS;
    return {
        destroyed, held, refused: () => refused,
        /** From here on a split front's drain: `Bind` is held back, the trap `Target` passes it. */
        splitFront(): void {
            d.namesTable[BIND] = "d3d9:Bind";
            d.namesTable[TARGET] = "d3d9:Target";
            d.registerSplitFrontPolicy("d3d9", "Bind", "held");
            d.registerSplitFrontPolicy("d3d9", "Target", "independent");
            d.setWbufSplitClient({
                armed: () => true, drainBegin() {}, drainEnd() {}, replayBegin() {}, replayEnd() {}, ship: () => true,
            });
        },
        target: () => d.drainSplitRing(TARGET),
        drain: () => d.drainWriteBuffer(),
        create(): number {
            const ptr = next;
            next += 0x100;
            trackComObject(ptr, () => destroyed.push(ptr));
            return ptr;
        },
        bind(slot: number, ptr: number): void {
            const at = m32[RING_CTRL >> 2]!;
            m32.set([BIND, slot, ptr], (RING_DATA + at) >> 2);
            m32[RING_CTRL >> 2] = at + 12;
        },
        /** What the guest stubs do: count above one in place, everything else through the trap. */
        addRef(ptr: number): void { m32[word(ptr)]!++; },
        release(ptr: number): void {
            if (m32[word(ptr)]! > 1) m32[word(ptr)]!--;
            else { d.drainWriteBuffer(); releaseComRef(ptr); }
        },
    };
}

const warn = console.warn;
beforeEach(() => { console.warn = () => {}; });
afterEach(() => {
    console.warn = warn;
    bindHeldSetters(null);
    dropComRefsForRestore();
    unpinGuestRefcountStoreForTests();
});

test("an object unbound and bound again in one drain survives the app's Release", () => {
    const g = guest();
    pinGuestRefcountStore();
    const a = g.create(), other = g.create();
    g.bind(0, a);
    g.drain();
    g.bind(0, other);
    g.bind(0, a);
    g.release(a);
    g.drain();
    expect(g.destroyed).toEqual([]);
    expect([g.held[0], g.refused(), getComRefCount(a)]).toEqual([a, 0, 1]);

    g.bind(0, 0);
    g.drain();
    expect(g.destroyed).toEqual([a]);
});

for (const pinned of [true, false]) {
    test(`an object only a held setter is about to bind survives the binding that goes (guest counts: ${pinned})`, () => {
        const g = guest();
        g.splitFront();
        if (pinned) pinGuestRefcountStore();
        const a = g.create();
        // A texture that lives only as the render target, bound for sampling and then replaced.
        addBindingRef(a);
        releaseComRef(a);
        g.bind(0, a);
        g.target();
        expect(g.held[0]).toBe(0);
        releaseBindingRef(a);
        expect([g.destroyed, g.held[0], g.refused(), getComRefCount(a)]).toEqual([[], a, 0, 1]);

        g.bind(0, 0);
        g.target();
        expect(g.destroyed).toEqual([]);
        const other = g.create();
        releaseComRef(other);
        expect(g.destroyed).toEqual([a, other]);
    });
}

test("objects die exactly when neither the app nor a slot holds them", () => {
    const g = guest();
    pinGuestRefcountStore();
    let seed = 0x1234567;
    const random = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 16) % n; };
    const app = new Map<number, number>();
    const bound = new Array<number>(SLOTS).fill(0);
    const all: number[] = [];
    const dead = () => all.filter((p) => !app.has(p) && !bound.includes(p));
    for (let i = 0; i < 6000; i++) {
        const mine = [...app.keys()];
        const pick = mine[random(mine.length || 1)];
        const op = random(8);
        if (pick === undefined || (op === 0 && mine.length < 4)) {
            const ptr = g.create();
            all.push(ptr);
            app.set(ptr, 1);
        } else if (op < 4) {
            const slot = random(SLOTS), ptr = random(6) === 0 ? 0 : pick;
            g.bind(slot, ptr);
            bound[slot] = ptr;
        } else if (op < 5) {
            g.addRef(pick);
            app.set(pick, app.get(pick)! + 1);
        } else {
            g.release(pick);
            if (app.get(pick) === 1) app.delete(pick);
            else app.set(pick, app.get(pick)! - 1);
        }
        if (random(12) === 0) {
            g.drain();
            expect(g.held).toEqual(bound);
            expect([...g.destroyed].sort((x, y) => x - y)).toEqual(dead());
            for (const [ptr, n] of app) expect(getComRefCount(ptr)).toBe(n + bound.filter((b) => b === ptr).length);
        }
    }
    expect(g.refused()).toBe(0);
    expect(g.destroyed.length).toBeGreaterThan(100);
});
