import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { hleImageBase, markHleModuleLoaded, materializeHleModuleImages, resetHleModuleImages, retainHleModuleLoaded } from "../../src/worker/core/hle-module-images";
import { ThunkGenerator } from "../../src/worker/core/thunking/thunk-generator";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { preemptionManager } from "../../src/worker/core/cpu/preemption-manager";
import { resetGuestCodeInvalidationState } from "../../src/worker/core/memory/guest-code";
import { MEM_HLE_IMAGE_BASE, MEM_HLE_IMAGE_SIZE } from "../../src/worker/core/cpu/emulator-config";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { APIRegistry } from "../../src/worker/core/api-registry";
import { ModuleRegistry } from "../../src/worker/core/module-registry";
import { processModules } from "../../src/worker/core/process-modules";
import { System } from "../../src/worker/core/system";
import { kernel32Module } from "../../src/worker/api/kernel32.api";
import { ntdllModule } from "../../src/worker/api/ntdll.api";
import { psapiModule } from "../../src/worker/api/psapi.api";
import { user32Module } from "../../src/worker/api/user32.api";
import { exports as moduleApi } from "../../src/worker/modules/kernel32/module/module";
import { createActCtxExports, resetActCtxState } from "../../src/worker/modules/kernel32/process/actctx";
import { exports as processApi } from "../../src/worker/modules/kernel32/process/process";
import { exports as processStatus } from "../../src/worker/modules/kernel32/process/process-status";
import { Psapi } from "../../src/worker/modules/psapi";

const BUFFER = 0x10000, NEEDED = 0x10ff0, ESP = 0x11000, EXE = 0x400000, MOD = 0x12000000;
const config = EmulatorConfig.getInstance(), system = System.getInstance();
let mem: Uint8Array, view: DataView, memoryDescriptors: PropertyDescriptorMap;
const saved = { process: system.process, name: system.executableName, path: system.executablePath, wasm: (preemptionManager as any).wasmExports, disabled: config.disabledDlls, appDir: config.appDirDlls };
const psapi = new Psapi();
psapi.initialize();

const kernel32 = { ...moduleApi, ...processApi, ...processStatus, ...createActCtxExports() };
function call(name: string, ...args: number[]): number {
    const result = (kernel32[name] ?? psapi.exports[name])!({ esp: ESP, eip: 0 } as never, mem, args) as number | { value: number };
    return (typeof result === "number" ? result : result.value) >>> 0;
}
const u32 = (address: number) => view.getUint32(address, true);
const ansi = (address: number) => new TextDecoder().decode(mem.subarray(address, mem.indexOf(0, address)));
const wide = (address: number) => { let text = ""; for (let unit; (unit = view.getUint16(address, true)); address += 2) text += String.fromCharCode(unit); return text; };

beforeAll(() => {
    for (const module of [kernel32Module, ntdllModule, psapiModule, user32Module]) APIRegistry.getInstance().registerModule(module);
    mem = new Uint8Array(MEM_HLE_IMAGE_BASE + MEM_HLE_IMAGE_SIZE);
    view = new DataView(mem.buffer);
    memoryDescriptors = Object.getOwnPropertyDescriptors(Mem);
    Mem.bind(() => mem);
    (preemptionManager as any).wasmExports = { jit_dirty_cache: () => {}, jit_clear_cache_js: () => {} };
});
afterAll(() => {
    (system as any).process = saved.process;
    system.executableName = saved.name;
    system.executablePath = saved.path;
    (preemptionManager as any).wasmExports = saved.wasm;
    config.disabledDlls = saved.disabled;
    config.appDirDlls = saved.appDir;
    for (const key of ["memoryGetter", "validateRange", "getRegion"]) Object.defineProperty(Mem, key, memoryDescriptors[key]!);
    resetGuestCodeInvalidationState();
    resetHleModuleImages();
    resetActCtxState();
});
beforeEach(() => {
    config.disabledDlls = [];
    config.appDirDlls = [];
    resetActCtxState();
    const thunkGenerator = new ThunkGenerator(), moduleRegistry = new ModuleRegistry();
    thunkGenerator.setBaseAddress(0x21046000);
    const module = (path: string, baseAddress: number, isExecutable: boolean) => moduleRegistry.register({
        name: path.split("\\").pop()!.replace(/\.\w+$/, ""), path, baseAddress, size: 0x2000, entryPoint: 0x1000,
        exports: new Map(), ordinalExports: new Map(), isRealDll: !isExecutable, isExecutable, initialized: true,
    });
    module("C:\\Game\\scripts\\fix.asi", MOD, false);
    module("C:\\Game\\game.exe", EXE, true);
    const process = { thunkGenerator, moduleRegistry, resetGeneration: 0, dispatcher: { thunkGenerator, pendingRegistrations: new Map() },
        memory: { getMetrics: () => ({ currentBytes: 5000, peakBytes: 9000 }) }, getCurrentMemory: () => mem };
    (system as any).process = process;
    system.executableName = "game.exe";
    system.executablePath = "C:\\Game\\game.exe";
    materializeHleModuleImages(process);
    markHleModuleLoaded("kernel32.dll");
    mem.fill(0, BUFFER, ESP);
});

describe("the modules of the process", () => {
    test("the program first, then ntdll and kernel32, and no DLL that nobody asked for", () => {
        expect(processModules().map(({ name, base }) => [name, base])).toEqual([
            ["game.exe", EXE], ["ntdll.dll", hleImageBase("ntdll")!], ["KERNEL32.DLL", hleImageBase("kernel32")!], ["fix.asi", MOD],
        ]);
        const user32 = retainHleModuleLoaded("user32.dll")!;
        expect(processModules().at(-1)!.name).toBe("user32.dll");
        user32.release();
        expect(processModules()).toHaveLength(4);
    });

    test("the toolhelp snapshot, psapi and kernel32 give the same list", () => {
        const expected = processModules().map(({ base }) => base);
        for (const name of ["EnumProcessModules", "K32EnumProcessModules", "K32EnumProcessModulesEx"]) {
            mem.fill(0, BUFFER, ESP);
            expect(call(name, 0xffffffff, BUFFER, 0x400, NEEDED, 3)).toBe(1);
            expect(Array.from({ length: u32(NEEDED) / 4 }, (_, i) => u32(BUFFER + i * 4))).toEqual(expected);
        }
        const snapshot = call("CreateToolhelp32Snapshot", 8, 0), seen: number[] = [];
        for (let more = call("Module32FirstW", snapshot, BUFFER); more; more = call("Module32NextW", snapshot, BUFFER)) {
            seen.push(u32(BUFFER + 20));
            expect(call("GetModuleFileNameW", u32(BUFFER + 28), BUFFER + 0x500, 260)).toBeGreaterThan(0);
            expect(wide(BUFFER + 544)).toBe(wide(BUFFER + 0x500));
            expect(call("GetModuleBaseNameW", 0xffffffff, u32(BUFFER + 28), BUFFER + 0x500, 260)).toBeGreaterThan(0);
            expect(wide(BUFFER + 32)).toBe(wide(BUFFER + 0x500));
        }
        expect(seen).toEqual(expected);
    });

    test("a buffer that is too small gets what fits and learns how much there is", () => {
        expect(call("K32EnumProcessModules", 0xffffffff, BUFFER, 7, NEEDED)).toBe(1);
        expect([u32(BUFFER), u32(BUFFER + 4), u32(NEEDED)]).toEqual([EXE, 0, processModules().length * 4]);
    });

    test("ntdll has a handle without an import, another DLL has none", () => {
        mem.set(new TextEncoder().encode("ntdll.dll\0user32.dll\0"), BUFFER);
        expect(call("GetModuleHandleA", BUFFER)).toBe(hleImageBase("ntdll")!);
        expect(call("GetModuleHandleA", BUFFER + 10)).toBe(0);
    });
});

describe("process status", () => {
    test("psapi has every function of kernel32 without the prefix, and both declare the same arguments", () => {
        const declared = (module: typeof psapiModule) => new Map(module.functions.map(({ name, params }) => [name, params!.length]));
        const own = declared(psapiModule), shared = declared(kernel32Module);
        expect(Object.keys(psapi.exports).sort()).toEqual([...own.keys()].sort());
        for (const [name, count] of own) expect([name, shared.get(`K32${name}`)]).toEqual([name, count]);
    });

    test("names, information and files of modules", () => {
        expect(call("K32GetModuleBaseNameA", 0xffffffff, 0, BUFFER, 260)).toBe("game.exe".length);
        expect(ansi(BUFFER)).toBe("game.exe");
        expect(call("K32GetModuleFileNameExW", 0xffffffff, MOD, BUFFER, 12)).toBe(11);
        expect(wide(BUFFER)).toBe("C:\\Game\\scr");
        expect(call("K32GetModuleInformation", 0xffffffff, MOD, BUFFER, 12)).toBe(1);
        expect([u32(BUFFER), u32(BUFFER + 4), u32(BUFFER + 8)]).toEqual([MOD, 0x2000, MOD + 0x1000]);
        expect(call("K32GetMappedFileNameW", 0xffffffff, MOD + 0x123, BUFFER, 260)).toBeGreaterThan(0);
        expect(wide(BUFFER)).toBe("\\Device\\HarddiskVolume1\\Game\\scripts\\fix.asi");
        expect(call("K32GetProcessImageFileNameA", 0xffffffff, BUFFER, 260)).toBeGreaterThan(0);
        expect(ansi(BUFFER)).toBe("\\Device\\HarddiskVolume1\\Game\\game.exe");
    });

    test("what is not there fails with its error", () => {
        const error = (...[name, ...args]: [string, ...number[]]) => { system.scheduler.setLastError(0); return [call(name, ...args), system.scheduler.getLastError()]; };
        expect(error("K32GetModuleBaseNameA", 0xffffffff, hleImageBase("user32")!, BUFFER, 260)).toEqual([0, 6]);
        expect(error("K32GetMappedFileNameA", 0xffffffff, 0x9000, BUFFER, 260)).toEqual([0, 487]);
        expect(error("K32GetProcessImageFileNameW", 0xffffffff, BUFFER, 10)).toEqual([0, 122]);
        expect(error("K32GetProcessMemoryInfo", 0xffffffff, BUFFER, 39)).toEqual([0, 122]);
    });

    test("the memory counters come from the allocator", () => {
        expect(call("K32GetProcessMemoryInfo", 0xffffffff, BUFFER, 44)).toBe(1);
        expect(Array.from({ length: 11 }, (_, i) => u32(BUFFER + i * 4))).toEqual([44, 0, 9000, 5000, 0, 0, 0, 0, 5000, 9000, 5000]);
    });
});

describe("QueryActCtxW", () => {
    const BASIC = 1, IS_HMODULE = 8, IS_ADDRESS = 0x10, NO_ADDREF = 0x80000000;

    test("a module without a context of its own answers zero, as the start code of a program with new controls expects", () => {
        view.setUint32(BUFFER, 0xdeadbeef, true);
        expect(call("QueryActCtxW", (NO_ADDREF | IS_ADDRESS) >>> 0, MOD + 0x10, 0, BASIC, BUFFER, 8, 0)).toBe(1);
        expect([u32(BUFFER), u32(BUFFER + 4)]).toEqual([0, 0]);
    });

    test("an address outside of all modules, a small buffer and another class fail", () => {
        const error = (...args: number[]) => { system.scheduler.setLastError(0); return [call("QueryActCtxW", ...args), system.scheduler.getLastError()]; };
        expect(error(IS_ADDRESS, 0x9000, 0, BASIC, BUFFER, 8, 0)).toEqual([0, 1157]);
        expect(error(IS_HMODULE, MOD + 0x10, 0, BASIC, BUFFER, 8, 0)).toEqual([0, 1157]);
        expect(error(IS_HMODULE, MOD, 0, BASIC, BUFFER, 7, NEEDED)).toEqual([0, 122]);
        expect(u32(NEEDED)).toBe(8);
        expect(error(0, 0x1234, 0, BASIC, BUFFER, 8, 0)).toEqual([0, 87]);
        expect(error(IS_HMODULE, MOD, 0, 5, BUFFER, 12, 0)).toEqual([0, 87]);
    });
});
