import { SystemResourceProvider } from "../../core/resources/system-resource-provider";
import { System } from "../../core/system";
import { resolveBitmapRgba } from "../../modules/gdi32/bitmap-resolve";
import type { GDIContext } from "../../modules/gdi32/context";
import { CanvasDrawing, brushOf } from "../../modules/gdi32/drawing-context";
import { getStockObject, isStockObject } from "../../modules/gdi32/gdi-objects";
import { readMapping } from "../../modules/gdi32/painting-dc-state";
import { getSystemColorRef } from "../../modules/user32/system";
import { Guest32 } from "../guest32";
import type { Brush, DrawingContext, GdiGuest, Pattern, Pen } from "./device-context";

/** A DC in the coordinates of the program. */
class MappedDrawing extends CanvasDrawing {
    override get mapping() { return readMapping(this.hdc); }
    draws(gdi: GDIContext): boolean { return this.gdi === gdi; }
}

export class GdiGuest32 extends Guest32 implements GdiGuest {
    private drawing: MappedDrawing | undefined;

    private get gdi() { return System.getInstance().gdiContext; }

    device(hdc: number): DrawingContext | undefined {
        const { gdi } = this;
        if (!this.drawing?.draws(gdi)) this.drawing = new MappedDrawing(gdi);
        return this.drawing!.at(hdc);
    }

    systemColor(index: number): number { return getSystemColorRef(index); }
    isObject(handle: number): boolean {
        return isStockObject(handle) ? !!getStockObject(handle) : this.gdi.objects.has(handle) || !!SystemResourceProvider.getInstance().getUserObject(handle);
    }
    stockObject(index: number): number { return (0x80000000 | index) >>> 0; }
    brush(handle: number, dc: DrawingContext): Brush | undefined { return brushOf(this.gdi, handle, dc.attributes); }

    pattern(bitmap: number): Pattern | undefined {
        const object = SystemResourceProvider.getInstance().getUserObject(bitmap) as { type: string; bmBpp?: number; bitsPtr?: number } | undefined | null;
        const pixels = object?.type === "BITMAP" ? resolveBitmapRgba(bitmap, System.getInstance().process?.getCurrentMemory()) : null;
        if (!pixels) return undefined;
        const { data, width, height } = pixels, colors = new Uint32Array(new Uint8Array(data.subarray(0, 4 * width * height)).buffer);
        // The table of a DIB section has the colors even where it has two of them only.
        return { picture: { width, height, colors: colors.map(color => color & 0xffffff) }, mono: object!.bmBpp === 1 && !object!.bitsPtr };
    }

    createPen({ style, width, color, dashes }: Pen): number { return this.gdi.createPen(style, width, color, dashes); }
    createBrush(brush: Brush, bitmap = 0): number { return this.gdi.createBrush(brush, bitmap); }
}

// @transient(holds the call being answered, and only until it is answered)
export const gdiGuest32 = new GdiGuest32();
