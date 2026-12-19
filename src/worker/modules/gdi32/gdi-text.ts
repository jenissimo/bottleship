/**
 * GDI text rendering — TextOut/DrawText canvas paths (escapement rotation,
 * OPAQUE background fills, DT_* alignment, linked-bitmap mirroring). Each
 * function takes the owning GDIContext as `gdi` and reads/writes its DC state.
 * Font/state selection stays in context.ts (SelectObject); this module only
 * renders with the already-selected state.
 */
import { Logger, LogCategory } from "../../core/logger";
import { drawTextPrefixOptions, fillTextWithMnemonic, parseMnemonicText } from "../win32-text";
import { refreshCanvasFromDibSectionRect, writeBackDibSectionRect } from "./bitmap-resolve";
import type { GDIContext } from './context';
import { fontBaselineDrop, fontCellHeight } from './text-extent-cache';
import { correctionTotal, installedAdvanceCorrections, installedTopShift } from './installed-text';

const NONANTIALIASED_QUALITY = 3;
const ANTIALIASED_QUALITY = 4;

// SetTextAlign flags (wingdi.h)
const TA_UPDATECP = 0x01;
const TA_RIGHT = 0x02;
const TA_CENTER = 0x06;
const TA_BOTTOM = 0x08;
const TA_BASELINE = 0x18;

function wantsAliasedText(state: { fontQuality: number }, gdi: GDIContext): boolean {
    return state.fontQuality === NONANTIALIASED_QUALITY ||
        state.fontQuality < ANTIALIASED_QUALITY && gdi.fontSmoothingEnabled === false;
}

// @transient(host scratch canvas)
let aliasScratch: OffscreenCanvas | null = null;
// @transient(host scratch canvas)
let aliasScratchCtx: OffscreenCanvasRenderingContext2D | null = null;

/** Binary (alpha-thresholded) glyph fill: rasterize to a scratch canvas, then
 *  composite fully-opaque textColor pixels where coverage >= 50%. */
function fillTextAliased(
    ctx: OffscreenCanvasRenderingContext2D,
    state: { fontSize: number; textColorValue: number },
    text: string,
    x: number,
    y: number
): void {
    const pad = 2;
    const textWidth = ctx.measureText(text).width;
    const w = Math.max(1, Math.ceil(textWidth) + pad * 2);
    const h = Math.max(1, Math.ceil(state.fontSize * 1.7) + pad * 2);
    if (!aliasScratch || aliasScratch.width < w || aliasScratch.height < h) {
        aliasScratch = new OffscreenCanvas(Math.max(w, aliasScratch?.width ?? 0), Math.max(h, aliasScratch?.height ?? 0));
        aliasScratchCtx = aliasScratch.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D | null;
    }
    const s = aliasScratchCtx;
    if (!s) { ctx.fillText(text, x, y); return; }
    s.clearRect(0, 0, w, h);
    s.font = ctx.font;
    s.textBaseline = 'top';
    s.textAlign = 'left';
    s.fillStyle = '#fff';
    s.fillText(text, pad, pad);
    const img = s.getImageData(0, 0, w, h);
    const m = img.data;
    // The mask itself is always rasterized left-aligned, so translate Canvas' current
    // alignment into the destination's left edge. DrawText sets textAlign to center/right
    // for DT_CENTER/DT_RIGHT; treating its reference point as a left edge shifted every
    // aliased caption by half/full its width and clipped it at the control boundary.
    let left = x;
    if (ctx.textAlign === 'center') left -= textWidth / 2;
    else if (ctx.textAlign === 'right' || ctx.textAlign === 'end') left -= textWidth;
    const x0 = Math.round(left) - pad, y0 = Math.round(y) - pad;
    const cv = state.textColorValue >>> 0; // COLORREF 0x00BBGGRR
    const r = cv & 0xff, g = (cv >> 8) & 0xff, b = (cv >> 16) & 0xff;
    // Threshold the mask into opaque text color / fully transparent, in place, then
    // COMPOSITE it with drawImage. putImageData is the one canvas primitive a clip does
    // not reach, and this text has to obey the DC's clip like every other primitive;
    // source-over of an all-or-nothing alpha reproduces the same replace-or-leave result.
    for (let i = 3; i < m.length; i += 4) {
        if (m[i] >= 128) { m[i - 3] = r; m[i - 2] = g; m[i - 1] = b; m[i] = 255; }
        else { m[i] = 0; }
    }
    s.putImageData(img, 0, 0);
    // drawImage filters, and under an escapement transform that would re-introduce the
    // soft edges NONANTIALIASED_QUALITY just asked us to threshold away.
    const smoothing = ctx.imageSmoothingEnabled;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(aliasScratch!, 0, 0, w, h, x0, y0, w, h);
    ctx.imageSmoothingEnabled = smoothing;
}

/** fillText honoring the selected font's GDI quality (aliased for small/bitmap-era fonts). */
function fillTextGdi(
    ctx: OffscreenCanvasRenderingContext2D,
    state: { fontQuality: number; fontSize: number; textColorValue: number },
    text: string,
    x: number,
    y: number,
    aliased: boolean,
): void {
    if (aliased) fillTextAliased(ctx, state, text, x, y);
    else ctx.fillText(text, x, y);
}

// GetGlyphOutline's uFormat (wingdi.h GGO_*). The low nibble is one mode value (not a mask);
const GGO_METRICS = 0x0000;
const GGO_BITMAP = 0x0001;
const GGO_GRAY2_BITMAP = 0x0004;
const GGO_GRAY4_BITMAP = 0x0005;
const GGO_GRAY8_BITMAP = 0x0006;
const GGO_MODE_MASK = 0x0f;

// GGO_NATIVE (0x0002) and GGO_BEZIER (0x0003) both ask for a true vector outline (a
// POLYGONHEADER/POLYCURVE record); this emulator doesn't parse font outline tables, so it
// can only produce the metrics/bitmap formats below. Anything else (including a future mode
// value) is equally unsupported — whitelist rather than exclude the two known vector modes.
// @transient(immutable supported glyph formats)
const SUPPORTED_GGO_FORMATS = new Set([GGO_METRICS, GGO_BITMAP, GGO_GRAY2_BITMAP, GGO_GRAY4_BITMAP, GGO_GRAY8_BITMAP]);

export interface GlyphOutlineResult {
    blackBoxX: number;
    blackBoxY: number;
    originX: number;
    originY: number;
    cellIncX: number;
    cellIncY: number;
    /** Row-padded raster in the caller's requested GGO_* format; null for GGO_METRICS. */
    bitmap: Uint8Array | null;
}

// @transient(host glyph scratch canvas)
let glyphScratch: OffscreenCanvas | null = null;
// @transient(host glyph scratch context)
let glyphScratchCtx: OffscreenCanvasRenderingContext2D | null = null;

function ensureGlyphScratch(w: number, h: number): OffscreenCanvasRenderingContext2D | null {
    if (!glyphScratch || glyphScratch.width < w || glyphScratch.height < h) {
        glyphScratch = new OffscreenCanvas(Math.max(w, glyphScratch?.width ?? 0), Math.max(h, glyphScratch?.height ?? 0));
        glyphScratchCtx = glyphScratch.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D | null;
    }
    return glyphScratchCtx;
}

/** One scanline's byte count for `width` pixels at `bitsPerPixel`, padded to a DWORD —
 *  the row layout every GGO_* raster (and DIB scanlines) share. */
function ggoRowStride(bitsPerPixel: number, width: number): number {
    return ((width * bitsPerPixel + 31) >> 5) << 2;
}

/** Rasterize the selected font into DWORD-aligned GGO bitmap rows; unsupported modes fail. */
export function getGlyphOutline(
    gdi: GDIContext,
    hdc: number,
    char: string,
    uFormat: number,
    scale = 1,
): GlyphOutlineResult | null {
    const baseFormat = uFormat & GGO_MODE_MASK;
    if (!SUPPORTED_GGO_FORMATS.has(baseFormat)) return null;

    const state = gdi.hdcStates.get(hdc);
    const logicalFont = state?.font ?? (gdi.getMeasureContext(hdc)?.font || '16px sans-serif');
    const fontSize = Math.max(1, Math.round((state?.fontSize ?? 16) * scale));
    const fontString = scale === 1 ? logicalFont : logicalFont.replace(/\d+(?:\.\d+)?px/, `${fontSize}px`);

    const pad = 2;
    const measureScratch = ensureGlyphScratch(Math.ceil(fontSize * 2) + pad * 2, Math.ceil(fontSize * 2) + pad * 2);
    if (!measureScratch) return null;
    measureScratch.font = fontString;
    measureScratch.textBaseline = 'alphabetic';
    measureScratch.textAlign = 'left';

    const metrics = measureScratch.measureText(char);
    const abLeft = metrics.actualBoundingBoxLeft ?? 0;
    const abRight = metrics.actualBoundingBoxRight ?? 0;
    const abAscent = metrics.actualBoundingBoxAscent ?? fontSize * 0.8;
    const abDescent = metrics.actualBoundingBoxDescent ?? 0;

    // Round each ink edge outward (away from the pen origin) to the integer grid, and derive
    // both GLYPHMETRICS and the pen placement below from these SAME edges — rounding the box
    // and the origin separately let them disagree by a pixel on fractional Canvas bounds
    // (e.g. abLeft=0.4/abRight=5.4 independently rounds to origin 0/width 6, which doesn't
    // enclose the ink; floor/ceil of the same edges gives origin -1/width 7, which does).
    // A glyph with no ink (e.g. space) has every actualBoundingBox* at 0, so all four edges
    // land on 0 too — a genuine zero-sized black box, not an invented 1x1 one.
    const leftEdge = Math.floor(-abLeft) || 0; // normalize -0 (abLeft===0) to 0
    const rightEdge = Math.ceil(abRight);
    const topEdge = Math.ceil(abAscent);
    const bottomEdge = Math.ceil(abDescent);

    const result: GlyphOutlineResult = {
        blackBoxX: rightEdge - leftEdge,
        blackBoxY: topEdge + bottomEdge,
        originX: leftEdge,
        originY: topEdge,
        cellIncX: Math.round(metrics.width),
        cellIncY: 0,
        bitmap: null,
    };
    if (baseFormat === GGO_METRICS) return result;

    // No ink: an empty raster is the correct answer (and matches native GDI's zero required
    // buffer size for a space), not a call to getImageData on a zero-area crop.
    if (result.blackBoxX === 0 || result.blackBoxY === 0) {
        result.bitmap = new Uint8Array(0);
        return result;
    }

    // The font-size estimate above just seeds the scratch canvas; re-request it at the
    // box this glyph actually measured (a wide 'W' or a deep descender can exceed it).
    const w = result.blackBoxX + pad * 2;
    const h = result.blackBoxY + pad * 2;
    const s = ensureGlyphScratch(w, h);
    if (!s) return null; // a bitmap was requested and couldn't be built: fail, don't claim success
    s.clearRect(0, 0, s.canvas.width, s.canvas.height);
    s.font = fontString;
    s.textBaseline = 'alphabetic';
    s.textAlign = 'left';
    s.fillStyle = '#fff';
    // Placing the pen so (leftEdge, topEdge) lands exactly at pixel (pad, pad) makes the crop
    // below a fixed rect — no re-measuring the rendered pixels to find where the glyph landed.
    s.fillText(char, pad - leftEdge, pad + topEdge);

    let coverage: Uint8ClampedArray;
    try {
        coverage = s.getImageData(pad, pad, result.blackBoxX, result.blackBoxY).data;
    } catch {
        return null; // couldn't read back the rasterized glyph: fail, don't claim success
    }

    const bpp = baseFormat === GGO_BITMAP ? 1 : 8;
    const levels = baseFormat === GGO_GRAY2_BITMAP ? 4 : baseFormat === GGO_GRAY4_BITMAP ? 16 : 64; // GGO_GRAY8_BITMAP
    const stride = ggoRowStride(bpp, result.blackBoxX);
    const bitmap = new Uint8Array(stride * result.blackBoxY);

    for (let y = 0; y < result.blackBoxY; y++) {
        const rowBase = y * stride;
        for (let x = 0; x < result.blackBoxX; x++) {
            const alpha = coverage[(y * result.blackBoxX + x) * 4 + 3]!;
            if (baseFormat === GGO_BITMAP) {
                if (alpha >= 128) bitmap[rowBase + (x >> 3)] |= 0x80 >> (x & 7);
            } else {
                bitmap[rowBase + x] = Math.round((alpha / 255) * levels);
            }
        }
    }

    result.bitmap = bitmap;
    return result;
}

export function textOut(gdi: GDIContext, hdc: number, x: number, y: number, text: string): boolean {
    if (!text) return false;
    const ctx = gdi.contexts.get(hdc);
    const state = gdi.hdcStates.get(hdc);
    if (!ctx || !state) {
        Logger.warn(LogCategory.GDI32, `textOut: Invalid HDC 0x${hdc.toString(16)} or state`);
        return false;
    }

    // Mark overlay as dirty if we're drawing to it
    const isOverlay = ctx === gdi.overlayCtx;
    if (isOverlay) {
        gdi.setOverlayDirty(true);
    }

    // Lazy apply font and text color
    if (state.appliedFont !== state.font) {
        ctx.font = state.font;
        state.appliedFont = state.font;
    }
    if (state.appliedFillStyle !== state.textColor) {
        ctx.fillStyle = state.textColor;
        state.appliedFillStyle = state.textColor;
    }

    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';

    // Single measure shared by alignment, OPAQUE fill, DIB sync and dirty rect.
    const metrics = ctx.measureText(text);
    const face = () => gdi.getSelectedFontFace(hdc);
    const deltas = installedAdvanceCorrections(ctx, face, state.fontSize, text);
    const textWidth = metrics.width + correctionTotal(deltas);
    const drawRun = (target: OffscreenCanvasRenderingContext2D, px: number, py: number, plain: (t: string, x: number, y: number) => void): void => {
        if (!deltas) { plain(text, px, py); return; }
        let shift = 0, start = 0, previous = '';
        const flush = (end: number) => {
            if (start === end) return;
            const run = text.slice(start, end);
            if (previous) shift += target.measureText(previous + run).width - target.measureText(run).width;
            plain(run, px + shift, py);
            previous = run;
            start = end;
        };
        for (const { index, segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) {
            const end = index + segment.length;
            let delta = 0;
            for (let i = index; i < end; i++) delta += deltas[i]!;
            if (!delta) continue;
            flush(index);
            flush(end);
            shift += delta;
        }
        flush(text.length);
    };

    // SetTextAlign: resolve TA_* flags to a left/top origin up front so the OPAQUE
    // fill, aliased path, DIB sync and dirty-rect code below all share one space.
    const align = state.textAlign;
    const updateCp = (align & TA_UPDATECP) !== 0;
    if (updateCp) {
        const cp = gdi.getCurrentPosition(hdc);
        x = cp.x;
        y = cp.y;
    }
    if (align !== 0) {
        const refY = y;
        const hAlign = align & TA_CENTER;
        if (hAlign === TA_CENTER) x -= textWidth / 2;
        else if (hAlign === TA_RIGHT) x -= textWidth;
        const vAlign = align & TA_BASELINE;
        // The reference point is the alphabetic baseline. `metrics` was measured with
        // textBaseline 'top', where fontBoundingBoxAscent is the sliver above the em box,
        // not the ascent: using it left the text a whole ascent too low.
        if (vAlign === TA_BASELINE) y -= fontBaselineDrop(ctx) ?? state.fontSize * 0.8;
        else if (vAlign === TA_BOTTOM) y -= state.fontSize;
        if (updateCp) gdi.setCurrentPosition(hdc, x + textWidth, refY);
    }
    const glyphY = (align & TA_BASELINE) === 0 ? y + installedTopShift(ctx, face) : y;
    const cellHeight = Math.max(state.fontSize * 1.7, fontCellHeight(ctx) ?? 0);

    // Apply rotation if escapement is set
    // lfEscapement is in tenths of degrees (0.1 degree units)
    // Convert to radians: angle_rad = (escapement / 10) * (π / 180)
    const hasRotation = state.textEscapement !== 0;

    // The clip belongs to the DC, so it wraps the glyphs on every target. It is applied
    // after the lazy font/fillStyle sync above so the matching restore hands the context
    // back with exactly the attributes state.applied* claims are on it.
    // The rect mirrored into a DIB section afterwards is wider than the glyphs (rotated
    // glyphs land anywhere in the swept circle), so it first takes the section's current
    // bits: the app paints them directly, and the canvas only knows what it last saw.
    const reach = hasRotation ? Math.max(textWidth, state.fontSize * 1.7) + 4 : 0;
    const back = hasRotation
        ? gdi.clipCopyRect(hdc, x - reach, y - reach, reach * 2, reach * 2)
        : gdi.clipCopyRect(hdc, x - 2, y - 2, textWidth + 4, cellHeight + glyphY - y + 4);
    if (back) refreshCanvasFromDibSectionRect(gdi, hdc, state.hBitmap, ctx, back.x, back.y, back.w, back.h);

    const aliased = wantsAliasedText(state, gdi);
    const clipped = gdi.beginClipOn(hdc, ctx);

    if (hasRotation) {
        // Save transform instead of using save/restore to avoid resetting font/fillStyle
        const savedTransform = ctx.getTransform();

        // Move to text position and rotate
        ctx.translate(x, y);
        const angleRad = (state.textEscapement / 10) * (Math.PI / 180);
        ctx.rotate(angleRad);

        // Only draw background if OPAQUE mode (bkMode=2)
        // TRANSPARENT = 1, OPAQUE = 2
        if (state.bkMode === 2) {
            // Use cached font size to avoid regex parsing
            ctx.fillStyle = state.bkColor;
            state.appliedFillStyle = state.bkColor; // Mark fillStyle as changed
            ctx.fillRect(0, 0, textWidth, state.fontSize);

            // Restore text color
            ctx.fillStyle = state.textColor;
            state.appliedFillStyle = state.textColor;
        }

        // Draw text at origin (0, 0) after rotation
        drawRun(ctx, 0, glyphY - y, (t, px, py) => fillTextGdi(ctx, state, t, px, py, aliased));

        // Restore transform manually (doesn't reset font/fillStyle)
        ctx.setTransform(savedTransform);
        if (clipped) ctx.restore();
        if (back) writeBackDibSectionRect(state.hBitmap, ctx, back.x, back.y, back.w, back.h);
    } else {
        // No rotation - draw normally
        // Only draw background if OPAQUE mode (bkMode=2)
        // TRANSPARENT = 1, OPAQUE = 2
        if (state.bkMode === 2) {
            // Use cached font size to avoid regex parsing
            ctx.fillStyle = state.bkColor;
            state.appliedFillStyle = state.bkColor;
            ctx.fillRect(x, y, textWidth, state.fontSize);

            // Restore text color
            ctx.fillStyle = state.textColor;
            state.appliedFillStyle = state.textColor;
        }

        drawRun(ctx, x, glyphY, (t, px, py) => fillTextGdi(ctx, state, t, px, py, aliased));
        if (clipped) ctx.restore();
        if (back) writeBackDibSectionRect(state.hBitmap, ctx, back.x, back.y, back.w, back.h);
    }

    // Mark as dirty for ReleaseDC optimization
    // Approximate text bounds for dirty rect tracking
    const width = textWidth;
    const height = Math.max(state.fontSize * 1.5, cellHeight + glyphY - y); // Safe margin

    if (state.textEscapement !== 0) {
        // Rotated text: use bounding box
        const radius = Math.max(width, height);
        gdi.expandDirtyRect(hdc, x - radius, y - radius, radius * 2, radius * 2);
    } else {
        gdi.expandDirtyRect(hdc, x, y, width, height);
    }
    gdi.markDirty(hdc);

    // Invalidate image data cache after drawing
    gdi.invalidateImageDataCache(hdc);

    // If this is a memory DC with linked bitmap, update the bitmap canvas
    const linkedBitmap = (ctx.canvas as any).__bitmapCanvas;
    if (linkedBitmap) {
        const bitmapCtx = linkedBitmap.getContext('2d');
        if (bitmapCtx) {
            // state.applied* caches what is set on the DC's OWN canvas, and the sync above
            // already made it match — so testing it here would never set the mirror at all,
            // leaving it to render with whatever font/colour it last held.
            bitmapCtx.font = state.font;
            bitmapCtx.fillStyle = state.textColor;
            bitmapCtx.textBaseline = 'top';
            bitmapCtx.textAlign = 'left';
            // Same DC, same clip: the mirror is a second render target, not a second DC.
            const mirrorClipped = gdi.beginClipOn(hdc, bitmapCtx);

            if (hasRotation) {
                bitmapCtx.save();
                bitmapCtx.translate(x, y);
                const angleRad = (state.textEscapement / 10) * (Math.PI / 180);
                bitmapCtx.rotate(angleRad);
                if (state.bkMode === 2) {
                    const metrics = bitmapCtx.measureText(text);
                    bitmapCtx.fillStyle = state.bkColor;
                    bitmapCtx.fillRect(0, 0, textWidth, state.fontSize);
                    bitmapCtx.fillStyle = state.textColor;
                }
                drawRun(bitmapCtx, 0, glyphY - y, (t, px, py) => fillTextGdi(bitmapCtx, state, t, px, py, aliased));
                bitmapCtx.restore();
            } else {
                if (state.bkMode === 2) {
                    const metrics = bitmapCtx.measureText(text);
                    bitmapCtx.fillStyle = state.bkColor;
                    bitmapCtx.fillRect(x, y, textWidth, state.fontSize);
                    bitmapCtx.fillStyle = state.textColor;
                }
                drawRun(bitmapCtx, x, glyphY, (t, px, py) => fillTextGdi(bitmapCtx, state, t, px, py, aliased));
            }
            if (mirrorClipped) bitmapCtx.restore();
        }
    }

    return true;
}

// DrawText/DrawTextEx format flags (winuser.h).
const DT_CENTER = 0x00000001;
const DT_RIGHT = 0x00000002;
const DT_VCENTER = 0x00000004;
const DT_BOTTOM = 0x00000008;
const DT_WORDBREAK = 0x00000010;
const DT_SINGLELINE = 0x00000020;
const DT_EXPANDTABS = 0x00000040;
const DT_TABSTOP = 0x00000080;
const DT_NOCLIP = 0x00000100;
const DT_EXTERNALLEADING = 0x00000200;
const DT_CALCRECT = 0x00000400;
const DT_PATH_ELLIPSIS = 0x00004000;
const DT_END_ELLIPSIS = 0x00008000;
const DT_WORD_ELLIPSIS = 0x00040000;

export interface DrawTextLayout {
    /** DrawText's return value: height of the laid-out text in logical units. */
    height: number;
    /** Width of the widest line — what DT_CALCRECT reports as right - left. */
    width: number;
    /** DRAWTEXTPARAMS.uiLengthDrawn: the source characters of the lines laid out, the
     *  break each one ends in (CR/LF, the space at a wrap, hidden & prefixes) included. */
    lengthDrawn: number;
}

type TextCtx = OffscreenCanvasRenderingContext2D;

/** One laid-out line: display text plus the index of its access-key character (-1 if none). */
interface LaidOutLine {
    text: string;
    underline: number;
    /** Characters of the caller's string this line consumes. */
    consumed: number;
}

/** tmHeight (plus tmExternalLeading under DT_EXTERNALLEADING) of the DC's selected font —
 *  the per-line advance GDI uses. Same ascent/descent source and rounding as GetTextMetrics
 *  (writeTextMetrics), so a guest that sizes its own rects from tmHeight agrees with what we
 *  lay out: a rect one tmHeight tall must hold exactly one line. */
function lineAdvance(ctx: TextCtx, fontSize: number, externalLeading: boolean): number {
    let ascent = fontSize * 0.8;
    let descent = fontSize * 0.2;
    try {
        const m = ctx.measureText('ABCgjpqy');
        if (m.fontBoundingBoxAscent !== undefined) {
            ascent = m.fontBoundingBoxAscent;
            descent = m.fontBoundingBoxDescent;
        }
    } catch { /* keep the font-size estimate */ }
    ascent = Math.ceil(ascent);
    const height = Math.max(1, ascent + Math.ceil(descent));
    return externalLeading ? height + Math.round(ascent * 0.15) : height;
}

/** Longest prefix of `s` (from `from`) that fits `maxWidth`, at least one character. */
function fitPrefix(ctx: TextCtx, s: string, from: number, maxWidth: number): number {
    let lo = 1;
    let hi = s.length - from;
    let fit = 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (ctx.measureText(s.slice(from, from + mid)).width <= maxWidth) {
            fit = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return fit;
}

/**
 * For each display character of a raw line, the index of the source character it came from:
 * tabs expand to `tabLen` spaces, and under prefix processing "&&" shows one "&" while a
 * lone "&" disappears (the same rules as parseMnemonicText). Ends with the line's length.
 */
function displaySourceIndices(raw: string, tabLen: number, processPrefix: boolean): number[] {
    const expanded: number[] = [];
    for (let i = 0; i < raw.length; i++) {
        if (raw[i] === '\t' && tabLen > 0) for (let t = 0; t < tabLen; t++) expanded.push(i);
        else expanded.push(i);
    }
    const out: number[] = [];
    for (let i = 0; i < expanded.length; i++) {
        const ch = raw[expanded[i]!];
        if (!processPrefix || ch !== '&') { out.push(expanded[i]!); continue; }
        if (i + 1 < expanded.length) out.push(expanded[++i]!);
    }
    out.push(raw.length);
    return out;
}

/** Greedy DT_WORDBREAK wrap: break at spaces; an unbroken word can exceed the rect.
 *  Native GDI expands DT_CALCRECT for such a word. Segment starts map the access-key
 *  index onto the segment that ends up holding it. */
function wrapLine(ctx: TextCtx, line: string, maxWidth: number): Array<{ text: string; start: number }> {
    if (!line || maxWidth <= 0 || ctx.measureText(line).width <= maxWidth) {
        return [{ text: line, start: 0 }];
    }
    const segs: Array<{ text: string; start: number }> = [];
    let start = 0;
    while (start < line.length) {
        let end = start + fitPrefix(ctx, line, start, maxWidth);
        let next = end;
        if (end < line.length) {
            const brk = line.lastIndexOf(' ', end);
            if (brk > start) {
                end = brk;
                next = brk + 1; // GDI swallows the break space
            } else {
                // Do not split a word just because no prefix fits. Its advance may
                // extend past the wrap limit (and becomes the measured CALCRECT width).
                const afterWord = line.indexOf(' ', end);
                end = afterWord < 0 ? line.length : afterWord;
                next = afterWord < 0 ? end : end + 1;
            }
        }
        segs.push({ text: line.slice(start, end), start });
        start = next > start ? next : start + 1;
    }
    return segs;
}

/** DT_*_ELLIPSIS: shorten an over-wide line to fit, marking the cut with "...". */
function ellipsize(ctx: TextCtx, line: string, maxWidth: number, path: boolean): string {
    if (maxWidth <= 0 || ctx.measureText(line).width <= maxWidth) return line;
    const dots = '...';
    const dotsWidth = ctx.measureText(dots).width;
    const budget = maxWidth - dotsWidth;
    if (budget <= 0) return dots;
    if (!path) {
        const keep = fitPrefix(ctx, line, 0, budget);
        return line.slice(0, keep) + dots;
    }
    // DT_PATH_ELLIPSIS keeps the file name: cut from the middle of the path.
    let head = Math.max(0, fitPrefix(ctx, line, 0, budget / 2));
    let tail = line.length;
    while (tail > head && ctx.measureText(line.slice(0, head) + dots + line.slice(tail - 1)).width <= maxWidth) tail--;
    return line.slice(0, head) + dots + line.slice(tail);
}

/** Render one laid-out line through fillTextWithMnemonic, which owns the underline
 *  geometry. The access-key index is re-encoded as a '&' prefix string so there is
 *  no second copy of that logic. */
function drawLaidOutLine(
    ctx: TextCtx,
    state: { fontQuality: number; fontSize: number; textColorValue: number },
    line: LaidOutLine,
    x: number,
    y: number,
    opts: ReturnType<typeof drawTextPrefixOptions>,
    aliased: boolean,
): void {
    if (opts.drawText !== false && line.text) {
        fillTextGdi(ctx, state, line.text, x, y, aliased);
    }

    if (line.underline < 0 || !opts.drawUnderline) return;

    // Reuse the shared mnemonic helper for underline geometry only. The glyphs
    // were already rasterized above, potentially through the aliased path.
    const esc = (s: string) => s.replace(/&/g, '&&');
    const encoded = esc(line.text.slice(0, line.underline)) + '&' + esc(line.text.slice(line.underline));
    fillTextWithMnemonic(ctx, encoded, x, y, { ...opts, drawText: false });
}

/**
 * DrawText/DrawTextEx layout + render. Unlike TextOut this owns LINE BREAKING: GDI breaks
 * on CR/LF, wraps at word boundaries under DT_WORDBREAK, clips to the rectangle unless
 * DT_NOCLIP, and under DT_CALCRECT measures without drawing. Ignoring DT_WORDBREAK renders
 * a message as one over-wide line that the rect then clips at BOTH ends when it is centred,
 * which is how a dialog loses the head and the tail of its own error text.
 *
 * Returns null only for an unusable HDC; the layout it returns is what the API must report
 * (height, and the measured width DT_CALCRECT writes back into the caller's RECT).
 */
export function drawText(
    gdi: GDIContext,
    hdc: number,
    text: string,
    rect?: { left: number; top: number; right: number; bottom: number },
    format?: number,
): DrawTextLayout | null {
    const ctx = gdi.contexts.get(hdc) as TextCtx | undefined;
    const state = gdi.hdcStates.get(hdc);
    if (!ctx || !state) {
        Logger.warn(LogCategory.GDI32, `drawText: Invalid HDC 0x${hdc.toString(16)} or state`);
        return null;
    }

    const f = format ?? 0;
    const singleLine = (f & DT_SINGLELINE) !== 0;
    const calcOnly = (f & DT_CALCRECT) !== 0;
    const wordBreak = (f & DT_WORDBREAK) !== 0 && !singleLine;
    const prefixOptions = drawTextPrefixOptions(format);
    const aliased = wantsAliasedText(state, gdi);

    // Font must be applied before anything is measured.
    if (state.appliedFont !== state.font) {
        ctx.font = state.font;
        state.appliedFont = state.font;
    }

    // --- Layout -----------------------------------------------------------------
    const source = text ?? '';
    // DT_TABSTOP puts the tab length in bits 15..8; default is 8 characters.
    const tabLen = (f & (DT_EXPANDTABS | DT_TABSTOP)) === 0 ? 0
        : (f & DT_TABSTOP) !== 0 ? (((f >> 8) & 0xff) || 8) : 8;
    const processPrefix = prefixOptions.processPrefix ?? true;
    // Each raw line with the length of the break that ends it. GDI treats CR/LF as part
    // of the line in DT_SINGLELINE mode; they render as nothing.
    const rawLines: Array<{ raw: string; breakLength: number }> = [];
    if (singleLine) {
        const raw = source.replace(/[\r\n]/g, '');
        rawLines.push({ raw, breakLength: source.length - raw.length });
    } else {
        const re = /\r\n|[\r\n]/g;
        let from = 0;
        for (let m = re.exec(source); m; m = re.exec(source)) {
            rawLines.push({ raw: source.slice(from, m.index), breakLength: m[0].length });
            from = m.index + m[0].length;
        }
        rawLines.push({ raw: source.slice(from), breakLength: 0 });
    }

    const boxWidth = rect ? Math.max(0, rect.right - rect.left) : 0;
    const advance = lineAdvance(ctx, state.fontSize, (f & DT_EXTERNALLEADING) !== 0);
    const ellipsis = (f & (DT_END_ELLIPSIS | DT_WORD_ELLIPSIS | DT_PATH_ELLIPSIS)) !== 0;

    const lines: LaidOutLine[] = [];
    let maxWidth = 0;
    for (const line of rawLines) {
        const expanded = tabLen ? line.raw.replace(/\t/g, ' '.repeat(tabLen)) : line.raw;
        const parsed = parseMnemonicText(expanded, processPrefix);
        const sourceAt = displaySourceIndices(line.raw, tabLen, processPrefix);
        const segs = wordBreak && rect
            ? wrapLine(ctx, parsed.display, boxWidth)
            : [{ text: parsed.display, start: 0 }];
        for (let i = 0; i < segs.length; i++) {
            const seg = segs[i]!;
            let display = seg.text;
            if (ellipsis && rect && segs.length === 1) {
                display = ellipsize(ctx, display, boxWidth, (f & DT_PATH_ELLIPSIS) !== 0);
            }
            const underline = parsed.underlineIndex >= seg.start && parsed.underlineIndex < seg.start + seg.text.length
                ? parsed.underlineIndex - seg.start
                : -1;
            const end = i + 1 < segs.length ? sourceAt[segs[i + 1]!.start]! : line.raw.length + line.breakLength;
            lines.push({ text: display, underline, consumed: end - (i === 0 ? 0 : sourceAt[seg.start]!) });
            maxWidth = Math.max(maxWidth, ctx.measureText(display).width);
        }
    }
    // The first line is always laid out; each later one only while it starts inside the
    // rect, unless DT_NOCLIP (or a DT_CALCRECT measurement) lifts the bottom. The return
    // value and uiLengthDrawn both count those lines.
    let laidOut = lines.length;
    if (rect && (f & (DT_NOCLIP | DT_CALCRECT)) === 0) {
        laidOut = 1;
        while (laidOut < lines.length && rect.top + laidOut * advance <= rect.bottom) laidOut++;
    }
    let lengthDrawn = 0;
    for (let i = 0; i < laidOut; i++) lengthDrawn += lines[i]!.consumed;
    const layout: DrawTextLayout = { height: laidOut * advance, width: Math.ceil(maxWidth), lengthDrawn };

    // DT_CALCRECT measures only — no pixels, no dirty marking.
    if (calcOnly) return layout;

    const isOverlay = ctx === gdi.overlayCtx;
    if (isOverlay) {
        gdi.setOverlayDirty(true);
    }
    if (state.appliedFillStyle !== state.textColor) {
        ctx.fillStyle = state.textColor;
        state.appliedFillStyle = state.textColor;
    }

    // --- Render -----------------------------------------------------------------
    // Horizontal origin per line; DT_VCENTER/DT_BOTTOM apply only to a single line
    // (Win32 ignores them for wrapped text, which always starts at the top).
    const originX = rect
        ? ((f & DT_CENTER) !== 0 ? rect.left + boxWidth / 2 : (f & DT_RIGHT) !== 0 ? rect.right : rect.left)
        : 0;
    const align: CanvasTextAlign = (f & DT_CENTER) !== 0 ? 'center' : (f & DT_RIGHT) !== 0 ? 'right' : 'left';
    let originY = rect ? rect.top : 0;
    if (rect && singleLine) {
        if ((f & DT_VCENTER) !== 0) originY = rect.top + (rect.bottom - rect.top - advance) / 2;
        else if ((f & DT_BOTTOM) !== 0) originY = rect.bottom - advance;
    }

    const paint = (target: TextCtx): void => {
        target.textBaseline = 'top';
        target.textAlign = align;
        // The DC's own clip region bounds the format rect, and applies to every target
        // this paints on (DC canvas and the selected bitmap's canvas alike).
        const dcClipped = gdi.beginClipOn(hdc, target as OffscreenCanvasRenderingContext2D);
        // Clipped to the rect unless DT_NOCLIP — GDI never spills DrawText outside it.
        const clipped = !!rect && (f & DT_NOCLIP) === 0;
        if (clipped) {
            target.save();
            target.beginPath();
            target.rect(rect!.left, rect!.top, boxWidth, Math.max(0, rect!.bottom - rect!.top));
            target.clip();
        }
        // OPAQUE background covers the whole rect, matching what a control's erase does.
        if (state.bkMode === 2 && rect) {
            target.fillStyle = state.bkColor;
            target.fillRect(rect.left, rect.top, boxWidth, rect.bottom - rect.top);
            target.fillStyle = state.textColor;
        }
        for (let i = 0; i < lines.length; i++) {
            drawLaidOutLine(target, state, lines[i], originX, originY + i * advance, prefixOptions, aliased);
        }
        if (clipped) target.restore();
        if (dcClipped) (target as OffscreenCanvasRenderingContext2D).restore();
        target.textAlign = 'left';
        target.textBaseline = 'top';
    };

    // Same contract as TextOut: a DIBSection selected into this DC IS the pixel surface,
    // so the glyphs have to reach the guest bits or the next SelectObject discards them,
    // and the rect that goes back starts from the bits the app has there now.
    // Without a format rect DrawText lays out from the origin, so the laid-out extent is
    // the whole reach; the alignment origin can sit at its centre or right edge.
    const painted = rect
        ? { x: rect.left, y: rect.top, w: boxWidth, h: rect.bottom - rect.top }
        : { x: originX - layout.width, y: originY, w: layout.width * 2, h: layout.height };
    const back = gdi.clipCopyRect(hdc, painted.x - 2, painted.y - 2, painted.w + 4, painted.h + 4);
    if (back) refreshCanvasFromDibSectionRect(gdi, hdc, state.hBitmap, ctx, back.x, back.y, back.w, back.h);

    paint(ctx);
    if (state.bkMode === 2) state.appliedFillStyle = state.textColor;

    if (back) writeBackDibSectionRect(state.hBitmap, ctx, back.x, back.y, back.w, back.h);

    // Mark as dirty for ReleaseDC optimization
    gdi.markDirty(hdc);

    // Invalidate image data cache after drawing
    gdi.invalidateImageDataCache(hdc);

    // If this is a memory DC with linked bitmap, update the bitmap canvas
    const linkedBitmap = (ctx.canvas as any).__bitmapCanvas;
    if (linkedBitmap) {
        const bitmapCtx = linkedBitmap.getContext('2d') as TextCtx | null;
        if (bitmapCtx) {
            bitmapCtx.font = state.font;
            bitmapCtx.fillStyle = state.textColor;
            paint(bitmapCtx);
        }
    }

    return layout;
}
