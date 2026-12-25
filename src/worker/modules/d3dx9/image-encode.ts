/**
 * Writes the picture files D3DXSaveSurfaceToFile and D3DXSaveTextureToFile produce.
 *
 * A DDS keeps the surface's own format. Every other container takes the nearest layout it can
 * hold, chosen the way D3DX does: alpha survives where the container has it, and a source with
 * more than eight bits a channel stays above eight in PNG, HDR and PFM.
 */

import { crc32 } from '@bottleship/formats/wgb/zip-build';
import { isDxtFormat } from '../../backends/webgpu/shared/dxt';
import {
    D3DFMT_A16B16G16R16, D3DFMT_A2B10G10R10, D3DFMT_A2R10G10B10, D3DFMT_A2W10V10U10, D3DFMT_A32B32G32R32F, D3DFMT_A8,
    D3DFMT_A8B8G8R8, D3DFMT_A8R8G8B8, D3DFMT_G16R16, D3DFMT_L16, D3DFMT_Q16W16V16U16, D3DFMT_R5G6B5, D3DFMT_R8G8B8,
    D3DFMT_X1R5G5B5, D3DFMT_X8R8G8B8, getD3DTextureLayout, isBlockCompressedFormat, isD3DFloatFormat,
} from '../../backends/webgpu/shared/texture-formats';
import { ImageFileFormat } from './image-decode';
import { canRead, copyPixels, D3DX_FILTER_NONE, rectHeight, rectWidth, type PixelSource } from './pixel-copy';
import { channelMask, formatRange, pixelFormatOf } from './pixel-format';

/** Pixels in one format, rows without padding. */
interface Packed { width: number; height: number; pitch: number; bytes: Uint8Array }

function repack(src: PixelSource, format: number): Packed {
    const width = rectWidth(src.rect), height = rectHeight(src.rect);
    const layout = getD3DTextureLayout(format, width, height);
    const bytes = new Uint8Array(layout.bytes);
    copyPixels(
        { format, bytes, pitch: layout.pitch, width, height, rect: { left: 0, top: 0, right: width, bottom: height } },
        src, D3DX_FILTER_NONE, 0,
    );
    return { width, height, pitch: layout.pitch, bytes };
}

function hasAlpha(format: number): boolean {
    const known = pixelFormatOf(format);
    if (!known) return isDxtFormat(format);
    return !!known.channels[3] || !!known.index;
}

function isDeep(format: number): boolean {
    return isD3DFloatFormat(format) || format === D3DFMT_A16B16G16R16 || format === D3DFMT_G16R16
        || format === D3DFMT_L16 || format === D3DFMT_A2R10G10B10 || format === D3DFMT_A2B10G10R10;
}

function concat(...parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}

const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));

/** BMP rows run bottom-up. DIB is the same file: D3DX writes the BITMAPFILEHEADER for both. */
function encodeBmp(src: PixelSource): Uint8Array {
    const kept = [D3DFMT_R8G8B8, D3DFMT_R5G6B5, D3DFMT_X1R5G5B5, D3DFMT_X8R8G8B8].includes(src.format);
    const format = kept ? src.format : hasAlpha(src.format) ? D3DFMT_A8R8G8B8 : D3DFMT_X8R8G8B8;
    const { width, height, pitch, bytes } = repack(src, format);
    const pixel = pixelFormatOf(format)!;
    const masks = format === D3DFMT_R5G6B5 ? [0, 1, 2].map((c) => channelMask(pixel.channels[c])) : [];
    const stride = (pitch + 3) & ~3;
    const dataAt = 54 + masks.length * 4;
    const out = new Uint8Array(dataAt + stride * height);
    const view = new DataView(out.buffer);
    out.set(ascii('BM'));
    view.setUint32(2, out.length, true);
    view.setUint32(10, dataAt, true);
    view.setUint32(14, 40, true);
    view.setInt32(18, width, true);
    view.setInt32(22, height, true);
    view.setUint16(26, 1, true);
    view.setUint16(28, pixel.bytes * 8, true);
    view.setUint32(30, masks.length ? 3 : 0, true);     // BI_BITFIELDS : BI_RGB
    view.setUint32(34, stride * height, true);
    masks.forEach((mask, i) => view.setUint32(54 + i * 4, mask, true));
    for (let y = 0; y < height; y++) {
        out.set(bytes.subarray(y * pitch, (y + 1) * pitch), dataAt + (height - 1 - y) * stride);
    }
    return out;
}

function encodeTga(src: PixelSource): Uint8Array {
    const alpha = hasAlpha(src.format);
    const { width, height, bytes } = repack(src, alpha ? D3DFMT_A8R8G8B8 : D3DFMT_R8G8B8);
    const TRUE_COLOR = 2, TOP_DOWN = 0x20;
    const header = new Uint8Array(18);
    header.set([0, 0, TRUE_COLOR]);
    header.set([width & 0xff, width >> 8, height & 0xff, height >> 8, alpha ? 32 : 24, TOP_DOWN | (alpha ? 8 : 0)], 12);
    return concat(header, bytes);
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
    const body = concat(ascii(type), data);
    const out = new Uint8Array(body.length + 8);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(body, 4);
    view.setUint32(4 + body.length, crc32(body));
    return out;
}

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
    const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** RGB(A) samples as PNG and PPM want them: red first, and 16-bit ones with the high byte first. */
function networkSamples(src: PixelSource, channels: 3 | 4, deep: boolean): Packed {
    const wide = repack(src, deep ? D3DFMT_A16B16G16R16 : D3DFMT_A8B8G8R8);
    const size = deep ? 2 : 1;
    const pitch = wide.width * channels * size;
    const bytes = new Uint8Array(pitch * wide.height);
    for (let i = 0, at = 0; i < wide.width * wide.height; i++) {
        for (let c = 0; c < channels; c++) {
            const from = (i * 4 + c) * size;
            if (deep) bytes[at++] = wide.bytes[from + 1]!;
            bytes[at++] = wide.bytes[from]!;
        }
    }
    return { width: wide.width, height: wide.height, pitch, bytes };
}

async function encodePng(src: PixelSource): Promise<Uint8Array> {
    const deep = isDeep(src.format);
    const alpha = deep || hasAlpha(src.format);
    const { width, height, pitch, bytes } = networkSamples(src, alpha ? 4 : 3, deep);
    const header = new Uint8Array(13);
    const view = new DataView(header.buffer);
    view.setUint32(0, width);
    view.setUint32(4, height);
    header.set([deep ? 16 : 8, alpha ? 6 : 2], 8);
    // Each row starts with its filter type; 0 stores the samples as they are.
    const rows = new Uint8Array((pitch + 1) * height);
    for (let y = 0; y < height; y++) rows.set(bytes.subarray(y * pitch, (y + 1) * pitch), y * (pitch + 1) + 1);
    return concat(
        Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
        pngChunk('IHDR', header), pngChunk('IDAT', await deflate(rows)), pngChunk('IEND', new Uint8Array(0)),
    );
}

async function encodeJpg(src: PixelSource): Promise<Uint8Array> {
    const { width, height, bytes } = repack(src, D3DFMT_A8B8G8R8);
    // JPEG has no alpha: the canvas would otherwise blend the picture onto black.
    for (let i = 3; i < bytes.length; i += 4) bytes[i] = 0xff;
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(bytes), width, height), 0, 0);
    return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.95 })).arrayBuffer());
}

function encodePpm(src: PixelSource): Uint8Array {
    const { width, height, bytes } = networkSamples(src, 3, false);
    return concat(ascii(`P6\n${width} ${height}\n255\n`), bytes);
}

function floatPixels(src: PixelSource): { width: number; height: number; pixels: Float32Array } {
    const { width, height, bytes } = repack(src, D3DFMT_A32B32G32R32F);
    return { width, height, pixels: new Float32Array(bytes.buffer) };
}

/** Portable float map: bottom-up rows, and a negative scale for little-endian numbers. */
function encodePfm(src: PixelSource): Uint8Array {
    const { width, height, pixels } = floatPixels(src);
    const samples = new Float32Array(width * height * 3);
    for (let y = 0, at = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const from = ((height - 1 - y) * width + x) * 4;
            for (let c = 0; c < 3; c++) samples[at++] = pixels[from + c]!;
        }
    }
    return concat(ascii(`PF\n${width} ${height}\n-1.000000\n`), new Uint8Array(samples.buffer));
}

/** Radiance picture: three mantissas and one shared exponent. Scanlines are stored without run lengths. */
function encodeHdr(src: PixelSource): Uint8Array {
    const { width, height, pixels } = floatPixels(src);
    const rgbe = new Uint8Array(width * height * 4);
    for (let i = 0; i < pixels.length; i += 4) {
        const color = [0, 1, 2].map((c) => Math.min(Math.max(pixels[i + c]! || 0, 0), 1e38));
        const top = Math.max(...color);
        if (top < 1e-32) continue;
        const exponent = Math.floor(Math.log2(top)) + 1;
        rgbe.set([...color.map((v) => Math.min(255, Math.floor(v * 2 ** (8 - exponent)))), exponent + 128], i);
    }
    return concat(ascii(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${height} +X ${width}\n`), rgbe);
}

/** What a DDS holds: `images` in file order, each face or volume with all of its levels. */
export interface DdsContents {
    format: number;
    width: number;
    height: number;
    /** 0 for anything but a volume. */
    depth: number;
    levels: number;
    cube: boolean;
    palette?: Uint8Array | null;
    images: readonly PixelSource[];
}

function ddsPixelFormat(format: number): number[] {
    const ALPHAPIXELS = 1, ALPHA_ONLY = 2, FOURCC = 4, INDEXED = 0x20, RGB = 0x40, LUMINANCE = 0x20000, BUMPLUMINANCE = 0x40000,
        BUMPDUDV = 0x80000;
    const known = pixelFormatOf(format);
    if (!known || isD3DFloatFormat(format) || known.computedBlue
        || format === D3DFMT_A16B16G16R16 || format === D3DFMT_Q16W16V16U16) return [32, FOURCC, format, 0, 0, 0, 0, 0];
    const bits = known.bytes * 8;
    const [r, g, b, a] = known.channels.map(channelMask) as [number, number, number, number];
    const alpha = a ? ALPHAPIXELS : 0;
    if (known.index) return [32, INDEXED | alpha, 0, bits, 0, 0, 0, a];
    if (known.luminance) return [32, LUMINANCE | alpha, 0, bits, channelMask(known.luminance), 0, 0, a];
    if (format === D3DFMT_A8) return [32, ALPHA_ONLY, 0, bits, 0, 0, 0, a];
    const [color, alphaRange] = formatRange(known);
    if (color === 'snorm' && a && alphaRange === 'unorm' && format !== D3DFMT_A2W10V10U10) {
        return [32, BUMPLUMINANCE, 0, bits, r, g, a, 0];
    }
    // D3DX has always written the 10-bit masks with red and blue exchanged, and reads them back the same way.
    const swapped = format === D3DFMT_A2R10G10B10 || format === D3DFMT_A2B10G10R10 || format === D3DFMT_A2W10V10U10;
    const signed = color === 'snorm' ? BUMPDUDV | (alphaRange === 'unorm' ? alpha : 0) : RGB | alpha;
    return [32, signed, 0, bits, swapped ? b : r, g, swapped ? r : b, a];
}

export function encodeDds(dds: DdsContents): Uint8Array {
    const CAPS = 1, HEIGHT = 2, WIDTH = 4, PIXELFORMAT = 0x1000, MIPMAPCOUNT = 0x20000, DEPTH = 0x800000;
    const CAPS_ALPHA = 2, CAPS_COMPLEX = 8, CAPS_PALETTE = 0x100, CAPS_TEXTURE = 0x1000, CAPS_MIPMAP = 0x400000;
    const CAPS2_CUBEMAP_ALL_FACES = 0xfe00, CAPS2_VOLUME = 0x200000;
    // Without a palette the indices mean nothing, so they are looked up as D3DX would and stored as colours.
    const indexed = !!pixelFormatOf(dds.format)?.index;
    const format = indexed && !dds.palette ? D3DFMT_A8R8G8B8 : dds.format;
    const pixelFormat = ddsPixelFormat(format);
    const mipped = dds.levels > 1;
    const words = new Uint32Array(32);
    words[0] = 0x20534444;      // 'DDS '
    words[1] = 124;
    words[2] = CAPS | HEIGHT | WIDTH | PIXELFORMAT | (mipped ? MIPMAPCOUNT : 0) | (dds.depth > 1 ? DEPTH : 0);
    words[3] = dds.height;
    words[4] = dds.width;
    words[6] = dds.depth > 1 ? dds.depth : 0;
    words[7] = mipped ? dds.levels : 0;
    words.set(pixelFormat, 19);
    words[27] = CAPS_TEXTURE | (pixelFormat[7] ? CAPS_ALPHA : 0) | (format === dds.format && indexed ? CAPS_PALETTE : 0)
        | (mipped ? CAPS_MIPMAP | CAPS_COMPLEX : 0) | (dds.cube ? CAPS_COMPLEX : 0);
    words[28] = (dds.cube ? CAPS2_CUBEMAP_ALL_FACES : 0) | (dds.depth > 0 ? CAPS2_VOLUME : 0);
    const parts: Uint8Array[] = [new Uint8Array(words.buffer)];
    if (format === dds.format && indexed) parts.push(dds.palette!);
    for (const image of dds.images) parts.push(repack(image, format).bytes);
    return concat(...parts);
}

/** True when `fileFormat` can hold a picture in `format`; the signed formats fit nowhere but in a DDS. */
export function canSaveAs(fileFormat: number, format: number): boolean {
    if (!canRead(format) || (isBlockCompressedFormat(format) && !isDxtFormat(format))) return false;
    return fileFormat === ImageFileFormat.Dds || formatRange(pixelFormatOf(format))[0] !== 'snorm';
}

/** One picture in any container but DDS. */
export function encodePicture(fileFormat: number, src: PixelSource): Uint8Array | Promise<Uint8Array> {
    switch (fileFormat) {
        case ImageFileFormat.Jpg: return encodeJpg(src);
        case ImageFileFormat.Tga: return encodeTga(src);
        case ImageFileFormat.Png: return encodePng(src);
        case ImageFileFormat.Ppm: return encodePpm(src);
        case ImageFileFormat.Hdr: return encodeHdr(src);
        case ImageFileFormat.Pfm: return encodePfm(src);
        default: return encodeBmp(src);
    }
}
