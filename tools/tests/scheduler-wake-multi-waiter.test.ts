import { expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { Scheduler } from "../../src/worker/core/scheduler/scheduler";
import { createInitialContext } from "../../src/worker/core/scheduler/scheduler-context";
import { ThreadState, ThunkBoundaryKind, type V86Cpu } from "../../src/worker/core/scheduler/types";
import { System } from "../../src/worker/core/system";

const RETURN_A = 0x401000;
const RETURN_B = 0x402000;
const RETURN_C = 0x403000;
const STACK_A = 0x8000;
const STACK_B = 0x9000;
const STACK_C = 0xA000;

test("SetEvent on manual-reset event wakes single-handle waiter even after waitAll waiter consumes another auto-reset event", () => {
    const system = System.getInstance();
    const savedScheduler = system.scheduler;
    const savedProcess = system.process;
    const bindings = Mem as unknown as Record<string, unknown>;
    const savedMem = Object.fromEntries(
        ["memoryGetter", "validateRange", "getRegion", "dataRoutes"].map((key) => [key, bindings[key]]),
    );

    const scheduler = new Scheduler();
    const internal = scheduler as any;
    const memory = new Uint8Array(0x10000);
    const cpu = {
        reg32: new Int32Array(8),
        instruction_pointer: new Int32Array([RETURN_A]),
        flags: new Int32Array([0x202]),
        segment_offsets: new Int32Array(8),
        instruction_counter: new Int32Array(1),
    } as unknown as V86Cpu;
    cpu.reg32[4] = STACK_A;

    const process = { v86: { cpu }, getCurrentMemory: () => memory };
    internal.process = process;

    const makeThread = (id: number, stack: number, context: ReturnType<typeof createInitialContext> | null) => ({
        id, handle: id, state: context ? ThreadState.READY : ThreadState.RUNNING, context,
        stackBase: stack - 0x1000, stackTop: stack + 0x100, stackSize: 0x1100,
        suspendCount: 0, priority: 0, tebAddress: 0, lastError: 0, waitInfo: null,
        lastSwitchTime: 0, lastSwitchInsn: 0, kernelPinCount: 0, apcQueue: [],
    });

    internal.threads.set(1, makeThread(1, STACK_A, null));
    internal.threads.set(2, makeThread(2, STACK_B, createInitialContext(RETURN_B, STACK_B)));
    internal.threads.set(3, makeThread(3, STACK_C, createInitialContext(RETURN_C, STACK_C)));
    internal.currentThreadId = 1;
    internal.runQueue.push(2, 3);
    system.scheduler = scheduler;
    (system as any).process = process;
    Mem.bind(() => memory);

    try {
        const manualEvent = scheduler.createEvent(true, false);
        const autoEvent = scheduler.createEvent(false, true);

        const boundary = () => scheduler.onThunkBoundary(cpu, ThunkBoundaryKind.GUEST_CODE, 0);
        const schedule = () => {
            scheduler.requestSwitch();
            boundary();
        };

        // Switch to T2 and block it on WaitForMultipleObjects([manualEvent, autoEvent], waitAll=true).
        schedule();
        expect(scheduler.getCurrentThreadId()).toBe(2);
        const c2 = createInitialContext(cpu.instruction_pointer[0], cpu.reg32[4]);
        scheduler.waitForObjectsWithContext([manualEvent, autoEvent], true, 0xffffffff, c2.eip, c2.esp, c2);
        boundary();

        // Next runnable thread is T3: block it on WaitForSingleObject(manualEvent).
        expect(scheduler.getCurrentThreadId()).toBe(3);
        const c3 = createInitialContext(cpu.instruction_pointer[0], cpu.reg32[4]);
        scheduler.waitForObjectsWithContext([manualEvent], false, 0xffffffff, c3.eip, c3.esp, c3);
        boundary();

        // Back on T1. Both T2 and T3 are waiting.
        expect(scheduler.getCurrentThreadId()).toBe(1);
        expect(internal.threads.get(2).state).toBe(ThreadState.WAITING);
        expect(internal.threads.get(3).state).toBe(ThreadState.WAITING);

        // Signaling manualEvent wakes T2 (consuming autoEvent) and must also wake T3.
        scheduler.setEvent(manualEvent);

        expect(internal.threads.get(2).state).toBe(ThreadState.READY);
        expect(internal.threads.get(3).state).toBe(ThreadState.READY);
    } finally {
        scheduler.reset();
        (system as any).process = savedProcess;
        system.scheduler = savedScheduler;
        Object.assign(Mem, savedMem);
    }
});
