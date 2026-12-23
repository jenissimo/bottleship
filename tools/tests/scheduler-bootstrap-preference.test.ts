import { describe, expect, test } from "bun:test";
// First: entered through the scheduler, the module graph hits an import cycle.
import "../../src/worker/core/system";
import { Scheduler, BOOTSTRAP_PREFERENCE_QUANTA } from "../../src/worker/core/scheduler/scheduler";
import { ThreadState, DEFAULT_SCHEDULER_CONFIG, type Thread, type V86Cpu } from "../../src/worker/core/scheduler/types";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { createInitialContext } from "../../src/worker/core/scheduler/scheduler-context";
import { TARGET_INSN_PER_MS } from "../../src/worker/core/scheduler/timing";
import { Mem } from "../../src/worker/core/memory/mem-accessor";

const QUANTUM = DEFAULT_SCHEDULER_CONFIG.minQuantumMs * TARGET_INSN_PER_MS;

function fakeCpu(wallClockQuantumMs?: number): V86Cpu {
    const instruction_counter = new Int32Array(1);
    const instruction_pointer = new Int32Array(1);
    instruction_pointer[0] = 0x00401000;
    return {
        reg32: new Int32Array(8), instruction_pointer, flags: new Int32Array(1), sreg: new Int16Array(8),
        segment_offsets: new Int32Array(8), instruction_counter, is_jumping: false,
        ...(wallClockQuantumMs === undefined ? {} : { wallClockQuantumMs }),
    } as unknown as V86Cpu;
}

function mkThread(id: number, priority: number): Thread {
    return {
        id, handle: SystemResourceProvider.getInstance().registerKernelObject({ kind: "thread", threadId: id }),
        state: ThreadState.READY, context: createInitialContext(0x00402000 + id * 0x10, 0x00290000 - id * 0x1000),
        stackBase: 0x00200000, stackSize: 0x00100000, stackTop: 0x00300000, startAddress: 0x00401000, parameter: 0,
        waitInfo: null, exitCode: null, tlsValues: new Map(), lastError: 0, suspendCount: 0, priority,
        lastSwitchTime: 0, lastSwitchInsn: 0, tebAddress: 0x00050000 + id * 0x1000, kernelPinCount: 0,
        apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0,
    };
}

function scene() {
    Mem.bind(() => new Uint8Array(0x100000));
    const s = new Scheduler();
    const any = s as any;
    const main = mkThread(1, 2);
    const worker = mkThread(3, 0);
    for (const t of [main, worker]) any.threads.set(t.id, t);
    any.runQueue.push(main.id, worker.id);
    any.bootstrapUntilFirstWait.add(worker.id);
    return { any, main, worker };
}

describe("scheduler/new-thread preference", () => {
    test("a new thread is preferred over a higher-priority ready thread until it has run its budget", () => {
        const { any, worker } = scene();
        const cpu = fakeCpu();
        any.bootstrapRan.set(worker.id, [0, BOOTSTRAP_PREFERENCE_QUANTA * QUANTUM - 1]);
        expect(any.pickNextRunnable(2, cpu)?.id).toBe(3);
        any.bootstrapRan.set(worker.id, [0, BOOTSTRAP_PREFERENCE_QUANTA * QUANTUM]);
        expect(any.pickNextRunnable(2, cpu)?.id).toBe(1);
        expect(any.bootstrapUntilFirstWait.has(worker.id)).toBe(false);
    });

    test("on a wall-clock quantum the budget is the new thread's own running time", () => {
        const { any, worker } = scene();
        const cpu = fakeCpu(20);
        any.bootstrapRan.set(worker.id, [BOOTSTRAP_PREFERENCE_QUANTA * 20 - 1, 0]);
        expect(any.pickNextRunnable(2, cpu)?.id).toBe(3);
        any.bootstrapRan.set(worker.id, [BOOTSTRAP_PREFERENCE_QUANTA * 20, 0]);
        expect(any.pickNextRunnable(2, cpu)?.id).toBe(1);
    });

    test("the budget already spent survives a savestate, in the same scheduler and in a new one", () => {
        const { any, worker } = scene();
        const cpu = fakeCpu();
        any.bootstrapRan.set(worker.id, [0, BOOTSTRAP_PREFERENCE_QUANTA * QUANTUM]);
        const saved = any.captureState(() => 0);
        expect(saved.bootstrapRan).toEqual([[worker.id, 0, BOOTSTRAP_PREFERENCE_QUANTA * QUANTUM]]);

        any.restoreState(structuredClone(saved), () => undefined);
        expect(any.pickNextRunnable(2, cpu)?.id).toBe(1);

        const fresh = scene();
        fresh.any.restoreState(structuredClone(saved), () => undefined);
        expect(fresh.any.pickNextRunnable(2, cpu)?.id).toBe(1);
    });

    test("a partly spent budget is kept across a restore and a restart begins at zero", () => {
        const { any, worker } = scene();
        const cpu = fakeCpu();
        any.bootstrapRan.set(worker.id, [0, BOOTSTRAP_PREFERENCE_QUANTA * QUANTUM - 1]);
        const saved = structuredClone(any.captureState(() => 0));
        const fresh = scene();
        fresh.any.restoreState(saved, () => undefined);
        expect(fresh.any.bootstrapRan.get(worker.id)).toEqual([0, BOOTSTRAP_PREFERENCE_QUANTA * QUANTUM - 1]);
        expect(fresh.any.pickNextRunnable(2, cpu)?.id).toBe(3);

        fresh.any.bootstrapUntilFirstWait.delete(worker.id);
        fresh.any.bootstrapRan.delete(worker.id);
        fresh.any.enqueueBootstrapToFirstWait(worker.id);
        expect(fresh.any.bootstrapRan.get(worker.id)).toEqual([0, 0]);
    });

    test("the slice still running at capture counts toward the saved budget", () => {
        const { any, worker } = scene();
        const cpu = fakeCpu();
        any.process = { v86: { cpu } };
        any.currentThreadId = worker.id;
        any.threadInsnMark = 100;
        any.bootstrapRan.set(worker.id, [0, BOOTSTRAP_PREFERENCE_QUANTA * QUANTUM - 1]);
        cpu.instruction_counter[0] = 102;
        const saved = structuredClone(any.captureState(() => 0));
        expect(saved.bootstrapRan[0][2]).toBe(BOOTSTRAP_PREFERENCE_QUANTA * QUANTUM + 1);
        expect(any.pickNextRunnable(2, cpu)?.id).toBe(1);
        const fresh = scene();
        fresh.any.restoreState(saved, () => undefined);
        expect(fresh.any.pickNextRunnable(2, cpu)?.id).toBe(1);
    });
});
