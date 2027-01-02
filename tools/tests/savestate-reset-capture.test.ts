import { expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { ModuleRegistry } from "../../src/worker/core/module-registry";
import { noteBootIdentity, saveToSlot } from "../../src/worker/savestate/host";
import { OpfsDir } from "../../src/worker/savestate/slots";
import { installFakeOpfs } from "./fixtures/fake-opfs";
import { preserveGlobals } from "./helpers/scoped-globals";

preserveGlobals("__savestates", "navigator");

test("a reset process cannot overwrite a slot under the previous boot identity", async () => {
    const system = System.getInstance();
    const previous = system.process;
    (globalThis as { __savestates?: boolean }).__savestates = true;
    installFakeOpfs();
    try {
        const moduleRegistry = new ModuleRegistry();
        const process = { moduleRegistry, resetGeneration: 1 };
        system.process = process as typeof system.process & typeof process;
        const load = () => moduleRegistry.register({
            name: "test.exe", path: "test.exe", baseAddress: 0x400000, size: 4096, entryPoint: 0,
            exports: new Map(), ordinalExports: new Map(), isRealDll: false, initialized: true, isExecutable: true,
        });
        load();
        const identify = () => noteBootIdentity({ gameId: "app:reset", manifest: {}, entries: [], config: {}, layout: { thunks: [], modules: [] } });
        await identify();
        const slots = await OpfsDir.open(["bottleship", "savestates", "app-reset", "slots"]);
        const previousSlot = new Uint8Array([1, 2, 3]);
        await slots.write("quick.bss", previousSlot);
        process.resetGeneration++;
        moduleRegistry.reset();
        let halted = false;
        await expect(saveToSlot("quick", async () => {
            halted = true;
            throw new Error("halt called");
        })).rejects.toThrow("no active executable");
        expect(halted).toBe(false);
        load();
        await identify();
        const halt = async () => {
            halted = true;
            throw new Error("halt called");
        };
        await expect(saveToSlot("quick", halt)).rejects.toThrow("halt called");
        expect(halted).toBe(true);
        halted = false;
        await expect(saveToSlot("quick", halt, undefined, async () => {
            process.resetGeneration++;
            moduleRegistry.reset();
            load();
            return null;
        })).rejects.toThrow("game changed");
        expect(halted).toBe(false);
        expect(await slots.read("quick.bss")).toEqual(previousSlot);
    } finally {
        system.process = previous;
    }
});
