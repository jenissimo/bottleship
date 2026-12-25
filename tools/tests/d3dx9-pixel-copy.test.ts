// The conversion, filter and colour-key rules behind every D3DX surface copy. The numbers marked
// "native" are what Microsoft's d3dx9 answers for the same texel.
import { describe, expect, test } from "bun:test";
import {
    copyPixels, D3DX_DEFAULT, D3DX_FILTER_BOX, D3DX_FILTER_LINEAR, D3DX_FILTER_MIRROR_U, D3DX_FILTER_MIRROR_V, D3DX_FILTER_NONE,
    D3DX_FILTER_POINT, D3DX_FILTER_SRGB_IN, D3DX_FILTER_SRGB_OUT, D3DX_FILTER_TRIANGLE, resolveFilter, type PixelRect,
} from "../../src/worker/modules/d3dx9/pixel-copy";
import { getD3DTextureLayout } from "../../src/worker/backends/webgpu/shared/texture-formats";

const F = {
    R8G8B8: 20, A8R8G8B8: 21, X8R8G8B8: 22, R5G6B5: 23, A1R5G5B5: 25, A4R4G4B4: 26, A8: 28, A8B8G8R8: 32, G16R16: 34, A8P8: 40, P8: 41, L8: 50, A8L8: 51,
    V8U8: 60, X8L8V8U8: 62, Q8W8V8U8: 63, A16B16G16R16F: 113, A32B32G32R32F: 116, CxV8U8: 117,
    DXT1: 0x31545844, DXT2: 0x32545844, DXT3: 0x33545844, DXT5: 0x35545844, YUY2: 0x32595559,
};
type Name = keyof typeof F;

const rect = (width: number, height: number): PixelRect => ({ left: 0, top: 0, right: width, bottom: height });
const u32 = (...words: number[]): Uint8Array => new Uint8Array(Uint32Array.from(words).buffer);
const f32 = (...values: number[]): Uint8Array => new Uint8Array(Float32Array.from(values).buffer);
const dwords = (bytes: Uint8Array): number[] => [...new Uint32Array(bytes.slice().buffer)];
const floats = (bytes: Uint8Array): number[] => [...new Float32Array(bytes.slice().buffer)];

interface Options { filter?: number; key?: number; palette?: Uint8Array; to?: [number, number]; onto?: Uint8Array }

function convert(src: Uint8Array, from: Name, width: number, height: number, to: Name, o: Options = {}): Uint8Array {
    const [dw, dh] = o.to ?? [width, height];
    const layout = getD3DTextureLayout(F[to], dw, dh);
    const bytes = o.onto?.slice() ?? new Uint8Array(layout.bytes);
    const done = copyPixels(
        { format: F[to], bytes, pitch: layout.pitch, width: dw, height: dh, rect: rect(dw, dh) },
        { format: F[from], bytes: src, offset: 0, pitch: getD3DTextureLayout(F[from], width, height).pitch, rect: rect(width, height), palette: o.palette ?? null },
        o.filter ?? D3DX_FILTER_NONE, o.key ?? 0,
    );
    expect(done).toBe(true);
    return bytes;
}
const one = (value: number, from: Name, to: Name): number => dwords(convert(u32(value), from, 1, 1, to))[0]!;

describe("D3DX format conversion", () => {
    test("a signed channel stretches over the unsigned range (native)", () => {
        expect(one(0x30201000, "Q8W8V8U8", "A8R8G8B8")).toBe(0xb08090a0);
        expect(one(0x7f605040, "Q8W8V8U8", "A8R8G8B8")).toBe(0xffc0d0e0);
        expect(one(0xb0a08180, "Q8W8V8U8", "A8R8G8B8")).toBe(0x2f00001f);
        expect(one(0xffe0d0c0, "Q8W8V8U8", "A8R8G8B8")).toBe(0x7e3f4f5f);
        expect(one(0xc3394cf0, "A8B8G8R8", "Q8W8V8U8")).toBe(0x43bbce70);
    });

    test("missing channels read as one, and luminance fills all three", () => {
        expect(one(0x00123456, "X8R8G8B8", "A8R8G8B8")).toBe(0xff123456);
        expect(dwords(convert(Uint8Array.of(0x40), "L8", 1, 1, "A8R8G8B8"))).toEqual([0xff404040]);
        expect(dwords(convert(Uint8Array.of(0x40, 0x80), "A8L8", 1, 1, "A8R8G8B8"))).toEqual([0x80404040]);
        expect(floats(convert(Uint8Array.of(0x7f, 0x81), "V8U8", 1, 1, "A32B32G32R32F"))).toEqual([1, -1, 1, 1]);
    });

    test("an A8 texture has black colour, not white", () => {
        expect(dwords(convert(Uint8Array.of(0x40), "A8", 1, 1, "A8R8G8B8"))).toEqual([0x40000000]);
    });

    test("colours become luminance by D3DX's weights", () => {
        const luminance = (argb: number): number => convert(u32(argb), "A8R8G8B8", 1, 1, "L8")[0]!;
        expect([0xffff0000, 0xff00ff00, 0xff0000ff, 0xffffffff].map(luminance)).toEqual([54, 182, 18, 255]);
    });

    test("palette indices need their palette; the alpha of A8P8 is its own", () => {
        const palette = new Uint8Array(1024);
        palette.set([0x11, 0x22, 0x33, 0x44], 7 * 4);   // PALETTEENTRY: red, green, blue, flags (alpha)
        expect(dwords(convert(Uint8Array.of(7), "P8", 1, 1, "A8R8G8B8", { palette }))).toEqual([0x44112233]);
        expect(dwords(convert(Uint8Array.of(7, 0x99), "A8P8", 1, 1, "A8R8G8B8", { palette }))).toEqual([0x99112233]);
    });

    test("CxV8U8 computes blue as the third axis of a unit vector", () => {
        const [r, g, b, a] = floats(convert(Uint8Array.of(0x6d, 0x00), "CxV8U8", 1, 1, "A32B32G32R32F"));
        expect(r).toBeCloseTo(0x6d / 127, 5);
        expect(g).toBe(0);
        expect(b).toBeCloseTo(Math.sqrt(1 - (0x6d / 127) ** 2), 4);
        expect(a).toBe(1);
    });

    test("floats clamp to the target's range and NaN counts as one", () => {
        expect(dwords(convert(f32(-1, 0.5, 2, NaN), "A32B32G32R32F", 1, 1, "A8B8G8R8"))).toEqual([0xffff8000]);
        expect([...convert(f32(-1, 1, 0, 1), "A32B32G32R32F", 1, 1, "Q8W8V8U8")]).toEqual([0x82, 0x7f, 0, 0x7f]);
    });

    test("the same format moves bytes untouched, unused bits included", () => {
        expect(one(0x5a123456, "X8R8G8B8", "X8R8G8B8")).toBe(0x5a123456);
    });

    test("a format without a conversion is refused, both ways", () => {
        const target = (format: number) => ({ format, bytes: new Uint8Array(64), pitch: 16, width: 4, height: 1, rect: rect(4, 1) });
        const source = (format: number) => ({ format, bytes: new Uint8Array(64), offset: 0, pitch: 16, rect: rect(4, 1), palette: null });
        expect(copyPixels(target(F.YUY2), source(F.A8R8G8B8), D3DX_FILTER_NONE, 0)).toBe(false);
        expect(copyPixels(target(F.A8R8G8B8), source(F.YUY2), D3DX_FILTER_NONE, 0)).toBe(false);
        expect(copyPixels(target(F.YUY2), source(F.YUY2), D3DX_FILTER_NONE, 0)).toBe(false);
    });
});

describe("D3DX filters", () => {
    const row = (...grey: number[]): Uint8Array => u32(...grey.map((g) => (0xff000000 | g * 0x010101) >>> 0));
    const greys = (bytes: Uint8Array): number[] => dwords(bytes).map((v) => v & 0xff);

    test("NONE crops, and clears what the source does not reach", () => {
        const onto = row(9, 9, 9, 9);
        expect(dwords(convert(row(1, 2), "A8R8G8B8", 2, 1, "A8R8G8B8", { to: [4, 1], onto }))).toEqual([0xff010101, 0xff020202, 0, 0]);
        expect(greys(convert(row(1, 2, 3, 4), "A8R8G8B8", 4, 1, "A8R8G8B8", { to: [2, 1] }))).toEqual([1, 2]);
    });

    test("POINT steps in 16.16 fixed point (native: 4 to 12 texels)", () => {
        expect(greys(convert(row(0, 1, 2, 3), "A8R8G8B8", 4, 1, "A8R8G8B8", { to: [12, 1], filter: D3DX_FILTER_POINT })))
            .toEqual([0, 0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3]);
    });

    test("LINEAR wraps around the edges unless told to mirror", () => {
        const up = (filter: number) => greys(convert(row(0, 200), "A8R8G8B8", 2, 1, "A8R8G8B8", { to: [4, 1], filter }));
        expect(up(D3DX_FILTER_LINEAR)).toEqual([50, 50, 150, 150]);
        expect(up(D3DX_FILTER_LINEAR | D3DX_FILTER_MIRROR_U)).toEqual([0, 50, 150, 200]);
    });

    test("a box and a triangle both average an exact half", () => {
        expect(greys(convert(row(10, 30, 50, 70), "A8R8G8B8", 4, 1, "A8R8G8B8", { to: [2, 1], filter: D3DX_FILTER_BOX }))).toEqual([20, 60]);
        const flat = row(...new Array(16).fill(77));
        expect(greys(convert(flat, "A8R8G8B8", 4, 4, "A8R8G8B8", { to: [2, 2], filter: D3DX_FILTER_TRIANGLE }))).toEqual([77, 77, 77, 77]);
    });

    test("the sRGB flags convert on one side only (native)", () => {
        const gamma = (filter: number) => dwords(convert(u32(0x40506070), "A8R8G8B8", 1, 1, "A8R8G8B8", { filter: D3DX_FILTER_NONE | filter }))[0]!;
        expect(gamma(D3DX_FILTER_SRGB_IN)).toBe(0x40141e2a);
        expect(gamma(D3DX_FILTER_SRGB_OUT)).toBe(0x4097a4af);
        expect(gamma(D3DX_FILTER_SRGB_IN | D3DX_FILTER_SRGB_OUT)).toBe(0x40506070);
    });

    test("the filter argument: which values are a filter at all", () => {
        for (const bad of [0, 6, 0xffff, 0xfffffffe, 0xfffffffd, 0xff800001]) expect(resolveFilter(bad)).toBeNull();
        expect(resolveFilter(D3DX_DEFAULT)! & 0xffff).toBe(D3DX_FILTER_TRIANGLE);
        expect(resolveFilter(-1)! & 0xffff).toBe(D3DX_FILTER_TRIANGLE);
        expect(resolveFilter(0x007f0001)! & 0xffff).toBe(D3DX_FILTER_NONE);
        expect(resolveFilter(D3DX_FILTER_LINEAR | D3DX_FILTER_MIRROR_V)! & 0xffff).toBe(D3DX_FILTER_LINEAR);
    });
});

describe("D3DX colour keys", () => {
    test("a matching texel becomes transparent black; alpha takes part in the match", () => {
        const src = u32(0xffff00ff, 0x80ff00ff, 0xff00ff00);
        expect(dwords(convert(src, "A8R8G8B8", 3, 1, "A8R8G8B8", { key: 0xffff00ff }))).toEqual([0, 0x80ff00ff, 0xff00ff00]);
    });

    test("the key is cut to the precision of the source format", () => {
        const src = new Uint8Array(Uint16Array.of(0x8080, 0x8081).buffer);
        expect(dwords(convert(src, "A4R4G4B4", 2, 1, "A8R8G8B8", { key: 0x80009000 }))).toEqual([0, 0x88008811]);
    });
});

describe("DXT blocks", () => {
    test.each(["DXT1", "DXT3", "DXT5"] as const)("%s survives a round trip within its precision", (name) => {
        const texels = Array.from({ length: 64 }, (_u, i) => (0xff004060 | (i % 8) * 0x1f0000) >>> 0);
        const packed = convert(u32(...texels), "A8R8G8B8", 8, 8, name);
        expect(packed.length).toBe(name === "DXT1" ? 32 : 64);
        const back = convert(packed, name, 8, 8, "A8R8G8B8");
        const original = u32(...texels);
        const error = back.reduce((sum, v, i) => sum + (v - original[i]!) ** 2, 0) / back.length;
        expect(Math.sqrt(error)).toBeLessThan(8);
    });

    test("DXT2 holds premultiplied colour, which reading divides out again", () => {
        const packed = convert(u32(...new Array(16).fill(0x80ff8040)), "A8R8G8B8", 4, 4, "DXT2");
        const [b, g, r, a] = convert(packed, "DXT2", 4, 4, "A8R8G8B8");
        expect(a).toBe(0x88);
        expect(r!).toBeGreaterThan(0xf0);
        expect(Math.abs(g! - 0x80)).toBeLessThan(12);
        expect(Math.abs(b! - 0x40)).toBeLessThan(12);
        // Stored colour is about half of what went in.
        const raw = convert(packed, "DXT2", 4, 4, "DXT2");
        const color0 = raw[8]! | raw[9]! << 8;
        expect(color0 >> 11).toBeLessThan(19);
    });

    test("a cutout stays a cutout in DXT1", () => {
        const texels = Array.from({ length: 16 }, (_u, i) => (i < 8 ? 0 : 0xffffffff));
        const back = dwords(convert(convert(u32(...texels), "A8R8G8B8", 4, 4, "DXT1"), "DXT1", 4, 4, "A8R8G8B8"));
        expect(back.slice(0, 8)).toEqual(new Array(8).fill(0));
        expect(back.slice(8)).toEqual(new Array(8).fill(0xffffffff));
    });
});
