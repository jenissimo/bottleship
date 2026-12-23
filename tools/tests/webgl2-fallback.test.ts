import { expect, test } from "bun:test";
import { canPresentWithWebGL2 } from "../../src/webgl2-support";
import { createTranslator } from "../../src/worker/backends/webgl2/shaders";
import { BufferResource, bytes, extent, xyz } from "../../src/worker/backends/webgl2/resources";

test("translate real WGSL, retain texture and uniform bindings after an invalid shader", async () => {
    const binary = await Bun.file(new URL("../../public/webgl2-shaders.wasm", import.meta.url)).arrayBuffer();
    const { instance } = await WebAssembly.instantiate(binary, {});
    const translate = createTranslator(instance);
    expect(() => translate("invalid", "main", false)).toThrow("WebGL2 main");
    const shader = `
        @group(0) @binding(2) var image: texture_2d<f32>;
        @group(1) @binding(1) var filtering: sampler;
        @group(0) @binding(0) var<uniform> tint: vec4f;
        @fragment fn shade() -> @location(0) vec4f {
            return textureSample(image, filtering, vec2f(0.5)) * tint;
        }
    `;
    const info = translate(shader, "shade", false);
    expect(info.code).toContain("#version 300 es");
    expect(info.textures[0].slice(1)).toEqual([
        [0, 2],
        [1, 1],
    ]);
    expect(info.uniforms[0][1]).toEqual([0, 0]);
    expect(translate(shader, "shade", false)).toBe(info);
    expect(() => translate(shader, "shade", true)).toThrow();
    expect(translate("@vertex fn vs() -> @builtin(position) vec4f { return vec4f(0.0); }", "vs", true).code).toContain(
        "gl_Position",
    );
});

test("data offsets count elements inside typed subarrays", () => {
    const src = new Uint32Array([1, 2, 3, 4]);
    expect(bytes(src.subarray(1), 1, 1)).toEqual(new Uint8Array(src.buffer, 8, 4));
    expect(bytes(new DataView(src.buffer, 4, 8), 3)).toEqual(new Uint8Array(src.buffer, 7, 5));
    expect(extent([12, 3])).toEqual([12, 3, 1]);
    expect(extent({ width: 4 })).toEqual([4, 1, 1]);
    expect(xyz({ z: 2 })).toEqual([0, 0, 2]);
});

test("partial mapped writes preserve untouched bytes", async () => {
    const b = new BufferResource({} as WebGL2RenderingContext, { size: 32, usage: 2 });
    const result = new Uint8Array(32).fill(42);
    b.write = (offset, data) => result.set(data, offset);
    await b.mapAsync(2, 8, 16);
    expect(() => b.getMappedRange(0, 8)).toThrow();
    new Uint8Array(b.getMappedRange(16, 4)).fill(5);
    b.unmap();
    expect([...result.slice(15, 21)]).toEqual([42, 5, 5, 5, 5, 42]);
    expect(() => b.getMappedRange()).toThrow();
});

test("reject missing or lost contexts and release probe contexts", () => {
    const before = Object.getOwnPropertyDescriptor(globalThis, "OffscreenCanvas");
    let released = 0;
    let lost = true;
    try {
        Object.defineProperty(globalThis, "OffscreenCanvas", { configurable: true, value: undefined });
        expect(canPresentWithWebGL2()).toBe(false);
        Object.defineProperty(globalThis, "OffscreenCanvas", {
            configurable: true,
            value: class {
                getContext() {
                    return { isContextLost: () => lost, getExtension: () => ({ loseContext: () => released++ }) };
                }
            },
        });
        expect(canPresentWithWebGL2()).toBe(false);
        lost = false;
        expect(canPresentWithWebGL2()).toBe(true);
        expect(released).toBe(1);
    } finally {
        if (before) Object.defineProperty(globalThis, "OffscreenCanvas", before);
        else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
    }
});

test("oversized buffers report the allocation path before mapping or binding", () => {
    expect(() => new BufferResource({} as WebGL2RenderingContext, {
        label: "OpenGL vertex upload", size: 2 ** 31, usage: 32,
    })).toThrow(/OpenGL vertex upload.*2147483648/);
});

test("WebGL2 without indexed blending routes enabled outputs and rejects conflicting state", async () => {
    const { colorSetup } = await import("../../src/worker/backends/webgl2/render");
    let buffers: number[] = [];
    const gl = {
        NONE: 0, COLOR_ATTACHMENT0: 10, drawBuffers: (v: number[]) => { buffers = v; },
        colorMask() {}, disable() {},
    } as unknown as WebGL2RenderingContext;
    const rt = { format: "rgba8unorm" } as const;
    colorSetup(gl, [{ ...rt, writeMask: 0 }, rt, null, rt], null)();
    expect(buffers).toEqual([0, 11, 0, 13]);
    expect(() => colorSetup(gl, [rt, { ...rt, writeMask: 1 }], null)).toThrow("OES_draw_buffers_indexed");
    expect(() => colorSetup(gl, [rt, { ...rt, blend: { color: {}, alpha: {} } }], null)).toThrow("OES_draw_buffers_indexed");
});

test("complete pixel readbacks remain on the CPU until another command needs the buffer", async () => {
    const gpu = new Uint8Array(8);
    let uploads = 0;
    const gl = {
        createBuffer: () => ({}),
        bindBuffer() {},
        bufferData() {},
        bufferSubData(_target: number, offset: number, data: Uint8Array) {
            uploads++;
            gpu.set(data, offset);
        },
        getBufferSubData(_target: number, offset: number, data: Uint8Array) {
            data.set(gpu.subarray(offset, offset + data.length));
        },
        deleteBuffer() {},
    } as unknown as WebGL2RenderingContext;
    const b = new BufferResource(gl, { size: 8, usage: 9 });
    b.takePixels(0, new Uint8Array(8).fill(2));
    b.takePixels(0, new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]));
    await b.mapAsync(1, 4, 4);
    const copy = new Uint8Array(b.getMappedRange(4, 4));
    expect([...copy]).toEqual([4, 5, 6, 7]);
    copy.fill(99);
    b.unmap();
    expect(uploads).toBe(0);
    b.takePixels(4, new Uint8Array([42]));
    expect(uploads).toBe(2);
    await b.mapAsync(1);
    expect([...new Uint8Array(b.getMappedRange())]).toEqual([0, 1, 2, 3, 42, 5, 6, 7]);
    b.unmap();
    b.takePixels(0, new Uint8Array(8).fill(5));
    b.bind(gl.COPY_READ_BUFFER);
    expect([...gpu]).toEqual(Array(8).fill(5));
    b.destroy();
});

test("only transfer complete unmapped staging reads, once per copy", async () => {
    const b = new BufferResource({} as WebGL2RenderingContext, { size: 12, usage: 9 });
    const data = new Uint8Array(12).fill(42);
    b.takePixels(0, data);
    expect(b.consumeReadback(8)).toBeUndefined();
    await b.mapAsync(1);
    expect(b.consumeReadback(12)).toBeUndefined();
    b.unmap();
    expect(b.consumeReadback(12)).toBe(data);
    expect(b.consumeReadback(12)).toBeUndefined();
});
