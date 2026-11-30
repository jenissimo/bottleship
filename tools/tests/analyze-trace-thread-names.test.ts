/**
 * Every worker is a "DedicatedWorker thread" in a Chrome trace; the harness's `bottleship.thread`
 * mark is what names which is the emulator and which the split render worker.
 */
import { expect, test } from "bun:test";
import { extractThreadNames } from "../analyze-trace";

test("a bottleship.thread mark labels its thread; unmarked threads keep their metadata name", () => {
    const events = [
        { ph: "M", name: "thread_name", pid: 1, tid: 10, args: { name: "DedicatedWorker thread" } },
        { ph: "M", name: "thread_name", pid: 1, tid: 11, args: { name: "DedicatedWorker thread" } },
        { ph: "M", name: "thread_name", pid: 1, tid: 12, args: { name: "DedicatedWorker thread" } },
        { ph: "R", name: "bottleship.thread", pid: 1, tid: 10, args: { data: { detail: "\"emulator\"" } } },
        { ph: "I", name: "bottleship.thread", pid: 1, tid: 11, args: { detail: "split-render" } },
    ];
    const names = extractThreadNames(events as never);
    expect(names.get("1:10")).toBe("DedicatedWorker thread [emulator]");
    expect(names.get("1:11")).toBe("DedicatedWorker thread [split-render]");
    expect(names.get("1:12")).toBe("DedicatedWorker thread");
});
