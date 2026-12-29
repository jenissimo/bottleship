// The registry's description of the processor: engines read ~MHz and divide the time stamp
// counter by it, so the key has to exist and to say what RDTSC does.
import { afterEach, describe, expect, test } from "bun:test";
import { GUEST_CPU_VENDOR, setGuestProcessorCount, WWT_CPU_MHZ } from "../../src/worker/core/guest-cpu-identity";
import { RegistryStore } from "../../src/worker/runtime/filesystem/registry";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";

const PROCESSORS = "HARDWARE\\DESCRIPTION\\System\\CentralProcessor";

afterEach(() => setGuestProcessorCount(1));

describe("HKLM\\HARDWARE\\DESCRIPTION\\System\\CentralProcessor", () => {
    test("has a key for each logical processor", () => {
        for (const count of [1, 2]) {
            setGuestProcessorCount(count);
            const registry = new RegistryStore();
            const parent = registry.open("HKLM", PROCESSORS)!;
            expect(registry.enumSubKeys(parent)).toEqual(["0", "1"].slice(0, count));
            expect(registry.open("HKLM", `${PROCESSORS}\\${count}`)).toBeNull();
        }
    });

    test("describes the processor of CPUID", () => {
        const registry = new RegistryStore();
        const key = registry.open("HKLM", `${PROCESSORS}\\0`)!;
        expect(registry.getValue(key, "~MHz")).toMatchObject({ type: "REG_DWORD", data: WWT_CPU_MHZ });
        expect(registry.getValue(key, "VendorIdentifier")).toMatchObject({ type: "REG_SZ", data: GUEST_CPU_VENDOR });
        expect(registry.getValue(key, "Identifier")).toMatchObject({ type: "REG_SZ", data: "x86 Family 6 Model 7 Stepping 3" });
    });
});

for (const mode of ["fast", "protected-flat"] as const) {
    test(`RDTSC counts the reported MHz in ${mode} mode`, async () => {
        const code = 0x20000, stack = 0x18000, limit = 4 << 20;
        const file = Bun.file(new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url));
        const compiler = await WwtCompiler.fromBytes(await file.arrayBuffer(), mode);
        const machine = new BottleShipMachine(compiler, limit, 0x40000, 0);
        await machine.init();
        try {
            const { GPR, PREEMPT_AT } = machine.abi.cpu;
            const view = new DataView(machine.memory.buffer);
            const rdtsc = Uint8Array.of(0x0f, 0x31, 0xc3);
            new Uint8Array(machine.memory.buffer).set(rdtsc, code);
            machine.loadModuleSync(compiler.translate(rdtsc, code, [], limit, false, 1), "rdtsc");
            const counterAt = (ms: number) => {
                const cpu = machine.newCpu();
                view.setUint32(machine.tickAddr, ms, true);
                view.setUint32(cpu + GPR + 4 * 4, stack, true);
                view.setUint32(stack, machine.stopAddress, true);
                view.setUint32(cpu + PREEMPT_AT, 1000, true);
                expect(machine.run(cpu, code)).toBe(machine.stopAddress);
                return view.getUint32(cpu + GPR, true) + view.getUint32(cpu + GPR + 2 * 4, true) * 2 ** 32;
            };
            // In this order: the counter never goes back.
            const start = counterAt(1_000);
            expect((counterAt(61_000) - start) / 60_000_000).toBeCloseTo(WWT_CPU_MHZ, 3);
        } finally { machine.dispose(); }
    });
}
