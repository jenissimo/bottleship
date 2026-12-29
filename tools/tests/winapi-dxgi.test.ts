import { describe, expect, test } from "bun:test";
import {
    adapterVideoMemory, D3DADAPTER_IDENTIFIER9_OFFSETS, D3DADAPTER_IDENTIFIER9_SIZE, writeAdapterIdentifier9,
} from "../../src/worker/backends/webgpu/shared/dx-adapter-identifier";
import type { D3D1xSink, D3D1xTarget } from "../../src/worker/backends/d3d1x/commands";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { E_INVALIDARG, E_NOINTERFACE, E_POINTER, IUnknown, type ComGuest, type ComInterface } from "../../src/worker/winapi/com";
import { createD3D1x } from "../../src/worker/winapi/d3d1x/d3d";
import * as Interfaces from "../../src/worker/winapi/d3d1x/interfaces";
import { PARKED, type GuestMemory, type SharedExports } from "../../src/worker/winapi/guest";
import { fakeScreen } from "./helpers/fake-screen";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

// What a program for Windows 11 with an NVIDIA card got from these calls, where a comment does not say otherwise.
const INVALID_CALL = 0x887a0001, NOT_FOUND = 0x887a0002, MORE_DATA = 0x887a0003, UNSUPPORTED = 0x887a0004;
const WINDOW = 0x12345678, AREA = { x: 30, y: 40, width: 300, height: 200 };
const OUT = 0x100, IID = 0x120, AT = 0x200, DESC = 0x400, SWAP = 0x140, DEVICE = 0x148, LIST = 0x1000;

/** A program that calls the functions of a table by their names. How each ABI reads the arguments is a matter for other tests. */
function program(pointerSize: 4 | 8) {
    const bytes = new Uint8Array(0x20000), data = new DataView(bytes.buffer);
    const inside = (address: number, size: number) => address > 0 && address + size <= bytes.length;
    const pointer = (at: number) => data.getUint32(at, true) + (pointerSize === 8 ? data.getUint32(at + 4, true) * 2 ** 32 : 0);
    const setPointer = (at: number, value: number) => {
        data.setUint32(at, value, true);
        if (pointerSize === 8) data.setInt32(at + 4, Math.floor(value / 2 ** 32), true);
    };
    const memory: GuestMemory = {
        pointerSize, readable: inside, writable: inside, usable: inside, pointer, setPointer,
        u8: at => bytes[at]!, u16: at => data.getUint16(at, true), u32: at => data.getUint32(at, true), i32: at => data.getInt32(at, true),
        setU32: (at, value) => data.setUint32(at, value, true), bytes: (at, size) => bytes.subarray(at, at + size), data: () => data,
    };
    const tables = new Map<number, SharedExports<ComGuest>>(), waits: Promise<number>[] = [];
    let next = 0x10000;
    const place = () => next += 16;
    const guest: ComGuest = {
        memory, upper: 0,
        vtable(_name, methods) {
            const table = place();
            tables.set(table, methods);
            return table;
        },
        addObject(table) {
            const object = place();
            setPointer(object, table);
            return object;
        },
        removeObject: object => setPointer(object, 0), allocate: place, free() {},
        park(work) {
            waits.push(work);
            return PARKED;
        },
    };
    const desktop = fakeScreen({ [WINDOW]: AREA }), frames: D3D1xTarget[] = [];
    const sink: D3D1xSink = { present(target) { frames.push(target); return 0; }, clear() {}, draw() {} };
    const { stats, exports } = createD3D1x(guest, sink, desktop.screen);
    const u32 = (at: number) => data.getUint32(at, true);
    const words = (at: number, ...values: number[]) => values.forEach((value, i) => data.setUint32(at + i * 4, value, true));
    const run = (dll: string, name: string, ...args: number[]) => exports[`${dll}.dll`]![name]![1](guest, ...args);
    const iid = (type: ComInterface | string) => {
        const [a, b, c, d, e] = (typeof type === "string" ? type : type.iids[0]!).split("-");
        words(IID, parseInt(a!, 16), parseInt(c! + b!, 16));
        [d!.slice(0, 2), d!.slice(2), ...e!.match(/../g)!].forEach((byte, i) => { bytes[IID + 8 + i] = parseInt(byte, 16); });
        return IID;
    };
    const call = (object: number, method: string, ...args: number[]) => tables.get(pointer(object))![method]![1](guest, object, ...args);
    /** The object that a method hands out. */
    const got = (object: number, method: string, ...args: number[]) => {
        expect([method, call(object, method, ...args, OUT)]).toEqual([method, 0]);
        return pointer(OUT);
    };
    const at = pointerSize === 8 ? { window: 48, windowed: 56, effect: 60, flags: 64 } : { window: 44, windowed: 48, effect: 52, flags: 56 };
    return {
        ...desktop, bytes, data, pointer, setPointer, u32, words, stats, sink, frames, waits, run, iid, call, got, at,
        text(address: number) {
            let text = "";
            for (let unit; (unit = data.getUint16(address + text.length * 2, true));) text += String.fromCharCode(unit);
            return text;
        },
        factory(name = "CreateDXGIFactory", type: ComInterface = Interfaces.IDXGIFactory) {
            expect(run("dxgi", name, iid(type), OUT)).toBe(0);
            return pointer(OUT);
        },
        /** DXGI_SWAP_CHAIN_DESC for the window. */
        describeChain(width: number, height: number, { windowed = true, flags = 0, buffers = 1, effect = 0, refresh = 0, window = WINDOW } = {}) {
            bytes.fill(0, DESC, DESC + 72);
            words(DESC, width, height, refresh, 1, 28, 0, 0, 1, 0, 0x20, buffers);
            setPointer(DESC + at.window, window);
            words(DESC + at.windowed, Number(windowed), effect, flags);
            return DESC;
        },
        createDevice(adapter = 0) {
            expect(run("d3d11", "D3D11CreateDevice", adapter, adapter ? 0 : 1, 0, 0, 0, 0, 7, DEVICE, 0, 0)).toBe(0);
            return pointer(DEVICE);
        },
        fullScreen(chain: number) {
            expect(call(chain, "GetFullscreenState", AT, OUT)).toBe(0);
            return [u32(AT), pointer(OUT)];
        },
    };
}
type Program = ReturnType<typeof program>;

/** A chain that a factory has made for a Direct3D 11 device. */
function chainOf(p: Program, factory: number, ...description: Parameters<Program["describeChain"]>) {
    const device = p.createDevice(p.got(factory, "EnumAdapters", 0));
    p.describeChain(...description);
    expect(p.call(factory, "CreateSwapChain", device, DESC, SWAP)).toBe(0);
    return { device, chain: p.pointer(SWAP) };
}

describe.each([4, 8] as const)("DXGI with pointers of %i bytes", pointerSize => {
    const start = () => program(pointerSize);

    test("a factory of each version, its adapter and its monitor", () => {
        const p = start(), { run, iid, call, got, pointer } = p;
        p.setPointer(OUT, 1);
        expect(run("dxgi", "CreateDXGIFactory", iid(Interfaces.IDXGIFactory1), OUT)).toBe(E_NOINTERFACE);
        expect(pointer(OUT)).toBe(0);
        expect(run("dxgi", "CreateDXGIFactory1", iid(Interfaces.IDXGIAdapter), OUT)).toBe(E_NOINTERFACE);
        expect(run("dxgi", "CreateDXGIFactory", iid(Interfaces.IDXGIFactory), 0)).toBe(E_POINTER);
        expect(p.stats).toMatchObject({ liveObjects: 0, invalidCalls: 1 });

        const old = p.factory(), newer = p.factory("CreateDXGIFactory1", Interfaces.IDXGIFactory1);
        expect(call(old, "QueryInterface", iid(Interfaces.IDXGIFactory1), OUT)).toBe(E_NOINTERFACE);
        expect(call(newer, "QueryInterface", iid(Interfaces.IDXGIFactory), OUT)).toBe(0);
        call(newer, "Release");
        expect(call(newer, "IsCurrent")).toBe(1);
        expect(call(newer, "GetParent", iid(IUnknown), OUT)).toBe(E_NOINTERFACE);

        const adapter = got(old, "EnumAdapters", 0), output = got(adapter, "EnumOutputs", 0);
        expect(got(adapter, "QueryInterface", iid(Interfaces.IDXGIAdapter1))).toBe(adapter);
        expect(got(adapter, "GetParent", iid(Interfaces.IDXGIFactory))).toBe(old);
        expect(got(output, "GetParent", iid(Interfaces.IDXGIAdapter))).toBe(adapter);
        for (const object of [adapter, old, adapter]) call(object, "Release");
        for (const [object, method, withoutPlace] of [[old, "EnumAdapters", INVALID_CALL], [newer, "EnumAdapters1", INVALID_CALL], [adapter, "EnumOutputs", E_INVALIDARG]] as const) {
            p.setPointer(OUT, 1);
            expect(call(object, method, 1, OUT)).toBe(NOT_FOUND);
            expect(pointer(OUT)).toBe(0);
            expect(call(object, method, 0, 0)).toBe(withoutPlace);
        }

        // The monitor keeps the adapter and that keeps the factory.
        expect(call(old, "Release")).toBe(1);
        expect(call(adapter, "Release")).toBe(1);
        expect(call(newer, "Release")).toBe(0);
        expect(p.stats.liveObjects).toBe(3);
        expect(call(output, "Release")).toBe(0);
        expect(p.stats.liveObjects).toBe(0);
    });

    test("the window of a factory", () => {
        const p = start(), factory = p.factory();
        expect(p.got(factory, "GetWindowAssociation")).toBe(0);
        expect(p.call(factory, "MakeWindowAssociation", WINDOW, 8)).toBe(INVALID_CALL);
        expect(p.call(factory, "MakeWindowAssociation", WINDOW, 7)).toBe(0);
        expect(p.got(factory, "GetWindowAssociation")).toBe(WINDOW);
        expect(p.call(factory, "GetWindowAssociation", 0)).toBe(INVALID_CALL);
    });

    test("the adapter is the card that Direct3D 9 describes", () => {
        const p = start(), adapter = p.got(p.factory(), "EnumAdapters", 0);
        Mem.bind(() => p.bytes);
        expect(writeAdapterIdentifier9(p.bytes, LIST, 0)).toBe(true);
        const at = D3DADAPTER_IDENTIFIER9_OFFSETS, description = p.bytes.subarray(LIST + at.Description, LIST + at.Description + 512);
        const ids = [at.VendorId, at.DeviceId, at.SubSysId, at.Revision].map(field => p.u32(LIST + field));
        for (const [method, size] of [["GetDesc", pointerSize === 8 ? 304 : 292], ["GetDesc1", pointerSize === 8 ? 312 : 296]] as const) {
            p.bytes.fill(0xee, AT, AT + 512);
            expect(p.call(adapter, method, AT)).toBe(0);
            expect(p.text(AT)).toBe(new TextDecoder().decode(description.subarray(0, description.indexOf(0))));
            expect([256, 260, 264, 268].map(field => p.u32(AT + field))).toEqual(ids);
            expect(p.pointer(AT + 272)).toBe(adapterVideoMemory());
            expect(p.bytes.indexOf(0xee, AT)).toBe(AT + size);
        }
        expect(p.call(adapter, "GetDesc", 0)).toBe(E_INVALIDARG);
        expect(p.call(adapter, "GetDesc1", p.bytes.length - 8)).toBe(E_POINTER);

        expect(p.call(adapter, "CheckInterfaceSupport", p.iid(Interfaces.ID3D10Device), OUT)).toBe(0);
        expect([p.u32(OUT), p.u32(OUT + 4)]).toEqual([p.u32(LIST + at.DriverVersion), p.u32(LIST + at.DriverVersion + 4)]);
        for (const type of [Interfaces.ID3D10Device1, Interfaces.IDXGIDevice]) expect(p.call(adapter, "CheckInterfaceSupport", p.iid(type), 0)).toBe(0);
        for (const type of [Interfaces.ID3D11Device, Interfaces.IDXGIDevice1, IUnknown]) {
            expect(p.call(adapter, "CheckInterfaceSupport", p.iid(type), OUT)).toBe(UNSUPPORTED);
        }
        expect(D3DADAPTER_IDENTIFIER9_SIZE).toBe(1100);
    });

    test("the monitor and what it can show", () => {
        const p = start(), { call, words, u32 } = p, output = p.got(p.got(p.factory(), "EnumAdapters", 0), "EnumOutputs", 0);
        p.bytes.fill(0xee, AT, AT + 128);
        expect(call(output, "GetDesc", AT)).toBe(0);
        expect(p.text(AT)).toBe("\\\\.\\DISPLAY9");
        expect([64, 68, 72, 76, 80, 84].map(field => u32(AT + field))).toEqual([0, 0, 1280, 720, 1, 1]);
        expect(p.pointer(AT + 88)).toBe(0x77);
        expect(p.bytes.indexOf(0xee, AT)).toBe(AT + 88 + pointerSize);

        const list = (format: number, room?: number) => {
            if (room !== undefined) words(OUT, room);
            const result = call(output, "GetDisplayModeList", format, 0, OUT, room === undefined ? 0 : LIST);
            return [result, u32(OUT)];
        };
        const mode = (at: number) => Array.from({ length: 7 }, (_, i) => u32(at + i * 4));
        expect(list(28)).toEqual([0, 5]);
        expect(list(28, 9)).toEqual([0, 5]);
        expect([0, 1, 2, 3, 4].map(i => mode(LIST + i * 28))).toEqual([
            [640, 480, 60, 1, 28, 1, 0], [800, 600, 60, 1, 28, 1, 0], [800, 600, 75, 1, 28, 1, 0], [1024, 768, 60, 1, 28, 1, 0], [1280, 720, 60, 1, 28, 1, 0],
        ]);
        p.bytes.fill(0, LIST, LIST + 140);
        expect(list(87, 2)).toEqual([MORE_DATA, 2]);
        expect([mode(LIST + 28)[4], u32(LIST + 56)]).toEqual([87, 0]);
        for (const format of [0, 2, 41, 88]) expect(list(format)).toEqual([0, 0]);
        expect(call(output, "GetDisplayModeList", 28, 0, 0, 0)).toBe(INVALID_CALL);
    });

    test("the closest mode", () => {
        const p = start(), { call, words, u32 } = p, output = p.got(p.got(p.factory(), "EnumAdapters", 0), "EnumOutputs", 0), device = p.createDevice();
        const closest = (width: number, height: number, refresh: number, denominator: number, format = 28, of = 0) => {
            words(AT, width, height, refresh, denominator, format, 0, 0);
            words(OUT, 0, 0, 0, 0, 0);
            const result = call(output, "FindClosestMatchingMode", AT, OUT, of);
            return result ? result : [u32(OUT), u32(OUT + 4), u32(OUT + 8) / u32(OUT + 12), u32(OUT + 16)];
        };
        expect(closest(0, 0, 0, 0)).toEqual([1280, 720, 60, 28]);
        expect(closest(801, 601, 0, 1)).toEqual([800, 600, 60, 28]);
        expect(closest(800, 600, 74998, 1000)).toEqual([800, 600, 75, 28]);
        expect(closest(9000, 9000, 0, 0, 0, device)).toEqual([1280, 720, 60, 87]);
        expect(closest(800, 0, 0, 0)).toBe(INVALID_CALL);
        expect(closest(800, 600, 60, 0)).toBe(INVALID_CALL);
        expect(closest(800, 600, 0, 0, 0)).toBe(INVALID_CALL);
        expect([closest(800, 600, 0, 0, 40), closest(800, 600, 0, 0, 40, device)]).toEqual([NOT_FOUND, INVALID_CALL]);
    });

    test("a wait for the monitor ends with its next picture", async () => {
        const p = start(), output = p.got(p.got(p.factory(), "EnumAdapters", 0), "EnumOutputs", 0);
        expect(p.call(output, "WaitForVBlank")).toBe(PARKED);
        expect(await p.waits[0]).toBe(0);
    });

    test("a device on the adapter that the program has chosen", () => {
        const p = start(), { run, call, got, iid } = p, factory = p.factory(), adapter = got(factory, "EnumAdapters", 0);
        const create11 = (from: number, driver: number) => run("d3d11", "D3D11CreateDevice", from, driver, 0, 0, 0, 0, 7, DEVICE, 0, 0);
        expect(create11(adapter, 1)).toBe(E_INVALIDARG);
        expect(create11(0, 0)).toBe(UNSUPPORTED); // Windows: E_INVALIDARG.
        expect(create11(factory, 0)).toBe(E_INVALIDARG);
        const device = p.createDevice(adapter);
        expect(run("d3d10", "D3D10CreateDevice", adapter, 0, 0, 0, 29, OUT)).toBe(0);
        call(p.pointer(OUT), "Release");

        const dxgi = got(device, "QueryInterface", iid(Interfaces.IDXGIDevice1));
        expect(got(dxgi, "GetAdapter")).toBe(adapter);
        expect(got(dxgi, "GetParent", iid(Interfaces.IDXGIAdapter))).toBe(adapter);
        expect(call(dxgi, "GetAdapter", 0)).toBe(E_INVALIDARG);
        for (const object of [adapter, adapter, dxgi, factory]) call(object, "Release");
        // Only the device has the adapter now.
        expect(call(adapter, "Release")).toBe(1);
        expect(call(device, "Release")).toBe(0);
        expect(p.stats.liveObjects).toBe(0);
    });

    test("a device without one has an adapter of its own, from the first question on", () => {
        const p = start(), { call, got, iid } = p, device = p.createDevice(), before = p.stats.created;
        const dxgi = got(device, "QueryInterface", iid(Interfaces.IDXGIDevice));
        expect(p.stats.created).toBe(before + 1);
        const adapter = got(dxgi, "GetAdapter"), factory = got(adapter, "GetParent", iid(Interfaces.IDXGIFactory1));
        expect(got(dxgi, "GetAdapter")).toBe(adapter);
        for (const object of [adapter, adapter, dxgi, device]) call(object, "Release");
        expect(call(factory, "Release")).toBe(0);
        expect(p.stats.liveObjects).toBe(0);
    });

    test("the priority and the queue of a device", () => {
        const p = start(), { call, u32 } = p, device = p.got(p.createDevice(), "QueryInterface", p.iid(Interfaces.IDXGIDevice1));
        const priority = () => { expect(call(device, "GetGPUThreadPriority", OUT)).toBe(0); return p.data.getInt32(OUT, true); };
        const latency = () => { expect(call(device, "GetMaximumFrameLatency", OUT)).toBe(0); return u32(OUT); };
        expect([priority(), latency()]).toEqual([0, 3]);
        expect([8, -8, -7].map(value => call(device, "SetGPUThreadPriority", value))).toEqual([E_INVALIDARG, E_INVALIDARG, 0]);
        expect([17, 16].map(value => call(device, "SetMaximumFrameLatency", value))).toEqual([INVALID_CALL, 0]);
        expect([priority(), latency()]).toEqual([-7, 16]);
        expect([call(device, "GetGPUThreadPriority", 0), call(device, "GetMaximumFrameLatency", 0)]).toEqual([E_INVALIDARG, INVALID_CALL]);
    });

    test("a chain belongs to the factory that has made it", () => {
        const p = start(), { call, got, iid } = p, factory = p.factory(), { device, chain } = chainOf(p, factory, 64, 64);
        expect(got(chain, "GetParent", iid(Interfaces.IDXGIFactory))).toBe(factory);
        const output = got(chain, "GetContainingOutput");
        expect(call(chain, "GetContainingOutput", 0)).toBe(INVALID_CALL);
        expect(got(output, "GetParent", iid(Interfaces.IDXGIAdapter))).toBe(got(factory, "EnumAdapters", 0));
        const adapter = p.pointer(OUT);
        for (const object of [output, adapter, adapter, adapter, factory, factory, device]) call(object, "Release");
        expect(p.stats.liveObjects).toBeGreaterThan(3);
        expect(call(chain, "Release")).toBe(0);
        expect(p.stats.liveObjects).toBe(0);
    });

    test("what a chain can be", () => {
        const p = start(), { call } = p, factory = p.factory(), device = p.createDevice();
        const create = (...description: Parameters<Program["describeChain"]>) => {
            p.describeChain(...description);
            p.setPointer(SWAP, 0);
            const result = call(factory, "CreateSwapChain", device, DESC, SWAP), chain = p.pointer(SWAP);
            if (!chain) return result;
            expect(call(chain, "GetDesc", AT)).toBe(0);
            call(chain, "Release");
            return [p.u32(AT), p.u32(AT + 4), p.u32(AT + 40), p.u32(AT + p.at.effect), p.u32(AT + p.at.flags)];
        };
        expect(create(64, 48, { buffers: 0 })).toBe(INVALID_CALL);
        expect(create(64, 48, { buffers: 17 })).toBe(INVALID_CALL);
        expect(create(64, 48, { effect: 2 })).toBe(INVALID_CALL);
        expect(create(64, 48, { flags: 0x10000 })).toBe(INVALID_CALL);
        expect(create(64, 48, { window: 0 })).toBe(INVALID_CALL);
        expect(create(64, 48, { flags: 4 })).toBe(UNSUPPORTED); // GDI in the back buffer. Windows can do that.
        expect(create(64, 48, { buffers: 16, effect: 1, flags: 3 })).toEqual([64, 48, 16, 1, 3]);
        // One size that is missing makes the window decide both.
        for (const [width, height] of [[0, 0], [100, 0], [0, 100]] as const) expect(create(width, height, { buffers: 2 })).toEqual([300, 200, 2, 0, 0]);
        for (const args of [[device, 0, SWAP], [0, DESC, SWAP], [factory, DESC, SWAP], [device, DESC, 0]]) {
            expect(call(factory, "CreateSwapChain", ...args)).toBe(INVALID_CALL);
        }
    });

    test("the presents of a chain, without those that only ask", () => {
        const p = start(), { call } = p, { chain } = chainOf(p, p.factory(), 64, 64);
        const presents = () => { expect(call(chain, "GetLastPresentCount", OUT)).toBe(0); return p.u32(OUT); };
        expect(presents()).toBe(0);
        expect([1, 0, 0].map(flags => call(chain, "Present", 0, flags))).toEqual([0, 0, 0]);
        expect([presents(), p.frames.length]).toEqual([2, 2]);
        p.sink.present = () => 0x887a0005;
        call(chain, "Present", 0, 0);
        expect(presents()).toBe(2);
        expect(call(chain, "GetLastPresentCount", 0)).toBe(INVALID_CALL);
    });

    describe("full screen", () => {
        test("with the display mode of the chain, and back", () => {
            const p = start(), { call, calls } = p, factory = p.factory(), { chain } = chainOf(p, factory, 810, 590, { flags: 2, refresh: 75 });
            const output = p.got(chain, "GetContainingOutput");
            expect(p.fullScreen(chain)).toEqual([0, 0]);
            expect(call(chain, "SetFullscreenState", 1, factory)).toBe(INVALID_CALL);
            expect(call(chain, "SetFullscreenState", 0, output)).toBe(INVALID_CALL);
            expect(calls).toEqual([]);

            expect(call(chain, "SetFullscreenState", 1, output)).toBe(0);
            expect(call(chain, "SetFullscreenState", 1, 0)).toBe(0);
            expect(calls.splice(0)).toEqual(["mode 800x600@75", "cover 800x600"]);
            expect(p.sink.fullScreen).toBe(true);
            expect(p.fullScreen(chain)).toEqual([1, output]);
            expect(call(chain, "GetFullscreenState", 0, 0)).toBe(0);
            call(chain, "GetDesc", AT);
            expect([p.u32(AT), p.u32(AT + 4), p.u32(AT + p.at.windowed)]).toEqual([810, 590, 0]);

            expect(call(chain, "SetFullscreenState", 0, 0)).toBe(0);
            expect(call(chain, "SetFullscreenState", 0, 0)).toBe(0);
            expect(calls).toEqual(["mode 1280x720@60", "place 30,40 300x200"]);
            expect(p.sink.fullScreen).toBe(false);
            call(chain, "GetDesc", AT);
            expect(p.u32(AT + p.at.windowed)).toBe(1);
        });

        test("without a switch of the mode", () => {
            const p = start(), { chain } = chainOf(p, p.factory(), 640, 480);
            p.call(chain, "SetFullscreenState", 1, 0);
            p.call(chain, "SetFullscreenState", 0, 0);
            expect(p.calls).toEqual(["cover 1280x720", "place 30,40 300x200"]);
        });

        test("from the start, until the chain is gone", () => {
            const p = start(), factory = p.factory(), { chain } = chainOf(p, factory, 640, 480, { windowed: false, flags: 2 });
            expect(p.calls.splice(0)).toEqual(["mode 640x480@60", "cover 640x480"]);
            expect(p.fullScreen(chain)[0]).toBe(1);
            p.call(p.pointer(OUT), "Release");
            expect(p.call(chain, "Release")).toBe(0);
            expect(p.calls).toEqual(["mode 1280x720@60", "place 30,40 300x200"]);
            expect(p.sink.fullScreen).toBe(false);
        });

        test("another mode, or another size of the window", () => {
            const p = start(), { call, calls, words } = p, { chain } = chainOf(p, p.factory(), 640, 480, { flags: 2 });
            words(AT, 1000, 700, 0, 0, 28, 0, 0);
            expect(call(chain, "ResizeTarget", 0)).toBe(INVALID_CALL);
            expect(call(chain, "ResizeTarget", AT)).toBe(0);
            expect(calls.splice(0)).toEqual(["place 30,40 1000x700"]);
            call(chain, "SetFullscreenState", 1, 0);
            expect(call(chain, "ResizeTarget", AT)).toBe(0);
            call(chain, "SetFullscreenState", 0, 0);
            expect(calls).toEqual(["mode 640x480@60", "cover 640x480", "mode 1024x768@60", "cover 1024x768", "mode 1280x720@60", "place 30,40 1000x700"]);
        });
    });
});
