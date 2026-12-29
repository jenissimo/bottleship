import { describe, expect, spyOn, test } from "bun:test";
import type { D3D1xDepth, D3D1xDraw, D3D1xTarget } from "../../src/worker/backends/d3d1x/commands";
import { getGpuErrorReport, resetGpuErrors } from "../../src/worker/core/gpu-error-log";
import { Logger, LogCategory } from "../../src/worker/core/logger";
import { Win64Call, Win64Imports } from "../../src/worker/wwt/win64/abi";
import { E_INVALIDARG, E_NOINTERFACE, E_NOTIMPL, E_POINTER } from "../../src/worker/winapi/com";
import { installD3D1x } from "../../src/worker/wwt/win64/d3d";
import { Win64Memory } from "../../src/worker/wwt/win64/memory";
import { fakeScreen } from "./helpers/fake-screen";

const iid10 = "044c7e9b2c340641a19f4f2704f689f0";
const iid11 = "f2aa156f08d2894e9ab4489535d34f9c";
const unknown = "0000000000000000c000000000000046";
// The number of a window has 32 bits. Windows gives it to a program sign-extended.
const window = 0x92345678, windowHandle = 0xffffffff_92345678n;

function harness(windows?: Parameters<typeof fakeScreen>[0]) {
    const memory = new Win64Memory(new WebAssembly.Memory({ initial: 9 }), 8 << 16);
    const imports = new Win64Imports(memory);
    const call = new Win64Call(memory, memory.limit, {
        cpu64: { GPR: 0, GS_BASE: 128, SIZE: 512 }, cpu: { XMM: 160 },
    });
    const at = memory.allocate(65536);
    const frames: D3D1xTarget[] = [];
    const clears: number[][] = [];
    const draws: D3D1xDraw[] = [];
    const depthClears: [D3D1xDepth, number, number, number][] = [];
    const released: D3D1xDepth[] = [];
    const resize = { hr: 0, calls: [] as [D3D1xTarget, D3D1xTarget][] };
    const gpu = { removed: false, failure: undefined as Error | undefined };
    const stats = installD3D1x(imports, memory, {
        get removed() { return gpu.removed; },
        present(target) { frames.push(target); return 0; },
        clear(_, color) { clears.push([...color]); },
        draw(_, draw) {
            if (gpu.failure) throw gpu.failure;
            draws.push(draw);
        },
        clearDepthStencil(depth, flags, value, stencil) { depthClears.push([depth, flags, value, stencil]); },
        releaseResource(resource) { released.push(resource); },
        resizeBuffers(old, next) { resize.calls.push([old, next]); return resize.hr; },
    }, fakeScreen(windows).screen);
    function invoke(pc: bigint, ...args: bigint[]) {
        call.enter(0x123456789n, at + 65536n, args);
        expect(imports.dispatch(call, pc)).toBe(0x123456789n);
        return Number(call.reg(0));
    }
    function method(obj: bigint, slot: number, ...args: bigint[]) {
        return invoke(memory.u64(memory.u64(obj) + BigInt(slot * 8)), obj, ...args);
    }
    const data = at + 512n;
    const desc = at + 64n;
    const out = at + 160n;
    const iid = at + 192n;
    function setIid(value: string) { memory.bytes(iid, 16).set(Buffer.from(value, "hex")); }
    for (const [offset, value] of [[0, 80], [4, 56], [16, 28], [28, 1], [36, 32], [40, 1], [56, 1]]) {
        memory.set32(desc + BigInt(offset), value);
    }
    memory.set64(desc + 48n, windowHandle);
    const swap = at, device = at + 8n, level = at + 16n, context = at + 24n;
    const create11 = imports.resolve("D3D11.DLL", "D3D11CreateDeviceAndSwapChain")!;
    function create(api: number) {
        if (api === 110) return invoke(create11, 0n, 1n, 0n, 0n, 0n, 0n, 7n, desc, swap, device, level, context);
        if (api === 101) return invoke(imports.resolve("d3d10_1.dll", "D3D10CreateDeviceAndSwapChain1")!,
            0n, 0n, 0n, 0n, 0xa100n, 32n, desc, swap, device);
        return invoke(imports.resolve("d3d10.dll", "D3D10CreateDeviceAndSwapChain")!,
            0n, 0n, 0n, 0n, 29n, desc, swap, device);
    }
    function setXmm3(value: number) {
        new DataView(memory.wasm.buffer, call.cpu + 160 + 3 * 16, 4).setFloat32(0, value, true);
    }
    return { memory, imports, method, invoke, stats, frames, clears, data, desc, out, iid, setIid,
        draws, depthClears, released, setXmm3, resize, gpu,
        swap, device, level, context, create11, create };
}

// Minimal VS/PS containers for COM validation. The native PE fixtures exercise translated shader bodies.
function shader(vertex: boolean) {
    const bytes = new Uint8Array(108);
    const words = new Uint32Array(bytes.buffer);
    words.set([0x43425844, 0, 0, 0, 0, 1, 108, 2, 40, 88]);
    words.set([0x4e475349, 40, 1, 8, 32, 0, 0, 3, 0, 0xf0f], 10);
    bytes.set(new TextEncoder().encode("POS\0"), 80);
    words.set([0x52444853, 12, vertex ? 0x10040 : 0x40, 3, 0x0100003e], 22);
    return bytes;
}

describe("Win64 indexed drawing and resources", () => {
    test("warns once per dropped draw reason and method, counting every rejection in the session", () => {
        const warn = spyOn(Logger, "warn").mockImplementation(() => {});
        try {
            const h = harness();
            expect(h.create(110)).toBe(0);
            const ctx = h.memory.u64(h.context);
            h.method(ctx, 13, 0n, 0n);
            expect(warn).not.toHaveBeenCalled();
            for (let i = 0; i < 64; ++i) h.method(ctx, 13, 3n, BigInt(i));
            h.method(ctx, 12, 3n, 0n, 0n);
            const snapshot = h.stats.drawDropReasons;
            h.gpu.removed = true;
            h.method(ctx, 13, 3n, 0n);
            expect(warn.mock.calls).toEqual([
                [LogCategory.COM, "Draw dropped: D3D11.Draw: Missing render target"],
                [LogCategory.COM, "Draw dropped: D3D11.DrawIndexed: Missing render target"],
                [LogCategory.COM, "Draw dropped: D3D11.Draw: Device removed"],
            ]);
            expect(snapshot).toEqual({ "D3D11.Draw: Missing render target": 64, "D3D11.DrawIndexed: Missing render target": 1 });
            expect(h.stats.drawDropReasons).toEqual({ ...snapshot, "D3D11.Draw: Device removed": 1 });
            expect(h.stats).toMatchObject({ draws: 0, indexedDraws: 0, emptyDraws: 1, droppedDraws: 66, invalidCalls: 65 });
            expect(h.draws).toHaveLength(0);
        } finally {
            warn.mockRestore();
        }
    });

    test("identifies unsupported D3D10, 10.1 and 11 draw methods while preserving E_NOTIMPL", () => {
        const warn = spyOn(Logger, "warn").mockImplementation(() => {});
        try {
            for (const api of [100, 101, 110]) {
                const h = harness();
                expect(h.create(api)).toBe(0);
                const d11 = api === 110, ctx = h.memory.u64(d11 ? h.context : h.device);
                const slots = d11 ? [20, 21, 38, 39, 40] : [14, 15, 28];
                const names = ["DrawIndexedInstanced", "DrawInstanced", "DrawAuto", "DrawIndexedInstancedIndirect", "DrawInstancedIndirect"];
                const label = d11 ? "D3D11" : api === 101 ? "D3D10.1" : "D3D10";
                for (const [index, slot] of slots.entries()) {
                    expect(h.method(ctx, slot)).toBe(E_NOTIMPL);
                    expect(warn).toHaveBeenLastCalledWith(LogCategory.COM, `Draw dropped: ${label}.${names[index]}: Unsupported method`);
                }
                expect(h.stats).toMatchObject({ invalidCalls: slots.length, droppedDraws: slots.length, draws: 0 });
            }
        } finally {
            warn.mockRestore();
        }
    });

    test("rejects malformed textures, buffer bindings and sampler requests before publishing objects", () => {
        const h = harness();
        expect(h.create(110)).toBe(0);
        const { method, memory: m, data, out } = h;
        const device = m.u64(h.device), context = m.u64(h.context);
        const initial = data + 64n, src = data + 256n;
        const before = h.stats.created;
        const write = (...values: number[]) => values.forEach((value, i) => m.set32(data + BigInt(i * 4), value));
        write(2, 2, 1, 1, 28, 1, 0, 1, 8, 0, 0);
        m.set64(initial, src);
        m.set32(initial + 8n, 7);
        m.set64(out, 0x1234n);
        expect(method(device, 5, data, initial, out)).toBe(E_INVALIDARG);
        expect(m.u64(out)).toBe(0n);
        m.set32(initial + 8n, 8);
        m.set64(initial, 0x1_00000000n + src);
        expect(method(device, 5, data, initial, out)).toBe(E_POINTER);
        m.set64(initial, src);
        expect(method(device, 5, data, initial, 0n)).toBe(1);
        write(2, 2, 2, 1, 28, 1, 0, 1, 8, 0, 0);
        expect(method(device, 5, data, initial, out)).toBe(0x887a0004);
        write(8, 1, 4, 0, 0, 0);
        expect(method(device, 3, data, initial, out)).toBe(E_INVALIDARG);
        write(16, 1, 5, 0, 0, 0);
        expect(method(device, 3, data, initial, out)).toBe(E_INVALIDARG);
        write(0x55, 3, 3, 3, 0, 8, 1, 0, 0, 0, 0, 0, 0);
        expect(method(device, 23, data, out)).toBe(0x887a0004);
        expect(h.stats.created).toBe(before);
        write(16, 1, 2, 0, 0, 0);
        expect(method(device, 3, data, initial, out)).toBe(0);
        const ib = m.u64(out);
        const invalidBefore = h.stats.invalidCalls;
        method(context, 19, ib, 57n, 1n);
        method(context, 19, ib, 41n, 0n);
        method(context, 7, 0n, 1n, out);
        method(context, 10, 16n, 1n, out);
        method(context, 8, 127n, 2n, out);
        expect(h.stats.invalidCalls - invalidBefore).toBe(5);
        method(ib, 2);
        method(context, 2);
        method(m.u64(h.swap), 2);
        method(device, 2);
        expect(h.stats.liveObjects).toBe(0);
    });

    for (const api of [100, 101, 110] as const) test(`${api} preserves resource snapshots, slots and signed index bases`, () => {
        const h = harness();
        const { method, data, out, memory: m } = h;
        expect(h.create(api)).toBe(0);
        const d11 = api === 110;
        const device = m.u64(h.device), swap = m.u64(h.swap), context = d11 ? m.u64(h.context) : device;
        const objects: bigint[] = [];
        const at = data + 64n, initial = data + 128n, src = data + 256n;
        function words(ptr: bigint, ...values: number[]) {
            values.forEach((v, i) => m.set32(ptr + BigInt(i * 4), v));
        }
        function make(slot: number, ...args: bigint[]) {
            expect(method(device, slot, ...args, out)).toBe(0);
            const ptr = m.u64(out);
            expect(ptr).not.toBe(0n);
            objects.push(ptr);
            return ptr;
        }
        function makeBuffer(flags: number, bytes: number) {
            words(at, bytes, 1, flags, 0, 0, 0);
            m.set64(initial, src);
            return make(d11 ? 3 : 71, at, initial);
        }
        function bind(slot: number, index: bigint, obj: bigint) {
            m.set64(out, obj);
            method(context, slot, index, 1n, out);
        }
        h.setIid(d11 ? iid11 : iid10);
        expect(method(swap, 9, 0n, h.iid, out)).toBe(0);
        const back = m.u64(out);
        const rtv = make(d11 ? 9 : 76, back, 0n);
        method(back, 2);
        words(at, 80, 56, 1, 1, 45, 1, 0, 0, 0x40, 0, 0);
        const depth = make(d11 ? 5 : 73, at, 0n);
        words(at, 45, 3, 0, 0, 0, 0);
        const dsv = make(d11 ? 10 : 77, depth, at);
        m.set64(out, rtv);
        method(context, d11 ? 33 : 24, 1n, out, dsv);
        h.setXmm3(0.625);
        method(context, d11 ? 53 : 36, dsv, 3n, 0n, 0x1a5n);
        expect(h.depthClears).toEqual([[{ width: 80, height: 56, format: 45 }, 3, 0.625, 0xa5]]);
        words(at, 2, 2, 1, 1, 28, 1, 0, 1, 8, 0, 0);
        m.set64(initial, src);
        m.set32(initial + 8n, 12);
        words(src, 1, 2, 0xffffffff, 3, 4);
        const texture = make(d11 ? 5 : 73, at, initial);
        const srv = make(d11 ? 7 : api === 101 ? 98 : 75, texture, 0n);
        bind(d11 ? 8 : 4, 3n, srv);
        words(at, 0x15, 3, 2, 1, 0, 1, 1, 0, 0, 0, 0, 0, 0x3f800000);
        const sampler = make(d11 ? 23 : 86, at);
        expect(make(d11 ? 23 : 86, at)).toBe(sampler);
        bind(d11 ? 10 : 6, 4n, sampler);
        words(src, 0x12345678, 0, 0, 0);
        const constants = makeBuffer(4, 16);
        bind(d11 ? 7 : 3, 5n, constants);
        bind(d11 ? 16 : 10, 2n, constants);
        const vb = makeBuffer(1, 48);
        m.set64(out, vb);
        words(at, 16, 0);
        method(context, d11 ? 18 : 12, 0n, 1n, out, at, at + 4n);
        const use32 = api === 101;
        if (use32) words(src, 0xffffffff, 0xffffffff, 1, 3, 2);
        else words(src, 0xffffffff, 0x30001, 2);
        const ib = makeBuffer(2, use32 ? 20 : 10);
        method(context, d11 ? 19 : 13, ib, use32 ? 42n : 57n, use32 ? 4n : 2n);
        method(context, d11 ? 24 : 18, 4n);
        words(at, 0, 0, d11 ? 0x42a00000 : 80, d11 ? 0x42600000 : 56, 0, 0x3f800000);
        method(context, d11 ? 44 : 30, 1n, at);
        m.bytes(src, 108).set(shader(true));
        const vs = make(d11 ? 12 : 79, src, 108n, ...(d11 ? [0n] : []));
        m.set64(at, src + 80n);
        words(at + 8n, 0, 2, 0, 0, 0, 0);
        const layout = make(d11 ? 11 : 78, at, 1n, src, 108n);
        m.bytes(src, 108).set(shader(false));
        const ps = make(d11 ? 15 : 82, src, 108n, ...(d11 ? [0n] : []));
        method(context, d11 ? 17 : 11, layout);
        method(context, d11 ? 11 : 7, vs, 0n, 0n);
        method(context, d11 ? 9 : 5, ps, 0n, 0n);
        m.bytes(data, 512).fill(0);
        const release = () => { for (const obj of objects) method(obj, 2); };
        if (d11) release();
        method(context, d11 ? 89 : 56, 0n, 0n, out);
        expect(m.u64(out)).toBe(dsv);
        expect(method(dsv, 2)).toBe(d11 ? 0 : 1);
        expect(h.released).toHaveLength(0);
        method(context, d11 ? 12 : 8, 3n, 1n, -1n);
        expect(h.stats.invalidCalls).toBe(0);
        expect(h.stats.indexedDraws).toBe(1);
        const draw = h.draws[0];
        expect(draw.index).toMatchObject({ format: use32 ? 42 : 57, offset: use32 ? 4 : 2, firstIndex: 1, baseVertex: -1, indexCount: 3 });
        expect(draw.depth).toBe(h.depthClears[0][0]);
        expect(draw.psTextures?.[3]?.rowPitch).toBe(8);
        expect(draw.psTextures?.[3]?.bytes).toEqual(new Uint8Array(Uint32Array.of(1, 2, 3, 4).buffer));
        expect(draw.psSamplers?.[4]?.filter).toBe(0x15);
        expect(draw.vsConstants?.[5]?.[0]).toBe(0x78);
        expect(draw.psConstants?.[2]).toBe(draw.vsConstants?.[5]);
        method(context, d11 ? 12 : 8, 4n, 1n, -1n);
        method(context, d11 ? 12 : 8, 3n, 1n, -2n);
        method(context, d11 ? 12 : 8, 3n, 1n, 0n);
        expect(h.stats.invalidCalls).toBe(3);
        expect(h.stats.droppedDraws).toBe(3);
        expect(Object.values(h.stats.drawDropReasons)).toEqual([2, 1]);
        if (d11) {
            resetGpuErrors();
            try {
                h.gpu.failure = new Error("GPU rejected draw");
                expect(() => method(context, 12, 3n, 1n, -1n)).toThrow(h.gpu.failure);
                expect(getGpuErrorReport().bySite).toEqual({ "d3d1x.draw": 1 });
                expect(h.stats.drawDropReasons["D3D11.DrawIndexed: Backend failure"]).toBe(1);
                expect(h.stats).toMatchObject({ invalidCalls: 3, draws: 1, indexedDraws: 1, droppedDraws: 4 });
            } finally {
                resetGpuErrors();
            }
        }
        words(at, 0, 0, 0, 0, 0, 0x3f800000);
        method(context, d11 ? 44 : 30, 1n, at);
        method(context, d11 ? 12 : 8, 3n, 1n, -1n);
        expect(h.stats.emptyDraws).toBe(1);
        expect(h.draws.length).toBe(1);
        if (!d11) release();
        else method(context, 110);
        expect(h.released.length).toBe(2);
        expect(h.released).toContain(draw.psTextures![3]!);
        expect(h.released).toContain(draw.depth!);
        if (d11) method(context, 2);
        method(swap, 2);
        method(device, 2);
        expect(h.stats.liveObjects).toBe(0);
        expect(h.stats.created).toBe(h.stats.released);
    });
});

describe("Win64 DXGI ResizeBuffers", () => {
    for (const api of [100, 101, 110] as const) test(`${api} protects back-buffer references and commits a new surface`, () => {
        const h = harness();
        const { memory: m, method, out, data, resize } = h;
        const d11 = api === 110;
        expect(h.create(api)).toBe(0);
        const swap = m.u64(h.swap), device = m.u64(h.device);
        const context = d11 ? m.u64(h.context) : device;
        h.setIid(d11 ? iid11 : iid10);
        const get = () => {
            expect(method(swap, 9, 0n, h.iid, out)).toBe(0);
            return m.u64(out);
        };
        const change = () => method(swap, 13, 0n, 123n, 71n, 0n, 0n);
        const back = get();
        expect(get()).toBe(back);
        method(back, 2);
        expect(change()).toBe(0x887a0001);
        expect(method(device, d11 ? 9 : 76, back, 0n, out)).toBe(0);
        const view = m.u64(out);
        method(back, 2);
        expect(change()).toBe(0x887a0001);
        method(context, d11 ? 33 : 24, 1n, out, 0n);
        if (d11) method(view, 2);
        m.bytes(data, 24).fill(0xff);
        method(context, d11 ? 89 : 56, 2n, data, data + 16n);
        expect(m.u64(data)).toBe(view);
        expect(m.u64(data + 8n)).toBe(0n);
        expect(m.u64(data + 16n)).toBe(0n);
        expect(change()).toBe(0x887a0001);
        expect(method(view, 2)).toBe(d11 ? 0 : 1);
        expect(resize.calls).toHaveLength(0);
        expect(method(swap, 12, data)).toBe(0);
        expect(m.u32(data)).toBe(80);
        expect(m.u32(data + 4n)).toBe(56);
        if (!d11) {
            method(context, 24, 0n, 0n, 0n);
            method(view, 2);
        }
        expect(change()).toBe(0);
        method(context, d11 ? 89 : 56, 1n, out, 0n);
        expect(m.u64(out)).toBe(0n);
        expect(method(swap, 12, data)).toBe(0);
        expect(m.u32(data)).toBe(123);
        expect(m.u32(data + 4n)).toBe(71);
        expect(m.u32(data + 16n)).toBe(28);
        expect(m.u32(data + 40n)).toBe(1);
        const next = get();
        expect(next).not.toBe(back);
        method(next, d11 ? 10 : 12, data);
        expect(m.u32(data)).toBe(123);
        expect(m.u32(data + 4n)).toBe(71);
        expect(m.u32(data + 16n)).toBe(28);
        method(next, 2);
        expect(method(swap, 8, 0n, 0n)).toBe(0);
        expect(h.frames[0]).toBe(resize.calls[0][1]);
        expect(h.stats.resizes).toBe(1);
        expect(h.stats.resizeFailures).toBe(3);
        expect(h.stats.invalidCalls).toBe(0);
        if (d11) method(context, 2);
        method(swap, 2);
        method(device, 2);
        expect(h.stats.liveObjects).toBe(0);
    });

    test("takes both sizes from the window when one is missing, and preserves state on a failed backend resize", () => {
        const h = harness({ [window]: { x: 0, y: 0, width: 101, height: 66 } });
        const { memory: m, method, resize, data } = h;
        m.set32(h.desc, 0);
        expect(h.create(110)).toBe(0);
        const swap = m.u64(h.swap);
        expect(m.u32(h.desc)).toBe(0);
        expect(method(swap, 12, data)).toBe(0);
        expect([m.u32(data), m.u32(data + 4n)]).toEqual([101, 66]);
        const context = m.u64(h.context);
        h.setIid(iid11);
        expect(method(swap, 9, 0n, h.iid, h.out)).toBe(0);
        const back = m.u64(h.out);
        expect(method(m.u64(h.device), 9, back, 0n, h.out)).toBe(0);
        const view = m.u64(h.out);
        method(context, 33, 1n, h.out, 0n);
        method(back, 2);
        method(view, 2);
        const before = h.stats.liveObjects;
        resize.hr = 0x8007000e;
        expect(method(swap, 13, 1n, 88n, 0n, 87n, 0n)).toBe(0x8007000e);
        expect(h.stats.liveObjects).toBe(before);
        method(context, 89, 1n, h.out, 0n);
        expect(m.u64(h.out)).toBe(view);
        method(view, 2);
        expect(method(swap, 12, data)).toBe(0);
        expect(m.u32(data + 16n)).toBe(28);
        expect(m.u32(data + 4n)).toBe(66);
        resize.hr = 0;
        expect(method(swap, 13, 1n, 88n, 0n, 87n, 0n)).toBe(0);
        expect(resize.calls[0][0]).toBe(resize.calls[1][0]);
        expect(resize.calls[1][1]).toEqual({ api: 110, hwnd: window, width: 101, height: 66, format: 87 });
        expect(h.stats.liveObjects).toBe(before - 1);
        method(context, 89, 1n, h.out, 0n);
        expect(m.u64(h.out)).toBe(0n);
        method(context, 2);
        method(swap, 2);
        method(m.u64(h.device), 2);
        expect(h.stats.liveObjects).toBe(0);
    });
});

describe("Win64 DXGI and D3D COM calls", () => {
    for (const api of [100, 101, 110] as const) test(`${api} preserves interface identity and balances child lifetimes`, () => {
        const h = harness();
        const { method, memory: m, out, iid, data } = h;
        const d11 = api === 110;
        expect(h.create(api)).toBe(0);
        const swap = m.u64(h.swap), device = m.u64(h.device);
        const context = d11 ? m.u64(h.context) : device;
        if (api === 101) expect(method(device, 100)).toBe(0xa100);
        if (d11) {
            expect(m.u32(h.level)).toBe(0xb000);
            method(device, 40, out);
            expect(m.u64(out)).toBe(context);
            expect(method(context, 2)).toBe(1);
        }
        h.setIid(d11 ? iid10 : iid11);
        expect(method(swap, 9, 0n, iid, out)).toBe(E_NOINTERFACE);
        expect(m.u64(out)).toBe(0n);
        h.setIid(d11 ? iid11 : iid10);
        expect(method(swap, 9, 1n, iid, out)).toBe(0x887a0001);
        expect(method(swap, 9, 0n, iid, out)).toBe(0);
        const back = m.u64(out);
        h.setIid(unknown);
        expect(method(back, 0, iid, out)).toBe(0);
        expect(m.u64(out)).toBe(back);
        expect(method(back, 2)).toBe(1);
        expect(method(device, d11 ? 9 : 76, back, 0n, 0n)).toBe(1);
        expect(method(device, d11 ? 9 : 76, back, 0n, out)).toBe(0);
        const view = m.u64(out);
        method(context, d11 ? 33 : 24, 1n, out, 0n);
        method(back, 2);
        const color = [0.75, 0.25, 0, 1];
        color.forEach((v, i) => m.view(data, 16).setFloat32(i * 4, v, true));
        method(context, d11 ? 50 : 35, view, data);
        expect(h.clears).toEqual([color]);
        expect(method(swap, 8, 0n, 1n)).toBe(0);
        expect(method(swap, 8, 5n, 0n)).toBe(0x887a0001);
        expect(h.frames.length).toBe(0);
        expect(method(swap, 8, 1n, 0n)).toBe(0);
        expect(h.frames).toEqual([{ api, hwnd: window, width: 80, height: 56, format: 28 }]);
        method(swap, 2);
        method(device, 2);
        method(view, 7, out);
        expect(m.u64(out)).toBe(back);
        method(back, 2);
        method(view, 2);
        if (d11) method(context, 2);
        expect(h.stats.liveObjects).toBe(0);
        expect(h.stats.created).toBe(h.stats.released);
        expect(h.stats.invalidCalls).toBe(0);
    });

    test("rejects invalid output regions and unsupported descriptors before allocation", () => {
        const h = harness();
        const { memory: m, desc, swap, context, device, level } = h;
        m.set64(device, 1n);
        m.set64(swap, 1n);
        expect(h.invoke(h.create11, 0n, 1n, 0n, 0n, 0n, 0n, 7n, desc, swap, device, level,
            0x1_00000000n + context)).toBe(E_POINTER);
        expect(m.u64(device)).toBe(0n);
        expect(m.u64(swap)).toBe(0n);
        expect(h.invoke(h.create11, 0n, 1n, 0n, 0n, 0n, 0n, 7n, desc, swap, device, device + 4n, context)).toBe(E_INVALIDARG);
        expect(h.invoke(h.create11, 0n, 1n, 0n, 0n, 0n, 0n, 6n, desc, swap, device, level, context)).toBe(E_INVALIDARG);
        m.set32(desc + 28n, 4);
        expect(h.create(110)).toBe(0x887a0004);
        expect(h.stats.created).toBe(0);
    });

    test("device-only feature negotiation and vertex buffer validation without swap chain", () => {
        const h = harness();
        const { memory: m, data, out, method } = h;
        const pc = h.imports.resolve("d3d11.dll", "D3D11CreateDevice")!;
        m.set32(data, 0xa100);
        m.set32(data + 4n, 0xa000);
        expect(h.invoke(pc, 0n, 1n, 0n, 0n, data, 2n, 7n, h.device, h.level, 0n)).toBe(0);
        const device = m.u64(h.device);
        expect(m.u32(h.level)).toBe(0xa100);
        expect(method(device, 37)).toBe(0xa100);
        const initial = data + 32n;
        m.set32(data, 48);
        m.set32(data + 4n, 1);
        m.set32(data + 8n, 1);
        expect(method(device, 3, data, 0n, out)).toBe(E_INVALIDARG);
        m.set64(initial, 0x1_00000000n + data);
        expect(method(device, 3, data, initial, out)).toBe(E_POINTER);
        expect(m.u64(out)).toBe(0n);
        m.set64(initial, data + 64n);
        expect(method(device, 3, data, initial, 0n)).toBe(1);
        expect(method(device, 3, data, initial, out)).toBe(0);
        const buffer = m.u64(out);
        method(buffer, 10, data + 128n);
        expect(m.u32(data + 128n)).toBe(48);
        method(buffer, 2);
        method(device, 2);
        expect(h.stats.liveObjects).toBe(0);
    });

    test("recycles guest slots without allocating new thunks", () => {
        const h = harness();
        const { memory: m, method } = h;
        const slots = new Set<bigint>();
        const use = () => {
            expect(h.create(110)).toBe(0);
            for (const out of [h.context, h.swap, h.device]) {
                const object = m.u64(out);
                slots.add(object);
                method(object, 2);
            }
            expect(h.stats.liveObjects).toBe(0);
        };
        // The first device brings the tables of its interfaces.
        use();
        const before = h.imports.thunk(() => 0);
        const initial = m.findSpace(4096);
        for (let i = 0; i < 32; ++i) use();
        expect(slots.size).toBeLessThanOrEqual(4);
        expect(m.findSpace(4096)).toBe(initial);
        expect(h.imports.thunk(() => 0)).toBe(before + 16n);
    });
});
