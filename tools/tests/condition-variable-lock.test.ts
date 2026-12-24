/**
 * SleepConditionVariableCS / SleepConditionVariableSRW return only with the caller's lock
 * re-taken, and a lock has one owner. The common producer wakes while it still holds the lock
 * (enter, change the predicate, wake, leave), so the woken thread has to queue for it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { Scheduler } from "../../src/worker/core/scheduler/scheduler";
import { ThreadState, WaitReason, WAIT_TIMEOUT, type Thread } from "../../src/worker/core/scheduler/types";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { exports as sync } from "../../src/worker/modules/kernel32/sync";
import { resetAllSrwLocks } from "../../src/worker/modules/kernel32/srw-lock";

const ERROR_TIMEOUT = 1460, INFINITE = 0xFFFFFFFF;
const RETURN_ADDR = 0x00401000, CV = 0x2000, CS = 0x2100, SRW = 0x2200;
const LOCK_COUNT = 4, RECURSION = 8, OWNER = 12, LOCK_SEMAPHORE = 16;

let mem: Uint8Array;
let view: DataView;
let sched: Scheduler;

/** Each thread calls from its own stack, so a parked one cannot see another's return address. */
const espOf = (id: number) => 0x1000 + id * 0x100;
const threadOf = (id: number) => (sched as any).threads.get(id) as Thread;

function addThread(id: number, state: ThreadState): void {
    (sched as any).threads.set(id, {
        id, handle: SystemResourceProvider.getInstance().registerKernelObject({ kind: "thread", threadId: id }), state, context: null,
        stackBase: 0x00200000, stackSize: 0x00100000, stackTop: 0x00300000,
        startAddress: 0x00401000, parameter: 0, waitInfo: null, exitCode: null,
        tlsValues: new Map(), lastError: 0, suspendCount: 0, priority: 0,
        lastSwitchTime: 0, lastSwitchInsn: 0, tebAddress: 0, kernelPinCount: 0,
        apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0,
    } satisfies Partial<Thread> as Thread);
    view.setUint32(espOf(id), RETURN_ADDR, true);
}

/** Call an export as thread `id`; "parked" when the call blocked the thread. */
function as(id: number, name: string, ...args: number[]): number | "parked" {
    (sched as any).currentThreadId = id;
    const esp = espOf(id);
    const r = (sync as any)[name]({ eax: 0, ecx: 0, edx: 0, ebx: 0, esp, ebp: 0, esi: 0, edi: 0, eip: 0, eflags: 0x202 }, mem, args);
    if (typeof r === "number") return r >>> 0;
    return r.blockedNoSwitch ? "parked" : r.value >>> 0;
}

const section = () => ({
    lock: view.getInt32(CS + LOCK_COUNT, true), recursion: view.getInt32(CS + RECURSION, true),
    owner: view.getUint32(CS + OWNER, true),
});
const ownedBy = (owner: number) => ({ lock: 0, recursion: 1, owner });
const FREE = { lock: -1, recursion: 0, owner: 0 };

const system = System.getInstance() as any;
let saved: { scheduler: unknown; process: unknown };
beforeAll(() => { saved = { scheduler: system.scheduler, process: system.process }; });
afterAll(() => { system.scheduler = saved.scheduler; system.process = saved.process; resetAllSrwLocks(); });

beforeEach(() => {
    mem = new Uint8Array(0x10000);
    view = new DataView(mem.buffer);
    Mem.bind(() => mem);
    resetAllSrwLocks();
    system.scheduler = sched = new Scheduler();
    system.process = { getCurrentMemory: () => mem, v86: { cpu: { reg32: new Int32Array(8) } } };
    addThread(1, ThreadState.RUNNING);
    for (const id of [2, 3, 4]) { addThread(id, ThreadState.READY); (sched as any).runQueue.push(id); }
    as(1, "InitializeCriticalSection", CS);
});

describe("SleepConditionVariableCS", () => {
    const park = (id: number, timeout = INFINITE) => {
        as(id, "EnterCriticalSection", CS);
        expect(as(id, "SleepConditionVariableCS", CV, CS, timeout)).toBe("parked");
        expect(section()).toEqual(FREE);
    };

    test("a wake with the section free returns TRUE and owns it", () => {
        park(1);
        as(2, "WakeConditionVariable", CV);
        expect(threadOf(1).state).toBe(ThreadState.READY);
        expect(threadOf(1).context!.eax).toBe(1);
        expect(threadOf(1).context!.esp).toBe(espOf(1) + 16);
        expect(section()).toEqual(ownedBy(1));
    });

    test("a wake under the section leaves it with the waker until it leaves", () => {
        park(1);
        as(2, "EnterCriticalSection", CS);
        as(2, "WakeConditionVariable", CV);
        expect(section()).toEqual(ownedBy(2));
        expect(threadOf(1).state).toBe(ThreadState.WAITING);
        expect(threadOf(1).waitInfo!.reason).toBe(WaitReason.CRITICAL_SECTION);
        // The guest stub releases by itself while this field is 0, and would strand the waiter.
        expect(view.getUint32(CS + LOCK_SEMAPHORE, true)).not.toBe(0);

        as(2, "LeaveCriticalSection", CS);
        expect(section()).toEqual(ownedBy(1));
        expect(threadOf(1).state).toBe(ThreadState.READY);
        expect(threadOf(1).context!.eax).toBe(1);
        as(1, "LeaveCriticalSection", CS);
        expect(section()).toEqual(FREE);
    });

    test("a broadcast hands the section over one thread at a time", () => {
        for (const id of [1, 2, 3]) park(id);
        as(4, "EnterCriticalSection", CS);
        as(4, "WakeAllConditionVariable", CV);
        expect([1, 2, 3].map((id) => threadOf(id).state)).toEqual([ThreadState.WAITING, ThreadState.WAITING, ThreadState.WAITING]);

        const order: number[] = [];
        for (let owner = 4; owner !== 0; owner = section().owner) {
            as(owner, "LeaveCriticalSection", CS);
            const ready = [1, 2, 3].filter((id) => threadOf(id).state === ThreadState.READY && !order.includes(id));
            expect(ready.length).toBeLessThanOrEqual(1);
            if (ready.length) { order.push(ready[0]!); expect(section()).toEqual(ownedBy(ready[0]!)); }
        }
        expect(order.sort()).toEqual([1, 2, 3]);
        expect(section()).toEqual(FREE);
    });

    test("a timeout under contention returns FALSE with ERROR_TIMEOUT once it owns the section", () => {
        park(1, 50);
        as(2, "EnterCriticalSection", CS);
        (sched as any).wakeThread(threadOf(1), WAIT_TIMEOUT);
        expect(section()).toEqual(ownedBy(2));
        expect(threadOf(1).state).toBe(ThreadState.WAITING);
        as(2, "LeaveCriticalSection", CS);
        expect(section()).toEqual(ownedBy(1));
        expect(threadOf(1).context!.eax).toBe(0);
        expect(threadOf(1).lastError).toBe(ERROR_TIMEOUT);
        expect(threadOf(2).lastError).toBe(0);
    });

    test("a zero timeout with nobody queued returns FALSE / ERROR_TIMEOUT at once", () => {
        as(1, "EnterCriticalSection", CS);
        expect(as(1, "SleepConditionVariableCS", CV, CS, 0)).toBe(0);
        expect(threadOf(1).lastError).toBe(ERROR_TIMEOUT);
        expect(section()).toEqual(ownedBy(1));
    });

    test("a zero timeout does not take the section back from the thread it was released to", () => {
        as(1, "EnterCriticalSection", CS);
        expect(as(2, "EnterCriticalSection", CS)).toBe("parked");
        expect(as(1, "SleepConditionVariableCS", CV, CS, 0)).toBe("parked");
        expect(section()).toEqual(ownedBy(2));
        expect(threadOf(2).state).toBe(ThreadState.READY);
        as(2, "LeaveCriticalSection", CS);
        expect(section()).toEqual(ownedBy(1));
        expect(threadOf(1).context!.eax).toBe(0);
        expect(threadOf(1).lastError).toBe(ERROR_TIMEOUT);
    });

    test("a section whose owner died is free", () => {
        park(1);
        as(2, "EnterCriticalSection", CS);
        threadOf(2).state = ThreadState.TERMINATED;
        as(3, "WakeConditionVariable", CV);
        expect(section()).toEqual(ownedBy(1));
        expect(threadOf(1).state).toBe(ThreadState.READY);
    });
});

describe("SleepConditionVariableSRW", () => {
    test("a wake under the lock waits for its release", () => {
        as(1, "AcquireSRWLockExclusive", SRW);
        expect(as(1, "SleepConditionVariableSRW", CV, SRW, INFINITE, 0)).toBe("parked");
        as(2, "AcquireSRWLockExclusive", SRW);
        as(2, "WakeConditionVariable", CV);
        expect(threadOf(1).state).toBe(ThreadState.WAITING);
        as(2, "ReleaseSRWLockExclusive", SRW);
        expect(threadOf(1).state).toBe(ThreadState.READY);
        expect(threadOf(1).context!.eax).toBe(1);
        expect(as(3, "TryAcquireSRWLockExclusive", SRW)).toBe(0);
    });

    test("a zero timeout returns only once the lock is held again", () => {
        as(1, "AcquireSRWLockExclusive", SRW);
        expect(as(2, "AcquireSRWLockExclusive", SRW)).toBe("parked");
        expect(as(1, "SleepConditionVariableSRW", CV, SRW, 0, 0)).toBe("parked");
        expect(threadOf(2).state).toBe(ThreadState.READY);
        as(2, "ReleaseSRWLockExclusive", SRW);
        expect(threadOf(1).state).toBe(ThreadState.READY);
        expect(threadOf(1).context!.eax).toBe(0);
        expect(threadOf(1).lastError).toBe(ERROR_TIMEOUT);
        expect(as(3, "TryAcquireSRWLockExclusive", SRW)).toBe(0);
    });

    test("a timed-out wait reports ERROR_TIMEOUT", () => {
        as(1, "AcquireSRWLockExclusive", SRW);
        as(1, "SleepConditionVariableSRW", CV, SRW, 50, 0);
        (sched as any).currentThreadId = 2;
        (sched as any).wakeThread(threadOf(1), WAIT_TIMEOUT);
        expect(threadOf(1).context!.eax).toBe(0);
        expect(threadOf(1).lastError).toBe(ERROR_TIMEOUT);
    });
});
