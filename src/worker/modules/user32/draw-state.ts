/**
 * DrawState and GrayString: one image — text, an icon, a bitmap or whatever the caller's
 * callback paints — drawn as it is, or reduced to its shape and repainted in the colours of
 * a state. The shape is what a monochrome bitmap keeps of the image.
 */
import type { ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import { Logger, LogCategory } from '../../core/logger';
import { System } from '../../core/system';
import { Marshaler } from '../../core/memory/marshaler';
import { encodeAnsi } from '../codepage-utils';
import type { GDIContext } from '../gdi32/context';
import { getBitmapObjectDimensions, getIconObjectDimensions } from '../gdi32/bitmap-resolve';
import { getSystemColorBrush } from './system';
import { drawIconToHdc } from './window-drawing';

const DST_COMPLEX = 0, DST_TEXT = 1, DST_PREFIXTEXT = 2, DST_ICON = 3, DST_BITMAP = 4;
const DSS_UNION = 0x10, DSS_DISABLED = 0x20, DSS_MONO = 0x80, DSS_HIDEPREFIX = 0x200, DSS_PREFIXONLY = 0x400, DSS_RIGHT = 0x8000;
const DT_RIGHT = 0x2, DT_SINGLELINE = 0x20, DT_NOCLIP = 0x100, DT_CALCRECT = 0x400, DT_NOPREFIX = 0x800;
const DT_HIDEPREFIX = 0x100000, DT_PREFIXONLY = 0x200000;
const COLOR_3DSHADOW = 16, COLOR_GRAYTEXT = 17, COLOR_3DHILIGHT = 20;
const BLACK_BRUSH = 0x80000004;
const OBJ_FONT = 6;
const SRCCOPY = 0x00CC0020;

interface Image {
    type: number;
    /** The icon or bitmap handle. */
    handle: number;
    text: string;
    textFormat: number;
    width: number;
    height: number;
}

/** A brush laid through the image's shape, `offset` pixels right and down. */
interface Layer { brush: number; offset: number }

const gdiContext = (): GDIContext => System.getInstance().gdiContext;

function textExtent(gdi: GDIContext, hdc: number, text: string, format: number): { width: number; height: number } | null {
    return gdi.drawText(hdc, text, { left: 0, top: 0, right: 0, bottom: 0 }, (format & ~DT_RIGHT) | DT_CALCRECT | DT_SINGLELINE);
}

function readText(mem: Uint8Array, ptr: number, count: number, wide: boolean): string {
    if (!ptr) return '';
    if (!wide) return count > 0 ? Marshaler.readStringN(mem, ptr, count) : Marshaler.readString(mem, ptr);
    const text = Marshaler.readWideString(mem, ptr);
    return count > 0 ? text.substring(0, count) : text;
}

function paint(gdi: GDIContext, hdc: number, image: Image, x: number, y: number): boolean {
    const { width, height } = image;
    switch (image.type) {
        case DST_TEXT:
        case DST_PREFIXTEXT:
            return !!gdi.drawText(hdc, image.text, { left: x, top: y, right: x + width, bottom: y + height }, image.textFormat);
        case DST_ICON:
            return drawIconToHdc(hdc, image.handle, x, y, width, height);
        default: {
            const source = gdi.createCompatibleDC(hdc);
            if (!source) return false;
            const previous = gdi.selectObject(source, image.handle);
            const drawn = !!previous && gdi.bitBlt(hdc, x, y, width, height, source, 0, 0, SRCCOPY);
            if (previous) gdi.selectObject(source, previous);
            gdi.deleteDC(source);
            return drawn;
        }
    }
}

/** A memory DC of the image's size with `hdc`'s font, for the callback or the shape. */
function scratchDC(gdi: GDIContext, hdc: number, width: number, height: number): number {
    const dc = gdi.createSizedMemoryDC(width, height);
    if (dc) gdi.selectObject(dc, gdi.getCurrentObjectHandle(hdc, OBJ_FONT));
    return dc;
}

/** Black on white, as a fresh monochrome DC paints. */
function shapeDC(gdi: GDIContext, hdc: number, width: number, height: number): number {
    const dc = scratchDC(gdi, hdc, width, height);
    if (dc) gdi.fillRect(dc, 0, 0, width, height, '#FFFFFF');
    return dc;
}

function readPixels(gdi: GDIContext, dc: number, width: number, height: number): Uint8ClampedArray | null {
    return gdi.getDC(dc)?.getImageData(0, 0, width, height).data ?? null;
}

/**
 * The black pixels of a monochrome copy. Drawing maps a colour to the nearer of black and
 * white; a blit keeps white only where the source has exactly its background colour.
 */
function readShape(gdi: GDIContext, dc: number, width: number, height: number, blitted: boolean): Uint8Array | null {
    const pixels = readPixels(gdi, dc, width, height);
    if (!pixels) return null;
    const limit = blitted ? 3 * 255 : (3 * 256) / 2;
    const shape = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < shape.length; i++, p += 4) {
        shape[i] = pixels[p]! + pixels[p + 1]! + pixels[p + 2]! < limit ? 1 : 0;
    }
    return shape;
}

/** Lay each brush over `hdc` through the shape. */
function paintLayers(gdi: GDIContext, hdc: number, x: number, y: number, width: number, height: number, shape: Uint8Array, layers: Layer[]): boolean {
    const reach = Math.max(...layers.map((layer) => layer.offset));
    const w = width + reach, h = height + reach;
    const target = gdi.createSizedMemoryDC(w, h);
    const fill = gdi.createSizedMemoryDC(w, h);
    try {
        if (!target || !fill || !gdi.bitBlt(target, 0, 0, w, h, hdc, x, y, SRCCOPY)) return false;
        const surface = gdi.getDC(target);
        const image = surface?.getImageData(0, 0, w, h);
        if (!surface || !image) return false;
        for (const { brush, offset } of layers) {
            gdi.selectObject(fill, brush);
            gdi.fillRect(fill, 0, 0, w, h);
            const colour = readPixels(gdi, fill, w, h);
            if (!colour) return false;
            for (let row = 0; row < height; row++) {
                for (let col = 0; col < width; col++) {
                    if (!shape[row * width + col]) continue;
                    const at = ((row + offset) * w + col + offset) * 4;
                    image.data[at] = colour[at]!;
                    image.data[at + 1] = colour[at + 1]!;
                    image.data[at + 2] = colour[at + 2]!;
                    image.data[at + 3] = 255;
                }
            }
        }
        surface.putImageData(image, 0, 0);
        gdi.invalidateImageDataCache(target);
        return gdi.bitBlt(hdc, x, y, w, h, target, 0, 0, SRCCOPY);
    } finally {
        if (target) gdi.releaseDC(target);
        if (fill) gdi.releaseDC(fill);
    }
}

/** Run a guest BOOL proc, then `done` with its answer; `done`'s value is what the API returns. */
function callImageProc(
    ctx: Parameters<ThunkImplementation>[0], proc: number, args: number[], cleanup: number, source: string,
    done: (answer: number) => number, abandon: () => void,
): ReturnType<ThunkImplementation> {
    const callbacks = System.getInstance().process?.dispatcher?.callbackManager;
    const frameId = callbacks?.saveSuspendedThunkContext(ctx, cleanup, source);
    if (!callbacks || !frameId) { abandon(); return 0; }
    const { callbackId } = callbacks.invokeCallback(proc, args, 0, done, false, source, frameId);
    if (!callbackId) {
        callbacks.abandonSuspendedFrame(frameId);
        abandon();
        return 0;
    }
    return { value: 0, callbackId, suspendedForCallback: true, stackCleanup: cleanup, skipStackCheck: true };
}

function drawState(ctx: Parameters<ThunkImplementation>[0], mem: Uint8Array, args: number[], wide: boolean): ReturnType<ThunkImplementation> {
    const [hdc, hbr, proc, lData, wData] = args.map((arg) => arg >>> 0) as [number, number, number, number, number];
    const x = args[5]! | 0, y = args[6]! | 0, cx = args[7]! | 0, cy = args[8]! | 0, flags = args[9]! >>> 0;
    const gdi = gdiContext();
    if (!gdi.getDC(hdc)) return 0;

    const type = flags & 0xf;
    const image: Image = { type, handle: lData, text: '', textFormat: DT_NOCLIP, width: cx, height: cy };
    let natural: { width: number; height: number } | null = null;
    switch (type) {
        case DST_TEXT:
        case DST_PREFIXTEXT:
            image.text = readText(mem, lData, wData | 0, wide);
            if (type === DST_TEXT) image.textFormat |= DT_NOPREFIX;
            if (flags & DSS_RIGHT) image.textFormat |= DT_RIGHT;
            if (flags & DSS_HIDEPREFIX) image.textFormat |= DT_HIDEPREFIX;
            if (flags & DSS_PREFIXONLY) image.textFormat |= DT_PREFIXONLY;
            natural = textExtent(gdi, hdc, image.text, image.textFormat);
            break;
        case DST_ICON: natural = getIconObjectDimensions(lData); break;
        case DST_BITMAP: natural = getBitmapObjectDimensions(lData); break;
        case DST_COMPLEX: if (!proc) return 0; break;
        default: return 0;
    }
    image.width ||= natural?.width ?? 0;
    image.height ||= natural?.height ?? 0;
    const { width, height } = image;
    Logger.verbose(LogCategory.USER32,
        `DrawState(hdc=0x${hdc.toString(16)}, type=${type}, data=0x${lData.toString(16)}, (${x},${y}) ${width}x${height}, flags=0x${flags.toString(16)})`);
    if (width <= 0 || height <= 0) return 0;

    const plain = !(flags & (DSS_UNION | DSS_DISABLED | DSS_MONO));
    if (plain && type !== DST_COMPLEX) return paint(gdi, hdc, image, x, y) ? 1 : 0;

    const work = plain ? scratchDC(gdi, hdc, width, height) : shapeDC(gdi, hdc, width, height);
    if (!work) return 0;
    const finish = (answer: number): number => {
        const shape = plain ? null : readShape(gdi, work, width, height, type === DST_BITMAP);
        if (plain) gdi.bitBlt(hdc, x, y, width, height, work, 0, 0, SRCCOPY);
        gdi.releaseDC(work);
        if (!shape) return answer;
        if (flags & DSS_UNION) {
            for (let i = 0; i < shape.length; i++) if ((i % width + Math.floor(i / width)) & 1) shape[i] = 0;
        }
        const layers = flags & DSS_DISABLED
            ? [{ brush: getSystemColorBrush(COLOR_3DHILIGHT), offset: 1 }, { brush: getSystemColorBrush(COLOR_3DSHADOW), offset: 0 }]
            : [{ brush: hbr || BLACK_BRUSH, offset: 0 }];
        return paintLayers(gdi, hdc, x, y, width, height, shape, layers) ? answer : 0;
    };
    if (type !== DST_COMPLEX) return finish(paint(gdi, work, image, 0, 0) ? 1 : 0);

    if (plain) {
        // The proc draws over what the window shows, with the DC's own colours.
        gdi.bitBlt(work, 0, 0, width, height, hdc, x, y, SRCCOPY);
        gdi.setTextColor(work, gdi.getTextColor(hdc));
        gdi.setBkColor(work, gdi.getBkColor(hdc));
        // Zero, which GetBkMode does not tell, leaves text without a background.
        gdi.setBkMode(work, gdi.hdcStates.get(hdc)!.bkMode);
    }
    return callImageProc(ctx, proc, [work, lData, wData, width, height], 40, 'DrawState', finish, () => gdi.releaseDC(work));
}

function grayString(ctx: Parameters<ThunkImplementation>[0], mem: Uint8Array, args: number[], wide: boolean): ReturnType<ThunkImplementation> {
    const [hdc, hbr, proc, lpData] = args.map((arg) => arg >>> 0) as [number, number, number, number];
    const count = args[4]! | 0, x = args[5]! | 0, y = args[6]! | 0;
    let width = args[7]! | 0, height = args[8]! | 0;
    const gdi = gdiContext();
    if (!gdi.getDC(hdc)) return 0;

    // With a callback lpData is the application's own unless it left a size to be measured.
    const text = !proc || !count || !width || !height ? readText(mem, lpData, count, wide) : '';
    if (!width || !height) {
        const natural = textExtent(gdi, hdc, text, DT_NOPREFIX);
        width ||= natural?.width ?? 0;
        height ||= natural?.height ?? 0;
    }
    if (width <= 0 || height <= 0) return 0;

    const work = shapeDC(gdi, hdc, width, height);
    if (!work) return 0;
    const finish = (answer: number): number => {
        const shape = readShape(gdi, work, width, height, false);
        gdi.releaseDC(work);
        // FALSE from the proc draws nothing, except with a count of -1: the image, not grayed.
        if (!shape || (!answer && count !== -1)) return 0;
        const own = answer ? 0 : gdi.createSolidBrush(gdi.getTextColor(hdc));
        const drawn = paintLayers(gdi, hdc, x, y, width, height, shape, [{ brush: own || hbr || getSystemColorBrush(COLOR_GRAYTEXT), offset: 0 }]);
        if (own) gdi.deleteObject(own);
        return drawn ? 1 : 0;
    };
    if (!proc) {
        return finish(gdi.drawText(work, text, { left: 0, top: 0, right: width, bottom: height }, DT_NOPREFIX | DT_SINGLELINE | DT_NOCLIP) ? 1 : 0);
    }
    return callImageProc(ctx, proc, [work, lpData, count || (wide ? text : encodeAnsi(text)).length], 36, 'GrayString', finish, () => gdi.releaseDC(work));
}

export function registerDrawStateExports(exports: Record<string, ThunkImplementation>): void {
    exports['DrawStateA'] = (ctx, mem, args) => drawState(ctx, mem, args, false);
    exports['DrawStateW'] = (ctx, mem, args) => drawState(ctx, mem, args, true);
    exports['GrayStringA'] = (ctx, mem, args) => grayString(ctx, mem, args, false);
    exports['GrayStringW'] = (ctx, mem, args) => grayString(ctx, mem, args, true);
}
