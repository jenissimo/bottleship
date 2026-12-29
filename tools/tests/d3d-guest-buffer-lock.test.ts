/**
 * Vertex/index buffer Lock/Unlock on the write-buffer ring (D3D8 and D3D9).
 *
 * Three claims, each checked against its own oracle:
 *  - the trampoline, EXECUTED as translated x86, answers exactly the locks it may and hands every
 *    other one to the OUT trap with nothing written;
 *  - the module publishes a buffer's storage where the trampoline looks and withdraws it at the
 *    end of the buffer's life;
 *  - a split twin receives the same calls and bytes, in the same order, whether the locks trapped
 *    or rode the ring, and what it receives is what the guest wrote.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { writeMappedLockTrampoline } from "../../src/worker/modules/d3d9/capture-trampolines";
import { GUEST_BUFFER_LOCK, publishBufferStorage, retireBufferStorage } from "../../src/worker/modules/d3d-common/guest-buffer-lock";
import { ThunkDispatcher } from "../../src/worker/core/thunking/thunk-dispatcher";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { devices, resourceToDevice } from "../../src/worker/modules/d3d9/shared-state";
import { attachD3D9Split, resetD3D9SplitStreamForTests } from "../../src/worker/modules/d3d9/split";
import { splitFlush, splitStats } from "../../src/worker/render/split/stream";
import { registerFastPathD3D9Functions } from "../../src/worker/modules/d3d9/fast-path";
import { runGuest } from "./helpers/run-guest";

const NOOVERWRITE = 0x1000, DISCARD = 0x2000, READONLY = 0x10, NOSYSLOCK = 0x800;

const asset = (path: string) => Bun.file(new URL(`../../public/${path}`, import.meta.url)).arrayBuffer();

describe("the trampoline, executed", () => {
    const CTRL = 0x30000, RING = 0x30100, CAPACITY = 0x400, FID = 0x1234;
    const BUFFER = 0x31000, UNPUBLISHED = 0x31100, OUT = 0x32000, STACK = 0x40000, DONE = 0x21000;
    const STORAGE = 0x50000, SIZE = 0x100;
    const STRIDE = 24;

    for (const preserveFlags of [false, true]) {
        test(`answers what it may and traps the rest (pushfd frame: ${preserveFlags})`, async () => {
            const ramSize = 4 << 20;
            const machine = new BottleShipMachine(await WwtCompiler.fromBytes(await asset("wwt-provider/wwt_abi11.wasm"), "fast"), ramSize);
            await machine.init();
            const flags = globalThis as { __stubsPreserveEflags?: boolean };
            const flagsBefore = flags.__stubsPreserveEflags;
            flags.__stubsPreserveEflags = preserveFlags;
            try {
                const state = machine.nativeAlloc(4096, 4096);
                const hypercall = await installWwtHypercall(machine, ramSize, state, {
                    hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm"),
                });
                const core = new WwtCpu(machine, ramSize, hypercall, state);
                const mem = core.mem8 as Uint8Array;
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                const u32 = (a: number) => view.getUint32(a, true);
                const put = (a: number, v: number) => view.setUint32(a, v >>> 0, true);

                let bump = 0x20000;
                const tramp = writeMappedLockTrampoline(
                    { alloc: (n: number) => { const a = bump; bump += (n + 15) & ~15; return a; } },
                    () => mem, CTRL, RING, CAPACITY, GUEST_BUFFER_LOCK).trampAddr;
                mem.set([0xba, 0x34, 0x12, 0, 0, 0xef], DONE);        // mov edx,0x1234; out dx,eax
                put(BUFFER + GUEST_BUFFER_LOCK.baseField, STORAGE);
                put(BUFFER + GUEST_BUFFER_LOCK.sizeField, SIZE);
                put(UNPUBLISHED + GUEST_BUFFER_LOCK.baseField, STORAGE);

                const traps: number[] = [];
                let answer = -1;
                core.io.register_write(0xb077, null, undefined, undefined, (v: number) => { traps.push(v >>> 0); });
                core.io.register_write(0x1234, null, undefined, undefined, (v: number) => { answer = v >>> 0; core.requestYield(); });
                core.enterProtectedMode({ eip: DONE, esp: STACK, gdtBase: 0, idtBase: 0 });

                const call = (args: number[], head = 0) => {
                    traps.length = 0; answer = -1;
                    put(CTRL, head);
                    put(OUT, 0xcccccccc);
                    put(RING + head, 0xeeeeeeee);
                    put(STACK, DONE);
                    args.forEach((a, i) => put(STACK + 4 + i * 4, a));
                    core.reg32.set([FID, 0x0c0c0c0c, 0x0d0d0d0d, 0x0b0b0b0b, STACK, 0x0e0e0e0e, 0x51515151, 0xd1d1d1d1 | 0]);
                    core.instruction_pointer[0] = tramp;
                    runGuest(core, () => answer >= 0);
                    expect(answer).not.toBe(-1);
                    // stdcall: five arguments popped, callee-saved registers intact.
                    expect(core.reg32[4]! >>> 0).toBe(STACK + STRIDE);
                    expect([core.reg32[3], core.reg32[5], core.reg32[6], core.reg32[7]].map((r) => r! >>> 0))
                        .toEqual([0x0b0b0b0b, 0x0e0e0e0e, 0x51515151, 0xd1d1d1d1]);
                };

                for (const [offset, size, lockFlags, head] of [
                    [0, 0, NOOVERWRITE, 0], [0x40, 0x20, NOOVERWRITE, 0], [0x40, SIZE - 0x40, NOOVERWRITE | NOSYSLOCK, 48],
                    [SIZE - 1, 0, NOOVERWRITE, 0], [0, SIZE, NOOVERWRITE, CAPACITY - STRIDE - 4],
                ] as const) {
                    call([BUFFER, offset, size, OUT, lockFlags], head);
                    expect({ traps, answer, ptr: u32(OUT), head: u32(CTRL) })
                        .toEqual({ traps: [], answer: 0, ptr: STORAGE + offset, head: head + STRIDE });
                    expect(Array.from({ length: 6 }, (_, i) => u32(RING + head + i * 4)))
                        .toEqual([FID, BUFFER, offset, size, OUT, lockFlags]);
                }

                for (const [why, args, head] of [
                    ["DISCARD", [BUFFER, 0, 0, OUT, DISCARD], 0],
                    ["plain", [BUFFER, 0, 0, OUT, 0], 0],
                    ["DISCARD|NOOVERWRITE", [BUFFER, 0, 0, OUT, DISCARD | NOOVERWRITE], 0],
                    ["READONLY|NOOVERWRITE", [BUFFER, 0, 0, OUT, READONLY | NOOVERWRITE], 0],
                    ["offset at the end", [BUFFER, SIZE, 0, OUT, NOOVERWRITE], 0],
                    ["offset past the end", [BUFFER, 0xfffffff0, 0, OUT, NOOVERWRITE], 0],
                    ["size past the end", [BUFFER, 0x40, SIZE - 0x3f, OUT, NOOVERWRITE], 0],
                    ["huge size", [BUFFER, 0x40, 0xffffffff, OUT, NOOVERWRITE], 0],
                    ["null this", [0, 0, 0, OUT, NOOVERWRITE], 0],
                    ["null ppData", [BUFFER, 0, 0, 0, NOOVERWRITE], 0],
                    ["storage not published", [UNPUBLISHED, 0, 0, OUT, NOOVERWRITE], 0],
                    ["ring full", [BUFFER, 0, 0, OUT, NOOVERWRITE], CAPACITY - STRIDE],
                ] as Array<[string, number[], number]>) {
                    call(args, head);
                    expect({ why, traps, ptr: u32(OUT), head: u32(CTRL), entry: u32(RING + head) })
                        .toEqual({ why, traps: [FID], ptr: 0xcccccccc, head, entry: 0xeeeeeeee });
                }
            } finally {
                flags.__stubsPreserveEflags = flagsBefore;
                machine.dispose();
            }
        });
    }
});

// ── A guest that locks through the trap or through the ring ─────────────────────────────────

const RING_CTRL = 0x3000, RING_DATA = 0x4000, RING_CAP = 0x4000;
const DEVICE = 0x5f003000, VB = 0x9000, IB = 0x9100, VB_STORE = 0xa000, IB_STORE = 0xb000, STORE_SIZE = 0x100;
const ESP = 0x8000, PP_DATA = 0x8100;

const STUBS = [
    { id: 60, name: "IDirect3DDevice9_SetRenderState", argCount: 3 },
    { id: 61, name: "IDirect3DDevice9_DrawPrimitive", argCount: 4 },
    { id: 62, name: "IDirect3DVertexBuffer9_Lock", argCount: 5 },
    { id: 63, name: "IDirect3DVertexBuffer9_Unlock", argCount: 1 },
    { id: 64, name: "IDirect3DIndexBuffer9_Lock", argCount: 5 },
    { id: 65, name: "IDirect3DIndexBuffer9_Unlock", argCount: 1 },
] as const;
type StubName = (typeof STUBS)[number]["name"];
const idOf = (name: StubName) => STUBS.find((s) => s.name === name)!.id;
const stubAddr = (i: number) => 0x1000 + i * 0x10;

/** Just enough device: buffers with a guest-side store (front) or a private one (twin). */
class BufferDevice {
    role = "both";
    isExtended = false;
    log: string[] = [];
    locked = new Map<number, { offset: number; size: number }>();
    own = new Uint8Array(STORE_SIZE * 2);
    constructor(readonly guest: Uint8Array | null) {}
    hasBuffer(ptr: number) { return ptr === VB || ptr === IB; }
    private slot(ptr: number) { return ptr === VB ? 0 : STORE_SIZE; }
    private lock(kind: string, ptr: number, offset: number, size: number, flags: number): number {
        this.log.push(`lock ${kind} +${offset} ${size} ${flags.toString(16)}`);
        this.locked.set(ptr, { offset, size: size || STORE_SIZE - offset });
        return (ptr === VB ? VB_STORE : IB_STORE) + offset;
    }
    private apply(kind: string, ptr: number, bytes: Uint8Array | null): number {
        const range = this.locked.get(ptr);
        if (!range || !bytes) return 0;
        this.own.set(bytes.subarray(0, range.size), this.slot(ptr) + range.offset);
        this.locked.delete(ptr);
        this.log.push(`unlock ${kind} ${Array.from(bytes.subarray(0, 4)).join(",")}`);
        return 0;
    }
    private bytesOf(ptr: number): Uint8Array | null {
        const range = this.locked.get(ptr);
        const base = (ptr === VB ? VB_STORE : IB_STORE) + (range?.offset ?? 0);
        return range ? this.guest!.subarray(base, base + range.size) : null;
    }
    lockVertexBuffer(ptr: number, offset: number, size: number, flags = 0) { return this.lock("vb", ptr, offset, size, flags); }
    lockIndexBuffer(ptr: number, offset: number, size: number, flags = 0) { return this.lock("ib", ptr, offset, size, flags); }
    captureLockedVertexBytes(ptr: number) { return this.bytesOf(ptr); }
    captureLockedIndexBytes(ptr: number) { return this.bytesOf(ptr); }
    unlockVertexBuffer(ptr: number, _mem: Uint8Array) { return this.apply("vb", ptr, this.bytesOf(ptr)); }
    unlockIndexBuffer(ptr: number, _mem: Uint8Array) { return this.apply("ib", ptr, this.bytesOf(ptr)); }
    unlockVertexBufferBytes(ptr: number, bytes: Uint8Array | null) { return this.apply("vb", ptr, bytes); }
    unlockIndexBufferBytes(ptr: number, bytes: Uint8Array | null) { return this.apply("ib", ptr, bytes); }
    setRenderState(state: number, value: number) { this.log.push(`rs ${state}=${value}`); return 0; }
    drawPrimitive(_type: number, start: number, count: number) {
        this.log.push(`draw vb[${this.own[start]}] ib[${this.own[STORE_SIZE + start]}] x${count}`);
        return 0;
    }
}

function dispatcherOver(mem: Uint8Array): any {
    const stubs = STUBS.map((s, i) => ({
        dllName: "d3d9", functionName: s.name, functionId: s.id,
        address: stubAddr(i), argCount: s.argCount, stackCleanupBytes: s.argCount * 4,
    }));
    const generator = {
        findStubsByName: (dll: string, fn: string) => stubs.filter((s) =>
            s.dllName === dll.toLowerCase() && s.functionName.toLowerCase() === fn.toLowerCase()),
        getAllStubs: () => stubs,
        getStubById: (id: number) => stubs.find((s) => s.functionId === id),
    };
    const d = new ThunkDispatcher({ add_listener: () => {} } as any, generator as any) as any;
    d.cachedMem8 = mem;
    d.cachedDataView = new DataView(mem.buffer);
    d.cachedMem32 = new Uint32Array(mem.buffer, 0, mem.byteLength >>> 2);
    d.cachedWasmBuffer = mem.buffer;
    d.cachedReg32Raw = new Int32Array(mem.buffer, 64, 8);
    d.memLength = mem.length;
    d.getMemory = () => mem;
    let bump = 0x10000;
    d.thunkMemoryManager = { stubAllocator: { alloc: (n: number) => { const a = bump; bump += (n + 15) & ~15; return a; } } };
    d.writeBufControlAddr = RING_CTRL;
    d.writeBufDataBase = RING_DATA;
    d.writeBufCapacity = RING_CAP;
    for (let i = 0; i < 32; i++) d.writeBufTrampolineAddrs[i] = 0x2000 + i * 0x40;
    for (const s of STUBS) d.register("d3d9", s.name, () => 0);
    return d;
}

/** The dispatcher minus the guest refcount stubs, whose installation pins process-wide state. */
const withoutRefStubs = (d: any): any => new Proxy(d, {
    get: (t, prop) => {
        if (typeof prop === "string" && (prop.includes("Guest") || prop.includes("IncRef"))) return undefined;
        const v = t[prop];
        return typeof v === "function" ? v.bind(t) : v;
    },
});

function session(route: "ring" | "trap", split = true) {
    const g = globalThis as { __noSetterShadow?: boolean; __noLockWbuf?: boolean };
    g.__noSetterShadow = true;
    g.__noLockWbuf = route === "trap";
    resetD3D9SplitStreamForTests();
    const mem = new Uint8Array(0x20000);
    const m32 = new Uint32Array(mem.buffer);
    const dv = new DataView(mem.buffer);
    const d = dispatcherOver(mem);
    registerFastPathD3D9Functions(withoutRefStubs(d));
    const front = new BufferDevice(mem), twin = new BufferDevice(null);
    if (split) attachD3D9Split(front as never, twin as never, d, null);
    devices.set(DEVICE, front as never);
    resourceToDevice.set(VB, front as never);
    resourceToDevice.set(IB, front as never);
    let traps = 0;

    const ring = (name: StubName, args: number[]) => {
        const head = m32[RING_CTRL >> 2]!;
        [idOf(name), ...args].forEach((w, i) => { m32[(RING_DATA + head) / 4 + i] = w >>> 0; });
        m32[RING_CTRL >> 2] = head + (args.length + 1) * 4;
    };
    const trap = (name: StubName, args: number[]) => {
        traps++;
        d.drainWriteBuffer();
        args.forEach((a, i) => dv.setUint32(ESP + 4 + i * 4, a, true));
        expect(d.fastPathTable[idOf(name)](ESP, dv, mem, m32, null)).toBe(0);
    };
    const patched = (name: StubName) => mem[stubAddr(STUBS.findIndex((s) => s.name === name)) + 5] === 0xe9;
    /** What the stub does: ring where it is patched and may, OUT trap otherwise. */
    const lock = (buf: number, offset: number, size: number, flags: number, fill: number) => {
        const name = buf === VB ? "IDirect3DVertexBuffer9_Lock" : "IDirect3DIndexBuffer9_Lock";
        const args = [buf, offset, size, PP_DATA, flags];
        const base = buf === VB ? VB_STORE : IB_STORE;
        const inGuest = patched(name) && (flags & (NOOVERWRITE | DISCARD | READONLY)) === NOOVERWRITE;
        if (inGuest) ring(name, args);
        else {
            trap(name, args);
            expect(dv.getUint32(PP_DATA, true)).toBe(base + offset);
        }
        mem.fill(fill, base + offset, base + offset + (size || STORE_SIZE - offset));
    };
    const unlock = (buf: number) => {
        const name = buf === VB ? "IDirect3DVertexBuffer9_Unlock" : "IDirect3DIndexBuffer9_Unlock";
        if (patched(name)) ring(name, [buf]);
        else trap(name, [buf]);
    };
    const draw = (start: number, count: number) => ring("IDirect3DDevice9_DrawPrimitive", [DEVICE, 4, start, count]);
    const state = (s: number, v: number) => ring("IDirect3DDevice9_SetRenderState", [DEVICE, s, v]);
    const finish = () => { d.drainWriteBuffer(); if (split) splitFlush(); };
    return { d, mem, front, twin, lock, unlock, draw, state, finish, patched, traps: () => traps };
}

/** A streaming frame: appends under NOOVERWRITE, a wrap under DISCARD, a plain rewrite. */
function frame(s: ReturnType<typeof session>) {
    s.state(7, 1);
    s.lock(VB, 0, 0, DISCARD, 1); s.unlock(VB);
    s.lock(IB, 0, 0, DISCARD, 101); s.unlock(IB);
    s.draw(0, 1);
    s.lock(VB, 16, 16, NOOVERWRITE, 2); s.unlock(VB);
    s.state(7, 2);
    s.lock(IB, 16, 16, NOOVERWRITE, 102); s.unlock(IB);
    s.draw(16, 2);
    s.lock(VB, 32, 16, NOOVERWRITE, 3);
    s.lock(IB, 32, 16, NOOVERWRITE, 103);
    s.unlock(IB); s.unlock(VB);
    s.draw(32, 3);
    // The wrap overwrites bytes the three draws above read: they must have been taken by now.
    s.lock(VB, 0, 0, DISCARD, 9); s.unlock(VB);
    s.draw(16, 4);
    s.lock(VB, 16, 4, 0, 10); s.unlock(VB);
    s.draw(16, 5);
    s.finish();
}

const DRAWS = [
    "draw vb[1] ib[101] x1", "draw vb[2] ib[102] x2", "draw vb[3] ib[103] x3",
    "draw vb[9] ib[102] x4", "draw vb[10] ib[102] x5",
];

const warn = console.warn;
beforeEach(() => { console.warn = () => {}; });
afterEach(() => {
    console.warn = warn;
    devices.delete(DEVICE);
    resourceToDevice.delete(VB);
    resourceToDevice.delete(IB);
    resetD3D9SplitStreamForTests();
    const g = globalThis as { __noSetterShadow?: boolean; __noLockWbuf?: boolean };
    delete g.__noSetterShadow;
    delete g.__noLockWbuf;
});

describe("locks that ride the ring", () => {
    test("front and twin see the trapped route's calls and bytes, in its order", () => {
        const trapped = session("trap");
        frame(trapped);
        const trappedStats = splitStats()!;
        expect(trapped.patched("IDirect3DVertexBuffer9_Lock")).toBe(false);
        expect(trapped.patched("IDirect3DVertexBuffer9_Unlock")).toBe(false);

        const ringed = session("ring");
        frame(ringed);
        const ringedStats = splitStats()!;
        for (const name of ["IDirect3DVertexBuffer9_Lock", "IDirect3DVertexBuffer9_Unlock",
            "IDirect3DIndexBuffer9_Lock", "IDirect3DIndexBuffer9_Unlock"] as const) {
            expect(ringed.patched(name)).toBe(true);
        }

        for (const s of [trapped, ringed]) {
            expect(s.front.log.filter((l) => l.startsWith("draw"))).toEqual(DRAWS);
            expect(s.twin.log).toEqual(s.front.log);
            expect(s.twin.own).toEqual(s.front.own);
        }
        expect(ringed.front.log).toEqual(trapped.front.log);
        // A lock the guest answered crosses as its ring entry, without a record of its own.
        for (const [st, records] of [[trappedStats, 16], [ringedStats, 12]] as const) {
            expect(st.recorded).toBe(records);
            expect(st.replayed).toBe(records);
            expect(st.divergences).toEqual({});
            expect(st.replayErrors).toEqual({});
            expect(st.encodeErrors).toEqual({});
        }
        expect(trapped.traps()).toBe(16);
        expect(ringed.traps()).toBe(4);
    });

    test("reaches the twin's buffer after the front has released its own", () => {
        const s = session("ring");
        s.lock(VB, 16, 16, NOOVERWRITE, 2); s.unlock(VB);
        s.draw(16, 1);
        s.d.drainWriteBuffer();
        resourceToDevice.delete(VB);
        splitFlush();
        expect(s.twin.log).toEqual(["lock vb +16 16 1000", "unlock vb 2,2,2,2", "draw vb[2] ib[0] x1"]);
    });

    test("without a split the ring applies them in the same order", () => {
        const trapped = session("trap", false);
        frame(trapped);
        const ringed = session("ring", false);
        frame(ringed);
        expect(ringed.front.log).toEqual(trapped.front.log);
        expect(ringed.front.log.filter((l) => l.startsWith("draw"))).toEqual(DRAWS);
    });

    test("an entry the twin was given is not applied again when a later handler throws", () => {
        const s = session("ring");
        s.lock(VB, 0, 8, NOOVERWRITE, 5); s.unlock(VB);
        s.draw(0, 1);
        const draw = s.front.drawPrimitive;
        s.front.drawPrimitive = () => { throw new Error("draw failed"); };
        expect(() => s.d.drainWriteBuffer()).toThrow("draw failed");
        s.front.drawPrimitive = draw;
        s.finish();
        expect(s.front.log).toEqual(["lock vb +0 8 1000", "unlock vb 5,5,5,5", "draw vb[5] ib[0] x1"]);
        expect(s.twin.log).toEqual(s.front.log);
    });
});

describe("buffer storage in the COM block", () => {
    test("is what the trampoline reads, and gone once retired", () => {
        const mem = new Uint8Array(0x1000);
        const view = new DataView(mem.buffer);
        const before = (Mem as unknown as { memoryGetter: unknown }).memoryGetter;
        Mem.bind(() => mem, (address, size) => address >= 0 && address + size <= mem.length);
        try {
            publishBufferStorage(0x200, 0x12345678, 0x400);
            expect(view.getUint32(0x200 + GUEST_BUFFER_LOCK.baseField, true)).toBe(0x12345678);
            expect(view.getUint32(0x200 + GUEST_BUFFER_LOCK.sizeField, true)).toBe(0x400);
            retireBufferStorage(0x200);
            expect(view.getUint32(0x200 + GUEST_BUFFER_LOCK.sizeField, true)).toBe(0);
        } finally {
            Mem.bind(before as never);
        }
    });
});
