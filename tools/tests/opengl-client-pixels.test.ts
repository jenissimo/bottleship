import { describe, expect, test } from "bun:test";
import { plainContextOffer } from "../../src/worker/modules/opengl32/capabilities";
import { canConvert, decodePixels, encodePixels, pixelError, type PixelStore } from "../../src/worker/modules/opengl32/client-pixels";
import { openGLRig } from "./helpers/opengl-rig";

const RED = 0x1903, GREEN = 0x1904, BLUE = 0x1905, ALPHA = 0x1906, RGB = 0x1907, RGBA = 0x1908, LUMINANCE = 0x1909, LUMINANCE_ALPHA = 0x190A;
const BGR = 0x80E0, BGRA = 0x80E1, RG = 0x8227, DEPTH_COMPONENT = 0x1902, DEPTH_STENCIL = 0x84F9, COLOR_INDEX = 0x1900, STENCIL_INDEX = 0x1901;
const BYTE = 0x1400, UNSIGNED_BYTE = 0x1401, SHORT = 0x1402, UNSIGNED_SHORT = 0x1403, INT = 0x1404, UNSIGNED_INT = 0x1405, FLOAT = 0x1406, HALF_FLOAT = 0x140B;
const UNSIGNED_SHORT_5_6_5 = 0x8363, UNSIGNED_INT_8_8_8_8 = 0x8035, UNSIGNED_INT_8_8_8_8_REV = 0x8367;
const UNPACK_SWAP_BYTES = 0x0CF0, UNPACK_LSB_FIRST = 0x0CF1, UNPACK_ALIGNMENT = 0x0CF5, PACK_SWAP_BYTES = 0x0D00, PACK_LSB_FIRST = 0x0D01;
const INVALID_ENUM = 0x0500, INVALID_OPERATION = 0x0502, TEXTURE_2D = 0x0DE1;

const TIGHT: PixelStore = { swapBytes: false, alignment: 1, rowLength: 0, skipPixels: 0, skipRows: 0 };
const SWAPPED: PixelStore = { ...TIGHT, swapBytes: true };

/** A number of `size` bytes as it lies in memory. */
const bytesOf = (value: number, size: number, swapped = false): Uint8Array => {
    const bytes = Uint8Array.from({ length: size }, (_, i) => Math.floor(value / 256 ** i) & 255);
    return swapped ? bytes.reverse() : bytes;
};
const decode = (bytes: ArrayLike<number>, format: number, type: number, store = TIGHT, width = 1, height = 1): number[] =>
    [...decodePixels(Uint8Array.from(bytes), 0, width, height, format, type, store)];
const encode = (texel: readonly number[], format: number, type: number, size: number, store = TIGHT): Uint8Array => {
    const mem = new Uint8Array(size);
    encodePixels(Uint8Array.from(texel), mem, 0, 1, 1, format, type, store);
    return mem;
};

/** The bits of each component in the order of the format, from table 3.8 of OpenGL 2.1. */
const PACKED: readonly (readonly [type: number, size: number, masks: readonly number[]])[] = [
    [0x8032, 1, [0xE0, 0x1C, 0x03]], [0x8362, 1, [0x07, 0x38, 0xC0]],
    [0x8363, 2, [0xF800, 0x07E0, 0x001F]], [0x8364, 2, [0x001F, 0x07E0, 0xF800]],
    [0x8033, 2, [0xF000, 0x0F00, 0x00F0, 0x000F]], [0x8365, 2, [0x000F, 0x00F0, 0x0F00, 0xF000]],
    [0x8034, 2, [0xF800, 0x07C0, 0x003E, 0x0001]], [0x8366, 2, [0x001F, 0x03E0, 0x7C00, 0x8000]],
    [0x8035, 4, [0xFF000000, 0x00FF0000, 0x0000FF00, 0x000000FF]], [0x8367, 4, [0x000000FF, 0x0000FF00, 0x00FF0000, 0xFF000000]],
    [0x8036, 4, [0xFFC00000, 0x003FF000, 0x00000FFC, 0x00000003]], [0x8368, 4, [0x000003FF, 0x000FFC00, 0x3FF00000, 0xC0000000]],
];

describe("pixels in one number", () => {
    test("have every component at its bits, in both byte orders and directions", () => {
        for (const [type, size, masks] of PACKED) {
            for (const [format, order] of masks.length === 3 ? [[RGB, [0, 1, 2]]] as const : [[RGBA, [0, 1, 2, 3]], [BGRA, [2, 1, 0, 3]]] as const) {
                masks.forEach((mask, i) => {
                    const texel = [0, 0, 0, masks.length === 3 ? 255 : 0];
                    texel[order[i]] = 255;
                    for (const store of [TIGHT, SWAPPED]) {
                        const bytes = bytesOf(mask, size, store.swapBytes);
                        expect([type, format, mask, decode(bytes, format, type, store)]).toEqual([type, format, mask, texel]);
                        expect([type, format, mask, encode(texel, format, type, size, store)]).toEqual([type, format, mask, bytes]);
                    }
                });
            }
        }
    });

    test("are rounded to the nearest value", () => {
        expect(decode(bytesOf(16 << 11 | 32 << 5 | 15, 2), RGB, UNSIGNED_SHORT_5_6_5)).toEqual([132, 130, 123, 255]);
        expect(encode([132, 130, 123, 255], RGB, UNSIGNED_SHORT_5_6_5, 2)).toEqual(bytesOf(16 << 11 | 32 << 5 | 15, 2));
        expect(decode(bytesOf(512, 4), RGBA, 0x8368)).toEqual([128, 0, 0, 0]);
    });
});

describe("pixels with a number for each component", () => {
    /** A type, the bytes of its numbers, and what they are from 0 to 255. */
    const floats = (...values: number[]): number[] => [...new Uint8Array(Float32Array.from(values).buffer)];
    const NUMBERS: readonly (readonly [name: string, type: number, size: number, numbers: readonly (readonly [bits: number, value: number])[]])[] = [
        ["byte", BYTE, 1, [[0x7F, 255], [0x3F, 127], [0, 1], [0xFF, 0], [0x80, 0]]],
        ["unsigned short", UNSIGNED_SHORT, 2, [[0xFFFF, 255], [0x8080, 128], [0x0100, 1], [0x0080, 0], [0, 0]]],
        ["short", SHORT, 2, [[0x7FFF, 255], [0x4000, 128], [0, 0], [0x8000, 0]]],
        ["unsigned int", UNSIGNED_INT, 4, [[0xFFFFFFFF, 255], [0x80808080, 128], [0, 0]]],
        ["int", INT, 4, [[0x7FFFFFFF, 255], [0x40000000, 128], [0, 0], [0x80000000, 0]]],
        ["half float", HALF_FLOAT, 2, [[0x3C00, 255], [0x3800, 128], [0x4000, 255], [0xBC00, 0], [0x7C00, 255], [0x7E00, 0], [0, 0]]],
        ["float", FLOAT, 4, [[0x3F800000, 255], [0x3F000000, 128], [0x40000000, 255], [0xBF800000, 0], [0x7F800000, 255], [0x7FC00000, 0], [0, 0]]],
    ];

    test("are what the numbers stand for, within 0 and 1", () => {
        for (const [name, type, size, numbers] of NUMBERS) {
            for (const [bits, value] of numbers) for (const store of [TIGHT, SWAPPED]) {
                expect([name, bits, decode(bytesOf(bits, size, store.swapBytes), RED, type, store)]).toEqual([name, bits, [value, 0, 0, 255]]);
            }
        }
    });

    test("come back as they went out", () => {
        const values = Uint8Array.from({ length: 256 * 4 }, (_, i) => i >> 2);
        for (const [name, type, size] of NUMBERS) {
            for (const store of [TIGHT, SWAPPED]) {
                const mem = new Uint8Array(256 * 4 * size);
                encodePixels(values, mem, 0, 256, 1, RGBA, type, store);
                const back = decodePixels(mem, 0, 256, 1, RGBA, type, store);
                // A signed byte has one bit less.
                const off = back.reduce((most, value, i) => Math.max(most, Math.abs(value - values[i])), 0);
                expect([name, off <= (type === BYTE ? 1 : 0)]).toEqual([name, true]);
            }
        }
        expect(encode([255, 51, 0, 255], RGB, FLOAT, 12)).toEqual(Uint8Array.from(floats(1, 0.2, 0)));
        expect(encode([255, 1, 0, 255], RG, HALF_FLOAT, 4)).toEqual(Uint8Array.of(0, 0x3C, 4, 0x1C));
    });

    test("have the components of their format", () => {
        const pixel = floats(0.2, 0.4, 0.6, 0.8);
        for (const [format, texel] of [
            [RED, [51, 0, 0, 255]], [GREEN, [0, 51, 0, 255]], [BLUE, [0, 0, 51, 255]], [ALPHA, [0, 0, 0, 51]], [RG, [51, 102, 0, 255]],
            [RGB, [51, 102, 153, 255]], [BGR, [153, 102, 51, 255]], [RGBA, [51, 102, 153, 204]], [BGRA, [153, 102, 51, 204]],
            [LUMINANCE, [51, 51, 51, 255]], [LUMINANCE_ALPHA, [51, 51, 51, 102]], [DEPTH_COMPONENT, [51, 51, 51, 255]],
        ] as const) {
            expect([format, decode(pixel, format, FLOAT)]).toEqual([format, [...texel]]);
            expect([format, decode([51, 102, 153, 204], format, UNSIGNED_BYTE)]).toEqual([format, [...texel]]);
        }
    });

    test("are a sum where luminance is read back", () => {
        expect(encode([10, 20, 30, 40], LUMINANCE, UNSIGNED_BYTE, 1)).toEqual(Uint8Array.of(60));
        expect(encode([100, 100, 100, 40], LUMINANCE_ALPHA, UNSIGNED_BYTE, 2)).toEqual(Uint8Array.of(255, 40));
    });
});

describe("the pixel store", () => {
    // Two rows of two pixels in rows of three, whose length is a multiple of 8.
    const store: PixelStore = { swapBytes: false, alignment: 8, rowLength: 3, skipPixels: 1, skipRows: 1 };

    test("counts in pixels of every size", () => {
        for (const [format, type, size, stride] of [
            [LUMINANCE, UNSIGNED_BYTE, 1, 8], [RGB, UNSIGNED_SHORT_5_6_5, 2, 8], [RGB, UNSIGNED_BYTE, 3, 16], [BGRA, UNSIGNED_BYTE, 4, 16],
            [RGBA, UNSIGNED_BYTE, 4, 16], [RGBA, UNSIGNED_INT_8_8_8_8, 4, 16], [RGB, UNSIGNED_SHORT, 6, 24], [RGBA, FLOAT, 16, 48],
        ] as const) {
            // Everything but the four pixels is full, so a byte from elsewhere shows.
            const mem = new Uint8Array(stride * 3).fill(255);
            for (const row of [1, 2]) mem.fill(0, row * stride + size, row * stride + size * 3);
            const texels = [...decodePixels(mem, 0, 2, 2, format, type, store)];
            const alpha = format === RGBA || format === BGRA ? 0 : 255;
            expect([format, type, texels]).toEqual([format, type, [0, 0, 0, alpha, 0, 0, 0, alpha, 0, 0, 0, alpha, 0, 0, 0, alpha]]);
            const back = new Uint8Array(stride * 3).fill(255);
            encodePixels(new Uint8Array(16), back, 0, 2, 2, format, type, store);
            expect([format, type, back]).toEqual([format, type, mem]);
        }
    });

    test("does not need addresses that fit the numbers", () => {
        const mem = Uint8Array.of(9, 30, 20, 10, 40, 9);
        expect([...decodePixels(mem, 1, 1, 1, BGRA, UNSIGNED_BYTE, TIGHT)]).toEqual([10, 20, 30, 40]);
        expect([...decodePixels(mem, 1, 1, 1, BGRA, UNSIGNED_INT_8_8_8_8_REV, TIGHT)]).toEqual([10, 20, 30, 40]);
    });

    test("leaves an image that ends outside of memory black", () => {
        expect(decode([1, 2, 3], RGBA, UNSIGNED_BYTE)).toEqual([0, 0, 0, 0]);
        expect(decode([1, 2, 3], RGBA, FLOAT)).toEqual([0, 0, 0, 0]);
    });
});

describe("the error of a pair", () => {
    const plain = plainContextOffer(), newer: typeof plain = { ...plain, set: "3.2" };
    test("is one of the enum or of the number of components", () => {
        for (const [format, type, error] of [
            [RGB, 0x8363, 0], [RGBA, 0x8363, INVALID_OPERATION], [BGR, 0x8363, INVALID_OPERATION], [RGB, 0x8367, INVALID_OPERATION], [BGRA, 0x8367, 0],
            [LUMINANCE, 0x8033, INVALID_OPERATION], [RGBA, 0x1A00, INVALID_ENUM], [RGBA, 0x1234, INVALID_ENUM], [DEPTH_COMPONENT, FLOAT, 0],
            [COLOR_INDEX, UNSIGNED_BYTE, 0], [COLOR_INDEX, 0x1A00, 0], [STENCIL_INDEX, UNSIGNED_BYTE, 0], [COLOR_INDEX, 0x8032, INVALID_OPERATION],
        ]) for (const offer of [plain, newer]) expect([format, type, pixelError({ offer }, format, type)]).toEqual([format, type, error]);
    });

    test("knows the formats and types of OpenGL 3.0 only from there on", () => {
        const RGBA_INTEGER = 0x8D99, RG_INTEGER = 0x8228, UNSIGNED_INT_24_8 = 0x84FA, FLOAT_32_24_8 = 0x8DAD, FLOATS_11 = 0x8C3B, FLOATS_9 = 0x8C3E;
        for (const [format, type, error] of [
            [DEPTH_STENCIL, UNSIGNED_INT_24_8, 0], [DEPTH_STENCIL, FLOAT_32_24_8, 0], [DEPTH_STENCIL, UNSIGNED_INT, INVALID_ENUM], [DEPTH_COMPONENT, UNSIGNED_INT_24_8, INVALID_OPERATION],
            [RGB, FLOATS_11, 0], [RGB, FLOATS_9, 0], [RGBA, FLOATS_9, INVALID_OPERATION], [RGBA_INTEGER, UNSIGNED_BYTE, 0], [RG_INTEGER, INT, 0], [RGBA_INTEGER, FLOAT, INVALID_ENUM],
        ]) {
            expect([format, type, pixelError({ offer: newer }, format, type)]).toEqual([format, type, error]);
            expect([format, type, pixelError({ offer: plain }, format, type)]).toEqual([format, type, INVALID_ENUM]);
            if (!error) expect([format, type, canConvert(format, type)]).toEqual([format, type, false]);
        }
    });
});

describe("calls with pixels", () => {
    const DATA = 0x4000, OUT = 0x6000;
    const image = (r: ReturnType<typeof openGLRig>) => [...[...r.context().textures.values()][0].images[0]!.data!];
    const get = (r: ReturnType<typeof openGLRig>, name: number): number => { r.call("glGetIntegerv", name, OUT); return r.view.getInt32(OUT, true); };
    /** Pure red and green in 5-6-5, with the highest byte first. */
    const RED_GREEN = [0xF8, 0x00, 0x07, 0xE0], TEXELS = [255, 0, 0, 255, 0, 255, 0, 255];

    test("swap the bytes that they read as long as the program wants it", () => {
        const r = openGLRig();
        r.mem.set(RED_GREEN, DATA);
        r.call("glPixelStorei", UNPACK_SWAP_BYTES, 1);
        r.call("glTexImage2D", TEXTURE_2D, 0, RGB, 2, 1, 0, RGB, UNSIGNED_SHORT_5_6_5, DATA);
        expect([image(r), get(r, UNPACK_SWAP_BYTES), get(r, PACK_SWAP_BYTES)]).toEqual([TEXELS, 1, 0]);
        r.mem.set([0x00, 0x1F], DATA);
        r.call("glTexSubImage2D", TEXTURE_2D, 0, 1, 0, 1, 1, RGB, UNSIGNED_SHORT_5_6_5, DATA);
        expect(image(r)).toEqual([255, 0, 0, 255, 0, 0, 255, 255]);
        r.call("glPixelStorei", UNPACK_SWAP_BYTES, 0);
        r.call("glTexSubImage2D", TEXTURE_2D, 0, 1, 0, 1, 1, RGB, UNSIGNED_SHORT_5_6_5, DATA);
        expect([image(r).slice(4), get(r, UNPACK_SWAP_BYTES), r.call("glGetError")]).toEqual([[25, 227, 0, 255], 0, 0]);
    });

    test("swap the bytes that they write by a state of its own", () => {
        const r = openGLRig();
        r.mem.set(TEXELS, DATA);
        r.call("glTexImage2D", TEXTURE_2D, 0, RGBA, 2, 1, 0, RGBA, UNSIGNED_BYTE, DATA);
        r.call("glPixelStoref", PACK_SWAP_BYTES, new Uint32Array(Float32Array.of(1).buffer)[0]);
        r.call("glGetTexImage", TEXTURE_2D, 0, RGB, UNSIGNED_SHORT_5_6_5, OUT);
        expect([...r.mem.subarray(OUT, OUT + 4)]).toEqual(RED_GREEN);
        r.call("glPixelStorei", PACK_SWAP_BYTES, 0);
        r.call("glGetTexImage", TEXTURE_2D, 0, RGB, UNSIGNED_SHORT_5_6_5, OUT);
        expect([...r.mem.subarray(OUT, OUT + 4)]).toEqual([0x00, 0xF8, 0xE0, 0x07]);
    });

    test("read the framebuffer in every type, and give an error for none", async () => {
        const r = openGLRig();
        r.context().executor = { readPixels: async () => Uint8Array.from(TEXELS) } as never;
        const read = (format: number, type: number): Promise<unknown> => Promise.resolve(r.gl.exports.glReadPixels!(null as never, r.mem, [0, 0, 2, 1, format, type, OUT] as never));
        await read(RGB, FLOAT);
        expect([...new Float32Array(r.mem.slice(OUT, OUT + 24).buffer)]).toEqual([1, 0, 0, 0, 1, 0]);
        r.call("glPixelStorei", PACK_SWAP_BYTES, 1);
        await read(RGB, UNSIGNED_SHORT_5_6_5);
        expect([...r.mem.subarray(OUT, OUT + 4)]).toEqual(RED_GREEN);
        await read(RGBA, UNSIGNED_SHORT_5_6_5);
        expect(r.call("glGetError")).toBe(INVALID_OPERATION);
        await read(RGBA, 0x1234);
        expect(r.call("glGetError")).toBe(INVALID_ENUM);
    });

    test("in a list keep the byte order that they were given in", () => {
        const r = openGLRig();
        r.mem.set(RED_GREEN, DATA);
        r.call("glPixelStorei", UNPACK_SWAP_BYTES, 1);
        r.call("glPixelStorei", UNPACK_ALIGNMENT, 1);
        r.call("glNewList", 1, 0x1300);
        r.call("glTexImage2D", TEXTURE_2D, 0, RGB, 2, 1, 0, RGB, UNSIGNED_SHORT_5_6_5, DATA);
        r.call("glEndList");
        r.mem.fill(0, DATA, DATA + 4);
        for (const swap of [0, 1]) {
            r.call("glPixelStorei", UNPACK_SWAP_BYTES, swap);
            r.call("glCallList", 1);
            expect([image(r), get(r, UNPACK_SWAP_BYTES)]).toEqual([TEXELS, swap]);
        }
    });

    test("know the order of the bits in a bitmap", () => {
        const r = openGLRig();
        r.mem.set([0b01101000], DATA);
        r.call("glPixelStorei", UNPACK_LSB_FIRST, 1);
        r.call("glNewList", 1, 0x1300);
        r.call("glBitmap", 7, 1, 0, 0, 0, 0, DATA);
        expect([[...r.context().compilingCommands[0].data!], get(r, UNPACK_LSB_FIRST), get(r, PACK_LSB_FIRST)]).toEqual([[0b00010110], 1, 0]);
    });

    test("leave the image alone after a wrong format or type", () => {
        const r = openGLRig();
        r.mem.set([1, 2, 3, 4], DATA);
        r.call("glTexImage2D", TEXTURE_2D, 0, RGBA, 1, 1, 0, RGBA, UNSIGNED_BYTE, DATA);
        for (const [format, type, error] of [[RGBA, 0x1234, INVALID_ENUM], [RGBA, UNSIGNED_SHORT_5_6_5, INVALID_OPERATION]]) {
            r.call("glTexImage2D", TEXTURE_2D, 0, RGBA, 2, 2, 0, format, type, DATA);
            expect(r.call("glGetError")).toBe(error);
            r.call("glTexSubImage2D", TEXTURE_2D, 0, 0, 0, 1, 1, format, type, DATA);
            expect([r.call("glGetError"), image(r)]).toEqual([error, [1, 2, 3, 4]]);
        }
    });

    test("without a place for the pixels leave a texture black, and nothing else as it was", () => {
        const r = openGLRig();
        r.mem.fill(1, DATA, DATA + 4);
        r.call("glTexImage2D", TEXTURE_2D, 0, RGBA, 1, 1, 0, COLOR_INDEX, UNSIGNED_BYTE, DATA);
        expect([image(r), r.call("glGetError")]).toEqual([[0, 0, 0, 0], 0]);
        r.call("glTexSubImage2D", TEXTURE_2D, 0, 0, 0, 1, 1, RGBA, UNSIGNED_BYTE, DATA);
        r.call("glTexSubImage2D", TEXTURE_2D, 0, 0, 0, 1, 1, COLOR_INDEX, UNSIGNED_BYTE, DATA);
        expect([image(r), r.call("glGetError")]).toEqual([[1, 1, 1, 1], 0]);
        r.call("glTexImage2D", TEXTURE_2D, 0, RGBA, 1, 1, 0, STENCIL_INDEX, UNSIGNED_BYTE, DATA);
        expect([image(r), r.call("glGetError")]).toEqual([[1, 1, 1, 1], INVALID_ENUM]);
        const { drawCalls } = r.context().frameSnapshot;
        r.call("glDrawPixels", 1, 1, COLOR_INDEX, UNSIGNED_BYTE, DATA);
        for (const format of [STENCIL_INDEX, COLOR_INDEX]) r.call("glDrawPixels", 8, 1, format, 0x1A00, DATA);
        expect([r.context().frameSnapshot.drawCalls, r.call("glGetError")]).toEqual([drawCalls, 0]);
        r.call("glDrawPixels", 1, 1, RGBA, UNSIGNED_BYTE, DATA);
        expect(r.context().frameSnapshot.drawCalls).toBe(drawCalls + 1);
    });

    test("read what a texture stores", () => {
        const r = openGLRig();
        for (const [internalFormat, expected] of [
            [RGBA, [10, 20, 30, 40]], [RGB, [10, 20, 30, 255]], [ALPHA, [0, 0, 0, 40]], [LUMINANCE, [10, 0, 0, 255]],
            [LUMINANCE_ALPHA, [10, 0, 0, 40]], [0x8049, [10, 0, 0, 255]], [RED, [10, 0, 0, 255]], [RG, [10, 20, 0, 255]],
        ] as const) {
            r.mem.set([10, 20, 30, 40], DATA);
            r.call("glTexImage2D", TEXTURE_2D, 0, internalFormat, 1, 1, 0, RGBA, UNSIGNED_BYTE, DATA);
            r.call("glGetTexImage", TEXTURE_2D, 0, RGBA, UNSIGNED_BYTE, OUT);
            expect([internalFormat, [...r.mem.subarray(OUT, OUT + 4)]]).toEqual([internalFormat, [...expected]]);
        }
    });
});