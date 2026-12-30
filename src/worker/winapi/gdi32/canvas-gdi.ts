import { SystemResourceProvider } from "../../core/resources/system-resource-provider";
import { System } from "../../core/system";
import { bitmapMemory } from "../../modules/gdi32/bitmap-memory";
import { resolveBitmapRgba } from "../../modules/gdi32/bitmap-resolve";
import type { GDIContext } from "../../modules/gdi32/context";
import { CanvasDrawing, brushOf } from "../../modules/gdi32/drawing-context";
import { getStockObject, isStockObject } from "../../modules/gdi32/gdi-objects";
import { readMapping } from "../../modules/gdi32/painting-dc-state";
import { getSystemColorRef } from "../../modules/user32/system";
import type { Guest } from "../guest";
import type { GdiGuest } from "./device-context";

/** The GDI of the running program. */
export const currentGdi = (): GDIContext => System.getInstance().gdiContext;

/** A DC in the coordinates of the program. */
class MappedDrawing extends CanvasDrawing {
    override get mapping() { return readMapping(this.hdc); }
    draws(gdi: GDIContext): boolean { return this.gdi === gdi; }
}

// @transient(set for every call that draws)
let drawing: MappedDrawing | undefined;

/**
 * Gives a guest of either ABI what GDI asks of it. This is a function, which exists before the module has run,
 * because our modules import each other in circles and some of them begin here.
 */
export function withGdi<G extends Guest>(guest: G): G & GdiGuest {
    const additions: Omit<GdiGuest, keyof Guest> = {
        device(hdc) {
            const gdi = currentGdi();
            if (!drawing?.draws(gdi)) drawing = new MappedDrawing(gdi);
            return drawing!.at(hdc);
        },
        systemColor: getSystemColorRef,
        isObject: handle => isStockObject(handle) ? !!getStockObject(handle)
            : currentGdi().objects.has(handle) || !!SystemResourceProvider.getInstance().getUserObject(handle),
        stockObject: index => (0x80000000 | index) >>> 0,
        brush: (handle, dc) => brushOf(currentGdi(), handle, dc.attributes),
        pattern(bitmap) {
            const object = SystemResourceProvider.getInstance().getUserObject(bitmap) as { type: string; bmBpp?: number; bitsPtr?: number } | undefined | null;
            const pixels = object?.type === "BITMAP" ? resolveBitmapRgba(bitmap, bitmapMemory().allBytes()) : null;
            if (!pixels) return undefined;
            const { data, width, height } = pixels, colors = new Uint32Array(new Uint8Array(data.subarray(0, 4 * width * height)).buffer);
            // The table of a DIB section has the colors even where it has two of them only.
            return { picture: { width, height, colors: colors.map(color => color & 0xffffff) }, mono: object!.bmBpp === 1 && !object!.bitsPtr };
        },
        createPen: ({ style, width, color, dashes }) => currentGdi().createPen(style, width, color, dashes),
        createBrush: (brush, bitmap = 0) => currentGdi().createBrush(brush, bitmap),
    };
    return Object.assign(guest, additions);
}
