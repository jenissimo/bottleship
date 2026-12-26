/**
 * SRW locks with threads queued on them. The word is what the guest stubs (sync-stubs.ts) go by, so it
 * has to say "queued" from before a thread parks until the last one has the lock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { Scheduler } from "../../src/worker/core/scheduler/scheduler";
import { ThreadState, type Thread } from "../../src/worker/core/scheduler/types";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { registerVc9AbiExports, type Vc9CrtHost } from "../../src/worker/modules/crt-vc9-abi";
import { exports as sync } from "../../src/worker/modules/kernel32/sync";
import { captureSrwLocks, resetAllSrwLocks, restoreSrwLocks } from "../../src/worker/modules/kernel32/srw-lock";

const RETURN_ADDR = 0x00401000, LOCK = 0x2200, CRT_LOCKS = 0x2400;
const HELD = 1, QUEUED = 2, SHARE = 16;

let mem: Uint8Array, view: DataView, sched: Scheduler;
const crt: Record<string, any> = {};
const espOf = (id: number) => 0x1000 + id * 0x100;
const threadOf = (id: number) => (sched as any).threads.get(id) as Thread;
const word = (lock = LOCK) => view.getUint32(lock, true);
const states = (...ids: number[]) => ids.map(id => threadOf(id).state);
const { READY, WAITING } = ThreadState;

function call(table: Record<string, any>, id: number, name: string, ...args: number[]): number | "parked" {
    (sched as any).currentThreadId = id;
    const r = table[name]({ eax: 0, ecx: 0, edx: 0, ebx: 0, esp: espOf(id), ebp: 0, esi: 0, edi: 0, eip: 0, eflags: 0x202 }, mem, args);
    if (typeof r === "number") return r >>> 0;
    return r.blockedNoSwitch ? "parked" : r.value >>> 0;
}
const as = (id: number, name: string, ...args: number[]) => call(sync, id, name, ...args);

const system = System.getInstance() as any;
let saved: { scheduler: unknown; process: unknown };
beforeAll(() => {
    saved = { scheduler: system.scheduler, process: system.process };
    registerVc9AbiExports(crt, { lockTable: () => CRT_LOCKS } as Vc9CrtHost);
});
afterAll(() => { system.scheduler = saved.scheduler; system.process = saved.process; resetAllSrwLocks(); });
beforeEach(() => {
    mem = new Uint8Array(0x10000);
    view = new DataView(mem.buffer);
    Mem.bind(() => mem);
    resetAllSrwLocks();
    system.scheduler = sched = new Scheduler();
    system.process = { getCurrentMemory: () => mem, v86: { cpu: { reg32: new Int32Array(8) } } };
    for (const id of [1, 2, 3, 4]) {
        (sched as any).threads.set(id, {
            id, handle: SystemResourceProvider.getInstance().registerKernelObject({ kind: "thread", threadId: id }), state: READY, context: null,
            stackBase: 0x00200000, stackSize: 0x00100000, stackTop: 0x00300000, startAddress: RETURN_ADDR, parameter: 0, waitInfo: null,
            exitCode: null, tlsValues: new Map(), lastError: 0, suspendCount: 0, priority: 0, lastSwitchTime: 0, lastSwitchInsn: 0,
            tebAddress: 0, kernelPinCount: 0, apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0,
        } satisfies Partial<Thread> as Thread);
        (sched as any).runQueue.push(id);
        view.setUint32(espOf(id), RETURN_ADDR, true);
    }
});

describe("a contended SRW lock", () => {
    test("goes to the queued threads one by one, and is the stubs' again after the last", () => {
        as(1, "AcquireSRWLockExclusive", LOCK);
        expect(word()).toBe(HELD);
        expect([as(2, "AcquireSRWLockExclusive", LOCK), as(3, "AcquireSRWLockExclusive", LOCK)]).toEqual(["parked", "parked"]);
        expect(word()).toBe(HELD | QUEUED);
        as(1, "ReleaseSRWLockExclusive", LOCK);
        expect(states(2, 3)).toEqual([READY, WAITING]);
        expect(word()).toBe(HELD | QUEUED);
        as(2, "ReleaseSRWLockExclusive", LOCK);
        expect(states(3)).toEqual([READY]);
        expect(word()).toBe(HELD);
        as(3, "ReleaseSRWLockExclusive", LOCK);
        expect(word()).toBe(0);
    });

    test("an exclusive waiter gets it from the last shared holder", () => {
        for (const id of [1, 2]) as(id, "AcquireSRWLockShared", LOCK);
        expect(word()).toBe(2 * SHARE | HELD);
        expect(as(3, "AcquireSRWLockExclusive", LOCK)).toBe("parked");
        as(1, "ReleaseSRWLockShared", LOCK);
        expect([word(), ...states(3)]).toEqual([SHARE | HELD | QUEUED, WAITING]);
        as(2, "ReleaseSRWLockShared", LOCK);
        expect([word(), ...states(3)]).toEqual([HELD, READY]);
    });

    test("shared waiters get it together, up to the next exclusive one", () => {
        as(1, "AcquireSRWLockExclusive", LOCK);
        for (const id of [2, 3]) expect(as(id, "AcquireSRWLockShared", LOCK)).toBe("parked");
        expect(as(4, "AcquireSRWLockExclusive", LOCK)).toBe("parked");
        as(1, "ReleaseSRWLockExclusive", LOCK);
        expect([word(), ...states(2, 3, 4)]).toEqual([2 * SHARE | HELD | QUEUED, READY, READY, WAITING]);
        as(2, "ReleaseSRWLockShared", LOCK);
        as(3, "ReleaseSRWLockShared", LOCK);
        expect([word(), ...states(4)]).toEqual([HELD, READY]);
    });

    test("one thread may hold it shared twice", () => {
        as(1, "AcquireSRWLockShared", LOCK);
        expect(as(1, "AcquireSRWLockShared", LOCK)).toBe(0);
        as(1, "ReleaseSRWLockShared", LOCK);
        expect(as(2, "TryAcquireSRWLockExclusive", LOCK)).toBe(0);
        as(1, "ReleaseSRWLockShared", LOCK);
        expect(as(2, "TryAcquireSRWLockExclusive", LOCK)).toBe(1);
    });

    test("a release by another processor before the thread is queued lets it have the lock", () => {
        as(1, "AcquireSRWLockExclusive", LOCK);
        const createEvent = sched.createEvent.bind(sched);
        sched.createEvent = (...args) => { view.setUint32(LOCK, 0, true); return createEvent(...args); };
        expect(as(2, "AcquireSRWLockExclusive", LOCK)).toBe(0);
        expect([word(), ...states(2)]).toEqual([HELD, READY]);
    });

    test("a release of a lock that is not held that way changes nothing", () => {
        for (const before of [0, SHARE | HELD]) {
            view.setUint32(LOCK, before, true);
            as(1, "ReleaseSRWLockExclusive", LOCK);
            expect(word()).toBe(before);
        }
        view.setUint32(LOCK, HELD, true);
        as(1, "ReleaseSRWLockShared", LOCK);
        expect(word()).toBe(HELD);
    });

    test("with a second processor it is free after a release, and whoever wakes tries again", () => {
        const EXCLUSIVE = 0x7000, SHARED = 0x7010;
        (sched as any).srwRetry = { exclusive: EXCLUSIVE, shared: SHARED };
        as(1, "AcquireSRWLockExclusive", LOCK);
        expect(as(2, "AcquireSRWLockExclusive", LOCK)).toBe("parked");
        for (const id of [3, 4]) expect(as(id, "AcquireSRWLockShared", LOCK)).toBe("parked");
        as(1, "ReleaseSRWLockExclusive", LOCK);
        expect([word(), ...states(2, 3, 4)]).toEqual([QUEUED, READY, WAITING, WAITING]);
        const { eip, esp } = threadOf(2).context!;
        expect([eip, esp, view.getUint32(esp, true)]).toEqual([EXCLUSIVE, espOf(2) - 4, RETURN_ADDR]);
        // The one that left is faster, and the other queues up again.
        expect(as(1, "AcquireSRWLockExclusive", LOCK)).toBe(0);
        expect(as(2, "AcquireSRWLockExclusive", LOCK)).toBe("parked");
        as(1, "ReleaseSRWLockExclusive", LOCK);
        expect([word(), ...states(2, 3, 4)]).toEqual([QUEUED, WAITING, READY, READY]);
        expect([3, 4].map(id => threadOf(id).context!.eip)).toEqual([SHARED, SHARED]);
        for (const id of [3, 4]) expect(as(id, "AcquireSRWLockShared", LOCK)).toBe(0);
        for (const id of [3, 4]) as(id, "ReleaseSRWLockShared", LOCK);
        expect([word(), ...states(2)]).toEqual([0, READY]);
    });

    test("a savestate keeps the queue", () => {
        as(1, "AcquireSRWLockExclusive", LOCK);
        as(2, "AcquireSRWLockExclusive", LOCK);
        const state = captureSrwLocks();
        resetAllSrwLocks();
        restoreSrwLocks(state);
        as(1, "ReleaseSRWLockExclusive", LOCK);
        expect([word(), ...states(2)]).toEqual([HELD, READY]);
    });
});

test("the CRT's _lock parks a thread that then returns with its argument still on the stack", () => {
    expect(call(crt, 1, "_lock", 13)).toBe(0);
    expect(call(crt, 2, "_lock", 12)).toBe(0);
    expect(call(crt, 3, "_lock", 13)).toBe("parked");
    call(crt, 1, "_unlock", 13);
    expect(states(3)).toEqual([READY]);
    // cdecl: the caller removes it.
    expect(threadOf(3).context!.esp).toBe(espOf(3) + 4);
    expect([word(CRT_LOCKS + 4 * 12), word(CRT_LOCKS + 4 * 13)]).toEqual([HELD, HELD]);
});
