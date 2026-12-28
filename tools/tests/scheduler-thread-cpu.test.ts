/**
 * Whose time is it: a guest thread is charged worker time only while the engine runs. A yielded
 * or paused worker keeps its current thread, so without the rule the thread that went to sleep
 * last would own the whole sleep.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { BOOTSTRAP_PREFERENCE_QUANTA, Scheduler } from "../../src/worker/core/scheduler/scheduler";
import { ThreadState, type Thread, type V86Cpu } from "../../src/worker/core/scheduler/types";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { createInitialContext } from "../../src/worker/core/scheduler/scheduler-context";

let clock = 0;
const realNow = performance.now;
const setNow = (now: () => number) => { (performance as unknown as { now: () => number }).now = now; };
let wasPaused = false;

beforeEach(() => { clock = 1000; setNow(() => clock); wasPaused = System.getInstance().isPaused; System.getInstance().isPaused = false; });
afterEach(() => { setNow(realNow); System.getInstance().isPaused = wasPaused; });

function mkThread(id: number, state: ThreadState): Thread {
    return {
        id, handle: SystemResourceProvider.getInstance().registerKernelObject({ kind: "thread", threadId: id }),
        state, context: createInitialContext(0x00402000 + id * 0x10, 0x00290000 - id * 0x1000),
        stackBase: 0x00200000, stackSize: 0x00100000, stackTop: 0x00300000, startAddress: 0x00401000, parameter: 0,
        waitInfo: null, exitCode: null, tlsValues: new Map(), lastError: 0, suspendCount: 0, priority: 0,
        lastSwitchTime: 0, lastSwitchInsn: 0, tebAddress: 0x00050000 + id * 0x1000, kernelPinCount: 0,
        apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0,
    };
}

function scene() {
    const instruction_pointer = new Int32Array(1);
    instruction_pointer[0] = 0x00401000;
    const cpu = {
        reg32: new Int32Array(8), instruction_pointer, flags: new Int32Array(1), sreg: new Int16Array(8),
        segment_offsets: new Int32Array(8), instruction_counter: new Int32Array(1), is_jumping: false, wallClockQuantumMs: 20,
    } as unknown as V86Cpu;
    const s = new Scheduler();
    const any = s as any;
    let runs = 0;
    any.process = {
        id: 1, getModule: () => undefined, getCurrentMemory: () => new Uint8Array(0x100),
        v86: { cpu, stop: () => {}, run: () => { runs++; } },
    };
    any.lastDeadlockCheckMs = Number.MAX_SAFE_INTEGER;
    any.threads.set(1, mkThread(1, ThreadState.RUNNING));
    any.currentThreadId = 1;
    s.accumThreadCpu();
    return { s, any, cpu, runs: () => runs };
}

describe("scheduler/thread worker time", () => {
    test("an idle yield belongs to no thread, read during it or after it", () => {
        const { s, any, cpu, runs } = scene();
        clock += 5;
        any.yieldToHost(cpu, 50, "allBlocked");
        clock += 30;
        expect(s.getThreadCpuMs()[1]).toBe(5);
        clock += 10;
        expect(s.wakeEarlyFromIdleYield()).toBe(true);
        expect(runs()).toBe(1);
        expect(s.getThreadCpuMs()[1]).toBe(5);
        clock += 3;
        expect(s.getThreadCpuMs()[1]).toBe(8);
    });

    test("a yield that renews itself stays uncharged", () => {
        const { s, any, cpu, runs } = scene();
        any.threads.get(1).state = ThreadState.WAITING;
        clock += 2;
        any.yieldToHost(cpu, 50, "allBlocked");
        clock += 20;
        expect(s.wakeEarlyFromIdleYield()).toBe(true);
        expect(s.intentionalYield).toBe(true);
        clock += 20;
        expect(s.getThreadCpuMs()[1]).toBe(2);
        any.threads.get(1).state = ThreadState.RUNNING;
        expect(s.wakeEarlyFromIdleYield()).toBe(true);
        expect(runs()).toBe(1);
        clock += 1;
        expect(s.getThreadCpuMs()[1]).toBe(3);
    });

    test("the resume of a yield that another one already ended charges what ran in between", () => {
        const { s, any, cpu } = scene();
        any.yieldToHost(cpu, 50, "allBlocked");
        clock += 10;
        expect(s.wakeEarlyFromIdleYield()).toBe(true);
        clock += 6;
        any.resumeFromYield();
        expect(s.getThreadCpuMs()[1]).toBe(6);
    });

    test("a pause belongs to no thread, also one taken during a yield", () => {
        const { s, any, cpu } = scene();
        const system = System.getInstance();
        const pause = (on: boolean) => {
            const previous = system.scheduler;
            system.scheduler = s;
            try { system.setGuestPaused(on); }
            finally { system.scheduler = previous; }
        };
        clock += 4;
        pause(true);
        clock += 500;
        expect(s.getThreadCpuMs()[1]).toBe(4);
        clock += 500;
        pause(false);
        clock += 1;
        expect(s.getThreadCpuMs()[1]).toBe(5);

        any.yieldToHost(cpu, 50, "allBlocked");
        clock += 10;
        pause(true);
        clock += 10;
        expect(s.wakeEarlyFromIdleYield()).toBe(true);
        clock += 300;
        pause(false);
        expect(s.getThreadCpuMs()[1]).toBe(5);

        any.bootstrapUntilFirstWait.add(1);
        any.bootstrapRan.set(1, [0, 0]);
        clock += 3;
        pause(true);
        clock += 3000;
        pause(false);
        expect(s.getThreadCpuMs()[1]).toBe(8);
        expect(any.bootstrapPreferenceSpent(any.threads.get(1), cpu)).toBe(false);
    });

    test("instructions retired before the engine stops are kept", () => {
        const { s, any, cpu } = scene();
        any.yieldToHost(cpu, 50, "allBlocked");
        cpu.instruction_counter[0] += 700;
        expect(s.wakeEarlyFromIdleYield()).toBe(true);
        expect(s.getThreadRetiredInsns()[1]).toBe(700);
    });

    test("sleeping does not spend a new thread's wall-clock preference", () => {
        const { s, any, cpu } = scene();
        any.bootstrapUntilFirstWait.add(1);
        any.bootstrapRan.set(1, [0, 0]);
        const budget = BOOTSTRAP_PREFERENCE_QUANTA * 20;
        any.yieldToHost(cpu, 50, "allBlocked");
        clock += budget * 2;
        expect(s.wakeEarlyFromIdleYield()).toBe(true);
        expect(any.bootstrapPreferenceSpent(any.threads.get(1), cpu)).toBe(false);
        clock += budget;
        s.accumThreadCpu();
        expect(any.bootstrapPreferenceSpent(any.threads.get(1), cpu)).toBe(true);
    });
});
