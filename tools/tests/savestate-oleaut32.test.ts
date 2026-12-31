import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { encodeValue, type SaveValue } from "../../src/worker/savestate/value-codec";
import { Oleaut32, OLEAUT32_FIELDS, type Oleaut32State } from "../../src/worker/modules/oleaut32";
import { ThunkGenerator } from "../../src/worker/core/thunking/thunk-generator";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { readGuidFromMem, writeGuidToMem } from "../../src/worker/core/com/typelib/typelib-types";
import { System } from "../../src/worker/core/system";
import { savestateParticipants } from "../../src/worker/savestate/participant";

const bytes = (v: unknown) => {
    const e = encodeValue(v as SaveValue);
    return JSON.stringify({ json: e.json, blobs: e.blobs.map(b => [...b]) });
};

type Handler = (ctx: unknown, mem: Uint8Array, args: number[]) => number;
type Internals = Record<string, unknown> & { exports: Record<string, Handler> };
interface Booted { generator: ThunkGenerator; ole: Oleaut32 & Internals; handlers: Record<string, Handler>; freed: number[]; nextAllocation: () => number }

const system = System.getInstance();
const savedProcess = system.process;
const savedMem = Object.getOwnPropertyDescriptors(Mem);
let memory: Uint8Array;

function boot(heapStart = 0x100000): Booted {
    let next = heapStart;
    const generator = new ThunkGenerator();
    generator.setBaseAddress(0x1000);
    const handlers: Record<string, Handler> = {};
    const freed: number[] = [];
    const alloc = (size: number) => { const p = next; next += (Math.max(4, size) + 3) & ~3; return p; };
    const process = {
        memory: { alloc, allocAt: () => undefined, free: (p: number) => { freed.push(p); }, allocSystemBlock: alloc, freeSystemBlock: () => undefined },
        dispatcher: { registerModule: (_name: string, h: Record<string, Handler>) => { Object.assign(handlers, h); }, applyPendingRegistrations: () => undefined },
        thunkGenerator: generator,
        getCurrentMemory: () => memory,
    };
    system.process = process as never;
    const ole = new Oleaut32() as Oleaut32 & Internals;
    ole.initialize(process as never);
    return { ole, generator, handlers, freed, nextAllocation: () => next };
}

function createArray(b: Booted, elements: number): number {
    Mem.writeUint32(0x2000, elements);
    Mem.writeUint32(0x2004, 0);
    return b.ole.exports.SafeArrayCreate!({}, memory, [3, 1, 0x2000]);
}

function loadTypeLib(b: Booted): number {
    const path = "SUN.TLB";
    for (let i = 0; i <= path.length; i++) memory[0x2100 + i * 2] = path.charCodeAt(i) || 0;
    expect(b.ole.exports.LoadTypeLib!({}, memory, [0x2100, 0x2200])).toBe(0);
    return Mem.readUint32(0x2200)!;
}

beforeEach(() => {
    memory = new Uint8Array(0x400000);
    Mem.bind(() => memory, (a, s) => a >= 0 && a + s <= memory.length);
});
afterEach(() => {
    system.process = savedProcess;
    for (const key of ["memoryGetter", "validateRange", "getRegion"]) Object.defineProperty(Mem, key, savedMem[key]!);
});

describe("oleaut32 participant", () => {
    test("capture → restore → capture is byte-identical in a fresh module, and the restored arrays are destroyed as before", () => {
        const a = boot();
        const first = createArray(a, 4), second = createArray(a, 8);
        expect(first).toBeGreaterThan(0);
        const saved = structuredClone(a.ole.captureSavestate());
        expect([...saved.safeArrays]).toEqual([first, Mem.readUint32(first + 12)!, second, Mem.readUint32(second + 12)!]);

        const b = boot(0x280000);
        expect(b.ole.captureSavestate().safeArrays.length).toBe(0);
        b.ole.restoreSavestate(saved);
        expect(bytes(b.ole.captureSavestate())).toBe(bytes(saved));
        expect(b.ole.exports.SafeArrayDestroy!({}, memory, [first])).toBe(0);
        expect(b.freed).toEqual([saved.safeArrays[1]!, first]);
        expect([...b.ole.captureSavestate().safeArrays]).toEqual([second, saved.safeArrays[3]!]);
        expect(b.ole.exports.SafeArrayDestroy!({}, memory, [first])).toBe(0);
        expect(b.freed.length).toBe(2);
    });

    test("every instance field has a policy; every saved field reaches the capture and survives a restore", () => {
        expect(Object.keys(new Oleaut32()).sort()).toEqual(Object.keys(OLEAUT32_FIELDS).sort());
        const a = boot();
        createArray(a, 4);
        const base = a.ole.captureSavestate();
        expect(Object.keys(base).sort()).toEqual(["safeArrays", "tables", "types"]);
        const fresh = boot().ole;
        fresh.restoreSavestate(structuredClone(base));
        expect(bytes(fresh.captureSavestate())).toBe(bytes(base));
    });

    test("a SAFEARRAY table of odd length is not restored", () => {
        const a = boot();
        createArray(a, 4);
        expect(() => a.ole.restoreSavestate({ ...a.ole.captureSavestate(), safeArrays: new Uint32Array(3) })).toThrow("oleaut32: a SAFEARRAY table of 3 words is not a list of pairs");
        expect(a.ole.captureSavestate().safeArrays.length).toBe(2);
    });

    test("type info keeps its containing library across a save after the last external release", () => {
        const a = boot();
        const lib = loadTypeLib(a);
        expect(a.handlers.TL_GetTypeInfo!({}, memory, [lib, 0, 0x2300])).toBe(0);
        const info = Mem.readUint32(0x2300)!;
        expect(a.handlers.TI_AddRef!({}, memory, [info])).toBe(2);
        expect(a.handlers.TL_Release!({}, memory, [lib])).toBe(0);
        const state = structuredClone(a.ole.captureSavestate());
        const b = boot();
        b.ole.restoreSavestate(state);
        expect(bytes(b.ole.captureSavestate())).toBe(bytes(state));
        expect(b.handlers.TI_GetTypeAttr!({}, memory, [info, 0x2400])).toBe(0);
        expect(Mem.readUint32(0x2400)).toBe(state.types.infos[0]!.typeAttrAddr);
        expect(b.handlers.TI_GetContainingTypeLib!({}, memory, [info, 0x2404, 0x2408])).toBe(0);
        expect(Mem.readUint32(0x2404)).toBe(lib);
        expect(b.handlers.TI_Release!({}, memory, [info])).toBe(1);
        expect(b.handlers.TI_Release!({}, memory, [info])).toBe(0);
        expect(b.handlers.TL_GetTypeInfoCount!({}, memory, [lib])).toBe(2);
        expect(b.handlers.TL_Release!({}, memory, [lib])).toBe(0);
        expect(b.ole.captureSavestate().types).toEqual({ libraries: [], infos: [] });
    });

    test("a dangling library pointer does not install a partial table", () => {
        const a = boot();
        const lib = loadTypeLib(a);
        a.handlers.TL_GetTypeInfo!({}, memory, [lib, 0, 0x2300]);
        const state = a.ole.captureSavestate();
        state.types.infos[0]!.libPtr++;
        const b = boot();
        expect(() => b.ole.restoreSavestate(state)).toThrow("invalid type info");
        expect(b.ole.captureSavestate().types.libraries).toHaveLength(0);
    });

    test("restored font and picture methods use existing guest tables without allocating replacements", () => {
        const a = boot();
        a.ole.reset();
        a.ole.recreateVTables();
        writeGuidToMem(memory, 0x13200, "bef6e002-a874-101a-8bba-00aa00300cab");
        expect(a.ole.exports.OleCreateFontIndirect!({}, memory, [0, 0x13200, 0x13300])).toBe(0);
        const font = Mem.readUint32(0x13300)!;
        writeGuidToMem(memory, 0x13200, "7bf80981-bf32-101a-8bbb-00aa00300cab");
        expect(a.ole.exports.OleCreatePictureIndirect!({}, memory, [0, 0x13200, 0, 0x13304])).toBe(0);
        const pic = Mem.readUint32(0x13304)!;
        const state = structuredClone(a.ole.captureSavestate());
        const b = boot();
        b.ole.reset();
        b.ole.recreateVTables();
        b.generator.restoreState(a.generator.captureState());
        const before = b.nextAllocation();
        b.ole.restoreSavestate(state);
        expect(before).toBe(b.nextAllocation());
        expect(bytes(b.ole.captureSavestate())).toBe(bytes(state));
        expect(b.handlers.get_Size!({}, memory, [font, 0x13400])).toBe(0);
        expect(Mem.readUint32(0x13400)).toBe(80000);
        expect(b.handlers.Invoke!({}, memory, [pic, 3, 0, 0, 2, 0x13500, 0x13600, 0, 0])).toBe(0);
        expect(Mem.readUint16(0x13608)).toBe(65535);
        expect(b.handlers.Release!({}, memory, [pic])).toBe(0);
    });

    test("a restore into a session that is not idle fails", () => {
        const saved = boot().ole.captureSavestate();
        const b = boot();
        const lib = loadTypeLib(b);
        expect(() => b.ole.restoreSavestate(saved)).toThrow(`oleaut32: the fresh session is not idle: type library 0x${lib.toString(16)} "SUN"`);
    });

    test("the registered participant migrates v1 arrays with no live Automation objects", () => {
        const b = boot();
        const undo = b.ole.registerSavestate();
        try {
            expect(savestateParticipants.coveredModules().has("oleaut32")).toBe(true);
            expect(savestateParticipants.schemas().oleaut32).toEqual({ version: 2, schemaHash: "25a2c7ae38661ff6" });
            const migration = savestateParticipants.migrationFor("oleaut32", { version: 1, schemaHash: "1dd6aade52f87f64" });
            const safeArrays = new Uint32Array([0x500000, 0x500040]);
            b.ole.restoreSavestate(migration!.migrate({ safeArrays }) as unknown as Oleaut32State);
            expect(b.ole.captureSavestate()).toEqual({ safeArrays, tables: [], types: { libraries: [], infos: [] } });
        } finally {
            undo();
        }
        expect(savestateParticipants.coveredModules().has("oleaut32")).toBe(false);
    });
});

describe("SAFEARRAY split allocation", () => {
    test("allocates zeroed data for a caller-supplied descriptor", () => {
        const b = boot();
        const psa = 0x3000;
        Mem.writeUint16(psa, 2);
        Mem.writeUint32(psa + 4, 4);
        Mem.writeUint32(psa + 16, 2);
        Mem.writeUint32(psa + 24, 3);
        const next = b.nextAllocation();
        memory.fill(0xff, next, next + 24);

        expect(b.ole.exports.SafeArrayAllocData!({}, memory, [psa])).toBe(0);
        const data = Mem.readUint32(psa + 12)!;
        expect(data).toBe(next);
        expect(memory.subarray(data, data + 24)).toEqual(new Uint8Array(24));
        expect([...b.ole.captureSavestate().safeArrays]).toEqual([psa, data]);
    });

    test("keeps locked descriptors intact and frees only the descriptor", () => {
        const b = boot();
        const psa = createArray(b, 2);
        Mem.writeUint32(psa + 8, 1);
        expect(b.ole.exports.SafeArrayDestroyDescriptor!({}, memory, [psa])).toBe(0x8002000d);
        expect(b.ole.exports.SafeArrayDestroy!({}, memory, [psa])).toBe(0x8002000d);
        expect(b.freed).toEqual([]);

        Mem.writeUint32(psa + 8, 0);
        expect(b.ole.exports.SafeArrayDestroyDescriptor!({}, memory, [psa])).toBe(0);
        expect(b.freed).toEqual([psa]);
        expect(b.ole.captureSavestate().safeArrays).toEqual(new Uint32Array(0));
    });
});

test("Automation error info survives interface changes and is retrieved once on the originating thread", () => {
    const { ole, handlers } = boot();
    const getThreadId = system.scheduler.getCurrentThreadId;
    let threadId = 1;
    system.scheduler.getCurrentThreadId = () => threadId;
    try {
        const out = 0x10100;
        const iid = 0x10200;
        const text = 0x10300;
        const call = (handler: Handler, ...args: number[]) => handler({}, memory, args);
        const infoGuid = "1cf2b120-547d-101b-8e65-08002b2bd119";
        const unknownGuid = "00000000-0000-0000-c000-000000000046";
        expect(call(ole.exports.CreateErrorInfo!, 0)).toBe(0x80070057);
        expect(call(ole.exports.GetErrorInfo!, 0, 0)).toBe(0x80070057);
        expect(call(ole.exports.CreateErrorInfo!, out)).toBe(0);
        const create = Mem.readUint32(out)!;
        expect(create).toBeGreaterThan(0);
        expect(() => ole.captureSavestate()).toThrow("live Automation error info");
        writeGuidToMem(memory, iid, infoGuid);
        expect(call(handlers.SetGUID, create, iid)).toBe(0);
        expect(call(handlers.QueryInterface, create, iid, out)).toBe(0);
        const info = Mem.readUint32(out)!;
        expect(info).not.toBe(create);

        const description = "Missing 路";
        for (let i = 0; i < description.length; i++) Mem.writeUint16(text + i * 2, description.charCodeAt(i));
        expect(call(handlers.SetDescription, create, text)).toBe(0);
        expect(call(handlers.SetHelpContext, create, 98)).toBe(0);
        expect(call(handlers.GetDescription, info, out)).toBe(0);
        const bstr = Mem.readUint32(out)!;
        expect(Mem.readUint32(bstr - 4)).toBe(description.length * 2);
        expect(new TextDecoder("utf-16le").decode(memory.subarray(bstr, bstr + description.length * 2))).toBe(description);
        call(ole.exports.SysFreeString!, bstr);
        expect(call(handlers.GetGUID, info, iid)).toBe(0);
        expect(readGuidFromMem(memory, iid)).toBe(infoGuid);
        expect(call(handlers.GetHelpContext, info, out)).toBe(0);
        expect(Mem.readUint32(out)).toBe(98);

        writeGuidToMem(memory, iid, unknownGuid);
        expect(call(handlers.QueryInterface, info, iid, out)).toBe(0);
        expect(Mem.readUint32(out)).toBe(create);
        expect(call(handlers.Release, create)).toBe(2);

        expect(call(ole.exports.SetErrorInfo!, 1, info)).toBe(0x80070057);
        expect(call(ole.exports.SetErrorInfo!, 0, info)).toBe(0);
        expect(call(handlers.Release, create)).toBe(2);
        expect(call(handlers.Release, info)).toBe(1);
        threadId = 2;
        expect(call(ole.exports.GetErrorInfo!, 0, out)).toBe(1);
        expect(Mem.readUint32(out)).toBe(0);
        threadId = 1;
        expect(call(ole.exports.GetErrorInfo!, 1, out)).toBe(0x80070057);
        expect(call(ole.exports.GetErrorInfo!, 0, out)).toBe(0);
        expect(Mem.readUint32(out)).toBe(info);
        expect(call(ole.exports.GetErrorInfo!, 0, out)).toBe(1);
        expect(call(handlers.Release, info)).toBe(0);
        expect(ole.captureSavestate().safeArrays.length).toBe(0);
    } finally {
        system.scheduler.getCurrentThreadId = getThreadId;
    }
});

test("typed SAFEARRAY descriptor and data have independent lifetimes across restore", () => {
    const b = boot();
    const api = (name: string, ...args: number[]) => b.ole.exports[name]!({} as never, memory, args);
    const allocation = b.nextAllocation();
    expect(api("SafeArrayAllocDescriptorEx", 17, 1, 0x2100)).toBe(0);
    const psa = Mem.readUint32(0x2100)!;
    expect(Mem.readUint16(psa)).toBe(1);
    expect(Mem.readUint32(psa - 4)).toBe(17);
    expect(Mem.readUint32(psa + 4)).toBe(1);
    Mem.writeUint32(psa + 16, 20);
    expect(api("SafeArrayAllocData", psa)).toBe(0);
    const data = Mem.readUint32(psa + 12)!;
    expect(data).toBeGreaterThan(psa);
    const saved = b.ole.captureSavestate();
    b.ole.restoreSavestate(saved);
    Mem.writeUint32(psa + 8, 1);
    expect(api("SafeArrayDestroyData", psa)).toBe(0x8002000d);
    expect(b.freed).not.toContain(data);
    Mem.writeUint32(psa + 8, 0);
    expect(api("SafeArrayDestroyData", psa)).toBe(0);
    expect(Mem.readUint32(psa + 12)).toBe(0);
    expect(api("SafeArrayDestroyDescriptor", psa)).toBe(0);
    expect(b.freed.slice(-2)).toEqual([data, allocation]);
    expect(b.ole.captureSavestate().safeArrays.length).toBe(0);
});

test("SafeArrayRedim keeps existing elements, clears the extension and respects locks", () => {
    const b = boot();
    const psa = createArray(b, 2);
    const old = Mem.readUint32(psa + 12)!;
    Mem.writeUint32(old, 0x1234);
    Mem.writeUint32(old + 4, 0x4567);
    Mem.writeUint32(0x2100, 5);
    Mem.writeUint32(0x2104, 1);
    const redim = () => b.ole.exports.SafeArrayRedim!({} as never, memory, [psa, 0x2100]);
    Mem.writeUint32(psa + 8, 1);
    expect(redim()).toBe(0x8002000d);
    Mem.writeUint32(psa + 8, 0);
    expect(redim()).toBe(0);
    const data = Mem.readUint32(psa + 12)!;
    expect([0,4,8,12,16].map(i => Mem.readUint32(data + i))).toEqual([0x1234,0x4567,0,0,0]);
    expect(Mem.readUint32(psa + 20)).toBe(1);
    expect(b.freed).toContain(old);
    Mem.writeUint32(0x2100, 1);
    expect(redim()).toBe(0);
    expect(Mem.readUint32(Mem.readUint32(psa + 12)!)).toBe(0x1234);
    expect(b.freed).toContain(data);
});

import { decodeFont, encodeFont } from "../../src/worker/modules/oleaut32-font";
import { pictureIcon } from "../../src/worker/modules/oleaut32-picture";
import { readMsftLibrary } from "../../src/worker/core/com/typelib/msft";
import { Comctl32 } from "../../src/worker/modules/comctl32";

test("StdFont stream, clone independence and COM lifetime", () => {
    const b = boot();
    const data = Uint8Array.of(1, 0, 0, 6, 144, 1, 128, 56, 1, 0, 4, 84, 101, 115, 116);
    memory.set(data, 0x13000);
    expect(decodeFont(memory, 0x13000, 0x13100)).toBe(true);
    writeGuidToMem(memory, 0x13200, "bef6e002-a874-101a-8bba-00aa00300cab");
    expect(b.ole.exports.OleCreateFontIndirect!({}, memory, [0x13100, 0x13200, 0x13300])).toBe(0);
    const p = Mem.readUint32(0x13300)!;
    expect(encodeFont(memory, p)).toEqual(data);
    expect(b.handlers.Clone!({}, memory, [p, 0x13304])).toBe(0);
    const q = Mem.readUint32(0x13304)!;
    expect(b.handlers.IsEqual!({}, memory, [p, q])).toBe(0);
    expect(b.handlers.put_Size!({}, memory, [q, 90000, 0])).toBe(0);
    expect(b.handlers.IsEqual!({}, memory, [p, q])).toBe(1);
    expect(encodeFont(memory, p)).toEqual(data);
    for (const obj of [p, q]) expect(b.handlers.Release!({}, memory, [obj])).toBe(0);
    memory[0x1300a] = 32;
    expect(decodeFont(memory, 0x13000, 0x13100)).toBe(false);
});

test("blank picture exposes IPictureDisp properties without taking a handle", () => {
    const b = boot();
    writeGuidToMem(memory, 0x13100, "7bf80980-bf32-101a-8bbb-00aa00300cab");
    expect(b.ole.exports.OleCreatePictureIndirect!({}, memory, [0, 0x13100, 0, 0x13200])).toBe(0);
    const p = Mem.readUint32(0x13200)!;
    const release = b.handlers.Release!;
    writeGuidToMem(memory, 0x13100, "7bf80981-bf32-101a-8bbb-00aa00300cab");
    expect(b.handlers.QueryInterface!({}, memory, [p, 0x13100, 0x13204])).toBe(0);
    const q = Mem.readUint32(0x13204)!;
    expect(b.handlers.Invoke!({}, memory, [q, 3, 0, 0, 2, 0x13400, 0x13300, 0, 0])).toBe(0);
    expect(Mem.readUint16(0x13300)).toBe(2);
    expect(Mem.readUint16(0x13308)).toBe(65535);
    expect(b.handlers.Release!({}, memory, [q])).toBe(1);
    expect(release({}, memory, [p])).toBe(0);
    expect(pictureIcon(Uint8Array.of(108, 116, 0, 0, 20, 0, 0, 0), 0, 0)).toBeNull();
});

test("ImageList_ReplaceIcon appends at -1 and returns the new index", () => {
    const control = new Comctl32();
    control.initialize({} as never);
    const api = control.exports as Record<string, Handler>;
    const list = api.ImageList_Create!({}, memory, [16, 16, 0, 4, 1]);
    for (let i = 0; i < 2; i++) expect(api.ImageList_ReplaceIcon!({}, memory, [list, 0xffffffff, 42])).toBe(i);
    expect(api.ImageList_ReplaceIcon!({}, memory, [list, 0, 43])).toBe(0);
    expect(api.ImageList_GetImageCount!({}, memory, [list])).toBe(2);
});

test("MSFT segment offsets are relative to the resource, with bounded names", () => {
    const data = new Uint8Array(356);
    const v = new DataView(data.buffer);
    for (const [pos, value] of [[0, 0x5446534d], [4, 0x10002], [164, 324], [168, 16], [196, 340], [200, 16]]) {
        v.setUint32(pos!, value!, true);
    }
    data.set([4, 0, 0, 0, 84, 101, 115, 116], 348);
    expect(readMsftLibrary(data, "a.tlb")?.name).toBe("Test");
    const shared = new Uint8Array(new SharedArrayBuffer(data.length));
    shared.set(data);
    expect(readMsftLibrary(shared, "a.tlb")?.name).toBe("Test");
    for (const n of [0, 84, 290, 350, 355]) expect(readMsftLibrary(data.subarray(0, n), "a.tlb")).toBeNull();
    data[348] = 5;
    expect(readMsftLibrary(data, "a.tlb")).toBeNull();
});

test("MSFT imports resolve the external OLE_COLOR alias by GUID", () => {
    const data = new Uint8Array(548);
    const v = new DataView(data.buffer);
    // Directory at 88, one interface, one imported alias, two GUIDs, name,
    // type description, then one HRESULT property setter and its parameter.
    for (const [pos, value] of [[0, 0x5446534d], [4, 0x10002], [32, 1],
        [88, 328], [92, 100], [104, 428], [108, 12], [168, 440], [172, 32],
        [200, 472], [204, 16], [232, 488], [236, 8], [328, 4], [332, 496], [352, 1],
        [428, 0x6010000], [436, 16], [488, 0x7fff001d], [492, 1], [496, 36],
        [500, 36], [504, 25], [512, 28], [516, 0x420], [520, 1], [532, 1], [536, -501]]) {
        v.setUint32(pos!, value!, true);
    }
    writeGuidToMem(data, 456, "66504301-be0f-101a-8bbb-00aa00300cab");
    data.set([4, 0, 0, 0, 84, 101, 115, 116], 480);
    const type = () => readMsftLibrary(data, "test.tlb")?.types[0]?.methods?.[0]?.args[0]?.type;
    expect(type()).toBe(19);
    v.setUint32(436, 32, true);
    expect(type()).toBe(0);
});

import { invokeMember } from "../../src/worker/core/com/typelib/invoke";

test("reading a StdFont property leaves the font clean, writing one makes it dirty", () => {
    const b = boot();
    writeGuidToMem(memory, 0x13200, "bef6e002-a874-101a-8bba-00aa00300cab");
    expect(b.ole.exports.OleCreateFontIndirect!({}, memory, [0, 0x13200, 0x13300])).toBe(0);
    const p = Mem.readUint32(0x13300)!;
    const { get_Bold, get_Charset, put_Bold, QueryInterface } = b.handlers;
    writeGuidToMem(memory, 0x13200, "00000109-0000-0000-c000-000000000046");
    expect(QueryInterface!({}, memory, [p, 0x13200, 0x13304])).toBe(0);
    const isDirty = () => b.handlers.IsDirty!({}, memory, [Mem.readUint32(0x13304)!]);
    for (const get of [get_Bold, get_Charset]) expect(get!({}, memory, [p, 0x13400])).toBe(0);
    expect(isDirty()).toBe(1);
    expect(put_Bold!({}, memory, [p, 1])).toBe(0);
    expect(isDirty()).toBe(0);
});
test("ITypeInfo::Invoke passes any value to a VARIANT parameter unchanged", () => {
    boot();
    const calls: number[][] = [];
    const dispatcher = (system.process as unknown as { dispatcher: Record<string, unknown> }).dispatcher;
    dispatcher.callbackManager = { invokeCallback: (_fn: number, args: number[]) => { calls.push(args); return { callbackId: 1 }; } };
    const object = 0x14000, table = 0x14100, params = 0x14200, arg = 0x14300;
    Mem.writeUint32(object, table);
    Mem.writeUint32(table + 28, 0x15000);
    Mem.writeUint32(params, arg);
    Mem.writeUint32(params + 8, 1);
    Mem.writeUint32(0x16000, 0x15100);
    const entry = { name: "I", guid: "", kind: 4 as const,
        methods: [{ id: 1, offset: 28, flags: 1, name: "M", args: [{ type: 12, flags: 1 }] }] };
    for (const type of [3, 8]) {
        Mem.writeUint32(arg, type);
        Mem.writeUint32(arg + 8, 5);
        invokeMember({ esp: 0x16000 } as never, memory, [0, object, 1, 1, params, 0, 0, 0], entry);
        expect(calls.pop()).toEqual([object, type, 0, 5, 0]);
    }
});

test("IPicture selects its bitmap and renders HIMETRIC source bounds into the destination DC", () => {
    const b = boot();
    const gdi = system.gdiContext;
    const calls: number[][] = [], deleted: number[] = [];
    const selected = new Map<number, number>();
    const originals = Object.getOwnPropertyDescriptors(gdi);
    const temporary = {
        createCompatibleDC: () => 92,
        selectObject: (dc: number, handle: number) => { selected.set(dc, handle); return 1; },
        getDCSelectedBitmap: (dc: number) => selected.get(dc) ?? 0,
        stretchBlt: (...args: number[]) => { calls.push(args); return true; },
        deleteDC: (dc: number) => { deleted.push(dc); return selected.delete(dc); },
    };
    const h = system.resourceProvider.registerUserObject({ type: "BITMAP", width: 96, height: 48, loading: false });
    try {
        Object.assign(gdi, temporary);
        writeGuidToMem(memory, 0x13200, "7bf80980-bf32-101a-8bbb-00aa00300cab");
        Mem.writeUint32(0x13400, 20);
        Mem.writeUint32(0x13404, 1);
        Mem.writeUint32(0x13408, h);
        expect(b.ole.exports.OleCreatePictureIndirect!({}, memory, [0x13400, 0x13200, 0, 0x13300])).toBe(0);
        const p = Mem.readUint32(0x13300)!;
        const render = () => b.handlers.Render!({}, memory, [p, 91, 4, 8, 24, 12, 1270, 1270, 1270, -635 >>> 0, 0]);
        expect(render()).toBe(0);
        expect(calls[0]).toEqual([91, 4, 8, 24, 12, 92, 48, 0, 48, 24, 0xcc0020]);
        expect(b.handlers.SelectPicture!({}, memory, [p, 93, 0x13500, 0x13504])).toBe(0);
        expect(Mem.readUint32(0x13500)).toBe(0);
        expect(Mem.readUint32(0x13504)).toBe(h);
        expect(b.handlers.get_CurDC!({}, memory, [p, 0x13500])).toBe(0);
        expect(Mem.readUint32(0x13500)).toBe(93);
        expect(render()).toBe(0);
        expect(calls[1]![5]).toBe(93);
        expect(deleted).toEqual([92]);
        expect(b.handlers.Release!({}, memory, [p])).toBe(0);
    } finally {
        system.resourceProvider.unregisterUserObject(h);
        for (const key of Object.keys(temporary)) {
            const original = Object.getOwnPropertyDescriptor(originals, key)?.value;
            if (original) Object.defineProperty(gdi, key, original);
            else Reflect.deleteProperty(gdi, key);
        }
    }
});

test("SafeArrayDestroyData clears static storage in place across repeated use and restore", () => {
    const b = boot();
    const psa = 0x3000;
    const api = (name: string) => b.ole.exports[name]!({} as never, memory, [psa]);
    Mem.writeUint32(psa, 0x00920002);
    Mem.writeUint32(psa + 4, 2);
    Mem.writeUint32(psa + 16, 3);
    Mem.writeUint32(psa + 24, 2);
    expect(api("SafeArrayAllocData")).toBe(0);
    const data = Mem.readUint32(psa + 12)!;
    b.ole.restoreSavestate(b.ole.captureSavestate());
    for (let i = 0; i < 2; i++) {
        memory.fill(123, data, data + 13);
        Mem.writeUint32(psa + 8, 1);
        expect(api("SafeArrayDestroyData")).toBe(0x8002000d);
        expect(memory[data]).toBe(123);
        Mem.writeUint32(psa + 8, 0);
        expect(api("SafeArrayDestroyData")).toBe(0);
        expect(Mem.readUint32(psa + 12)).toBe(data);
        expect(memory.slice(data, data + 12)).toEqual(new Uint8Array(12));
        expect(memory[data + 12]).toBe(123);
        expect(b.freed).not.toContain(data);
    }
});

test("static SAFEARRAY validates external storage before clearing elements", () => {
    const b = boot();
    const psa = 0x3000;
    const clear = () => b.ole.exports.SafeArrayDestroyData!({} as never, memory, [psa]);
    Mem.writeUint32(psa, 0x00020001);
    Mem.writeUint32(psa + 4, 4);
    Mem.writeUint32(psa + 12, 0x4000);
    Mem.writeUint32(psa + 16, 0xffffffff);
    Mem.writeUint32(0x4000, 7);
    expect(clear()).toBe(0x80070057);
    expect(Mem.readUint32(0x4000)).toBe(7);
    Mem.writeUint32(psa + 16, 1);
    expect(clear()).toBe(0);
    expect(Mem.readUint32(0x4000)).toBe(0);
    expect(Mem.readUint32(psa + 12)).toBe(0x4000);
});

test("font property connections retain the queried sink, notify it and release it exactly once", () => {
    const b = boot();
    const iid = 0x13300, out = iid + 16, esp = 0x20000;
    const ctx = { esp };
    Mem.writeUint32(esp, 0x12000);
    const calls: { fn: number; args: number[]; complete: (result: number) => number }[] = [];
    const dispatcher = system.process!.dispatcher;
    Object.assign(dispatcher, { callbackManager: {
        invokeCallback(fn: number, args: number[], ...rest: unknown[]) {
            const options = rest.at(-1) as { directThunkReturn: { complete: (result: number) => number } };
            calls.push({ fn, args, complete: options.directThunkReturn.complete });
            return { callbackId: calls.length };
        },
    } });
    writeGuidToMem(memory, iid, "bef6e002-a874-101a-8bba-00aa00300cab");
    expect(b.ole.exports.OleCreateFontIndirect!(ctx, memory, [0, iid, out])).toBe(0);
    const font = Mem.readUint32(out)!;
    writeGuidToMem(memory, iid, "b196b284-bab4-101a-b69c-00aa00341d07");
    expect(b.handlers.QueryInterface!(ctx, memory, [font, iid, out])).toBe(0);
    const container = Mem.readUint32(out)!;
    expect(b.handlers.FindConnectionPoint!(ctx, memory, [container, iid, out])).toBe(0x80040200);
    expect(Mem.readUint32(out)).toBe(0);
    const sinkId = "9bfbbc02-eff1-101a-84ed-00aa00341d07";
    writeGuidToMem(memory, iid, sinkId);
    expect(b.handlers.FindConnectionPoint!(ctx, memory, [container, iid, out])).toBe(0);
    const point = Mem.readUint32(out)!;
    const unknown = 0x15000, sink = 0x15100;
    Mem.writeUint32(unknown, 0x16000);
    Mem.writeUint32(0x16000, 0x17000);
    Mem.writeUint32(sink, 0x16100);
    Mem.writeUint32(0x16108, 0x17040);
    Mem.writeUint32(0x1610c, 0x17080);
    b.handlers.Advise!(ctx, memory, [point, unknown, out]);
    expect(calls[0]!.fn).toBe(0x17000);
    expect(readGuidFromMem(memory, calls[0]!.args[1]!)).toBe(sinkId);
    Mem.writeUint32(calls[0]!.args[2]!, sink);
    expect(calls[0]!.complete(0)).toBe(0);
    const cookie = Mem.readUint32(out)!;
    expect(cookie).toBeGreaterThan(0);
    b.ole.restoreSavestate(b.ole.captureSavestate());
    b.handlers.put_Size!(ctx, memory, [font, 90000, 0]);
    expect(calls[1]!.fn).toBe(0x17080);
    expect(calls[1]!.args).toEqual([sink, 2]);
    expect(calls[1]!.complete(0)).toBe(0);
    b.handlers.Unadvise!(ctx, memory, [point, cookie]);
    expect(calls[2]!.fn).toBe(0x17040);
    expect(calls[2]!.args).toEqual([sink]);
    expect(calls[2]!.complete(0)).toBe(0);
    expect(b.handlers.Unadvise!(ctx, memory, [point, cookie])).toBe(0x80040200);
    expect(b.handlers.put_Size!(ctx, memory, [font, 110000, 0])).toBe(0);
    expect(calls).toHaveLength(3);
});
