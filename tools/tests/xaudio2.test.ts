import { afterEach, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { XAudio2_7 } from "../../src/worker/modules/xaudio2_7";
import { IXAudio2, xaudio2_7Module } from "../../src/worker/api/xaudio2_7.api";
import { guidBytes } from "../../src/worker/modules/dpnet/constants";
import type { Process } from "../../src/worker/core/process";
import type { X86Context } from "../../src/worker/core/thunking/thunk-dispatcher";

const system = System.getInstance(), resources = system.resourceProvider, savedProcess = system.process;
const present = new Set(resources.getAllComObjects().map(o => o.handle));
const CLSID = 0x1000, IID_FACTORY = 0x1020, IID_XAUDIO2 = 0x1040, IID_UNKNOWN = 0x1060, IID_OTHER = 0x1080, OUT = 0x1100;
const INVALID_CALL = 0x88960001;

afterEach(() => {
    for (const object of resources.getAllComObjects()) if (!present.has(object.handle)) object.forceRelease();
    system.process = savedProcess;
});

function setup() {
    const ram = new Uint8Array(2 * 1024 * 1024);
    Mem.bind(() => ram);
    let next = 0x100000;
    const alloc = (size: number) => { const at = next; next += (size + 15) & ~15; return at; };
    const process = {
        memory: { alloc, allocAt() {}, allocSystemBlock: alloc, freeSystemBlock() {} }, getCurrentMemory: () => ram,
        addressSpace: { validateRange: (p: number, n: number) => p >= 0x1000 && p + n <= ram.length },
        dispatcher: { registerModule() {}, applyPendingRegistrations() {} },
        thunkGenerator: {
            allocateVTableMemory: alloc,
            generateStubDll(_module: string, methods: { name: string }[]) {
                const baseAddress = alloc(methods.length);
                return { baseAddress, stubCode: new Uint8Array(methods.length), exportTable: new Map(methods.map((m, i) => [m.name.toLowerCase(), baseAddress + i])) };
            },
        },
    } as unknown as Process;
    system.process = process;
    const module = new XAudio2_7();
    module.initialize(process);
    ram.set(guidBytes("5a508685-a254-4fba-9b82-9a24b00306af"), CLSID);
    ram.set(guidBytes("00000001-0000-0000-c000-000000000046"), IID_FACTORY);
    ram.set(guidBytes("8bcf1f58-9fe7-4583-8ac6-e2adc465c8bb"), IID_XAUDIO2);
    ram.set(guidBytes("00000000-0000-0000-c000-000000000046"), IID_UNKNOWN);
    ram.set(guidBytes("8bce1f58-9fe7-4583-8ac6-e2adc465c8bb"), IID_OTHER);
    const call = (name: string, ...args: number[]) => (module.exports[name]!({} as X86Context, ram, args) as number) >>> 0;
    expect(call("DllGetClassObject", CLSID, IID_FACTORY, OUT)).toBe(0);
    const factory = Mem.readUint32(OUT);
    expect(call("IClassFactory_CreateInstance", factory, 0, IID_XAUDIO2, OUT)).toBe(0);
    expect(call("IClassFactory_Release", factory)).toBe(0);
    return { module, call, engine: Mem.readUint32(OUT) };
}

test("the class gives an engine with one reference that keeps the DLL loaded", () => {
    const { module, call, engine } = setup();
    expect(Mem.readUint32(engine)).toBe(module.vtables.IXAudio2!.address);
    expect(call("IXAudio2_QueryInterface", engine, IID_UNKNOWN, OUT)).toBe(0);
    expect(Mem.readUint32(OUT)).toBe(engine);
    expect(call("IXAudio2_Release", engine)).toBe(1);
    Mem.writeUint32(OUT, 7);
    expect(call("IXAudio2_QueryInterface", engine, IID_OTHER, OUT)).toBe(0x80004002);
    expect(Mem.readUint32(OUT)).toBe(0);
    expect(call("DllCanUnloadNow")).toBe(1);
    expect(call("IXAudio2_Release", engine)).toBe(0);
    expect(call("DllCanUnloadNow")).toBe(0);
});

test("without a device the engine starts, but there is no voice to make", () => {
    const { call, engine } = setup();
    expect(call("IXAudio2_Initialize", engine, 0, 0xffffffff)).toBe(0);
    Mem.writeUint32(OUT, 7);
    expect(call("IXAudio2_GetDeviceCount", engine, OUT)).toBe(0);
    expect(Mem.readUint32(OUT)).toBe(0);
    expect(call("IXAudio2_GetDeviceCount", engine, 0)).toBe(0x80004003);
    Mem.writeUint32(OUT, 7);
    expect(call("IXAudio2_GetDeviceDetails", engine, 0, OUT)).toBe(INVALID_CALL);
    expect(call("IXAudio2_CreateMasteringVoice", engine, OUT, 0, 0, 0, 0, 0)).toBe(INVALID_CALL);
    expect(call("IXAudio2_CreateSubmixVoice", engine, OUT, 1, 44100, 0, 0, 0, 0)).toBe(INVALID_CALL);
    expect(call("IXAudio2_CreateSourceVoice", engine, OUT, 0x1200, 0, 0x40000000, 0, 0, 0)).toBe(INVALID_CALL);
    expect(Mem.readUint32(OUT)).toBe(7);
    expect(call("IXAudio2_StartEngine", engine)).toBe(0);
    expect(call("IXAudio2_CommitChanges", engine, 0)).toBe(0);
});

test("GetPerformanceData clears its 64 bytes and no more", () => {
    const { call, engine } = setup();
    for (let at = 0; at < 72; at += 4) Mem.writeUint32(OUT + at, 0xcccccccc);
    call("IXAudio2_GetPerformanceData", engine, OUT);
    expect(Array.from({ length: 18 }, (_, i) => Mem.readUint32(OUT + i * 4))).toEqual([...Array(16).fill(0), 0xcccccccc, 0xcccccccc]);
});

test("the vtable has the order and the argument counts of XAudio2.h, and every method an answer", () => {
    expect(IXAudio2.methods.map(m => `${m.name} ${m.params.length}`)).toEqual([
        "QueryInterface 3", "AddRef 1", "Release 1", "GetDeviceCount 2", "GetDeviceDetails 3", "Initialize 3", "RegisterForCallbacks 2",
        "UnregisterForCallbacks 2", "CreateSourceVoice 8", "CreateSubmixVoice 8", "CreateMasteringVoice 7", "StartEngine 1", "StopEngine 1",
        "CommitChanges 2", "GetPerformanceData 2", "SetDebugConfiguration 3",
    ]);
    const { module } = setup();
    expect(IXAudio2.methods.filter(m => !module.exports["IXAudio2_" + m.name]).map(m => m.name)).toEqual([]);
    expect(xaudio2_7Module.functions.map(f => `${f.ordinal} ${f.name}`)).toEqual(["1 DllCanUnloadNow", "2 DllGetClassObject", "3 DllRegisterServer", "4 DllUnregisterServer"]);
});