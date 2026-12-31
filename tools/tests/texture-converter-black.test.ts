import { expect, test } from "bun:test";
import { TextureConverter } from "../../src/worker/backends/webgpu/shared/texture-converter";

test("opaque black XRGB uses an ordered clear only after checking every color byte", () => {
    const w = 257, h = 257, n = w * h, off = 8;
    const memory = new Uint8Array(4 * n + 12).subarray(4);
    for (let i = 0; i < n; i++) memory[off + i * 4 + 3] = i & 255;
    const format = { bpp: 32, rMask: 0xff0000, gMask: 0xff00, bMask: 0xff, aMask: 0 };
    const calls: unknown[] = [];
    const texture = {
        width: w, height: h, sampleCount: 1, depthOrArrayLayers: 1, dimension: "2d",
        usage: 18, format: "bgra8unorm", createView: () => "base",
    };
    const encoder = { beginRenderPass(desc: unknown) {
        calls.push(desc);
        return { end() { calls.push("end"); } };
    } };
    const converter = Object.create(TextureConverter.prototype) as TextureConverter;
    const fallback = () => { throw Error("buffer path"); };
    Object.assign(converter, { pipelineCache: new Map(), pipelineCacheLUT: new Map(), device: { createBuffer: fallback }, acquirePooledBuffer: fallback });
    converter.setDebugMode(0);
    const convert = (key?: { low: number; high: number }) => converter.convertToTexture(
        encoder as unknown as GPUCommandEncoder, memory, off, w, h, w * 4, format,
        texture as unknown as GPUTexture, key, "bgra8unorm");
    const additions = {
        GPUBufferUsage: { COPY_DST: 8, STORAGE: 128 },
        GPUTextureUsage: { RENDER_ATTACHMENT: 16 },
    };
    const installed = new Map<string, PropertyDescriptor | undefined>();
    try {
        for (const [name, value] of Object.entries(additions)) {
            if (Reflect.get(globalThis, name) != null) continue;
            installed.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
            Object.defineProperty(globalThis, name, { value, configurable: true });
        }
        convert();
        expect(calls).toEqual([{ colorAttachments: [{ view: "base", loadOp: "clear",
            clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: "store" }] }, "end"]);
        for (const i of [0, 29, n - 2, n - 1]) {
            for (const c of [0, 1, 2]) {
                memory[off + 4 * i + c] = 1;
                expect(() => convert()).toThrow("buffer path");
                memory[off + 4 * i + c] = 0;
            }
        }
        expect(() => convert({ low: 0, high: 0 })).toThrow("buffer path");
        texture.usage = 2;
        expect(() => convert()).toThrow("buffer path");
        texture.usage = 18;
        format.aMask = 0xff000000;
        expect(() => convert()).toThrow("buffer path");
        format.aMask = 0;
        converter.setDebugMode(1);
        expect(() => convert()).toThrow("buffer path");
        expect(calls).toHaveLength(2);
    } finally {
        for (const [name, descriptor] of installed) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor);
            else Reflect.deleteProperty(globalThis, name);
        }
    }
});
