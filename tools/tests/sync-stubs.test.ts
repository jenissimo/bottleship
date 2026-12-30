/**
 * Critical sections, SRW locks, Interlocked*, Encode/DecodePointer and the pseudo handles answered in guest code
 * (kernel32/sync-stubs.ts), EXECUTED as translated x86. The oracle is the JS handler each stub
 * stands in for: from the same section and thread, both must leave the same bytes and return the
 * same value, and a stub that cannot answer must trap with the section untouched.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { SYNC_STUB_EXPORTS, writeSyncStubs, type SyncInlineStubs } from "../../src/worker/modules/kernel32/sync-stubs";
import { exports as sync } from "../../src/worker/modules/kernel32/sync";
import { exports as exceptionApi, getPointerCookie } from "../../src/worker/modules/kernel32/exception";
import { exports as processApi } from "../../src/worker/modules/kernel32/process/process";
import { writeGatedReturnTrampoline } from "../../src/worker/modules/d3d9/capture-trampolines";
import { TEB_OFFSETS } from "../../src/worker/core/teb-manager";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { Scheduler } from "../../src/worker/core/scheduler/scheduler";
import { System } from "../../src/worker/core/system";
import { runGuest } from "./helpers/run-guest";

const asset = (path: string) => Bun.file(new URL(`../../public/${path}`, import.meta.url)).arrayBuffer();
const RAM = 4 << 20, STACK = 0x40000, DONE = 0x21000, TEB = 0x50000, CS = 0x60000, WORD = 0x61000, GATE = 0x62000;
const LOCK_SEMAPHORE = 16, ME = 7, OTHER = 9;
const TRAPS = {
    enter: 101, tryEnter: 102, leave: 103, acquireExclusive: 104, tryAcquireExclusive: 105, releaseExclusive: 106,
    acquireShared: 107, tryAcquireShared: 108, releaseShared: 109,
};

let machine: BottleShipMachine, cpu: WwtCpu, mem: Uint8Array, view: DataView, stubs: SyncInlineStubs, gated: number;
let answer = -1, trapped: number[] = [];

beforeAll(async () => {
    machine = new BottleShipMachine(await WwtCompiler.fromBytes(await asset("wwt-provider/wwt_abi11.wasm"), "fast"), RAM);
    await machine.init();
    const state = machine.nativeAlloc(4096, 4096);
    const hypercall = await installWwtHypercall(machine, RAM, state, {
        hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm"),
    });
    cpu = new WwtCpu(machine, RAM, hypercall, state);
    mem = cpu.mem8 as Uint8Array;
    view = new DataView(mem.buffer, mem.byteOffset);
    let bump = 0x20000;
    const allocator = { alloc: (n: number) => { const a = bump; bump += (n + 15) & ~15; return a; } };
    stubs = writeSyncStubs(allocator, () => mem, TRAPS, getPointerCookie());
    gated = writeGatedReturnTrampoline(allocator, () => mem, { gateAddr: GATE, value: 0x1234, popBytes: 4 });
    mem.set([0xba, 0x34, 0x12, 0, 0, 0xef], DONE);            // mov edx,0x1234; out dx,eax
    view.setUint32(TEB + TEB_OFFSETS.clientIdThread, ME, true);
    cpu.io.register_write(0xb077, null, undefined, undefined, (id: number) => { trapped.push(id >>> 0); });
    cpu.io.register_write(0x1234, null, undefined, undefined, (v: number) => { answer = v >>> 0; cpu.requestYield(); });
    cpu.enterProtectedMode({ eip: DONE, esp: STACK, gdtBase: 0, idtBase: 0 });
    cpu.segment_offsets[4] = TEB;
});
afterAll(() => machine.dispose());

/** Call a stdcall stub, and check that it cleans its arguments and keeps the callee-saved registers. */
function run(stub: number, args: number[], eax = 0xdead): { value: number; trapped: number[] } {
    const esp = STACK - 4 * (args.length + 1);
    view.setUint32(esp, DONE, true);
    args.forEach((a, i) => view.setUint32(esp + 4 + i * 4, a, true));
    answer = -1; trapped = [];
    cpu.reg32.set([eax, 0, 0, 0x0b0b0b0b, esp, 0x0e0e0e0e, 0x51515151, 0x71717171]);
    cpu.instruction_pointer[0] = stub;
    runGuest(cpu, () => answer >= 0);
    expect([3, 4, 5, 6, 7].map((r) => cpu.reg32[r]! >>> 0)).toEqual([0x0b0b0b0b, STACK, 0x0e0e0e0e, 0x51515151, 0x71717171]);
    return { value: answer, trapped };
}

const system = System.getInstance() as any;
let waiters = false, me = ME;
let spies: Array<{ mockRestore(): void }> = [];
const savedProcess = system.process, savedScheduler = system.scheduler;
beforeEach(() => {
    waiters = false; me = ME;
    Mem.bind(() => mem);
    system.process = { getCurrentMemory: () => mem, v86: { cpu: {} } };
    const scheduler = system.scheduler = new Scheduler() as any;
    spies = [
        spyOn(scheduler, "getCurrentThreadId").mockImplementation(() => me),
        spyOn(scheduler, "getThreadStateById").mockImplementation(() => 0),
        spyOn(scheduler, "isThreadAlive").mockImplementation(() => true),
        spyOn(scheduler, "hasWaitersForHandle").mockImplementation(() => waiters),
        spyOn(scheduler, "enterCriticalSectionWithContext").mockImplementation(() => false),
    ];
});
afterEach(() => { for (const s of spies) s.mockRestore(); system.process = savedProcess; system.scheduler = savedScheduler; });

const ctx = { esp: STACK - 8, ecx: 0, edx: 0, ebx: 0, ebp: 0, esi: 0, edi: 0, eflags: 2 };
function handler(name: string, args: number[], table: Record<string, any> = sync): number {
    const r = table[name]!(ctx as never, mem, args);
    return (typeof r === "number" ? r : r.value) >>> 0;
}
const section = () => Array.from(new Int32Array(mem.buffer, mem.byteOffset + CS, 6));
const setSection = (words: number[]) => words.forEach((w, i) => view.setInt32(CS + i * 4, w, true));

describe("critical section stubs", () => {
    //                 DebugInfo, LockCount, RecursionCount, OwningThread, LockSemaphore, SpinCount
    const FREE = [0x11, -1, 0, 0, 0, 0x22], MINE = [0x11, 0, 1, ME, 0, 0x22], NESTED = [0x11, 0, 3, ME, 0, 0x22];
    const CASES: Array<[string, string, number[]]> = [
        ["EnterCriticalSection", "a free section", FREE],
        ["EnterCriticalSection", "a zero-filled section", [0, 0, 0, 0, 0, 0]],
        ["EnterCriticalSection", "a section this thread owns", MINE],
        ["TryEnterCriticalSection", "a free section", FREE],
        ["TryEnterCriticalSection", "a section this thread owns", NESTED],
        ["LeaveCriticalSection", "the last release", MINE],
        ["LeaveCriticalSection", "a nested release", NESTED],
    ];
    for (const [name, what, before] of CASES) {
        test(`${name}: ${what}`, () => {
            const stub = stubs[SYNC_STUB_EXPORTS[name.toLowerCase()]!];
            setSection(before);
            const value = handler(name, [CS]);
            const after = section();
            setSection(before);
            expect(run(stub, [CS])).toEqual({ value, trapped: [] });
            expect(section()).toEqual(after);
        });
    }

    const THEIRS = [0x11, 0, 1, OTHER, 0, 0x22], AWAITED = [0x11, 0, 1, ME, 0x44, 0x22];
    for (const [name, id, before] of [
        ["EnterCriticalSection", TRAPS.enter, THEIRS], ["TryEnterCriticalSection", TRAPS.tryEnter, THEIRS],
        ["LeaveCriticalSection", TRAPS.leave, THEIRS], ["LeaveCriticalSection", TRAPS.leave, AWAITED],
        ["LeaveCriticalSection", TRAPS.leave, FREE],
    ] as const) {
        test(`${name} leaves [${before.slice(1, 5)}] to the handler`, () => {
            setSection([...before]);
            expect(run(stubs[SYNC_STUB_EXPORTS[name.toLowerCase()]!], [CS]).trapped).toEqual([id]);
            expect(section()).toEqual([...before]);
        });
    }

    test("a null section goes to the handler", () => {
        expect(run(stubs.enterStub, [0]).trapped).toEqual([TRAPS.enter]);
        expect(run(stubs.tryEnterStub, [0]).trapped).toEqual([TRAPS.tryEnter]);
        expect(run(stubs.leaveStub, [0]).trapped).toEqual([TRAPS.leave]);
    });

    test("only the part before the traps is atomic", () => {
        for (const s of [stubs.enterStub, stubs.tryEnterStub, stubs.leaveStub]) {
            expect(s).toBeGreaterThanOrEqual(stubs.regionBase);
            expect(s).toBeLessThan(stubs.atomicEnd);
        }
        expect(mem.subarray(stubs.regionBase, stubs.atomicEnd).includes(0xef)).toBe(false);
    });

    test("after a contention the first release nobody waits for makes the section fast again", () => {
        handler("InitializeCriticalSection", [CS]);
        handler("EnterCriticalSection", [CS]);
        me = OTHER;
        handler("EnterCriticalSection", [CS]);               // blocks: the section gets its event
        const event = view.getUint32(CS + LOCK_SEMAPHORE, true);
        expect(event).not.toBe(0);

        me = ME; waiters = true;
        handler("LeaveCriticalSection", [CS]);               // hands over: the event stays
        expect(view.getUint32(CS + LOCK_SEMAPHORE, true)).toBe(event);

        setSection([...section().slice(0, 1), 0, 1, ME, event, 0]);
        waiters = false;
        handler("LeaveCriticalSection", [CS]);
        expect(section().slice(1, 5)).toEqual([-1, 0, 0, 0]);
        expect(run(stubs.enterStub, [CS]).trapped).toEqual([]);
        expect(run(stubs.leaveStub, [CS]).trapped).toEqual([]);

        handler("EnterCriticalSection", [CS]);
        me = OTHER;
        handler("EnterCriticalSection", [CS]);
        expect(view.getUint32(CS + LOCK_SEMAPHORE, true)).toBe(event);
        me = ME;
        handler("DeleteCriticalSection", [CS]);
        expect(system.resourceProvider.isValidHandle(event)).toBe(false);
    });
});

describe("SRW lock stubs", () => {
    const FREE = 0, EXCLUSIVE = 1, ONE = 0x11, TWO = 0x21, QUEUED = 2;
    const stub = (name: string) => stubs[SYNC_STUB_EXPORTS[name.toLowerCase()]!];
    const lock = () => view.getUint32(WORD, true);

    for (const [name, words] of [
        ["AcquireSRWLockExclusive", [FREE]], ["TryAcquireSRWLockExclusive", [FREE, EXCLUSIVE, ONE, TWO, EXCLUSIVE | QUEUED]],
        ["ReleaseSRWLockExclusive", [EXCLUSIVE]],
        ["AcquireSRWLockShared", [FREE, ONE, TWO]], ["TryAcquireSRWLockShared", [FREE, ONE, TWO, EXCLUSIVE]],
        ["ReleaseSRWLockShared", [ONE, TWO, 0x31]],
    ] as Array<[string, number[]]>) {
        for (const before of words) test(`${name} of 0x${before.toString(16)} leaves what the handler does`, () => {
            view.setUint32(WORD, before, true);
            const value = handler(name, [WORD]), after = lock();
            view.setUint32(WORD, before, true);
            const ran = run(stub(name), [WORD]);
            expect(ran.trapped).toEqual([]);
            expect(lock()).toBe(after);
            if (name.startsWith("Try")) expect(ran.value).toBe(value);
        });
    }

    for (const [name, id, words] of [
        ["AcquireSRWLockExclusive", TRAPS.acquireExclusive, [EXCLUSIVE, ONE, QUEUED]],
        ["TryAcquireSRWLockExclusive", TRAPS.tryAcquireExclusive, [QUEUED]],
        ["ReleaseSRWLockExclusive", TRAPS.releaseExclusive, [FREE, ONE, EXCLUSIVE | QUEUED]],
        ["AcquireSRWLockShared", TRAPS.acquireShared, [EXCLUSIVE, QUEUED, ONE | QUEUED]],
        ["TryAcquireSRWLockShared", TRAPS.tryAcquireShared, [QUEUED, ONE | QUEUED]],
        ["ReleaseSRWLockShared", TRAPS.releaseShared, [FREE, EXCLUSIVE, ONE | QUEUED, TWO | QUEUED]],
    ] as Array<[string, number, number[]]>) {
        for (const before of words) test(`${name} leaves 0x${before.toString(16)} to the handler`, () => {
            view.setUint32(WORD, before, true);
            expect(run(stub(name), [WORD]).trapped).toEqual([id]);
            expect(lock()).toBe(before);
        });
    }
});

test("a thread that was blocked tries again from its stub, with the slot above its return address in use meanwhile", () => {
    for (const [stub, before, after] of [
        [stubs.reacquireExclusiveStub, 0, 1], [stubs.reacquireSharedStub, 0, 0x11], [stubs.reacquireSharedStub, 0x11, 0x21],
    ] as const) {
        view.setUint32(WORD, before, true);
        expect(run(stub, [0xbad, WORD]).trapped).toEqual([]);
        expect(view.getUint32(WORD, true)).toBe(after);
    }
});

describe("Interlocked and pseudo-handle stubs", () => {
    const VALUES = [0, 1, 0x7fffffff, 0x80000000, 0xffffffff];
    test("each operation leaves the word and the answer the handler does", () => {
        for (const [name, rest] of [
            ["InterlockedIncrement", [[]]], ["InterlockedDecrement", [[]]],
            ["InterlockedExchange", [[5], [0xffffffff]]], ["InterlockedExchangeAdd", [[5], [0xffffffff]]],
            ["InterlockedCompareExchange", [[9, 1], [9, 0x7fffffff], [9, 12345]]],
        ] as Array<[string, number[][]]>) {
            for (const before of VALUES) for (const args of rest) {
                view.setUint32(WORD, before, true);
                const value = handler(name, [WORD, ...args]), after = view.getUint32(WORD, true);
                view.setUint32(WORD, before, true);
                expect(run(stubs[SYNC_STUB_EXPORTS[name.toLowerCase()]!], [WORD, ...args])).toEqual({ value, trapped: [] });
                expect(view.getUint32(WORD, true)).toBe(after);
            }
        }
    });

    test("a pointer that the stub encodes is decoded by the handler, and the other way round", () => {
        const encode = stubs[SYNC_STUB_EXPORTS.encodepointer!], decode = stubs[SYNC_STUB_EXPORTS.decodepointer!];
        for (const pointer of [...VALUES, 0x401000]) {
            const encoded = run(encode, [pointer]);
            expect(encoded).toEqual({ value: handler("EncodePointer", [pointer], exceptionApi), trapped: [] });
            // The CRT takes 0 for a pointer that it has not encoded yet.
            if (pointer === 0) expect(encoded.value).not.toBe(0);
            expect(handler("DecodePointer", [encoded.value], exceptionApi)).toBe(pointer);
            expect(run(decode, [encoded.value])).toEqual({ value: pointer, trapped: [] });
        }
    });

    test("GetCurrentThread and GetCurrentProcess", () => {
        for (const name of ["GetCurrentThread", "GetCurrentProcess"]) {
            expect(run(stubs[SYNC_STUB_EXPORTS[name.toLowerCase()]!], []))
                .toEqual({ value: handler(name, [], processApi), trapped: [] });
        }
    });
});

test("a gated return answers only while its gate is open", () => {
    view.setUint32(GATE, 1, true);
    expect(run(gated, [0x99], 55)).toEqual({ value: 0x1234, trapped: [] });
    view.setUint32(GATE, 0, true);
    expect(run(gated, [0x99], 55).trapped).toEqual([55]);
});
