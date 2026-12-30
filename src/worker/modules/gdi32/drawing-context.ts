import { asArrayBufferView } from "../../../dom-buffer";
import { boxAround, defaultDrawingAttributes, type Brush, type DrawingAttributes, type DrawingContext, type Pen } from "../../winapi/gdi32/device-context";
import type { Area, Bounds } from "../../winapi/gdi32/rasterizer";
import { bitmapMemory } from "./bitmap-memory";
import { fillDibSectionRect, resolveDibSectionRectRgba, writeBackDibSectionRect } from "./bitmap-resolve";
import type { DcState, GDIContext, GDIObject } from "./context";
import type { DcMapping } from "./painting-dc-state";
import { PS_NULL, PS_SOLID, STOCK_DC_BRUSH, STOCK_DC_PEN, colorToCss, cssToColor, getStockObject, isStockObject, type HatchBrushData, type PatternBrushData } from "./gdi-objects";

const TRANSPARENT = 1;
/** From how many rectangles on one path is faster than fillRect for each of them. */
const PATH = 5;

// @transient(constant)
const PIXELS: Readonly<DcMapping> = Object.freeze({
    mapMode: 1, graphicsMode: 1, wndOrgX: 0, wndOrgY: 0, vportOrgX: 0, vportOrgY: 0, wndExtX: 1, wndExtY: 1, vportExtX: 1, vportExtY: 1,
});

const objectOf = (gdi: GDIContext, handle: number): GDIObject | undefined =>
    (isStockObject(handle) ? getStockObject(handle) ?? undefined : gdi.objects.get(handle));
const isStock = (handle: number, index: number) => isStockObject(handle) && (handle & 0x7fffffff) === index;

export function brushOf(gdi: GDIContext, handle: number, attributes = defaultDrawingAttributes()): Brush | undefined {
    if (isStock(handle, STOCK_DC_BRUSH)) return { color: attributes.brushColor };
    const object = objectOf(gdi, handle), data = object?.data as string | HatchBrushData | PatternBrushData | undefined;
    if (object?.type !== "BRUSH" || !data || data === "transparent") return undefined;
    return typeof data === "string" ? { color: cssToColor(data) } : data;
}

// @transient(host pixels, filled before every use)
let pictureCanvas: OffscreenCanvas | undefined;

/** A canvas-backed DC as the shared code draws on it, in pixels. One object serves one GDIContext, a call at a time. */
export class CanvasDrawing implements DrawingContext {
    protected hdc = 0;
    private state!: DcState;
    private canvas!: OffscreenCanvas;

    constructor(protected readonly gdi: GDIContext) {}

    at(hdc: number): this | undefined {
        // A DIB section that the canvas has not caught up with stays so until something is drawn.
        const context = this.gdi.peekContext(hdc), state = this.gdi.hdcStates.get(hdc);
        if (!context || !state) return undefined;
        this.hdc = hdc;
        this.state = state;
        this.canvas = context.canvas;
        return this;
    }

    get mapping(): Readonly<DcMapping> { return PIXELS; }
    get attributes(): DrawingAttributes { return this.state.drawing ??= defaultDrawingAttributes(); }
    get width(): number { return this.canvas.width; }
    get height(): number { return this.canvas.height; }
    get clip(): readonly number[] | null { return this.state.clip?.region?.rects ?? null; }
    get textColor(): number { return this.state.textColorValue; }
    get backgroundColor(): number { return cssToColor(this.state.bkColor); }
    get opaque(): boolean { return this.state.bkMode !== TRANSPARENT; }
    get x(): number { return this.gdi.getCurrentPosition(this.hdc).x; }
    get y(): number { return this.gdi.getCurrentPosition(this.hdc).y; }
    get brush(): Brush | undefined { return brushOf(this.gdi, this.state.hBrush, this.attributes); }

    get pen(): Pen | undefined {
        const handle = this.state.hPen, pen = objectOf(this.gdi, handle);
        if (pen?.type !== "PEN" || pen.penStyle === PS_NULL) return undefined;
        const color = isStock(handle, STOCK_DC_PEN) ? this.attributes.penColor : pen.penColor ?? 0;
        return { style: pen.penStyle ?? PS_SOLID, width: pen.penWidth ?? 1, color, dashes: pen.penDashes };
    }

    moveTo(x: number, y: number): void { this.gdi.setCurrentPosition(this.hdc, x, y); }

    fill(area: Area, color: number): void {
        const { gdi, state } = this, targets = this.targets();
        // The bitmap can have less colors than that.
        let shown = color;
        for (let i = 0; i < area.length; i += 4) {
            shown = fillDibSectionRect(state.hBitmap, area[i]!, area[i + 1]!, area[i + 2]!, area[i + 3]!, color & 0xff, color >> 8 & 0xff, color >> 16 & 0xff) ?? color;
        }
        const css = colorToCss(gdi, shown);
        for (const target of targets) {
            target.fillStyle = css;
            const path = area.length >= 4 * PATH, add = path ? target.rect : target.fillRect;
            if (path) target.beginPath();
            for (let i = 0; i < area.length; i += 4) add.call(target, area[i]!, area[i + 1]!, area[i + 2]! - area[i]!, area[i + 3]! - area[i + 1]!);
            if (path) target.fill();
        }
        state.appliedFillStyle = css;
        this.changed(boxAround(area));
    }

    change(box: Bounds, work: (pixels: Uint32Array) => void): void {
        const { state: { hBitmap } } = this, { left, top } = box, width = box.right - left, height = box.bottom - top, targets = this.targets();
        const memory = hBitmap ? bitmapMemory().allBytes() : undefined;
        const section = memory && resolveDibSectionRectRgba(hBitmap, memory, left, top, width, height);
        const image = section ? new ImageData(asArrayBufferView(section.data), width, height) : targets[0]!.getImageData(left, top, width, height);
        work(new Uint32Array(image.data.buffer, image.data.byteOffset, width * height));
        for (const target of targets) target.putImageData(image, left, top);
        writeBackDibSectionRect(hBitmap, { getImageData: () => image }, left, top, width, height);
        this.changed(box);
    }

    put(picture: ImageData, left: number, top: number): void {
        const { gdi, hdc, state } = this, { width, height } = picture, targets = this.targets();
        // A picture that is drawn as a whole need not be read back.
        const drawn = { getImageData: (x: number, y: number, w: number, h: number) => (w === width && h === height ? picture : targets[0]!.getImageData(x, y, w, h)) };
        // The clip region of a canvas does not hold for putImageData.
        gdi.forEachClipPart(hdc, left, top, width, height, (x, y, w, h) => {
            for (const target of targets) target.putImageData(picture, left, top, x - left, y - top, w, h);
            writeBackDibSectionRect(state.hBitmap, drawn, x, y, w, h);
        });
        this.changed({ left, top, right: left + width, bottom: top + height });
    }

    stretch(picture: ImageData, left: number, top: number, width: number, height: number): void {
        const { gdi, hdc, state } = this, targets = this.targets();
        if (pictureCanvas?.width !== picture.width || pictureCanvas.height !== picture.height) pictureCanvas = new OffscreenCanvas(picture.width, picture.height);
        pictureCanvas.getContext("2d")!.putImageData(picture, 0, 0);
        for (const target of targets) {
            const clipped = gdi.beginClipOn(hdc, target), { imageSmoothingEnabled } = target;
            target.imageSmoothingEnabled = true;
            target.drawImage(pictureCanvas, left, top, width, height);
            target.imageSmoothingEnabled = imageSmoothingEnabled;
            if (clipped) target.restore();
        }
        gdi.forEachClipPart(hdc, left, top, width, height, (x, y, w, h) => { writeBackDibSectionRect(state.hBitmap, targets[0]!, x, y, w, h); });
        this.changed({ left, top, right: left + width, bottom: top + height });
    }

    /** The canvas of the DC, and that of the bitmap in it. */
    private targets(): OffscreenCanvasRenderingContext2D[] {
        const context = this.gdi.contexts.get(this.hdc)!;
        const bitmap = (context.canvas as { __bitmapCanvas?: OffscreenCanvas }).__bitmapCanvas?.getContext("2d");
        return bitmap ? [context, bitmap] : [context];
    }

    private changed({ left, top, right, bottom }: Bounds): void {
        const { gdi, hdc } = this;
        if (this.canvas === gdi.overlayCtx?.canvas) gdi.setOverlayDirty(true);
        gdi.expandDirtyRect(hdc, left, top, right - left, bottom - top);
        gdi.markDirty(hdc);
        gdi.invalidateImageDataCache(hdc);
    }
}
