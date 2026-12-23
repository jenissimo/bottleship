/**
 * WaitForSingleObject / WaitForMultipleObjects across every waitable object type, through
 * the kernel32 exports. WAIT_FAILED is reserved for what NT refuses — a handle that names
 * nothing, or an object that is not a dispatcher object — and always comes with a last
 * error; a valid waitable that is merely unsignalled times out instead. The current-process
 * pseudo handle and console input live outside the kernel-object table and were answered
 * WAIT_FAILED, which turns a timed wait into an immediate return.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Scheduler } from "../../src/worker/core/scheduler/scheduler";
import { ThreadState, type Thread, type V86Cpu } from "../../src/worker/core/scheduler/types";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { exports as sync } from "../../src/worker/modules/kernel32/sync";
import { ConsoleDeviceHandle } from "../../src/worker/modules/kernel32/file-io-console";

const ESP = 0x1000;
const HANDLES = 0x2000;
const WAIT_OBJECT_0 = 0, WAIT_ABANDONED = 0x80, WAIT_TIMEOUT = 0x102, WAIT_FAILED = 0xFFFFFFFF;
const ERROR_INVALID_HANDLE = 6, ERROR_INVALID_PARAMETER = 87, ERROR_NOACCESS = 998;

let mem: Uint8Array;
let view: DataView;
let sched: Scheduler;
const rp = () => SystemResourceProvider.getInstance();

function thread(id: number): Thread {
    return {
        id, handle: rp().registerKernelObject({ kind: "thread", threadId: id }), state: ThreadState.RUNNING, context: null,
        stackBase: 0x00200000, stackSize: 0x00100000, stackTop: 0x00300000,
        startAddress: 0x00401000, parameter: 0, waitInfo: null, exitCode: null,
        tlsValues: new Map(), lastError: 0, suspendCount: 0, priority: 0,
        lastSwitchTime: 0, lastSwitchInsn: 0, tebAddress: 0, kernelPinCount: 0,
        apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0,
    };
}

function fakeCpu(): V86Cpu {
    return {
        reg32: new Int32Array(8), instruction_pointer: new Int32Array(1), flags: new Int32Array(1),
        sreg: new Int16Array(8), segment_offsets: new Int32Array(8), instruction_counter: new Int32Array(1), is_jumping: false,
    } as unknown as V86Cpu;
}

const ctx = () => ({ eax: 0, ecx: 0, edx: 0, ebx: 0, esp: ESP, ebp: 0, esi: 0, edi: 0, eip: 0, eflags: 0x202 });

function call(name: string, ...args: number[]): number {
    const r = (sync[name] as any)(ctx(), mem, args);
    if (typeof r === "object" && r.blockedNoSwitch) return -1;   // parked: neither a result nor a failure
    return typeof r === "number" ? r >>> 0 : (r.value >>> 0);
}

function wfso(handle: number, ms = 0): number { return call("WaitForSingleObject", handle, ms); }

function wfmo(handles: number[], waitAll: boolean, ms = 0, count = handles.length): number {
    handles.forEach((h, i) => view.setUint32(HANDLES + i * 4, h >>> 0, true));
    return call("WaitForMultipleObjects", count, HANDLES, waitAll ? 1 : 0, ms);
}

let saved: { scheduler: unknown; process: unknown };
beforeAll(() => {
    const system = System.getInstance() as any;
    saved = { scheduler: system.scheduler, process: system.process };
});
afterAll(() => {
    const system = System.getInstance() as any;
    system.scheduler = saved.scheduler;
    system.process = saved.process;
});

beforeEach(() => {
    mem = new Uint8Array(0x10000);
    view = new DataView(mem.buffer);
    Mem.bind(() => mem);
    view.setUint32(ESP, 0x00401000, true);
    sched = new Scheduler();
    (sched as any).threads.set(1, thread(1));
    (sched as any).currentThreadId = 1;
    const system = System.getInstance() as any;
    system.scheduler = sched;
    system.process = { getCurrentMemory: () => mem, memory: { alloc: () => 0 }, v86: { cpu: fakeCpu() } };
    sched.setLastError(0);
});

describe("WaitForSingleObject per object type", () => {
    test("auto-reset event: signalled is consumed, then times out", () => {
        const h = sched.createEvent(false, true);
        expect(wfso(h)).toBe(WAIT_OBJECT_0);
        expect(wfso(h)).toBe(WAIT_TIMEOUT);
    });

    test("manual-reset event stays signalled until reset", () => {
        const h = sched.createEvent(true, true);
        expect(wfso(h)).toBe(WAIT_OBJECT_0);
        expect(wfso(h)).toBe(WAIT_OBJECT_0);
        sched.resetEvent(h);
        expect(wfso(h)).toBe(WAIT_TIMEOUT);
    });

    test("semaphore: each wait takes one count", () => {
        const h = sched.createSemaphore(1, 2);
        expect(wfso(h)).toBe(WAIT_OBJECT_0);
        expect(wfso(h)).toBe(WAIT_TIMEOUT);
    });

    test("mutex: free is acquired, recursive for the owner, unavailable to others", () => {
        const objs = (sched as any).syncObjects;
        const h = objs.createMutex(false, 0);
        expect(wfso(h)).toBe(WAIT_OBJECT_0);
        expect(wfso(h)).toBe(WAIT_OBJECT_0);          // the owner re-enters
        const foreign = objs.createMutex(true, 2);
        expect(wfso(foreign)).toBe(WAIT_TIMEOUT);
    });

    test("abandoned mutex: the next waiter gets WAIT_ABANDONED and owns it", () => {
        const objs = (sched as any).syncObjects;
        const h = objs.createMutex(true, 2);
        objs.releaseAllMutexesForThread(2);
        expect(wfso(h)).toBe(WAIT_ABANDONED);
        expect(wfso(h)).toBe(WAIT_OBJECT_0);
    });

    test("thread: signalled once the thread has exited", () => {
        const live = rp().registerKernelObject({ kind: "thread", threadId: 9, terminated: false, exitCode: null });
        expect(wfso(live)).toBe(WAIT_TIMEOUT);
        const dead = rp().registerKernelObject({ kind: "thread", threadId: 10, terminated: true, exitCode: 0 });
        expect(wfso(dead)).toBe(WAIT_OBJECT_0);
    });

    test("waitable timer: unsignalled until it fires", () => {
        const h = call("CreateWaitableTimerA", 0, 1, 0);
        expect(wfso(h)).toBe(WAIT_TIMEOUT);
        sched.setEvent(h);
        expect(wfso(h)).toBe(WAIT_OBJECT_0);
    });

    test("current-process pseudo handle never signals while the process runs", () => {
        expect(wfso(0xFFFFFFFF)).toBe(WAIT_TIMEOUT);
        expect(wfso(0xFFFFFFFF, 50)).toBe(-1);         // a timed wait parks, it does not fail
        expect((sched as any).threads.get(1).state).toBe(ThreadState.WAITING);
    });

    test("console input is waitable, unsignalled with an empty input buffer", () => {
        const conin = rp().registerFileHandle(new ConsoleDeviceHandle("CONIN"));
        expect(wfso(conin)).toBe(WAIT_TIMEOUT);
        const conout = rp().registerFileHandle(new ConsoleDeviceHandle("CONOUT"));
        expect(wfso(conout)).toBe(WAIT_FAILED);
        expect(sched.getLastError()).toBe(ERROR_INVALID_HANDLE);
    });

    test("a closed handle fails with ERROR_INVALID_HANDLE", () => {
        const h = sched.createEvent(true, false);
        (sched as any).syncObjects.closeEvent(h);
        expect(wfso(h, 10)).toBe(WAIT_FAILED);
        expect(sched.getLastError()).toBe(ERROR_INVALID_HANDLE);
    });

    test("a non-dispatcher object fails with ERROR_INVALID_HANDLE", () => {
        const h = rp().registerKernelObject({ kind: "file_mapping" });
        expect(wfso(h, 10)).toBe(WAIT_FAILED);
        expect(sched.getLastError()).toBe(ERROR_INVALID_HANDLE);
    });
});

describe("WaitForMultipleObjects", () => {
    test("wait-any reports the lowest signalled index; wait-all needs every object", () => {
        const a = sched.createEvent(true, false), b = sched.createEvent(true, true);
        expect(wfmo([a, b], false)).toBe(WAIT_OBJECT_0 + 1);
        expect(wfmo([a, b], true)).toBe(WAIT_TIMEOUT);
        sched.setEvent(a);
        expect(wfmo([a, b], true)).toBe(WAIT_OBJECT_0);
    });

    test("an abandoned mutex in a wait-all reports WAIT_ABANDONED", () => {
        const objs = (sched as any).syncObjects;
        const m = objs.createMutex(true, 2);
        objs.releaseAllMutexesForThread(2);
        const e = sched.createEvent(true, true);
        expect(wfmo([e, m], true)).toBe(WAIT_ABANDONED);
    });

    test("an external waitable takes part in wait-any and blocks wait-all", () => {
        const e = sched.createEvent(true, true);
        expect(wfmo([0xFFFFFFFF, e], false)).toBe(WAIT_OBJECT_0 + 1);
        expect(wfmo([0xFFFFFFFF, e], true)).toBe(WAIT_TIMEOUT);
    });

    test("nCount outside 1..64 is ERROR_INVALID_PARAMETER, an unreadable array ERROR_NOACCESS", () => {
        const e = sched.createEvent(true, true);
        expect(wfmo([e], false, 0, 0)).toBe(WAIT_FAILED);
        expect(sched.getLastError()).toBe(ERROR_INVALID_PARAMETER);
        expect(wfmo([e], false, 0, 65)).toBe(WAIT_FAILED);
        expect(sched.getLastError()).toBe(ERROR_INVALID_PARAMETER);
        expect(call("WaitForMultipleObjects", 1, 0, 0, 0)).toBe(WAIT_FAILED);
        expect(sched.getLastError()).toBe(ERROR_NOACCESS);
    });

    test("wait-all on one object twice is ERROR_INVALID_PARAMETER, aliases included", () => {
        const e = sched.createEvent(true, true);
        expect(wfmo([e, e], false)).toBe(WAIT_OBJECT_0);   // wait-any tolerates it
        expect(wfmo([e, e], true)).toBe(WAIT_FAILED);
        expect(sched.getLastError()).toBe(ERROR_INVALID_PARAMETER);
        const alias = (sched as any).syncObjects.duplicateEvent(e);
        sched.setLastError(0);
        expect(wfmo([e, alias], true)).toBe(WAIT_FAILED);
        expect(sched.getLastError()).toBe(ERROR_INVALID_PARAMETER);
    });

    test("an invalid handle anywhere in the array fails the whole wait", () => {
        const e = sched.createEvent(true, true);
        expect(wfmo([e, 0xdead0], false)).toBe(WAIT_FAILED);
        expect(sched.getLastError()).toBe(ERROR_INVALID_HANDLE);
    });
});
