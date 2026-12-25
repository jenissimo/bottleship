/** What the affinity functions answer, with one processor and with two. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setGuestProcessorCount } from "../../src/worker/core/guest-cpu-identity";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { Scheduler } from "../../src/worker/core/scheduler/scheduler";
import { ThreadState, type Thread } from "../../src/worker/core/scheduler/types";
import { System } from "../../src/worker/core/system";
import { exports as processApi } from "../../src/worker/modules/kernel32/process/process";
import { exports as vistaSystem } from "../../src/worker/modules/kernel32/process/vista-system";
import { exports as vistaRuntime } from "../../src/worker/modules/kernel32/vista-runtime";

const PROCESS = 0xffffffff, THREAD = 0xfffffffe, OUT = 0x1000, GROUP = 0x1100;
const INVALID_HANDLE = 6, INVALID_PARAMETER = 87;
const mem = new Uint8Array(0x10000), view = new DataView(mem.buffer);
const system = System.getInstance() as any, savedScheduler = system.scheduler, savedProcess = system.process;
let scheduler: any, other: number;

function addThread(id: number, state: ThreadState): number {
    const handle = SystemResourceProvider.getInstance().registerKernelObject({ kind: "thread", threadId: id });
    scheduler.threads.set(id, { id, handle, state, context: null, stackBase: 0, stackSize: 0, stackTop: 0, startAddress: 0, parameter: 0,
        waitInfo: null, exitCode: null, tlsValues: new Map(), lastError: 0, suspendCount: 0, priority: 0, lastSwitchTime: 0,
        lastSwitchInsn: 0, tebAddress: 0, kernelPinCount: 0, apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0 } satisfies Thread);
    return handle;
}
const call = (name: string, ...args: number[]): number => {
    const result = (processApi[name] ?? vistaSystem[name] ?? vistaRuntime[name])!(null as never, mem, args as never);
    return typeof result === "number" ? result : (result as { value: number }).value;
};
const processMask = () => (call("GetProcessAffinityMask", PROCESS, OUT, OUT + 4), [view.getUint32(OUT, true), view.getUint32(OUT + 4, true)]);
const lastError = () => scheduler.threads.get(1).lastError;

beforeEach(() => {
    Mem.bind(() => mem);
    system.process = { getCurrentMemory: () => mem, getModule: () => undefined };
    scheduler = system.scheduler = new Scheduler();
    addThread(1, ThreadState.RUNNING);
    other = addThread(2, ThreadState.READY);
    scheduler.currentThreadId = 1;
});
afterEach(() => {
    setGuestProcessorCount(1);
    system.scheduler = savedScheduler;
    system.process = savedProcess;
});

describe("with two processors", () => {
    beforeEach(() => setGuestProcessorCount(2));

    test("the process's mask is what was set, for each of its threads as well", () => {
        expect(processMask()).toEqual([3, 3]);
        expect(call("SetThreadAffinityMask", other, 2)).toBe(3);
        expect(call("SetProcessAffinityMask", PROCESS, 1)).toBe(1);
        expect(processMask()).toEqual([1, 3]);
        expect(call("SetThreadAffinityMask", other, 1)).toBe(1);
    });

    test("a thread's mask is the previous answer of the next call, and may not leave the process's", () => {
        expect([call("SetThreadAffinityMask", THREAD, 1), call("SetThreadAffinityMask", THREAD, 3)]).toEqual([3, 1]);
        call("SetProcessAffinityMask", PROCESS, 2);
        expect([call("SetThreadAffinityMask", THREAD, 1), lastError()]).toEqual([0, INVALID_PARAMETER]);
        expect(call("SetThreadAffinityMask", THREAD, 2)).toBe(2);
    });

    test("a mask of no processor or of a third one is refused", () => {
        for (const mask of [0, 4, 7]) {
            expect([call("SetProcessAffinityMask", PROCESS, mask), lastError()]).toEqual([0, INVALID_PARAMETER]);
            expect(call("SetThreadAffinityMask", THREAD, mask)).toBe(0);
        }
        expect(processMask()).toEqual([3, 3]);
    });

    test("an unknown handle is refused", () => {
        expect([call("SetProcessAffinityMask", 0x7ff0, 1), lastError()]).toEqual([0, INVALID_HANDLE]);
        expect([call("SetThreadAffinityMask", 0x7ff0, 1), lastError()]).toEqual([0, INVALID_HANDLE]);
    });

    test("a bound thread finds itself on its processor", () => {
        expect(call("GetCurrentProcessorNumber")).toBe(0);
        call("SetThreadAffinityMask", THREAD, 2);
        expect(call("GetCurrentProcessorNumber")).toBe(1);
    });

    test("each processor is a core with first-level caches of its own", () => {
        const LENGTH = 0x2000, BUFFER = 0x2100, CORE = 0, NUMA = 1, CACHE = 2, PACKAGE = 3;
        view.setUint32(LENGTH, 0x1000, true);
        expect(call("GetLogicalProcessorInformation", BUFFER, LENGTH)).toBe(1);
        const entries = Array.from({ length: view.getUint32(LENGTH, true) / 24 }, (_, i) => BUFFER + 24 * i)
            .map(at => [view.getUint32(at + 4, true), view.getUint32(at, true), view.getUint32(at + 12, true)]);
        const expected = [
            [CORE, 1, 0], [CACHE, 1, 32768], [CACHE, 1, 32768], [CORE, 2, 0], [CACHE, 2, 32768], [CACHE, 2, 32768],
            [CACHE, 3, 4 << 20], [PACKAGE, 3, 0], [NUMA, 3, 0],
        ];
        expect(entries).toEqual(expected);

        view.setUint32(LENGTH, 0x1000, true);
        expect(call("GetLogicalProcessorInformationEx", 0xffff, BUFFER, LENGTH)).toBe(1);
        const records: number[][] = [];
        for (let at = BUFFER; at < BUFFER + view.getUint32(LENGTH, true); at += view.getUint32(at + 4, true)) {
            const kind = view.getUint32(at, true), cache = kind === CACHE;
            if (kind <= PACKAGE) records.push([kind, view.getUint32(at + (cache ? 40 : 32), true), cache ? view.getUint32(at + 12, true) : 0]);
        }
        expect(records).toEqual(expected);
    });

    test("SetThreadGroupAffinity is about the same mask", () => {
        mem.fill(0, GROUP, GROUP + 0x40);
        view.setUint32(GROUP, 2, true);
        expect(call("SetThreadGroupAffinity", other, GROUP, GROUP + 16)).toBe(1);
        expect(view.getUint32(GROUP + 16, true)).toBe(3);
        expect(call("SetThreadAffinityMask", other, 3)).toBe(2);
    });
});

test("with one processor there is only its mask", () => {
    expect(processMask()).toEqual([1, 1]);
    expect([call("SetProcessAffinityMask", PROCESS, 1), call("SetThreadAffinityMask", THREAD, 1)]).toEqual([1, 1]);
    expect([call("SetThreadAffinityMask", THREAD, 2), lastError()]).toEqual([0, INVALID_PARAMETER]);
    expect(call("GetCurrentProcessorNumber")).toBe(0);
});
