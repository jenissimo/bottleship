/** The system directory is System32 on NT and System on Windows 9x, for kernel32 and shell32 alike. */
import { afterEach, expect, test } from "bun:test";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { exports as processExports } from "../../src/worker/modules/kernel32/process/process";
import { CSIDL_SYSTEM, specialFolderPath } from "../../src/worker/runtime/filesystem/special-folders";

const config = EmulatorConfig.getInstance();
const saved = config.osVersion;
afterEach(() => { config.osVersion = saved; });

for (const [name, platformId, dir] of [["NT", 2, "C:\\WINDOWS\\SYSTEM32"], ["Windows 9x", 1, "C:\\WINDOWS\\SYSTEM"]] as const) {
    test(name, () => {
        config.osVersion = { ...saved, platformId };
        const mem = new Uint8Array(0x100);
        const call = (fn: string, ...args: number[]) => (processExports as any)[fn]({}, mem, args);
        expect(call("GetSystemDirectoryA", 0, 0)).toBe(dir.length + 1);
        expect(call("GetSystemDirectoryA", 0x10, 0x80)).toBe(dir.length);
        expect(new TextDecoder().decode(mem.subarray(0x10, 0x10 + dir.length))).toBe(dir);
        expect(call("GetSystemDirectoryW", 0x10, 0x40)).toBe(dir.length);
        expect(new TextDecoder("utf-16le").decode(mem.subarray(0x10, 0x10 + dir.length * 2))).toBe(dir);
        expect(specialFolderPath(CSIDL_SYSTEM)).toBe(dir);
    });
}
