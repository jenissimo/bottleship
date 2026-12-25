/** The system directory is System32 on NT and System on Windows 9x, for kernel32 and shell32 alike. */
import { afterEach, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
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

test("a 32-bit Windows has no WOW64 directory", () => {
    const sys = System.getInstance() as any, scheduler = sys.scheduler;
    let error = 0;
    sys.scheduler = { setLastError: (code: number) => { error = code; } };
    try {
        for (const name of ["GetSystemWow64DirectoryA", "GetSystemWow64DirectoryW"]) {
            const mem = new Uint8Array(0x40).fill(0x7d);
            error = 0;
            expect((processExports as any)[name]({}, mem, [0x10, 0x20])).toBe(0);
            expect(error).toBe(120);
            expect(mem.every(b => b === 0x7d)).toBe(true);
        }
    } finally { sys.scheduler = scheduler; }
});
