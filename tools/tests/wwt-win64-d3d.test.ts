import { describe, expect, test } from "bun:test";
import type { D3D1xTarget } from "../../src/worker/backends/d3d1x/commands";
import { Win64Call, Win64Imports } from "../../src/worker/wwt/win64/abi";
import { E_INVALIDARG, E_NOINTERFACE, E_POINTER } from "../../src/worker/wwt/win64/com";
import { installD3D1x } from "../../src/worker/wwt/win64/d3d";
import { Win64Memory } from "../../src/worker/wwt/win64/memory";

const iid10 = "044c7e9b2c340641a19f4f2704f689f0";
const iid11 = "f2aa156f08d2894e9ab4489535d34f9c";
const unknown = "0000000000000000c000000000000046";

function harness() {
    const memory = new Win64Memory(new WebAssembly.Memory({ initial: 9 }), 8 << 16);
    const imports = new Win64Imports(memory);
    const call = new Win64Call(memory, memory.limit, {
        cpu64: { GPR: 0, GS_BASE: 128, SIZE: 512 }, cpu: { XMM: 160 },
    });
    const at = memory.allocate(65536);
    const frames: D3D1xTarget[] = [];
    const clears: number[][] = [];
    const stats = installD3D1x(imports, memory, {
        present(target) { frames.push(target); return 0; },
        clear(_, color) { clears.push([...color]); },
        draw() { throw new Error("Unexpected Draw"); },
    });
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
    memory.set64(desc + 48n, 0x1_12345678n);
    const swap = at, device = at + 8n, level = at + 16n, context = at + 24n;
    const create11 = imports.resolve("D3D11.DLL", "D3D11CreateDeviceAndSwapChain")!;
    function create(api: number) {
        if (api === 110) return invoke(create11, 0n, 1n, 0n, 0n, 0n, 0n, 7n, desc, swap, device, level, context);
        if (api === 101) return invoke(imports.resolve("d3d10_1.dll", "D3D10CreateDeviceAndSwapChain1")!,
            0n, 0n, 0n, 0n, 0xa100n, 32n, desc, swap, device);
        return invoke(imports.resolve("d3d10.dll", "D3D10CreateDeviceAndSwapChain")!,
            0n, 0n, 0n, 0n, 29n, desc, swap, device);
    }
    return { memory, imports, method, invoke, stats, frames, clears, data, desc, out, iid, setIid,
        swap, device, level, context, create11, create };
}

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
        expect(h.frames).toEqual([{ api, width: 80, height: 56, format: 28 }]);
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
        const before = h.imports.thunk(() => 0);
        const initial = m.findSpace(4096);
        const slots = new Set<bigint>();
        for (let i = 0; i < 32; ++i) {
            expect(h.create(110)).toBe(0);
            for (const out of [h.context, h.swap, h.device]) {
                const object = m.u64(out);
                slots.add(object);
                method(object, 2);
            }
            expect(h.stats.liveObjects).toBe(0);
        }
        expect(slots.size).toBeLessThanOrEqual(4);
        expect(m.findSpace(4096)).toBe(initial);
        expect(h.imports.thunk(() => 0)).toBe(before + 16n);
    });
});
