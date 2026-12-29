import { describe, expect, test } from "bun:test";
import type { D3D1xDeviceSource, D3D1xDraw, D3D1xSink, D3D1xTarget } from "../../src/worker/backends/d3d1x/commands";
import type { DxbcTranslator } from "../../src/worker/backends/d3d1x/translator";
import { D3D1xWebGpu } from "../../src/worker/backends/d3d1x/webgpu";
import { Win64Call, Win64Imports } from "../../src/worker/wwt/win64/abi";
import { E_INVALIDARG, E_NOINTERFACE, E_POINTER } from "../../src/worker/winapi/com";
import { installD3D1x } from "../../src/worker/wwt/win64/d3d";
import { Win64Memory } from "../../src/worker/wwt/win64/memory";
import { fakeScreen } from "./helpers/fake-screen";

const IID = {
    unknown: "0000000000000000c000000000000046",
    dxgi: "fa77ec547713e6448c3288fd5f44c84c",
    factory: "ec66717bc721ae44b21ac9ae321ae369",
    texture: "f2aa156f08d2894e9ab4489535d34f9c",
};

function setup(extra?: Partial<D3D1xSink>, sink?: D3D1xSink | D3D1xDeviceSource) {
    const m = new Win64Memory(new WebAssembly.Memory({ initial: 17 }), 16 << 16);
    const imports = new Win64Imports(m);
    const call = new Win64Call(m, m.limit, {
        cpu64: { GPR: 0, GS_BASE: 128, SIZE: 512 }, cpu: { XMM: 160 },
    });
    const out = m.allocate(65536), iid = out + 64n, desc = out + 128n, src = out + 512n;
    const draws: D3D1xDraw[] = [], frames: D3D1xTarget[] = [], refs: bigint[] = [];
    const parked: Promise<number>[] = [];
    const hwnd = 0x12345678;
    const { screen } = fakeScreen({ [hwnd]: { x: 0, y: 0, width: 8, height: 4 } });
    const stats = installD3D1x(imports, m, sink ?? {
        clear() {}, draw(_, d) { draws.push(d); }, present(t) { frames.push(t); return 0; }, ...extra,
    }, screen, job => parked.push(job));
    function invoke(pc: bigint, ...args: bigint[]) {
        call.enter(0x1_1234abcdn, out + 65536n, args);
        expect(imports.dispatch(call, pc)).toBe(0x1_1234abcdn);
        return Number(call.reg(0));
    }
    function method(obj: bigint, slot: number, ...args: bigint[]) {
        return invoke(m.u64(m.u64(obj) + BigInt(slot * 8)), obj, ...args);
    }
    function words(p: bigint, ...values: number[]) {
        values.forEach((v, i) => m.set32(p + BigInt(i * 4), v));
    }
    function get(obj: bigint, slot: number, ...args: bigint[]) {
        expect(method(obj, slot, ...args, out)).toBe(0);
        const ptr = m.u64(out);
        expect(ptr).not.toBe(0n);
        refs.push(ptr);
        return ptr;
    }
    function guid(name: keyof typeof IID) {
        m.bytes(iid, 16).set(Buffer.from(IID[name], "hex"));
        return iid;
    }
    function release(obj: bigint) {
        const index = refs.lastIndexOf(obj);
        expect(index).toBeGreaterThanOrEqual(0);
        refs.splice(index, 1);
        return method(obj, 2);
    }
    function finish() {
        for (const obj of refs.reverse()) method(obj, 2);
        expect(stats.liveObjects).toBe(0);
        expect(stats.created).toBe(stats.released);
    }
    const create = imports.resolve("d3d11.dll", "D3D11CreateDevice")!;
    expect(invoke(create, 0n, 1n, 0n, 0n, 0n, 0n, 7n, out, out + 8n, out + 16n)).toBe(0);
    const device = m.u64(out), context = m.u64(out + 16n);
    expect(m.u32(out + 8n)).toBe(0xb000);
    refs.push(device, context);
    const dxgi = get(device, 0, guid("dxgi"));
    const adapter = get(dxgi, 7);
    const factory = get(adapter, 6, guid("factory"));
    words(desc, 0, 0, 0, 0, 87, 0, 0, 1, 0, 32, 1);
    m.set64(desc + 48n, BigInt(hwnd));
    m.set32(desc + 56n, 1);
    const swap = get(factory, 10, device, desc);
    const back = get(swap, 9, 0n, guid("texture"));
    return { m, out, desc, src, words, method, guid, get, device, context, dxgi, adapter, factory,
        swap, back, stats, draws, frames, parked, finish, release, imports, invoke };
}

type Harness = ReturnType<typeof setup>;

function pipeline(h: Harness) {
    const { m, out, desc, src, words, method, device, context, get } = h;
    get(device, 9, h.back, 0n);
    method(context, 33, 1n, out, 0n);
    words(desc, 0, 0, 0x41000000, 0x40800000, 0, 0x3f800000);
    method(context, 44, 1n, desc);
    method(context, 24, 4n);
    // Minimal DXBC container with one POS input. The layout also has an unused second attribute.
    words(src, 0x43425844, 0, 0, 0, 0, 1, 108, 2, 40, 88, 0x4e475349, 40, 1, 8, 32, 0, 0, 3, 0, 0xf0f,
        0x00534f50, 0, 0x52444853, 12, 0x10040, 3, 0x0100003e);
    method(context, 11, get(device, 12, src, 108n, 0n), 0n, 0n);
    m.set64(desc, src + 80n);
    words(desc + 8n, 0, 2, 0, 0, 0, 0);
    m.set64(desc + 32n, src + 80n);
    words(desc + 40n, 1, 16, 0, 16, 0, 0);
    method(context, 17, get(device, 11, desc, 2n, src, 108n), 0n);
    m.set32(src + 96n, 0x40);
    method(context, 9, get(device, 15, src, 108n, 0n), 0n, 0n);
    words(desc, 48, 2, 1, 0x10000, 0, 0);
    const vb = get(device, 3, desc, 0n);
    words(desc, 16, 0);
    method(context, 18, 0n, 1n, out, desc, desc + 4n);
    words(desc, 6, 0, 2, 0, 0, 0);
    const ib = get(device, 3, desc, 0n);
    words(src, 0x10000, 2);
    method(context, 48, ib, 0n, 0n, src, 0n, 0n);
    method(context, 19, ib, 57n, 0n);
    return vb;
}

describe("Win64 DXGI and D3D11 context", () => {
    test("removed devices stay removed across a parked CreateDevice and a new swap chain", async () => {
        let removed = false;
        const old = {
            get removed() { return removed; },
            clear() { throw new Error("cleared the retired device"); },
            draw() { throw new Error("drew on the retired device"); },
            present() { throw new Error("presented on the retired device"); },
        };
        const presented: D3D1xTarget[] = [];
        const next: D3D1xSink = {
            clear() {}, draw() {}, present(target) { presented.push(target); return 0; },
        };
        const h = setup(undefined, { acquireDevice: () => removed ? Promise.resolve(next) : old });
        const { method, invoke, imports, device, context, swap, m, out, desc, parked } = h;
        const rtv = h.get(device, 9, h.back, 0n);
        expect(method(device, 39)).toBe(0);
        removed = true;
        method(context, 50, rtv, desc);
        expect(h.stats.clears).toBe(0);
        expect(method(device, 39)).toBe(0x887a0005);
        expect(method(swap, 8, 0n, 1n)).toBe(0x887a0005);
        expect(method(swap, 13, 1n, 8n, 4n, 87n, 0n)).toBe(0x887a0005);
        const create = imports.resolve("d3d11.dll", "D3D11CreateDeviceAndSwapChain")!;
        invoke(create, 0n, 1n, 0n, 0n, 0n, 0n, 7n, desc, out, out + 8n, 0n, 0n);
        expect(parked).toHaveLength(1);
        expect(m.u64(out)).toBe(0n);
        m.set64(desc + 48n, 0n);
        expect(await parked[0]).toBe(0);
        const chain = m.u64(out), replacement = m.u64(out + 8n);
        expect(method(replacement, 39)).toBe(0);
        expect(method(chain, 8, 1n, 0n)).toBe(0);
        expect(method(swap, 8, 1n, 0n)).toBe(0x887a0005);
        expect(presented).toEqual([{ api: 110, hwnd: 0x12345678, width: 8, height: 4, format: 87 }]);
        expect(h.stats.presents).toBe(1);
        method(chain, 2);
        method(replacement, 2);
        h.finish();
    });

    test("keeps canonical IUnknown, adapter and factory identities across interface transitions", () => {
        const h = setup();
        const { m, out, method, get, guid, device, dxgi, adapter, factory, swap, desc } = h;
        expect(get(dxgi, 0, guid("unknown"))).toBe(device);
        expect(get(device, 0, guid("dxgi"))).toBe(dxgi);
        expect(get(factory, 7, 0n)).toBe(adapter);
        expect(get(swap, 6, guid("factory"))).toBe(factory);
        expect(method(dxgi, 0, guid("texture"), out)).toBe(E_NOINTERFACE);
        expect(m.u64(out)).toBe(0n);
        expect(method(factory, 7, 1n, out)).toBe(0x887a0002);
        expect(method(adapter, 8, desc)).toBe(0);
        expect(m.u64(desc + 296n)).not.toBe(0n);
        expect(method(swap, 12, desc)).toBe(0);
        expect([m.u32(desc), m.u32(desc + 4n)]).toEqual([8, 4]);
        expect(method(swap, 8, 1n, 0n)).toBe(0);
        expect(h.frames).toEqual([{ api: 110, hwnd: 0x12345678, width: 8, height: 4, format: 87 }]);
        h.finish();
    });

    test("rejects a second swap chain from any device or factory sharing a live back buffer", () => {
        const started: D3D1xTarget[] = [];
        const h = setup({ beginSwapChain(target) { started.push(target); return 0; } });
        const { m, out, desc, get, guid, method, imports, invoke, device, stats, release } = h;
        const unsupported = 0x887a0004;
        const create = imports.resolve("d3d11.dll", "D3D11CreateDevice")!;
        expect(invoke(create, 0n, 1n, 0n, 0n, 0n, 0n, 7n, out, 0n, 0n)).toBe(0);
        const other = m.u64(out);
        const otherFactory = get(get(get(other, 0, guid("dxgi")), 7), 6, guid("factory"));
        expect(otherFactory).not.toBe(h.factory);
        const before = stats.created;
        const reject = (factory: bigint, owner: bigint) => {
            m.set64(out, 1n);
            expect(method(factory, 10, owner, desc, out)).toBe(unsupported);
            expect(m.u64(out)).toBe(0n);
            expect(started).toHaveLength(1);
        };
        reject(h.factory, device);
        reject(otherFactory, other);
        for (const [dll, name, args] of [
            ["d3d10.dll", "D3D10CreateDeviceAndSwapChain", [0n, 0n, 0n, 0n, 29n]],
            ["d3d10_1.dll", "D3D10CreateDeviceAndSwapChain1", [0n, 0n, 0n, 0n, 0xa100n, 32n]],
            ["d3d11.dll", "D3D11CreateDeviceAndSwapChain", [0n, 1n, 0n, 0n, 0n, 0n, 7n]],
        ] as const) {
            m.bytes(out, 32).fill(0xff);
            expect(invoke(imports.resolve(dll, name)!, ...args, desc, out, out + 8n, out + 16n, out + 24n)).toBe(unsupported);
            expect(m.u64(out)).toBe(0n);
            expect(m.u64(out + 8n)).toBe(0n);
            if (dll === "d3d11.dll") {
                expect(m.u32(out + 16n)).toBe(0);
                expect(m.u64(out + 24n)).toBe(0n);
            }
        }
        expect(stats.created).toBe(before);
        expect(method(h.swap, 8, 0n, 0n)).toBe(0);
        expect(h.frames[0]).toBe(started[0]);
        release(h.swap);
        reject(otherFactory, other);
        const view = get(device, 9, h.back, 0n);
        release(h.back);
        reject(otherFactory, other);
        m.set64(out, view);
        method(h.context, 33, 1n, out, 0n);
        release(view);
        reject(otherFactory, other);
        method(h.context, 110);
        const next = get(otherFactory, 10, other, desc);
        expect(started).toHaveLength(2);
        expect(started[1]).not.toBe(started[0]);
        expect(method(next, 8, 0n, 0n)).toBe(0);
        expect(h.frames[1]).toBe(started[1]);
        method(other, 2);
        h.finish();
    });

    test("a rejected chain preserves the live WebGPU surface and its same-size successor starts with fresh pixels", () => {
        const textures: { red: number; destroyed: boolean }[] = [];
        const gpu = {
            limits: { maxTextureDimension2D: 8192 },
            createTexture({ size, format }: { size: GPUExtent3DDict; format: string }) {
                const t = { ...size, format, red: 0, destroyed: false,
                    createView() { return this; }, destroy() { this.destroyed = true; } };
                textures.push(t);
                return t;
            },
            createCommandEncoder() {
                return {
                    beginRenderPass({ colorAttachments: [a] }: {
                        colorAttachments: { view: { red: number }; clearValue: { r: number } }[];
                    }) {
                        a.view.red = a.clearValue.r;
                        return { end() {} };
                    },
                    finish() {},
                };
            },
            queue: { submit() {} },
        };
        const sink = new D3D1xWebGpu(gpu as unknown as GPUDevice, {} as DxbcTranslator);
        const global = globalThis as Record<string, unknown>;
        const usage = global.GPUTextureUsage;
        try {
            global.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 };
            const h = setup(undefined, sink);
            const { get, method, release, swap, back, desc, device, context, src, out, factory, words } = h;
            const rtv = get(device, 9, back, 0n);
            words(src, 0x3f800000, 0, 0, 0x3f800000);
            method(context, 50, rtv, src);
            expect(method(swap, 8, 1n, 0n)).toBe(0);
            expect(textures[0].red).toBe(1);
            expect(method(factory, 10, device, desc, out)).toBe(0x887a0004);
            release(swap);
            release(back);
            expect(method(factory, 10, device, desc, out)).toBe(0x887a0004);
            expect(textures).toHaveLength(1);
            expect(Object.is(sink.currentTexture, textures[0])).toBeTrue();
            expect(textures[0]).toMatchObject({ red: 1, destroyed: false });
            release(rtv);
            const next = get(factory, 10, device, desc);
            expect(method(next, 8, 0n, 0n)).toBe(0);
            expect(textures).toHaveLength(2);
            expect(Object.is(sink.currentTexture, textures[1])).toBeTrue();
            expect(textures[0].destroyed).toBeTrue();
            expect(textures[1]).toMatchObject({ red: 0, destroyed: false, width: 8, height: 4 });
            expect(sink.stats.presents).toBe(2);
            h.finish();
        } finally {
            sink.dispose();
            if (usage === undefined) delete global.GPUTextureUsage;
            else global.GPUTextureUsage = usage;
        }
    });

    test("successful and failed resizes leave exactly one live back buffer until its final release", () => {
        let fail = true;
        const h = setup({ resizeBuffers() { return fail ? 0x8007000e : 0; } });
        const { out, swap, release, method, factory, device, desc, get } = h;
        release(h.back);
        expect(method(swap, 13, 0n, 16n, 8n, 0n, 0n)).toBe(0x8007000e);
        expect(method(factory, 10, device, desc, out)).toBe(0x887a0004);
        fail = false;
        expect(method(swap, 13, 0n, 16n, 8n, 0n, 0n)).toBe(0);
        expect(method(factory, 10, device, desc, out)).toBe(0x887a0004);
        release(swap);
        get(factory, 10, device, desc);
        h.finish();
    });

    test("blocks Draw and DrawIndexed with a mapped VS or PS constant buffer until Unmap publishes its data", () => {
        const h = setup();
        pipeline(h);
        const { m, out, method, get, device, context, words, desc, stats, draws } = h;
        words(desc, 16, 2, 4, 0x10000, 0, 0);
        const cb = get(device, 3, desc, 0n);
        for (const stage of [7, 16]) {
            m.set64(out, cb);
            method(context, stage, 3n, 1n, out);
            expect(method(context, 14, cb, 0n, 4n, 0n, out)).toBe(0);
            m.bytes(m.u64(out), 16).fill(stage);
            const before = stats.draws;
            method(context, 13, 3n, 0n);
            method(context, 12, 3n, 0n, 0n);
            expect(stats.draws).toBe(before);
            expect(draws.length).toBe(before);
            method(context, 15, cb, 0n);
            method(context, 13, 3n, 0n);
            method(context, 12, 3n, 0n, 0n);
            m.set64(out, 0n);
            method(context, stage, 3n, 1n, out);
        }
        expect(stats).toMatchObject({ maps: 2, unmaps: 2, draws: 4, indexedDraws: 2, invalidCalls: 4 });
        expect(draws.map(d => (d.vsConstants ?? d.psConstants)![3]![0])).toEqual([7, 7, 16, 16]);
        h.finish();
    });

    test("snapshots WRITE_DISCARD, NO_OVERWRITE and bound constants at each DrawIndexed", () => {
        const h = setup(), vb = pipeline(h);
        const { m, out, method, get, device, context, words, desc, src, stats, draws } = h;
        words(desc, 16, 0, 4, 0, 0, 0);
        const cb = get(device, 3, desc, 0n);
        method(context, 7, 0n, 1n, out);
        method(context, 16, 0n, 1n, out);
        expect(method(context, 14, cb, 0n, 4n, 0n, out)).toBe(E_INVALIDARG);
        expect(method(context, 14, vb, 0n, 4n, 0n, 0n)).toBe(E_POINTER);
        expect(method(context, 14, vb, 0n, 4n, 0n, out)).toBe(0);
        const address = m.u64(out);
        expect(m.u32(out + 8n)).toBe(48);
        expect(m.u32(out + 12n)).toBe(48);
        expect(method(context, 14, vb, 0n, 4n, 0n, out)).toBe(E_INVALIDARG);
        m.bytes(address, 48).fill(1);
        method(context, 15, vb, 0n);
        for (const v of [7, 8]) {
            m.bytes(src, 16).fill(v);
            method(context, 48, cb, 0n, 0n, src, 0n, 0n);
            if (v === 8) {
                expect(method(context, 14, vb, 0n, 5n, 0n, out)).toBe(0);
                m.bytes(m.u64(out) + 32n, 16).fill(2);
                method(context, 15, vb, 0n);
            }
            method(context, 12, 3n, 0n, 0n);
        }
        expect(stats).toMatchObject({ maps: 2, unmaps: 2, bufferUpdates: 3, draws: 2, indexedDraws: 2, invalidCalls: 0 });
        expect(draws.map(d => [d.elements.length, d.vertices[0], d.vertices[32], d.vsConstants![0]![0],
            d.psConstants![0]![0]])).toEqual([[1, 1, 1, 7, 7], [1, 1, 2, 8, 8]]);
        h.finish();
        expect(m.valid(address, 48)).toBeFalse();
    });

    test("updates pitched texture boxes and mip levels through an already bound SRV", () => {
        const h = setup();
        pipeline(h);
        const { m, out, method, get, device, context, words, desc, src, stats, draws } = h;
        words(desc, 4, 4, 0, 1, 87, 1, 0, 0, 8, 0, 0);
        const tex = get(device, 5, desc, 0n);
        const srv = get(device, 7, tex, 0n);
        method(context, 8, 0n, 1n, out);
        method(srv, 8, desc);
        expect(m.u32(desc + 12n)).toBe(3);
        method(context, 12, 3n, 0n, 0n);
        words(desc, 1, 1, 0, 3, 3, 1);
        words(src, 1, 2, -1, 3, 4);
        method(context, 48, tex, 0n, desc, src, 12n, 0n);
        method(context, 48, tex, 1n, 0n, src, 12n, 0n);
        method(context, 48, tex, 2n, 0n, src, 4n, 0n);
        method(context, 12, 3n, 0n, 0n);
        expect(stats).toMatchObject({ draws: 2, textureUpdates: 3, invalidCalls: 0 });
        const a = draws[0].psTextures![0]!, b = draws[1].psTextures![0]!;
        expect(a.bytes.every(x => !x)).toBeTrue();
        expect(a.mips![0].bytes.every(x => !x)).toBeTrue();
        expect([...new Uint32Array(b.bytes.buffer)]).toEqual([0, 0, 0, 0, 0, 1, 2, 0, 0, 3, 4, 0, 0, 0, 0, 0]);
        expect([...new Uint32Array(b.mips![0].bytes.buffer)]).toEqual([1, 2, 3, 4]);
        expect(b.mips![1].bytes[0]).toBe(1);
        h.finish();
    });

    test("translates blend operations, depth comparison, face winding and scissor rects", () => {
        const h = setup();
        pipeline(h);
        const { m, method, get, device, context, words, desc, stats, draws } = h;
        m.bytes(desc, 264).fill(0);
        words(desc, 0, 0, 1, 5, 6, 1, 5, 6, 1, 7);
        const blend = get(device, 20, desc);
        expect(get(device, 20, desc)).toBe(blend);
        method(context, 35, blend, 0n, 0xffffffffn);
        words(desc, 1, 1, 7, 0);
        method(context, 36, get(device, 21, desc), 0n);
        words(desc, 3, 1, 1, 0, 0, 0, 1, 1, 0, 0);
        method(context, 43, get(device, 22, desc));
        words(desc, -2, 1, 6, 3);
        method(context, 45, 1n, desc);
        method(context, 12, 3n, 0n, 0n);
        expect(stats.invalidCalls).toBe(0);
        expect(draws[0]).toMatchObject({
            blend: { writeMask: 7, blend: { color: { operation: "add", srcFactor: "src-alpha",
                dstFactor: "one-minus-src-alpha" } } },
            depthState: { depthCompare: "greater-equal", depthWriteEnabled: true },
            raster: { frontFace: "ccw", cullMode: "none", scissor: true },
            scissor: [-2, 1, 6, 3], sampleMask: 0xffffffff,
        });
        h.finish();
    });

    test("staging Map waits for the actual copy while capturing its output pointer before yielding", async () => {
        const data = Uint8Array.from({ length: 128 }, (_, i) => i);
        const h = setup({ copyBackBuffer: async () => data });
        const { m, method, get, device, context, words, desc, stats, parked, out } = h;
        words(desc, 8, 4, 1, 1, 87, 1, 0, 3, 0, 0x20000, 0);
        const staging = get(device, 5, desc, 0n);
        method(context, 47, staging, h.back);
        method(context, 14, staging, 0n, 1n, 0n, out);
        expect(parked).toHaveLength(1);
        expect(m.u64(out)).toBe(0n);
        expect(method(context, 14, staging, 0n, 1n, 0n, desc)).toBe(E_INVALIDARG);
        expect(await parked[0]).toBe(0);
        expect(m.u32(out + 8n)).toBe(32);
        expect(m.u32(out + 12n)).toBe(128);
        expect(m.bytes(m.u64(out), 128)).toEqual(data);
        method(context, 15, staging, 0n);
        expect(stats).toMatchObject({ maps: 1, unmaps: 1, readbacks: 1, invalidCalls: 0 });
        h.finish();
    });

    test("encodes D3D states, mip uploads and native BGRA readback on WebGPU", async () => {
        const h = setup();
        pipeline(h);
        const { words, get, device, context, desc, method, draws, frames } = h;
        method(context, 12, 3n, 0n, 0n);
        method(h.swap, 8, 0n, 0n);
        words(desc, 0, 0, 1, 5, 6, 1, 5, 6, 1, 3);
        method(context, 35, get(device, 20, desc), 0n, 0xffffffffn);
        words(desc, 1, 1, 7, 0);
        method(context, 36, get(device, 21, desc), 0n);
        words(desc, 3, 1, 1, 0, 0, 0, 1, 1, 0, 0);
        method(context, 43, get(device, 22, desc));
        words(desc, -2, 1, 6, 9);
        method(context, 45, 1n, desc);
        method(context, 12, 3n, 0n, 0n);
        const descriptors: GPURenderPipelineDescriptor[] = [];
        const clips: number[][] = [], uploads: number[][] = [];
        let encoded = 0;
        const gpu = {
            limits: { maxTextureDimension2D: 8192, maxVertexBufferArrayStride: 2048, maxVertexAttributes: 16,
                maxBufferSize: 65536 },
            createTexture: ({ size, format }: { size: GPUExtent3DDict; format: string }) =>
                ({ ...size, format, createView: () => ({}), destroy() {} }),
            createBuffer: ({ size }: { size: number }) => {
                const data = new Uint8Array(size);
                return { size, data, destroy() {}, async mapAsync() {}, getMappedRange: () => data.buffer, unmap() {} };
            },
            createShaderModule() { return {}; },
            createRenderPipeline(d: GPURenderPipelineDescriptor) {
                descriptors.push(d);
                return { getBindGroupLayout: () => ({}) };
            },
            createBindGroup() { return {}; },
            createCommandEncoder() {
                return {
                    beginRenderPass() {
                        return { setPipeline() {}, setViewport() {}, setBindGroup() {}, setVertexBuffer() {},
                            setIndexBuffer() {}, end() {}, drawIndexed() { ++encoded; },
                            setScissorRect(...args: number[]) { clips.push(args); } };
                    },
                    copyTextureToBuffer(_: unknown, dst: { buffer: { data: Uint8Array }; bytesPerRow: number }) {
                        dst.buffer.data.set([5, 2, 1, 4], dst.bytesPerRow);
                    },
                    finish() {},
                };
            },
            queue: {
                writeBuffer() {}, submit() {},
                writeTexture(dst: { mipLevel: number }, _src: unknown, _pitch: unknown, size: { width: number; height: number }) {
                    uploads.push([dst.mipLevel, size.width, size.height]);
                },
            },
        };
        const translator = {
            translate: () => ({
                vertex: { bindings: [] },
                pixel: { targets: [{ location: 0, componentType: "float" }], bindings: [
                    { group: 1, binding: 16, slot: 0, kind: "texture", dimension: "2d", sampleType: "float" },
                ] },
                inputs: [{ semanticIndex: 0, semanticName: "POS", shaderLocation: 0, componentType: "float" }],
            }),
        };
        const sink = new D3D1xWebGpu(gpu as unknown as GPUDevice, translator as unknown as DxbcTranslator);
        const global = globalThis as Record<string, unknown>;
        const bufferUsage = global.GPUBufferUsage, textureUsage = global.GPUTextureUsage, mapMode = global.GPUMapMode;
        try {
            global.GPUBufferUsage = { MAP_READ: 1, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64 };
            global.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 };
            global.GPUMapMode = { READ: 1 };
            const depth = { width: 8, height: 4, format: 45 };
            const psTextures = [{ width: 4, height: 2, format: 87, rowPitch: 16, bytes: new Uint8Array(32),
                mips: [{ rowPitch: 8, bytes: new Uint8Array(8) }, { rowPitch: 4, bytes: new Uint8Array(4) }] }];
            for (const d of [draws[0], draws[1], draws[0]]) sink.draw(frames[0], { ...d, depth, psTextures });
            expect(sink.present(frames[0], 1, 0)).toBe(0);
            expect(encoded).toBe(3);
            expect(sink.stats).toMatchObject({ presents: 1, submittedDraws: 3, indices: 9, pipelines: 2 });
            expect(uploads).toEqual([[0, 4, 2], [1, 2, 1], [2, 1, 1]]);
            expect(clips).toEqual([[0, 1, 6, 3], [0, 0, 8, 4]]);
            expect(descriptors[1]).toMatchObject({
                depthStencil: { depthCompare: "greater-equal", depthWriteEnabled: true },
                primitive: { frontFace: "ccw", cullMode: "none" },
                fragment: { targets: [{ writeMask: 3, blend: { color: { srcFactor: "src-alpha" } } }] },
            });
            expect([...(await sink.copyBackBuffer(frames[0])).subarray(32, 36)]).toEqual([5, 2, 1, 4]);
            expect([...(await sink.readback()).subarray(32, 36)]).toEqual([1, 2, 5, 4]);
        } finally {
            sink.dispose();
            if (bufferUsage === undefined) delete global.GPUBufferUsage;
            else global.GPUBufferUsage = bufferUsage;
            if (textureUsage === undefined) delete global.GPUTextureUsage;
            else global.GPUTextureUsage = textureUsage;
            if (mapMode === undefined) delete global.GPUMapMode;
            else global.GPUMapMode = mapMode;
            h.finish();
        }
    });
});
