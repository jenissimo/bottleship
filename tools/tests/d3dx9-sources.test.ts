// The D3DX functions that find a picture, an effect or a shader themselves: in a resource of a module or in a
// file. Which types they look for, and every error, is what d3dx9_43.dll answers on Windows.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { d3dx9Module } from "../../src/worker/api/d3dx9.api";
import { System } from "../../src/worker/core/system";
import { ThunkGenerator } from "../../src/worker/core/thunking/thunk-generator";
import { D3dx9 } from "../../src/worker/modules/d3dx9";
import { makeRig, scopeRigToFile, type Rig } from "./helpers/d3d9-savestate-rig";
import { preserveComReleaseTracking, preserveComVtableOwners } from "./helpers/scoped-process-state";

scopeRigToFile();
preserveComReleaseTracking();
preserveComVtableOwners();

const D3D_OK = 0, INVALIDCALL = 0x8876086c, INVALIDDATA = 0x88760b59, E_FAIL = 0x80004005, DEFAULT = 0xffffffff;
const RT_BITMAP = 2, RT_RCDATA = 10;
const FILE_BMP = 0, FILE_DDS = 4, FILE_DIB = 6;
const OUT = 0x300, ERRORS = 0x304, TABLE = 0x308, INFO = 0x320, RECT = 0x380, LOCK = 0x3c0, ESP = 0x2000;
const MODULE = 0x200000, STUBS = 0x300000, GUEST = 0x3f0000;
/** Above 0xffff: below it a name of a resource is a number. */
const TEXT = 0x3d0000;

/** technique One { pass P0 { ZEnable = false; } } technique Two { pass P0 { } }, with float4 tint. */
const EFFECT = Buffer.from(
    "AQn//nwAAAAAAAAAAwAAAAEAAAAwAAAAAAAAAAAAAAAEAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAFAAAAdGludAAAAAAAAAAAAgAAAAIAAAAAAAAAAAAAAAAAAAABAAAAAQAA" +
    "AAMAAABQMAAABAAAAE9uZQADAAAAUDAAAAQAAABUd28AAQAAAAIAAAACAAAAAQAAAAQAAAAgAAAAAAAAAAAAAABkAAAAAAAAAAEAAABcAAAAAAAAAAEAAAAAAAAAAAAAAEAAAAA8" +
    "AAAAdAAAAAAAAAABAAAAbAAAAAAAAAAAAAAAAAAAAAAAAAA=", "base64");

const system = System.getInstance();
const saved = { scheduler: system.scheduler, fileSystem: system.fileSystem };
let rig: Rig;
let files: Map<string, Uint8Array>;
/** What the guest has: functions by their address. */
let guest: Map<number, (...args: number[]) => number | Promise<number>>;
let addresses: Map<string, number>;
let calls: { fn: number; args: number[]; complete(eax: number): number | null }[];
let compiles: { text: string; defines: number; include: number; entry: number; profile: string; flags: number }[];
let blobs: Map<number, { refs: number }>;
let allocated: Set<number>;
let depth: number;

const view = () => new DataView(rig.mem.buffer);
const poke = (at: number, ...words: number[]) => words.forEach((word, i) => view().setUint32(at + i * 4, word, true));
const text = (at: number, wide = false) => {
    let out = "";
    for (let i = at; ; i += wide ? 2 : 1) {
        const c = wide ? view().getUint16(i, true) : rig.mem[i]!;
        if (!c) return out;
        out += String.fromCharCode(c);
    }
};
const put = (words: string, wide = false, at = TEXT): number => {
    [...words, "\0"].forEach((c, i) => wide ? view().setUint16(at + i * 2, c.charCodeAt(0), true) : rig.mem[at + i] = c.charCodeAt(0));
    return at;
};
const bytes = (words: string) => Uint8Array.from(words, c => c.charCodeAt(0));

function define(name: string, run: (...args: number[]) => number | Promise<number>): number {
    const address = GUEST + guest.size * 16;
    guest.set(address, run);
    addresses.set(name.toLowerCase(), address);
    return address;
}

/** Runs the thunk and all that it asks of the guest. */
async function call(name: string, ...args: number[]): Promise<number> {
    const esp = ESP - 0x100 * depth++;
    poke(esp, 0x1000);
    try {
        let result: unknown = await rig.exports[name]!({ esp } as never, rig.mem, args as never);
        while (typeof result === "object") {
            const { fn, args: given, complete } = calls.pop()!;
            const stub = (system.process!.thunkGenerator as ThunkGenerator).getStubByAddress(fn);
            const run = guest.get(fn) ?? (stub && ((...a: number[]) => call(stub.functionName, ...a)));
            if (!run) throw new Error(`the guest has nothing at 0x${fn.toString(16)}`);
            const done = complete(await run(...given));
            if (done !== null) result = done;
        }
        return Number(result) >>> 0;
    } finally {
        depth--;
    }
}

function blob(content: Uint8Array): number {
    const at = system.process!.memory.alloc(8 + content.length, "HEAP", "rw");
    poke(at, addresses.get("blob vtable")!);
    rig.mem.set(content, at + 8);
    blobs.set(at, { refs: 1 });
    guest.set(at, () => content.length);
    return at;
}

/** Answers as the compiler does: `bad` is an error, and a line `#include "name"` is replaced with the file. */
async function compile(source: number, length: number, _name: number, defines: number, include: number, entry: number, profile: number,
    flags: number, _flags2: number, code: number, errors: number): Promise<number> {
    const slot = (i: number) => rig.u32(rig.u32(include) + i * 4);
    const method = (i: number) => (system.process!.thunkGenerator as ThunkGenerator).getStubByAddress(slot(i))!.functionName;
    const expand = async (at: number, size: number, parent: number): Promise<string | null> => {
        let result = "";
        for (const line of Buffer.from(rig.mem.slice(at, at + size)).toString("latin1").split("\n")) {
            const name = /#include "(.*)"/.exec(line)?.[1];
            if (!name) { result += line; continue; }
            if (!include) return null;
            const scratch = 0x700;
            if (await call(method(0), include, 0, put(name, false, 0x740), parent, scratch, scratch + 4)) return null;
            const inner = rig.u32(scratch), part = await expand(inner, rig.u32(scratch + 4), inner);
            await call(method(1), include, inner);
            if (part === null) return null;
            result += part;
        }
        return result;
    };
    const whole = await expand(source, length, 0);
    compiles.push({ text: whole ?? "", defines, include, entry, profile: text(profile), flags });
    if (whole === null || whole.includes("bad")) {
        poke(errors, blob(bytes("error X3000\0")));
        return E_FAIL;
    }
    poke(code, blob(profile && text(profile) === "fx_2_0" ? EFFECT : Uint8Array.of(0, 2, 0xfe, 0xff, 0xff, 0xff, 0, 0)));
    return 0;
}

beforeEach(async () => {
    rig = await makeRig({ split: false });
    files = new Map();
    guest = new Map();
    addresses = new Map();
    calls = [];
    compiles = [];
    blobs = new Map();
    allocated = new Set();
    depth = 0;

    const open = new Map<number, { path: string; at: number }>();
    define("kernel32:CreateFileW", path => {
        const name = text(path, true);
        if (!files.has(name.toLowerCase())) return 0xffffffff;
        open.set(0x100 + open.size, { path: name.toLowerCase(), at: 0 });
        return 0x100 + open.size - 1;
    });
    define("kernel32:GetFileSize", file => files.get(open.get(file)!.path)!.length);
    define("kernel32:ReadFile", (file, to, size, count) => {
        rig.mem.set(files.get(open.get(file)!.path)!.subarray(0, size), to);
        poke(count, size);
        return 1;
    });
    define("kernel32:CloseHandle", file => Number(open.delete(file)));
    define("kernel32:LoadLibraryA", name => text(name) === "d3dcompiler_43.dll" && addresses.has("compiler") ? 0x5000 : 0);
    define("kernel32:GetProcAddress", (_module, name) => text(name) === "D3DCompile" ? addresses.get("compiler")! :
        text(name) === "D3DAssemble" ? addresses.get("assembler") ?? 0 : 0);
    define("compiler", compile as never);
    const nothing = define("nothing", () => { throw new Error("no such method"); });
    addresses.set("blob vtable", 0x3e0000);
    poke(0x3e0000, nothing, nothing,
        define("Release", self => --blobs.get(self)!.refs), define("GetBufferPointer", self => self + 8), define("GetBufferSize", self => guest.get(self)!()));

    const generator = new ThunkGenerator();
    generator.setBaseAddress(STUBS);
    generator.getExportAddress = name => addresses.get(name.toLowerCase());
    const { memory } = system.process!, { alloc } = memory;
    memory.alloc = ((...args: Parameters<typeof alloc>) => {
        const at = alloc(...args);
        allocated.add(at);
        return at;
    }) as typeof alloc;
    Object.assign(memory, { free: (at: number) => { if (!allocated.delete(at)) throw new Error(`0x${at.toString(16)} is not allocated`); }, allocAt: () => undefined });
    const callbackManager = {
        invokeCallback: (fn: number, args: number[], ...rest: unknown[]) => {
            calls.push({ fn, args, complete: (rest[5] as { directThunkReturn: { complete(eax: number): number | null } }).directThunkReturn.complete });
            return { callbackId: calls.length };
        },
    };
    Object.assign(system.process!, {
        dispatcher: { callbackManager, thunkGenerator: generator, registerModule() {}, applyPendingRegistrations() {} }, thunkGenerator: generator, resetGeneration: 0,
    });
    system.scheduler = { getCurrentThreadId: () => 1 } as never;
    system.fileSystem = {
        open: async (path: string) => files.has(path.replace(/\//g, "\\").toLowerCase()) ? { path: path.replace(/\//g, "\\").toLowerCase() } : null,
        getFileSize: (path: string) => files.get(path)!.length,
        read: async ({ path }: { path: string }) => files.get(path)!,
    } as never;
    const d3dx = new D3dx9();
    d3dx.reset();
    d3dx.initialize(system.process!);
    Object.assign(rig.exports, d3dx.exports);
});
afterEach(() => {
    rig.off();
    system.scheduler = saved.scheduler;
    system.fileSystem = saved.fileSystem;
});

/** A module at MODULE with these resources. Names of the raw type are upper case, as a resource compiler writes them. */
function module(...resources: [type: number, name: number | string, content: Uint8Array][]): number {
    const at = MODULE, directory = 0x400;
    view().setUint16(at, 0x5a4d, true);
    poke(at + 0x3c, 0x80);
    poke(at + 0x80, 0x4550);
    view().setUint16(at + 0x98, 0x10b, true);
    poke(at + 0x98 + 112, directory, 0x1000);
    let next = 0, data = 0x2000;
    const base = at + directory;
    const table = (entries: [number | string, () => number][]): number => {
        const here = next;
        next += 16 + entries.length * 8;
        const named = entries.filter(([id]) => typeof id === "string").length;
        view().setUint16(base + here + 12, named, true);
        view().setUint16(base + here + 14, entries.length - named, true);
        [...entries].sort(([a], [b]) => Number(typeof a === "number") - Number(typeof b === "number")).forEach(([id, target], i) => {
            let key = id as number;
            if (typeof id === "string") {
                key = 0x80000000 + next;
                view().setUint16(base + next, id.length, true);
                [...id].forEach((c, k) => view().setUint16(base + next + 2 + k * 2, c.charCodeAt(0), true));
                next += 2 + id.length * 2 + (id.length & 1 ? 0 : 2);
            }
            const offset = target();
            poke(base + here + 16 + i * 8, key, offset);
        });
        return here;
    };
    table([...new Set(resources.map(([type]) => type))].map(type => [type, () => 0x80000000 + table(
        resources.filter(r => r[0] === type).map(([, name, content]) => [name, () => 0x80000000 + table([[1033, () => {
            const entry = next;
            next += 16;
            rig.mem.set(content, at + data);
            poke(base + entry, data, content.length);
            data += (content.length + 15) & ~15;
            return entry;
        }]])]))]));
    return at;
}

/** The colour of the pixel (x, 0) from the top is `colors[x]`, all others are 0. */
function dib(width: number, height: number, bits: 24 | 32, ...colors: number[]): Uint8Array {
    const pitch = Math.ceil(width * bits / 32) * 4, out = new Uint8Array(40 + pitch * height), info = new DataView(out.buffer);
    [40, width, height].forEach((word, i) => info.setUint32(i * 4, word, true));
    info.setUint16(12, 1, true);
    info.setUint16(14, bits, true);
    colors.forEach((color, x) => { for (let k = 0; k < bits / 8; k++) out[40 + pitch * (height - 1) + x * bits / 8 + k] = color >>> k * 8; });
    return out;
}
function bmp(...args: Parameters<typeof dib>): Uint8Array {
    const inner = dib(...args), out = new Uint8Array(14 + inner.length);
    out.set([0x42, 0x4d]);
    out[10] = 54;
    out.set(inner, 14);
    return out;
}
function dds(width: number, height: number, color: number, caps2 = 0, faces = 1): Uint8Array {
    const out = new Uint8Array(128 + width * height * 4 * faces), file = new DataView(out.buffer);
    for (const [at, word] of [[0, 0x20534444], [4, 124], [12, height], [16, width], [28, 1], [76, 32], [80, 0x41], [88, 32],
        [92, 0xff0000], [96, 0xff00], [100, 0xff], [104, 0xff000000], [112, caps2]] as const) file.setUint32(at, word, true);
    for (let at = 128; at < out.length; at += 4) file.setUint32(at, color, true);
    return out;
}

const imageInfo = () => {
    const [width, height, , levels, , type, file] = Array.from({ length: 7 }, (_, i) => rig.u32(INFO + i * 4));
    return { width, height, levels, type, file };
};
async function pixels(texture: number, count = 1): Promise<number[]> {
    expect(await call("IDirect3DTexture9_LockRect", texture, 0, LOCK, 0, 0)).toBe(D3D_OK);
    const out = Array.from({ length: count }, (_, i) => rig.u32(rig.u32(LOCK + 4) + i * 4));
    expect(await call("IDirect3DTexture9_UnlockRect", texture, 0)).toBe(D3D_OK);
    return out;
}
/** Names of the techniques of the effect at OUT. */
async function techniques(): Promise<string[]> {
    const effect = rig.u32(OUT), names: string[] = [];
    for (let i = 0; ; i++) {
        const handle = await call("ID3DXEffect_GetTechnique", effect, i);
        if (!handle) return names;
        expect(await call("ID3DXEffect_GetTechniqueDesc", effect, handle, INFO)).toBe(D3D_OK);
        names.push(text(rig.u32(INFO)));
    }
}

describe("pictures from resources", () => {
    test("a bitmap comes before raw data with the same name", async () => {
        const at = module([RT_BITMAP, 1, dib(2, 2, 24, 0x112233)], [RT_RCDATA, 1, dds(4, 4, 0xff445566)], [RT_RCDATA, 2, dds(8, 4, 0x80445566)]);
        expect(await call("D3DXGetImageInfoFromResourceW", at, 1, INFO)).toBe(D3D_OK);
        expect(imageInfo()).toEqual({ width: 2, height: 2, levels: 1, type: 3, file: FILE_DIB });
        expect(await call("D3DXGetImageInfoFromResourceA", at, 2, INFO)).toBe(D3D_OK);
        expect(imageInfo()).toEqual({ width: 8, height: 4, levels: 1, type: 3, file: FILE_DDS });

        expect(await call("D3DXCreateTextureFromResourceW", rig.devicePtr, at, 1, OUT)).toBe(D3D_OK);
        expect(await pixels(rig.u32(OUT), 2)).toEqual([0xff112233, 0xff000000]);
        expect(await call("D3DXCreateTextureFromResourceA", rig.devicePtr, at, 2, OUT)).toBe(D3D_OK);
        expect(await pixels(rig.u32(OUT))).toEqual([0x80445566]);
    });

    test("a name can be text, in any case, or #number", async () => {
        const at = module([RT_RCDATA, "LOGO", bmp(3, 1, 24, 0x010203)], [RT_RCDATA, 7, dds(4, 4, 1)]);
        for (const [suffix, wide] of [["A", false], ["W", true]] as const) {
            expect(await call(`D3DXGetImageInfoFromResource${suffix}`, at, put("logo", wide), INFO)).toBe(D3D_OK);
            expect(imageInfo()).toEqual({ width: 3, height: 1, levels: 1, type: 3, file: FILE_BMP });
            expect(await call(`D3DXGetImageInfoFromResource${suffix}`, at, put("#7", wide), INFO)).toBe(D3D_OK);
            expect(imageInfo().file).toBe(FILE_DDS);
        }
    });

    test("the Ex form takes its arguments behind the resource and tells of the file", async () => {
        const at = module([RT_RCDATA, 1, dds(4, 4, 0xff010203)]);
        expect(await call("D3DXCreateTextureFromResourceExW", rig.devicePtr, at, 1, DEFAULT, DEFAULT, 1, 0, DEFAULT, 2, DEFAULT, DEFAULT, 0, INFO, 0, OUT)).toBe(D3D_OK);
        expect(imageInfo()).toEqual({ width: 4, height: 4, levels: 1, type: 3, file: FILE_DDS });
        expect(await call("IDirect3DTexture9_GetLevelCount", rig.u32(OUT))).toBe(1);
        expect(await call("IDirect3DTexture9_GetLevelDesc", rig.u32(OUT), 0, INFO)).toBe(D3D_OK);
        expect(rig.u32(INFO + 12)).toBe(2);     // Pool, D3DPOOL_SYSTEMMEM as asked for
    });

    test("cubes and volumes come from resources as well", async () => {
        const at = module([RT_RCDATA, 1, dds(4, 4, 0xff010203, 0xfe00, 6)], [RT_RCDATA, 2, dds(4, 4, 0xff010203, 0x200000)]);
        expect(await call("D3DXCreateCubeTextureFromResourceA", rig.devicePtr, at, 1, OUT)).toBe(D3D_OK);
        expect(await call("IDirect3DCubeTexture9_GetLevelCount", rig.u32(OUT))).toBe(1);
        expect(await call("D3DXCreateVolumeTextureFromResourceA", rig.devicePtr, at, 2, OUT)).toBe(D3D_OK);
        expect(await call("IDirect3DVolumeTexture9_GetLevelCount", rig.u32(OUT))).toBe(1);
    });

    test("what is not there is no data", async () => {
        const at = module([RT_RCDATA, 1, bytes("garbage, nothing else")]);
        for (const name of [1, 2, 0]) {
            expect(await call("D3DXGetImageInfoFromResourceW", at, name, INFO)).toBe(INVALIDDATA);
            expect(await call("D3DXCreateTextureFromResourceW", rig.devicePtr, at, name, OUT)).toBe(INVALIDDATA);
        }
        expect(await call("D3DXCreateCubeTextureFromResourceW", rig.devicePtr, at, 2, OUT)).toBe(INVALIDDATA);
        expect(await call("D3DXCreateVolumeTextureFromResourceW", rig.devicePtr, at, 2, OUT)).toBe(INVALIDDATA);
    });
});

describe("the fourth byte of a bitmap with 32 bits", () => {
    const texture = async (file: Uint8Array) => {
        rig.mem.set(file, 0x4000);
        expect(await call("D3DXCreateTextureFromFileInMemory", rig.devicePtr, 0x4000, file.length, OUT)).toBe(D3D_OK);
        return pixels(rig.u32(OUT), 2);
    };
    test("is no alpha when it is 0 in every pixel", async () => expect(await texture(bmp(2, 1, 32, 0x00112233, 0x00445566))).toEqual([0xff112233, 0xff445566]));
    test("is alpha when a pixel has some", async () => expect(await texture(bmp(2, 1, 32, 0x00112233, 0x80445566))).toEqual([0x00112233, 0x80445566]));
});

describe("effects", () => {
    test("in bytecode, from a resource of the raw type", async () => {
        const at = module([RT_RCDATA, 201, EFFECT], [RT_BITMAP, 202, EFFECT]);
        for (const suffix of ["A", "W"]) {
            poke(OUT, 1, 1);
            expect(await call(`D3DXCreateEffectFromResource${suffix}`, rig.devicePtr, at, 201, 0, 0, 0, 0, OUT, ERRORS)).toBe(D3D_OK);
            expect(await techniques()).toEqual(["One", "Two"]);
            expect(rig.u32(ERRORS)).toBe(0);
            expect(await call(`D3DXCreateEffectFromResourceEx${suffix}`, rig.devicePtr, at, 201, 0, 0, 0, 0, 0, OUT, ERRORS)).toBe(D3D_OK);
            expect(await techniques()).toEqual(["One", "Two"]);
        }
        for (const [name, error] of [[202, INVALIDDATA], [203, INVALIDDATA], [0, INVALIDCALL]] as const) {
            poke(OUT, 1, 1);
            expect(await call("D3DXCreateEffectFromResourceW", rig.devicePtr, at, name, 0, 0, 0, 0, OUT, ERRORS)).toBe(error);
            expect([rig.u32(OUT), rig.u32(ERRORS)]).toEqual([0, 0]);
        }
        expect(compiles).toEqual([]);
    });

    test("in text go through the compiler", async () => {
        const at = module([RT_RCDATA, 4, bytes("float4 tint;")]);
        const before = new Set(allocated);
        expect(await call("D3DXCreateEffectFromResourceW", rig.devicePtr, at, 4, 0x71, 0x72, 0x20804, 0, OUT, ERRORS)).toBe(D3D_OK);
        // D3DXFX_NOT_CLONEABLE and D3DXFX_LARGEADDRESSAWARE are for D3DX, the rest is for the compiler.
        expect(compiles).toEqual([{ text: "float4 tint;", defines: 0x71, include: 0x72, entry: 0, profile: "fx_2_0", flags: 4 }]);
        expect(await techniques()).toEqual(["One", "Two"]);
        expect([...blobs.values()].map(({ refs }) => refs)).toEqual([0]);
        expect(rig.u32(ERRORS)).toBe(0);
        expect([...allocated].filter(p => !before.has(p) && !blobs.has(p) && p !== rig.u32(OUT)).length).toBeLessThan(4);
    });

    test("with an error give its text to a program that asks, and no effect", async () => {
        put("bad", false, 0x4000);
        expect(await call("D3DXCreateEffect", rig.devicePtr, 0x4000, 3, 0, 0, 0, 0, OUT, ERRORS)).toBe(E_FAIL);
        expect(rig.u32(OUT)).toBe(0);
        expect(text(rig.u32(ERRORS) + 8)).toBe("error X3000");
        expect(blobs.get(rig.u32(ERRORS))!.refs).toBe(1);
        blobs.clear();
        expect(await call("D3DXCreateEffect", rig.devicePtr, 0x4000, 3, 0, 0, 0, 0, OUT, 0)).toBe(E_FAIL);
        expect([...blobs.values()].map(({ refs }) => refs)).toEqual([0]);
    });

    test("in text draw nothing without a compiler, but exist", async () => {
        addresses.delete("compiler");
        put("float4 tint;", false, 0x4000);
        expect(await call("D3DXCreateEffect", rig.devicePtr, 0x4000, 12, 0, 0, 0, 0, OUT, ERRORS)).toBe(D3D_OK);
        expect(rig.u32(OUT)).not.toBe(0);
    });

    test("refuse what they cannot work with", async () => {
        put("float4 tint;", false, 0x4000);
        for (const [device, source, length, error] of [[0, 0x4000, 12, INVALIDCALL], [rig.devicePtr, 0, 12, INVALIDCALL], [rig.devicePtr, 0x4000, 0, E_FAIL]] as const) {
            poke(OUT, 1, 1);
            expect(await call("D3DXCreateEffect", device, source, length, 0, 0, 0, 0, OUT, ERRORS)).toBe(error);
            expect([rig.u32(OUT), rig.u32(ERRORS)]).toEqual([0, 0]);
        }
        expect(await call("D3DXCreateEffect", rig.devicePtr, 0x4000, 12, 0, 0, 0, 0, 0, ERRORS)).toBe(D3D_OK);
    });

    test("from a file include what lies next to the file that names it", async () => {
        files.set("c:\\game\\fx\\main.fx", bytes("a;\n#include \"lib/common.fxh\"\nb;"));
        files.set("c:\\game\\fx\\lib/common.fxh", bytes("c;\n#include \"deep.fxh\""));
        files.set("c:\\game\\fx\\lib/deep.fxh", bytes("d;"));
        for (const [suffix, wide] of [["A", false], ["W", true]] as const) {
            const before = allocated.size;
            expect(await call(`D3DXCreateEffectFromFile${suffix}`, rig.devicePtr, put("C:\\game\\fx\\main.fx", wide), 0, 0, 0, 0, OUT, ERRORS)).toBe(D3D_OK);
            expect(compiles.pop()!.text).toBe("a;c;d;b;");
            expect(await techniques()).toEqual(["One", "Two"]);
            const left = [...allocated].filter(p => !blobs.has(p)).length - before;
            blobs.clear();
            expect(left).toBeLessThan(suffix === "A" ? 6 : 3);
        }
        files.delete("c:\\game\\fx\\lib/deep.fxh");
        expect(await call("D3DXCreateEffectFromFileW", rig.devicePtr, put("C:\\game\\fx\\main.fx", true), 0, 0, 0, 0, OUT, ERRORS)).toBe(E_FAIL);
    });

    test("from a file in bytecode, with the arguments of the Ex form", async () => {
        files.set("water.fxo", EFFECT);
        expect(await call("D3DXCreateEffectFromFileExA", rig.devicePtr, put("water.fxo"), 0, 0, 0, 0, 0, OUT, ERRORS)).toBe(D3D_OK);
        expect(await techniques()).toEqual(["One", "Two"]);
        poke(OUT, 1, 1);
        expect(await call("D3DXCreateEffectFromFileExA", rig.devicePtr, put("fire.fxo"), 0, 0, 0, 0, 0, OUT, ERRORS)).toBe(INVALIDDATA);
        expect([rig.u32(OUT), rig.u32(ERRORS)]).toEqual([0, 0]);
        expect(await call("D3DXCreateEffectFromFileA", rig.devicePtr, 0, 0, 0, 0, 0, OUT, ERRORS)).toBe(INVALIDCALL);
    });
});

describe("shaders", () => {
    const ASSEMBLY = "vs_1_1\ndcl_position v0\nmov oPos, v0\n";
    const tokenOf = async (buffer: number) => rig.u32(blobs.has(buffer) ? buffer + 8 : await call("ID3DXBuffer_GetBufferPointer", buffer));

    test("assembles macros from memory, a resource and a file through D3DAssemble", async () => {
        const source = "vs_1_1\nmov oPos, INPUT\n";
        const defs = 0x620;
        poke(defs, put("INPUT", false, 0x640), put("v0", false, 0x660), 0, 0);
        const seen: number[][] = [];
        define("assembler", (ptr, length, name, macros, include, flags, code, errors) => {
            expect(rig.mem.slice(ptr, ptr + length)).toEqual(bytes(source));
            seen.push([name, macros, include, flags]);
            poke(code, blob(Uint8Array.of(1, 1, 254, 255)));
            poke(errors, 0);
            return D3D_OK;
        });
        expect(await call("D3DXAssembleShader", put(source), source.length, defs, 0x710, 1, OUT, ERRORS)).toBe(D3D_OK);
        expect(await tokenOf(rig.u32(OUT))).toBe(0xfffe0101);
        const at = module([RT_RCDATA, 6, bytes(source)]);
        expect(await call("D3DXAssembleShaderFromResourceA", at, 6, defs, 0, 0, OUT, 0)).toBe(D3D_OK);
        files.set("a.vsh", bytes(source));
        expect(await call("D3DXAssembleShaderFromFileW", put("a.vsh", true), defs, 0, 2, OUT, 0)).toBe(D3D_OK);
        expect(seen).toEqual([[0, defs, 0x710, 1], [0, defs, 0, 0], [0, defs, expect.any(Number), 2]]);
        expect(seen[2]![2]).not.toBe(0);
    });

    test("reports assembly errors and releases unrequested diagnostics", async () => {
        const defs = 0x620;
        poke(defs, put("INPUT", false, 0x640), 0, 0, 0);
        let message = 0;
        define("assembler", (_ptr, _length, _name, _macros, _include, _flags, _code, errors) => {
            message = blob(bytes("bad shader"));
            poke(errors, message);
            return E_FAIL;
        });
        poke(OUT, 1, 1);
        expect(await call("D3DXAssembleShader", put("bad"), 3, defs, 0, 0, OUT, ERRORS)).toBe(INVALIDDATA);
        expect([rig.u32(OUT), rig.u32(ERRORS)]).toEqual([0, message]);
        expect(await call("D3DXAssembleShader", put("bad"), 3, defs, 0, 0, OUT, 0)).toBe(INVALIDDATA);
        expect(blobs.get(message)!.refs).toBe(0);
    });

    test("a missing assembler leaves compilation and plain assembly available", async () => {
        const defs = 0x620;
        poke(defs, put("INPUT", false, 0x640), put("v0", false, 0x660), 0, 0);
        expect(await call("D3DXAssembleShader", put(ASSEMBLY), ASSEMBLY.length, defs, 0, 0, OUT, ERRORS)).toBe(INVALIDDATA);
        expect(rig.u32(OUT)).toBe(0);
        expect(rig.u32(ERRORS)).not.toBe(0);
        poke(defs, 0, 0);
        expect(await call("D3DXAssembleShader", put(ASSEMBLY), ASSEMBLY.length, defs, 0, 0, OUT, ERRORS)).toBe(D3D_OK);
        expect(await tokenOf(rig.u32(OUT))).toBe(0xfffe0101);
        const profile = put("vs_2_0", false, 0x680);
        expect(await call("D3DXCompileShader", put("float4 vs();"), 12, 0, 0, 0x72, profile, 0, OUT, ERRORS, 0)).toBe(D3D_OK);
        expect(await tokenOf(rig.u32(OUT))).toBe(0xfffe0200);
    });

    test("in assembly, from a resource and from a file", async () => {
        const at = module([RT_RCDATA, 6, bytes(ASSEMBLY)]);
        files.set("a.vsh", bytes(ASSEMBLY));
        expect(await call("D3DXAssembleShaderFromResourceA", at, 6, 0, 0, 0, OUT, ERRORS)).toBe(D3D_OK);
        expect(await tokenOf(rig.u32(OUT))).toBe(0xfffe0101);
        expect(await call("D3DXAssembleShaderFromFileA", put("a.vsh"), 0, 0, 0, OUT, ERRORS)).toBe(D3D_OK);
        expect(await tokenOf(rig.u32(OUT))).toBe(0xfffe0101);
    });

    test("in HLSL, from a resource and from a file", async () => {
        const at = module([RT_RCDATA, 4, bytes("float4 vs();")]), profile = put("vs_2_0", false, 0x680);
        files.set("a.hlsl", bytes("#include \"b.hlsl\""));
        files.set("b.hlsl", bytes("float4 vs();"));
        expect(await call("D3DXCompileShaderFromResourceW", at, 4, 0x71, 0, 0x72, profile, 3, OUT, ERRORS, 0)).toBe(D3D_OK);
        expect(await tokenOf(rig.u32(OUT))).toBe(0xfffe0200);
        expect(await call("D3DXCompileShaderFromFileW", put("a.hlsl", true), 0x71, 0, 0x72, profile, 3, OUT, ERRORS, 0)).toBe(D3D_OK);
        expect(await tokenOf(rig.u32(OUT))).toBe(0xfffe0200);
        for (const { include, ...compiled } of compiles) expect(compiled).toEqual({ text: "float4 vs();", defines: 0x71, entry: 0x72, profile: "vs_2_0", flags: 3 });
    });

    test("that are not there leave the results alone", async () => {
        const at = module([RT_RCDATA, 1, bytes("x")]);
        poke(OUT, 1, 2, 3);
        expect(await call("D3DXAssembleShaderFromFileA", put("no.vsh"), 0, 0, 0, OUT, ERRORS)).toBe(E_FAIL);
        expect(await call("D3DXAssembleShaderFromResourceW", at, 9, 0, 0, 0, OUT, ERRORS)).toBe(INVALIDDATA);
        expect(await call("D3DXCompileShaderFromFileA", put("no.hlsl"), 0, 0, 0, 0, 0, OUT, ERRORS, TABLE)).toBe(E_FAIL);
        expect(await call("D3DXCompileShaderFromResourceW", at, 9, 0, 0, 0, 0, 0, OUT, ERRORS, TABLE)).toBe(INVALIDDATA);
        expect([rig.u32(OUT), rig.u32(ERRORS), rig.u32(TABLE)]).toEqual([1, 2, 3]);
    });
});

describe("pictures into surfaces", () => {
    let surface: number;
    beforeEach(async () => {
        expect(await call("D3DXCreateTexture", rig.devicePtr, 4, 4, 1, 0, 21, 2, OUT)).toBe(D3D_OK);
        expect(await call("IDirect3DTexture9_GetSurfaceLevel", rig.u32(OUT), 0, OUT)).toBe(D3D_OK);
        surface = rig.u32(OUT);
    });
    async function first(count = 1): Promise<number[]> {
        expect(await call("IDirect3DSurface9_LockRect", surface, LOCK, 0, 0)).toBe(D3D_OK);
        const out = Array.from({ length: count }, (_, i) => rig.u32(rig.u32(LOCK + 4) + i * 4));
        expect(await call("IDirect3DSurface9_UnlockRect", surface)).toBe(D3D_OK);
        return out;
    }

    test("from memory, a file and a resource", async () => {
        const picture = dds(4, 4, 0x80112233), at = module([RT_BITMAP, 1, dib(4, 4, 24, 0x445566)]);
        rig.mem.set(picture, 0x4000);
        files.set("logo.bmp", bmp(4, 4, 24, 0x778899));
        expect(await call("D3DXLoadSurfaceFromFileInMemory", surface, 0, 0, 0x4000, picture.length, 0, DEFAULT, 0, INFO)).toBe(D3D_OK);
        expect(imageInfo()).toEqual({ width: 4, height: 4, levels: 1, type: 3, file: FILE_DDS });
        expect(await first()).toEqual([0x80112233]);
        expect(await call("D3DXLoadSurfaceFromFileA", surface, 0, 0, put("logo.bmp"), 0, DEFAULT, 0, INFO)).toBe(D3D_OK);
        expect(imageInfo().file).toBe(FILE_BMP);
        expect(await first()).toEqual([0xff778899]);
        expect(await call("D3DXLoadSurfaceFromResourceW", surface, 0, 0, at, 1, 0, DEFAULT, 0, 0)).toBe(D3D_OK);
        expect(await first()).toEqual([0xff445566]);
    });

    test("a part of the picture, with a colour that becomes transparent", async () => {
        const picture = bmp(4, 1, 24, 0x010101, 0x020202, 0x030303, 0x040404);
        rig.mem.set(picture, 0x4000);
        poke(RECT, 1, 0, 3, 1, 0, 0, 2, 1);
        expect(await call("D3DXLoadSurfaceFromFileInMemory", surface, 0, RECT + 16, 0x4000, picture.length, RECT, 1, 0xff030303, 0)).toBe(D3D_OK);
        expect(await first(2)).toEqual([0xff020202, 0]);
    });

    test("what does not fit or is no picture is refused", async () => {
        const picture = dds(4, 4, 1);
        rig.mem.set(picture, 0x4000);
        poke(RECT, 0, 0, 9, 9);
        const load = (ptr: number, size: number, rect = 0) => call("D3DXLoadSurfaceFromFileInMemory", surface, 0, 0, ptr, size, rect, DEFAULT, 0, 0);
        expect(await load(0x4000, picture.length, RECT)).toBe(INVALIDCALL);
        expect(await load(0, 20)).toBe(INVALIDCALL);
        rig.mem.set(bytes("garbage, nothing else"), 0x5000);
        expect(await load(0x5000, 20)).toBe(INVALIDDATA);
        expect(await call("D3DXLoadSurfaceFromFileA", surface, 0, 0, put("no.dds"), 0, DEFAULT, 0, 0)).toBe(INVALIDDATA);
        expect(await call("D3DXLoadSurfaceFromFileA", surface, 0, 0, 0, 0, DEFAULT, 0, 0)).toBe(INVALIDCALL);
        expect(await call("D3DXLoadSurfaceFromResourceW", surface, 0, 0, module([RT_RCDATA, 1, picture]), 2, 0, DEFAULT, 0, 0)).toBe(INVALIDDATA);
    });
});

test("every function takes the number of arguments of its declaration", () => {
    const counts = Object.fromEntries(d3dx9Module.functions.map(f => [f.name, f.params.length]));
    for (const suffix of ["A", "W"]) {
        expect([
            "CreateTextureFromResource", "CreateTextureFromResourceEx", "CreateCubeTextureFromResource", "CreateCubeTextureFromResourceEx",
            "CreateVolumeTextureFromResource", "CreateVolumeTextureFromResourceEx", "GetImageInfoFromResource", "CreateEffectFromResource", "CreateEffectFromResourceEx",
            "AssembleShaderFromFile", "AssembleShaderFromResource", "CompileShaderFromFile", "CompileShaderFromResource", "LoadSurfaceFromFile", "LoadSurfaceFromResource",
        ].map(name => counts[`D3DX${name}${suffix}`])).toEqual([4, 15, 4, 14, 4, 16, 3, 9, 10, 6, 7, 9, 10, 8, 9]);
    }
});
