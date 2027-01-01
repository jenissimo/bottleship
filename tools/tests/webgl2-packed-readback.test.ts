import { expect, test } from "bun:test";
import { half, packTexels, readbackTexels, Texture } from "../../src/worker/backends/webgl2/resources";
import { halfToFloat, readbackTexelBytes } from "../../src/worker/backends/webgpu/shared/gpu-readback";

const constants: Record<string, number> = {
    RGBA8: 1, RGBA: 2, UNSIGNED_BYTE: 3, SRGB8_ALPHA8: 4, RGBA16F: 5, HALF_FLOAT: 6, RGBA32F: 7, FLOAT: 8, R32F: 9, RED: 10, R8: 11,
    R16UI: 12, RED_INTEGER: 13, UNSIGNED_SHORT: 14, R32UI: 15, UNSIGNED_INT: 16, RG8: 17, RG: 18, DEPTH_COMPONENT16: 19,
    DEPTH_COMPONENT: 20, DEPTH_COMPONENT24: 21, DEPTH_COMPONENT32F: 22, DEPTH24_STENCIL8: 23, DEPTH_STENCIL: 24, UNSIGNED_INT_24_8: 25,
    RGBA_INTEGER: 26, TEXTURE_3D: 27, TEXTURE_2D: 28, TEXTURE_CUBE_MAP: 29, TEXTURE_2D_ARRAY: 30, LINEAR: 31, NEAREST: 32,
    LINEAR_MIPMAP_LINEAR: 33, NEAREST_MIPMAP_LINEAR: 34, LINEAR_MIPMAP_NEAREST: 35, NEAREST_MIPMAP_NEAREST: 36, R16F: 37, RG16F: 38, RG32F: 39,
};

function fakeGL(extensions: string[]) {
    const calls: string[] = [];
    let next = 1;
    const gl = new Proxy({} as WebGL2RenderingContext, {
        get: (_, key: string) => {
            if (key in constants) return constants[key];
            if (key === "getExtension") return (name: string) => extensions.includes(name) ? {} : null;
            if (key.startsWith("create")) return () => ({ id: next++ });
            return (...args: unknown[]) => { calls.push(key + ":" + args.length); };
        },
    });
    return { gl, calls };
}

test("float colour reads pack into the WebGPU layout of the target format", () => {
    const { gl } = fakeGL([]);
    const r32 = new Texture(gl, { size: [2, 1], format: "r32float", usage: 17 });
    const read = readbackTexels(gl, r32, 2);
    expect([read.format, read.type, read.texels.constructor]).toEqual([gl.RGBA, gl.FLOAT, Float32Array]);
    read.texels.set([0.25, 9, 9, 1, -3.5, 9, 9, 1]);
    const out = new DataView(packTexels(gl, r32, read.texels, 2, 1, 256).buffer);
    expect([out.getFloat32(0, true), out.getFloat32(4, true), out.byteLength]).toEqual([0.25, -3.5, 8]);
    const rgba16 = new Texture(gl, { size: [1, 2], format: "rgba16float", usage: 17 });
    const packed = new DataView(packTexels(gl, rgba16, [1, -2.5, 0.5, 0, 65504, 0, 0, 1], 1, 2, 16).buffer);
    expect([0, 2, 4, 6, 16, 22].map(at => packed.getUint16(at, true))).toEqual([0x3c00, 0xc100, 0x3800, 0, 0x7bff, 0x3c00]);
    const r8 = new Texture(gl, { size: [2, 1], format: "r8unorm", usage: 17 });
    expect([...packTexels(gl, r8, [7, 1, 2, 3, 200, 4, 5, 6], 2, 1)]).toEqual([7, 200]);
    const r32u = new Texture(gl, { size: [1, 1], format: "r32uint", usage: 17 });
    expect(readbackTexels(gl, r32u, 1).format).toBe(gl.RGBA_INTEGER);
    expect(half(0.1)).toBe(0x2e66);
    expect(half(1 + 2 ** -11)).toBe(0x3c00);
    expect(half(2 ** -25)).toBe(0);
    expect(half(-0)).toBe(0x8000);
    expect(half(70000)).toBe(0x7c00);
});

test("every float format of Direct3D 9 has a WebGL2 texture, and reads back in the layout of WebGPU", () => {
    const { gl } = fakeGL(["OES_texture_float_linear"]);
    const layouts = { r16float: 2, rg16float: 4, rgba16float: 8, r32float: 4, rg32float: 8, rgba32float: 16 } as const;
    for (const [format, bytes] of Object.entries(layouts) as Array<[GPUTextureFormat, number]>) {
        const texture = new Texture(gl, { size: [2, 1], format, usage: 17 });
        expect([format, texture.layout[3], readbackTexelBytes(format)]).toEqual([format, bytes, bytes]);
        const read = readbackTexels(gl, texture, 2);
        expect([format, read.format, read.type]).toEqual([format, gl.RGBA, gl.FLOAT]);
        const packed = new DataView(packTexels(gl, texture, [1, -2.5, 0.5, 0, 0.25, 4, 0, 1], 2, 1, 256).buffer);
        const wide = format.includes("32"), size = wide ? 4 : 2, channels = bytes / size;
        const at = (texel: number, channel: number): number => {
            const offset = texel * bytes + channel * size;
            return wide ? packed.getFloat32(offset, true) : halfToFloat(packed.getUint16(offset, true));
        };
        expect([...Array(channels).keys()].map(c => at(0, c))).toEqual([1, -2.5, 0.5, 0].slice(0, channels));
        expect([...Array(channels).keys()].map(c => at(1, c))).toEqual([0.25, 4, 0, 1].slice(0, channels));
        expect(packed.byteLength).toBe(2 * bytes);
    }
});
