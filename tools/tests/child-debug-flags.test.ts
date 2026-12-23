/**
 * A child process boots with the debug flags its parent applied (ChildBoot.debugFlags): the
 * host replays its own copy only once the child takes the screen, after the guest started.
 */
import { afterEach, expect, test } from "bun:test";
import { appliedWorkerFlags, noteAppliedWorkerFlag } from "../../src/worker/harness/cmds/dbg";

const g = globalThis as Record<string, unknown>;
afterEach(() => {
    for (const k of ["__childFlagA", "__childFlagB", "__childFlagFn"]) delete g[k];
    (g.__appliedWorkerFlags as Set<string> | undefined)?.clear();
});

test("the applied flags travel with their values; what postMessage cannot carry stays behind", () => {
    g.__childFlagA = true;
    g.__childFlagB = { depth: 2 };
    g.__childFlagFn = () => 0;
    noteAppliedWorkerFlag("__childFlagA");
    noteAppliedWorkerFlag("__childFlagB");
    noteAppliedWorkerFlag("__childFlagFn");
    g.__notAFlag = 1;                       // a same-shaped global nobody applied
    const flags = appliedWorkerFlags();
    expect(flags).toEqual({ __childFlagA: true, __childFlagB: { depth: 2 } });
    expect(() => structuredClone(flags)).not.toThrow();
    delete g.__notAFlag;
});
