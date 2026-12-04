import { afterEach, expect, test } from "bun:test";
import type { Process } from "../../src/worker/core/process";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { writeGuidToMem } from "../../src/worker/core/com/typelib/typelib-types";
import { RegistryStore } from "../../src/worker/runtime/filesystem/registry";
import { System } from "../../src/worker/core/system";
import type { X86Context } from "../../src/worker/core/thunking/thunk-dispatcher";
import { coCreateInstanceEx } from "../../src/worker/modules/ole32-create-ex";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const system = System.getInstance();
const saved = { process: system.process, scheduler: system.scheduler, isExiting: system.isExiting, registry: system.registry };
afterEach(() => {
    system.process = saved.process;
    system.scheduler = saved.scheduler;
    system.registry = saved.registry;
    system.isExiting = saved.isExiting;
});

function fixture(native = false) {
    const mem = new Uint8Array(0x400000);
    Mem.bind(() => mem, (addr, size) => addr > 0 && addr + size <= mem.length);
    const clsid = 0x81000;
    const results = 0x82000;
    const firstIid = 0x83000;
    const secondIid = firstIid + 16;
    const scratch = 0x90000;
    const object = 0xa0000;
    const vtable = 0xa0100;
    const create = 0xb0000;
    const query = 0xb0100;
    const release = 0xb0200;
    const loadLibrary = 0xb0300;
    const classObject = 0xb0400;
    const factoryCreate = 0xb0500;
    const factoryRelease = 0xb0600;
    const factory = 0xa0400;
    const factoryTable = 0xa0500;
    const nativeScratch = scratch + 0x100;
    let allocation = 0;
    system.registry = new RegistryStore();
    if (native) {
        const guid = "11111111-2222-3333-4455-66778899aabb";
        writeGuidToMem(mem, clsid, guid);
        system.registry.seed({
            root: "HKEY_CLASSES_ROOT", path: "CLSID\\{" + guid + "}\\InprocServer32",
            values: [{ name: "", type: "REG_SZ", data: "C:\\fixture.dll" }],
        });
        Mem.writeUint32(factory, factoryTable);
        Mem.writeUint32(factoryTable + 8, factoryRelease);
        Mem.writeUint32(factoryTable + 12, factoryCreate);
    }
    const esp = 0x8ff00;
    Mem.writeUint32(esp, 0xb1000);
    Mem.writeUint32(results, firstIid);
    Mem.writeUint32(results + 12, secondIid);
    Mem.writeUint32(results + 4, 0xdeadbeef);
    Mem.writeUint32(results + 16, 0xdeadbeef);
    Mem.writeUint32(object, vtable);
    Mem.writeUint32(vtable, query);
    Mem.writeUint32(vtable + 8, release);
    const freed: number[] = [];
    const calls: Array<{ address: number; args: number[]; done: (value: number) => number | null }> = [];
    const process = {
        memory: { alloc: () => allocation++ === 0 ? scratch : nativeScratch, free: (address: number) => freed.push(address) },
        dispatcher: {
            thunkGenerator: { getExportAddress: (name: string) => ({
                "ole32:CoCreateInstance": create, "kernel32:LoadLibraryW": loadLibrary,
            })[name as "ole32:CoCreateInstance" | "kernel32:LoadLibraryW"] },
            callbackManager: {
                invokeCallback: (address: number, args: number[], _cleanup: number, _complete: unknown,
                    _cdecl: boolean, _tag: string, _frame: unknown,
                    options: { directThunkReturn: { postEsp: number; complete: (value: number) => number | null } }) => {
                    expect(options.directThunkReturn.postEsp).toBe(esp + 28);
                    calls.push({ address, args, done: options.directThunkReturn.complete });
                    return { callbackId: calls.length };
                },
            },
        },
        moduleRegistry: {
            getByName: () => undefined,
            getExportAddress: (module: string, name: string) =>
                module === "fixture.dll" && name === "DllGetClassObject" ? classObject : undefined,
        },
        getCurrentMemory: () => mem,
        addressSpace: { validateRange: (address: number, size: number) => address > 0 && address + size <= mem.length },
    } as unknown as Process;
    system.process = process;
    system.isExiting = false;
    system.scheduler = { getCurrentThreadId: () => 1 } as typeof system.scheduler;
    const activate = () => coCreateInstanceEx(process, { esp } as X86Context, mem, [clsid, 0, 1, 0, 2, results]);
    return {
        activate, calls, freed, clsid, results, scratch, object, firstIid, secondIid, create, query, release,
        loadLibrary, classObject, factory, factoryCreate, factoryRelease, nativeScratch,
    };
}

test("CoCreateInstanceEx creates one object, queries each IID and reports a partial success", () => {
    const f = fixture();
    expect(f.activate()).toMatchObject({ suspendedForCallback: true, stackCleanup: 24 });
    expect(f.calls[0]).toMatchObject({ address: f.create, args: [f.clsid, 0, 1, f.scratch, f.scratch + 16] });
    expect(Mem.readUint32(f.results + 4)).toBe(0);
    expect(Mem.readUint32(f.results + 16)).toBe(0);

    Mem.writeUint32(f.scratch + 16, f.object);
    expect(f.calls[0]!.done(0)).toBeNull();
    expect(f.calls[1]).toMatchObject({ address: f.query, args: [f.object, f.firstIid, f.results + 4] });
    Mem.writeUint32(f.results + 4, f.object);
    expect(f.calls[1]!.done(0)).toBeNull();
    expect(f.calls[2]).toMatchObject({ address: f.query, args: [f.object, f.secondIid, f.results + 16] });
    expect(f.calls[2]!.done(0x80004002)).toBeNull();
    expect(f.calls[3]).toMatchObject({ address: f.release, args: [f.object] });
    expect(f.calls[3]!.done(1)).toBe(0x00080012);
    expect(Mem.readUint32(f.results + 8)).toBe(0);
    expect(Mem.readUint32(f.results + 20)).toBe(0x80004002);
    expect(f.freed).toEqual([f.scratch]);
});

test("CoCreateInstanceEx loads a registered DLL and releases its factory before querying the object", () => {
    const f = fixture(true);
    expect(f.activate()).toMatchObject({ suspendedForCallback: true, stackCleanup: 24 });
    expect(f.calls[0]).toMatchObject({ address: f.loadLibrary, args: [f.nativeScratch + 36] });
    expect(f.calls[0]!.done(0x25000000)).toBeNull();
    expect(f.calls[1]).toMatchObject({ address: f.classObject, args: [f.nativeScratch, f.nativeScratch + 16, f.nativeScratch + 32] });
    Mem.writeUint32(f.nativeScratch + 32, f.factory);
    expect(f.calls[1]!.done(0)).toBeNull();
    expect(f.calls[2]).toMatchObject({ address: f.factoryCreate, args: [f.factory, 0, f.scratch, f.scratch + 16] });
    Mem.writeUint32(f.scratch + 16, f.object);
    expect(f.calls[2]!.done(0)).toBeNull();
    expect(f.calls[3]).toMatchObject({ address: f.factoryRelease, args: [f.factory] });
    expect(f.calls[3]!.done(0)).toBeNull();

    expect(f.calls[4]).toMatchObject({ address: f.query, args: [f.object, f.firstIid, f.results + 4] });
    Mem.writeUint32(f.results + 4, f.object);
    expect(f.calls[4]!.done(0)).toBeNull();
    Mem.writeUint32(f.results + 16, f.object);
    expect(f.calls[5]!.done(0)).toBeNull();
    expect(f.calls[6]).toMatchObject({ address: f.release, args: [f.object] });
    expect(f.calls[6]!.done(0)).toBe(0);
    expect(f.freed).toEqual([f.nativeScratch, f.scratch]);
});

test("CoCreateInstanceEx propagates a failed activation to each requested interface", () => {
    const f = fixture();
    f.activate();
    expect(f.calls[0]!.done(0x80040154)).toBe(0x80040154);
    expect(f.calls).toHaveLength(1);
    expect(Mem.readUint32(f.results + 8)).toBe(0x80040154);
    expect(Mem.readUint32(f.results + 20)).toBe(0x80040154);
    expect(f.freed).toEqual([f.scratch]);
});
