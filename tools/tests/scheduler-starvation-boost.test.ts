/**
 * NT anti-starvation boost. Dispatch is by priority, so a thread that never blocks starves
 * every lower-priority READY thread; on NT the balance-set manager bounds that by raising a
 * thread READY for ~4 s to priority 15 for two quanta. Without it a THREAD_PRIORITY_HIGHEST
 * worker spinning on a failed wait keeps the normal-priority main thread off the CPU for
 * good — whenever its peers' wakes keep resetting its quantum.
 */
import { describe, expect, test } from "bun:test";
import {
    Scheduler, STARVATION_READY_MS, STARVATION_SCAN_PERIOD_MS, STARVATION_BOOST_PRIORITY,
    STARVATION_BOOST_QUANTA, STARVATION_BOOST_COUNT,
} from "../../src/worker/core/scheduler/scheduler";
import { ThreadState, DEFAULT_SCHEDULER_CONFIG, type Thread, type V86Cpu } from "../../src/worker/core/scheduler/types";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { createInitialContext } from "../../src/worker/core/scheduler/scheduler-context";
import { TARGET_INSN_PER_MS } from "../../src/worker/core/scheduler/timing";
import { Mem } from "../../src/worker/core/memory/mem-accessor";

const QUANTUM = DEFAULT_SCHEDULER_CONFIG.minQuantumMs * TARGET_INSN_PER_MS;
const T0_INSN = 1_000_000;

function fakeCpu(insn = T0_INSN): V86Cpu {
    const instruction_counter = new Int32Array(1);
    instruction_counter[0] = insn;
    const instruction_pointer = new Int32Array(1);
    instruction_pointer[0] = 0x00401000;
    return {
        reg32: new Int32Array(8), instruction_pointer, flags: new Int32Array(1), sreg: new Int16Array(8),
        segment_offsets: new Int32Array(8), instruction_counter, is_jumping: false,
    } as unknown as V86Cpu;
}

function mkThread(id: number, state: ThreadState, priority: number): Thread {
    return {
        id, handle: SystemResourceProvider.getInstance().registerKernelObject({ kind: "thread", threadId: id }),
        state, context: state === ThreadState.RUNNING ? null : createInitialContext(0x00402000 + id * 0x10, 0x00290000 - id * 0x1000),
        stackBase: 0x00200000, stackSize: 0x00100000, stackTop: 0x00300000, startAddress: 0x00401000, parameter: 0,
        waitInfo: null, exitCode: null, tlsValues: new Map(), lastError: 0, suspendCount: 0, priority,
        lastSwitchTime: 0, lastSwitchInsn: T0_INSN, tebAddress: 0x00050000 + id * 0x1000, kernelPinCount: 0,
        apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0,
    };
}

/** A scheduler on a virtual clock the test drives, with a CPU-bound HIGHEST hog on the CPU
 *  and the normal-priority main thread READY since t=0. */
function starvedScene() {
    const guest = new Uint8Array(0x100000);
    Mem.bind(() => guest);
    const s = new Scheduler();
    const any = s as any;
    let virtualMs = 0;
    any.timeService = {
        nowMs: () => virtualMs, isVirtualTimeActive: () => true, advanceVirtualTime: () => {}, timerResolutionMs: 15.625,
    };
    any.process = { id: 1, getModule: () => undefined, getCurrentMemory: () => new Uint8Array(0x100) };
    any.lastDeadlockCheckMs = Number.MAX_SAFE_INTEGER;
    const hog = mkThread(5, ThreadState.RUNNING, 2);
    const main = mkThread(1, ThreadState.READY, 0);
    main.readySinceMs = 0;
    any.threads.set(hog.id, hog);
    any.threads.set(main.id, main);
    any.runQueue.push(main.id);
    any.currentThreadId = hog.id;
    const cpu = fakeCpu();
    return {
        s, any, hog, main, cpu,
        at(ms: number) { virtualMs = ms; },
        // The hog's quantum is restarted by every switch back to it; a tick inside one quantum.
        tick() { hog.lastSwitchInsn = cpu.instruction_counter[0] >>> 0; any.preemptAtTickBoundary(cpu); },
    };
}

describe("scheduler/anti-starvation boost", () => {
    test("a READY thread starved behind a higher-priority hog is boosted and dispatched after ~4 s", () => {
        const sc = starvedScene();
        for (let ms = 0; ms < STARVATION_READY_MS; ms += 250) {
            sc.at(ms);
            sc.tick();
            expect(sc.main.state).toBe(ThreadState.READY);
        }
        sc.at(STARVATION_READY_MS + STARVATION_SCAN_PERIOD_MS);
        sc.tick();
        expect(sc.main.state).toBe(ThreadState.RUNNING);
        expect(sc.any.currentThreadId).toBe(1);
        expect(sc.hog.state).toBe(ThreadState.READY);
        expect(sc.s.starvationStats.boosts).toBe(1);
        expect(sc.main.starvationBoostInsns).toBe(STARVATION_BOOST_QUANTA * QUANTUM);
    });

    test("the boost outranks the hog in dispatch, then decays after two quanta", () => {
        const sc = starvedScene();
        sc.at(STARVATION_READY_MS + STARVATION_SCAN_PERIOD_MS);
        sc.tick();
        expect(sc.main.state).toBe(ThreadState.RUNNING);

        // One quantum in: an unboosted thread would be preempted here, the boosted one is not.
        sc.cpu.instruction_counter[0] = (sc.main.lastSwitchInsn + QUANTUM + 1) | 0;
        sc.any.preemptAtTickBoundary(sc.cpu);
        expect(sc.main.state).toBe(ThreadState.RUNNING);

        sc.cpu.instruction_counter[0] = (sc.main.lastSwitchInsn + STARVATION_BOOST_QUANTA * QUANTUM) | 0;
        sc.any.preemptAtTickBoundary(sc.cpu);
        expect(sc.main.state).toBe(ThreadState.READY);
        expect(sc.hog.state).toBe(ThreadState.RUNNING);
        expect(sc.main.starvationBoostInsns).toBeUndefined();
        expect(sc.s.starvationStats.expired).toBe(1);
        expect(sc.main.readySinceMs).toBe(STARVATION_READY_MS + STARVATION_SCAN_PERIOD_MS);
    });

    test("a boosted thread preempted early keeps the rest of its boost and wins the next pick", () => {
        const sc = starvedScene();
        sc.at(STARVATION_READY_MS + STARVATION_SCAN_PERIOD_MS);
        sc.tick();
        sc.cpu.instruction_counter[0] = (sc.main.lastSwitchInsn + QUANTUM / 2) | 0;
        sc.s.requestSwitchAny();              // it yields half-way (SwitchToThread)
        sc.any.preemptAtTickBoundary(sc.cpu);
        expect(sc.main.state).toBe(ThreadState.READY);
        expect(sc.main.starvationBoostInsns).toBe(STARVATION_BOOST_QUANTA * QUANTUM - QUANTUM / 2);
        expect(sc.any.pickNextRunnable(5)?.id).toBe(1);
        sc.hog.state = ThreadState.READY;
        sc.any.runQueue.unshift(5);
        expect(sc.any.pickNextRunnable(99)?.id).toBe(1);   // 15 (boosted) beats HIGHEST
    });

    test("blocking gives the boost up", () => {
        const sc = starvedScene();
        sc.at(STARVATION_READY_MS + STARVATION_SCAN_PERIOD_MS);
        sc.tick();
        expect(sc.main.starvationBoostInsns).toBeGreaterThan(0);
        sc.any.setThreadState(sc.main, ThreadState.WAITING);
        expect(sc.main.starvationBoostInsns).toBeUndefined();
    });

    test("nothing is boosted before the thread has been READY for the threshold", () => {
        const sc = starvedScene();
        sc.main.readySinceMs = 2000;
        sc.at(2000 + STARVATION_READY_MS - 1);
        sc.tick();
        expect(sc.main.state).toBe(ThreadState.READY);
        expect(sc.s.starvationStats.boosts).toBe(0);
    });

    test("one pass boosts at most ten threads, and passes run once per second", () => {
        const sc = starvedScene();
        for (let id = 10; id < 30; id++) {
            const t = mkThread(id, ThreadState.READY, -1);
            t.readySinceMs = 0;
            sc.any.threads.set(id, t);
            sc.any.runQueue.push(id);
        }
        sc.at(STARVATION_READY_MS + STARVATION_SCAN_PERIOD_MS);
        sc.any.balanceSetScan();
        expect(sc.s.starvationStats.boosts).toBe(STARVATION_BOOST_COUNT);
        sc.at(STARVATION_READY_MS + STARVATION_SCAN_PERIOD_MS + STARVATION_SCAN_PERIOD_MS - 1);
        sc.any.balanceSetScan();
        expect(sc.s.starvationStats.boosts).toBe(STARVATION_BOOST_COUNT);
        expect(sc.s.starvationStats.scans).toBe(1);
    });

    test("a time-critical thread is already at the boost priority and is left alone", () => {
        const sc = starvedScene();
        sc.main.priority = STARVATION_BOOST_PRIORITY;
        sc.at(STARVATION_READY_MS + STARVATION_SCAN_PERIOD_MS);
        sc.any.balanceSetScan();
        expect(sc.main.starvationBoostInsns).toBeUndefined();
    });
});
