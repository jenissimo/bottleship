/**
 * Copy a rectangle of pixels between any two formats, with D3DX's filters and colour key.
 *
 * Works a row at a time in float RGBA, so a large picture never exists twice in memory. The
 * kernels are the ones the shipped library produces: positions are texel centres, and a kernel
 * that reaches over the edge wraps to the other side unless D3DX_FILTER_MIRROR says otherwise.
 */

import {
    blockCompressedBlockBytes, decodeD3DTextureToRgba8, isBlockCompressedFormat,
} from '../../backends/webgpu/shared/texture-formats';
import { D3DFMT_DXT2, D3DFMT_DXT4, isDxtFormat } from '../../backends/webgpu/shared/dxt';
import { encodeDxtStrip } from './dxt-encode';
import { decodePixels, encodePixels, formatRange, pixelFormatOf, type ChannelKind } from './pixel-format';

export const D3DX_DEFAULT = 0xffffffff;
export const D3DX_FILTER_NONE = 1;
export const D3DX_FILTER_POINT = 2;
export const D3DX_FILTER_LINEAR = 3;
export const D3DX_FILTER_TRIANGLE = 4;
export const D3DX_FILTER_BOX = 5;
export const D3DX_FILTER_MIRROR_U = 0x00010000;
export const D3DX_FILTER_MIRROR_V = 0x00020000;
export const D3DX_FILTER_DITHER = 0x00080000;
export const D3DX_FILTER_SRGB_IN = 0x00200000;
export const D3DX_FILTER_SRGB_OUT = 0x00400000;
const D3DX_FILTER_UNUSED_BITS = 0xff800000;

/** D3DX converts with a plain power, not with the piecewise sRGB curve. */
const GAMMA = 2.2;

export interface PixelRect { left: number; top: number; right: number; bottom: number }

export interface PixelSource {
    format: number;
    bytes: Uint8Array;
    /** Where texel (0, 0) of the picture `rect` is a part of lies in `bytes`. */
    offset: number;
    pitch: number;
    rect: PixelRect;
    /** 256 PALETTEENTRYs for the indexed formats. */
    palette?: Uint8Array | null;
}

export interface PixelTarget {
    format: number;
    bytes: Uint8Array;
    pitch: number;
    /** Extent of the whole surface at `bytes`. */
    width: number;
    height: number;
    rect: PixelRect;
}

/** The filter with D3DX_DEFAULT resolved, or null for a value the library refuses. */
export function resolveFilter(filter: number): number | null {
    if (filter >>> 0 === D3DX_DEFAULT) return D3DX_FILTER_TRIANGLE | D3DX_FILTER_DITHER;
    const kind = filter & 0xffff;
    if ((filter & D3DX_FILTER_UNUSED_BITS) !== 0 || kind < D3DX_FILTER_NONE || kind > D3DX_FILTER_BOX) return null;
    return filter;
}

export const rectWidth = (r: PixelRect): number => r.right - r.left;
export const rectHeight = (r: PixelRect): number => r.bottom - r.top;

export const canRead = (format: number): boolean => !!pixelFormatOf(format) || isBlockCompressedFormat(format);
/** The indexed formats are read only: nothing here searches a palette for the nearest entry. */
export const canWrite = (format: number): boolean =>
    isDxtFormat(format) || (!!pixelFormatOf(format) && !pixelFormatOf(format)!.index);

/** Bytes from one pixel, or from one block, to the next. */
export function texelBytes(format: number): number {
    return pixelFormatOf(format)?.bytes ?? blockCompressedBlockBytes(format);
}

type RowReader = (y: number, out: Float32Array) => void;

function compressedReader(src: PixelSource): RowReader {
    const { left, top, right, bottom } = src.rect;
    const width = right - left;
    const premultiplied = src.format === D3DFMT_DXT2 || src.format === D3DFMT_DXT4;
    let strip: Uint8Array | null = null;
    let stripRow = -1;
    return (y, out) => {
        const row = top + y;
        if (stripRow !== row >> 2) {
            stripRow = row >> 2;
            strip = decodeD3DTextureToRgba8(
                src.bytes, src.offset + stripRow * src.pitch, right, Math.min(4, bottom - stripRow * 4), src.format,
                { pitch: src.pitch },
            );
        }
        const from = ((row & 3) * right + left) * 4;
        for (let i = 0; i < width * 4; i++) out[i] = strip![from + i]! / 255;
        if (!premultiplied) return;
        for (let i = 0; i < width * 4; i += 4) {
            const a = out[i + 3]!;
            for (let c = 0; c < 3; c++) out[i + c] = a > 0 ? Math.min(1, out[i + c]! / a) : 0;
        }
    };
}

function rowReader(src: PixelSource): RowReader {
    const format = pixelFormatOf(src.format);
    if (!format) return compressedReader(src);
    const width = rectWidth(src.rect);
    const first = src.offset + src.rect.top * src.pitch + src.rect.left * format.bytes;
    return (y, out) => decodePixels(format, src.bytes, first + y * src.pitch, width, out, src.palette);
}

/**
 * Texels equal to the key become transparent black. The key is first cut down to what the source
 * format can hold, so 0x80 and 0x90 both match an 8 in four bits, and a channel the format does
 * not have never decides.
 */
function keyMatcher(format: number, colorKey: number): ((px: Float32Array, i: number) => boolean) | null {
    const source = pixelFormatOf(format);
    // The 32-bit library ignores the key for compressed sources.
    if (!colorKey || !source) return null;
    const key = Float32Array.of(
        ((colorKey >>> 16) & 0xff) / 255, ((colorKey >>> 8) & 0xff) / 255, (colorKey & 0xff) / 255, (colorKey >>> 24) / 255,
    );
    if (source.index) return (px, i) => key.every((v, lane) => px[i + lane] === v);
    convertRange(key, ['unorm', 'unorm'], formatRange(source));
    const bits = new Uint8Array(source.bytes);
    encodePixels(source, key, 1, bits, 0);
    const stored = new Float32Array(4);
    decodePixels(source, bits, 0, 1, stored);
    const lanes = [0, 1, 2, 3].filter((lane) => source.channels[lane] || (source.luminance && lane === 0));
    return (px, i) => lanes.every((lane) => px[i + lane] === stored[lane]);
}

/** Signed formats store -1..1 where unsigned ones store 0..1; D3DX maps one onto the other. */
function convertRange(px: Float32Array, from: [ChannelKind, ChannelKind], to: [ChannelKind, ChannelKind]): void {
    for (let part = 0; part < 2; part++) {
        const lanes = part === 0 ? [0, 1, 2] : [3];
        const expand = from[part] === 'unorm' && to[part] === 'snorm';
        const compress = from[part] === 'snorm' && to[part] === 'unorm';
        if (!expand && !compress) continue;
        for (const lane of lanes) {
            for (let i = lane; i < px.length; i += 4) px[i] = expand ? px[i]! * 2 - 1 : px[i]! * 0.5 + 0.5;
        }
    }
}

function applyPower(px: Float32Array, exponent: number): void {
    for (let i = 0; i < px.length; i += 4) {
        for (let c = 0; c < 3; c++) px[i + c] = Math.pow(Math.max(0, px[i + c]!), exponent);
    }
}

interface Tap { index: number; weight: number }

/** Integral of the unit triangle from -1 to t. */
const triangleArea = (t: number): number =>
    t <= -1 ? 0 : t <= 0 ? 0.5 * (t + 1) * (t + 1) : t < 1 ? 1 - 0.5 * (1 - t) * (1 - t) : 1;

/** For every destination position, the source positions it is mixed from. */
function axisTaps(srcSize: number, dstSize: number, kind: number, mirror: boolean): Tap[][] {
    const scale = srcSize / dstSize;
    const edge = (i: number): number => {
        if (!mirror) return ((i % srcSize) + srcSize) % srcSize;
        const period = ((i % (2 * srcSize)) + 2 * srcSize) % (2 * srcSize);
        return period < srcSize ? period : 2 * srcSize - 1 - period;
    };
    // A box over an exact half is the average of two texels, which linear sampling yields too.
    const linear = kind === D3DX_FILTER_LINEAR || (kind === D3DX_FILTER_BOX && srcSize === dstSize * 2);
    // Point sampling steps in 16.16 fixed point, which decides the ties when it scales up.
    const pointStep = Math.floor((srcSize * 0x10000) / dstSize);
    return Array.from({ length: dstSize }, (_, x) => {
        if (srcSize === dstSize) return [{ index: x, weight: 1 }];
        if (kind === D3DX_FILTER_POINT) return [{ index: Math.floor((x * pointStep) / 0x10000), weight: 1 }];
        if (linear) {
            const centre = (x + 0.5) * scale - 0.5;
            const i = Math.floor(centre), t = centre - i;
            return t === 0 ? [{ index: edge(i), weight: 1 }]
                : [{ index: edge(i), weight: 1 - t }, { index: edge(i + 1), weight: t }];
        }
        const from = x * scale - 0.5, to = from + scale;
        const taps: Tap[] = [];
        for (let i = Math.floor(from); i <= Math.ceil(to); i++) {
            const weight = (triangleArea(to - i) - triangleArea(from - i)) / scale;
            if (weight > 1e-9) taps.push({ index: edge(i), weight });
        }
        return taps;
    });
}

function resampleRow(src: Float32Array, taps: Tap[][], out: Float32Array): void {
    for (let x = 0, o = 0; x < taps.length; x++, o += 4) {
        let r = 0, g = 0, b = 0, a = 0;
        for (const { index, weight } of taps[x]!) {
            const i = index * 4;
            r += src[i]! * weight; g += src[i + 1]! * weight; b += src[i + 2]! * weight; a += src[i + 3]! * weight;
        }
        out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a;
    }
}

type RowWriter = { row(y: number, px: Float32Array): void; end(): void };

/** Compressed rows are gathered into strips of blocks; texels of a block outside the rectangle keep their colour. */
function compressedWriter(dst: PixelTarget): RowWriter {
    const { left, top, right, bottom } = dst.rect;
    const firstBlock = left >> 2, blocks = ((right + 3) >> 2) - firstBlock;
    const stripWidth = blocks * 4;
    const inset = left - firstBlock * 4;
    const strip = new Uint8Array(stripWidth * 4 * 4);
    let stripRow = -1;
    const offsetOf = (row: number): number => row * dst.pitch + firstBlock * blockCompressedBlockBytes(dst.format);
    const flush = (): void => {
        if (stripRow >= 0) encodeDxtStrip(dst.format, strip, stripWidth, dst.bytes, offsetOf(stripRow));
    };
    const partial = inset !== 0 || (right & 3) !== 0;
    return {
        row(y, px) {
            const row = top + y;
            if (stripRow !== row >> 2) {
                flush();
                stripRow = row >> 2;
                if (partial || stripRow * 4 < top || stripRow * 4 + 4 > bottom) {
                    strip.set(decodeD3DTextureToRgba8(
                        dst.bytes, offsetOf(stripRow), stripWidth, 4, dst.format, { pitch: dst.pitch },
                    ));
                }
            }
            const at = ((row & 3) * stripWidth + inset) * 4;
            for (let i = 0; i < px.length; i++) {
                const v = px[i]!;
                strip[at + i] = v >= 1 || v !== v ? 255 : v <= 0 ? 0 : (v * 255 + 0.5) | 0;
            }
        },
        end: flush,
    };
}

function rowWriter(dst: PixelTarget): RowWriter {
    const format = pixelFormatOf(dst.format);
    if (!format) return compressedWriter(dst);
    const first = dst.rect.top * dst.pitch + dst.rect.left * format.bytes;
    const width = rectWidth(dst.rect);
    return {
        row: (y, px) => encodePixels(format, px, width, dst.bytes, first + y * dst.pitch),
        end: () => {},
    };
}

/** Same format, same size, nothing to compute: move the bytes, which also keeps NaNs and unused bits. */
function copyRaw(dst: PixelTarget, src: PixelSource): boolean {
    let columns = rectWidth(dst.rect), rows = rectHeight(dst.rect);
    const bytes = texelBytes(dst.format);
    let from = src.offset, to = 0;
    if (isBlockCompressedFormat(dst.format)) {
        const aligned = (r: PixelRect): boolean => (r.left & 3) === 0 && (r.top & 3) === 0;
        const whole = (end: number, size: number): boolean => (end & 3) === 0 || end === size;
        if (!aligned(src.rect) || !aligned(dst.rect)
            || !whole(dst.rect.right, dst.width) || !whole(dst.rect.bottom, dst.height)) return false;
        columns = (columns + 3) >> 2;
        rows = (rows + 3) >> 2;
        from += (src.rect.top >> 2) * src.pitch + (src.rect.left >> 2) * bytes;
        to = (dst.rect.top >> 2) * dst.pitch + (dst.rect.left >> 2) * bytes;
    } else {
        from += src.rect.top * src.pitch + src.rect.left * bytes;
        to = dst.rect.top * dst.pitch + dst.rect.left * bytes;
    }
    for (let y = 0; y < rows; y++, from += src.pitch, to += dst.pitch) {
        dst.bytes.set(src.bytes.subarray(from, from + columns * bytes), to);
    }
    return true;
}

/**
 * Fill `dst.rect` from `src.rect`. Both rectangles are non-empty and inside their surfaces, and
 * `filter` has been through resolveFilter. Dithering is not applied. False when one of the two
 * formats has no conversion.
 */
export function copyPixels(dst: PixelTarget, src: PixelSource, filter: number, colorKey: number): boolean {
    const sw = rectWidth(src.rect), sh = rectHeight(src.rect);
    const dw = rectWidth(dst.rect), dh = rectHeight(dst.rect);
    const srgb = filter & (D3DX_FILTER_SRGB_IN | D3DX_FILTER_SRGB_OUT);
    const toLinear = srgb === D3DX_FILTER_SRGB_IN, toGamma = srgb === D3DX_FILTER_SRGB_OUT;
    const kind = filter & 0xffff;
    const matches = keyMatcher(src.format, colorKey);
    if (!canRead(src.format)) return false;
    if (src.format === dst.format && sw === dw && sh === dh && !matches && !toLinear && !toGamma && copyRaw(dst, src)) return true;
    if (!canWrite(dst.format)) return false;

    const read = rowReader(src);
    const write = rowWriter(dst);
    const from = formatRange(pixelFormatOf(src.format)), to = formatRange(pixelFormatOf(dst.format));
    const readConverted = (y: number, px: Float32Array): void => {
        read(y, px);
        if (matches) for (let i = 0; i < px.length; i += 4) if (matches(px, i)) px.fill(0, i, i + 4);
        convertRange(px, from, to);
        if (toLinear) applyPower(px, GAMMA);
    };
    const row = new Float32Array(sw * 4);
    const out = new Float32Array(dw * 4);
    const emit = (y: number): void => {
        if (toGamma) applyPower(out, 1 / GAMMA);
        write.row(y, out);
    };

    if (kind === D3DX_FILTER_NONE) {
        for (let y = 0; y < dh; y++) {
            out.fill(0);
            if (y < sh) {
                readConverted(y, row);
                out.set(row.subarray(0, Math.min(sw, dw) * 4));
            }
            emit(y);
        }
        write.end();
        return true;
    }

    const across = axisTaps(sw, dw, kind, (filter & D3DX_FILTER_MIRROR_U) !== 0);
    const down = axisTaps(sh, dh, kind, (filter & D3DX_FILTER_MIRROR_V) !== 0);
    const resampled = new Map<number, Float32Array>();
    const spare: Float32Array[] = [];
    for (let y = 0; y < dh; y++) {
        const taps = down[y]!;
        for (const [index, line] of resampled) {
            if (taps.some((t) => t.index === index)) continue;
            resampled.delete(index);
            spare.push(line);
        }
        out.fill(0);
        for (const { index, weight } of taps) {
            let line = resampled.get(index);
            if (!line) {
                line = spare.pop() ?? new Float32Array(dw * 4);
                readConverted(index, row);
                resampleRow(row, across, line);
                resampled.set(index, line);
            }
            for (let i = 0; i < out.length; i++) out[i]! += line[i]! * weight;
        }
        emit(y);
    }
    write.end();
    return true;
}
