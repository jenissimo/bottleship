import { registerGlyphOutlineExports } from './glyph-outline-api';

import { type HleDispatcher, ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import { isMapped, isRegionHandle, registerPaintingDcStateExports } from './painting-dc-state';
import { registerPaintingMiscExports } from './painting-misc';
import { registerOutlineMetricsExports } from './outline-metrics';
import { installedFontExternalLeadingEm } from './font-resource';
import { decodeAnsiCharRange, fontCodePage, systemDefaultCharset } from './font-charset';
import { System } from '../../core/system';
import { savestateParticipants, savestatesEnabled, stateKeys } from '../../savestate/participant';
import type { SaveValue } from '../../savestate/value-codec';
import { Marshaler } from '../../core/memory/marshaler';
import { Logger, LogCategory } from '../../core/logger';
import { profiler } from '../../core/profiler';
import { ansiUnitSizes } from '../../core/memory/ansi-text';
import { SystemResourceProvider } from '../../core/resources/system-resource-provider';
import { toPlainGuestMemory } from '../../core/memory/guest-memory';
import type { DcState } from './context';
import { getStockObject, isStockObject } from './gdi-objects';
import { isDibSection, writeBackDibSectionRect, readDibSectionRgbaGeneric } from './bitmap-resolve';
import { getDib } from '../../winapi/gdi32/bitmap-bits';
import { decodeDibRle } from './dib-rle';
import { extTextOut } from './ext-text-out';
import { fontCellHeight, measureTextMetricsCached, measureWholeTextCached, prefixWidths, type TextMeasurer } from './text-extent-cache';
import { correctionTotal, exactTextWidth, installedAdvanceCorrections } from './installed-text';
import { Mem } from '../../core/memory/mem-accessor';
import { isValidAddress } from '../../core/memory/address-guard';
import { exports32 } from '../../winapi/guest32';
import { BITMAP_EXPORTS, getPixel } from '../../winapi/gdi32/bitmaps';
import { CONTEXT_EXPORTS } from '../../winapi/gdi32/contexts';
import { DIB_EXPORTS } from '../../winapi/gdi32/dibs';
import { gdiGuest32 } from '../../winapi/gdi32/gdi-guest32';
import { OBJECT_EXPORTS } from '../../winapi/gdi32/objects';
import { SHAPE_EXPORTS } from '../../winapi/gdi32/shapes';
// Track GetPixel HDC usage for profiling
// @transient(diagnostics)
const getPixelHdcStats = new Map<number, { count: number; maxX: number; maxY: number }>();

// Store last GetDIBits output buffer address for texture loading workaround
// @participant(gdi32)
let lastGetDIBitsBuffer: { address: number; width: number; height: number } | null = null;
// @participant(gdi32)
const pixelFormatByHdc = new Map<number, number>();

export function getLastGetDIBitsBuffer(): { address: number; width: number; height: number } | null {
    return lastGetDIBitsBuffer;
}

/** Allocation guard for a DIB claimed by guest-supplied header fields (~64 Mpx). */
const MAX_DIB_PIXELS = 1 << 26;

// ---- WGL pixel formats ----
//
// The format list is a CAPABILITY ENUMERATION: an engine walks it, scores every entry,
// and picks a rendering path from what it finds. Publishing a single hardcoded entry
// (and answering ChoosePixelFormat without reading the request) tells every engine the
// same thing regardless of what it asked for, so one that wants 16-bit colour, no
// stencil or a single buffer concludes the driver cannot serve it.
//
// Every entry below is backed by what the GL executor actually renders: an RGBA8
// offscreen colour target with a depth24plus-stencil8 attachment, presented on
// SwapBuffers. Depth/stencil widths are the MINIMUM an entry promises (GL guarantees
// "at least"), so a 16-bit-depth entry served by depth24 is honest. There are no
// colour-index, stereo, accumulation, aux-buffer, draw-to-bitmap, GDI-shared or
// multisampled entries because none of those are implemented.

const PFD_DOUBLEBUFFER = 0x00000001;
const PFD_STEREO = 0x00000002;
const PFD_DRAW_TO_WINDOW = 0x00000004;
const PFD_DRAW_TO_BITMAP = 0x00000008;
const PFD_SUPPORT_GDI = 0x00000010;
const PFD_SUPPORT_OPENGL = 0x00000020;
const PFD_SWAP_COPY = 0x00000400;
const PFD_DEPTH_DONTCARE = 0x20000000;
const PFD_DOUBLEBUFFER_DONTCARE = 0x40000000;
const PFD_STEREO_DONTCARE = 0x80000000;

const PFD_TYPE_RGBA = 0;

export interface WglPixelFormat {
    colorBits: number;
    redBits: number; redShift: number;
    greenBits: number; greenShift: number;
    blueBits: number; blueShift: number;
    alphaBits: number; alphaShift: number;
    depthBits: number;
    stencilBits: number;
    doubleBuffer: boolean;
}

function rgbaFormat(colorBits: number, depthBits: number, stencilBits: number, doubleBuffer: boolean): WglPixelFormat {
    // 32bpp is BGRA in memory (the layout GDI and our surfaces use), 16bpp is 5:6:5.
    return colorBits >= 32
        ? {
            colorBits: 32,
            redBits: 8, redShift: 16,
            greenBits: 8, greenShift: 8,
            blueBits: 8, blueShift: 0,
            alphaBits: 8, alphaShift: 24,
            depthBits, stencilBits, doubleBuffer,
        }
        : {
            colorBits: 16,
            redBits: 5, redShift: 11,
            greenBits: 6, greenShift: 5,
            blueBits: 5, blueShift: 0,
            alphaBits: 0, alphaShift: 0,
            depthBits, stencilBits, doubleBuffer,
        };
}

const WGL_PIXEL_FORMATS: WglPixelFormat[] = [
    rgbaFormat(32, 24, 8, true),
    rgbaFormat(32, 24, 0, true),
    rgbaFormat(32, 16, 0, true),
    rgbaFormat(32, 0, 0, true),
    rgbaFormat(32, 24, 8, false),
    rgbaFormat(32, 16, 0, false),
    rgbaFormat(16, 24, 8, true),
    rgbaFormat(16, 16, 0, true),
];

function pixelFormatFlags(fmt: WglPixelFormat): number {
    // Neither PFD_GENERIC_FORMAT nor PFD_GENERIC_ACCELERATED: that pair is how Windows
    // spells "full ICD", and engines reject a format with PFD_GENERIC_FORMAT set as a
    // software rasterizer. PFD_SWAP_COPY because our colour target survives the present.
    let flags = PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL;
    if (fmt.doubleBuffer) flags |= PFD_DOUBLEBUFFER | PFD_SWAP_COPY;
    return flags >>> 0;
}

export function wglPixelFormats(): readonly WglPixelFormat[] {
    return WGL_PIXEL_FORMATS;
}

export function getWglPixelFormatCount(): number {
    return WGL_PIXEL_FORMATS.length;
}

/**
 * DescribePixelFormat / wglDescribePixelFormat — one implementation, because two
 * copies of a struct layout drift and the guest cannot tell which one it got.
 * Returns the number of formats (0 only for an out-of-range index).
 */
export function describeWglPixelFormat(
    mem: Uint8Array,
    iPixelFormat: number,
    nBytes: number,
    ppfd: number,
): number {
    const count = WGL_PIXEL_FORMATS.length;
    if (iPixelFormat <= 0 || iPixelFormat > count) return 0;
    if (!ppfd || nBytes < 40 || ppfd + 40 > mem.length) return count;

    const fmt = WGL_PIXEL_FORMATS[iPixelFormat - 1];
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    view.setUint16(ppfd + 0, 40, true);                    // nSize
    view.setUint16(ppfd + 2, 1, true);                     // nVersion
    view.setUint32(ppfd + 4, pixelFormatFlags(fmt), true); // dwFlags
    view.setUint8(ppfd + 8, PFD_TYPE_RGBA);                // iPixelType
    view.setUint8(ppfd + 9, fmt.colorBits);                // cColorBits
    view.setUint8(ppfd + 10, fmt.redBits);
    view.setUint8(ppfd + 11, fmt.redShift);
    view.setUint8(ppfd + 12, fmt.greenBits);
    view.setUint8(ppfd + 13, fmt.greenShift);
    view.setUint8(ppfd + 14, fmt.blueBits);
    view.setUint8(ppfd + 15, fmt.blueShift);
    view.setUint8(ppfd + 16, fmt.alphaBits);
    view.setUint8(ppfd + 17, fmt.alphaShift);
    view.setUint8(ppfd + 18, 0);                           // cAccumBits
    view.setUint8(ppfd + 19, 0);                           // cAccumRedBits
    view.setUint8(ppfd + 20, 0);                           // cAccumGreenBits
    view.setUint8(ppfd + 21, 0);                           // cAccumBlueBits
    view.setUint8(ppfd + 22, 0);                           // cAccumAlphaBits
    view.setUint8(ppfd + 23, fmt.depthBits);
    view.setUint8(ppfd + 24, fmt.stencilBits);
    view.setUint8(ppfd + 25, 0);                           // cAuxBuffers
    view.setUint8(ppfd + 26, 0);                           // iLayerType = PFD_MAIN_PLANE
    view.setUint8(ppfd + 27, 0);                           // bReserved
    view.setUint32(ppfd + 28, 0, true);                    // dwLayerMask
    view.setUint32(ppfd + 32, 0, true);                    // dwVisibleMask
    view.setUint32(ppfd + 36, 0, true);                    // dwDamageMask
    return count;
}

/**
 * ChoosePixelFormat — score the published table against what the caller asked for.
 * Hard requirements (an unmet one disqualifies a format outright) are the ones whose
 * absence changes what the app may legally do with the DC; everything else is a
 * weighted distance, with "more than asked" cheaper than "less than asked".
 */
export function chooseWglPixelFormat(mem: Uint8Array, ppfd: number): number {
    if (!ppfd || ppfd + 40 > mem.length) return 1;
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const wantFlags = view.getUint32(ppfd + 4, true) >>> 0;
    const wantType = view.getUint8(ppfd + 8);
    const wantColor = view.getUint8(ppfd + 9);
    const wantAlpha = view.getUint8(ppfd + 16);
    const wantDepth = view.getUint8(ppfd + 23);
    const wantStencil = view.getUint8(ppfd + 24);

    // Capabilities we do not have. Answering with a format anyway would hand the app a
    // DC it can never use as it intends — the honest answer is the documented failure.
    if (wantType !== PFD_TYPE_RGBA) return 0;                                        // no colour-index
    if ((wantFlags & PFD_STEREO) && !(wantFlags & PFD_STEREO_DONTCARE)) return 0;
    if (wantFlags & PFD_DRAW_TO_BITMAP) return 0;                                    // GL renders to the window only
    if (wantFlags & PFD_SUPPORT_GDI) return 0;                                       // no GDI drawing into a GL surface

    const distance = (have: number, want: number, shortfallWeight: number): number =>
        have >= want ? (have - want) : (want - have) * shortfallWeight;

    let best = 0;
    let bestCost = Number.POSITIVE_INFINITY;
    for (let i = 0; i < WGL_PIXEL_FORMATS.length; i++) {
        const fmt = WGL_PIXEL_FORMATS[i];
        if (!(wantFlags & PFD_DOUBLEBUFFER_DONTCARE)) {
            const wantDouble = (wantFlags & PFD_DOUBLEBUFFER) !== 0;
            if (wantDouble !== fmt.doubleBuffer) continue;
        }
        let cost = 0;
        cost += distance(fmt.colorBits, wantColor, 8) * 4;
        cost += distance(fmt.alphaBits, wantAlpha, 8) * 2;
        if (!(wantFlags & PFD_DEPTH_DONTCARE)) cost += distance(fmt.depthBits, wantDepth, 8) * 2;
        cost += distance(fmt.stencilBits, wantStencil, 16) * 2;
        if (cost < bestCost) { bestCost = cost; best = i + 1; }
    }
    return best;
}

export function setWglPixelFormat(hdc: number, format: number): boolean {
    if (format <= 0 || format > WGL_PIXEL_FORMATS.length) return false;
    pixelFormatByHdc.set(hdc, format);
    return true;
}

export function getWglPixelFormat(hdc: number): number {
    return pixelFormatByHdc.get(hdc) ?? 1;
}

/** Optional scan-line window for SetDIBitsToDevice / StretchDIBits partial DIB copies. */
interface DibScanRange {
    uStartScan?: number;
    scanLines?: number;
    palette?: Uint8Array;
    bitSize?: number;
    bitmapWrite?: boolean;
}

/** DEBUG: encode a top-down RGBA buffer to PNG and post it to the main thread, which writes
 *  it to logs/debug/<name>.png. Used to SEE the actual bitmaps HL blends for owner-draw. */
function dumpRgbaToPng(name: string, rgba: Uint8Array | Uint8ClampedArray, w: number, h: number): void {
    try {
        if (w <= 0 || h <= 0 || rgba.length < w * h * 4) return;
        const cv = new OffscreenCanvas(w, h);
        const c = cv.getContext('2d');
        if (!c) return;
        c.putImageData(new ImageData(new Uint8ClampedArray(rgba.slice(0, w * h * 4)), w, h), 0, 0);
        cv.convertToBlob({ type: 'image/png' }).then(b => b.arrayBuffer()).then(ab => {
            const bytes = new Uint8Array(ab);
            let bin = '';
            for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
            (self as any).postMessage({ type: 'debug_png_dump', name, base64: btoa(bin) });
        }).catch(() => {});
    } catch { /* ignore */ }
}

/**
 * Parse a DIB (BITMAPINFOHEADER + palette + pixels) from guest memory
 * and draw it onto a DC's canvas.
 */
function dibToCanvas(
    hdc: number, mem: Uint8Array, lpBmi: number, lpBits: number,
    xDest: number, yDest: number, wDest: number, hDest: number,
    xSrc: number, ySrc: number, wSrc: number, hSrc: number,
    scan?: DibScanRange,
): boolean {
    if (!lpBmi || !lpBits) return false;

    // Leaf hot loop: the per-pixel DIB→RGBA conversion below indexes guest memory a
    // million times per blit, and the dispatcher hands us v86's always-live Proxy
    // (which it must keep — see ThunkDispatcher.updateMemoryCache). Every `mem[i]`
    // through that Proxy is a trap V8 cannot JIT. Nothing here re-enters the guest,
    // so a plain view cannot go stale mid-call.
    mem = toPlainGuestMemory(mem);

    const gdi = System.getInstance().gdiContext;
    const dcCtx = (gdi as any).contexts?.get(hdc) as OffscreenCanvasRenderingContext2D | undefined;
    if (!dcCtx) {
        Logger.warn(LogCategory.GDI32, `dibToCanvas: Invalid HDC 0x${hdc.toString(16)}`);
        return false;
    }

    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

    // Parse BITMAPINFOHEADER
    const biSize = view.getUint32(lpBmi, true);
    const biWidth = view.getInt32(lpBmi + 4, true);
    const biHeight = view.getInt32(lpBmi + 8, true);
    const biBitCount = view.getUint16(lpBmi + 14, true);
    const biCompression = view.getUint32(lpBmi + 16, true);
    const biClrUsed = view.getUint32(lpBmi + 32, true);

    // Absolute height, and whether top-down
    const isTopDown = biHeight < 0;
    const absHeight = isTopDown ? -biHeight : biHeight;
    const absWidth = biWidth > 0 ? biWidth : -biWidth;

    // Only reject what cannot be a DIB. A DIB is not bounded by any screen dimension —
    // a tall single-column strip atlas (button tiles stacked vertically) is perfectly
    // legal, and the scanline window drawn below is clamped to `scan` and bounds-checked
    // against guest memory, so the sole remaining hazard is an absurd allocation. That
    // is what the pixel-count cap covers; a resolution-shaped cap instead silently drops
    // a legal blit, and the guest sees a black tile it drew nothing into.
    if (absWidth <= 0 || absHeight <= 0
        || absWidth > 0xFFFF || absHeight > 0xFFFF
        || absWidth * absHeight > MAX_DIB_PIXELS) {
        Logger.warn(LogCategory.GDI32, `dibToCanvas: Invalid DIB dimensions ${absWidth}x${absHeight}`);
        return false;
    }

    // BI_RGB = 0, BI_BITFIELDS = 3, BI_RLE8 = 1 (8bpp), BI_RLE4 = 2 (4bpp)
    const isRle = (biCompression === 1 && biBitCount === 8) ||
                  (biCompression === 2 && biBitCount === 4);
    if (biCompression !== 0 && biCompression !== 3 && !isRle) {
        Logger.warn(LogCategory.GDI32, `dibToCanvas: Unsupported compression ${biCompression}`);
        return false;
    }

    // Read palette for <= 8bpp
    let palette: Uint8Array | null = scan?.palette ?? null;
    if (!palette && biBitCount <= 8) {
        const paletteColors = biClrUsed || (1 << biBitCount);
        palette = new Uint8Array(paletteColors * 4);
        const palOffset = lpBmi + biSize;
        for (let i = 0; i < paletteColors; i++) {
            const off = palOffset + i * 4;
            palette[i * 4 + 0] = mem[off + 2]; // R (DIB stores BGR)
            palette[i * 4 + 1] = mem[off + 1]; // G
            palette[i * 4 + 2] = mem[off + 0]; // B
            palette[i * 4 + 3] = 255;          // A
        }
    }

    // For RLE, decompress the whole bitmap up front into a bottom-up 8bpp index
    // buffer (stride = absWidth); the per-row loop then reads it like an
    // uncompressed 8bpp DIB. RLE streams have no fixed row stride, so the
    // stride-based bounds check below is skipped for them.
    const rleIndices = isRle && palette
        ? decodeDibRle(mem, lpBits, absWidth, absHeight, biCompression === 2, scan?.bitSize)
        : null;

    // Convert source DIB pixels to RGBA (honor uStartScan / scanLines for tile strips).
    const rowStride = rleIndices ? absWidth : Math.floor((absWidth * biBitCount + 31) / 32) * 4;
    const uStartScan = Math.max(0, scan?.uStartScan ?? (ySrc > 0 ? ySrc : 0));
    let drawHeight = scan?.scanLines ?? (hSrc > 0 ? hSrc : absHeight);
    if (uStartScan >= absHeight) {
        Logger.warn(LogCategory.GDI32, `dibToCanvas: uStartScan=${uStartScan} >= DIB height ${absHeight}`);
        return false;
    }
    drawHeight = Math.min(drawHeight, absHeight - uStartScan);
    if (drawHeight <= 0) {
        Logger.warn(LogCategory.GDI32, `dibToCanvas: no scan lines to draw (uStartScan=${uStartScan}, scanLines=${scan?.scanLines ?? hSrc})`);
        return false;
    }
    if (!rleIndices) {
        const requiredEnd = lpBits + rowStride * (uStartScan + drawHeight);
        if (requiredEnd > mem.length) {
            Logger.warn(LogCategory.GDI32, `dibToCanvas: lpBits 0x${lpBits.toString(16)} + scan ${uStartScan}+${drawHeight} exceeds guest memory (${mem.length})`);
            return false;
        }
    }
    const usesNativeMasks = scan?.bitmapWrite && (biBitCount === 16 || biCompression === 3);
    const masks = usesNativeMasks && biCompression === 3
        ? [40, 44, 48].map(offset => view.getUint32(lpBmi + offset, true))
        : undefined;
    const decoded = usesNativeMasks
        ? readDibSectionRgbaGeneric(mem, lpBits, absWidth, drawHeight, rowStride, isTopDown, biBitCount, undefined, masks)
        : null;
    if (usesNativeMasks && !decoded) return false;
    const rgbaData = new Uint8Array(absWidth * drawHeight * 4);
    if (decoded) rgbaData.set(decoded);

    for (let row = 0; !decoded && row < drawHeight; row++) {
        // Map output row (top-down ImageData) to DIB scan line index.
        const srcRow = isTopDown
            ? (uStartScan + row)
            : (uStartScan + (drawHeight - 1 - row));
        const srcOffset = lpBits + srcRow * rowStride;
        const dstOffset = row * absWidth * 4;

        if (rleIndices && palette) {
            const s = srcRow * absWidth;
            for (let x = 0; x < absWidth; x++) {
                const pi = rleIndices[s + x] * 4;
                const di = dstOffset + x * 4;
                rgbaData[di] = palette[pi];
                rgbaData[di + 1] = palette[pi + 1];
                rgbaData[di + 2] = palette[pi + 2];
                rgbaData[di + 3] = 255;
            }
        } else if (biBitCount === 8 && palette) {
            for (let x = 0; x < absWidth; x++) {
                const idx = mem[srcOffset + x];
                const pi = idx * 4;
                const di = dstOffset + x * 4;
                rgbaData[di] = palette[pi];
                rgbaData[di + 1] = palette[pi + 1];
                rgbaData[di + 2] = palette[pi + 2];
                rgbaData[di + 3] = 255;
            }
        } else if (biBitCount === 4 && palette) {
            for (let x = 0; x < absWidth; x++) {
                const byteVal = mem[srcOffset + (x >> 1)];
                const idx = (x & 1) === 0 ? (byteVal >> 4) : (byteVal & 0x0F);
                const pi = idx * 4;
                const di = dstOffset + x * 4;
                rgbaData[di] = palette[pi];
                rgbaData[di + 1] = palette[pi + 1];
                rgbaData[di + 2] = palette[pi + 2];
                rgbaData[di + 3] = 255;
            }
        } else if (biBitCount === 24) {
            for (let x = 0; x < absWidth; x++) {
                const si = srcOffset + x * 3;
                const di = dstOffset + x * 4;
                rgbaData[di] = mem[si + 2];     // R
                rgbaData[di + 1] = mem[si + 1]; // G
                rgbaData[di + 2] = mem[si];     // B
                rgbaData[di + 3] = 255;
            }
        } else if (biBitCount === 32) {
            // Fast path: Uint32Array BGRA→RGBA swizzle when 4-byte aligned
            if ((srcOffset & 3) === 0 && (dstOffset & 3) === 0) {
                const src32 = new Uint32Array(mem.buffer, mem.byteOffset + srcOffset, absWidth);
                const dst32 = new Uint32Array(rgbaData.buffer, dstOffset, absWidth);
                if (biCompression === 0) {
                    // BI_RGB: BGRX→RGBA with forced alpha=0xFF
                    for (let x = 0; x < absWidth; x++) {
                        const p = src32[x];
                        dst32[x] = ((p & 0xFF) << 16) | (p & 0xFF00) | ((p >> 16) & 0xFF) | 0xFF000000;
                    }
                } else {
                    // BI_BITFIELDS: BGRA→RGBA preserving alpha
                    for (let x = 0; x < absWidth; x++) {
                        const p = src32[x];
                        dst32[x] = ((p & 0xFF) << 16) | (p & 0xFF00FF00) | ((p >> 16) & 0xFF);
                    }
                }
            } else {
                for (let x = 0; x < absWidth; x++) {
                    const si = srcOffset + x * 4;
                    const di = dstOffset + x * 4;
                    rgbaData[di] = mem[si + 2];
                    rgbaData[di + 1] = mem[si + 1];
                    rgbaData[di + 2] = mem[si];
                    rgbaData[di + 3] = biCompression === 0 ? 255 : mem[si + 3];
                }
            }
        } else if (biBitCount === 1 && palette) {
            for (let x = 0; x < absWidth; x++) {
                const byteVal = mem[srcOffset + (x >> 3)];
                const bit = (byteVal >> (7 - (x & 7))) & 1;
                const pi = bit * 4;
                const di = dstOffset + x * 4;
                rgbaData[di] = palette[pi];
                rgbaData[di + 1] = palette[pi + 1];
                rgbaData[di + 2] = palette[pi + 2];
                rgbaData[di + 3] = 255;
            }
        } else {
            Logger.warn(LogCategory.GDI32, `dibToCanvas: Unsupported bpp=${biBitCount}`);
            return false;
        }
    }

    // Create ImageData from the selected scan-line window
    const imgData = new ImageData(new Uint8ClampedArray(rgbaData.buffer), absWidth, drawHeight);


    // If source and dest sizes match and no offset, use putImageData directly
    const srcW = wSrc > 0 ? wSrc : absWidth;
    const srcH = hSrc > 0 ? hSrc : drawHeight;
    // A zero destination extent means "use the source extent" and a negative one is a
    // mirrored blit — both are legal output, so the clip is applied to the extent that
    // actually lands on the canvas rather than to the raw argument.
    const outW = wDest !== 0 ? wDest : absWidth;
    const outH = hDest !== 0 ? hDest : drawHeight;
    const dstX = outW < 0 ? xDest + outW : xDest;
    const dstY = outH < 0 ? yDest + outH : yDest;
    const dstW = Math.abs(outW), dstH = Math.abs(outH);
    // Clipping is DC state and applies to a DIB blit like any other output. putImageData
    // ignores the canvas clip, so the 1:1 path writes one rect of the clip REGION at a
    // time (via putImageData's own dirty-rect arguments) while the stretched path draws
    // through the clip.
    const clipRect = gdi.clipCopyRect(hdc, dstX, dstY, dstW, dstH);
    if (!clipRect) return true;
    if (srcW === outW && srcH === outH && xSrc === 0 && (ySrc === 0 || ySrc === uStartScan)) {
        gdi.forEachClipPart(hdc, dstX, dstY, dstW, dstH, (px, py, pw, ph) => {
            dcCtx.putImageData(imgData, xDest, yDest, px - xDest, py - yDest, pw, ph);
        });
    } else {
        // Need stretching: draw via temporary canvas
        const tmpCanvas = new OffscreenCanvas(absWidth, drawHeight);
        const tmpCtx = tmpCanvas.getContext('2d')!;
        tmpCtx.putImageData(imgData, 0, 0);
        const clipped = gdi.beginClipOn(hdc, dcCtx);
        dcCtx.drawImage(tmpCanvas, xSrc, 0, srcW, drawHeight, xDest, yDest, outW, outH);
        if (clipped) dcCtx.restore();
    }

    // Keep the DC's selected-bitmap backing canvas in sync, mirroring the writeback
    // bitBlt already does (context.ts ~line 1219). GetDIBits on a compatible bitmap
    // reads that backing canvas via getBitmapRenderedPixels — without this writeback,
    // pixels drawn through SetDIBitsToDevice/StretchDIBits land only on the DC canvas
    // and the bitmap canvas stays at its creation-time fill (black). That made HL's
    // owner-draw blend read a black "background" (the splash it had just blitted into
    // its per-button DC via SetDIBitsToDevice) and composite opaque black buttons.
    const linkedBitmapCanvas = (dcCtx.canvas as { __bitmapCanvas?: OffscreenCanvas }).__bitmapCanvas;
    if (linkedBitmapCanvas) {
        const bmCtx = linkedBitmapCanvas.getContext('2d') as OffscreenCanvasRenderingContext2D | null;
        if (bmCtx) {
            // Copied out of the (already clipped) DC canvas, so the clip governs it too.
            try {
                bmCtx.drawImage(dcCtx.canvas, clipRect.x, clipRect.y, clipRect.w, clipRect.h,
                    clipRect.x, clipRect.y, clipRect.w, clipRect.h);
            } catch { /* ignore writeback failures */ }
        }
    }

    // Mark DC state dirty (StretchDIBits / SetDIBitsToDevice drew real pixels).
    gdi.markDirty(hdc);
    const state = (gdi as any).hdcStates?.get(hdc);
    const overlayCanvas = gdi.getOverlayCanvas?.();
    if (overlayCanvas && dcCtx.canvas === overlayCanvas) {
        gdi.setOverlayDirty(true);
    }

    Logger.verbose(LogCategory.GDI32,
        `dibToCanvas: Drew ${absWidth}x${drawHeight}@${uStartScan}/${absHeight} ${biBitCount}bpp DIB to DC 0x${hdc.toString(16)} at (${xDest},${yDest})`);

    // A DIBSection selected into this DC has its guest bits as its pixel surface, so the
    // blit has to land there too (engines upload textures straight from ppvBits). The
    // source of truth is the DC canvas we just drew: it alone carries the destination
    // offset, the stretch and the clip, all three of which a copy straight out of the
    // decoded source buffer would lose — writing the whole bitmap from (0,0) and blanking
    // whatever the blit did not cover.
    const linkedBitmap = ((dcCtx.canvas as any).__linkedBitmap as number | undefined) ||
        ((state as any)?.hBitmap as number | undefined);
    if (linkedBitmap && linkedBitmap !== 0x80000009) {
        writeBackDibSectionRect(linkedBitmap, dcCtx, clipRect.x, clipRect.y, clipRect.w, clipRect.h);
    }

    return true;
}

/**
 * Populate a TEXTMETRICA structure in guest memory using actual Canvas TextMetrics
 * from the current font selected into the given HDC.
 *
 * TEXTMETRICA layout (offsets in bytes):
 *   +0  tmHeight            +4  tmAscent         +8  tmDescent
 *   +12 tmInternalLeading   +16 tmExternalLeading
 *   +20 tmAveCharWidth      +24 tmMaxCharWidth    +28 tmWeight
 *   +32 tmOverhang          +36 tmDigitizedAspectX +40 tmDigitizedAspectY
 *   +44 tmFirstChar (byte)  +45 tmLastChar        +46 tmDefaultChar  +47 tmBreakChar
 *   +48 tmItalic (byte)     +49 tmUnderlined      +50 tmStruckOut
 *   +51 tmPitchAndFamily    +52 tmCharSet
 */
function correctedTextWidth(ctx: TextMeasurer, text: string, deltas: number[] | null): number | undefined {
    if (!deltas) return undefined;
    const width = exactTextWidth(ctx, text);
    return width === undefined ? undefined : Math.max(0, Math.round(width + correctionTotal(deltas)));
}

/**
 * Measure text extent using the DC's current font, writing SIZE struct (cx, cy)
 */
function measureTextExtent(hdc: number, text: string, lpSize: number, mem: Uint8Array): void {
    const gdi = System.getInstance().gdiContext;
    const ctx = gdi.getMeasureContext(hdc);
    const extent = ctx ? measureWholeTextCached(ctx, text) : null;
    const deltas = ctx ? installedAdvanceCorrections(ctx, () => gdi.getSelectedFontFace(hdc), gdi.hdcStates?.get(hdc)?.fontSize ?? 0, text) : null;
    const exact = ctx ? correctedTextWidth(ctx, text, deltas) : undefined;
    Mem.writeUint32(lpSize, exact ?? extent?.width ?? text.length * 8);
    Mem.writeUint32(lpSize + 4, extent?.height ?? 16);
}

function writeTextMetrics(hdc: number, lptm: number, mem: Uint8Array, wide = false): void {
    const gdi = System.getInstance().gdiContext;
    const dcCtx = gdi.getMeasureContext(hdc);

    // Defaults (fallback when no DC / measureText unavailable)
    let { ascent, descent, aveWidth, maxWidth } = { ascent: 13, descent: 3, aveWidth: 8, maxWidth: 12 };

    if (dcCtx) {
        ({ ascent, descent, aveWidth, maxWidth } = measureTextMetricsCached(
            dcCtx, { ascent, descent, aveWidth, maxWidth }));
    }
    const height = ascent + descent;
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

    view.setInt32(lptm,      height,  true); // tmHeight
    view.setInt32(lptm +  4, ascent,  true); // tmAscent
    view.setInt32(lptm +  8, descent, true); // tmDescent
    view.setInt32(lptm + 12, 0,       true); // tmInternalLeading
    // An installed font states its own line gap; the estimate stands in for the faces whose tables we do not hold.
    const leadingEm = installedFontExternalLeadingEm(gdi.getSelectedFontFace(hdc));
    const externalLeading = leadingEm !== null
        ? Math.round(leadingEm * (gdi.hdcStates.get(hdc)?.fontSize ?? height))
        : Math.round(ascent * 0.15);
    view.setInt32(lptm + 16, externalLeading, true); // tmExternalLeading
    view.setInt32(lptm + 20, aveWidth, true); // tmAveCharWidth
    view.setInt32(lptm + 24, maxWidth, true); // tmMaxCharWidth
    view.setInt32(lptm + 28, 400,      true); // tmWeight (FW_NORMAL)
    view.setInt32(lptm + 32, 0,        true); // tmOverhang
    view.setInt32(lptm + 36, 96,       true); // tmDigitizedAspectX (96 dpi)
    view.setInt32(lptm + 40, 96,       true); // tmDigitizedAspectY (96 dpi)
    if (wide) {
        view.setUint16(lptm + 44, 0x20, true);
        view.setUint16(lptm + 46, 0xFF, true);
        view.setUint16(lptm + 48, 0x20, true);
        view.setUint16(lptm + 50, 0x20, true);
    } else {
        view.setUint8(lptm + 44, 0x20);
        view.setUint8(lptm + 45, 0xFF);
        view.setUint8(lptm + 46, 0x20);
        view.setUint8(lptm + 47, 0x20);
    }
    const flags = lptm + (wide ? 52 : 48);
    view.setUint8(flags, 0);
    view.setUint8(flags + 1, 0);
    view.setUint8(flags + 2, 0);
    view.setUint8(flags + 3, 0x22);
    view.setUint8(flags + 4, 0);
}

export interface PaintingModuleState {
    pixelFormatByHdc: Array<[number, number]>;
    lastGetDIBitsBuffer: { address: number; width: number; height: number } | null;
}

export function capturePaintingModuleState(): PaintingModuleState {
    return { pixelFormatByHdc: [...pixelFormatByHdc], lastGetDIBitsBuffer: lastGetDIBitsBuffer ? { ...lastGetDIBitsBuffer } : null };
}

export function restorePaintingModuleState(s: PaintingModuleState): void {
    pixelFormatByHdc.clear();
    for (const [h, f] of s.pixelFormatByHdc) pixelFormatByHdc.set(h, f);
    lastGetDIBitsBuffer = s.lastGetDIBitsBuffer ? { ...s.lastGetDIBitsBuffer } : null;
}

export interface PaletteState {
    palettes: Array<[number, Uint8Array]>;
    nextPaletteHandle: number;
    dcPalette: Array<[number, number]>;
}

export function createPaintingExports(): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};
    registerGlyphOutlineExports(exports);

    Object.assign(exports, exports32({ ...CONTEXT_EXPORTS, ...OBJECT_EXPORTS, ...SHAPE_EXPORTS, ...BITMAP_EXPORTS, ...DIB_EXPORTS }, gdiGuest32));

    exports['GdiSetBatchLimit'] = (ctx, mem, args): number => {
        const limit = args[0];
        void limit;
        return 0; // Stub: no batching, return previous limit (0)
    };

    // int ChoosePixelFormat(HDC hdc, const PIXELFORMATDESCRIPTOR *ppfd)
    exports['ChoosePixelFormat'] = (ctx, mem, args): number => {
        const hdc = args[0] >>> 0;
        const ppfd = args[1] >>> 0;
        const format = chooseWglPixelFormat(mem, ppfd);
        Logger.verbose(LogCategory.GDI32, `ChoosePixelFormat(hdc=0x${hdc.toString(16)}, ppfd=0x${ppfd.toString(16)}) -> ${format}`);
        return format;
    };

    // BOOL SetPixelFormat(HDC hdc, int format, const PIXELFORMATDESCRIPTOR *ppfd)
    exports['SetPixelFormat'] = (ctx, mem, args): number => {
        const hdc = args[0] >>> 0;
        const format = args[1] | 0;
        const ppfd = args[2] >>> 0;
        if (!setWglPixelFormat(hdc, format)) {
            Logger.warn(LogCategory.GDI32, `SetPixelFormat(hdc=0x${hdc.toString(16)}, format=${format}, ppfd=0x${ppfd.toString(16)}) -> FALSE`);
            return 0;
        }
        Logger.verbose(LogCategory.GDI32, `SetPixelFormat(hdc=0x${hdc.toString(16)}, format=${format}, ppfd=0x${ppfd.toString(16)}) -> TRUE`);
        return 1;
    };

    // int DescribePixelFormat(HDC hdc, int iPixelFormat, UINT nBytes, LPPIXELFORMATDESCRIPTOR ppfd)
    exports['DescribePixelFormat'] = (ctx, mem, args): number => {
        const hdc = args[0] >>> 0;
        const iPixelFormat = args[1] | 0;
        const nBytes = args[2] >>> 0;
        const ppfd = args[3] >>> 0;
        const result = describeWglPixelFormat(mem, iPixelFormat, nBytes, ppfd);
        Logger.verbose(
            LogCategory.GDI32,
            `DescribePixelFormat(hdc=0x${hdc.toString(16)}, fmt=${iPixelFormat}, nBytes=${nBytes}, ppfd=0x${ppfd.toString(16)}) -> ${result}`
        );
        return result;
    };

    // int GetPixelFormat(HDC hdc)
    exports['GetPixelFormat'] = (ctx, mem, args): number => {
        const hdc = args[0] >>> 0;
        const format = getWglPixelFormat(hdc);
        Logger.verbose(LogCategory.GDI32, `GetPixelFormat(hdc=0x${hdc.toString(16)}) -> ${format}`);
        return format;
    };

    // BOOL SwapBuffers(HDC hdc)
    exports['SwapBuffers'] = (ctx, mem, args): number | Promise<number> => {
        const hdc = args[0] >>> 0;
        // Delegate to OpenGL presenter if an OpenGL context is current
        const gl32 = System.getInstance().process?.getModule("opengl32") as any;
        if (gl32) {
            const glCtx = gl32.getContext?.();
            if (glCtx?.presenter) {
                Logger.verbose(LogCategory.GDI32, `SwapBuffers(hdc=0x${hdc.toString(16)}) -> GL present`);
                const pending = glCtx.presenter.present() as Promise<void> | undefined;
                return pending ? pending.then(() => 1) : 1;
            }
        }
        Logger.log(LogCategory.GDI32, `SwapBuffers(hdc=0x${hdc.toString(16)}) -> TRUE (no GL ctx)`);
        return 1;
    };

    exports['TextOutA'] = (ctx, mem, args): number => {
        const hdc = args[0];
        const x = args[1] | 0; // signed
        const y = args[2] | 0; // signed
        const lpString = args[3];
        const c = args[4];

        const text = Marshaler.readStringN(mem, lpString, c);
        Logger.verbose(LogCategory.GDI32, `TextOutA: '${text}' at (${x},${y})`);

        const success = System.getInstance().gdiContext.textOut(hdc, x, y, text);
        return success ? 1 : 0;
    };

    exports['TextOutW'] = (ctx, mem, args): number => {
        const hdc = args[0];
        const x = args[1] | 0; // signed
        const y = args[2] | 0; // signed
        const lpString = args[3];
        const c = args[4];

        const text = Marshaler.readWideString(mem, lpString);
        // Limit to c characters if specified
        const limitedText = c > 0 ? text.substring(0, c) : text;
        Logger.verbose(LogCategory.GDI32, `TextOutW: '${limitedText}' at (${x},${y})`);

        const success = System.getInstance().gdiContext.textOut(hdc, x, y, limitedText);
        return success ? 1 : 0;
    };

    exports['SetTextAlign'] = (ctx, mem, args): number => {
        return System.getInstance().gdiContext.setTextAlign(args[0], args[1]);
    };

    exports['GetTextAlign'] = (ctx, mem, args): number => {
        return System.getInstance().gdiContext.getTextAlign(args[0]);
    };

    exports['CreateFontW'] = (ctx, mem, args): number => {
        const height = args[0];
        const width = args[1];
        const escapement = args[2];
        const weight = args[4];
        const italic = args[5];
        const charSet = args[8] & 0xff;
        const quality = args[11];
        const faceNamePtr = args[13];

        const faceName = Marshaler.readWideString(mem, faceNamePtr);
        const hFont = System.getInstance().gdiContext.createFont(
            height, width, weight, italic !== 0, faceName, escapement, quality, charSet
        );

        Logger.verbose(LogCategory.GDI32, `CreateFontW height=${height} weight=${weight} face='${faceName}' -> 0x${hFont.toString(16)}`);
        return hFont;
    };

    exports['CreateFontA'] = (ctx, mem, args): number => {
        const height = args[0];
        const width = args[1];
        const escapement = args[2];
        const weight = args[4];
        const italic = args[5];
        const charSet = args[8] & 0xff;
        const quality = args[11];
        const faceNamePtr = args[13];

        const faceName = Marshaler.readString(mem, faceNamePtr);
        const hFont = System.getInstance().gdiContext.createFont(
            height, width, weight, italic !== 0, faceName, escapement, quality, charSet
        );

        Logger.verbose(LogCategory.GDI32, `CreateFontA height=${height} weight=${weight} face='${faceName}' -> 0x${hFont.toString(16)}`);
        return hFont;
    };

    exports['CreateFontIndirectW'] = (ctx, mem, args): number => {
        const lplf = args[0]; // Pointer to LOGFONTW structure

        if (!lplf) {
            Logger.warn(LogCategory.GDI32, 'CreateFontIndirectW: NULL pointer');
            return 0;
        }

        // Read LOGFONTW structure from memory
        // LOGFONTW structure layout (92 bytes):
        //   lfHeight: LONG (i32) - offset 0
        //   lfWidth: LONG (i32) - offset 4
        //   lfEscapement: LONG (i32) - offset 8
        //   lfOrientation: LONG (i32) - offset 12
        //   lfWeight: LONG (i32) - offset 16
        //   lfItalic: BYTE (u8) - offset 20
        //   lfUnderline: BYTE (u8) - offset 21
        //   lfStrikeOut: BYTE (u8) - offset 22
        //   lfCharSet: BYTE (u8) - offset 23
        //   lfOutPrecision: BYTE (u8) - offset 24
        //   lfClipPrecision: BYTE (u8) - offset 25
        //   lfQuality: BYTE (u8) - offset 26
        //   lfPitchAndFamily: BYTE (u8) - offset 27
        //   lfFaceName: WCHAR[32] (64 bytes) - offset 28

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const lfHeight = view.getInt32(lplf, true);
        const lfWidth = view.getInt32(lplf + 4, true);
        const lfEscapement = view.getInt32(lplf + 8, true);
        const lfWeight = view.getInt32(lplf + 16, true);
        const lfItalic = mem[lplf + 20] !== 0;
        const lfCharSet = mem[lplf + 23];
        const lfQuality = mem[lplf + 26];
        const lfFaceNamePtr = lplf + 28;

        // Read face name (wide string, max 32 characters = 64 bytes)
        const faceName = Marshaler.readWideString(mem, lfFaceNamePtr);

        Logger.verbose(LogCategory.GDI32, `CreateFontIndirectW: height=${lfHeight} width=${lfWidth} weight=${lfWeight} italic=${lfItalic} escapement=${lfEscapement} face='${faceName}'`);

        const hFont = System.getInstance().gdiContext.createFont(
            lfHeight, lfWidth, lfWeight, lfItalic, faceName, lfEscapement, lfQuality, lfCharSet
        );

        return hFont;
    };

    // CreateFontIndirect (without W) - in Unicode builds, this is a macro that expands to CreateFontIndirectW
    exports['CreateFontIndirect'] = exports['CreateFontIndirectW'];

    // CreateFontIndirectA — LOGFONTA: identical numeric fields, but lfFaceName is CHAR[32]
    // (ANSI) at offset 28 (struct is 60 bytes vs 92 for W). MFC ANSI builds use this.
    exports['CreateFontIndirectA'] = (ctx, mem, args): number => {
        const lplf = args[0];
        if (!lplf) {
            Logger.warn(LogCategory.GDI32, 'CreateFontIndirectA: NULL pointer');
            return 0;
        }
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const lfHeight = view.getInt32(lplf, true);
        const lfWidth = view.getInt32(lplf + 4, true);
        const lfEscapement = view.getInt32(lplf + 8, true);
        const lfWeight = view.getInt32(lplf + 16, true);
        const lfItalic = mem[lplf + 20] !== 0;
        const lfCharSet = mem[lplf + 23];
        const lfQuality = mem[lplf + 26];
        const faceName = Marshaler.readString(mem, lplf + 28);
        Logger.verbose(LogCategory.GDI32, `CreateFontIndirectA: height=${lfHeight} width=${lfWidth} weight=${lfWeight} italic=${lfItalic} escapement=${lfEscapement} face='${faceName}'`);
        return System.getInstance().gdiContext.createFont(
            lfHeight, lfWidth, lfWeight, lfItalic, faceName, lfEscapement, lfQuality, lfCharSet
        );
    };

    exports['GetObjectType'] = (_ctx, _mem, args) => {
        const [handle] = args;
        const system = System.getInstance();
        const gdi = system.gdiContext;
        const dcType = gdi.getDCObjectType(handle);
        if (dcType) return dcType;
        const stock = isStockObject(handle);
        if ((handle >>> 0) === STOCK_DEFAULT_PALETTE || paletteStore.has(handle)) return 5; // OBJ_PAL
        if (isRegionHandle(handle)) return 8; // OBJ_REGION
        const object = stock ? getStockObject(handle) : gdi.objects.get(handle) ?? system.resourceProvider.getUserObject(handle);
        switch (object?.type) {
            case 'PEN': return 1;
            case 'BRUSH': return 2;
            case 'FONT': return 6;
            case 'BITMAP': return 7;
            default: return 0;
        }
    };

    exports['GetBitmapDimensionEx'] = (_ctx, mem, args) => {
        const [handle, out] = args;
        const bitmap = System.getInstance().resourceProvider.getUserObject(handle);
        if (bitmap?.type !== 'BITMAP' || !isValidAddress(mem, out, 8, 'rw')) return 0;
        Mem.writeUint32(out, bitmap.logicalWidth ?? 0);
        Mem.writeUint32(out + 4, bitmap.logicalHeight ?? 0);
        return 1;
    };

    exports['SetBitmapDimensionEx'] = (_ctx, mem, args) => {
        const [handle, width, height, out] = args;
        const bitmap = System.getInstance().resourceProvider.getUserObject(handle);
        if (bitmap?.type !== 'BITMAP' || (out && !isValidAddress(mem, out, 8, 'rw'))) return 0;
        if (out) {
            Mem.writeUint32(out, bitmap.logicalWidth ?? 0);
            Mem.writeUint32(out + 4, bitmap.logicalHeight ?? 0);
        }
        bitmap.logicalWidth = width | 0;
        bitmap.logicalHeight = height | 0;
        return 1;
    };

    // GetObjectA - for fonts writes LOGFONTA (60 bytes, CHAR lfFaceName[32])
    exports['GetObjectA'] = (ctx, mem, args): number => {
        const hgdiobj = args[0];
        const cbBuffer = args[1];
        const lpvObject = args[2];

        Logger.verbose(LogCategory.GDI32, `GetObjectA called: hgdiobj=0x${hgdiobj.toString(16)}, cbBuffer=${cbBuffer}, lpvObject=0x${lpvObject.toString(16)}`);

        const result = System.getInstance().gdiContext.getObject(hgdiobj, cbBuffer, lpvObject, mem, /*isUnicode*/ false);
        Logger.verbose(LogCategory.GDI32, `GetObjectA -> ${result}`);
        return result;
    };

    // GetObjectW - for fonts writes LOGFONTW (92 bytes, WCHAR lfFaceName[32])
    exports['GetObjectW'] = (ctx, mem, args): number => {
        const hgdiobj = args[0];
        const cbBuffer = args[1];
        const lpvObject = args[2];

        Logger.verbose(LogCategory.GDI32, `GetObjectW called: hgdiobj=0x${hgdiobj.toString(16)}, cbBuffer=${cbBuffer}, lpvObject=0x${lpvObject.toString(16)}`);

        const result = System.getInstance().gdiContext.getObject(hgdiobj, cbBuffer, lpvObject, mem, /*isUnicode*/ true);
        Logger.verbose(LogCategory.GDI32, `GetObjectW -> ${result}`);
        return result;
    };

    // GetPixel - get pixel color
    exports['GetPixel'] = (ctx, mem, args): number => {
        const hdc = args[0];
        const x = args[1] | 0; // signed
        const y = args[2] | 0; // signed

        // Track HDC usage for profiling
        if (profiler.isEnabled()) {
            let stats = getPixelHdcStats.get(hdc);
            if (!stats) {
                stats = { count: 0, maxX: 0, maxY: 0 };
                getPixelHdcStats.set(hdc, stats);
                profiler.increment('GetPixel', 'uniqueHDCs', 1);
            }
            stats.count++;
            stats.maxX = Math.max(stats.maxX, x);
            stats.maxY = Math.max(stats.maxY, y);
        }

        return getPixel(gdiGuest32, hdc, x, y);
    };

    // int GetDIBits(HDC, HBITMAP, UINT start, UINT cLines, LPVOID lpvBits, LPBITMAPINFO lpbmi, UINT usage)
    exports['GetDIBits'] = (ctx, mem, args): number => {
        const [hdc, hbm, start, lines, bits, header, usage] = args.map(arg => arg >>> 0) as [number, number, number, number, number, number, number];
        const gdi = System.getInstance().gdiContext;
        let bitmap = SystemResourceProvider.getInstance().getUserObject(hbm) as any;
        // A window's DC that has the default bitmap draws on its own canvas: an owner-draw button
        // reads the background that its parent has painted there.
        if (hbm === gdi.getDCSelectedBitmap(hdc) && gdi.hasWindowBlit(hdc)) {
            const surface = gdi.getDCSurfacePixels(hdc);
            if (surface) bitmap = { type: 'BITMAP', width: surface.width, height: surface.height, pixels: surface.data };
        }
        if (bitmap?.type !== 'BITMAP' || !(bitmap.width > 0) || !(bitmap.height > 0)) {
            Logger.warn(LogCategory.GDI32, `GetDIBits: no bitmap 0x${hbm.toString(16)}`);
            return 0;
        }
        const { width, height, dibBpp, dibStride, bitsPtr, dibPalette, dibMasks } = bitmap, topDown = !!bitmap.dibTopDown;
        const isSection = bitsPtr && dibStride > 0, bpp: number = isSection ? dibBpp ?? 32 : bitmap.bmBpp ?? 32, memory = gdiGuest32.memory;
        const bytes = toPlainGuestMemory(mem);
        const rgba = (): ArrayLike<number> | null => {
            if (isSection) {
                const pixels = readDibSectionRgbaGeneric(bytes, bitsPtr, width, height, dibStride, topDown, bpp, dibPalette, dibMasks, 0, height);
                // Only 32 bits have a fourth byte.
                if (pixels && bpp !== 32) for (let i = 3; i < pixels.length; i += 4) pixels[i] = 0;
                return pixels;
            }
            // The canvas has what was drawn on a bitmap, its pixels are those that it began with.
            const { pixels } = bitmap, drawn = bitmap.compatibleBitmap ? gdi.getBitmapRenderedPixels(hbm) : null;
            return drawn ?? (pixels instanceof ArrayBuffer ? new Uint8Array(pixels) : pixels ?? null);
        };
        const dumpName = (globalThis as any).__gdibDumpName;
        if (dumpName) {
            (globalThis as any).__gdibDumpName = undefined;
            const pixels = rgba();
            if (pixels) dumpRgbaToPng(`${dumpName}_${width}x${height}_hbm${hbm.toString(16)}`, pixels as Uint8Array, width, height);
        }
        const copied = getDib(memory, {
            width, height, bpp, rgba,
            colors: bpp > 8 ? undefined : isSection ? dibPalette && Array.from(dibPalette as Uint32Array, color => color & 0xffffff) : bpp === 1 ? [0, 0xffffff] : undefined,
            rows: isSection && !(bpp === 16 && dibMasks) && !(bpp === 32 && dibMasks && dibMasks[0] !== 0xff0000) ? { bytes, offset: bitsPtr, stride: dibStride, topDown } : undefined,
        }, start | 0, lines, bits, header, usage, () => {
            const entries = defaultColorTable8();
            return Array.from({ length: 256 }, (_, i) => entries[4 * i]! << 16 | entries[4 * i + 1]! << 8 | entries[4 * i + 2]!);
        });
        if (bits && copied) lastGetDIBitsBuffer = { address: bits, width, height };
        Logger.verbose(LogCategory.GDI32, `GetDIBits(hdc=0x${hdc.toString(16)}, hbm=0x${hbm.toString(16)}, start=${start}, lines=${lines}, bits=0x${bits.toString(16)}) -> ${copied}`);
        return copied;
    };

    // GetDIBColorTable - get DIB color table
    exports['GetDIBColorTable'] = (ctx, mem, args): number => {
        const hdc = args[0];
        const uStartIndex = args[1];
        const cEntries = args[2];
        const pColors = args[3];
        
        Logger.log(LogCategory.GDI32, `GetDIBColorTable called: hdc=0x${hdc.toString(16)}, uStartIndex=${uStartIndex}, cEntries=${cEntries}, pColors=0x${pColors.toString(16)}`);
        
        if (!pColors) {
            Logger.warn(LogCategory.GDI32, 'GetDIBColorTable: NULL pColors pointer');
            return 0;
        }

        // Get bitmap handle from HDC
        const gdiContext = System.getInstance().gdiContext;
        const hdcState = (gdiContext as any).hdcStates?.get(hdc);
        if (!hdcState) {
            Logger.warn(LogCategory.GDI32, `GetDIBColorTable: Invalid HDC 0x${hdc.toString(16)}`);
            return 0;
        }

        // Get bitmap handle from HDC state
        const hdcCtx = (gdiContext as any).contexts?.get(hdc);
        const hBitmap = hdcState.hBitmap || (hdcCtx?.canvas as any)?.__bitmapHandle;
        if (!hBitmap) {
            Logger.verbose(LogCategory.GDI32, `GetDIBColorTable: HDC 0x${hdc.toString(16)} has no bitmap selected`);
            return 0;
        }

        // Get bitmap from SystemResourceProvider. DIBSections carry dibPalette
        // (0xAARRGGBB — the SetDIBColorTable/resolveBitmapRgba layout); LoadImage
        // bitmaps may carry the legacy palette field (0xAABBGGRR) instead.
        const userObj = SystemResourceProvider.getInstance().getUserObject(hBitmap);
        const dibPalette = userObj?.type === 'BITMAP' ? userObj.dibPalette as Uint32Array | undefined : undefined;
        const legacyPalette = userObj?.type === 'BITMAP' ? userObj.palette as Uint32Array | undefined : undefined;
        const palette = dibPalette ?? legacyPalette;
        if (!palette) {
            Logger.verbose(LogCategory.GDI32, `GetDIBColorTable: Bitmap 0x${hBitmap.toString(16)} has no color table (type=${userObj?.type})`);
            return 0;
        }
        const paletteSize = palette.length;

        // Validate indices
        if (uStartIndex >= paletteSize) {
            Logger.warn(LogCategory.GDI32, `GetDIBColorTable: Start index ${uStartIndex} >= palette size ${paletteSize}`);
            return 0;
        }

        const actualCount = Math.min(cEntries, paletteSize - uStartIndex);
        if (actualCount <= 0) {
            Logger.warn(LogCategory.GDI32, `GetDIBColorTable: Invalid count ${cEntries}, start=${uStartIndex}, palette size=${paletteSize}`);
            return 0;
        }

        // Write RGBQUAD entries (B, G, R, reserved).
        const isArgb = palette === dibPalette; // 0xAARRGGBB; legacy is 0xAABBGGRR
        for (let i = 0; i < actualCount; i++) {
            const color = palette[uStartIndex + i];
            const r = (isArgb ? color >> 16 : color) & 0xFF;
            const g = (color >> 8) & 0xFF;
            const b = (isArgb ? color : color >> 16) & 0xFF;
            const offset = pColors + i * 4;
            mem[offset] = b;
            mem[offset + 1] = g;
            mem[offset + 2] = r;
            mem[offset + 3] = 0;
        }

        Logger.verbose(LogCategory.GDI32, `GetDIBColorTable: Returned ${actualCount} palette entries (start=${uStartIndex}, total=${paletteSize})`);
        return actualCount;
    };

    // SetDIBColorTable - set DIB color table entries
    exports['SetDIBColorTable'] = (ctx, mem, args): number => {
        const hdc = args[0];
        const uStartIndex = args[1];
        const cEntries = args[2];
        const pColors = args[3];

        Logger.log(LogCategory.GDI32, `SetDIBColorTable(hdc=0x${hdc.toString(16)}, start=${uStartIndex}, count=${cEntries})`);

        if (!pColors || cEntries <= 0) return 0;

        const gdiContext = System.getInstance().gdiContext;
        const hdcState = (gdiContext as any).hdcStates?.get(hdc);
        if (!hdcState) return 0;

        const hdcCtx = (gdiContext as any).contexts?.get(hdc);
        const hBitmap = hdcState.hBitmap || (hdcCtx?.canvas as any)?.__bitmapHandle;
        if (!hBitmap) return 0;

        const userObj = SystemResourceProvider.getInstance().getUserObject(hBitmap);
        if (!userObj || userObj.type !== 'BITMAP') {
            return cEntries;
        }
        const palette = userObj.dibPalette as Uint32Array | undefined;
        if (!palette) {
            return cEntries; // 16/24/32bpp DIBs have no color table — report success
        }
        if (uStartIndex >= palette.length) return 0;

        const actualCount = Math.min(cEntries, palette.length - uStartIndex);

        // Same 0xAARRGGBB layout resolveBitmapRgba decodes.
        for (let i = 0; i < actualCount; i++) {
            const offset = pColors + i * 4;
            const b = mem[offset];
            const g = mem[offset + 1];
            const r = mem[offset + 2];
            palette[uStartIndex + i] = 0xff000000 | (r << 16) | (g << 8) | b;
        }

        // The bitmap may already be selected into this DC — re-materialize so
        // reads through the DC see the new color table.
        gdiContext.refreshDibSectionCanvas(hBitmap);
        const dcCtx = (gdiContext as any).contexts?.get(hdc);
        const bmpDC = (gdiContext as any).bitmapDCCache?.get(hBitmap);
        const bmpCtx = bmpDC !== undefined ? (gdiContext as any).contexts?.get(bmpDC) : undefined;
        if (dcCtx && bmpCtx && hdcState.hBitmap === hBitmap) {
            dcCtx.clearRect(0, 0, dcCtx.canvas.width, dcCtx.canvas.height);
            dcCtx.drawImage(bmpCtx.canvas, 0, 0);
            (gdiContext as any).invalidateImageDataCache?.(hdc);
        }

        return actualCount;
    };

    // --- Palette management ---
    // Store palette entries keyed by handle
    // handle -> PALETTEENTRY[palNumEntries] (R,G,B,flags); the length IS the palette size.
    // @participant(gdi32-palettes)
    const paletteStore = new Map<number, Uint8Array>();
    // @participant(gdi32-palettes)
    let nextPaletteHandle = 0x50000001;
    // @participant(gdi32-palettes)
    const dcPalette = new Map<number, number>(); // hdc -> hPal
    if (savestatesEnabled()) savestateParticipants.add({
        id: 'gdi32-palettes', version: 1, order: 46,
        schema: stateKeys<PaletteState>({ palettes: true, nextPaletteHandle: true, dcPalette: true }),
        capture: () => {
            const state: PaletteState = {
                palettes: [...paletteStore].map(([h, entries]) => [h, entries.slice()]),
                nextPaletteHandle,
                dcPalette: [...dcPalette],
            };
            return state as unknown as SaveValue;
        },
        restore: (saved) => {
            const s = saved as unknown as PaletteState;
            paletteStore.clear();
            for (const [h, entries] of s.palettes) paletteStore.set(h, entries.slice());
            nextPaletteHandle = s.nextPaletteHandle;
            dcPalette.clear();
            for (const [hdc, h] of s.dcPalette) dcPalette.set(hdc, h);
        },
    });

    const PC_RESERVED = 0x01;
    const STOCK_DEFAULT_PALETTE = (0x80000000 | 15) >>> 0; // GetStockObject(DEFAULT_PALETTE)

    /** The 20 static system colours, R,G,B triples: indices 0-9 then 246-255. */
    const STATIC_SYSTEM_COLORS = [
        0x000000, 0x800000, 0x008000, 0x808000, 0x000080,
        0x800080, 0x008080, 0xc0c0c0, 0xc0dcc0, 0xa6caf0,
        0xfffbf0, 0xa0a0a4, 0x808080, 0xff0000, 0x00ff00,
        0xffff00, 0x0000ff, 0xff00ff, 0x00ffff, 0xffffff,
    ];

    /**
     * The default 8bpp colour table — the halftone palette every DIB and
     * CreateHalftonePalette is measured against: a 4x8x8 blue/green/red cube with the
     * 20 static system colours stamped over indices 0-9 and 246-255.
     */
    // @transient(constant table, built on first use)
    let cachedHalftoneEntries: Uint8Array | null = null;
    function defaultColorTable8(): Uint8Array {
        if (cachedHalftoneEntries) return cachedHalftoneEntries;
        const entries = new Uint8Array(256 * 4); // PALETTEENTRY[256]: R,G,B,flags
        for (let i = 0; i < 256; i++) {
            entries[i * 4] = (i & 7) * 0x20;             // peRed
            entries[i * 4 + 1] = ((i >> 3) & 7) * 0x20;  // peGreen
            entries[i * 4 + 2] = (i >> 6) * 0x40;        // peBlue
        }
        for (let n = 0; n < STATIC_SYSTEM_COLORS.length; n++) {
            const i = n < 10 ? n : 246 + (n - 10);
            const rgb = STATIC_SYSTEM_COLORS[n];
            entries[i * 4] = (rgb >> 16) & 0xff;
            entries[i * 4 + 1] = (rgb >> 8) & 0xff;
            entries[i * 4 + 2] = rgb & 0xff;
        }
        cachedHalftoneEntries = entries;
        return entries;
    }

    // CreateHalftonePalette - the standard 256-colour halftone palette. Apps that load a
    // >256-colour DIB take this branch instead of building a palette from the colour
    // table, and then Select/RealizePalette it before every blit; a failed create is an
    // HPALETTE of 0 that poisons the whole draw path.
    exports['CreateHalftonePalette'] = (ctx, mem, args): number => {
        const hdc = args[0] >>> 0;
        const handle = nextPaletteHandle++;
        paletteStore.set(handle, new Uint8Array(defaultColorTable8()));
        Logger.verbose(LogCategory.GDI32,
            `CreateHalftonePalette(hdc=0x${hdc.toString(16)}) -> 0x${handle.toString(16)}`);
        return handle;
    };

    // CreatePalette - creates a logical palette
    exports['CreatePalette'] = (ctx, mem, args): number => {
        const plpal = args[0]; // pointer to LOGPALETTE
        // LOGPALETTE: WORD palVersion (offset 0), WORD palNumEntries (offset 2), PALETTEENTRY[] (offset 4)
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const numEntries = view.getUint16(plpal + 2, true);
        const count = Math.min(numEntries, 256);
        const entries = new Uint8Array(count * 4);
        entries.set(mem.subarray(plpal + 4, plpal + 4 + count * 4), 0);
        const handle = nextPaletteHandle++;
        paletteStore.set(handle, entries);
        Logger.verbose(LogCategory.GDI32, `CreatePalette(plpal=0x${plpal.toString(16)}, ${count} entries) -> 0x${handle.toString(16)}`);
        return handle;
    };

    // SelectPalette - selects a palette into a device context
    exports['SelectPalette'] = (ctx, mem, args): number => {
        const hdc = args[0];
        const hPal = args[1];
        const bForceBkgd = args[2];
        const prev = dcPalette.get(hdc) || 0;
        dcPalette.set(hdc, hPal);
        Logger.verbose(LogCategory.GDI32, `SelectPalette(hdc=0x${hdc.toString(16)}, hPal=0x${hPal.toString(16)}) -> prev=0x${prev.toString(16)}`);
        return prev;
    };

    // RealizePalette - maps palette entries to system palette
    exports['RealizePalette'] = (ctx, mem, args): number => {
        const hdc = args[0];
        const hPal = dcPalette.get(hdc) || 0;
        const entries = hPal ? paletteStore.get(hPal) : undefined;
        const count = entries ? entries.length >> 2 : 0;
        Logger.verbose(LogCategory.GDI32, `RealizePalette(hdc=0x${hdc.toString(16)}) -> ${count}`);
        return count;
    };

    // SetPaletteEntries - sets entries in a logical palette
    exports['SetPaletteEntries'] = (ctx, mem, args): number => {
        const hPal = args[0];
        const iStart = args[1];
        const cEntries = args[2];
        const pPalEntries = args[3]; // pointer to PALETTEENTRY array
        Logger.verbose(LogCategory.GDI32, `SetPaletteEntries(hPal=0x${hPal.toString(16)}, start=${iStart}, count=${cEntries}, ptr=0x${pPalEntries.toString(16)})`);

        let entries = paletteStore.get(hPal);
        if (!entries) {
            // Palette not created by us — create storage lazily
            entries = new Uint8Array(256 * 4);
            paletteStore.set(hPal, entries);
        }

        const end = Math.min(iStart + cEntries, entries.length >> 2);
        const count = end - iStart;
        if (count > 0 && pPalEntries) {
            entries.set(mem.subarray(pPalEntries, pPalEntries + count * 4), iStart * 4);
        }
        return count > 0 ? count : 0;
    };

    // BOOL AnimatePalette(HPALETTE, UINT iStart, UINT cEntries, const PALETTEENTRY*):
    // replaces the colour of the entries created with PC_RESERVED and leaves every other
    // entry, and every entry's flags, alone. Logical palettes never reach the screen here
    // (RealizePalette maps nothing — 8bpp DIBs present through their own colour table),
    // so there is no system-palette entry to update in place.
    exports['AnimatePalette'] = (ctx, mem, args): number => {
        const hPal = args[0] >>> 0;
        const iStart = args[1] >>> 0;
        const cEntries = args[2] >>> 0;
        const ppe = args[3] >>> 0;
        // The stock DEFAULT_PALETTE holds only static colours: nothing to animate.
        if (hPal === STOCK_DEFAULT_PALETTE) return 1;
        const entries = paletteStore.get(hPal);
        if (!entries) return 0;
        const size = entries.length >> 2;
        if (iStart >= size) return 0;
        const count = Math.min(cEntries, size - iStart);
        if (count > 0 && (!ppe || !isValidAddress(ppe, count * 4, 'r'))) return 0;
        let animated = 0;
        for (let i = 0; i < count; i++) {
            const off = (iStart + i) * 4;
            if (!(entries[off + 3] & PC_RESERVED)) continue;
            const src = ppe + i * 4;
            entries[off] = mem[src];
            entries[off + 1] = mem[src + 1];
            entries[off + 2] = mem[src + 2];
            animated++;
        }
        Logger.verbose(LogCategory.GDI32,
            `AnimatePalette(hPal=0x${hPal.toString(16)}, start=${iStart}, count=${cEntries}) -> ${animated} animated`);
        return 1;
    };

    // GetPaletteEntries - retrieves entries from a logical palette
    exports['GetPaletteEntries'] = (ctx, mem, args): number => {
        const hPal = args[0];
        const iStart = args[1];
        const cEntries = args[2];
        const pPalEntries = args[3]; // pointer to PALETTEENTRY array (output)
        Logger.verbose(LogCategory.GDI32, `GetPaletteEntries(hPal=0x${hPal.toString(16)}, start=${iStart}, count=${cEntries})`);

        const entries = paletteStore.get(hPal);
        if (!entries) {
            return 0;
        }

        // If pPalEntries is NULL, return the number of entries in the palette
        if (!pPalEntries) {
            return entries.length >> 2;
        }

        const end = Math.min(iStart + cEntries, entries.length >> 2);
        const count = end - iStart;
        if (count > 0) {
            mem.set(entries.subarray(iStart * 4, iStart * 4 + count * 4), pPalEntries);
        }
        return count > 0 ? count : 0;
    };

    // GetNearestPaletteIndex - index of palette entry closest to a COLORREF
    exports['GetNearestPaletteIndex'] = (ctx, mem, args): number => {
        const hPal = args[0];
        const colorRef = args[1] >>> 0;
        const targetR = colorRef & 0xff;
        const targetG = (colorRef >> 8) & 0xff;
        const targetB = (colorRef >> 16) & 0xff;

        const entries = paletteStore.get(hPal);
        if (!entries) {
            Logger.verbose(LogCategory.GDI32,
                `GetNearestPaletteIndex(hPal=0x${hPal.toString(16)}, color=0x${colorRef.toString(16)}) -> CLR_INVALID`);
            return 0xffffffff;
        }

        let bestIndex = 0;
        let bestDist = Number.MAX_SAFE_INTEGER;
        for (let i = 0; i < entries.length >> 2; i++) {
            const off = i * 4;
            const dr = entries[off] - targetR;
            const dg = entries[off + 1] - targetG;
            const db = entries[off + 2] - targetB;
            const dist = dr * dr + dg * dg + db * db;
            if (dist < bestDist) {
                bestDist = dist;
                bestIndex = i;
            }
        }

        Logger.verbose(LogCategory.GDI32,
            `GetNearestPaletteIndex(hPal=0x${hPal.toString(16)}, color=0x${colorRef.toString(16)}) -> ${bestIndex}`);
        return bestIndex;
    };

    exports['GetSystemPaletteUse'] = (ctx, mem, args): number => {
        const use = System.getInstance().gdiContext.systemPaletteUse;
        Logger.verbose(LogCategory.GDI32, `GetSystemPaletteUse(hdc=0x${args[0].toString(16)}) -> ${use}`);
        return use;
    };
    // UINT SetSystemPaletteUse(HDC, UINT uUsage): the previous usage, or SYSPAL_ERROR (0)
    // for a value that is not one of the three.
    exports['SetSystemPaletteUse'] = (ctx, mem, args): number => {
        const use = args[1] >>> 0;
        if (use < 1 || use > 3) return 0;
        const gdi = System.getInstance().gdiContext;
        const previous = gdi.systemPaletteUse;
        gdi.systemPaletteUse = use;
        Logger.verbose(LogCategory.GDI32, `SetSystemPaletteUse(hdc=0x${args[0].toString(16)}, ${use}) -> ${previous}`);
        return previous;
    };

    // GetSystemPaletteEntries - retrieves system palette entries
    exports['GetSystemPaletteEntries'] = (ctx, mem, args): number => {
        const hdc = args[0];
        const iStart = args[1];
        const cEntries = args[2];
        const pPalEntries = args[3];
        Logger.verbose(LogCategory.GDI32, `GetSystemPaletteEntries(hdc=0x${hdc.toString(16)}, start=${iStart}, count=${cEntries})`);
        // Return 0 (no palette entries for non-paletted display)
        return 0;
    };

    exports['SetDIBits'] = (_ctx, mem, args): number => {
        const [hdc, bitmap, start, count, bits, bmi, colorUse] = args;
        const system = System.getInstance();
        const gdi = system.gdiContext;
        const target = system.resourceProvider.getUserObject(bitmap);
        if (target?.type !== 'BITMAP' || target.loading || gdi.isBitmapSelected(bitmap)) return 0;
        if (colorUse > 1 || !isValidAddress(mem, bmi, 40, 'r') || !bits || !count) return 0;

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const headerSize = view.getUint32(bmi, true);
        const width = view.getInt32(bmi + 4, true);
        const signedHeight = view.getInt32(bmi + 8, true);
        const height = Math.abs(signedHeight);
        const bpp = view.getUint16(bmi + 14, true);
        const compression = view.getUint32(bmi + 16, true);
        const colorsUsed = view.getUint32(bmi + 32, true);
        if (headerSize < 40 || width <= 0 || !height || width * height > MAX_DIB_PIXELS
            || view.getUint16(bmi + 12, true) !== 1
            || ![1, 4, 8, 16, 24, 32].includes(bpp)) return 0;
        if (compression !== 0 && compression !== 3 && compression !== 1 && compression !== 2) return 0;
        if (compression === 3 && bpp !== 16 && bpp !== 32) return 0;
        if ((compression === 1 || compression === 2) && (signedHeight < 0 || bpp !== (compression === 1 ? 8 : 4))) return 0;

        const rle = compression === 1 || compression === 2;
        const scanStart = rle ? 0 : start >>> 0;
        if (scanStart >= height) return 0;
        const rows = rle ? height : Math.min(count >>> 0, height - scanStart);
        const bitSize = rle ? view.getUint32(bmi + 20, true) : Math.ceil(width * bpp / 32) * 4 * rows;
        if (!bitSize || bits + bitSize > mem.length || !isValidAddress(mem, bits, bitSize, 'r')) return 0;
        const numColors = bpp <= 8 ? colorsUsed || 1 << bpp : 0;
        const table = bmi + headerSize;
        const extra = compression === 3 ? Math.max(0, 52 - headerSize) : numColors * (colorUse === 1 ? 2 : 4);
        if (numColors > 256 || (numColors && numColors > (1 << bpp))
            || !isValidAddress(mem, bmi, headerSize + extra, 'r')) return 0;

        let palette: Uint8Array | undefined;
        if (colorUse === 1 && numColors) {
            const selected = dcPalette.get(hdc);
            const entries = selected === undefined || selected === STOCK_DEFAULT_PALETTE
                ? defaultColorTable8() : paletteStore.get(selected);
            if (!entries) return 0;
            palette = new Uint8Array(numColors * 4);
            for (let i = 0; i < numColors; i++) {
                const offset = view.getUint16(table + 2 * i, true) * 4;
                if (offset + 3 >= entries.length) return 0;
                palette.set(entries.subarray(offset, offset + 3), i * 4);
                palette[i * 4 + 3] = 255;
            }
        }

        const bitmapDC = gdi.createBitmapDC(bitmap);
        if (bitmapDC === null) return 0;
        const ctx = gdi.contexts.get(bitmapDC);
        if (!ctx) return 0;
        const y = height - scanStart - rows;
        const drawWidth = Math.min(width, ctx.canvas.width);
        const drawRows = Math.min(rows, ctx.canvas.height - y);
        if (drawWidth <= 0 || drawRows <= 0) return rows;
        if (!dibToCanvas(bitmapDC, mem, bmi, bits, 0, y, drawWidth, rows, 0, 0, drawWidth, rows, {
            uStartScan: 0, scanLines: rows, palette, bitSize, bitmapWrite: true,
        })) return 0;

        writeBackDibSectionRect(bitmap, ctx, 0, y, drawWidth, drawRows);
        gdi.bitmapImageBitmapCache.delete(bitmap);
        gdi.bitmapImageBitmapReady.delete(bitmap);
        gdi.invalidateBitmapVersion(bitmap);
        return rows;
    };

    exports['GetTextMetricsA'] = (ctx, mem, args): number => {
        const hdc = args[0];
        const lptm = args[1];
        Logger.verbose(LogCategory.GDI32, `GetTextMetricsA(hdc=0x${hdc.toString(16)})`);
        if (lptm) {
            writeTextMetrics(hdc, lptm, mem);
        }
        return 1; // success
    };

    exports['GetTextMetricsW'] = (ctx, mem, args): number => {
        const hdc = args[0];
        const lptm = args[1];
        Logger.verbose(LogCategory.GDI32, `GetTextMetricsW(hdc=0x${hdc.toString(16)})`);
        if (lptm) {
            writeTextMetrics(hdc, lptm, mem, true);
        }
        return 1; // success
    };

    exports['GetTextExtentPointA'] = (ctx, mem, args): number => {
        const hdc = args[0];
        const lpString = args[1];
        const c = args[2];
        const lpsz = args[3];
        const text = Marshaler.readStringN(mem, lpString, c);
        Logger.verbose(LogCategory.GDI32, `GetTextExtentPointA: '${text}'`);
        if (lpsz) {
            measureTextExtent(hdc, text, lpsz, mem);
        }
        return 1; // success
    };

    exports['GetTextExtentPoint32A'] = (ctx, mem, args): number => {
        const hdc = args[0];
        const lpString = args[1];
        const c = args[2];
        const lpSize = args[3];
        const text = Marshaler.readStringN(mem, lpString, c);
        Logger.verbose(LogCategory.GDI32, `GetTextExtentPoint32A: hdc=0x${hdc.toString(16)}, '${text}', len=${c}`);
        if (lpSize) {
            measureTextExtent(hdc, text, lpSize, mem);
        }
        return 1; // success
    };

    exports['GetTextExtentPoint32W'] = (ctx, mem, args): number => {
        const hdc = args[0];
        const lpString = args[1];
        const c = args[2];
        const lpSize = args[3];
        const text = Marshaler.readWideString(mem, lpString).substring(0, c);
        Logger.verbose(LogCategory.GDI32, `GetTextExtentPoint32W: hdc=0x${hdc.toString(16)}, '${text}', len=${c}`);
        if (lpSize) {
            measureTextExtent(hdc, text, lpSize, mem);
        }
        return 1; // success
    };

    exports['GetTextExtentExPointA'] = (ctx, mem, args): number => {
        const hdc = args[0];
        const lpString = args[1];
        const cchString = args[2];
        const nMaxExtent = args[3];
        const lpnFit = args[4];
        const lpDx = args[5];
        const lpSize = args[6];
        const text = Marshaler.readStringN(mem, lpString, cchString);
        const gdi = System.getInstance().gdiContext;
        const dcCtx = gdi.getMeasureContext(hdc);

        // Cumulative width after each character (honors the DC's selected font).
        const cum: number[] = new Array(text.length);
        let cy = 16;
        if (dcCtx) {
            try {
                const deltas = installedAdvanceCorrections(dcCtx, () => gdi.getSelectedFontFace(hdc), gdi.hdcStates?.get(hdc)?.fontSize ?? 0, text);
                prefixWidths(dcCtx, text, cum, deltas);
                const total = correctedTextWidth(dcCtx, text, deltas);
                if (total !== undefined) cum[text.length - 1] = total;
                cy = fontCellHeight(dcCtx) ?? cy;
            } catch (_) { /* fall through to 8px/char fallback below */ }
        }
        for (let i = 0; i < text.length; i++) {
            if (cum[i] === undefined) cum[i] = (i + 1) * 8; // fallback
        }

        const cx = text.length > 0 ? cum[text.length - 1] : 0;
        // Both bytes of a character have the width up to its end.
        const sizes = ansiUnitSizes(text);
        const extents = sizes ? cum.flatMap((width, i) => sizes[i] === 2 ? [width, width] : [width]) : cum;
        // fitCount = how many leading bytes fit within nMaxExtent
        let fitCount = extents.length;
        if (nMaxExtent > 0) {
            fitCount = 0;
            while (fitCount < extents.length && extents[fitCount]! <= nMaxExtent) fitCount++;
        }
        Logger.verbose(LogCategory.GDI32, `GetTextExtentExPointA: '${text}' cx=${cx} fit=${fitCount}`);

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        if (lpnFit) {
            view.setInt32(lpnFit, fitCount, true);
        }
        if (lpDx) {
            for (let i = 0; i < extents.length; i++) {
                view.setInt32(lpDx + i * 4, extents[i]!, true);
            }
        }
        if (lpSize) {
            view.setInt32(lpSize, cx, true);
            view.setInt32(lpSize + 4, cy, true);
        }
        return 1;
    };

    const charWidths = (wide: boolean): ThunkImplementation => (_ctx, mem, args): number => {
        const hdc = args[0] >>> 0;
        const first = args[1] >>> 0;
        const last = args[2] >>> 0;
        const out = args[3] >>> 0;
        if (!hdc || !out || last < first || last > 0xffff) return 0;
        const count = last - first + 1;
        if (out + count * 4 > mem.length || !isValidAddress(mem, out, count * 4, 'rw')) return 0;
        const gdi = System.getInstance().gdiContext;
        const dcCtx = gdi.getMeasureContext(hdc);
        if (!dcCtx) return 0;
        // ANSI codes name the selected font's code page; W codes are UTF-16 units.
        const characters = wide ? null : decodeAnsiCharRange(first, last,
            fontCodePage(gdi.getSelectedFontCharset(hdc) ?? systemDefaultCharset()));
        if (!wide && !characters) return 0;
        const face = () => gdi.getSelectedFontFace(hdc), emPx = gdi.hdcStates?.get(hdc)?.fontSize ?? 0;
        for (let i = 0; i < count; i++) {
            const ch = wide ? String.fromCharCode(first + i) : characters![i]!;
            let width = 8;
            try { width = Math.round(dcCtx.measureText(ch).width + correctionTotal(installedAdvanceCorrections(dcCtx, face, emPx, ch))); } catch (_) {  }
            Mem.writeUint32(out + i * 4, width);
        }
        return 1;
    };
    exports['GetCharWidthA'] = charWidths(false);
    exports['GetCharWidth32A'] = exports['GetCharWidthA'];
    exports['GetCharWidthW'] = charWidths(true);
    exports['GetCharWidth32W'] = exports['GetCharWidthW'];

    exports['ExtTextOutA'] = (_ctx, _mem, args) => extTextOut(args, false);
    exports['ExtTextOutW'] = (_ctx, _mem, args) => extTextOut(args, true);

    /**
     * GetFontLanguageInfo — the GCP_* bits that tell a caller its text needs special
     * handling (bidi reordering, glyph substitution, kashida justification). Zero is a
     * real answer, not a decline: it is what Windows returns for a Latin font in a
     * Latin locale, and it steers the caller onto the simple path our text stack can
     * actually draw. A font needing shaping would want GCP_GLYPHSHAPE here, which we
     * would have to be able to honour first.
     */
    exports['GetFontLanguageInfo'] = (ctx, mem, args): number => {
        Logger.verbose(LogCategory.GDI32, `GetFontLanguageInfo(hdc=0x${args[0].toString(16)}) -> 0`);
        return 0;
    };

    // Bitmap creation
    exports['CreateDIBitmap'] = (ctx, mem, args): number => {
        mem = toPlainGuestMemory(mem);
        const hdc = args[0];
        const pbmih = args[1];
        const flInit = args[2];
        const pjBits = args[3];
        const pbmi = args[4];
        const iUsage = args[5];

        Logger.log(LogCategory.GDI32, `CreateDIBitmap: hdc=0x${hdc.toString(16)} pbmih=0x${pbmih.toString(16)} flInit=0x${flInit.toString(16)} pjBits=0x${pjBits.toString(16)} pbmi=0x${pbmi.toString(16)} iUsage=${iUsage}`);

        // Read dimensions from BITMAPINFOHEADER if provided
        let width = 1, height = 1;
        if (pbmih) {
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            width = view.getInt32(pbmih + 4, true);   // biWidth
            height = Math.abs(view.getInt32(pbmih + 8, true)); // biHeight (can be negative for top-down)
        }
        if (width <= 0) width = 1;
        if (height <= 0) height = 1;

        let pixels = new Uint8Array(width * height * 4);
        pixels.fill(0xFF); // white opaque by default

        // CBM_INIT = 0x04: initialize bitmap pixels from pjBits using pbmi layout
        if ((flInit & 4) && pjBits && pbmi) {
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const biSize      = view.getUint32(pbmi, true);
            const biWidth     = view.getInt32(pbmi + 4, true);
            const biHeight    = view.getInt32(pbmi + 8, true);
            const biBitCount  = view.getUint16(pbmi + 14, true);
            const biCompression = view.getUint32(pbmi + 16, true);
            const biClrUsed   = view.getUint32(pbmi + 32, true);
            const isTopDown   = biHeight < 0;
            const absH = isTopDown ? -biHeight : biHeight;
            const absW = biWidth > 0 ? biWidth : -biWidth;

            // BI_RLE8 = 1 (8bpp), BI_RLE4 = 2 (4bpp) — run-length encoded scanlines.
            const isRle = (biCompression === 1 && biBitCount === 8) ||
                          (biCompression === 2 && biBitCount === 4);

            if (absW > 0 && absH > 0 && absW <= 4096 && absH <= 4096) {
                // Read palette for <= 8bpp
                let palette: Uint8Array | null = null;
                if (biBitCount <= 8) {
                    const nc = biClrUsed || (1 << biBitCount);
                    palette = new Uint8Array(nc * 4);
                    const palOff = pbmi + biSize;
                    for (let i = 0; i < nc; i++) {
                        const o = palOff + i * 4;
                        palette[i * 4 + 0] = mem[o + 2]; // R (DIB stores BGR)
                        palette[i * 4 + 1] = mem[o + 1]; // G
                        palette[i * 4 + 2] = mem[o + 0]; // B
                        palette[i * 4 + 3] = 255;
                    }
                }

                const rgba = new Uint8Array(absW * absH * 4);

                if (isRle && palette) {
                    // Decompress to a bottom-up 8bpp index buffer, then map through
                    // the palette. RLE DIBs are always bottom-up.
                    const idx = decodeDibRle(mem, pjBits, absW, absH, biCompression === 2);
                    for (let row = 0; row < absH; row++) {
                        const srcScan = absH - 1 - row; // top-down output ← bottom-up scanline
                        const s = srcScan * absW;
                        const dstOff = row * absW * 4;
                        for (let x = 0; x < absW; x++) {
                            const pi = idx[s + x] * 4, di = dstOff + x * 4;
                            rgba[di] = palette[pi]; rgba[di+1] = palette[pi+1];
                            rgba[di+2] = palette[pi+2]; rgba[di+3] = 255;
                        }
                    }
                    width = absW; height = absH; pixels = rgba;
                    const handle = SystemResourceProvider.getInstance().registerUserObject({
                        type: 'BITMAP', name: 0, width, height, loading: false, pixels,
                    });
                    Logger.verbose(LogCategory.GDI32, `CreateDIBitmap(hdc=0x${hdc.toString(16)}, init=0x${flInit.toString(16)}, ${width}x${height}, RLE${biCompression === 2 ? 4 : 8}) -> 0x${handle.toString(16)}`);
                    return handle;
                }

                const rowStride = Math.floor((absW * biBitCount + 31) / 32) * 4;

                for (let row = 0; row < absH; row++) {
                    const srcRow = isTopDown ? row : (absH - 1 - row);
                    const srcOff = pjBits + srcRow * rowStride;
                    const dstOff = row * absW * 4;

                    if (biBitCount === 8 && palette) {
                        for (let x = 0; x < absW; x++) {
                            const idx = mem[srcOff + x];
                            const pi = idx * 4, di = dstOff + x * 4;
                            rgba[di] = palette[pi]; rgba[di+1] = palette[pi+1]; rgba[di+2] = palette[pi+2]; rgba[di+3] = 255;
                        }
                    } else if (biBitCount === 4 && palette) {
                        for (let x = 0; x < absW; x++) {
                            const byteVal = mem[srcOff + (x >> 1)];
                            const idx = (x & 1) === 0 ? (byteVal >> 4) : (byteVal & 0x0F);
                            const pi = idx * 4, di = dstOff + x * 4;
                            rgba[di] = palette[pi]; rgba[di+1] = palette[pi+1]; rgba[di+2] = palette[pi+2]; rgba[di+3] = 255;
                        }
                    } else if (biBitCount === 1 && palette) {
                        for (let x = 0; x < absW; x++) {
                            const byteVal = mem[srcOff + (x >> 3)];
                            const bit = (byteVal >> (7 - (x & 7))) & 1;
                            const pi = bit * 4, di = dstOff + x * 4;
                            rgba[di] = palette[pi]; rgba[di+1] = palette[pi+1]; rgba[di+2] = palette[pi+2]; rgba[di+3] = 255;
                        }
                    } else if (biBitCount === 16) {
                        for (let x = 0; x < absW; x++) {
                            const v = mem[srcOff + x * 2] | (mem[srcOff + x * 2 + 1] << 8);
                            const di = dstOff + x * 4;
                            rgba[di] = ((v >> 11) & 0x1F) * 255 / 31;
                            rgba[di + 1] = ((v >> 5) & 0x3F) * 255 / 63;
                            rgba[di + 2] = (v & 0x1F) * 255 / 31;
                            rgba[di + 3] = 255;
                        }
                    } else if (biBitCount === 24) {
                        for (let x = 0; x < absW; x++) {
                            const si = srcOff + x * 3, di = dstOff + x * 4;
                            rgba[di] = mem[si+2]; rgba[di+1] = mem[si+1]; rgba[di+2] = mem[si]; rgba[di+3] = 255;
                        }
                    } else if (biBitCount === 32) {
                        for (let x = 0; x < absW; x++) {
                            const si = srcOff + x * 4, di = dstOff + x * 4;
                            rgba[di] = mem[si+2]; rgba[di+1] = mem[si+1]; rgba[di+2] = mem[si]; rgba[di+3] = mem[si+3];
                        }
                    } else {
                        Logger.warn(LogCategory.GDI32, `CreateDIBitmap: CBM_INIT unsupported bpp=${biBitCount}`);
                    }
                }
                width = absW; height = absH; pixels = rgba;
            }
        }

        const handle = SystemResourceProvider.getInstance().registerUserObject({
            type: 'BITMAP',
            name: 0,
            width,
            height,
            loading: false,
            pixels,
        });
        Logger.verbose(LogCategory.GDI32, `CreateDIBitmap(hdc=0x${hdc.toString(16)}, init=0x${flInit.toString(16)}, ${width}x${height}) -> 0x${handle.toString(16)}`);
        return handle;
    };

    // GetBitmapBits - copies bitmap pixel data into a caller buffer (device format = BGRA for 32-bit)
    exports['GetBitmapBits'] = (ctx, mem, args): number => {
        const hbit = args[0];
        const cb = args[1];       // byte count requested
        const lpvBits = args[2];  // destination buffer in guest memory

        if (!hbit || !lpvBits || cb <= 0) return 0;

        const userObj = SystemResourceProvider.getInstance().getUserObject(hbit);
        if (!userObj || userObj.type !== 'BITMAP') {
            Logger.warn(LogCategory.GDI32, `GetBitmapBits: invalid bitmap 0x${hbit.toString(16)}`);
            return 0;
        }

        // DIBSection path: return raw section bytes (device format in memory).
        const dibBitsPtr = (userObj as any).bitsPtr as number | undefined;
        const dibBitsSize = (userObj as any).bitsSize as number | undefined;
        if (dibBitsPtr && dibBitsSize && dibBitsSize > 0) {
            const toCopy = Math.min(cb, dibBitsSize);
            mem.set(mem.subarray(dibBitsPtr, dibBitsPtr + toCopy), lpvBits);
            Logger.verbose(LogCategory.GDI32, `GetBitmapBits(0x${hbit.toString(16)}, cb=${cb}) [DIBSection] -> ${toCopy}`);
            return toCopy;
        }

        if (!userObj.pixels) {
            Logger.warn(LogCategory.GDI32, `GetBitmapBits: bitmap 0x${hbit.toString(16)} has no pixels`);
            return 0;
        }

        // pixels is RGBA internally; Windows GetBitmapBits returns device bits (BGRA for 32bpp)
        const src = userObj.pixels as Uint8Array;
        const toCopy = Math.min(cb, src.length);
        for (let i = 0; i < toCopy; i += 4) {
            mem[lpvBits + i + 0] = src[i + 2]; // B
            mem[lpvBits + i + 1] = src[i + 1]; // G
            mem[lpvBits + i + 2] = src[i + 0]; // R
            mem[lpvBits + i + 3] = src[i + 3]; // A
        }

        Logger.verbose(LogCategory.GDI32, `GetBitmapBits(0x${hbit.toString(16)}, cb=${cb}) -> ${toCopy}`);
        return toCopy;
    };

    registerPaintingDcStateExports(exports);
    registerPaintingMiscExports(exports);
    registerOutlineMetricsExports(exports);

    // GetCharABCWidths(hdc, uFirst, uLast, lpabc): W takes UTF-16 code units, A takes
    // character codes in the selected font's code page (a packed pair on a multi-byte one).
    const charAbcWidths = (wide: boolean): ThunkImplementation => (ctx, mem, args): number => {
        const hdc = args[0];
        const wFirst = args[1] >>> 0;
        const wLast = args[2] >>> 0;
        const lpABC = args[3];

        Logger.verbose(LogCategory.GDI32, `GetCharABCWidths${wide ? 'W' : 'A'}(hdc=0x${hdc.toString(16)}, first=${wFirst}, last=${wLast})`);

        if (!lpABC || wLast < wFirst || wLast > 0xffff) return 0;

        const gdi = System.getInstance().gdiContext;
        const dcCtx = gdi.getMeasureContext(hdc);
        const count = wLast - wFirst + 1;
        if (!isValidAddress(mem, lpABC, count * 12, 'rw')) return 0;
        const characters = wide
            ? Array.from({ length: count }, (_, i) => String.fromCharCode(wFirst + i))
            : decodeAnsiCharRange(wFirst, wLast, fontCodePage(gdi.getSelectedFontCharset(hdc) ?? systemDefaultCharset()));
        if (!characters) return 0;
        for (let i = 0; i < count; i++) {
            const ch = characters[i]!;
            let width = 8; // fallback
            let left = 0, black = width;
            if (dcCtx) {
                try {
                    const metrics = dcCtx.measureText(ch);
                    width = Math.round(metrics.width);
                    left = Math.floor(-metrics.actualBoundingBoxLeft);
                    black = Math.max(0, Math.ceil(metrics.actualBoundingBoxRight) - left);
                } catch (_) { /* keep fallback */ }
            }
            const offset = lpABC + i * 12;
            Mem.writeUint32(offset, left);
            Mem.writeUint32(offset + 4, black);
            Mem.writeUint32(offset + 8, width - left - black);
        }

        return 1; // TRUE
    };
    exports['GetCharABCWidthsA'] = charAbcWidths(false);
    exports['GetCharABCWidthsW'] = charAbcWidths(true);

    return exports;
}

/**
 * Register high-frequency GDI functions to the Fast Path table.
 * This avoids the overhead of creating X86Context and stack manipulation.
 */
export function registerFastPathGdiFunctions(dispatcher: HleDispatcher): void {
    if (dispatcher && typeof dispatcher.registerFastPath === 'function') {
        // OPTIMIZATION: Cache GDIContext reference to avoid System.getInstance() on every call
        let cachedGdiContext: ReturnType<typeof System.getInstance>['gdiContext'] | null = null;

        // SUPER-FAST PATH: Cache last HDC's pixel buffer to avoid Map lookups on sequential reads
        // Games often scan entire textures: (0,0), (1,0), (2,0)... (255,255)
        // This eliminates Map.get() overhead for 99%+ of calls
        let lastHdc = 0;
        let lastState: DcState | undefined;
        let lastPixels32: Uint32Array | null = null;
        let lastWidth = 0;
        let lastHeight = 0;

        // FastPathImplementation = (cpu, memory) => number
        dispatcher.registerFastPath('gdi32', 'GetPixel', (esp: number, _view: DataView, mem: Uint8Array): number => {

            // Read arguments directly from stack
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const hdc = view.getUint32(esp + 4, true);
            const x = view.getUint32(esp + 8, true); // Use unsigned for faster bounds check
            const y = view.getUint32(esp + 12, true);

            // Track HDC usage for profiling
            if (profiler.isEnabled()) {
                let stats = getPixelHdcStats.get(hdc);
                if (!stats) {
                    stats = { count: 0, maxX: 0, maxY: 0 };
                    getPixelHdcStats.set(hdc, stats);
                    profiler.increment('GetPixel', 'uniqueHDCs', 1);
                }
                stats.count++;
                if (x > stats.maxX) stats.maxX = x;
                if (y > stats.maxY) stats.maxY = y;
            }

            // The DC is in units of its own, and those of the program may be negative.
            if (isMapped(hdc)) return getPixel(gdiGuest32, hdc, x | 0, y | 0);

            // SUPER-FAST PATH: Same HDC as last call (99%+ of sequential scans), and nothing drawn since
            if (hdc === lastHdc && lastPixels32 && lastState?.cachedPixels32 === lastPixels32 && !lastState.imageDataDirty) {
                // Bounds check using unsigned comparison (no branch for negative)
                if (x < lastWidth && y < lastHeight) {
                    return lastPixels32[y * lastWidth + x] & 0x00FFFFFF;
                }
                return 0xFFFFFFFF; // CLR_INVALID
            }

            // Cache miss - need to lookup HDC (happens ~7 times for 7 textures)
            if (!cachedGdiContext) {
                cachedGdiContext = System.getInstance().gdiContext;
            }
            lastState = cachedGdiContext.hdcStates.get(hdc);
            if (lastState && isDibSection(lastState.hBitmap)) {
                lastPixels32 = null;
                return cachedGdiContext.getPixel(hdc, x | 0, y | 0);
            }

            // Get pixel buffer and cache it
            const result = cachedGdiContext.getPixelBuffer(hdc);
            if (result) {
                lastHdc = hdc;
                lastPixels32 = result.pixels32;
                lastWidth = result.width;
                lastHeight = result.height;

                if (x < lastWidth && y < lastHeight) {
                    return lastPixels32[y * lastWidth + x] & 0x00FFFFFF;
                }
            }

            return 0xFFFFFFFF; // CLR_INVALID
        });
    }
}

/**
 * Get detailed GetPixel usage statistics per HDC.
 * Useful for understanding which surfaces are being queried pixel-by-pixel.
 */
export function getGetPixelStats(): Array<{ hdc: number; count: number; maxX: number; maxY: number; estimatedSize: string }> {
    const result: Array<{ hdc: number; count: number; maxX: number; maxY: number; estimatedSize: string }> = [];
    for (const [hdc, stats] of getPixelHdcStats.entries()) {
        result.push({
            hdc,
            count: stats.count,
            maxX: stats.maxX,
            maxY: stats.maxY,
            estimatedSize: `${stats.maxX + 1}x${stats.maxY + 1}`
        });
    }
    // Sort by count descending
    result.sort((a, b) => b.count - a.count);
    return result;
}

/**
 * Clear GetPixel stats (call on profiler reset)
 */
export function clearGetPixelStats(): void {
    getPixelHdcStats.clear();
}
