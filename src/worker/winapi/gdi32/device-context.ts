import type { DcMapping } from "../../modules/gdi32/painting-dc-state";
import type { Guest } from "../guest";
import type { Area, Bounds } from "./rasterizer";

export const R2_NOT = 6, R2_XORPEN = 7, R2_COPYPEN = 13;
export const PS_NULL = 5, PS_INSIDEFRAME = 6, BS_NULL = 1;

/** What only shapes look at in a device context. */
export interface DrawingAttributes {
    rop2: number;
    fillMode: number;
    arcDirection: number;
    /** Where a pattern begins, in pixels. */
    brushX: number;
    brushY: number;
    /** Colors of the stock objects DC_BRUSH and DC_PEN. */
    brushColor: number;
    penColor: number;
    /** How far the dashes of the pen are, for a line that goes on from the last one. */
    dashPhase: number;
    /** Where an arc has ended, in sixteenths of a pixel, while that is the current position. */
    arcEnd?: readonly [x: number, y: number];
    /** Of SetStretchBltMode. BLACKONWHITE while it is absent. */
    stretchMode?: number;
}

export const defaultDrawingAttributes = (): DrawingAttributes =>
    ({ rop2: R2_COPYPEN, fillMode: 1, arcDirection: 1, brushX: 0, brushY: 0, brushColor: 0xffffff, penColor: 0, dashPhase: 0 });

export interface Pen {
    style: number;
    width: number;
    color: number;
    /** For a pen of ExtCreatePen: lengths in pixels of what it draws and leaves out in turn. It never fills the gaps. */
    dashes?: readonly number[];
}

/** Colors from the upper left corner on, row by row. */
export interface Picture { width: number; height: number; colors: ArrayLike<number> }

/** A picture for a brush, which gets the colors of the device context if it is `mono`. */
export interface Pattern { picture: Picture; mono: boolean }

/** A brush of one color, with a hatch in that color, or with a picture. */
export type Brush = { color: number; hatch?: number } | Pattern;

/** A device context while something is drawn. Colors are COLORREFs without the upper byte. */
export interface DrawingContext {
    readonly attributes: DrawingAttributes;
    readonly mapping: Readonly<DcMapping>;
    readonly width: number;
    readonly height: number;
    /** Rectangles, none of them over another one: left, top, right and bottom of each. Null when everything may be drawn at. */
    readonly clip: readonly number[] | null;
    /** Undefined for the null pen, and for the null brush. */
    readonly pen: Pen | undefined;
    readonly brush: Brush | undefined;
    readonly textColor: number;
    readonly backgroundColor: number;
    /** Whether gaps in lines and hatches get the background color. Functions that only fill a rectangle do that anyway. */
    readonly opaque: boolean;
    /** The current position, as the program gave it. */
    readonly x: number;
    readonly y: number;
    moveTo(x: number, y: number): void;
    /** Both get pixels inside of the surface and of the clip region only. */
    fill(area: Area, color: number): void;
    /** Lets `work` change the pixels of a box, which are colors with something in the upper byte. */
    change(box: Bounds, work: (pixels: Uint32Array) => void): void;
    /** Puts an opaque picture there. */
    put(picture: ImageData, left: number, top: number): void;
    /** The same in another size, with colors between those of the picture. */
    stretch(picture: ImageData, left: number, top: number, width: number, height: number): void;
}

export interface GdiGuest extends Guest {
    /** Undefined when there is no such device context. It is good until the next call. */
    device(hdc: number): DrawingContext | undefined;
    systemColor(index: number): number;
    isObject(handle: number): boolean;
    stockObject(index: number): number;
    /** The brush as it is in a device context. Undefined for the null brush and for what is no brush. */
    brush(handle: number, dc: DrawingContext): Brush | undefined;
    /** The pixels of a bitmap for a brush. */
    pattern(bitmap: number): Pattern | undefined;
    createPen(pen: Pen): number;
    /** `bitmap` is what GetObject tells about a brush with a pattern. */
    createBrush(brush: Brush, bitmap?: number): number;
}

const nearest = (value: number) => Math.floor(value + 0.5);
/** Where a point that the program gives is, in pixels. */
export const exactX = ({ mapping: m }: DrawingContext, x: number): number => (x - m.wndOrgX) * m.vportExtX / m.wndExtX + m.vportOrgX;
export const exactY = ({ mapping: m }: DrawingContext, y: number): number => (y - m.wndOrgY) * m.vportExtY / m.wndExtY + m.vportOrgY;
export const deviceX = (dc: DrawingContext, x: number): number => nearest(exactX(dc, x));
export const deviceY = (dc: DrawingContext, y: number): number => nearest(exactY(dc, y));
/** The other way around, also from a place between two pixels. */
export const logicalX = ({ mapping: m }: DrawingContext, x: number): number => nearest((x - m.vportOrgX) * m.wndExtX / m.vportExtX + m.wndOrgX);
export const logicalY = ({ mapping: m }: DrawingContext, y: number): number => nearest((y - m.vportOrgY) * m.wndExtY / m.vportExtY + m.wndOrgY);

/** What is put on the pixels: a picture that repeats. Where its color is negative, nothing is drawn. */
export type Paint = Picture;

export const solid = (color: number): Paint => ({ width: 1, height: 1, colors: [color & 0xffffff] });

/** By HS_HORIZONTAL and so on. */
const HATCHES: readonly ((x: number, y: number) => boolean)[] = [
    (_, y) => y === 3, x => x === 4, (x, y) => x === y, (x, y) => x + y === 7, (x, y) => x === 4 || y === 3, (x, y) => x === y || x + y === 7,
];

/** A hatch and a black and white picture take their colors from the device context. */
export function paintOf(dc: DrawingContext, brush: Brush, opaque = dc.opaque): Paint {
    if ("picture" in brush) {
        const { picture, mono } = brush;
        return mono ? { ...picture, colors: Array.from(picture.colors, bit => (bit & 0xffffff ? dc.backgroundColor : dc.textColor)) } : picture;
    }
    const lines = brush.hatch === undefined ? undefined : HATCHES[brush.hatch];
    if (!lines) return solid(brush.color);
    const between = opaque ? dc.backgroundColor : -1;
    return { width: 8, height: 8, colors: Array.from({ length: 64 }, (_, i) => (lines(i & 7, i >> 3) ? brush.color & 0xffffff : between)) };
}

/** The smallest box around the clip region. */
export function boundsOf({ width, height, clip }: DrawingContext): Bounds {
    const bounds = { left: 0, top: 0, right: width, bottom: height };
    return clip ? intersection(bounds, boxAround(clip)) : bounds;
}

const intersection = (a: Bounds, b: Bounds): Bounds =>
    ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });

export function boxAround(area: readonly number[]): Bounds {
    const box = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    for (let i = 0; i < area.length; i += 4) {
        box.left = Math.min(box.left, area[i]!);
        box.top = Math.min(box.top, area[i + 1]!);
        box.right = Math.max(box.right, area[i + 2]!);
        box.bottom = Math.max(box.bottom, area[i + 3]!);
    }
    return box;
}

/** What is left of an area inside of the surface and of the clip region. */
function clipped(area: Area, { width, height, clip }: DrawingContext): Area {
    const inside: Area = [], within = clip ?? [0, 0, width, height];
    for (let i = 0; i < area.length; i += 4) {
        for (let k = 0; k < within.length; k += 4) {
            const left = Math.max(area[i]!, within[k]!, 0), top = Math.max(area[i + 1]!, within[k + 1]!, 0);
            const right = Math.min(area[i + 2]!, within[k + 2]!, width), bottom = Math.min(area[i + 3]!, within[k + 3]!, height);
            if (left < right && top < bottom) inside.push(left, top, right, bottom);
        }
    }
    return inside;
}

const remainder = (value: number, size: number) => ((value % size) + size) % size;

/** Mixes colors with the pixels of an area as SetROP2 describes it. The picture has its upper left corner where brushes begin, or where the last two tell. */
export function paint(
    dc: DrawingContext, area: Area, { width, height, colors }: Paint, rop = dc.attributes.rop2, originX = dc.attributes.brushX, originY = dc.attributes.brushY,
): void {
    const inside = clipped(area, dc);
    if (!inside.length) return;
    // The four lower bits tell the result for each pair of a bit of the color and one of the pixel. That makes every
    // mix a "pixel and keep, exclusive or flip", with two masks that depend on the color alone.
    const code = rop - 1, flip = Array.from(colors, color => (code & 4 ? color : 0) | (code & 1 ? ~color : 0));
    const keep = Array.from(colors, (color, i) => flip[i]! ^ ((code & 8 ? color : 0) | (code & 2 ? ~color : 0)));
    if (colors.length === 1) {
        if (colors[0]! < 0 || !(~keep[0]! & 0xffffff) && !(flip[0]! & 0xffffff)) return;
        if (!(keep[0]! & 0xffffff)) return dc.fill(inside, flip[0]! & 0xffffff);
    }
    const box = boxAround(inside), across = box.right - box.left;
    dc.change(box, pixels => {
        for (let i = 0; i < inside.length; i += 4) {
            const left = inside[i]!, right = inside[i + 2]!, column = remainder(left - originX, width);
            for (let y = inside[i + 1]!; y < inside[i + 3]!; ++y) {
                const row = remainder(y - originY, height) * width, end = row + width;
                let at = (y - box.top) * across + left - box.left;
                for (let x = left, cell = row + column; x < right; ++x, ++at) {
                    if (colors[cell]! >= 0) pixels[at] = pixels[at]! & keep[cell]! ^ flip[cell]! | 0xff000000;
                    if (++cell === end) cell = row;
                }
            }
        }
    });
}
