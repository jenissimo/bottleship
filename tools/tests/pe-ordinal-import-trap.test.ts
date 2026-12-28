import { afterEach, describe, expect, test } from "bun:test";
import { faultRecorder } from "../../src/worker/core/memory/fault-recorder";
import { stubRegistry } from "../../src/worker/core/diagnostics/stub-registry";
import { trapsUnknownImport } from "../../src/worker/core/pe-import-binding";
import { ThunkGenerator } from "../../src/worker/core/thunking/thunk-generator";
import { loadGuestDll, type GuestDll } from "./helpers/guest-dll";
import { peWithImports } from "./helpers/pe-with-imports";

const FUNCTION = "?missing@std@@YAXV?$vector@H@1@@Z", VARIABLE = "?missing@std@@3HA";

describe("imports the HLE module has no arity for", () => {
    test("a function gets a trap stub instead of failing the load, by name or by ordinal", () => {
        expect(trapsUnknownImport({ ordinal: 1 }, false)).toBe(true);
        expect(trapsUnknownImport({ name: "puts" }, false)).toBe(true);
        expect(trapsUnknownImport({ name: FUNCTION }, false)).toBe(true);
    });

    test("a C++ variable still fails the load: the program reads it and never calls it", () => {
        expect(trapsUnknownImport({ name: VARIABLE }, false)).toBe(false);
        expect(trapsUnknownImport({ name: "??_7type_info@@6B@" }, false)).toBe(false);
    });

    test("an import through an alias gets a trap stub, as before", () => {
        expect(trapsUnknownImport({ name: "?foo@@YAXXZ" }, true)).toBe(true);
    });
});

test("every missing import has a trap of its own, also after a restore", () => {
    const generator = new ThunkGenerator(), memory = new Uint8Array(0x4000000);
    generator.setBaseAddress(0x2000000);
    const first = generator.bindUnboundImport(memory, "kernel32", "First"), second = generator.bindUnboundImport(memory, "kernel32", "Second");
    expect(second).not.toBe(first);
    expect(generator.bindUnboundImport(memory, "KERNEL32", "first")).toBe(first);
    expect([...memory.subarray(first, first + 2)]).toEqual([0x0f, 0x0b]);
    expect(generator.getExportAddress("kernel32:First")).toBeUndefined();

    const restored = new ThunkGenerator();
    restored.restoreState(structuredClone(generator.captureState()));
    expect(restored.getUnboundImport(second)).toMatchObject({ dllName: "kernel32", functionName: "Second" });
    expect(restored.getUnboundImport(restored.getTrapStubAddress())).toBeUndefined();
});

describe("a program with a missing import", () => {
    let guest: GuestDll | null = null;
    afterEach(async () => { await guest?.dispose(); guest = null; });

    test("starts, and the fault of the call names the import", async () => {
        guest = await loadGuestDll(peWithImports({ "KERNEL32.dll": ["GetVersion", "NoSuchFunction"] }));
        const { process, cpu } = guest, generator = process.thunkGenerator;
        const module = process.moduleRegistry.getAllModules().find(m => m.name.toLowerCase().startsWith("test"))!;
        const slots = module.baseAddress + 0x1000 + 40;
        expect(generator.getUnboundImport(guest.view().getUint32(slots, true))).toBeUndefined();
        const trap = guest.view().getUint32(slots + 4, true);
        expect(generator.getUnboundImport(trap)).toMatchObject({ dllName: "kernel32", functionName: "NoSuchFunction" });

        // The frame that the handler of the exception leaves: EDX, EAX, error code, EIP, CS, EFLAGS, then the caller's stack.
        const caller = 0x401234, frame = guest.allocate(0x100);
        [0, 0, 0, trap, 8, 0x202, caller].forEach((word, i) => guest!.view().setUint32(frame + i * 4, word, true));
        cpu.reg32[4] = frame;
        (process.dispatcher as unknown as { _handleRecoverableCpuException(vector: number, cpu: unknown): void })._handleRecoverableCpuException(6, cpu);
        expect(faultRecorder.last()).toMatchObject({ eip: trap, missingImport: "kernel32:NoSuchFunction" });
        expect(JSON.stringify(stubRegistry.list())).toContain("NoSuchFunction");
    });

    test("does not start when the import is a variable", async () => {
        await expect(loadGuestDll(peWithImports({ "MSVCP140.dll": [VARIABLE] }))).rejects.toThrow();
    });
});