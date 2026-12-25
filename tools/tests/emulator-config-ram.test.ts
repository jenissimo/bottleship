import { expect, test } from "bun:test";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { EMU_MEMORY_SIZE } from "../../src/worker/core/cpu/emulator-config";

const MB = 1024 * 1024;

test("a manifest can ask for more memory than the default, but never lowers it", () => {
    const config = EmulatorConfig.getInstance();
    try {
        for (const [asked, given] of [[64, EMU_MEMORY_SIZE], [1024, EMU_MEMORY_SIZE], [1792, 1792 * MB], [4096, 2048 * MB]]) {
            config.reset();
            config.applyFromManifest({ emulator: { memory: { ram: asked * MB } } });
            expect(config.memory.ram).toBe(given);
        }
    } finally {
        config.reset();
    }
});
