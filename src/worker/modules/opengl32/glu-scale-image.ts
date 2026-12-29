/**
 * gluScaleImage. GLU counts in 16 bits for a component, whatever the types of both images are, and that decides how its
 * numbers are rounded.
 */

import { isValidAddress } from "../../core/memory/address-guard";
import {
    GL_ALPHA, GL_BGR, GL_BGRA, GL_BLUE, GL_BYTE, GL_COLOR_INDEX, GL_DEPTH_COMPONENT, GL_FLOAT, GL_GREEN, GL_INT, GL_LUMINANCE, GL_LUMINANCE_ALPHA, GL_RED, GL_RGB, GL_RGBA, GL_SHORT,
    GL_STENCIL_INDEX, GL_UNSIGNED_BYTE, GL_UNSIGNED_INT, GL_UNSIGNED_SHORT,
} from "./constants";
import { packStore, unpackStore, type PixelStore } from "./client-pixels";
import type { OpenGLContext } from "./context";
import { stubWarn } from "./state";

export const GLU_INVALID_ENUM = 100900, GLU_INVALID_VALUE = 100901;

const COMPONENTS: Readonly<Record<number, number>> = {
    [GL_COLOR_INDEX]: 1, [GL_STENCIL_INDEX]: 1, [GL_DEPTH_COMPONENT]: 1, [GL_RED]: 1, [GL_GREEN]: 1, [GL_BLUE]: 1, [GL_ALPHA]: 1, [GL_LUMINANCE]: 1,
    [GL_LUMINANCE_ALPHA]: 2, [GL_RGB]: 3, [GL_BGR]: 3, [GL_RGBA]: 4, [GL_BGRA]: 4,
};

/** The largest number of 16 bits, which stands for a full component. */
const FULL = 0xFFFF;

interface ComponentType {
    readonly size: number;
    /** To the range from 0 to FULL, and from it. */
    read(view: DataView, at: number, little: boolean): number;
    write(view: DataView, at: number, value: number, little: boolean): void;
}
const TYPES: Readonly<Record<number, ComponentType>> = {
    [GL_UNSIGNED_BYTE]: { size: 1, read: (view, at) => view.getUint8(at) * 0x101, write: (view, at, value) => view.setUint8(at, value >> 8) },
    [GL_BYTE]: { size: 1, read: (view, at) => view.getInt8(at) * FULL / 0x7F, write: (view, at, value) => view.setInt8(at, value >> 9) },
    [GL_UNSIGNED_SHORT]: { size: 2, read: (view, at, little) => view.getUint16(at, little), write: (view, at, value, little) => view.setUint16(at, value, little) },
    [GL_SHORT]: { size: 2, read: (view, at, little) => view.getInt16(at, little) * FULL / 0x7FFF, write: (view, at, value, little) => view.setInt16(at, value >> 1, little) },
    [GL_UNSIGNED_INT]: { size: 4, read: (view, at, little) => view.getUint32(at, little) >>> 16, write: (view, at, value, little) => view.setUint32(at, value * 0x10001, little) },
    [GL_INT]: { size: 4, read: (view, at, little) => view.getInt32(at, little) / 0x8000, write: (view, at, value, little) => view.setInt32(at, value * 0x10001 / 2, little) },
    [GL_FLOAT]: { size: 4, read: (view, at, little) => view.getFloat32(at, little) * FULL, write: (view, at, value, little) => view.setFloat32(at, value / FULL, little) },
};

/** The old pixels that a new one is the average of, and the part that each has in it. */
interface Span { readonly from: readonly number[]; readonly parts: readonly number[] }

/** A new pixel covers its place in the old image, but not less than one old pixel. What lies outside of the image is its other end. */
function spans(oldSize: number, newSize: number): Span[] {
    const step = oldSize / newSize, width = Math.max(1, step);
    return Array.from({ length: newSize }, (_, i) => {
        const low = (i + 0.5) * step - width / 2, high = low + width, from: number[] = [], parts: number[] = [];
        for (let at = Math.floor(low); at < high; at++) {
            from.push((at + oldSize) % oldSize);
            parts.push((Math.min(high, at + 1) - Math.max(low, at)) / width);
        }
        return { from, parts };
    });
}

interface ImagePlace { readonly first: number; readonly stride: number; readonly type: ComponentType; readonly little: boolean }

function placeOf(address: number, width: number, height: number, components: number, type: ComponentType, store: PixelStore, mem: Uint8Array, access: "r" | "rw"): ImagePlace | null {
    const pixel = components * type.size, stride = Math.ceil((store.rowLength || width) * pixel / store.alignment) * store.alignment;
    const first = address + store.skipRows * stride + store.skipPixels * pixel;
    return address && isValidAddress(mem, first, (height - 1) * stride + width * pixel, access) ? { first, stride, type, little: !store.swapBytes } : null;
}

/** The arguments of gluScaleImage; the answer is 0 or an error of GLU. */
export function scaleImage(ctx: OpenGLContext, args: readonly number[]): number {
    const format = args[0] >>> 0, [oldWidth, oldHeight, newWidth, newHeight] = [args[1] | 0, args[2] | 0, args[5] | 0, args[6] | 0];
    const oldType = TYPES[args[3] >>> 0], newType = TYPES[args[7] >>> 0], components = COMPONENTS[format];
    if (oldWidth < 0 || oldHeight < 0 || newWidth < 0 || newHeight < 0) return GLU_INVALID_VALUE;
    if (!oldWidth || !oldHeight || !newWidth || !newHeight) return 0;
    if (!components || !oldType || !newType) return GLU_INVALID_ENUM;
    // An index is a number and no part of a full component.
    if ((format === GL_COLOR_INDEX || format === GL_STENCIL_INDEX) && oldType !== newType) return stubWarn("gluScaleImage of indices to another type");

    const mem = ctx.process.getCurrentMemory(), view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const from = placeOf(args[4] >>> 0, oldWidth, oldHeight, components, oldType, unpackStore(ctx), mem, "r");
    const to = placeOf(args[8] >>> 0, newWidth, newHeight, components, newType, packStore(ctx), mem, "rw");
    if (!from || !to) return 0;

    const image = new Float64Array(oldWidth * oldHeight * components);
    for (let y = 0, i = 0; y < oldHeight; y++) {
        for (let at = from.first + y * from.stride, end = at + oldWidth * components * oldType.size; at < end; at += oldType.size) {
            const value = oldType.read(view, at, from.little);
            image[i++] = value > 0 ? Math.floor(Math.min(FULL, value)) : 0;
        }
    }
    const columns = spans(oldWidth, newWidth), values = oldWidth * components, row = new Float64Array(values);
    spans(oldHeight, newHeight).forEach((lines, y) => {
        row.fill(0);
        lines.from.forEach((line, k) => { for (let i = 0, at = line * values; i < values; i++, at++) row[i] += image[at] * lines.parts[k]; });
        let at = to.first + y * to.stride;
        for (const { from: pixels, parts } of columns) for (let c = 0; c < components; c++, at += newType.size) {
            let sum = 0;
            for (let k = 0; k < pixels.length; k++) sum += row[pixels[k] * components + c] * parts[k];
            newType.write(view, at, Math.min(FULL, Math.floor(sum + 0.5)), to.little);
        }
    });
    return 0;
}
