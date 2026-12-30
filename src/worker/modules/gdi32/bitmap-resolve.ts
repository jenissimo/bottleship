/**
 * Resolve a GDI/user BITMAP handle to RGBA pixels for overlay painting.
 * Tries: stored pixels → live DC canvas → CreateDIBSection bitsPtr.
 *
 * Every exported entry unwraps its `mem` once (toPlainGuestMemory): callers hand us
 * v86's always-live Proxy, and the DIBSection readers below index it per pixel, which
 * that Proxy's get-trap makes ~140x slower than a typed array. The readers are pure —
 * they only fill a freshly allocated host buffer — so no plain view outlives a guest
 * re-entry or a WASM growth here.
 */

import { System } from '../../core/system';
import { SystemResourceProvider } from '../../core/resources/system-resource-provider';
import { asArrayBufferView } from '../../../dom-buffer';
import { toPlainGuestMemory } from '../../core/memory/guest-memory';
import { bitmapMemory } from './bitmap-memory';
import type { GDIContext } from './context';

export interface ResolvedBitmapRgba {
    data: Uint8ClampedArray;
    width: number;
    height: number;
}

/** Win32 static SS_BITMAP / SS_ICON image placement (user32 Static control). */
export type StaticImageLayoutMode = 'stretch' | 'center';

export interface StaticImageLayout {
    mode: StaticImageLayoutMode;
    /** Destination rect in canvas space. */
    x: number;
    y: number;
    w: number;
    h: number;
}

/** Pixels in guest memory, and how they are stored. */
export interface DibPixels {
    width?: number;
    height?: number;
    bitsPtr?: number;
    dibBpp?: number;
    dibStride?: number;
    dibTopDown?: boolean;
    dibPalette?: Uint32Array;
    /** BI_BITFIELDS red/green/blue masks; absent for BI_RGB. */
    dibMasks?: readonly number[];
    /** The upper byte of 32 bits is no alpha. */
    opaque?: boolean;
}

interface BitmapUserObj extends DibPixels {
    type: string;
    pixels?: Uint8Array | Uint8ClampedArray | null;
    isTopDown?: boolean;
    /** Conversion buffer of the last blit that read this bitmap (resolveDibSectionRectRgba, reuse). */
    rectScratch?: Uint8ClampedArray;
    loading?: boolean;
    compatibleBitmap?: boolean;
    compatibleEmpty?: boolean;
}

/** True when the JS RGBA shadow was filled by LoadImage/parseBMP (not a CreateDIBSection placeholder). */
export function bitmapPixelsPopulated(obj: BitmapUserObj): boolean {
    const w = obj.width ?? 0;
    const h = obj.height ?? 0;
    const p = obj.pixels;
    if (!p || w <= 0 || h <= 0 || p.length < w * h * 4) return false;
    const sample = Math.min(p.length, 4096);
    for (let i = 0; i < sample; i++) {
        if (p[i] !== 0) return true;
    }
    return false;
}

export function bitmapHasPixelSource(obj: BitmapUserObj): boolean {
    return bitmapPixelsPopulated(obj) || !!(obj.bitsPtr && obj.dibStride);
}

/**
 * A DIB's red/green/blue masks: BI_BITFIELDS as the caller gave them, otherwise BI_RGB's
 * fixed layout, which at 16 bpp is 5-5-5 (not the 5-6-5 a 16-bit display mode uses).
 */
export function dibColorMasks(bpp: number, masks?: readonly number[]): readonly [number, number, number] {
    if (masks && ((masks[0]! | masks[1]! | masks[2]!) !== 0)) return [masks[0]! >>> 0, masks[1]! >>> 0, masks[2]! >>> 0];
    return bpp === 16 ? [0x7c00, 0x03e0, 0x001f] : [0xff0000, 0x00ff00, 0x0000ff];
}

interface MaskChannel { shift: number; max: number }

function maskChannel(mask: number): MaskChannel {
    if (!mask) return { shift: 0, max: 0 };
    let shift = 0;
    while (!((mask >>> shift) & 1)) shift++;
    return { shift, max: mask >>> shift };
}

/** Decodes 16-bit DIB pixels into 8-bit channels for one mask layout. */
class Dib16Decoder {
    private readonly r: MaskChannel;
    private readonly g: MaskChannel;
    private readonly b: MaskChannel;
    constructor(private readonly masks: readonly [number, number, number]) {
        this.r = maskChannel(masks[0]);
        this.g = maskChannel(masks[1]);
        this.b = maskChannel(masks[2]);
    }
    private static scale(v: number, mask: number, c: MaskChannel): number {
        return c.max ? Math.round(((v & mask) >>> c.shift) * 255 / c.max) : 0;
    }
    write(v: number, out: Uint8ClampedArray, di: number): void {
        out[di] = Dib16Decoder.scale(v, this.masks[0], this.r);
        out[di + 1] = Dib16Decoder.scale(v, this.masks[1], this.g);
        out[di + 2] = Dib16Decoder.scale(v, this.masks[2], this.b);
        out[di + 3] = 255;
    }
}

function unwrapBitmapObj(hBitmap: number): BitmapUserObj | null {
    const rp = SystemResourceProvider.getInstance();
    const raw = rp.getUserObject(hBitmap) ?? rp.getGdiObject(hBitmap);
    if (!raw) return null;
    if (raw.type === 'BITMAP') return raw as BitmapUserObj;
    if (raw.data?.type === 'BITMAP') return raw.data as BitmapUserObj;
    return null;
}

function pixelsValid(obj: BitmapUserObj): boolean {
    return bitmapPixelsPopulated(obj);
}

/** Read 32bpp BGRA from guest DIBSection bits into RGBA.
 *  rawAlpha=false coerces the DIB reserved byte to opaque (normal painting);
 *  rawAlpha=true returns it as-is (XP+ alpha-cursor detection). */
function readDibSectionRgba(
    mem: Uint8Array,
    bitsPtr: number,
    w: number,
    h: number,
    dibStride: number,
    dibTopDown: boolean,
    rawAlpha = false,
): Uint8ClampedArray | null {
    if (!bitsPtr || w <= 0 || h <= 0 || dibStride <= 0) return null;
    const out = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
        const srcY = dibTopDown ? y : (h - 1 - y);
        let srcOff = bitsPtr + srcY * dibStride;
        const dstOff = y * w * 4;
        for (let x = 0; x < w; x++) {
            const di = dstOff + x * 4;
            out[di] = mem[srcOff + 2];
            out[di + 1] = mem[srcOff + 1];
            out[di + 2] = mem[srcOff];
            out[di + 3] = rawAlpha ? mem[srcOff + 3] : (mem[srcOff + 3] || 255);
            srcOff += 4;
        }
    }
    return out;
}

// @transient(lookup tables derived from a mask layout / a colour table; rebuilt on demand)
const dib16Luts = new Map<string, Uint32Array>();
// @transient(scratch for the 8 bpp colour table in canvas byte order)
const dib8Lut = new Uint32Array(256);

/** 16 bpp pixel value -> canvas RGBA word (little-endian R,G,B,A), for one mask layout. */
function dib16Lut(masks: readonly [number, number, number]): Uint32Array {
    const key = masks.join(',');
    let lut = dib16Luts.get(key);
    if (!lut) {
        const decoder = new Dib16Decoder(masks);
        const px = new Uint8ClampedArray(4);
        lut = new Uint32Array(65536);
        for (let v = 0; v < 65536; v++) {
            decoder.write(v, px, 0);
            lut[v] = (0xff000000 | (px[2]! << 16) | (px[1]! << 8) | px[0]!) >>> 0;
        }
        if (dib16Luts.size >= 4) dib16Luts.clear();
        dib16Luts.set(key, lut);
    }
    return lut;
}

/**
 * The 32, 16 and 8 bpp rectangle conversions a whole word at a time: one store per pixel
 * instead of four, and for 32 bpp one load. Same pixels as the byte loops below, which
 * stay for the other depths and for an output buffer that is not word-aligned. Needs a
 * little-endian host, which every WebAssembly target is.
 */
function convertDibRectFast(
    obj: DibPixels, mem: Uint8Array, out: Uint8ClampedArray, outW: number,
    x: number, y: number, w: number, h: number, bw: number, bh: number, bpp: number,
): boolean {
    if (bpp !== 32 && bpp !== 16 && bpp !== 8) return false;
    if ((out.byteOffset & 3) !== 0) return false;
    if (obj.bitsPtr! + obj.dibStride! * bh > mem.length) return false;
    const out32 = new Uint32Array(out.buffer, out.byteOffset, outW * (h - 1) + w);
    // Rows start `outW` apart: the output may be wider than the rect (see `into`).
    const skip = outW - w;
    const rowOf = (row: number) => obj.bitsPtr! + (obj.dibTopDown ? y + row : bh - 1 - (y + row)) * obj.dibStride!;
    if (bpp === 32) {
        const least = obj.opaque ? 255 : 0;
        const aligned = ((mem.byteOffset + obj.bitsPtr! + x * 4) & 3) === 0 && (obj.dibStride! & 3) === 0;
        const mem32 = aligned ? new Uint32Array(mem.buffer, mem.byteOffset, Math.floor(mem.byteLength / 4)) : null;
        for (let row = 0, di = 0; row < h; row++, di += skip) {
            if (mem32) {
                let si = (rowOf(row) + x * 4) / 4;
                for (let c = 0; c < w; c++, si++, di++) {
                    const v = mem32[si]!;
                    const rgb = (v & 0x0000ff00) | ((v & 0xff) << 16) | ((v >>> 16) & 0xff);
                    out32[di] = (((v >>> 24 | least) || 255) << 24 | rgb) >>> 0;
                }
            } else {
                let so = rowOf(row) + x * 4;
                for (let c = 0; c < w; c++, so += 4, di++) {
                    out32[di] = (((mem[so + 3]! | least || 255) << 24) | (mem[so]! << 16) | (mem[so + 1]! << 8) | mem[so + 2]!) >>> 0;
                }
            }
        }
        return true;
    }
    if (bpp === 16) {
        const lut = dib16Lut(dibColorMasks(16, obj.dibMasks));
        for (let row = 0, di = 0; row < h; row++, di += skip) {
            let so = rowOf(row) + x * 2;
            for (let c = 0; c < w; c++, so += 2, di++) out32[di] = lut[mem[so]! | (mem[so + 1]! << 8)]!;
        }
        return true;
    }
    const palette = obj.dibPalette;
    if (!palette || palette.length === 0) return false;
    for (let i = 0; i < 256; i++) {
        const c = i < palette.length ? palette[i]! : 0xff000000;
        dib8Lut[i] = ((c & 0xff000000) | ((c & 0xff) << 16) | (c & 0xff00) | ((c >>> 16) & 0xff)) >>> 0;
    }
    for (let row = 0, di = 0; row < h; row++, di += skip) {
        let so = rowOf(row) + x;
        for (let c = 0; c < w; c++, so++, di++) out32[di] = dib8Lut[mem[so]!]!;
    }
    return true;
}

/**
 * Read a sub-rect of a DIBSection's guest bits as RGBA (blit-source liveness:
 * the app writes bits directly, so blits must see the CURRENT bytes, but only
 * the blitted rect needs converting — full-bitmap reads per blit are wasted).
 * Returns null (with the clamped rect untouched) for non-DIBSection bitmaps.
 */
export function resolveDibSectionRectRgba(
    hBitmap: number,
    mem: Uint8Array,
    rx: number,
    ry: number,
    rw: number,
    rh: number,
    reuse = false,
    into?: { data: Uint8ClampedArray; width: number; height: number },
): { data: Uint8ClampedArray; x: number; y: number; width: number; height: number } | null {
    const obj = unwrapBitmapObj(hBitmap);
    return obj?.bitsPtr && obj.dibStride ? dibRectRgba(obj, toPlainGuestMemory(mem), rx, ry, rw, rh, reuse, into) : null;
}

/** The same for pixels that need not be those of a bitmap. */
export function dibRectRgba(
    obj: DibPixels & Pick<BitmapUserObj, "rectScratch">, mem: Uint8Array,
    rx: number, ry: number, rw: number, rh: number,
    reuse = false, into?: { data: Uint8ClampedArray; width: number; height: number },
): { data: Uint8ClampedArray; x: number; y: number; width: number; height: number } | null {
    const bw = obj.width ?? 0, bh = obj.height ?? 0;
    const x = Math.max(0, rx | 0), y = Math.max(0, ry | 0);
    const w = Math.min(rw | 0, bw - x), h = Math.min(rh | 0, bh - y);
    if (w <= 0 || h <= 0) return null;
    const bpp = obj.dibBpp ?? 32;
    // `into`: the caller's own pixels, at least as large as the rect; rows land at ITS
    // width, so the rect sits in the top-left corner of a buffer that may be wider.
    // `reuse`: the caller consumes the pixels before the next call for this bitmap (a
    // blit's putImageData), so the buffer is the bitmap's own and lives as long as it
    // does — a renderer blitting its frame every tick allocates nothing per frame.
    if (into && (into.width < w || into.height < h)) return null;
    let out: Uint8ClampedArray;
    if (into) {
        out = into.data;
    } else if (reuse && obj.rectScratch?.length === w * h * 4) {
        out = obj.rectScratch;
    } else {
        out = new Uint8ClampedArray(w * h * 4);
        if (reuse) obj.rectScratch = out;
    }
    const outW = into ? into.width : w;
    // Its table for eight bits is too much work for a single pixel.
    if (w * h > 1 && convertDibRectFast(obj, mem, out, outW, x, y, w, h, bw, bh, bpp)) return { data: out, x, y, width: w, height: h };
    const outStride = outW * 4;
    const palette = obj.dibPalette;
    const decoder16 = bpp === 16 ? new Dib16Decoder(dibColorMasks(16, obj.dibMasks)) : null;
    for (let row = 0; row < h; row++) {
        const srcY = obj.dibTopDown ? y + row : bh - 1 - (y + row);
        const srcRow = obj.bitsPtr! + srcY * obj.dibStride!;
        const dstOff = row * outStride;
        if (bpp === 32) {
            let so = srcRow + x * 4;
            for (let c = 0; c < w; c++, so += 4) {
                const di = dstOff + c * 4;
                out[di] = mem[so + 2];
                out[di + 1] = mem[so + 1];
                out[di + 2] = mem[so];
                out[di + 3] = obj.opaque ? 255 : mem[so + 3] || 255;
            }
        } else if (bpp === 24) {
            let so = srcRow + x * 3;
            for (let c = 0; c < w; c++, so += 3) {
                const di = dstOff + c * 4;
                out[di] = mem[so + 2];
                out[di + 1] = mem[so + 1];
                out[di + 2] = mem[so];
                out[di + 3] = 255;
            }
        } else if (bpp === 16) {
            for (let c = 0; c < w; c++) {
                decoder16!.write(mem[srcRow + (x + c) * 2] | (mem[srcRow + (x + c) * 2 + 1] << 8), out, dstOff + c * 4);
            }
        } else if (bpp === 1) {
            for (let c = 0; c < w; c++) {
                const px = x + c;
                const index = (mem[srcRow + (px >> 3)] >> (7 - (px & 7))) & 1;
                const color = palette?.[index] ?? (index ? 0xffffffff : 0xff000000);
                const di = dstOff + c * 4;
                out[di] = (color >> 16) & 0xff;
                out[di + 1] = (color >> 8) & 0xff;
                out[di + 2] = color & 0xff;
                out[di + 3] = 255;
            }
        } else if ((bpp === 8 || bpp === 4) && palette && palette.length > 0) {
            for (let c = 0; c < w; c++) {
                const px = x + c;
                const color = palette[bpp === 8 ? mem[srcRow + px]! : mem[srcRow + (px >> 1)]! >> (px & 1 ? 0 : 4) & 15] ?? 0xff000000;
                const di = dstOff + c * 4;
                out[di] = (color >> 16) & 0xff;
                out[di + 1] = (color >> 8) & 0xff;
                out[di + 2] = color & 0xff;
                out[di + 3] = (color >>> 24) & 0xff;
            }
        } else {
            return null;
        }
    }
    return { data: out, x, y, width: w, height: h };
}

export const isDibSection = (hBitmap: number): boolean => !!unwrapBitmapObj(hBitmap)?.bitsPtr;

// @transient(a host pixel, filled before every use)
const onePixel = { data: new Uint8ClampedArray(4), width: 1, height: 1 };

/** A pixel of a DIB section as a COLORREF, undefined for any other bitmap. The program can have changed it without a call. */
export function dibSectionPixel(hBitmap: number, x: number, y: number): number | undefined {
    const obj = unwrapBitmapObj(hBitmap), mem = obj?.bitsPtr ? bitmapMemory().allBytes() : undefined, { data } = onePixel;
    return mem && dibRectRgba(obj!, mem, x, y, 1, 1, false, onePixel) ? data[0]! | data[1]! << 8 | data[2]! << 16 : undefined;
}

// @transient(host scratch pixels, refilled before every use)
let dibRefreshScratch: ImageData | null = null;

/**
 * Bring a rect of a DC's canvas up to date with the guest bits of the DIB section selected
 * into it. The app writes those bits directly, with no API call to observe, so a draw that
 * only covers part of the rect it later writes back (text: glyphs inside a padded box) must
 * start from the current bits; otherwise the write-back returns whatever the canvas held
 * when the section was selected. Returns false, touching nothing, for a bitmap that has no
 * guest bits. The pixels go through one scratch ImageData that only ever grows, and the
 * DC's cached pixels are dropped here, since the canvas no longer matches them.
 */
export function refreshCanvasFromDibSectionRect(
    gdi: Pick<GDIContext, "invalidateImageDataCache">,
    hdc: number,
    hBitmap: number,
    ctx: OffscreenCanvasRenderingContext2D,
    x: number, y: number, width: number, height: number,
): boolean {
    if (!hBitmap) return false;
    const obj = unwrapBitmapObj(hBitmap);
    if (!obj || !obj.bitsPtr || !obj.dibStride) return false;
    const mem = bitmapMemory().allBytes();
    if (!mem) return false;
    const bw = obj.width ?? 0, bh = obj.height ?? 0;
    const cx = Math.max(0, x | 0), cy = Math.max(0, y | 0);
    const cw = Math.min(width | 0, bw - cx), ch = Math.min(height | 0, bh - cy);
    if (cw <= 0 || ch <= 0) return false;
    if (obj.bitsPtr + obj.dibStride * bh > mem.length) return false;
    if (!dibRefreshScratch || dibRefreshScratch.width < cw || dibRefreshScratch.height < ch) {
        dibRefreshScratch = new ImageData(
            Math.max(cw, dibRefreshScratch?.width ?? 0), Math.max(ch, dibRefreshScratch?.height ?? 0));
    }
    const fresh = resolveDibSectionRectRgba(hBitmap, mem, cx, cy, cw, ch, false, dibRefreshScratch);
    if (!fresh) return false;
    ctx.putImageData(dibRefreshScratch, cx, cy, 0, 0, cw, ch);
    // The canvas changed under any pixels the DC has cached.
    gdi.invalidateImageDataCache(hdc);
    return true;
}

/**
 * A DIBSection's pixel surface IS its guest bits — every GDI draw into a DC with one
 * selected must land there, because apps read the bits back and post-process them, and
 * because the canvas is re-materialized FROM those bits on the next SelectObject (a
 * draw that never wrote back is discarded there). Mirrors the canvas rect into 32bpp
 * bits as B,G,R, preserving the reserved/alpha byte the app owns; into 24bpp as B,G,R;
 * into 16bpp through the section's colour masks; into 8/4/1bpp as colour-table indices.
 */
export function writeBackDibSectionRect(
    hBitmap: number,
    ctx: Pick<OffscreenCanvasRenderingContext2D, "getImageData">,
    x: number, y: number, width: number, height: number,
): void {
    if (!hBitmap) return;
    const obj = unwrapBitmapObj(hBitmap);
    if (!obj || !obj.bitsPtr || !obj.dibStride) return;
    const bpp = obj.dibBpp ?? 32;
    if (bpp !== 32 && bpp !== 24 && bpp !== 16 && bpp !== 8 && bpp !== 4 && bpp !== 1) return;
    const mem = bitmapMemory().allBytes();
    if (!mem) return;
    const bw = obj.width ?? 0, bh = obj.height ?? 0;
    const cx = Math.max(0, x | 0), cy = Math.max(0, y | 0);
    const cw = Math.min(width | 0, bw - cx), ch = Math.min(height | 0, bh - cy);
    if (cw <= 0 || ch <= 0) return;
    // Raw writes below — validate the whole section range once (§3.1).
    if (obj.bitsPtr + obj.dibStride * bh > mem.length) return;
    let img: ImageData;
    try { img = ctx.getImageData(cx, cy, cw, ch); } catch { return; }
    const src = img.data;
    if (bpp === 1) {
        writeBackMonochromeRect(obj, mem, src, cx, cy, cw, ch, bh);
        return;
    }
    if (bpp === 16 || bpp === 24) {
        writeBackRgbRect(obj, mem, src, cx, cy, cw, ch, bh, bpp);
        return;
    }
    if (bpp === 8 || bpp === 4) {
        writeBackPalettizedRect(obj, mem, src, cx, cy, cw, ch, bh, bpp);
        return;
    }
    for (let ry = 0; ry < ch; ry++) {
        const dibY = obj.dibTopDown ? cy + ry : bh - 1 - (cy + ry);
        let o = obj.bitsPtr + dibY * obj.dibStride + cx * 4;
        let si = ry * cw * 4;
        for (let rx = 0; rx < cw; rx++, o += 4, si += 4) {
            mem[o] = src[si + 2];
            mem[o + 1] = src[si + 1];
            mem[o + 2] = src[si];
        }
    }
}

const BLACK_AND_WHITE: ArrayLike<number> = [0xff000000, 0xffffffff];

/**
 * A rectangle inside of a DIB section filled straight in its guest bits, without reading the
 * canvas back. Returns the colour the section now holds there as a COLORREF
 * (0x00BBGGRR): the requested one at 24/32 bpp, rounded to the channel widths at 16 bpp,
 * the nearest colour-table entry at 1/4/8 bpp. Null when the bitmap has no guest bits,
 * the rectangle is not inside it, or an indexed section has no colour table.
 */
export function fillDibSectionRect(
    hBitmap: number, left: number, top: number, right: number, bottom: number, r: number, g: number, b: number,
): number | null {
    if (!hBitmap) return null;
    const obj = unwrapBitmapObj(hBitmap);
    if (!obj || !obj.bitsPtr || !obj.dibStride) return null;
    const bpp = obj.dibBpp ?? 32, stride = obj.dibStride, bh = obj.height ?? 0;
    if (left < 0 || top < 0 || left >= right || top >= bottom || right > (obj.width ?? 0) || bottom > bh) return null;
    const mem = bitmapMemory().allBytes();
    if (!mem || obj.bitsPtr + stride * bh > mem.length) return null;
    let value = 0, stored = (b << 16) | (g << 8) | r;
    if (bpp === 16) {
        const [cr, cg, cb] = dibColorMasks(16, obj.dibMasks).map(maskChannel) as [MaskChannel, MaskChannel, MaskChannel];
        const qr = Math.round(r * cr.max / 255), qg = Math.round(g * cg.max / 255), qb = Math.round(b * cb.max / 255);
        const widen = (q: number, c: MaskChannel) => c.max ? Math.round(q * 255 / c.max) : 0;
        value = ((qr << cr.shift) | (qg << cg.shift) | (qb << cb.shift)) >>> 0;
        stored = (widen(qb, cb) << 16) | (widen(qg, cg) << 8) | widen(qr, cr);
    } else if (bpp === 8 || bpp === 4 || bpp === 1) {
        const palette = obj.dibPalette?.length ? obj.dibPalette : bpp === 1 ? BLACK_AND_WHITE : undefined;
        if (!palette) return null;
        const count = Math.min(palette.length, 1 << bpp);
        for (let i = 0, bestDistance = Infinity; i < count && bestDistance; i++) {
            const c = palette[i]!;
            const d = (r - ((c >>> 16) & 0xff)) ** 2 + (g - ((c >>> 8) & 0xff)) ** 2 + (b - (c & 0xff)) ** 2;
            if (d < bestDistance) { bestDistance = d; value = i; }
        }
        const c = palette[value]!;
        stored = ((c & 0xff) << 16) | (c & 0xff00) | ((c >>> 16) & 0xff);
    } else if (bpp !== 32 && bpp !== 24) return null;
    const bytes = bpp >> 3;
    for (let y = top; y < bottom; y++) {
        const row: number = obj.bitsPtr + (obj.dibTopDown ? y : bh - 1 - y) * stride, end = row + right * bytes;
        if (bytes >= 3) for (let o = row + left * bytes; o < end; o += bytes) { mem[o] = b; mem[o + 1] = g; mem[o + 2] = r; }
        else if (bytes === 2) for (let o = row + left * 2; o < end; o += 2) { mem[o] = value & 0xff; mem[o + 1] = value >>> 8; }
        else if (bytes === 1) mem.fill(value, row + left, end);
        else for (let x = left; x < right; x++) {
            // The first pixel of a byte is in its upper bits.
            const shift = 8 - bpp - ((x * bpp) & 7), o = row + ((x * bpp) >> 3);
            mem[o] = (mem[o]! & ~(((1 << bpp) - 1) << shift)) | (value << shift);
        }
    }
    return stored;
}

/** 24bpp as B,G,R; 16bpp packed through the section's masks, each channel rounded to its width. */
function writeBackRgbRect(
    obj: BitmapUserObj,
    mem: Uint8Array,
    src: Uint8ClampedArray,
    cx: number, cy: number, cw: number, ch: number, bh: number,
    bpp: 16 | 24,
): void {
    const masks = dibColorMasks(16, obj.dibMasks);
    const channels = masks.map(maskChannel);
    const pack = (v: number, c: MaskChannel) => (Math.round(v * c.max / 255) << c.shift) >>> 0;
    for (let ry = 0; ry < ch; ry++) {
        const dibY = obj.dibTopDown ? cy + ry : bh - 1 - (cy + ry);
        let o = obj.bitsPtr! + dibY * obj.dibStride! + cx * (bpp >> 3);
        let si = ry * cw * 4;
        for (let rx = 0; rx < cw; rx++, si += 4) {
            if (bpp === 24) {
                mem[o] = src[si + 2]!;
                mem[o + 1] = src[si + 1]!;
                mem[o + 2] = src[si]!;
                o += 3;
            } else {
                const v = pack(src[si]!, channels[0]!) | pack(src[si + 1]!, channels[1]!) | pack(src[si + 2]!, channels[2]!);
                mem[o] = v & 0xff;
                mem[o + 1] = (v >>> 8) & 0xff;
                o += 2;
            }
        }
    }
}

/**
 * An 8/4bpp DIBSection stores colour-table INDICES (4bpp: high nibble first), so each pixel
 * maps to the nearest table entry, the lower index winning a tie (GetNearestPaletteIndex).
 * Antialiased text repeats a handful of colours, so lookups are memoized per call.
 */
function writeBackPalettizedRect(
    obj: BitmapUserObj,
    mem: Uint8Array,
    src: Uint8ClampedArray,
    cx: number, cy: number, cw: number, ch: number, bh: number,
    bpp: 8 | 4,
): void {
    const palette = obj.dibPalette;
    if (!palette || palette.length === 0) return;
    const nearest = new Map<number, number>();
    const indexOf = (r: number, g: number, b: number): number => {
        const key = (r << 16) | (g << 8) | b;
        let best = nearest.get(key);
        if (best !== undefined) return best;
        best = 0;
        let bestDist = Infinity;
        for (let i = 0; i < palette.length; i++) {
            const c = palette[i]!;
            const d = (r - ((c >>> 16) & 0xff)) ** 2 + (g - ((c >>> 8) & 0xff)) ** 2 + (b - (c & 0xff)) ** 2;
            if (d < bestDist) { bestDist = d; best = i; if (d === 0) break; }
        }
        nearest.set(key, best);
        return best;
    };
    for (let ry = 0; ry < ch; ry++) {
        const dibY = obj.dibTopDown ? cy + ry : bh - 1 - (cy + ry);
        const row = obj.bitsPtr! + dibY * obj.dibStride!;
        let si = ry * cw * 4;
        for (let rx = 0; rx < cw; rx++, si += 4) {
            const r = src[si]!, g = src[si + 1]!, b = src[si + 2]!;
            const px = cx + rx, at = bpp === 8 ? row + px : row + (px >> 1);
            const before = bpp === 8 ? mem[at]! : (px & 1) ? mem[at]! & 0x0f : mem[at]! >> 4;
            // A pixel that did not change keeps its index, which need not be the first one with that colour.
            if (before < palette.length && (palette[before]! & 0xffffff) === ((r << 16) | (g << 8) | b)) continue;
            const index = indexOf(r, g, b);
            if (bpp === 8) {
                mem[at] = index;
            } else {
                mem[at] = (px & 1) ? ((mem[at]! & 0xf0) | (index & 0x0f)) : ((mem[at]! & 0x0f) | (index << 4));
            }
        }
    }
}

/**
 * A 1bpp DIBSection stores colour-table INDICES, MSB first, so a pixel is quantized to
 * whichever of the two table entries it is nearer — there is no channel to copy. The
 * default table is the monochrome one GDI uses when the app supplied none (0 = black,
 * 1 = white). Read-modify-write per byte: a rect that starts or ends mid-byte shares it
 * with pixels outside the rect, which the caller's clip deliberately excluded.
 */
function writeBackMonochromeRect(
    obj: BitmapUserObj,
    mem: Uint8Array,
    src: Uint8ClampedArray,
    cx: number, cy: number, cw: number, ch: number, bh: number,
): void {
    const palette = obj.dibPalette;
    const c0 = palette?.[0] ?? 0xff000000;
    const c1 = palette?.[1] ?? 0xffffffff;
    const distance = (r: number, g: number, b: number, c: number) =>
        (r - ((c >>> 16) & 0xff)) ** 2 + (g - ((c >>> 8) & 0xff)) ** 2 + (b - (c & 0xff)) ** 2;
    for (let ry = 0; ry < ch; ry++) {
        const dibY = obj.dibTopDown ? cy + ry : bh - 1 - (cy + ry);
        const row = obj.bitsPtr! + dibY * obj.dibStride!;
        let si = ry * cw * 4;
        for (let rx = 0; rx < cw; rx++, si += 4) {
            const r = src[si], g = src[si + 1], b = src[si + 2];
            const index = distance(r, g, b, c0) <= distance(r, g, b, c1) ? 0 : 1;
            const px = cx + rx;
            const mask = 0x80 >> (px & 7);
            const at = row + (px >> 3);
            mem[at] = index ? (mem[at] | mask) : (mem[at] & ~mask);
        }
    }
}

/**
 * Raw-alpha 32bpp DIBSection read for XP+ alpha-cursor detection: returns the
 * pixels honoring the alpha byte, or null when the bits carry no alpha at all
 * (or the bitmap is not a 32bpp DIBSection).
 */
export function resolveDib32RawAlphaRgba(
    hBitmap: number,
    mem: Uint8Array,
): { data: Uint8ClampedArray; width: number; height: number } | null {
    mem = toPlainGuestMemory(mem);
    const obj = unwrapBitmapObj(hBitmap);
    if (!obj || !obj.bitsPtr || !obj.dibStride || (obj.dibBpp ?? 0) !== 32) return null;
    const w = obj.width ?? 0, h = obj.height ?? 0;
    if (w <= 0 || h <= 0) return null;
    let hasAlpha = false;
    for (let y = 0; y < h && !hasAlpha; y++) {
        let o = obj.bitsPtr + y * obj.dibStride + 3;
        for (let x = 0; x < w; x++, o += 4) {
            if (mem[o] !== 0) { hasAlpha = true; break; }
        }
    }
    if (!hasAlpha) return null;
    const data = readDibSectionRgba(mem, obj.bitsPtr, w, h, obj.dibStride, !!obj.dibTopDown, true);
    return data ? { data, width: w, height: h } : null;
}

/** Read 4/8/16/24/32 bpp DIBSection row data into RGBA (best-effort). */
export function readDibSectionRgbaGeneric(
    mem: Uint8Array,
    bitsPtr: number,
    w: number,
    h: number,
    dibStride: number,
    dibTopDown: boolean,
    dibBpp: number,
    palette?: Uint32Array,
    masks?: readonly number[],
    firstRow = 0,
    rowCount = h,
): Uint8ClampedArray | null {
    const whole = firstRow === 0 && rowCount === h;
    if (dibBpp === 32 && whole) {
        return readDibSectionRgba(mem, bitsPtr, w, h, dibStride, dibTopDown);
    }
    if (!bitsPtr || w <= 0 || h <= 0 || firstRow < 0 || rowCount <= 0 || firstRow + rowCount > h) return null;
    const out = new Uint8ClampedArray(w * rowCount * 4);
    const decoder16 = dibBpp === 16 ? new Dib16Decoder(dibColorMasks(16, masks)) : null;
    for (let y = firstRow; y < firstRow + rowCount; y++) {
        const srcY = dibTopDown ? y : (h - 1 - y);
        const srcRow = bitsPtr + srcY * dibStride;
        const dstOff = (y - firstRow) * w * 4;
        if (dibBpp === 32) {
            for (let x = 0; x < w; x++) {
                const si = srcRow + x * 4;
                const di = dstOff + x * 4;
                out[di] = mem[si + 2];
                out[di + 1] = mem[si + 1];
                out[di + 2] = mem[si];
                out[di + 3] = 255;
            }
        } else if (dibBpp === 24) {
            for (let x = 0; x < w; x++) {
                const si = srcRow + x * 3;
                const di = dstOff + x * 4;
                out[di] = mem[si + 2];
                out[di + 1] = mem[si + 1];
                out[di + 2] = mem[si];
                out[di + 3] = 255;
            }
        } else if (dibBpp === 16) {
            for (let x = 0; x < w; x++) {
                decoder16!.write(mem[srcRow + x * 2] | (mem[srcRow + x * 2 + 1] << 8), out, dstOff + x * 4);
            }
        } else if (dibBpp === 1) {
            // Monochrome DIBs are often created with no colour table at all; GDI's
            // default is 0 = black, 1 = white, so a mask still reads back as a mask.
            for (let x = 0; x < w; x++) {
                const index = (mem[srcRow + (x >> 3)] >> (7 - (x & 7))) & 1;
                const color = palette?.[index] ?? (index ? 0xffffffff : 0xff000000);
                const di = dstOff + x * 4;
                out[di] = (color >> 16) & 0xff;
                out[di + 1] = (color >> 8) & 0xff;
                out[di + 2] = color & 0xff;
                out[di + 3] = 255;
            }
        } else if (dibBpp === 8 && palette && palette.length > 0) {
            for (let x = 0; x < w; x++) {
                const idx = mem[srcRow + x];
                const color = palette[idx] ?? 0xff000000;
                const di = dstOff + x * 4;
                out[di] = (color >> 16) & 0xff;
                out[di + 1] = (color >> 8) & 0xff;
                out[di + 2] = color & 0xff;
                out[di + 3] = (color >>> 24) & 0xff;
            }
        } else if (dibBpp === 4 && palette && palette.length > 0) {
            for (let x = 0; x < w; x++) {
                const byte = mem[srcRow + (x >> 1)];
                const idx = (x & 1) === 0 ? (byte >> 4) : (byte & 0x0f);
                const color = palette[idx] ?? 0xff000000;
                const di = dstOff + x * 4;
                out[di] = (color >> 16) & 0xff;
                out[di + 1] = (color >> 8) & 0xff;
                out[di + 2] = color & 0xff;
                out[di + 3] = (color >>> 24) & 0xff;
            }
        } else {
            return null;
        }
    }
    return out;
}

/**
 * Resolve bitmap handle to RGBA for painting.
 * @param mem Guest memory (required for DIBSection bitsPtr reads).
 */
export function resolveBitmapRgba(hBitmap: number, mem?: Uint8Array): ResolvedBitmapRgba | null {
    if (!hBitmap) return null;
    mem = toPlainGuestMemory(mem);

    const obj = unwrapBitmapObj(hBitmap);
    if (!obj) return null;

    const w = obj.width ?? 0;
    const h = obj.height ?? 0;
    if (w <= 0 || h <= 0) return null;

    if (mem && obj.bitsPtr && obj.dibStride && !pixelsValid(obj)) {
        const bpp = obj.dibBpp ?? 32;
        const rgba = readDibSectionRgbaGeneric(
            mem, obj.bitsPtr, w, h, obj.dibStride, !!obj.dibTopDown, bpp, obj.dibPalette, obj.dibMasks,
        );
        if (rgba) return { data: rgba, width: w, height: h };
    }

    // DDB (CreateCompatibleBitmap): stored pixels are only a birth snapshot —
    // everything drawn since lives on the rendered canvas, which is the truth.
    if (obj.compatibleBitmap) {
        const rendered = System.getInstance().gdiContext.getBitmapRenderedPixels(hBitmap);
        if (rendered && rendered.length >= w * h * 4) {
            return { data: rendered.subarray(0, w * h * 4), width: w, height: h };
        }
    }

    if (pixelsValid(obj)) {
        const p = obj.pixels!;
        const clamped = p instanceof Uint8ClampedArray
            ? p.subarray(0, w * h * 4)
            : new Uint8ClampedArray(p.buffer, p.byteOffset, Math.min(p.byteLength, w * h * 4));
        if (clamped.length >= w * h * 4) {
            return { data: clamped.subarray(0, w * h * 4), width: w, height: h };
        }
    }

    const gdi = System.getInstance().gdiContext;
    const rendered = gdi.getBitmapRenderedPixels(hBitmap);
    if (rendered && rendered.length >= w * h * 4) {
        return { data: rendered.subarray(0, w * h * 4), width: w, height: h };
    }

    if (mem && obj.bitsPtr && obj.dibStride) {
        const bpp = obj.dibBpp ?? 32;
        const rgba = readDibSectionRgbaGeneric(
            mem, obj.bitsPtr, w, h, obj.dibStride, !!obj.dibTopDown, bpp, obj.dibPalette, obj.dibMasks,
        );
        if (rgba) return { data: rgba, width: w, height: h };
    }

    return null;
}

/** Bitmap dimensions from a GDI/user BITMAP handle (no pixel read). */
export function getBitmapObjectDimensions(hBitmap: number): { width: number; height: number } | null {
    const obj = unwrapBitmapObj(hBitmap);
    if (!obj) return null;
    const width = obj.width ?? 0;
    const height = obj.height ?? 0;
    return width > 0 && height > 0 ? { width, height } : null;
}

/** Icon dimensions from a user ICON handle. */
export function getIconObjectDimensions(hIcon: number): { width: number; height: number } | null {
    const rp = SystemResourceProvider.getInstance();
    const raw = rp.getUserObject(hIcon) ?? rp.getGdiObject(hIcon);
    if (!raw || raw.type !== 'ICON') return null;
    const width = raw.width ?? 0;
    const height = raw.height ?? 0;
    return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * Win32 Static control image layout for SS_BITMAP / SS_ICON.
 *
 * STM_SETIMAGE on SS_BITMAP (without SS_CENTERIMAGE) auto-sizes the control to the
 * bitmap first; paint then maps image 1:1 into that rect (stretch with equal dims).
 * With SS_CENTERIMAGE: control keeps template size; image drawn at natural size, centered.
 */
export function layoutStaticControlImage(
    destX: number,
    destY: number,
    destW: number,
    destH: number,
    imageW: number,
    imageH: number,
    style: number,
    SS_CENTERIMAGE: number,
): StaticImageLayout {
    if ((style & SS_CENTERIMAGE) !== 0) {
        return {
            mode: 'center',
            x: destX + Math.max(0, Math.floor((destW - imageW) / 2)),
            y: destY + Math.max(0, Math.floor((destH - imageH) / 2)),
            w: imageW,
            h: imageH,
        };
    }
    return {
        mode: 'stretch',
        x: destX,
        y: destY,
        w: destW,
        h: destH,
    };
}

/** @deprecated Use layoutStaticControlImage */
export function layoutBitmapDestRect(
    destX: number,
    destY: number,
    destW: number,
    destH: number,
    bmpW: number,
    bmpH: number,
    style: number,
    SS_CENTERIMAGE: number,
    _SS_REALSIZEIMAGE: number,
): { x: number; y: number; w: number; h: number; srcW: number; srcH: number } {
    const layout = layoutStaticControlImage(destX, destY, destW, destH, bmpW, bmpH, style, SS_CENTERIMAGE);
    if (layout.mode === 'stretch') {
        return { x: layout.x, y: layout.y, w: layout.w, h: layout.h, srcW: bmpW, srcH: bmpH };
    }
    return { x: layout.x, y: layout.y, w: layout.w, h: layout.h, srcW: bmpW, srcH: bmpH };
}

/**
 * Blit RGBA into an HDC per Win32 static control rules.
 *
 * The control rect is only half of what confines this image: output through a DC obeys
 * the DC's clip region too (a BeginPaint DC carries the window's update region), so the
 * blit is bracketed by it exactly like every other primitive — otherwise a control's
 * image repaints in full during a partial update and overwrites pixels outside it.
 */
export function blitStaticControlImage(
    hdc: number,
    ctx: OffscreenCanvasRenderingContext2D,
    data: Uint8ClampedArray,
    imageW: number,
    imageH: number,
    clipX: number,
    clipY: number,
    clipW: number,
    clipH: number,
    layout: StaticImageLayout,
): void {
    if (imageW <= 0 || imageH <= 0 || clipW <= 0 || clipH <= 0) return;

    const frame = new OffscreenCanvas(imageW, imageH);
    const frameCtx = frame.getContext('2d');
    if (!frameCtx) return;
    frameCtx.putImageData(new ImageData(asArrayBufferView(data), imageW, imageH), 0, 0);

    const dcClipped = System.getInstance().gdiContext.beginClipOn(hdc, ctx);
    ctx.save();
    ctx.beginPath();
    ctx.rect(clipX, clipY, clipW, clipH);
    ctx.clip();
    ctx.imageSmoothingEnabled = false;

    if (layout.mode === 'stretch') {
        ctx.drawImage(frame, 0, 0, imageW, imageH, layout.x, layout.y, layout.w, layout.h);
    } else {
        ctx.drawImage(frame, 0, 0, imageW, imageH, layout.x, layout.y, imageW, imageH);
    }
    ctx.restore();
    if (dcClipped) ctx.restore();
}

/** Resolve ICON user object to RGBA (same layout as bitmap). */
export function resolveIconRgba(hIcon: number): ResolvedBitmapRgba | null {
    if (!hIcon) return null;
    const rp = SystemResourceProvider.getInstance();
    const raw = rp.getUserObject(hIcon) ?? rp.getGdiObject(hIcon);
    if (!raw || raw.type !== 'ICON') return null;
    const w = raw.width ?? 0;
    const h = raw.height ?? 0;
    const p = raw.pixels as Uint8Array | undefined;
    if (w <= 0 || h <= 0 || !p || p.length < w * h * 4) return null;
    const clamped = new Uint8ClampedArray(p.buffer, p.byteOffset, w * h * 4);
    return { data: clamped, width: w, height: h };
}
