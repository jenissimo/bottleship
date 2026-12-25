/**
 * RegisterWaitForSingleObject: the pool watches an object and calls back when it is signalled or
 * the time runs out. A caller frees the context once UnregisterWait* says that no callback is
 * left, so "still running" has to be reported, not only "gone".
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Scheduler } from "../../src/worker/core/scheduler/scheduler";
import { ThreadState, type Thread } from "../../src/worker/core/scheduler/types";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { TimeService } from "../../src/worker/runtime/time";
import { captureVistaRuntimeState, exports, resetVistaRuntimeState } from "../../src/worker/modules/kernel32/vista-runtime";
import { advapi32Module } from "../../src/worker/api/advapi32.api";
import { kernel32Module } from "../../src/worker/api/kernel32.api";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const ESP = 0x1000, RETURN_ADDR = 0x00401000, OUT = 0x2000;
const CALLBACK = 0x00402000, CONTEXT = 0x1234;
const INFINITE = 0xffffffff, INVALID_HANDLE_VALUE = 0xffffffff, WT_EXECUTEONLYONCE = 8;
const ERROR_INVALID_HANDLE = 6, ERROR_INVALID_PARAMETER = 87, ERROR_IO_PENDING = 997;

interface Posted { callback: number; args: number[]; onReturn(): void }

let mem: Uint8Array;
let sched: Scheduler;
let now: number;
let posted: Posted[];
let spy: { mockRestore(): void };
let saved: { scheduler: unknown; process: unknown };

const ctx = () => ({ eax: 0, ecx: 0, edx: 0, ebx: 0, esp: ESP, ebp: 0, esi: 0, edi: 0, eip: 0, eflags: 0x202 });
const raw = (name: string, ...args: number[]): any => (exports[name] as any)(ctx(), mem, args);
const call = (name: string, ...args: number[]): number => {
    const r = raw(name, ...args);
    return (typeof r === "number" ? r : r.value) >>> 0;
};
const u32 = (at: number) => new DataView(mem.buffer).getUint32(at, true);
const register = (object: number, ms: number, flags = 0) => call("RegisterWaitForSingleObjectEx", object, CALLBACK, CONTEXT, ms, flags);
const signaled = (handle: number) => (System.getInstance().resourceProvider.getKernelObject(handle) as { signaled: boolean }).signaled;
/** Let `ms` pass, a millisecond at a time as the wheel sees them. */
const pass = (ms: number) => { for (let i = 0; i < ms; i++) sched.timerWheel.poll(++now); };

beforeEach(() => {
    mem = new Uint8Array(0x10000);
    Mem.bind(() => mem);
    new DataView(mem.buffer).setUint32(ESP, RETURN_ADDR, true);
    now = 1000;
    posted = [];
    spy = spyOn(TimeService.getInstance(), "nowMs").mockImplementation(() => now);
    sched = new Scheduler();
    const thread = (id: number, state: ThreadState): Thread => ({
        id, handle: 0x1000 + id, state, context: null,
        stackBase: 0x00200000, stackSize: 0x00100000, stackTop: 0x00300000,
        startAddress: 0x00401000, parameter: 0, waitInfo: null, exitCode: null,
        tlsValues: new Map(), lastError: 0, suspendCount: 0, priority: 0,
        lastSwitchTime: 0, lastSwitchInsn: 0, tebAddress: 0, kernelPinCount: 0,
        apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0,
    });
    (sched as any).threads.set(1, thread(1, ThreadState.RUNNING));
    (sched as any).threads.set(2, thread(2, ThreadState.READY));
    (sched as any).currentThreadId = 1;
    const winmm = {
        timerThreadId: 9, ensureCallbackPumpThread() {},
        postGuestCallback(callback: number, args: number[], onReturn: () => void) { posted.push({ callback, args, onReturn }); return true; },
    };
    const system = System.getInstance() as any;
    saved = { scheduler: system.scheduler, process: system.process };
    system.scheduler = sched;
    system.process = { getCurrentMemory: () => mem, memory: { alloc: () => 0 }, getModule: (n: string) => n === "winmm" ? winmm : undefined };
    (sched as any).process = system.process;
});

afterEach(() => {
    resetVistaRuntimeState();
    spy.mockRestore();
    const system = System.getInstance() as any;
    system.scheduler = saved.scheduler;
    system.process = saved.process;
});

describe("RegisterWaitForSingleObject", () => {
    test("calls back with FALSE each time the object is signalled, and consumes the signal", () => {
        const event = sched.createEvent(false, false);
        expect(register(event, INFINITE)).not.toBe(0);
        pass(50);
        expect(posted).toEqual([]);

        sched.setEvent(event);
        pass(1);
        expect(posted.map(p => [p.callback, p.args])).toEqual([[CALLBACK, [CONTEXT, 0]]]);
        expect(signaled(event)).toBe(false);

        posted[0]!.onReturn();
        sched.setEvent(event);
        pass(1);
        expect(posted.length).toBe(2);
    });

    test("calls back with TRUE when the time runs out, and starts the time again", () => {
        register(sched.createEvent(false, false), 20);
        pass(19);
        expect(posted).toEqual([]);
        pass(1);
        expect(posted.map(p => p.args)).toEqual([[CONTEXT, 1]]);
        posted[0]!.onReturn();
        pass(19);
        expect(posted.length).toBe(1);
        pass(1);
        expect(posted.length).toBe(2);
    });

    test("a manual-reset event that stays signalled has one callback at a time", () => {
        register(sched.createEvent(true, true), INFINITE);
        pass(10);
        expect(posted.length).toBe(1);
        posted[0]!.onReturn();
        pass(10);
        expect(posted.length).toBe(2);
    });

    test("WT_EXECUTEONLYONCE ends the wait, but its handle still has to be unregistered", () => {
        const wait = register(sched.createEvent(true, true), INFINITE, WT_EXECUTEONLYONCE);
        pass(1);
        posted[0]!.onReturn();
        pass(10);
        expect(posted.length).toBe(1);
        expect(call("UnregisterWait", wait)).toBe(1);
    });

    test("the five-argument form stores the handle; bad arguments fail", () => {
        const event = sched.createEvent(false, false);
        expect(call("RegisterWaitForSingleObject", OUT, event, CALLBACK, CONTEXT, INFINITE, 0)).toBe(1);
        expect(call("UnregisterWait", u32(OUT))).toBe(1);

        expect(call("RegisterWaitForSingleObject", OUT, 0x7777, CALLBACK, CONTEXT, INFINITE, 0)).toBe(0);
        expect(sched.getLastError()).toBe(ERROR_INVALID_HANDLE);
        expect(u32(OUT)).toBe(0);
        expect(call("RegisterWaitForSingleObject", OUT, event, 0, CONTEXT, INFINITE, 0)).toBe(0);
        expect(sched.getLastError()).toBe(ERROR_INVALID_PARAMETER);
        expect(call("RegisterWaitForSingleObject", 0, event, CALLBACK, CONTEXT, INFINITE, 0)).toBe(0);
    });

    test("is exported by kernel32, not by advapi32", () => {
        const arity = (m: typeof kernel32Module, name: string) => m.functions!.find(f => f.name === name)?.params.length;
        expect(arity(kernel32Module, "RegisterWaitForSingleObject")).toBe(6);
        expect(arity(kernel32Module, "RegisterWaitForSingleObjectEx")).toBe(5);
        expect(arity(advapi32Module, "RegisterWaitForSingleObject")).toBeUndefined();
        expect(arity(advapi32Module, "RegisterWaitForSingleObjectEx")).toBeUndefined();
    });
});

describe("UnregisterWait and UnregisterWaitEx", () => {
    test("an idle wait goes at once and never calls back again", () => {
        const event = sched.createEvent(false, false);
        const wait = register(event, INFINITE);
        expect(call("UnregisterWait", wait)).toBe(1);
        sched.setEvent(event);
        pass(10);
        expect(posted).toEqual([]);
        expect(signaled(event)).toBe(true);
        expect(call("UnregisterWait", wait)).toBe(0);
        expect(sched.getLastError()).toBe(ERROR_INVALID_HANDLE);
    });

    test("a callback that has not returned is reported as ERROR_IO_PENDING", () => {
        const wait = register(sched.createEvent(true, true), INFINITE);
        pass(1);
        expect(call("UnregisterWait", wait)).toBe(0);
        expect(sched.getLastError()).toBe(ERROR_IO_PENDING);
        posted[0]!.onReturn();
        pass(10);
        expect(posted.length).toBe(1);
    });

    test("the completion event is set when the last callback has returned", () => {
        const done = sched.createEvent(true, false);
        const wait = register(sched.createEvent(true, true), INFINITE);
        pass(1);
        expect(call("UnregisterWaitEx", wait, done)).toBe(0);
        expect(sched.getLastError()).toBe(ERROR_IO_PENDING);
        expect(signaled(done)).toBe(false);
        posted[0]!.onReturn();
        expect(signaled(done)).toBe(true);

        sched.resetEvent(done);
        expect(call("UnregisterWaitEx", register(sched.createEvent(true, false), INFINITE), done)).toBe(1);
        expect(signaled(done)).toBe(true);
    });

    test("INVALID_HANDLE_VALUE blocks the caller until the callback returns, then answers TRUE", () => {
        const wait = register(sched.createEvent(true, true), INFINITE);
        pass(1);
        expect(raw("UnregisterWaitEx", wait, INVALID_HANDLE_VALUE).blockedNoSwitch).toBe(true);
        const waiter = (sched as any).threads.get(1) as Thread;
        expect(waiter.state).toBe(ThreadState.WAITING);
        (sched as any).currentThreadId = 2;
        posted[0]!.onReturn();
        expect(waiter.state).toBe(ThreadState.READY);
        expect(waiter.context!.eax).toBe(1);
        expect(waiter.context!.eip).toBe(RETURN_ADDR);
        expect(waiter.context!.esp).toBe(ESP + 12);
    });

    test("a savestate is refused while a wait is registered", () => {
        const wait = register(sched.createEvent(false, false), INFINITE);
        expect(() => captureVistaRuntimeState()).toThrow("thread-pool");
        call("UnregisterWait", wait);
        expect(() => captureVistaRuntimeState()).not.toThrow();
    });
});