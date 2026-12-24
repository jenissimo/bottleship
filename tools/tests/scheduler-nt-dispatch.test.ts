/**
 * NT uniprocessor dispatch (we report one CPU). A RUNNING thread keeps the CPU until it
 * blocks, until a READIED thread of HIGHER current priority arrives, or until its quantum
 * ends with a ready thread of EQUAL or higher priority (round robin within a priority).
 * A lower-priority thread runs only when nothing above it is ready; the balance-set boost
 * is its only escape. Waits satisfied by an object lift the waiter to base + increment +
 * the foreground separation (capped at 15), decaying by one per quantum end.
 */
import { describe, expect, test } from "bun:test";
import {
    Scheduler, SYNC_OBJECT_INCREMENT, GUI_WAKE_INCREMENT, FOREGROUND_PRIORITY_SEPARATION, SYSCALL_QUANTUM_CHARGE_INSNS,
    WAKE_PREEMPT_QUANTUM_SHARE,
} from "../../src/worker/core/scheduler/scheduler";
import { ThunkBoundaryKind } from "../../src/worker/core/scheduler/types";
import {
    ThreadState, WaitReason, DEFAULT_SCHEDULER_CONFIG, WAIT_TIMEOUT, type CpuContext, type Thread, type V86Cpu,
} from "../../src/worker/core/scheduler/types";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { createInitialContext } from "../../src/worker/core/scheduler/scheduler-context";
import { TARGET_INSN_PER_MS } from "../../src/worker/core/scheduler/timing";
import { hypercallDataManager } from "../../src/worker/core/cpu/hypercall-data";
import { Mem } from "../../src/worker/core/memory/mem-accessor";

const QUANTUM = DEFAULT_SCHEDULER_CONFIG.minQuantumMs * TARGET_INSN_PER_MS;
const T0 = 1_000_000;
const NORMAL = 8;

function fakeCpu(): V86Cpu {
    const instruction_counter = new Int32Array(1);
    instruction_counter[0] = T0;
    const instruction_pointer = new Int32Array(1);
    instruction_pointer[0] = 0x00401000;
    return {
        reg32: new Int32Array(8), instruction_pointer, flags: new Int32Array(1), sreg: new Int16Array(8),
        segment_offsets: new Int32Array(8), instruction_counter, is_jumping: false,
    } as unknown as V86Cpu;
}

function mkThread(id: number, state: ThreadState, priority = 0): Thread {
    return {
        id, handle: SystemResourceProvider.getInstance().registerKernelObject({ kind: "thread", threadId: id }),
        state, context: state === ThreadState.RUNNING ? null : createInitialContext(0x00402000 + id * 0x10, 0x00290000 - id * 0x1000),
        stackBase: 0x00200000, stackSize: 0x00100000, stackTop: 0x00300000, startAddress: 0x00401000, parameter: 0,
        waitInfo: null, exitCode: null, tlsValues: new Map(), lastError: 0, suspendCount: 0, priority,
        lastSwitchTime: 0, lastSwitchInsn: T0, tebAddress: 0x00050000 + id * 0x1000, kernelPinCount: 0,
        apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0,
    };
}

function scene() {
    const guest = new Uint8Array(0x100000);
    Mem.bind(() => guest);
    const s = new Scheduler();
    const any = s as any;
    any.timeService = { nowMs: () => 0, isVirtualTimeActive: () => true, advanceVirtualTime: () => {}, timerResolutionMs: 15.625 };
    any.process = { id: 1, getModule: () => undefined, getCurrentMemory: () => guest };
    any.lastDeadlockCheckMs = Number.MAX_SAFE_INTEGER;
    const cpu = fakeCpu();
    const run = (t: Thread) => { any.threads.set(t.id, t); any.currentThreadId = t.id; return t; };
    const ready = (t: Thread) => { any.threads.set(t.id, t); any.runQueue.push(t.id); return t; };
    const waiting = (t: Thread, handles: number[], reason = WaitReason.SINGLE_OBJECT, extra: object = {}) => {
        any.threads.set(t.id, t);
        any.blockThread(t, reason, handles, false, null, false, 0, { eip: 0x402000, esp: 0x290000, eax: 0 } as CpuContext);
        Object.assign(t.waitInfo, extra);
        return t;
    };
    const endQuantum = (t: Thread) => { cpu.instruction_counter[0] = (t.lastSwitchInsn + QUANTUM) | 0; any.preemptAtTickBoundary(cpu); };
    const tick = () => { any.preemptAtTickBoundary(cpu); };
    return { s, any, cpu, run, ready, waiting, endQuantum, tick, cur: (t: Thread) => s.currentPriorityOf(t) };
}

describe("scheduler/NT dispatch — quantum end", () => {
    test("only a lower-priority thread ready: the running thread keeps the CPU for a new quantum", () => {
        const sc = scene();
        const high = sc.run(mkThread(1, ThreadState.RUNNING, 2));
        const low = sc.ready(mkThread(2, ThreadState.READY, 0));
        sc.endQuantum(high);
        expect(high.state).toBe(ThreadState.RUNNING);
        expect(low.state).toBe(ThreadState.READY);
        expect(high.lastSwitchInsn).toBe(sc.cpu.instruction_counter[0] >>> 0);
        expect(sc.s.dispatchStats.kept).toBe(1);
    });

    test("an equal-priority thread ready: round robin", () => {
        const sc = scene();
        const a = sc.run(mkThread(1, ThreadState.RUNNING, 0));
        const b = sc.ready(mkThread(2, ThreadState.READY, 0));
        sc.endQuantum(a);
        expect(b.state).toBe(ThreadState.RUNNING);
        expect(a.state).toBe(ThreadState.READY);
    });

    test("a thread running alone still sheds its wait boost at quantum end", () => {
        const sc = scene();
        const t = sc.run(mkThread(1, ThreadState.RUNNING, 0));
        t.dynPriority = NORMAL + 2;
        sc.cpu.instruction_counter[0] = (t.lastSwitchInsn + QUANTUM) | 0;
        sc.s.onThunkBoundary(sc.cpu, ThunkBoundaryKind.THUNK_STUB, 0);
        expect(sc.cur(t)).toBe(NORMAL + 1);
        expect(t.state).toBe(ThreadState.RUNNING);
    });

    test("a wait boost decays by one per quantum end, down to base", () => {
        const sc = scene();
        const t = sc.run(mkThread(1, ThreadState.RUNNING, 0));
        t.dynPriority = NORMAL + 3;
        sc.ready(mkThread(2, ThreadState.READY, -2));   // below base: never takes the CPU
        for (let expected = NORMAL + 2; expected >= NORMAL; expected--) {
            sc.endQuantum(t);
            expect(sc.cur(t)).toBe(expected);
            expect(t.state).toBe(ThreadState.RUNNING);
        }
        sc.endQuantum(t);
        expect(sc.cur(t)).toBe(NORMAL);
        expect(t.dynPriority).toBeUndefined();
    });
});

describe("scheduler/NT dispatch — system calls use up the quantum", () => {
    test("a boosted thread polling Sleep(0) sheds its boost and lets an equal-priority thread in", () => {
        const sc = scene();
        const poller = sc.run(mkThread(1, ThreadState.RUNNING, 0));
        poller.dynPriority = NORMAL + 3;
        const peer = sc.ready(mkThread(2, ThreadState.READY, 1));      // ABOVE_NORMAL: 9
        // Every call is a thunk that retires no guest instruction and asks for a yield.
        const calls = Math.ceil(QUANTUM / SYSCALL_QUANTUM_CHARGE_INSNS) * 4;
        for (let i = 0; i < calls && poller.state === ThreadState.RUNNING; i++) {
            sc.s.requestSwitch();
            sc.s.onThunkBoundary(sc.cpu, ThunkBoundaryKind.THUNK_STUB, 0);
        }
        expect(peer.state).toBe(ThreadState.RUNNING);
        expect(sc.cur(poller)).toBeLessThanOrEqual(9);
    });
});

describe("scheduler/NT dispatch — preemption keeps the quantum", () => {
    test("a thread preempted half-way resumes with only the rest of its quantum, at the head of its queue", () => {
        const sc = scene();
        const worker = sc.run(mkThread(1, ThreadState.RUNNING, 0));
        const peer = sc.ready(mkThread(2, ThreadState.READY, 0));
        sc.cpu.instruction_counter[0] = (T0 + QUANTUM / 2) | 0;
        const h = sc.s.createEvent(false, false);
        const urgent = sc.waiting(mkThread(3, ThreadState.READY, 2), [h]);
        sc.s.setEvent(h);
        sc.tick();
        expect(urgent.state).toBe(ThreadState.RUNNING);
        expect(sc.any.runQueue[0]).toBe(worker.id);            // ahead of the equal-priority peer
        sc.any.blockThread(urgent, WaitReason.SINGLE_OBJECT, [h], false, null, false, 0, sc.any.saveCurrentThreadContext(sc.cpu));
        sc.any.performSwitch(sc.cpu, ThunkBoundaryKind.THUNK_STUB, 0);
        expect(worker.state).toBe(ThreadState.RUNNING);
        // Half a quantum later its quantum ends — not a whole quantum after the resume.
        sc.cpu.instruction_counter[0] = (sc.cpu.instruction_counter[0] + QUANTUM / 2) | 0;
        sc.tick();
        expect(peer.state).toBe(ThreadState.RUNNING);
    });
});

describe("scheduler/NT dispatch — readying and wait boosts", () => {
    test("an event wake boosts the waiter to base+1+separation and preempts a CPU-bound peer", () => {
        const sc = scene();
        sc.run(mkThread(1, ThreadState.RUNNING, 0));
        const h = sc.s.createEvent(false, false);
        const waiter = sc.waiting(mkThread(2, ThreadState.READY, 0), [h]);
        sc.any.switchRequested = false;
        sc.s.setEvent(h);
        expect(waiter.state).toBe(ThreadState.READY);
        expect(sc.cur(waiter)).toBe(NORMAL + SYNC_OBJECT_INCREMENT + FOREGROUND_PRIORITY_SEPARATION);
        sc.tick();
        expect(waiter.state).toBe(ThreadState.RUNNING);
    });

    test("a readied thread that is not above the running one waits for it", () => {
        const sc = scene();
        const hog = sc.run(mkThread(1, ThreadState.RUNNING, 15));       // TIME_CRITICAL
        const h = sc.s.createEvent(false, false);
        const waiter = sc.waiting(mkThread(2, ThreadState.READY, 0), [h]);
        sc.any.switchRequested = false;
        sc.s.setEvent(h);
        expect(sc.cur(waiter)).toBe(NORMAL + 3);
        expect(sc.any.switchRequested).toBe(false);
        sc.tick();
        expect(hog.state).toBe(ThreadState.RUNNING);
        expect(sc.s.dispatchStats.preemptsRefused).toBe(1);
    });

    test("a timed-out wait carries no boost", () => {
        const sc = scene();
        sc.run(mkThread(1, ThreadState.RUNNING, 0));
        const h = sc.s.createEvent(false, false);
        const waiter = sc.waiting(mkThread(2, ThreadState.READY, 0), [h]);
        sc.any.wakeThread(waiter, WAIT_TIMEOUT);
        expect(sc.cur(waiter)).toBe(NORMAL);
        expect(sc.any.switchRequested).toBe(false);    // equal priority: no preemption
    });

    test("a window-message wake gets the GUI boost", () => {
        const sc = scene();
        sc.run(mkThread(1, ThreadState.RUNNING, 0));
        const waiter = sc.waiting(mkThread(2, ThreadState.READY, 0), [], WaitReason.MESSAGE);
        sc.any.wakeThread(waiter, 1);
        expect(sc.cur(waiter)).toBe(NORMAL + GUI_WAKE_INCREMENT + FOREGROUND_PRIORITY_SEPARATION);
    });

    test("boosts stop at 15 and never touch the real-time range", () => {
        const sc = scene();
        sc.run(mkThread(1, ThreadState.RUNNING, 0));
        const h = sc.s.createEvent(true, false);
        const highest = sc.waiting(mkThread(2, ThreadState.READY, 2), [h]);
        const critical = sc.waiting(mkThread(3, ThreadState.READY, 15), [h]);
        sc.s.setEvent(h);
        expect(sc.cur(highest)).toBe(10 + 3);
        expect(sc.cur(critical)).toBe(15);
        sc.s.setProcessPriorityClass(0x80);            // HIGH_PRIORITY_CLASS: 13 + 3 caps at 15
        sc.s.resetEvent(h);
        const high = sc.waiting(mkThread(5, ThreadState.READY, 0), [h]);
        sc.s.setEvent(h);
        expect(sc.cur(high)).toBe(15);
        sc.s.setProcessPriorityClass(0x100);           // REALTIME_PRIORITY_CLASS
        sc.s.resetEvent(h);
        const rt = sc.waiting(mkThread(4, ThreadState.READY, 0), [h]);
        sc.s.setEvent(h);
        expect(sc.cur(rt)).toBe(24);
    });
});

describe("scheduler/NT dispatch — a wait boost alone does not take the CPU item by item", () => {
    const SHARE = QUANTUM * WAKE_PREEMPT_QUANTUM_SHARE;
    /** A producer that has just been switched in, and a consumer waiting on the event it signals. */
    function pair(consumerPriority = 0) {
        const sc = scene();
        sc.any.process.v86 = { cpu: sc.cpu };
        const producer = sc.run(mkThread(1, ThreadState.RUNNING, 0));
        sc.any.stintStartInsn = T0;
        const h = sc.s.createEvent(false, false);
        const consumer = sc.waiting(mkThread(2, ThreadState.READY, consumerPriority), [h]);
        sc.any.switchRequested = false;
        const signal = () => { sc.s.setEvent(h); sc.s.onThunkBoundary(sc.cpu, ThunkBoundaryKind.THUNK_STUB, 0); };
        return { ...sc, producer, consumer, signal };
    }

    test("the producer keeps the CPU until it has used its share, then the consumer runs", () => {
        const sc = pair();
        sc.signal();
        expect(sc.consumer.state).toBe(ThreadState.READY);
        expect(sc.producer.state).toBe(ThreadState.RUNNING);
        expect(sc.s.dispatchStats.preemptsDeferred).toBe(1);
        sc.cpu.instruction_counter[0] = T0 + SHARE / 2;
        sc.tick();
        expect(sc.producer.state).toBe(ThreadState.RUNNING);
        sc.cpu.instruction_counter[0] = T0 + SHARE;
        sc.tick();
        expect(sc.consumer.state).toBe(ThreadState.RUNNING);
    });

    test("calls count towards the share", () => {
        const sc = pair();
        sc.signal();
        for (let i = 0; i < SHARE / SYSCALL_QUANTUM_CHARGE_INSNS && sc.producer.state === ThreadState.RUNNING; i++)
            sc.s.onThunkBoundary(sc.cpu, ThunkBoundaryKind.THUNK_STUB, 0);
        expect(sc.consumer.state).toBe(ThreadState.RUNNING);
    });

    test("a consumer of higher base priority runs at once", () => {
        const sc = pair(2);
        sc.signal();
        expect(sc.consumer.state).toBe(ThreadState.RUNNING);
        expect(sc.s.dispatchStats.preemptsDeferred).toBe(0);
    });

    test("the running slice is shortened so that a thread making no calls gives way in time", () => {
        const sc = pair();
        const caps: number[] = [];
        Object.assign(sc.cpu, { capRunningSlice: (ms: number) => caps.push(ms) });
        sc.signal();
        expect(caps).toEqual([DEFAULT_SCHEDULER_CONFIG.minQuantumMs * WAKE_PREEMPT_QUANTUM_SHARE]);
    });

    test("a producer that blocks lets the consumer in without waiting", () => {
        const sc = pair();
        sc.signal();
        sc.any.blockThread(sc.producer, WaitReason.SINGLE_OBJECT, [sc.s.createEvent(false, false)], false, null, false, 0,
            sc.any.saveCurrentThreadContext(sc.cpu));
        sc.any.performSwitch(sc.cpu, ThunkBoundaryKind.THUNK_STUB, 0);
        expect(sc.consumer.state).toBe(ThreadState.RUNNING);
        expect(sc.any.wakePreemptPending).toBe(false);
    });
});

describe("scheduler — the WASM Sleep(0) handler is told when a peer is ready", () => {
    test("every change of the ready queue publishes the flag", () => {
        const published: boolean[] = [];
        const original = hypercallDataManager.updateRunnablePeersFlag;
        hypercallDataManager.updateRunnablePeersFlag = ready => { published.push(ready); };
        try {
            const sc = scene();
            sc.run(mkThread(1, ThreadState.RUNNING, 0));
            const h = sc.s.createEvent(false, false);
            const waiter = sc.waiting(mkThread(2, ThreadState.READY, 0), [h]);
            sc.s.setEvent(h);
            expect(published.at(-1)).toBe(true);
            sc.s.suspendThread(waiter.handle);
            expect(published.at(-1)).toBe(false);
            sc.s.resumeThread(waiter.handle);
            expect(published.at(-1)).toBe(true);
            sc.s.reset();
            expect(published.at(-1)).toBe(false);
        } finally {
            hypercallDataManager.updateRunnablePeersFlag = original;
        }
    });
});

describe("scheduler/NT dispatch — voluntary yields", () => {
    test("Sleep(0) yields only to a ready thread of equal or higher priority", () => {
        const sc = scene();
        const t = sc.run(mkThread(1, ThreadState.RUNNING, 2));
        sc.ready(mkThread(2, ThreadState.READY, 0));
        expect(sc.s.sleepWithContext(0, 0x401000, 0x290000, { ecx: 0, edx: 0, ebx: 0, ebp: 0, esi: 0, edi: 0, eflags: 0x202 })).toBe(0);
        expect(t.state).toBe(ThreadState.RUNNING);
        sc.ready(mkThread(3, ThreadState.READY, 2));
        sc.s.sleepWithContext(0, 0x401000, 0x290000, { ecx: 0, edx: 0, ebx: 0, ebp: 0, esi: 0, edi: 0, eflags: 0x202 });
        expect(t.state).toBe(ThreadState.READY);
    });

    test("SwitchToThread yields to a ready thread of any priority", () => {
        const sc = scene();
        const t = sc.run(mkThread(1, ThreadState.RUNNING, 2));
        const low = sc.ready(mkThread(2, ThreadState.READY, -2));
        sc.s.requestSwitchAny();
        sc.tick();
        expect(low.state).toBe(ThreadState.RUNNING);
        expect(t.state).toBe(ThreadState.READY);
    });
});
