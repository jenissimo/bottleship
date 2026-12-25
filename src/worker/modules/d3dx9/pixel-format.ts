/**
 * The uncompressed D3DFORMATs as data: where each channel sits and what its bits mean.
 *
 * D3DX converts between any two formats by way of float RGBA, so one table with one decoder
 * and one encoder covers every pair. Pixels stay floats in between: a 16-bit or float format
 * must not lose precision on a detour through eight bits.
 */

import {
    D3DFMT_A16B16G16R16, D3DFMT_A16B16G16R16F, D3DFMT_A1R5G5B5, D3DFMT_A2B10G10R10, D3DFMT_A2R10G10B10,
    D3DFMT_A2W10V10U10, D3DFMT_A32B32G32R32F, D3DFMT_A4L4, D3DFMT_A4R4G4B4, D3DFMT_A8, D3DFMT_A8B8G8R8,
    D3DFMT_A8L8, D3DFMT_A8P8, D3DFMT_A8R3G3B2, D3DFMT_A8R8G8B8, D3DFMT_CxV8U8, D3DFMT_G16R16, D3DFMT_G16R16F,
    D3DFMT_G32R32F, D3DFMT_L16, D3DFMT_L6V5U5, D3DFMT_L8, D3DFMT_P8, D3DFMT_Q16W16V16U16, D3DFMT_Q8W8V8U8,
    D3DFMT_R16F, D3DFMT_R32F, D3DFMT_R3G3B2, D3DFMT_R5G6B5, D3DFMT_R8G8B8, D3DFMT_V16U16, D3DFMT_V8U8,
    D3DFMT_X1R5G5B5, D3DFMT_X4R4G4B4, D3DFMT_X8B8G8R8, D3DFMT_X8L8V8U8, D3DFMT_X8R8G8B8,
    float16BitsToFloat32, float32ToFloat16Bits,
} from '../../backends/webgpu/shared/texture-formats';

export type ChannelKind = 'unorm' | 'snorm' | 'float';

export interface Channel {
    /** Bit position of the lowest bit, counted from the first byte of the pixel. */
    shift: number;
    bits: number;
    kind: ChannelKind;
}

export interface PixelFormat {
    bytes: number;
    /** R, G, B, A. A channel the format does not have is null. */
    channels: readonly (Channel | null)[];
    /** One grey channel read into, and mixed from, all three colours. */
    luminance?: Channel;
    /** An index into a 256-entry PALETTEENTRY table. */
    index?: Channel;
    /** CxV8U8 stores two components of a unit vector; the third is computed. */
    computedBlue?: boolean;
}

type Bits = readonly [shift: number, bits: number] | null;

const channel = (bits: Bits, kind: ChannelKind): Channel | null =>
    bits && { shift: bits[0], bits: bits[1], kind };

function rgba(bytes: number, kind: ChannelKind, r: Bits, g: Bits, b: Bits, a: Bits, alphaKind = kind): PixelFormat {
    return { bytes, channels: [channel(r, kind), channel(g, kind), channel(b, kind), channel(a, alphaKind)] };
}

function grey(bytes: number, l: Bits, a: Bits): PixelFormat {
    return { bytes, channels: [null, null, null, channel(a, 'unorm')], luminance: channel(l, 'unorm')! };
}

// @transient(constant table, identical in every session)
const PIXEL_FORMATS: ReadonlyMap<number, PixelFormat> = new Map([
    [D3DFMT_R8G8B8, rgba(3, 'unorm', [16, 8], [8, 8], [0, 8], null)],
    [D3DFMT_A8R8G8B8, rgba(4, 'unorm', [16, 8], [8, 8], [0, 8], [24, 8])],
    [D3DFMT_X8R8G8B8, rgba(4, 'unorm', [16, 8], [8, 8], [0, 8], null)],
    [D3DFMT_R5G6B5, rgba(2, 'unorm', [11, 5], [5, 6], [0, 5], null)],
    [D3DFMT_X1R5G5B5, rgba(2, 'unorm', [10, 5], [5, 5], [0, 5], null)],
    [D3DFMT_A1R5G5B5, rgba(2, 'unorm', [10, 5], [5, 5], [0, 5], [15, 1])],
    [D3DFMT_A4R4G4B4, rgba(2, 'unorm', [8, 4], [4, 4], [0, 4], [12, 4])],
    [D3DFMT_X4R4G4B4, rgba(2, 'unorm', [8, 4], [4, 4], [0, 4], null)],
    [D3DFMT_R3G3B2, rgba(1, 'unorm', [5, 3], [2, 3], [0, 2], null)],
    [D3DFMT_A8R3G3B2, rgba(2, 'unorm', [5, 3], [2, 3], [0, 2], [8, 8])],
    [D3DFMT_A8, rgba(1, 'unorm', null, null, null, [0, 8])],
    [D3DFMT_A2B10G10R10, rgba(4, 'unorm', [0, 10], [10, 10], [20, 10], [30, 2])],
    [D3DFMT_A2R10G10B10, rgba(4, 'unorm', [20, 10], [10, 10], [0, 10], [30, 2])],
    [D3DFMT_A8B8G8R8, rgba(4, 'unorm', [0, 8], [8, 8], [16, 8], [24, 8])],
    [D3DFMT_X8B8G8R8, rgba(4, 'unorm', [0, 8], [8, 8], [16, 8], null)],
    [D3DFMT_G16R16, rgba(4, 'unorm', [0, 16], [16, 16], null, null)],
    [D3DFMT_A16B16G16R16, rgba(8, 'unorm', [0, 16], [16, 16], [32, 16], [48, 16])],
    [D3DFMT_A8P8, { ...rgba(2, 'unorm', null, null, null, [8, 8]), index: channel([0, 8], 'unorm')! }],
    [D3DFMT_P8, { ...rgba(1, 'unorm', null, null, null, null), index: channel([0, 8], 'unorm')! }],
    [D3DFMT_L8, grey(1, [0, 8], null)],
    [D3DFMT_A8L8, grey(2, [0, 8], [8, 8])],
    [D3DFMT_A4L4, grey(1, [0, 4], [4, 4])],
    [D3DFMT_L16, grey(2, [0, 16], null)],
    [D3DFMT_V8U8, rgba(2, 'snorm', [0, 8], [8, 8], null, null)],
    // The two mixed formats carry their luminance in the alpha channel, unsigned.
    [D3DFMT_L6V5U5, rgba(2, 'snorm', [0, 5], [5, 5], null, [10, 6], 'unorm')],
    [D3DFMT_X8L8V8U8, rgba(4, 'snorm', [0, 8], [8, 8], null, [16, 8], 'unorm')],
    [D3DFMT_Q8W8V8U8, rgba(4, 'snorm', [0, 8], [8, 8], [16, 8], [24, 8])],
    [D3DFMT_V16U16, rgba(4, 'snorm', [0, 16], [16, 16], null, null)],
    [D3DFMT_A2W10V10U10, rgba(4, 'snorm', [0, 10], [10, 10], [20, 10], [30, 2], 'unorm')],
    [D3DFMT_Q16W16V16U16, rgba(8, 'snorm', [0, 16], [16, 16], [32, 16], [48, 16])],
    [D3DFMT_CxV8U8, { ...rgba(2, 'snorm', [0, 8], [8, 8], null, null), computedBlue: true }],
    [D3DFMT_R16F, rgba(2, 'float', [0, 16], null, null, null)],
    [D3DFMT_G16R16F, rgba(4, 'float', [0, 16], [16, 16], null, null)],
    [D3DFMT_A16B16G16R16F, rgba(8, 'float', [0, 16], [16, 16], [32, 16], [48, 16])],
    [D3DFMT_R32F, rgba(4, 'float', [0, 32], null, null, null)],
    [D3DFMT_G32R32F, rgba(8, 'float', [0, 32], [32, 32], null, null)],
    [D3DFMT_A32B32G32R32F, rgba(16, 'float', [0, 32], [32, 32], [64, 32], [96, 32])],
]);

export function pixelFormatOf(format: number): PixelFormat | undefined {
    return PIXEL_FORMATS.get(format >>> 0);
}

/** Mask of a channel within the pixel, for formats of up to 32 bits. */
export function channelMask(c: Channel | null | undefined): number {
    return c ? (((2 ** c.bits - 1) << c.shift) >>> 0) : 0;
}

/** The range a decoded value of this format covers, for the colours and for alpha. */
export function formatRange(format: PixelFormat | undefined): [color: ChannelKind, alpha: ChannelKind] {
    if (!format) return ['unorm', 'unorm'];
    const color = format.channels[0]?.kind ?? 'unorm';
    return [color, format.channels[3]?.kind ?? color];
}

// @transient(scratch for one float's bits, written before every read)
const bitsBuffer = new ArrayBuffer(4);
// @transient(view of the scratch above)
const bitsU32 = new Uint32Array(bitsBuffer);
// @transient(view of the scratch above)
const bitsF32 = new Float32Array(bitsBuffer);

function toFloat(c: Channel, raw: number): number {
    if (c.kind === 'unorm') return raw / (2 ** c.bits - 1);
    if (c.kind === 'snorm') {
        const signed = (raw << (32 - c.bits)) >> (32 - c.bits);
        return Math.max(-1, signed / (2 ** (c.bits - 1) - 1));
    }
    if (c.bits === 16) return float16BitsToFloat32(raw);
    bitsU32[0] = raw;
    return bitsF32[0]!;
}

/** D3DX adds a half and cuts toward zero, so -1 becomes -126 in eight bits; NaN counts as 1. */
function toBits(c: Channel, value: number): number {
    if (c.kind === 'float') {
        if (c.bits === 16) return float32ToFloat16Bits(value);
        bitsF32[0] = value;
        return bitsU32[0]!;
    }
    const low = c.kind === 'snorm' ? -1 : 0;
    const max = c.kind === 'snorm' ? 2 ** (c.bits - 1) - 1 : 2 ** c.bits - 1;
    const clamped = value >= 1 || value !== value ? 1 : value <= low ? low : value;
    const rounded = Math.fround(Math.fround(Math.fround(clamped) * max) + 0.5) | 0;
    return rounded & (2 ** c.bits - 1);
}

function decodeChannel(
    c: Channel, stride: number, src: Uint8Array, offset: number, count: number, out: Float32Array, lane: number,
): void {
    const first = c.shift >> 3, sub = c.shift & 7;
    const size = (sub + c.bits + 7) >> 3;
    const mask = 2 ** c.bits - 1;
    for (let x = 0, at = offset + first, o = lane; x < count; x++, at += stride, o += 4) {
        let raw = src[at]!;
        for (let i = 1; i < size; i++) raw |= src[at + i]! << (8 * i);
        out[o] = toFloat(c, mask === 0xffffffff ? raw >>> 0 : (raw >>> sub) & mask);
    }
}

function encodeChannel(
    c: Channel, stride: number, dst: Uint8Array, offset: number, count: number, rgbaIn: Float32Array, lane: number,
): void {
    const first = c.shift >> 3, sub = c.shift & 7;
    const size = (sub + c.bits + 7) >> 3;
    for (let x = 0, at = offset + first, i = lane; x < count; x++, at += stride, i += 4) {
        const raw = toBits(c, rgbaIn[i]!) << sub;
        for (let b = 0; b < size; b++) dst[at + b]! |= (raw >>> (8 * b)) & 0xff;
    }
}

/**
 * Decode `count` pixels at `offset` into float RGBA. Channels the format lacks read as 1,
 * except the colours of A8, which read as 0. `palette` is 256 PALETTEENTRYs (R, G, B, A).
 */
export function decodePixels(
    format: PixelFormat, src: Uint8Array, offset: number, count: number, out: Float32Array, palette?: Uint8Array | null,
): void {
    const { channels, bytes } = format;
    const alphaOnly = channels[3] !== null && !channels[0] && !format.luminance && !format.index;
    for (let i = 0; i < count * 4; i += 4) {
        out[i] = out[i + 1] = out[i + 2] = alphaOnly ? 0 : 1;
        out[i + 3] = 1;
    }
    if (format.index) {
        for (let x = 0, at = offset + (format.index.shift >> 3), o = 0; x < count; x++, at += bytes, o += 4) {
            const entry = src[at]! * 4;
            for (let c = 0; c < 4; c++) out[o + c] = palette ? palette[entry + c]! / 255 : 0;
        }
    }
    if (format.luminance) {
        decodeChannel(format.luminance, bytes, src, offset, count, out, 0);
        for (let i = 0; i < count * 4; i += 4) out[i + 1] = out[i + 2] = out[i]!;
    }
    for (let lane = 0; lane < 4; lane++) {
        const c = channels[lane];
        if (c) decodeChannel(c, bytes, src, offset, count, out, lane);
    }
    if (format.computedBlue) {
        for (let i = 0; i < count * 4; i += 4) {
            out[i + 2] = Math.sqrt(Math.max(0, 1 - out[i]! * out[i]! - out[i + 1]! * out[i + 1]!));
        }
    }
}

const clamp01 = (v: number): number => (v >= 1 || v !== v ? 1 : v <= 0 ? 0 : v);

/** Encode `count` float RGBA pixels. Bits that belong to no channel become 0. */
export function encodePixels(format: PixelFormat, rgbaIn: Float32Array, count: number, dst: Uint8Array, offset: number): void {
    dst.fill(0, offset, offset + count * format.bytes);
    if (format.luminance) {
        const l = new Float32Array(count * 4);
        for (let i = 0; i < count * 4; i += 4) {
            l[i] = 0.2125 * clamp01(rgbaIn[i]!) + 0.7154 * clamp01(rgbaIn[i + 1]!) + 0.0721 * clamp01(rgbaIn[i + 2]!);
        }
        encodeChannel(format.luminance, format.bytes, dst, offset, count, l, 0);
    }
    for (let lane = 0; lane < 4; lane++) {
        const c = format.channels[lane];
        if (c) encodeChannel(c, format.bytes, dst, offset, count, rgbaIn, lane);
    }
}
