import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { D3D1xDraw, D3D1xSink, D3D1xTarget } from "../../src/worker/backends/d3d1x/commands";
import { APIRegistry } from "../../src/worker/core/api-registry";
import { MEM_HLE_IMAGE_BASE, MEM_HLE_IMAGE_SIZE } from "../../src/worker/core/cpu/emulator-config";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { framePacer } from "../../src/worker/core/frame-pacer";
import { hleDllVersion } from "../../src/worker/core/hle-dll-versions";
import { hleImageBase, materializedHleModules, materializeHleModuleImages, resetHleModuleImages } from "../../src/worker/core/hle-module-images";
import { isVirtualHleSystemFile, isWithheldDll } from "../../src/worker/core/hle-system-catalog";
import { resetGuestCodeInvalidationState } from "../../src/worker/core/memory/guest-code";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { PELoader } from "../../src/worker/core/pe-loader";
import { System } from "../../src/worker/core/system";
import type { ThunkImplementation } from "../../src/worker/core/thunking/thunk-dispatcher";
import { ThunkGenerator } from "../../src/worker/core/thunking/thunk-generator";
import { unimplementedReturnValue } from "../../src/worker/core/thunking/unimplemented-return";
import { Direct3D10 } from "../../src/worker/modules/direct3d10";
import { exports as kernel32 } from "../../src/worker/modules/kernel32/module/module";
import { windows } from "../../src/worker/modules/user32/shared-state";
import { E_INVALIDARG, E_POINTER } from "../../src/worker/winapi/com";
import { direct3D32 } from "../../src/worker/winapi/d3d1x/d3d-guest32";
import * as Interfaces from "../../src/worker/winapi/d3d1x/interfaces";
import { preserveComVtableOwners, preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();
preserveComVtableOwners();

const INVALID_CALL = 0x887a0001, DEVICE_REMOVED = 0x887a0005;
const WINDOW = 0x92345678;

type Interface = { readonly name: string; readonly methods: Readonly<Record<string, string>> };

/** Shaders with nothing but their signature. */
function shader(vertex: boolean): Uint8Array {
    const bytes = new Uint8Array(108), words = new Uint32Array(bytes.buffer);
    words.set([0x43425844, 0, 0, 0, 0, 1, 108, 2, 40, 88]);
    words.set([0x4e475349, 40, 1, 8, 32, 0, 0, 3, 0, 0xf0f], 10);
    bytes.set(new TextEncoder().encode("POS\0"), 80);
    words.set([0x52444853, 12, vertex ? 0x10040 : 0x40, 3, 0x0100003e], 22);
    return bytes;
}

/** An i386 program that calls through the addresses in its tables, as compiled code does. */
function program() {
    const bytes = new Uint8Array(0x800000), view = new DataView(bytes.buffer);
    Mem.bind(() => bytes, (address, size) => address >= 0 && address + size <= bytes.length);
    const generator = new ThunkGenerator();
    generator.setBaseAddress(0x1000);
    const handlers = new Map<string, ThunkImplementation>(), freed: number[] = [];
    let next = 0x400000;
    const alloc = (size: number, _kind?: string, _perms?: string, alignment = 4) => {
        const at = Math.ceil(next / alignment) * alignment;
        next = at + size;
        return at;
    };
    const process = {
        memory: { alloc, allocAt() {}, free: (at: number) => { freed.push(at); }, allocSystemBlock: alloc, freeSystemBlock() {} },
        dispatcher: {
            registerModule(dll: string, exports: Record<string, ThunkImplementation>) {
                for (const [name, run] of Object.entries(exports)) handlers.set(`${dll}:${name}`.toLowerCase(), run);
            },
            applyPendingRegistrations() {},
        },
        thunkGenerator: generator, getCurrentMemory: () => bytes,
    };
    const frames: D3D1xTarget[] = [], draws: D3D1xDraw[] = [], clears: number[][] = [], depthClears: number[][] = [];
    const gpu = { removed: false };
    const sink: D3D1xSink = {
        get removed() { return gpu.removed; },
        present(target) { frames.push(target); return 0; },
        clear(_, color) { clears.push([...color]); },
        draw(_, draw) { draws.push(draw); },
        clearDepthStencil(_, flags, depth, stencil) { depthClears.push([flags, depth, stencil]); },
        resizeBuffers: () => 0,
    };
    const { stats, exports } = direct3D32(process as never, sink);
    const answer = (run: ThunkImplementation, args: number[]) => run({ esp: 0x3000 } as never, bytes, args.map(arg => arg >>> 0)) as number;
    const u32 = (at: number) => view.getUint32(at, true);
    /** Every call takes exactly its own arguments from the stack. */
    const invoke = (object: number, slot: number, ...args: number[]) => {
        const stub = generator.getStubByAddress(u32(u32(object) + slot * 4))!;
        expect([stub.functionName, stub.stackCleanupBytes]).toEqual([stub.functionName, 4 + args.length * 4]);
        return answer(handlers.get(`${stub.dllName}:${stub.functionName}`.toLowerCase())!, [object, ...args]);
    };
    return {
        bytes, view, u32, stats, frames, draws, clears, depthClears, gpu, freed, generator, invoke,
        words(at: number, ...values: number[]) { values.forEach((value, i) => view.setUint32(at + i * 4, value, true)); },
        floats(at: number, ...values: number[]) { values.forEach((value, i) => view.setFloat32(at + i * 4, value, true)); },
        create: (dll: string, name: string, ...args: number[]) => answer(exports[dll]![name]!, args),
        call: (object: number, type: Interface, method: string, ...args: number[]) =>
            invoke(object, Object.keys(type.methods).indexOf(method), ...args),
    };
}

const OUT = 0x100, SWAP = 0x104, DEVICE = 0x108, LEVEL = 0x10c, CONTEXT = 0x110, DESC = 0x200, AT = 0x300, SRC = 0x1000;

/** Direct3D 11 with a window of 80 x 56. */
function direct3D11() {
    const p = program();
    p.words(DESC, 80, 56, 0, 0, 28, 0, 0, 1, 0, 32, 1, WINDOW, 1, 0, 0);
    expect(p.create("d3d11", "D3D11CreateDeviceAndSwapChain", 0, 1, 0, 0, 0, 0, 7, DESC, SWAP, DEVICE, LEVEL, CONTEXT)).toBe(0);
    const device = p.u32(DEVICE), context = p.u32(CONTEXT), swap = p.u32(SWAP);
    return {
        ...p, device, context, swap,
        on: (method: string, ...args: number[]) => p.call(device, Interfaces.ID3D11Device, method, ...args),
        draw: (method: string, ...args: number[]) => p.call(context, Interfaces.ID3D11DeviceContext, method, ...args),
        chain: (method: string, ...args: number[]) => p.call(swap, Interfaces.IDXGISwapChain, method, ...args),
        make(method: string, ...args: number[]) {
            expect(p.call(device, Interfaces.ID3D11Device, method, ...args, OUT)).toBe(0);
            return p.u32(OUT);
        },
    };
}

/** The bytes of a GUID as a program has them. */
function writeGuid(view: DataView, at: number, text: string): void {
    const [a, b, c, d, e] = text.split("-");
    view.setUint32(at, parseInt(a!, 16), true);
    view.setUint16(at + 4, parseInt(b!, 16), true);
    view.setUint16(at + 6, parseInt(c!, 16), true);
    view.setUint16(at + 8, parseInt(d!, 16));
    view.setUint16(at + 10, parseInt(e!.slice(0, 4), 16));
    view.setUint32(at + 12, parseInt(e!.slice(4), 16));
}

describe("Direct3D 10-11 of a 32-bit program", () => {
    afterEach(() => { windows.clear(); });

    test("a frame through tables and structures with pointers of 4 bytes", () => {
        const p = direct3D11();
        const { on, draw, make, words, floats, view, u32, context } = p;
        expect(u32(LEVEL)).toBe(0xb000);

        writeGuid(view, AT, Interfaces.ID3D11Texture2D.iids[0]!);
        expect(p.chain("GetBuffer", 0, AT, OUT)).toBe(0);
        const back = u32(OUT), target = make("CreateRenderTargetView", back, 0);
        words(AT, 80, 56, 1, 1, 45, 1, 0, 0, 0x40, 0, 0);
        const depth = make("CreateDepthStencilView", make("CreateTexture2D", AT, 0), 0);
        words(OUT, target);
        draw("OMSetRenderTargets", 1, OUT, depth);
        floats(AT, 0.25, 0.5, 0.75, 1);
        draw("ClearRenderTargetView", target, AT);
        // A FLOAT takes one slot of the stack, and the argument after it the next one.
        floats(AT, 0.625);
        draw("ClearDepthStencilView", depth, 3, u32(AT), 0x1a5);
        expect(p.clears).toEqual([[0.25, 0.5, 0.75, 1]]);
        expect(p.depthClears).toEqual([[3, 0.625, 0xa5]]);

        // D3D11_SUBRESOURCE_DATA has 12 bytes, and here the row pitch follows the pointer at once.
        words(AT, 2, 2, 1, 1, 28, 1, 0, 1, 8, 0, 0);
        words(AT + 64, SRC, 12, 0);
        words(SRC, 1, 2, 0xffffffff, 3, 4);
        words(OUT, make("CreateShaderResourceView", make("CreateTexture2D", AT, AT + 64), 0));
        draw("PSSetShaderResources", 3, 1, OUT);
        words(AT, 72, 1, 1, 0, 0, 0);
        words(AT + 64, SRC, 0, 0);
        words(OUT, make("CreateBuffer", AT, AT + 64));
        words(AT, 24, 0);
        draw("IASetVertexBuffers", 0, 1, OUT, AT, AT + 4);
        draw("IASetPrimitiveTopology", 4);
        floats(AT, 0, 0, 80, 56, 0, 1);
        draw("RSSetViewports", 1, AT);
        // D3D11_INPUT_ELEMENT_DESC has 28 bytes. The shader takes the second element, which follows the first one in the vertex.
        p.bytes.set(shader(true), SRC);
        words(AT, SRC + 80, 1, 16, 0, 0, 0, 0, SRC + 80, 0, 2, 0, 0xffffffff, 0, 0);
        draw("IASetInputLayout", make("CreateInputLayout", AT, 2, SRC, 108));
        draw("VSSetShader", make("CreateVertexShader", SRC, 108, 0), 0, 0);
        p.bytes.set(shader(false), SRC);
        draw("PSSetShader", make("CreatePixelShader", SRC, 108, 0), 0, 0);
        draw("Draw", 3, 0);
        expect(p.stats).toMatchObject({ draws: 1, invalidCalls: 0, lastError: "" });
        expect(p.draws[0]!.elements.map(({ semanticIndex, format, offset }) => [semanticIndex, format, offset])).toEqual([[0, 2, 8]]);
        expect(p.draws[0]!.psTextures![3]!.bytes).toEqual(new Uint8Array(Uint32Array.of(1, 2, 3, 4).buffer));

        expect(p.chain("Present", 0, 0)).toBe(0);
        expect(p.frames).toEqual([{ api: 110, hwnd: WINDOW, width: 80, height: 56, format: 28 }]);
        expect(p.chain("GetDesc", AT)).toBe(0);
        expect(Array.from({ length: 15 }, (_, i) => u32(AT + i * 4))).toEqual([80, 56, 0, 0, 28, 0, 0, 1, 0, 32, 1, WINDOW, 1, 0, 0]);
        expect(on("GetFeatureLevel")).toBe(0xb000);
        expect(p.invoke(context, 1)).toBe(2);
    });

    test("a mapped buffer: the pointer, then both pitches", () => {
        const p = direct3D11(), { draw, make, words, u32 } = p;
        words(AT, 32, 2, 1, 0x10000, 0, 0);
        const buffer = make("CreateBuffer", AT, 0);
        words(AT, 1, 1, 1, 0x1234);
        expect(draw("Map", buffer, 0, 4, 0, AT)).toBe(0);
        const data = u32(AT);
        expect([data % 16, u32(AT + 4), u32(AT + 8), u32(AT + 12)]).toEqual([0, 32, 32, 0x1234]);
        draw("Unmap", buffer, 0);
        expect(p.freed).toEqual([]);
        expect(p.call(buffer, Interfaces.ID3D11Buffer, "Release")).toBe(0);
        expect(p.freed).toEqual([data]);
    });

    test("bad pointers are answered, and nothing is left behind", () => {
        const p = direct3D11(), { on, chain, words } = p;
        words(AT, 32, 2, 1, 0x10000, 0, 0);
        expect(on("CreateBuffer", 0, 0, OUT)).toBe(E_POINTER);
        expect(on("CreateBuffer", AT, 0, p.bytes.length)).toBe(E_POINTER);
        expect(chain("GetDesc", 0)).toBe(E_POINTER);
        expect(p.create("d3d11", "D3D11CreateDevice", 0, 1, 0, 0, 0, 0, 7, OUT, OUT, 0)).toBe(E_INVALIDARG);
        p.call(p.context, Interfaces.ID3D11DeviceContext, "Release");
        chain("Release");
        expect(on("Release")).toBe(0);
        expect(p.stats.liveObjects).toBe(0);
    });

    test("every method of a table has its own function and takes its arguments from the stack", () => {
        const p = direct3D11();
        for (const [object, type] of [[p.device, Interfaces.ID3D11Device], [p.context, Interfaces.ID3D11DeviceContext], [p.swap, Interfaces.IDXGISwapChain]] as const) {
            const names = Object.keys(type.methods), table = p.u32(object);
            const stubs = names.map((_, slot) => p.generator.getStubByAddress(p.u32(table + slot * 4))!);
            expect(stubs.map(stub => stub.functionName)).toEqual(names.map(name => `${type.name}_${name}`));
            expect(new Set(stubs.map(stub => stub.address)).size).toBe(names.length);
        }
        // Slots and arguments of d3d11.h and dxgi.h.
        const cleanup = (object: number, slot: number) => p.generator.getStubByAddress(p.u32(p.u32(object) + slot * 4))!.stackCleanupBytes;
        expect([cleanup(p.swap, 8), cleanup(p.swap, 13)]).toEqual([12, 24]);
        expect([cleanup(p.context, 14), cleanup(p.context, 46), cleanup(p.context, 53)]).toEqual([24, 36, 20]);
    });

    test("Direct3D 10 and 10.1 in one program keep their objects apart", () => {
        const p = program();
        expect(p.create("d3d10", "D3D10CreateDevice", 0, 0, 0, 0, 29, OUT)).toBe(0);
        const old = p.u32(OUT);
        expect(p.create("d3d10_1", "D3D10CreateDevice1", 0, 0, 0, 0, 0xa100, 32, OUT)).toBe(0);
        const newer = p.u32(OUT);
        p.words(AT, 32, 0, 1, 0, 0);
        for (const [device, type] of [[old, Interfaces.ID3D10Device], [newer, Interfaces.ID3D10Device1], [old, Interfaces.ID3D10Device]] as const) {
            expect(p.call(device, type, "CreateBuffer", AT, 0, OUT)).toBe(0);
            const buffer = p.u32(OUT);
            p.call(buffer, Interfaces.ID3D10Buffer, "GetDevice", OUT);
            expect(p.u32(OUT)).toBe(device);
            expect(p.call(buffer, Interfaces.ID3D10Buffer, "Release")).toBe(0);
        }
    });

    test("a factory, its adapter and the size of a mode list, through the tables of dxgi.dll", () => {
        const p = program();
        writeGuid(p.view, AT, Interfaces.IDXGIFactory1.iids[0]!);
        expect(p.create("dxgi", "CreateDXGIFactory1", AT, OUT)).toBe(0);
        const factory = p.u32(OUT);
        expect(p.call(factory, Interfaces.IDXGIFactory1, "EnumAdapters1", 0, OUT)).toBe(0);
        const adapter = p.u32(OUT);
        expect(p.call(adapter, Interfaces.IDXGIAdapter1, "EnumOutputs", 0, OUT)).toBe(0);
        const output = p.u32(OUT);
        expect(p.call(output, Interfaces.IDXGIOutput, "GetDisplayModeList", 28, 0, OUT, 0)).toBe(0);
        expect(p.u32(OUT)).toBeGreaterThan(0);
        for (const [object, type] of [[factory, Interfaces.IDXGIFactory1], [adapter, Interfaces.IDXGIAdapter1], [output, Interfaces.IDXGIOutput]] as const) {
            p.call(object, type, "Release");
        }
        expect(p.stats.liveObjects).toBe(0);
    });

    test("the size of the window where the program gives none", () => {
        const p = program();
        windows.set(WINDOW, { x: 0, y: 0, width: 320, height: 200, visible: true } as never);
        p.words(DESC, 0, 0, 0, 0, 28, 0, 0, 1, 0, 32, 1, WINDOW, 1, 0, 0);
        expect(p.create("d3d10", "D3D10CreateDeviceAndSwapChain", 0, 0, 0, 0, 29, DESC, SWAP, DEVICE)).toBe(0);
        expect(p.call(p.u32(SWAP), Interfaces.IDXGISwapChain, "GetDesc", AT)).toBe(0);
        expect([p.u32(AT), p.u32(AT + 4)]).toEqual([320, 200]);
    });

    describe("a Present that waits for its turn", () => {
        const spies: { mockRestore(): void }[] = [];
        afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });
        function held() {
            const p = direct3D11(), turn = Promise.withResolvers<void>();
            const ask = spyOn(framePacer, "tryReleasePresent").mockReturnValue(false);
            spies.push(ask, spyOn(framePacer, "waitForPresentInterval").mockReturnValue(turn.promise));
            const result = p.chain("Present", 2, 0) as unknown as Promise<number>;
            expect(ask).toHaveBeenCalledWith(2);
            expect(result).toBeInstanceOf(Promise);
            expect(p.frames).toHaveLength(0);
            return { ...p, turn, result };
        }

        test("shows the frame then", async () => {
            const { turn, result, frames, stats } = held();
            turn.resolve();
            expect(await result).toBe(0);
            expect(frames).toHaveLength(1);
            expect(stats.presents).toBe(1);
        });

        test("the device is lost during the wait", async () => {
            const { turn, result, frames, gpu } = held();
            gpu.removed = true;
            turn.resolve();
            expect(await result).toBe(DEVICE_REMOVED);
            expect(frames).toHaveLength(0);
        });

        test("another thread releases the chain during the wait", async () => {
            const { turn, result, frames, chain } = held();
            expect(chain("Release")).toBe(0);
            turn.resolve();
            expect(await result).toBe(INVALID_CALL);
            expect(frames).toHaveLength(0);
        });

        test("DXGI_PRESENT_TEST does not take a turn", () => {
            const { chain, frames } = held();
            expect(chain("Present", 1, 1)).toBe(0);
            expect(frames).toHaveLength(0);
        });
    });
});

describe("who finds the DLLs of Direct3D 10-11", () => {
    const names = ["d3d10", "d3d10_1", "d3d11", "dxgi"];
    const config = EmulatorConfig.getInstance(), system = System.getInstance();
    const saved = { osVersion: config.osVersion, process: system.process };
    let direct3d = new Direct3D10();
    afterEach(() => {
        direct3d.reset();
        config.osVersion = saved.osVersion;
        config.direct3d10 = false;
        system.process = saved.process;
        resetGuestCodeInvalidationState();
        resetHleModuleImages();
    });

    async function start(manifest: { direct3d10?: boolean }, major: number, minor: number) {
        config.direct3d10 = false;
        config.applyFromManifest({ emulator: { ...manifest, osVersion: { major, minor, build: 1, platformId: 2 } } } as never);
        const bytes = new Uint8Array(MEM_HLE_IMAGE_BASE + MEM_HLE_IMAGE_SIZE), thunkGenerator = new ThunkGenerator();
        const registered: string[] = [];
        const process = {
            thunkGenerator, getCurrentMemory: () => bytes,
            loader: { findDllPath: () => undefined, loadDynamicLibrary: async () => null },
            dispatcher: { thunkGenerator, pendingRegistrations: new Map(), registerModule: (name: string) => { registered.push(name); } },
        };
        system.process = process as never;
        Mem.bind(() => bytes);
        direct3d = new Direct3D10();
        direct3d.initialize(process as never);
        await direct3d.prepareForBundle();
        materializeHleModuleImages(process);
        const loader = new PELoader(() => bytes, thunkGenerator, APIRegistry.getInstance()) as unknown as
            { importBindingDeps(directories: string[]): { hasThunkedModule(name: string): boolean } };
        return { bytes, registered, imports: loader.importBindingDeps([]) };
    }
    const found = () => names.filter(name => hleImageBase(`${name}.dll`) !== undefined);
    const files = () => names.filter(name => isVirtualHleSystemFile(`C:\\WINDOWS\\SYSTEM32\\${name.toUpperCase()}.DLL`));

    test("nobody whose bundle does not ask, on any Windows", async () => {
        for (const minor of [0, 1]) {
            const { registered, imports } = await start({}, 6, minor);
            expect([found(), files(), registered, names.filter(name => imports.hasThunkedModule(name))]).toEqual([[], [], [], []]);
            expect(imports.hasThunkedModule("d3d9")).toBe(true);
            expect(direct3d.dlls.map(dll => dll.exports)).toEqual([{}, {}, {}, {}]);
            resetHleModuleImages();
        }
    });

    test("the Windows that the bundle reports has to have them", async () => {
        const seen: unknown[] = [];
        for (const [major, minor] of [[5, 1], [6, 0], [6, 1]] as const) {
            const { registered, imports } = await start({ direct3d10: true }, major, minor);
            expect(files()).toEqual(found());
            expect(registered).toEqual(found());
            expect(names.filter(name => imports.hasThunkedModule(name))).toEqual(found());
            expect(names.filter(name => !isWithheldDll(name))).toEqual(found());
            seen.push(found());
            direct3d.reset();
            expect([files(), direct3d.dlls.map(dll => dll.exports)]).toEqual([[], [{}, {}, {}, {}]]);
            resetHleModuleImages();
        }
        expect(seen).toEqual([[], ["d3d10", "d3d10_1", "dxgi"], names]);
        config.reset();
        expect(config.direct3d10).toBe(false);
    });

    test("LoadLibrary and GetProcAddress, each function in its own DLL only", async () => {
        const { bytes } = await start({ direct3d10: true }, 6, 1), context = { esp: 0x2000, eip: 0 } as never;
        const text = (value: string) => { bytes.set(new TextEncoder().encode(value + "\0"), 0x11000); return 0x11000; };
        const value = async (result: unknown) => { const r = await result; return typeof r === "number" ? r : (r as { value: number }).value; };
        const expected = { d3d10: ["D3D10CreateDevice", 24], d3d10_1: ["D3D10CreateDevice1", 28], d3d11: ["D3D11CreateDevice", 40], dxgi: ["CreateDXGIFactory", 8] } as const;
        for (const [name, [export_, cleanup]] of Object.entries(expected)) {
            const module = await value(kernel32.LoadLibraryA!(context, bytes, [text(`${name}.dll`)]));
            expect(module).toBe(hleImageBase(name)!);
            const address = await value(kernel32.GetProcAddress!(context, bytes, [module, text(export_)]));
            expect((system.process as unknown as { thunkGenerator: ThunkGenerator }).thunkGenerator.getStubByAddress(address)?.stackCleanupBytes).toBe(cleanup);
            const other = name === "d3d11" ? "D3D10CreateDevice" : "D3D11CreateDevice";
            expect(await value(kernel32.GetProcAddress!(context, bytes, [module, text(other)]))).toBe(0);
        }
        expect(hleDllVersion("d3d11")).toMatchObject({ major: 6, minor: 1 });
    });

    test("the other DLLs keep their places in memory", async () => {
        await start({}, 6, 1);
        const before = materializedHleModules();
        resetHleModuleImages();
        await start({ direct3d10: true }, 6, 1);
        const after = materializedHleModules();
        expect(after.slice(0, before.length)).toEqual(before);
        expect(after.slice(before.length).map(({ name }) => name)).toEqual(names);
    });

    test("a program that imports them all the same gets a failure", () => {
        const registry = APIRegistry.getInstance();
        for (const [dll, name] of [["d3d10", "D3D10CreateDevice"], ["d3d10_1", "D3D10CreateDeviceAndSwapChain1"], ["d3d11", "D3D11CreateDevice"], ["dxgi", "CreateDXGIFactory1"]] as const) {
            expect(unimplementedReturnValue(registry.getUnimplementedReturnClass(dll, name)!) >>> 31).toBe(1);
        }
    });
});
