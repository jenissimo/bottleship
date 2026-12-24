import { beforeEach, describe, expect, test } from "bun:test";
import { faultrepModule } from "../../src/worker/api/faultrep.api";
import { powrprofModule } from "../../src/worker/api/powrprof.api";
import { shlwapiModule } from "../../src/worker/api/shlwapi.api";
import { GUEST_CPU_MHZ, GUEST_NUMBER_OF_PROCESSORS } from "../../src/worker/core/guest-cpu-identity";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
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
        const size = GUEST_NUMBER_OF_PROCESSORS * 24;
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
