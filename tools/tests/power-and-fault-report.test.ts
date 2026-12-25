import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { faultrepModule } from "../../src/worker/api/faultrep.api";
import { powrprofModule } from "../../src/worker/api/powrprof.api";
import { shlwapiModule } from "../../src/worker/api/shlwapi.api";
import { GUEST_CPU_MHZ, guestProcessorCount } from "../../src/worker/core/guest-cpu-identity";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { Faultrep } from "../../src/worker/modules/faultrep";
import { Powrprof } from "../../src/worker/modules/powrprof";
import { Shlwapi } from "../../src/worker/modules/shlwapi";

const mem = new Uint8Array(0x10000);
const OUT = 0x2000;
const call = (module: { exports: Record<string, unknown> }, name: string, ...args: number[]) => {
    const result = (module.exports[name] as (ctx: never, mem: Uint8Array, args: number[]) => unknown)({} as never, mem, args);
    return typeof result === "object" ? (result as { value: number }).value : result;
};

beforeEach(() => {
    mem.fill(0xcc);
    Mem.bind(() => mem);
});

describe("POWRPROF", () => {
    const powrprof = new Powrprof();
    powrprof.initialize({} as never);

    test("ProcessorInformation fills one record per processor and nothing after it", () => {
        const size = guestProcessorCount() * 24;
        expect(call(powrprof, "CallNtPowerInformation", 11, 0, 0, OUT, size + 24)).toBe(0);
        const view = new DataView(mem.buffer, OUT);
        const record = Array.from({ length: 6 }, (_, i) => view.getUint32(i * 4, true));
        expect(record).toEqual([0, GUEST_CPU_MHZ, GUEST_CPU_MHZ, GUEST_CPU_MHZ, 0, 0]);
        expect(mem[OUT + size]).toBe(0xcc);
    });

    test("a short buffer, an input buffer and an unknown level fail without a write", () => {
        expect(call(powrprof, "CallNtPowerInformation", 11, 0, 0, OUT, 23)).toBe(0xc0000023);
        expect(call(powrprof, "CallNtPowerInformation", 11, OUT, 4, OUT, 24)).toBe(0xc000000d);
        expect(call(powrprof, "CallNtPowerInformation", 99, 0, 0, OUT, 64)).toBe(0xc000000d);
        expect(mem.subarray(OUT, OUT + 64).every((b) => b === 0xcc)).toBe(true);
    });

    test("GetPwrCapabilities and level 4 describe the same machine", () => {
        expect(call(powrprof, "GetPwrCapabilities", OUT)).toBe(1);
        const direct = mem.slice(OUT, OUT + 76);
        expect(call(powrprof, "CallNtPowerInformation", 4, 0, 0, OUT + 0x100, 76)).toBe(0);
        expect(mem.slice(OUT + 0x100, OUT + 0x100 + 76)).toEqual(direct);
        expect(direct[30]).toBe(0); // SystemBatteriesPresent
        expect(call(powrprof, "GetPwrCapabilities", 0)).toBe(0);
    });

    test("declares the stdcall ABI", () => {
        const args = (name: string) => powrprofModule.functions.find((f) => f.name === name)?.params.length;
        expect([args("CallNtPowerInformation"), args("GetPwrCapabilities")]).toEqual([5, 1]);
        expect(["GetActivePwrScheme", "SetActivePwrScheme", "ReadProcessorPwrScheme", "WriteProcessorPwrScheme"].map(args)).toEqual([1, 3, 2, 2]);
    });
});

describe("POWRPROF power schemes", () => {
    const powrprof = new Powrprof();
    powrprof.initialize({} as never);
    const system = System.getInstance();
    const oldScheduler = system.scheduler;
    let lastError = 0;
    beforeAll(() => { system.scheduler = { setLastError: (code: number) => { lastError = code; } } as never; });
    afterAll(() => { system.scheduler = oldScheduler; system.registry.reset(); });
    beforeEach(() => { lastError = 0; system.registry.reset(); });

    test("the active scheme is the one that can be read and set", () => {
        expect(call(powrprof, "GetActivePwrScheme", OUT)).toBe(1);
        const scheme = new DataView(mem.buffer).getUint32(OUT, true);
        expect(call(powrprof, "SetActivePwrScheme", scheme, 0, 0)).toBe(1);
        expect(call(powrprof, "ReadProcessorPwrScheme", scheme, OUT)).toBe(1);
        expect(lastError).toBe(0);
    });

    test("an unknown scheme and a missing buffer fail with the reason", () => {
        for (const [name, ...args] of [["SetActivePwrScheme", 7, 0, 0], ["ReadProcessorPwrScheme", 7, OUT], ["WriteProcessorPwrScheme", 7, OUT]] as const) {
            lastError = 0;
            expect(call(powrprof, name, ...args)).toBe(0);
            expect(lastError).toBe(2);
        }
        for (const [name, ...args] of [["GetActivePwrScheme", 0], ["ReadProcessorPwrScheme", 0, 0], ["WriteProcessorPwrScheme", 0, 0]] as const) {
            lastError = 0;
            expect(call(powrprof, name, ...args)).toBe(0);
            expect(lastError).toBe(87);
        }
        expect(mem[OUT]).toBe(0xcc);
    });

    test("MACHINE_PROCESSOR_POWER_POLICY holds a 76-byte policy for mains and one for battery", () => {
        expect(call(powrprof, "ReadProcessorPwrScheme", 0, OUT)).toBe(1);
        const view = new DataView(mem.buffer, OUT);
        expect(view.getUint32(0, true)).toBe(1);
        for (const [at, throttle] of [[4, 0], [80, 3]] as const) {
            expect(view.getUint32(at, true)).toBe(1);        // Revision
            expect(view.getUint8(at + 4)).toBe(throttle);    // DynamicThrottle
            expect(view.getUint32(at + 12, true)).toBe(1);   // PolicyCount
        }
        expect(mem[OUT + 155]).toBe(0);
        expect(mem[OUT + 156]).toBe(0xcc);
    });

    test("a written processor policy is read back", () => {
        call(powrprof, "ReadProcessorPwrScheme", 0, OUT);
        mem[OUT + 8] = 1;    // PO_THROTTLE_CONSTANT on mains
        mem[OUT + 155] = 0xab;
        const written = mem.slice(OUT, OUT + 156);
        expect(call(powrprof, "WriteProcessorPwrScheme", 0, OUT)).toBe(1);
        expect(call(powrprof, "ReadProcessorPwrScheme", 0, OUT + 0x100)).toBe(1);
        expect(mem.slice(OUT + 0x100, OUT + 0x100 + 156)).toEqual(written);
    });
});

describe("FAULTREP", () => {
    test("ReportFault answers that no reporting client could start", () => {
        const faultrep = new Faultrep();
        faultrep.initialize({} as never);
        const view = new DataView(mem.buffer);
        view.setUint32(OUT, OUT + 0x20, true);
        view.setUint32(OUT + 0x20, 0xc0000005, true);
        view.setUint32(OUT + 0x2c, 0x401000, true);
        expect(call(faultrep, "ReportFault", OUT, 0)).toBe(4);
        expect(call(faultrep, "ReportFault", 0, 0)).toBe(4);
        expect(faultrepModule.functions.find((f) => f.name === "ReportFault")?.params).toHaveLength(2);
    });
});

describe("SHLWAPI file names", () => {
    const shlwapi = new Shlwapi();
    shlwapi.initialize({} as never);
    const encode = (text: string, wide: boolean) => new Uint8Array(wide
        ? [...`${text}\0`].flatMap((c) => [c.charCodeAt(0) & 0xff, c.charCodeAt(0) >>> 8])
        : [...`${text}\0`].map((c) => c.charCodeAt(0)));

    test.each([
        ["c:\\path\\file", "file"],
        ["c:\\path1\\path2\\", "path2\\"],
        ["c:file.txt", "file.txt"],
        ["file", "file"],
        ["c:\\", "c:\\"],
        ["", ""],
    ])("%p -> %p", (path, name) => {
        for (const wide of [false, true]) {
            const suffix = wide ? "W" : "A";
            mem.set(encode(path, wide), OUT);
            const at = call(shlwapi, `PathFindFileName${suffix}`, OUT) as number;
            expect(at - OUT).toBe((path.length - name.length) * (wide ? 2 : 1));
            call(shlwapi, `PathStripPath${suffix}`, OUT);
            const expected = encode(name, wide);
            expect(mem.slice(OUT, OUT + expected.length)).toEqual(expected);
        }
        expect(shlwapiModule.functions.find((f) => f.name === "PathStripPathW")?.params).toHaveLength(1);
    });
});
