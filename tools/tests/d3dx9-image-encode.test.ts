// The files D3DXSave* writes, checked byte by byte: other programs have to open them.
import { describe, expect, test } from "bun:test";
import { crc32 as nodeCrc32, inflateSync } from "node:zlib";
import { canSaveAs, encodeDds, encodePicture } from "../../src/worker/modules/d3dx9/image-encode";
import { getD3DTextureLayout } from "../../src/worker/backends/webgpu/shared/texture-formats";
import type { PixelSource } from "../../src/worker/modules/d3dx9/pixel-copy";

const BMP = 0, JPG = 1, TGA = 2, PNG = 3, DDS = 4, PPM = 5, DIB = 6, HDR = 7, PFM = 8;
const R8G8B8 = 20, A8R8G8B8 = 21, X8R8G8B8 = 22, R5G6B5 = 23, A8 = 28, A8B8G8R8 = 32, A2R10G10B10 = 35, P8 = 41, L8 = 50, V8U8 = 60,
    X8L8V8U8 = 62, A16B16G16R16F = 113, A32B32G32R32F = 116, DXT5 = 0x35545844, UYVY = 0x59565955;

function picture(format: number, width: number, height: number, bytes: Uint8Array, palette: Uint8Array | null = null): PixelSource {
    return { format, bytes, offset: 0, pitch: getD3DTextureLayout(format, width, height).pitch, palette, rect: { left: 0, top: 0, right: width, bottom: height } };
}
const u32 = (...words: number[]): Uint8Array => new Uint8Array(Uint32Array.from(words).buffer);
const view = (file: Uint8Array): DataView => new DataView(file.buffer, file.byteOffset, file.byteLength);
const text = (file: Uint8Array, length: number): string => String.fromCharCode(...file.subarray(0, length));

/** Two by two: red and green above blue and half transparent white. */
const SQUARE = u32(0xffff0000, 0xff00ff00, 0xff0000ff, 0x80ffffff);

describe("BMP", () => {
    test("rows run bottom-up behind 14 and 40 bytes of headers", async () => {
        const file = await encodePicture(BMP, picture(X8R8G8B8, 2, 2, SQUARE));
        const dv = view(file);
        expect(text(file, 2)).toBe("BM");
        expect([dv.getUint32(2, true), dv.getUint32(10, true), dv.getUint32(14, true)]).toEqual([54 + 16, 54, 40]);
        expect([dv.getInt32(18, true), dv.getInt32(22, true), dv.getUint16(26, true), dv.getUint16(28, true), dv.getUint32(30, true)])
            .toEqual([2, 2, 1, 32, 0]);
        expect([...file.subarray(54)]).toEqual([...SQUARE.subarray(8), ...SQUARE.subarray(0, 8)]);
        expect(await encodePicture(DIB, picture(X8R8G8B8, 2, 2, SQUARE))).toEqual(file);
    });

    test("rows are padded to four bytes, and 565 carries its masks", async () => {
        const rgb = await encodePicture(BMP, picture(R8G8B8, 1, 2, Uint8Array.of(1, 2, 3, 4, 5, 6)));
        expect([...rgb.subarray(54)]).toEqual([4, 5, 6, 0, 1, 2, 3, 0]);
        const packed = await encodePicture(BMP, picture(R5G6B5, 1, 1, Uint8Array.of(0x34, 0x12)));
        const dv = view(packed);
        expect([dv.getUint32(10, true), dv.getUint16(28, true), dv.getUint32(30, true)]).toEqual([66, 16, 3]);
        expect([54, 58, 62].map((at) => dv.getUint32(at, true))).toEqual([0xf800, 0x07e0, 0x001f]);
        expect([...packed.subarray(66)]).toEqual([0x34, 0x12, 0, 0]);
    });
});

test("TGA is top-down and says how many alpha bits it has", async () => {
    const opaque = await encodePicture(TGA, picture(X8R8G8B8, 2, 2, SQUARE));
    expect([...opaque.subarray(0, 18)]).toEqual([0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 2, 0, 24, 0x20]);
    expect([...opaque.subarray(18, 24)]).toEqual([0, 0, 255, 0, 255, 0]);
    const alpha = await encodePicture(TGA, picture(A8R8G8B8, 2, 2, SQUARE));
    expect([alpha[16], alpha[17]]).toEqual([32, 0x28]);
    expect([...alpha.subarray(18)]).toEqual([...SQUARE]);
});

describe("PNG", () => {
    function chunks(file: Uint8Array): Record<string, Uint8Array> {
        expect([...file.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
        const found: Record<string, Uint8Array> = {};
        for (let at = 8; at < file.length;) {
            const length = view(file).getUint32(at), body = file.subarray(at + 4, at + 8 + length);
            expect(view(file).getUint32(at + 8 + length)).toBe(nodeCrc32(body));
            found[text(body, 4)] = body.subarray(4);
            at += length + 12;
        }
        expect(Object.keys(found)).toEqual(["IHDR", "IDAT", "IEND"]);
        return found;
    }

    test("alpha is kept when the surface has it", async () => {
        const { IHDR, IDAT } = chunks(await encodePicture(PNG, picture(A8R8G8B8, 2, 2, SQUARE)));
        expect([...IHDR!]).toEqual([0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0]);
        expect([...inflateSync(IDAT!)]).toEqual([
            0, 255, 0, 0, 255, 0, 255, 0, 255,
            0, 0, 0, 255, 255, 255, 255, 255, 128,
        ]);
        const opaque = chunks(await encodePicture(PNG, picture(X8R8G8B8, 2, 2, SQUARE)));
        expect(opaque.IHDR![9]).toBe(2);
        expect([...inflateSync(opaque.IDAT!)].slice(0, 7)).toEqual([0, 255, 0, 0, 0, 255, 0]);
    });

    test("more than eight bits a channel become sixteen, high byte first", async () => {
        const pixels = new Uint8Array(Float32Array.of(1, 0.5, 0, 1).buffer);
        const { IHDR, IDAT } = chunks(await encodePicture(PNG, picture(A32B32G32R32F, 1, 1, pixels)));
        expect([IHDR![8], IHDR![9]]).toEqual([16, 6]);
        expect([...inflateSync(IDAT!)]).toEqual([0, 255, 255, 128, 0, 0, 0, 255, 255]);
    });
});

test("PPM, PFM and HDR", async () => {
    const ppm = await encodePicture(PPM, picture(A8R8G8B8, 2, 2, SQUARE));
    expect(text(ppm, 11)).toBe("P6\n2 2\n255\n");
    expect([...ppm.subarray(11)]).toEqual([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]);

    const above = [1, 2, 3, 1], below = [4, 5, 6, 1];
    const pixels = new Uint8Array(Float32Array.of(...above, ...below).buffer);
    const pfm = await encodePicture(PFM, picture(A32B32G32R32F, 1, 2, pixels));
    const header = "PF\n1 2\n-1.000000\n";
    expect(text(pfm, header.length)).toBe(header);
    expect([...new Float32Array(pfm.slice(header.length).buffer)]).toEqual([4, 5, 6, 1, 2, 3]);

    const hdr = await encodePicture(HDR, picture(A32B32G32R32F, 1, 2, pixels));
    const radiance = "#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 1\n";
    expect(text(hdr, radiance.length)).toBe(radiance);
    // 3 = 0.75 * 2^2 and 6 = 0.75 * 2^3: mantissas scaled to 256, exponents biased by 128.
    expect([...hdr.subarray(radiance.length)]).toEqual([64, 128, 192, 130, 128, 160, 192, 131]);
});

describe("DDS", () => {
    const words = (file: Uint8Array): number[] => [...new Uint32Array(file.slice(0, 128).buffer)];
    const single = (format: number, bytes: Uint8Array, palette: Uint8Array | null = null) => encodeDds({
        format, width: 4, height: 4, depth: 0, levels: 1, cube: false, palette, images: [picture(format, 4, 4, bytes, palette)],
    });
    const blank = (format: number): Uint8Array => new Uint8Array(getD3DTextureLayout(format, 4, 4).bytes);

    test("one level: no pitch and no mip count, the pixel format by its masks", () => {
        const file = single(A8R8G8B8, blank(A8R8G8B8).fill(7));
        const w = words(file);
        expect(text(file, 4)).toBe("DDS ");
        expect(w.slice(1, 8)).toEqual([124, 0x1007, 4, 4, 0, 0, 0]);
        expect(w.slice(19, 27)).toEqual([32, 0x41, 0, 32, 0xff0000, 0xff00, 0xff, 0xff000000]);
        expect(w.slice(27, 32)).toEqual([0x1002, 0, 0, 0, 0]);
        expect(file.length).toBe(128 + 64);
        expect(file[128]).toBe(7);
    });

    test.each([
        ["DXT5", DXT5, [32, 4, DXT5, 0, 0, 0, 0, 0]],
        ["A16B16G16R16F", A16B16G16R16F, [32, 4, 113, 0, 0, 0, 0, 0]],
        ["A8", A8, [32, 2, 0, 8, 0, 0, 0, 0xff]],
        ["L8", L8, [32, 0x20000, 0, 8, 0xff, 0, 0, 0]],
        ["V8U8", V8U8, [32, 0x80000, 0, 16, 0xff, 0xff00, 0, 0]],
        ["X8L8V8U8", X8L8V8U8, [32, 0x40000, 0, 32, 0xff, 0xff00, 0xff0000, 0]],
        ["A8B8G8R8", A8B8G8R8, [32, 0x41, 0, 32, 0xff, 0xff00, 0xff0000, 0xff000000]],
        // D3DX exchanges red and blue in the 10-bit masks, and its loader expects them that way.
        ["A2R10G10B10", A2R10G10B10, [32, 0x41, 0, 32, 0x3ff, 0xffc00, 0x3ff00000, 0xc0000000]],
    ] as const)("the pixel format of %s", (_name, format, expected) => {
        expect(words(single(format, blank(format))).slice(19, 27)).toEqual([...expected]);
    });

    test("a palette is stored in the file; without one the indices become colours", () => {
        const palette = new Uint8Array(1024).fill(9);
        const file = single(P8, blank(P8), palette);
        expect(words(file).slice(19, 23)).toEqual([32, 0x20, 0, 8]);
        expect(words(file)[27]! & 0x100).toBe(0x100);
        expect(file.length).toBe(128 + 1024 + 16);
        expect(words(single(P8, blank(P8))).slice(19, 23)).toEqual([32, 0x41, 0, 32]);
    });

    test("mip levels, cube faces and volumes in the header", () => {
        const of = (size: number) => picture(X8R8G8B8, size, size, new Uint8Array(size * size * 4).fill(size));
        const chain = encodeDds({ format: X8R8G8B8, width: 4, height: 4, depth: 0, levels: 3, cube: false, images: [of(4), of(2), of(1)] });
        expect([words(chain)[2], words(chain)[7], words(chain)[27]]).toEqual([0x21007, 3, 0x401008]);
        expect([chain.length, chain[128], chain[128 + 64], chain[128 + 64 + 16]]).toEqual([128 + 64 + 16 + 4, 4, 2, 1]);
        const cube = encodeDds({ format: X8R8G8B8, width: 1, height: 1, depth: 0, levels: 1, cube: true, images: new Array(6).fill(of(1)) });
        expect([words(cube)[27], words(cube)[28], cube.length]).toEqual([0x1008, 0xfe00, 128 + 24]);
        const volume = encodeDds({ format: X8R8G8B8, width: 2, height: 2, depth: 2, levels: 1, cube: false, images: [of(2), of(2)] });
        expect([words(volume)[2], words(volume)[6], words(volume)[28]]).toEqual([0x801007, 2, 0x200000]);
    });
});

test("signed formats fit only into a DDS; packed YUV fits nowhere", () => {
    expect(canSaveAs(PNG, V8U8)).toBe(false);
    expect(canSaveAs(DDS, V8U8)).toBe(true);
    expect(canSaveAs(JPG, DXT5)).toBe(true);
    expect(canSaveAs(DDS, UYVY)).toBe(false);
});
