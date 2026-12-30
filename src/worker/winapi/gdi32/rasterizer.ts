import { UNIT } from "./bezier";
import type { Figure } from "./paths";

/** Pixels that may be drawn; right and bottom are outside. */
export interface Bounds { left: number; top: number; right: number; bottom: number }

/** Pixels as rectangles: left, top, right and bottom of each. What is drawn twice is in it twice. */
export type Area = number[];

/** Adds pixels of a row. The last rectangle grows if they go on from it. */
function add(area: Area, left: number, y: number, right: number): void {
    const at = area.length - 4, l = area[at], t = area[at + 1], r = area[at + 2], b = area[at + 3];
    if (l === left && r === right && b === y) area[at + 3] = y + 1;
    else if (l === left && r === right && t === y + 1) area[at + 1] = y;
    else if (t === y && b === y + 1 && r === left) area[at + 2] = right;
    else if (t === y && b === y + 1 && l === right) area[at] = left;
    else area.push(left, y, right, y + 1);
}

/** Collects where edges cross the middle of the rows, and tells which pixels are between them. */
class Crossings {
    /** For every row twice the column behind the edge, plus one for an edge that goes down. */
    private readonly rows: number[][] = [];

    constructor(private readonly bounds: Bounds) {}

    add({ points }: Figure): void {
        let x = points[points.length - 2]!, y = points[points.length - 1]!;
        for (let i = 0; i < points.length; i += 2) {
            const nextX = points[i]!, nextY = points[i + 1]!;
            if (y < nextY) this.edge(x, y, nextX, nextY, 1);
            else if (y > nextY) this.edge(nextX, nextY, x, y, 0);
            x = nextX;
            y = nextY;
        }
    }

    private edge(x0: number, y0: number, x1: number, y1: number, down: number): void {
        const { left, top, right, bottom } = this.bounds, across = x1 - x0, height = y1 - y0, last = Math.min(Math.ceil(y1 / UNIT), bottom);
        for (let y = Math.max(Math.ceil(y0 / UNIT), top); y < last; ++y) {
            const column = Math.ceil((x0 * height + (y * UNIT - y0) * across) / (UNIT * height));
            (this.rows[y - top] ??= []).push(2 * Math.min(Math.max(column, left), right) + down);
        }
    }

    /** `winding` fills whatever the edges go around; without it every second area stays empty. */
    fill(winding: boolean): Area {
        const area: Area = [];
        this.rows.forEach((edges, i) => {
            edges.sort((a, b) => a - b);
            let depth = 0, from = 0;
            for (const edge of edges) {
                const was = depth, x = edge >> 1;
                depth = winding ? depth + (edge & 1 ? 1 : -1) : depth ^ 1;
                if (!was) from = x;
                else if (!depth && x > from) add(area, from, this.bounds.top + i, x);
            }
        });
        return area;
    }
}

/** Pixels whose middle is inside. Those on the left and the upper edge belong to it, those on the right and the lower one do not. */
export function fill(figures: readonly Figure[], winding: boolean, bounds: Bounds): Area {
    const crossings = new Crossings(bounds);
    for (const figure of figures) crossings.add(figure);
    return crossings.fill(winding);
}

/**
 * Whether a point is in the diamond around the middle of a pixel, which counts for the ends of lines.
 * `diagonal` is the sign of the slope of a line that may run along a side of it, and then it has that side below it.
 */
function inDiamond(x: number, y: number, column: number, row: number, diagonal: number): boolean {
    const dx = x - column * UNIT, dy = y - row * UNIT, size = Math.abs(dx) + Math.abs(dy);
    return size < UNIT / 2 || size === UNIT / 2 && (diagonal ? dy >= 0 && dx * diagonal <= 0 : dx === size || dy === size);
}

/** Rounds to the nearest pixel, a half to the smaller one. */
const column = (value: number) => Math.ceil(value / UNIT - 0.5);

/**
 * A line of one pixel. It has no pixel at its end, unless it left the diamond of that one, so that
 * lines can go on from each other. `pixel` gets the pixels in order with their number, unless
 * `run` can take all of them at once because they are in one row or one column.
 */
function line(
    x0: number, y0: number, x1: number, y1: number, bounds: Bounds,
    pixel: (x: number, y: number, index: number) => void, run?: (left: number, top: number, right: number, bottom: number) => void,
): number {
    const steep = Math.abs(y1 - y0) > Math.abs(x1 - x0), diagonal = Math.abs(y1 - y0) === Math.abs(x1 - x0) ? Math.sign((x1 - x0) * (y1 - y0)) : 0;
    // From here on `a` is the axis along which every pixel has a step.
    const a0 = steep ? y0 : x0, b0 = steep ? x0 : y0, a1 = steep ? y1 : x1, b1 = steep ? x1 : y1, length = a1 - a0, slope = b1 - b0;
    if (!length) return 0;
    const inside = (a: number, b: number) => {
        const near = column(a), across = column(b);
        for (let i = near; i <= near + 1; ++i)
            for (let j = across; j <= across + 1; ++j)
                if (steep ? inDiamond(b, a, j, i, 0) : inDiamond(a, b, i, j, diagonal)) return i;
        return undefined;
    };
    const step = Math.sign(length), start = inside(a0, b0), end = inside(a1, b1);
    const first = start ?? (step > 0 ? Math.ceil(a0 / UNIT) : Math.floor(a0 / UNIT)), last = end ?? (step > 0 ? Math.floor(a1 / UNIT) : Math.ceil(a1 / UNIT)) + step;
    const count = Math.max(0, (last - first) * step);
    // What is outside is counted, because the dashes go on there, but not walked through.
    const low = steep ? bounds.top : bounds.left, high = steep ? bounds.bottom : bounds.right;
    let index = Math.max(0, step > 0 ? low - first : first - (high - 1));
    const stop = Math.min(count, step > 0 ? high - first : first - low + 1);
    if (!slope && run) {
        const from = first + index * step, to = first + (stop - 1) * step, a = Math.min(from, to), b = column(b0), end = Math.max(from, to) + 1;
        if (index < stop && b >= (steep ? bounds.left : bounds.top) && b < (steep ? bounds.right : bounds.bottom)) steep ? run(b, a, b + 1, end) : run(a, b, end, b + 1);
        return count;
    }
    for (; index < stop; ++index) {
        const a = first + index * step, b = Math.ceil((2 * (b0 * length + (a * UNIT - a0) * slope) * step - UNIT * length * step) / (2 * UNIT * length * step));
        const x = steep ? b : a, y = steep ? a : b;
        if (x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom) pixel(x, y, index);
    }
    return count;
}

/** Lengths in pixels of what a dashed pen draws and leaves out in turn, by its style. */
export const DASHES: Readonly<Record<number, readonly number[]>> = { 1: [18, 6], 2: [3, 3], 3: [9, 6, 3, 6], 4: [9, 3, 3, 3, 3, 3] };

/** An outline of one pixel. `before` tells how many pixels its dashes have behind them, and so does the `phase` in the result. */
export function outline(figures: readonly Figure[], dashes: readonly number[] | undefined, bounds: Bounds, before = 0): { lines: Area; gaps: Area; phase: number } {
    const lines: Area = [], gaps: Area = [], period = dashes?.reduce((sum, length) => sum + length, 0) ?? 0;
    const drawn: boolean[] = dashes?.flatMap((length, i) => Array<boolean>(length).fill(!(i & 1))) ?? [];
    let phase = before;
    for (const { points, closed } of figures) {
        if (points !== figures[0]!.points) phase = 0;
        const pixel = (x: number, y: number, index: number) => add(!period || drawn[(phase + index) % period] ? lines : gaps, x, y, x + 1);
        const run = period ? undefined : (left: number, top: number, right: number, bottom: number) => { lines.push(left, top, right, bottom); };
        for (let i = 2; i <= points.length; i += 2) {
            if (i === points.length && !closed) break;
            const next = i % points.length;
            phase += line(points[i - 2]!, points[i - 1]!, points[next]!, points[next + 1]!, bounds, pixel, run);
        }
    }
    return { lines, gaps, phase: period && phase % period };
}

/** The pixels that a pen with this outline goes over. */
export function stroke(figures: readonly Figure[], pen: readonly number[], bounds: Bounds): Area {
    const crossings = new Crossings(bounds), count = pen.length / 2, half = count / 2;
    // The points of the pen between which it goes are put on halves of a pixel. The others are drawn in a little where the pen stands right on a pixel.
    const wide = pen.map(value => Math.sign(value) * Math.max(Math.floor(Math.abs(value) / 8 + 0.5), 1) * 8), small = pen.map(value => value - Math.sign(value));
    /** A part of the pen around the point it draws at, from one of its own points over the next ones. */
    const part = (from: number, length: number, x: number, y: number) => {
        const points = [x, y], inner = x % UNIT || y % UNIT ? pen : small;
        for (let i = 0; i <= length; ++i) {
            const at = 2 * ((from + i) % count), of = i && i < length ? inner : wide;
            points.push(of[at]! + x, of[at + 1]! + y);
        }
        crossings.add({ points, closed: true });
    };
    for (const { points, closed, curves } of figures) {
        const end = closed ? points.length : points.length - 2, directions = new Map<number, readonly [number, number]>();
        // A curve of several lines begins and ends in its own directions.
        for (let i = 0; curves && i < curves.length; i += 6) {
            if (curves[i + 1]! - curves[i]! < 4) continue;
            directions.set(curves[i]!, [curves[i + 2]!, curves[i + 3]!]);
            directions.set(curves[i + 1]! - 2, [curves[i + 4]!, curves[i + 5]!]);
        }
        // Which point of the pen is the farthest one to its side, on the first line and on the last one so far.
        let first: number | undefined, last: number | undefined;
        const corner = (before: number, after: number, x: number, y: number) => {
            const turn = (before - after + count) % count;
            if (turn) part(turn < half ? after : before + half, Math.min(turn, count - turn), x, y);
        };
        for (let i = 0; i < end; i += 2) {
            const next = (i + 2) % points.length, x0 = points[i]!, y0 = points[i + 1]!, x1 = points[next]!, y1 = points[next + 1]!;
            if (x0 === x1 && y0 === y1) continue;
            const [dx, dy] = directions.get(i) ?? [x1 - x0, y1 - y0], way = side(pen, dx, dy), a = 2 * way, b = 2 * ((way + half) % count);
            crossings.add({ closed: true, points: [wide[a]! + x0, wide[a + 1]! + y0, wide[b]! + x0, wide[b + 1]! + y0, wide[b]! + x1, wide[b + 1]! + y1, wide[a]! + x1, wide[a + 1]! + y1] });
            if (last !== undefined) corner(last, way, x0, y0);
            first ??= way;
            last = way;
        }
        const x = points[0]!, y = points[1]!;
        // A pen that stays where it is leaves its own shape there.
        if (closed && first !== undefined && last !== undefined) { corner(last, first, x, y); continue; }
        part(first ?? side(pen, 1, 0), half, x, y);
        part((last ?? side(pen, 1, 0)) + half, half, points[points.length - 2]!, points[points.length - 1]!);
    }
    return crossings.fill(true);
}

/** Which point of a pen is the farthest one to its side when it goes in a direction. */
function side(pen: readonly number[], dx: number, dy: number): number {
    const out = (i: number) => pen[2 * i]! * dy - pen[2 * i + 1]! * dx, count = pen.length / 2;
    let best = 0;
    for (let i = 1; i < count; ++i) if (out(i) > out(best)) best = i;
    // Of two points equally far out it is the first one on the way down and to the right, and the second one on the way back.
    const second = (best + 1) % count, back = dx < 0 || dx === 0 && dy < 0;
    if (best === 0 && out(count - 1) === out(0)) return back ? 0 : count - 1;
    return back && out(second) === out(best) ? second : best;
}
