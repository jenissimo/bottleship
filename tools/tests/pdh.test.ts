import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { pdhModule } from "../../src/worker/api/pdh.api";
import { GUEST_COMPUTER_NAME } from "../../src/worker/core/guest-identity";
import { guestProcessorCount } from "../../src/worker/core/guest-cpu-identity";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { TimeService } from "../../src/worker/runtime/time";
import { decodeValue, encodeValue, type SaveValue } from "../../src/worker/savestate/value-codec";
import { getVirtualProcessManager } from "../../src/worker/modules/kernel32/process/virtual-process-manager";
import { Pdh, PDH_FIELDS } from "../../src/worker/modules/pdh";

const NO_MACHINE = 0x800007d0, NO_INSTANCE = 0x800007d1, MORE_DATA = 0x800007d2, NO_DATA = 0x800007d5;
const NO_OBJECT = 0xc0000bb8, NO_COUNTER = 0xc0000bb9, CSTATUS_INVALID_DATA = 0xc0000bba;
const INVALID_HANDLE = 0xc0000bbc, INVALID_ARGUMENT = 0xc0000bbd, BAD_COUNTERNAME = 0xc0000bc0;
const INVALID_DATA = 0xc0000bc6, FILE_NOT_FOUND = 0xc0000bd1, STRING_NOT_FOUND = 0xc0000bd4;
const LONG = 0x100, DOUBLE = 0x200, LARGE = 0x400;

const mem = new Uint8Array(0x10000);
const view = new DataView(mem.buffer);
const TEXT = 0x1000, OUT = 0x2000, TYPE = 0x2100, VALUE = 0x2200;

const system = System.getInstance();
const time = TimeService.getInstance();
const before = { scheduler: system.scheduler, process: system.process, executableName: system.executableName };
const cpuMs: Record<number, number> = {};
const clock = { ms: 0 };

/** Lets `elapsed` ms pass, of which the guest's threads ran for `busy` ms. */
function pass(elapsed: number, busy: number): void {
    clock.ms += elapsed;
    cpuMs[1]! += busy;
    time.setManualTime(clock.ms, 1_600_000_000_000 + clock.ms);
}

let pdh: Pdh;
const call = (name: string, ...args: number[]) =>
    ((pdh.exports[name] as (ctx: never, mem: Uint8Array, args: number[]) => number)({} as never, mem, args)) >>> 0;
const text = (value: string, wide = false) => {
    for (const [i, c] of [...`${value}\0`].entries()) {
        if (wide) view.setUint16(TEXT + i * 2, c.charCodeAt(0), true);
        else mem[TEXT + i] = c.charCodeAt(0);
    }
    return TEXT;
};
const openQuery = () => { expect(call("PdhOpenQueryA", 0, 0, OUT)).toBe(0); return view.getUint32(OUT, true); };
const addCounter = (query: number, path: string) => {
    expect(call("PdhAddCounterA", query, text(path), 0, OUT)).toBe(0);
    return view.getUint32(OUT, true);
};
const format = (counter: number, flags: number) => call("PdhGetFormattedCounterValue", counter, flags, TYPE, VALUE);

beforeEach(() => {
    mem.fill(0xcc);
    Mem.bind(() => mem);
    cpuMs[1] = 0;
    pass(1000, 0);
    getVirtualProcessManager().reset();
    system.executableName = "Guest.exe";
    system.scheduler = {
        getThreadCpuMs: () => ({ ...cpuMs }),
        getAllThreadInfo: () => [1, 2, 3].map((id) => ({ id, priority: 8 })),
        getThreadSummary: () => ({ ready: 2 }),
    } as never;
    system.process = {
        getCurrentMemory: () => ({ length: 512 * 1024 * 1024 }),
        memory: { getMetrics: () => ({ currentBytes: 5_000_000 }) },
    } as never;
    pdh = new Pdh();
    pdh.initialize({} as never);
});

afterAll(() => {
    Object.assign(system, before);
    // The manual clock runs ahead of the worker; a later test must not be held at its last value.
    time.resetForGameSwitch();
});

describe("PDH queries", () => {
    test("a query needs its out pointer, and there are no performance logs to open", () => {
        expect(call("PdhOpenQueryA", 0, 0, 0)).toBe(INVALID_ARGUMENT);
        expect(call("PdhOpenQueryW", text("a.blg", true), 0, OUT)).toBe(FILE_NOT_FOUND);
        expect(view.getUint32(OUT, true)).toBe(0xcccccccc);
    });

    test("closing a query closes its counters and leaves those of another query", () => {
        const first = openQuery(), second = openQuery();
        const a = addCounter(first, "\\System\\Threads"), b = addCounter(second, "\\System\\Threads");
        expect(call("PdhCollectQueryData", second)).toBe(0);
        expect(call("PdhCloseQuery", first)).toBe(0);
        expect(call("PdhCloseQuery", first)).toBe(INVALID_HANDLE);
        expect(format(a, LONG)).toBe(INVALID_HANDLE);
        expect(format(b, LONG)).toBe(0);
        expect(call("PdhRemoveCounter", b)).toBe(0);
        expect(call("PdhRemoveCounter", b)).toBe(INVALID_HANDLE);
        expect(call("PdhCollectQueryData", b)).toBe(INVALID_HANDLE);
        expect(call("PdhCollectQueryData", second)).toBe(NO_DATA);
    });

    test.each([
        ["", INVALID_ARGUMENT],
        ["\\System\\No Such Counter", NO_COUNTER],
        ["\\No Such Object\\Threads", NO_OBJECT],
        ["\\Processor(0\\% Processor Time", NO_OBJECT],
        ["System\\Threads", BAD_COUNTERNAME],
        ["\\System", BAD_COUNTERNAME],
        ["\\Processor\\% Processor Time", BAD_COUNTERNAME],
        ["\\\\another\\System\\Threads", NO_MACHINE],
    ])("path %p is refused with its status", (path, status) => {
        const query = openQuery();
        expect(call("PdhAddCounterA", query, text(path), 0, OUT)).toBe(status);
        expect(view.getUint32(OUT, true)).toBe(0);
        expect(call("PdhAddCounterW", query, text(path, true), 0, OUT)).toBe(status);
        expect(call("PdhValidatePathA", text(path))).toBe(status);
    });

    test("pointers are checked before the query handle", () => {
        expect(call("PdhAddCounterA", 0, 0, 0, OUT)).toBe(INVALID_ARGUMENT);
        expect(call("PdhAddCounterA", 0, text("\\System\\Threads"), 0, 0)).toBe(INVALID_ARGUMENT);
        expect(call("PdhAddCounterA", 0, text("\\System\\Threads"), 0, OUT)).toBe(INVALID_HANDLE);
    });

    test("a missing instance can be added, but has no data", () => {
        const query = openQuery();
        const counter = addCounter(query, "\\Process(nobody)\\Thread Count");
        expect(call("PdhValidatePathA", text("\\Process(nobody)\\Thread Count"))).toBe(NO_INSTANCE);
        expect(call("PdhCollectQueryData", query)).toBe(NO_DATA);
        expect(format(counter, LONG)).toBe(INVALID_DATA);
        expect(view.getUint32(VALUE, true)).toBe(NO_INSTANCE);
        expect(call("PdhGetRawCounterValue", counter, TYPE, VALUE)).toBe(0);
        expect(view.getUint32(VALUE, true)).toBe(NO_INSTANCE);
    });
});

describe("PDH values", () => {
    test("PDH_FMT_COUNTERVALUE is 16 bytes with the value at +8", () => {
        const query = openQuery();
        const counter = addCounter(query, `\\\\${GUEST_COMPUTER_NAME}\\process(GUEST)\\thread count`);
        expect(format(counter, LONG)).toBe(INVALID_DATA);
        expect(view.getUint32(VALUE, true)).toBe(CSTATUS_INVALID_DATA);
        expect(call("PdhCollectQueryData", query)).toBe(0);
        expect(format(counter, LONG)).toBe(0);
        expect(Array.from(mem.subarray(VALUE, VALUE + 17))).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0xcc]);
        expect(view.getUint32(TYPE, true)).toBe(0x10000);
        expect(format(counter, DOUBLE)).toBe(0);
        expect(view.getFloat64(VALUE + 8, true)).toBe(3);
        expect(format(counter, LARGE | 0x2000)).toBe(0);
        expect(view.getBigInt64(VALUE + 8, true)).toBe(3000n);
    });

    test("exactly one value format is accepted", () => {
        const query = openQuery(), counter = addCounter(query, "\\System\\Threads");
        call("PdhCollectQueryData", query);
        for (const flags of [0, 0x10, 0x20, LONG | DOUBLE, LONG | 0x4000]) expect(format(counter, flags)).toBe(INVALID_ARGUMENT);
        expect(call("PdhGetFormattedCounterValue", counter, LONG, 0, 0)).toBe(INVALID_ARGUMENT);
        expect(call("PdhGetFormattedCounterValue", counter, LONG, 0, VALUE)).toBe(0);
        expect(format(0, LONG)).toBe(INVALID_HANDLE);
    });

    test("processor load needs two samples and is the share of time the guest ran", () => {
        const query = openQuery();
        const total = addCounter(query, "\\Processor(_Total)\\% Processor Time");
        const idle = addCounter(query, "\\Processor(0)\\% Idle Time");
        expect(call("PdhCollectQueryData", query)).toBe(0);
        expect(format(total, DOUBLE)).toBe(INVALID_DATA);
        expect(view.getUint32(VALUE, true)).toBe(CSTATUS_INVALID_DATA);
        expect(view.getUint32(TYPE, true)).toBe(0x21510500);
        pass(1000, 250 * guestProcessorCount());
        expect(call("PdhCollectQueryData", query)).toBe(0);
        expect(format(total, DOUBLE)).toBe(0);
        expect(view.getFloat64(VALUE + 8, true)).toBeCloseTo(25, 3);
        expect(format(idle, DOUBLE)).toBe(0);
        expect(view.getFloat64(VALUE + 8, true)).toBeCloseTo(75, 3);
    });

    test("a process load above 100 % is capped unless the caller asks for all of it", () => {
        const query = openQuery(), counter = addCounter(query, "\\Process(Guest)\\% Processor Time");
        call("PdhCollectQueryData", query);
        pass(1000, 1500);
        call("PdhCollectQueryData", query);
        expect(format(counter, DOUBLE)).toBe(0);
        expect(view.getFloat64(VALUE + 8, true)).toBe(100);
        expect(format(counter, DOUBLE | 0x8000)).toBe(0);
        expect(view.getFloat64(VALUE + 8, true)).toBeCloseTo(150, 3);
    });

    test("memory counters agree with GlobalMemoryStatus, and LONG saturates", () => {
        const query = openQuery();
        const megabytes = addCounter(query, "\\Memory\\Available MBytes");
        const used = addCounter(query, "\\Memory\\% Committed Bytes In Use");
        const limit = addCounter(query, "\\Memory\\Commit Limit");
        call("PdhCollectQueryData", query);
        format(megabytes, LONG);
        expect(view.getInt32(VALUE + 8, true)).toBe(384);
        format(used, DOUBLE);
        expect(view.getFloat64(VALUE + 8, true)).toBe(25);
        expect(call("PdhSetCounterScaleFactor", limit, 8)).toBe(INVALID_ARGUMENT);
        expect(call("PdhSetCounterScaleFactor", limit, 2)).toBe(0);
        format(limit, LONG);
        expect(view.getInt32(VALUE + 8, true)).toBe(0x7fffffff);
        format(limit, LARGE | 0x1000);
        expect(view.getBigInt64(VALUE + 8, true)).toBe(536870912n);
    });

    test("PDH_RAW_COUNTER is 40 bytes: status, time stamp, two values and a multi count", () => {
        const query = openQuery(), counter = addCounter(query, "\\System\\System Up Time");
        call("PdhCollectQueryData", query);
        expect(call("PdhGetRawCounterValue", counter, TYPE, VALUE)).toBe(0);
        expect(view.getUint32(TYPE, true)).toBe(0x30240500);
        const seconds = Number(view.getBigInt64(VALUE + 24, true) - view.getBigInt64(VALUE + 16, true)) / 1e7;
        expect(seconds).toBeCloseTo(time.guestTickMs() / 1000, 3);
        const local = Number(view.getBigInt64(VALUE + 24, true) - view.getBigInt64(VALUE + 4, true)) / 6e8;
        expect(local).toBeCloseTo(new Date().getTimezoneOffset(), 3);
        expect(view.getUint32(VALUE + 32, true)).toBe(1);
        expect(mem[VALUE + 40]).toBe(0xcc);
    });
});

describe("PDH names and state", () => {
    test("a name lookup reports the size it needs", () => {
        view.setUint32(TYPE, 5, true);
        expect(call("PdhLookupPerfNameByIndexA", 0, 238, OUT, TYPE)).toBe(MORE_DATA);
        expect(view.getUint32(TYPE, true)).toBe(10);
        expect(mem[OUT]).toBe(0xcc);
        expect(call("PdhLookupPerfNameByIndexW", 0, 238, OUT, TYPE)).toBe(0);
        expect(new TextDecoder("utf-16le").decode(mem.subarray(OUT, OUT + 20))).toBe("Processor\0");
        expect(call("PdhLookupPerfNameByIndexA", 0, 0, OUT, TYPE)).toBe(INVALID_ARGUMENT);
        expect(call("PdhLookupPerfIndexByNameA", 0, text("% Processor Time"), OUT)).toBe(0);
        expect(view.getUint32(OUT, true)).toBe(6);
        expect(call("PdhLookupPerfIndexByNameW", 0, text("no such name", true), OUT)).toBe(STRING_NOT_FOUND);
    });

    test("a restored module continues with the same handles and samples", () => {
        expect(Object.keys(pdh).sort()).toEqual(Object.keys(PDH_FIELDS).sort());
        const query = openQuery(), counter = addCounter(query, "\\Processor(_Total)\\% Processor Time");
        call("PdhCollectQueryData", query);
        const saved = decodeValue(encodeValue(pdh.captureSavestate() as unknown as SaveValue));
        pdh.reset();
        expect(call("PdhCollectQueryData", query)).toBe(INVALID_HANDLE);
        pdh.restoreSavestate(saved as never);
        pass(1000, 500 * guestProcessorCount());
        expect(call("PdhCollectQueryData", query)).toBe(0);
        expect(format(counter, LONG)).toBe(0);
        expect(view.getInt32(VALUE + 8, true)).toBeOneOf([49, 50]);
        expect(openQuery()).toBeGreaterThan(counter);
    });

    test("every declared export has a handler", () => {
        expect(pdhModule.functions.map((f) => f.name).sort()).toEqual(Object.keys(pdh.exports).sort());
    });
});