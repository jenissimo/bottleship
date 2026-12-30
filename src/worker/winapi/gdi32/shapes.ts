import { fail, type SharedExport, type SharedExports } from "../guest";
import { UNIT } from "./bezier";
import { PS_INSIDEFRAME, R2_COPYPEN, boundsOf, deviceX, deviceY, exactX, exactY, logicalX, logicalY, paint, paintOf, solid, type DrawingContext, type GdiGuest, type Pen } from "./device-context";
import { angleArc, arc, beziers, ellipse, rectangle, roundPen, roundRectangle, type Box, type Figure } from "./paths";
import { DASHES, fill, outline, stroke, type Area } from "./rasterizer";
import { RGN_DIFF, combineClipRegions, makeClipRegion } from "../../modules/gdi32/dc-clip";

const ERROR_INVALID_HANDLE = 6, ERROR_INVALID_PARAMETER = 87;
const WINDING = 2, AD_CLOCKWISE = 2;

const nearest = (value: number) => Math.floor(value + 0.5);

/** The size of a pen in sixteenths, or undefined when it draws lines of one pixel. That depends on the horizontal scale alone. */
function sizeOf({ mapping: m }: DrawingContext, { width }: Pen): readonly [width: number, height: number] | undefined {
    const across = nearest(width * UNIT * Math.abs(m.vportExtX / m.wndExtX)), down = nearest(width * UNIT * Math.abs(m.vportExtY / m.wndExtY));
    return across < 1.5 * UNIT ? undefined : [across, Math.max(down, 1)];
}

/** Draws lines of one pixel. What a dashed pen leaves out can get the background color. */
function drawThin(dc: DrawingContext, figures: readonly Figure[], { style, color, dashes }: Pen, before = 0): void {
    const { lines, gaps, phase } = outline(figures, dashes ?? DASHES[style], boundsOf(dc), before);
    dc.attributes.dashPhase = phase;
    if (dc.opaque && !dashes) paint(dc, gaps, solid(dc.backgroundColor));
    paint(dc, lines, solid(color));
}

/** What is painted with the brush comes first. It does not go under a wide line, which shows when colors are mixed. */
function drawWide(dc: DrawingContext, inside: Area, line: Area, { color }: Pen): void {
    const { brush, attributes: { rop2 } } = dc;
    if (brush && inside.length) {
        const rest = rop2 === R2_COPYPEN ? inside : combineClipRegions(makeClipRegion(inside), makeClipRegion(line), RGN_DIFF).rects;
        paint(dc, rest, paintOf(dc, brush));
    }
    paint(dc, line, solid(color));
}

/** Draws figures with the pen of the device context, and fills them with its brush when they are closed ones. */
function draw(dc: DrawingContext, figures: readonly Figure[], before = 0): void {
    const { pen, brush } = dc, bounds = boundsOf(dc), filled = brush && figures[0]?.closed, size = pen && sizeOf(dc, pen);
    const inside = filled ? fill(figures, dc.attributes.fillMode === WINDING, bounds) : [];
    if (pen && size) {
        // Windows makes lines of the curves of a figure before it fills it, and then a wide pen does not see curves any more. When it mixes colors, the pen is first.
        const lines = filled && dc.attributes.rop2 === R2_COPYPEN ? figures.map(({ points, closed }) => ({ points, closed })) : figures;
        return drawWide(dc, inside, stroke(lines, roundPen(...size), bounds), pen);
    }
    if (filled) paint(dc, inside, paintOf(dc, brush));
    if (pen) drawThin(dc, figures, pen, before);
}

interface Place { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }

/** A rectangle in pixels, whichever corners the program gave, or undefined when nothing is in it. */
export function placeOf(dc: DrawingContext, x0: number, y0: number, x1: number, y1: number): Place | undefined {
    const left = deviceX(dc, x0), top = deviceY(dc, y0), right = deviceX(dc, x1), bottom = deviceY(dc, y1);
    return left === right || top === bottom ? undefined
        : { left: Math.min(left, right), top: Math.min(top, bottom), right: Math.max(left, right), bottom: Math.max(top, bottom) };
}

/** Whether a pen that stays inside of the shape has no room there. */
function swallowed(dc: DrawingContext, { left, top, right, bottom }: Place): boolean {
    const size = dc.pen?.style === PS_INSIDEFRAME ? sizeOf(dc, dc.pen) : undefined;
    return !!size && (size[0] > (right - left) * UNIT || size[1] > (bottom - top) * UNIT);
}

const isTurned = ({ left, top, right, bottom }: Box): boolean => right < left || bottom < top;

/** A closed shape, which such a pen fills. */
function drawInside(dc: DrawingContext, place: Place, shape: (line: Box, frame: Box) => Figure): void {
    const frame = frameOf(place), line = lineOf(dc, place);
    if (swallowed(dc, place)) paint(dc, fill([shape(frame, frame)], false, boundsOf(dc)), solid(dc.pen!.color));
    else if (!isTurned(line)) draw(dc, [shape(line, frame)]);
}

/** The box itself, with the right and the lower edge outside. */
const frameOf = ({ left, top, right, bottom }: Place): Box => ({ left: left * UNIT, top: top * UNIT, right: right * UNIT, bottom: bottom * UNIT, clockwise: false });

/** The box through which the middle of the pen goes. Without a pen one row or one column of pixels is not enough for it, and then its edges have changed places. */
function lineOf(dc: DrawingContext, place: Place): Box {
    const { left, top, right, bottom } = frameOf(place), { pen } = dc, clockwise = dc.attributes.arcDirection === AD_CLOCKWISE;
    // Without a pen a shape is smaller by a pixel, and by a quarter of one its edge is on the safe side of the middles.
    if (!pen) return { left: left - 4, top: top - 4, right: right - 28, bottom: bottom - 28, clockwise };
    const size = pen.style === PS_INSIDEFRAME ? sizeOf(dc, pen) : undefined;
    if (!size) return { left, top, right: right - UNIT, bottom: bottom - UNIT, clockwise };
    const [width, height] = size;
    return { left: left + width / 2, top: top + height / 2, right: right - width / 2, bottom: bottom - height / 2, clockwise };
}

function drawRectangle(dc: DrawingContext, place: Place): void {
    const { pen, brush } = dc, { left, top, right, bottom } = place, size = pen && sizeOf(dc, pen);
    if (pen && size) {
        const line = lineOf(dc, place), across = line.right - line.left, down = line.bottom - line.top;
        if (!across && !down) return paint(dc, stroke([{ points: [line.left, line.top], closed: true }], roundPen(...size), boundsOf(dc)), solid(pen.color));
        // The corners of a wide pen are sharp here. A box without a width or a height has none.
        const x = !down && across > 0 ? 0 : size[0] / 2, y = !across && down > 0 ? 0 : size[1] / 2, edge = (value: number) => Math.ceil(value / UNIT);
        const l = edge(line.left - x), t = edge(line.top - y), r = edge(line.right + x), b = edge(line.bottom + y);
        const innerL = edge(line.left + x), innerT = edge(line.top + y), innerR = edge(line.right - x), innerB = edge(line.bottom - y);
        return innerL < innerR && innerT < innerB
            ? drawWide(dc, [innerL, innerT, innerR, innerB], [l, t, r, innerT, l, innerT, innerL, innerB, innerR, innerT, r, innerB, l, innerB, r, b], pen)
            : drawWide(dc, [], [l, t, r, b], pen);
    }
    const line = pen ? 1 : 0;
    if (brush) paint(dc, [left + line, top + line, right - 1, bottom - 1], paintOf(dc, brush));
    if (!pen) return;
    // One row or one column gets the line there and the line back.
    if (pen.dashes ?? DASHES[pen.style] ?? (right - left < 2 || bottom - top < 2)) return drawThin(dc, [rectangle(lineOf(dc, place))], pen);
    dc.attributes.dashPhase = 0;
    paint(dc, [left, top, right, top + 1, left, top + 1, left + 1, bottom - 1, right - 1, top + 1, right, bottom - 1, left, bottom - 1, right, bottom], solid(pen.color));
}

type Shape = (dc: DrawingContext, ...args: number[]) => boolean | void;
/** A function that draws. One that returns false has failed without an error. */
const drawing = (signature: string, shape: Shape): SharedExport<GdiGuest> => [signature, (guest, hdc, ...args) => {
    const dc = guest.device(hdc);
    if (!dc) return fail(guest, ERROR_INVALID_HANDLE);
    return shape(dc, ...args) === false ? 0 : 1;
}];

/** A shape in a rectangle. An empty one is a success. */
const boxed = (signature: string, shape: (dc: DrawingContext, place: Place, ...args: number[]) => boolean | void): SharedExport<GdiGuest> =>
    drawing(signature, (dc, x0, y0, x1, y1, ...args) => {
        const place = placeOf(dc, x0!, y0!, x1!, y1!);
        return !place || shape(dc, place, ...args);
    });

/** A shape with a part of an ellipse between the rays to two points. */
const arched = (shape: (dc: DrawingContext, curve: Figure, line: Box) => void): SharedExport<GdiGuest> => boxed("hiiiiiiii:u", (dc, place, x0, y0, x1, y1) => {
    if (swallowed(dc, place)) return false;
    const line = lineOf(dc, place);
    if (isTurned(line)) return true;
    shape(dc, arc(line, frameOf(place), exactX(dc, x0!) * UNIT, exactY(dc, y0!) * UNIT, exactX(dc, x1!) * UNIT, exactY(dc, y1!) * UNIT), line);
    return true;
});

function lineFrom(dc: DrawingContext, points: readonly number[]): Figure {
    const { x, y, attributes: { arcEnd } } = dc;
    dc.attributes.arcEnd = undefined;
    // The mapping can be another one by now.
    if (arcEnd && logicalX(dc, Math.floor(arcEnd[0] / UNIT)) === x && logicalY(dc, Math.floor(arcEnd[1] / UNIT)) === y) return { points: [...arcEnd, ...points], closed: false };
    return { points: [deviceX(dc, x) * UNIT, deviceY(dc, y) * UNIT, ...points], closed: false };
}

/** Draws from the current position on. The dashes go on too. */
const goOn = (dc: DrawingContext, figure: Figure): void => draw(dc, [figure], dc.attributes.dashPhase);

/** Draws a line from the current position to a figure, and the figure. Then it is where the figure ends. */
function drawTo(dc: DrawingContext, { points, curves }: Figure): void {
    goOn(dc, { ...lineFrom(dc, points), curves: curves?.map((value, i) => (i % 6 < 2 ? value + 2 : value)) });
    const x = points[points.length - 2]!, y = points[points.length - 1]!;
    dc.moveTo(logicalX(dc, Math.floor(x / UNIT)), logicalY(dc, Math.floor(y / UNIT)));
    dc.attributes.arcEnd = [x, y];
}

/** Points of the program in sixteenths of a pixel. Undefined when it cannot read them itself. */
function pointsOf({ memory }: GdiGuest, dc: DrawingContext, address: number, count: number): number[] | undefined {
    if (!memory.readable(address, count * 8)) return undefined;
    const data = memory.data(), points: number[] = [];
    for (let at = address; at < address + count * 8; at += 8) points.push(deviceX(dc, data.getInt32(at, true)) * UNIT, deviceY(dc, data.getInt32(at + 4, true)) * UNIT);
    return points;
}

/** A function that draws with an array of points. `right` tells which numbers of them are right. */
const pointed = (right: (count: number) => boolean, shape: (dc: DrawingContext, points: number[], end: readonly [x: number, y: number]) => void): SharedExport<GdiGuest> => ["hpu:u", (guest, hdc, address, count) => {
    const dc = guest.device(hdc!);
    if (!dc) return fail(guest, ERROR_INVALID_HANDLE);
    if (!right(count!)) return fail(guest, ERROR_INVALID_PARAMETER);
    if (!count) return 1;
    const points = pointsOf(guest, dc, address!, count);
    if (!points) return 0;
    const data = guest.memory.data(), last = address! + 8 * count - 8;
    shape(dc, points, [data.getInt32(last, true), data.getInt32(last + 4, true)]);
    return 1;
}];

/** A function that draws several figures whose points follow each other. */
const several = (closed: boolean): SharedExport<GdiGuest> => ["hppi:u", (guest, hdc, address, counts, count) => {
    const dc = guest.device(hdc!), { memory } = guest, figures: Figure[] = [];
    if (!dc) return fail(guest, ERROR_INVALID_HANDLE);
    if (count! < 0) return fail(guest, ERROR_INVALID_PARAMETER);
    if (!count || !memory.readable(counts!, count * 4)) return 0;
    for (let i = 0, at = address!; i < count; ++i) {
        const size = memory.i32(counts! + 4 * i);
        if (size < 2) return fail(guest, ERROR_INVALID_PARAMETER);
        const points = pointsOf(guest, dc, at, size);
        if (!points) return 0;
        figures.push({ points, closed });
        at += 8 * size;
    }
    draw(dc, figures);
    return 1;
}];

/** An operation has a bit for each of the eight combinations of pattern, source and destination. */
export const withoutSource = (rop: number): boolean => (rop >> 18 & 0x33) === (rop >> 16 & 0x33);

export function patBlt(guest: GdiGuest, hdc: number, x: number, y: number, width: number, height: number, rop: number): number {
    const dc = guest.device(hdc);
    if (!dc || !withoutSource(rop)) return 0;
    const place = placeOf(dc, x, y, x + width, y + height);
    if (!place) return 1;
    const code = rop >> 16 & 3 | rop >> 18 & 12, plain = (code >> 2) === (code & 3), { brush } = dc;
    if (plain || brush) paint(dc, [place.left, place.top, place.right, place.bottom], plain ? solid(0) : paintOf(dc, brush!, true), code + 1);
    return 1;
}

export const SHAPE_EXPORTS: SharedExports<GdiGuest> = {
    PatBlt: ["hiiiiu:u", patBlt],
    MoveToEx: ["hiip:u", (guest, hdc, x, y, before) => {
        const dc = guest.device(hdc!), { memory } = guest;
        if (!dc) return fail(guest, ERROR_INVALID_PARAMETER);
        if (before && memory.usable(before, 8)) {
            memory.setU32(before, dc.x >>> 0);
            memory.setU32(before + 4, dc.y >>> 0);
        }
        dc.moveTo(x!, y!);
        dc.attributes.dashPhase = 0;
        dc.attributes.arcEnd = undefined;
        return 1;
    }],
    GetCurrentPositionEx: ["hp:u", (guest, hdc, point) => {
        const dc = guest.device(hdc!), { memory } = guest;
        if (!dc || !point) return fail(guest, ERROR_INVALID_PARAMETER);
        if (!memory.usable(point, 8)) return 0;
        memory.setU32(point, dc.x >>> 0);
        memory.setU32(point + 4, dc.y >>> 0);
        return 1;
    }],
    LineTo: ["hii:u", (guest, hdc, x, y) => {
        const dc = guest.device(hdc!);
        if (!dc) return fail(guest, ERROR_INVALID_HANDLE);
        goOn(dc, lineFrom(dc, [deviceX(dc, x!) * UNIT, deviceY(dc, y!) * UNIT]));
        dc.moveTo(x!, y!);
        return 1;
    }],
    Rectangle: boxed("hiiii:u", drawRectangle),
    Ellipse: boxed("hiiii:u", (dc, place) => drawInside(dc, place, ellipse)),
    RoundRect: boxed("hiiiiii:u", (dc, place, width, height) => {
        const { mapping: m } = dc, across = Math.abs(width! * m.vportExtX / m.wndExtX), down = Math.abs(height! * m.vportExtY / m.wndExtY);
        if (!across || !down) return drawRectangle(dc, place);
        drawInside(dc, place, (line, frame) => roundRectangle(line, frame, nearest(across) * UNIT, nearest(down) * UNIT));
    }),
    Arc: arched((dc, curve) => draw(dc, [curve])),
    ArcTo: arched(drawTo),
    Chord: arched((dc, { points, curves }) => draw(dc, [{ points, curves, closed: true }])),
    Pie: arched((dc, { points, curves }, { left, top, right, bottom }) => draw(dc, [{ points: [...points, (left + right) / 2, (top + bottom) / 2], curves, closed: true }])),
    AngleArc: ["hiiiff:u", (guest, hdc, x, y, radius, start, sweep) => {
        const dc = guest.device(hdc!);
        if (!dc) return fail(guest, ERROR_INVALID_HANDLE);
        if (radius! < 0 || !Number.isFinite(start! + sweep!)) return fail(guest, ERROR_INVALID_PARAMETER);
        // The angles are those before the mapping, which can turn the axes around.
        const { mapping: m } = dc, across = radius! * UNIT * m.vportExtX / m.wndExtX, down = radius! * UNIT * m.vportExtY / m.wndExtY;
        const from = across < 0 ? 180 - start! : start!, turned = across < 0 !== down < 0;
        drawTo(dc, angleArc(exactX(dc, x!) * UNIT, exactY(dc, y!) * UNIT, Math.abs(across), Math.abs(down), down < 0 ? -from : from, turned ? -sweep! : sweep!));
        return 1;
    }],
    Polygon: pointed(count => count > 1 && count < 0x80000000, (dc, points) => draw(dc, [{ points, closed: true }])),
    Polyline: pointed(count => count > 1 && count < 0x80000000, (dc, points) => draw(dc, [{ points, closed: false }])),
    PolylineTo: pointed(() => true, (dc, points, end) => {
        goOn(dc, lineFrom(dc, points));
        dc.moveTo(...end);
    }),
    PolyBezier: pointed(count => count > 3 && count % 3 === 1, (dc, points) => draw(dc, [beziers(points)])),
    PolyBezierTo: pointed(count => count > 0 && count % 3 === 0, (dc, points, end) => {
        goOn(dc, beziers(lineFrom(dc, points).points));
        dc.moveTo(...end);
    }),
    PolyPolygon: several(true),
    PolyPolyline: several(false),
};
