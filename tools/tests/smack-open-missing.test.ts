import { expect, spyOn, test } from "bun:test";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { System } from "../../src/worker/core/system";
import { SmackW32 } from "../../src/worker/modules/smackw32";

test("SmackOpen answers NULL for a missing file, with or without skipVideo", async () => {
    const mem = new Uint8Array(1024);
    mem.set(new TextEncoder().encode("smk\\logo.smk\0"), 32);
    const module = new SmackW32();
    module.initialize({ memory: { alloc: () => 512 }, getCurrentMemory: () => mem } as never);
    const size = spyOn(System.getInstance().fileSystem, "getFileSize").mockReturnValue(-1);
    const config = EmulatorConfig.getInstance();
    const oldSkip = config.skipVideo;
    try {
        for (const skip of [false, true]) {
            config.skipVideo = skip;
            expect(await module.exports["_SmackOpen@12"]({} as never, mem, [32, 0, 0])).toBe(0);
        }
        expect(size).toHaveBeenCalledWith("smk\\logo.smk");
    } finally {
        config.skipVideo = oldSkip;
        size.mockRestore();
    }
});
