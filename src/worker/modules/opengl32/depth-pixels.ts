/**
 * Depth and stencil values in the memory of a program and in our images. An image keeps both in 32 bits, as
 * GL_UNSIGNED_INT_24_8 has them: 24 bits of depth above 8 of stencil.
 */

import { canConvert, NUMBERS, pixelLayout, pixelSize, type PixelStore } from "./client-pixels";
import { GL_BITMAP, GL_BYTE, GL_DEPTH_COMPONENT, GL_DEPTH_STENCIL, GL_FLOAT, GL_HALF_FLOAT, GL_STENCIL_INDEX } from "./constants";

export const DEPTH = 1, STENCIL = 2;
/** Which of the two an internal format has. */
const DEPTH_STENCIL_FORMATS: Readonly<Record<number, number>> = {
    // With 16, 24 and 32 bits and with 32 bits in a float.
    [GL_DEPTH_COMPONENT]: DEPTH, 0x81A5: DEPTH, 0x81A6: DEPTH, 0x81A7: DEPTH, 0x8CAC: DEPTH,
    // GL_DEPTH24_STENCIL8, GL_DEPTH32F_STENCIL8
    [GL_DEPTH_STENCIL]: DEPTH | STENCIL, 0x88F0: DEPTH | STENCIL, 0x8CAD: DEPTH | STENCIL,
    // With 1, 4, 8 and 16 bits.
    [GL_STENCIL_INDEX]: STENCIL, 0x8D46: STENCIL, 0x8D47: STENCIL, 0x8D48: STENCIL, 0x8D49: STENCIL,
};
export const depthStencilOf = (internalFormat: number): number => DEPTH_STENCIL_FORMATS[internalFormat] ?? 0;

/** Whether the pixels of a program are depth values, with a stencil value or without. */
export const isDepthFormat = (format: number): boolean => format === GL_DEPTH_COMPONENT || format === GL_DEPTH_STENCIL;

/** Whether our images have a place for such pixels, whatever they are. Stencil values in single bits have none. */
export const canKeep = (format: number, type: number): boolean => (depthStencilOf(format) !== 0 && type !== GL_BITMAP) || canConvert(format, type);

const LARGEST_DEPTH = 0xFFFFFF;
/** A float, then a number with the stencil value in its lowest byte. */
const GL_FLOAT_32_UNSIGNED_INT_24_8_REV = 0x8DAD;

const packDepth = (depth: number): number => Math.round(Math.min(1, Math.max(0, depth)) * LARGEST_DEPTH) * 0x100;

/** Stencil values are numbers as they are, of which our images have the last eight bits. */
function readStencil(view: DataView, at: number, type: number, little: boolean): number {
    if (type === GL_FLOAT || type === GL_HALF_FLOAT) return NUMBERS[type].read(view, at, little) / 255 & 0xFF;
    const { size } = NUMBERS[type];
    return (size === 1 ? view.getUint8(at) : size === 2 ? view.getUint16(at, little) : view.getUint32(at, little)) & 0xFF;
}

/** The values of an image in memory, for a format with depth or stencil values and a type that `pixelError` and `canKeep` agree to. An image that ends outside of memory is zero. */
export function decodeDepth(mem: Uint8Array, address: number, width: number, height: number, format: number, type: number, store: PixelStore): Uint8Array {
    const values = new Uint32Array(width * height), { start, stride, end } = pixelLayout(width, height, format, type, store);
    if (address + end <= mem.length) {
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength), size = pixelSize(format, type), little = !store.swapBytes, first = address + start;
        const read = format === GL_DEPTH_COMPONENT ? (at: number): number => packDepth(NUMBERS[type].read(view, at, little) / 255)
            : format === GL_STENCIL_INDEX ? (at: number): number => readStencil(view, at, type, little)
            : type === GL_FLOAT_32_UNSIGNED_INT_24_8_REV ? (at: number): number => packDepth(view.getFloat32(at, little)) + (view.getUint32(at + 4, little) & 0xFF)
                : (at: number): number => view.getUint32(at, little);
        for (let y = 0, to = 0; y < height; y++) for (let x = 0, at = first + y * stride; x < width; x++, at += size) values[to++] = read(at);
    }
    return new Uint8Array(values.buffer);
}

/** A signed byte has seven bits for a stencil value. */
function writeStencil(view: DataView, at: number, type: number, value: number, little: boolean): void {
    if (type === GL_FLOAT || type === GL_HALF_FLOAT) return NUMBERS[type].write(view, at, value * 255, little);
    const { size } = NUMBERS[type];
    if (size === 1) view.setUint8(at, type === GL_BYTE ? value & 0x7F : value);
    else if (size === 2) view.setUint16(at, value, little);
    else view.setUint32(at, value, little);
}

/** Writes the values of an image to where `pixelLayout` says, which the caller has validated. */
export function encodeDepth(values: Uint8Array, mem: Uint8Array, address: number, width: number, height: number, format: number, type: number, store: PixelStore): void {
    const { start, stride } = pixelLayout(width, height, format, type, store), size = pixelSize(format, type), little = !store.swapBytes;
    const from = new DataView(values.buffer, values.byteOffset, values.byteLength), view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    for (let y = 0, i = 0; y < height; y++) {
        for (let x = 0, at = address + start + y * stride; x < width; x++, at += size, i += 4) {
            const value = from.getUint32(i, true), depth = (value >>> 8) / LARGEST_DEPTH;
            if (format === GL_DEPTH_COMPONENT) NUMBERS[type].write(view, at, depth * 255, little);
            else if (format === GL_STENCIL_INDEX) writeStencil(view, at, type, value & 0xFF, little);
            else if (type === GL_FLOAT_32_UNSIGNED_INT_24_8_REV) {
                view.setFloat32(at, depth, little);
                view.setUint32(at + 4, value & 0xFF, little);
            } else view.setUint32(at, value, little);
        }
    }
}
