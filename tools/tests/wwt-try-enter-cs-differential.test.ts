import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { Scheduler } from "../../src/worker/core/scheduler/scheduler";
import { ThreadState, type Thread, type V86Cpu } from "../../src/worker/core/scheduler/types";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { exports as sync } from "../../src/worker/modules/kernel32/sync";

const CS = 0x3000;
let mem: Uint8Array;
let view: DataView;
let sched: Scheduler;

function thread(id: number): Thread {
    return {
        id, handle: SystemResourceProvider.getInstance().registerKernelObject({ kind: "thread", threadId: id }),
        state: ThreadState.RUNNING, context: null, stackBase: 0x00200000, stackSize: 0x00100000, stackTop: 0x00300000,
        startAddress: 0x00401000, parameter: 0, waitInfo: null, exitCode: null, tlsValues: new Map(), lastError: 0,
        suspendCount: 0, priority: 0, lastSwitchTime: 0, lastSwitchInsn: 0, tebAddress: 0, kernelPinCount: 0,
        apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0,
    };
}

let saved: { scheduler: unknown; process: unknown };
beforeAll(() => {
    const system = System.getInstance() as any;
    saved = { scheduler: system.scheduler, process: system.process };
});
afterAll(() => {
    (sched as any)?.threads.delete(1);
    const system = System.getInstance() as any;
    system.scheduler = saved.scheduler;
    system.process = saved.process;
});
beforeEach(() => {
    mem = new Uint8Array(0x10000);
    view = new DataView(mem.buffer);
    Mem.bind(() => mem);
    const system = System.getInstance() as any;
    // sync.ts caches the scheduler of the System instance, so reuse it rather than replacing it.
    system.scheduler ??= new Scheduler();
    sched = system.scheduler;
    (sched as any).threads.set(1, thread(1));
    (sched as any).currentThreadId = 1;
    system.process = { getCurrentMemory: () => mem, memory: { alloc: () => 0 },
        v86: { cpu: { reg32: new Int32Array(8), instruction_pointer: new Int32Array(1) } as unknown as V86Cpu } };
});

// The WWT hypercall kernel declines TryEnterCriticalSection for an owned section whose
// RecursionCount is not positive (see wwt-hypercall.test.ts), so the guest reaches this
// JS path. It must repair the count before counting the reentry.
for (const recursion of [0, -1]) {
    test(`TryEnterCriticalSection by the owner with RecursionCount ${recursion} uses the JS repair`, () => {
        view.setInt32(CS + 4, 0, true);
        view.setInt32(CS + 8, recursion, true);
        view.setUint32(CS + 12, 1, true);
        const r = (sync.TryEnterCriticalSection as any)({ esp: 0x1000 }, mem, [CS]);
        expect(typeof r === "number" ? r : r.value).toBe(1);
        expect(view.getUint32(CS + 12, true)).toBe(1);
        expect(view.getInt32(CS + 8, true)).toBe(2);
    });
}
