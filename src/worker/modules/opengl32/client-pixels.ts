/**
 * Pixels in the memory of a program, in the formats and types of OpenGL 1.2 with the later
 * GL_RG and GL_HALF_FLOAT, to and from the RGBA8 of our images.
 */

import { Logger, LogCategory } from "../../core/logger";
import { halfToFloat } from "../../backends/webgpu/shared/gpu-readback";
import { capabilitiesOf } from "./capabilities";
import {
    GL_ALPHA, GL_BGR, GL_BGR_INTEGER, GL_BGRA, GL_BGRA_INTEGER, GL_BITMAP, GL_BLUE, GL_BYTE, GL_COLOR_INDEX, GL_DEPTH_COMPONENT, GL_DEPTH_STENCIL, GL_FLOAT, GL_GREEN, GL_HALF_FLOAT, GL_INT, GL_INVALID_ENUM, GL_INVALID_OPERATION,
    GL_LUMINANCE, GL_LUMINANCE_ALPHA, GL_RED, GL_RED_INTEGER, GL_RG, GL_RG_INTEGER, GL_RGB, GL_RGB_INTEGER, GL_RGBA, GL_RGBA_INTEGER, GL_SHORT, GL_STENCIL_INDEX, GL_UNSIGNED_BYTE, GL_UNSIGNED_BYTE_2_3_3_REV, GL_UNSIGNED_BYTE_3_3_2,
    GL_UNSIGNED_INT, GL_UNSIGNED_INT_10_10_10_2, GL_UNSIGNED_INT_2_10_10_10_REV, GL_UNSIGNED_INT_8_8_8_8, GL_UNSIGNED_INT_8_8_8_8_REV,
    GL_UNSIGNED_SHORT, GL_UNSIGNED_SHORT_1_5_5_5_REV, GL_UNSIGNED_SHORT_4_4_4_4, GL_UNSIGNED_SHORT_4_4_4_4_REV, GL_UNSIGNED_SHORT_5_5_5_1,
    GL_UNSIGNED_SHORT_5_6_5, GL_UNSIGNED_SHORT_5_6_5_REV,
} from "./constants";
import type { OpenGLContext } from "./context";

/** By format, which component of a pixel each component of a texel is; -1 for none. */
const FORMATS: Readonly<Record<number, readonly number[]>> = {
    [GL_RED]: [0, -1, -1, -1], [GL_GREEN]: [-1, 0, -1, -1], [GL_BLUE]: [-1, -1, 0, -1], [GL_ALPHA]: [-1, -1, -1, 0],
    [GL_RG]: [0, 1, -1, -1], [GL_RGB]: [0, 1, 2, -1], [GL_BGR]: [2, 1, 0, -1], [GL_RGBA]: [0, 1, 2, 3], [GL_BGRA]: [2, 1, 0, 3],
    [GL_LUMINANCE]: [0, 0, 0, -1], [GL_LUMINANCE_ALPHA]: [0, 0, 0, 1], [GL_DEPTH_COMPONENT]: [0, 0, 0, -1],
};

/** A number for each component. Both sides count a full component as 255. */
interface NumberType {
    readonly size: number;
    read(view: DataView, at: number, little: boolean): number;
    write(view: DataView, at: number, value: number, little: boolean): void;
}
/** What 255 is multiplied by to be the largest number of 16 and 32 bits. */
const [WIDE16, WIDE32] = [0x101, 0x1010101];
export const NUMBERS: Readonly<Record<number, NumberType>> = {
    [GL_UNSIGNED_BYTE]: { size: 1, read: (view, at) => view.getUint8(at), write: (view, at, value) => view.setUint8(at, Math.round(value)) },
    [GL_BYTE]: { size: 1, read: (view, at) => 2 * view.getInt8(at) + 1, write: (view, at, value) => view.setInt8(at, Math.round((value - 1) / 2)) },
    [GL_UNSIGNED_SHORT]: { size: 2, read: (view, at, little) => view.getUint16(at, little) / WIDE16, write: (view, at, value, little) => view.setUint16(at, Math.round(value * WIDE16), little) },
    [GL_SHORT]: { size: 2, read: (view, at, little) => (2 * view.getInt16(at, little) + 1) / WIDE16, write: (view, at, value, little) => view.setInt16(at, Math.round((value * WIDE16 - 1) / 2), little) },
    [GL_UNSIGNED_INT]: { size: 4, read: (view, at, little) => view.getUint32(at, little) / WIDE32, write: (view, at, value, little) => view.setUint32(at, Math.round(value * WIDE32), little) },
    [GL_INT]: { size: 4, read: (view, at, little) => (2 * view.getInt32(at, little) + 1) / WIDE32, write: (view, at, value, little) => view.setInt32(at, Math.round((value * WIDE32 - 1) / 2), little) },
    [GL_FLOAT]: { size: 4, read: (view, at, little) => view.getFloat32(at, little) * 255, write: (view, at, value, little) => view.setFloat32(at, value / 255, little) },
    [GL_HALF_FLOAT]: {
        size: 2, read: (view, at, little) => halfToFloat(view.getUint16(at, little)) * 255,
        write: (view, at, value, little) => {
            const exponent = Math.max(-14, Math.floor(Math.log2(value / 255)));
            view.setUint16(at, (exponent + 14 << 10) + Math.round(value / 255 / 2 ** exponent * 1024), little);
        },
    },
};

/** All components in one number. */
interface PackedType {
    readonly size: number;
    readonly bits: readonly number[];
    readonly shifts: readonly number[];
}
/** The first component has the highest bits, in a reversed type the lowest. */
function packed(size: number, bits: readonly number[], reversed = false): PackedType {
    const below = (i: number): number => (reversed ? bits.slice(0, i) : bits.slice(i + 1)).reduce((sum, one) => sum + one, 0);
    return { size, bits, shifts: bits.map((_, i) => below(i)) };
}
const PACKED: Readonly<Record<number, PackedType>> = {
    [GL_UNSIGNED_BYTE_3_3_2]: packed(1, [3, 3, 2]), [GL_UNSIGNED_BYTE_2_3_3_REV]: packed(1, [3, 3, 2], true),
    [GL_UNSIGNED_SHORT_5_6_5]: packed(2, [5, 6, 5]), [GL_UNSIGNED_SHORT_5_6_5_REV]: packed(2, [5, 6, 5], true),
    [GL_UNSIGNED_SHORT_4_4_4_4]: packed(2, [4, 4, 4, 4]), [GL_UNSIGNED_SHORT_4_4_4_4_REV]: packed(2, [4, 4, 4, 4], true),
    [GL_UNSIGNED_SHORT_5_5_5_1]: packed(2, [5, 5, 5, 1]), [GL_UNSIGNED_SHORT_1_5_5_5_REV]: packed(2, [5, 5, 5, 1], true),
    [GL_UNSIGNED_INT_8_8_8_8]: packed(4, [8, 8, 8, 8]), [GL_UNSIGNED_INT_8_8_8_8_REV]: packed(4, [8, 8, 8, 8], true),
    [GL_UNSIGNED_INT_10_10_10_2]: packed(4, [10, 10, 10, 2]), [GL_UNSIGNED_INT_2_10_10_10_REV]: packed(4, [10, 10, 10, 2], true),
};

/** Components of the formats of whole numbers, where they are more than one. */
const INTEGER_COMPONENTS: Readonly<Record<number, number>> = {
    [GL_RG_INTEGER]: 2, [GL_RGB_INTEGER]: 3, [GL_RGBA_INTEGER]: 4, [GL_BGR_INTEGER]: 3, [GL_BGRA_INTEGER]: 4,
};
const componentCount = (format: number): number => FORMATS[format] ? Math.max(...FORMATS[format]) + 1 : INTEGER_COMPONENTS[format] ?? 1;

/** Formats that our images have no place for, with the version that has them: indices, stencil and whole numbers. */
const UNSTORED: Readonly<Record<number, number>> = {
    [GL_COLOR_INDEX]: 10, [GL_STENCIL_INDEX]: 10, [GL_DEPTH_STENCIL]: 30, [GL_RG_INTEGER]: 30,
    ...Object.fromEntries(Array.from({ length: GL_BGRA_INTEGER - GL_RED_INTEGER + 1 }, (_, i) => [GL_RED_INTEGER + i, 30])),
};
/** Types of OpenGL 3.0 with the only format that each has: depth and stencil, and numbers above 1. */
const LATER_TYPES: Readonly<Record<number, number>> = {
    0x84FA: GL_DEPTH_STENCIL, 0x8DAD: GL_DEPTH_STENCIL, // GL_UNSIGNED_INT_24_8, GL_FLOAT_32_UNSIGNED_INT_24_8_REV
    0x8C3B: GL_RGB, 0x8C3E: GL_RGB, // GL_UNSIGNED_INT_10F_11F_11F_REV, GL_UNSIGNED_INT_5_9_9_9_REV
};
export const isIntegerFormat = (format: number): boolean => format === GL_RG_INTEGER || (format >= GL_RED_INTEGER && format <= GL_BGRA_INTEGER);

/** The error of a call that gets or gives such pixels, 0 for none. */
export function pixelError({ offer }: Pick<OpenGLContext, "offer">, format: number, type: number): number {
    const { version } = capabilitiesOf(offer), only = version >= 30 ? LATER_TYPES[type] : 0, isIndex = format === GL_COLOR_INDEX || format === GL_STENCIL_INDEX;
    if (!(FORMATS[format] || version >= UNSTORED[format]) || !(only || NUMBERS[type] || PACKED[type] || (isIndex && type === GL_BITMAP))) return GL_INVALID_ENUM;
    if (only) return format === only ? 0 : GL_INVALID_OPERATION;
    if (format === GL_DEPTH_STENCIL || (isIntegerFormat(format) && (type === GL_FLOAT || type === GL_HALF_FLOAT))) return GL_INVALID_ENUM;
    if (!PACKED[type] || isIntegerFormat(format)) return 0;
    return isIndex || PACKED[type].bits.length !== componentCount(format) || format === GL_BGR ? GL_INVALID_OPERATION : 0;
}

/** @transient(log-once memo, not guest state) */
const unconverted = new Set<string>();

/** Whether our images have a place for such pixels. A pair without one is no error of the program, so it goes to the log. */
export function canConvert(format: number, type: number): boolean {
    if (FORMATS[format] && !LATER_TYPES[type]) return true;
    const pair = `format 0x${format.toString(16)}, type 0x${type.toString(16)}`;
    if (!unconverted.has(pair)) Logger.warn(LogCategory.SYSTEM, `opengl32: pixels of ${pair} are left out`);
    unconverted.add(pair);
    return false;
}

/** Pixel store state of one direction. */
export interface PixelStore {
    /** The numbers of a pixel have their highest byte first. */
    readonly swapBytes: boolean;
    readonly alignment: number;
    readonly rowLength: number;
    readonly skipPixels: number;
    readonly skipRows: number;
}

export const unpackStore = ({ unpackSwapBytes, unpackAlignment, unpackRowLength, unpackSkipPixels, unpackSkipRows }: OpenGLContext): PixelStore =>
    ({ swapBytes: unpackSwapBytes, alignment: unpackAlignment, rowLength: unpackRowLength, skipPixels: unpackSkipPixels, skipRows: unpackSkipRows });
export const packStore = ({ packSwapBytes, packAlignment, packRowLength, packSkipPixels, packSkipRows }: OpenGLContext): PixelStore =>
    ({ swapBytes: packSwapBytes, alignment: packAlignment, rowLength: packRowLength, skipPixels: packSkipPixels, skipRows: packSkipRows });

/** Where an image lies from its address on: first byte, distance of two rows, and the end of its last pixel. */
export interface PixelLayout {
    readonly start: number;
    readonly stride: number;
    readonly end: number;
}

/** The part of the pixel store state that only volumes have: rows from one slice to the next, 0 for those that it has, and slices to leave out. */
export interface SliceStore {
    readonly imageHeight: number;
    readonly skipImages: number;
}
export const NO_SLICES: SliceStore = { imageHeight: 0, skipImages: 0 };
export const unpackSlices = ({ unpackImageHeight, unpackSkipImages }: OpenGLContext): SliceStore => ({ imageHeight: unpackImageHeight, skipImages: unpackSkipImages });
export const packSlices = ({ packImageHeight, packSkipImages }: OpenGLContext): SliceStore => ({ imageHeight: packImageHeight, skipImages: packSkipImages });

/** Bytes of a pixel with depth and stencil: GL_UNSIGNED_INT_24_8, GL_FLOAT_32_UNSIGNED_INT_24_8_REV. */
const DEPTH_STENCIL_SIZES: Readonly<Record<number, number>> = { 0x84FA: 4, 0x8DAD: 8 };
/** The bytes that GL_UNPACK_SWAP_BYTES turns around. */
export const numberSize = (type: number): number => DEPTH_STENCIL_SIZES[type] ? 4 : (PACKED[type] ?? NUMBERS[type]).size;
export const pixelSize = (format: number, type: number): number => DEPTH_STENCIL_SIZES[type] ?? PACKED[type]?.size ?? NUMBERS[type].size * componentCount(format);

export function pixelLayout(width: number, height: number, format: number, type: number, { alignment, rowLength, skipPixels, skipRows }: PixelStore): PixelLayout {
    const size = pixelSize(format, type);
    const stride = Math.ceil((rowLength || width) * size / alignment) * alignment, start = skipRows * stride + skipPixels * size;
    return { start, stride, end: start + (height - 1) * stride + width * size };
}

/** Where the slices of a volume lie: the first one, the distance of two, and the end of the last pixel. Each is an image as `pixelLayout` has it. */
export function sliceLayout(width: number, height: number, depth: number, format: number, type: number, store: PixelStore, { imageHeight, skipImages }: SliceStore): PixelLayout {
    const { stride: row, end } = pixelLayout(width, height, format, type, store), stride = (imageHeight || height) * row, start = skipImages * stride;
    return { start, stride, end: start + (depth - 1) * stride + end };
}

/** Formats of one byte: what it is multiplied by to be at its place in a texel, and the components that they do not have. */
const ONE_BYTE: Readonly<Record<number, readonly [factor: number, rest: number]>> = {
    [GL_RED]: [0x1, 0xff000000], [GL_GREEN]: [0x100, 0xff000000], [GL_BLUE]: [0x10000, 0xff000000],
    [GL_LUMINANCE]: [0x10101, 0xff000000], [GL_ALPHA]: [0x1000000, 0],
};

/** Four components in this type are bytes in the order of the format. */
const isBytes = (type: number, swapBytes: boolean): boolean => type === GL_UNSIGNED_BYTE || type === (swapBytes ? GL_UNSIGNED_INT_8_8_8_8 : GL_UNSIGNED_INT_8_8_8_8_REV);

/** The texels of an image in memory, which `canConvert` agrees to. An image that ends outside of memory is zero. */
export function decodePixels(mem: Uint8Array, address: number, width: number, height: number, format: number, type: number, store: PixelStore): Uint8Array {
    const rgba = new Uint8Array(width * height * 4), texels = new Uint32Array(rgba.buffer);
    const { start, stride, end } = pixelLayout(width, height, format, type, store), first = address + start;
    if (address + end > mem.length) return rgba;
    if (isBytes(type, store.swapBytes)) {
        if (format === GL_RGBA) {
            const row = width * 4;
            if (stride === row) rgba.set(mem.subarray(first, first + row * height));
            else for (let y = 0; y < height; y++) rgba.set(mem.subarray(first + y * stride, first + y * stride + row), y * row);
            return rgba;
        }
        if (format === GL_BGRA && ((mem.byteOffset + first | stride) & 3) === 0) {
            for (let y = 0, to = 0; y < height; y++) {
                const row = new Uint32Array(mem.buffer, mem.byteOffset + first + y * stride, width);
                for (let x = 0; x < width; x++) {
                    const pixel = row[x]!;
                    texels[to++] = pixel & 0xFF00FF00 | (pixel & 0xFF) << 16 | pixel >> 16 & 0xFF;
                }
            }
            return rgba;
        }
        if (ONE_BYTE[format]) {
            const [factor, rest] = ONE_BYTE[format];
            for (let y = 0, to = 0, row = first; y < height; y++, row += stride) {
                for (let x = 0; x < width; x++) texels[to++] = mem[row + x]! * factor | rest;
            }
            return rgba;
        }
    }
    const components = FORMATS[format], size = pixelSize(format, type), [red, green, blue, alpha] = components;
    if (type === GL_UNSIGNED_BYTE && blue >= 0) {
        for (let y = 0, to = 0; y < height; y++) {
            for (let x = 0, at = first + y * stride; x < width; x++, at += size) {
                texels[to++] = mem[at + red]! | mem[at + green]! << 8 | mem[at + blue]! << 16 | (alpha < 0 ? 255 : mem[at + alpha]!) << 24;
            }
        }
        return rgba;
    }
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength), little = !store.swapBytes;
    if (PACKED[type]) {
        unpackNumbers(view, first, stride, width, height, PACKED[type], components, little, texels);
        return rgba;
    }
    if (alpha < 0) texels.fill(0xFF000000);
    components.forEach((component, k) => {
        if (component >= 0) convertComponent(view, first + component * NUMBERS[type].size, stride, width, height, NUMBERS[type], size, little, rgba, k);
    });
    return rgba;
}

/** The same for a volume, slice after slice. */
export function decodeVolume(
    mem: Uint8Array, address: number, width: number, height: number, depth: number, format: number, type: number, store: PixelStore, slices: SliceStore,
): Uint8Array {
    const { start, stride } = sliceLayout(width, height, depth, format, type, store, slices), slice = width * height * 4, rgba = new Uint8Array(slice * depth);
    for (let z = 0; z < depth; z++) rgba.set(decodePixels(mem, address + start + z * stride, width, height, format, type, store), z * slice);
    return rgba;
}

function unpackNumbers(
    view: DataView, first: number, stride: number, width: number, height: number, { size, bits, shifts }: PackedType, components: readonly number[],
    little: boolean, texels: Uint32Array,
): void {
    // For each component of a texel its bits in a pixel and what their values are at its place. A missing one has no bits.
    const masks = components.map(component => component < 0 ? 0 : (1 << bits[component]) - 1), from = components.map(component => shifts[component] ?? 0);
    const [red, green, blue, alpha] = masks.map((mask, k) =>
        Uint32Array.from({ length: mask + 1 }, (_, value) => (mask ? Math.round(value * 255 / mask) : k === 3 ? 255 : 0) << k * 8));
    const [redMask, greenMask, blueMask, alphaMask] = masks, [redShift, greenShift, blueShift, alphaShift] = from;
    for (let y = 0, to = 0; y < height; y++) {
        for (let x = 0, at = first + y * stride; x < width; x++, at += size) {
            const pixel = size === 2 ? view.getUint16(at, little) : size === 4 ? view.getUint32(at, little) : view.getUint8(at);
            texels[to++] = red[pixel >>> redShift & redMask]! | green[pixel >>> greenShift & greenMask]!
                | blue[pixel >>> blueShift & blueMask]! | alpha[pixel >>> alphaShift & alphaMask]!;
        }
    }
}

function convertComponent(
    view: DataView, first: number, stride: number, width: number, height: number, { read }: NumberType, size: number,
    little: boolean, rgba: Uint8Array, k: number,
): void {
    // It rounds, and keeps values from 0 to 255.
    const texels = new Uint8ClampedArray(rgba.buffer);
    for (let y = 0, to = k; y < height; y++) {
        for (let x = 0, at = first + y * stride; x < width; x++, at += size, to += 4) texels[to] = read(view, at, little);
    }
}

/** Writes texels to where `pixelLayout` says, which the caller has validated. Bytes between the rows stay as they are. */
export function encodePixels(
    rgba: Uint8Array, mem: Uint8Array, address: number, width: number, height: number, format: number, type: number, store: PixelStore,
): void {
    const { start, stride } = pixelLayout(width, height, format, type, store), first = address + start;
    if (isBytes(type, store.swapBytes) && format === GL_RGBA) {
        const row = width * 4;
        for (let y = 0; y < height; y++) mem.set(rgba.subarray(y * row, (y + 1) * row), first + y * stride);
        return;
    }
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const count = componentCount(format), size = pixelSize(format, type), sources = Array.from({ length: count }, (_, i) => FORMATS[format].indexOf(i));
    const isLuminance = format === GL_LUMINANCE || format === GL_LUMINANCE_ALPHA, whole = PACKED[type], number = NUMBERS[type], little = !store.swapBytes;
    for (let y = 0, from = 0; y < height; y++) {
        for (let x = 0, at = first + y * stride; x < width; x++, at += size, from += 4) {
            let pixel = 0;
            for (let i = 0; i < count; i++) {
                const value = isLuminance && i === 0 ? Math.min(255, rgba[from]! + rgba[from + 1]! + rgba[from + 2]!) : rgba[from + sources[i]]!;
                if (whole) pixel |= Math.round(value * ((1 << whole.bits[i]) - 1) / 255) << whole.shifts[i];
                else number.write(view, at + i * number.size, value, little);
            }
            if (!whole) continue;
            if (size === 2) view.setUint16(at, pixel, little);
            else if (size === 4) view.setUint32(at, pixel, little);
            else view.setUint8(at, pixel);
        }
    }
}
