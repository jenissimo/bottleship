import { UNIT } from "./bezier";
import type { Figure } from "./paths";

/** Pixels that may be drawn; right and bottom are outside. */
export interface Bounds { left: number; top: number; right: number; bottom: number }

/** Rows of pixels as triples: y, first x, x after the last. */
export type Rows = number[];

/** Collects where edges cross the middle of the rows, and makes rows of pixels of that. */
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
    fill(winding: boolean, rows: Rows): void {
        this.rows.forEach((edges, i) => {
            edges.sort((a, b) => a - b);
            let depth = 0, from = 0;
            for (const edge of edges) {
                const was = depth, x = edge >> 1;
                depth = winding ? depth + (edge & 1 ? 1 : -1) : depth ^ 1;
                if (!was) from = x;
                else if (!depth && x > from) rows.push(this.bounds.top + i, from, x);
            }
        });
    }
}

/** Pixels whose middle is inside. Those on the left and the upper edge belong to it, those on the right and the lower one do not. */
export function fill(figures: readonly Figure[], winding: boolean, bounds: Bounds): Rows {
    const crossings = new Crossings(bounds), rows: Rows = [];
    for (const figure of figures) crossings.add(figure);
    crossings.fill(winding, rows);
    return rows;
}

/** Whether a point is in the diamond around the middle of a pixel, which counts for the ends of lines. */
function inDiamond(x: number, y: number, column: number, row: number): boolean {
    const dx = x - column * UNIT, dy = y - row * UNIT, size = Math.abs(dx) + Math.abs(dy);
    return size < UNIT / 2 || size === UNIT / 2 && (dx > 0 && dy <= 0 || dy > 0 && dx === 0);
}

/** Rounds to the nearest pixel, a half to the smaller one. */
const column = (value: number) => Math.ceil(value / UNIT - 0.5);

/**
 * A line of one pixel. It has no pixel at its end, unless it left the diamond of that one, so that
 * lines can go on from each other. `pixel` gets the pixels in order with their number.
 */
function line(x0: number, y0: number, x1: number, y1: number, bounds: Bounds, pixel: (x: number, y: number, index: number) => void): number {
    const steep = Math.abs(y1 - y0) > Math.abs(x1 - x0);
    // From here on `a` is the axis along which every pixel has a step.
    const a0 = steep ? y0 : x0, b0 = steep ? x0 : y0, a1 = steep ? y1 : x1, b1 = steep ? x1 : y1, length = a1 - a0, slope = b1 - b0;
    if (!length) return 0;
    const inside = (a: number, b: number) => { const ca = column(a), cb = column(b); for (let i = ca; i <= ca + 1; ++i) for (let j = cb; j <= cb + 1; ++j) if (steep ? inDiamond(b, a, j, i) : inDiamond(a, b, i, j)) return i; return undefined; };
    const step = Math.sign(length), start = inside(a0, b0), end = inside(a1, b1);
    let first = start ?? (step > 0 ? Math.ceil(a0 / UNIT) : Math.floor(a0 / UNIT)), last = end ?? (step > 0 ? Math.floor(a1 / UNIT) : Math.ceil(a1 / UNIT)) + step;
    const count = Math.max(0, (last - first) * step);
    // What is outside is counted, because the dashes go on there, but not walked through.
    const low = steep ? bounds.top : bounds.left, high = steep ? bounds.bottom : bounds.right;
    let index = Math.max(0, step > 0 ? low - first : first - (high - 1));
    const stop = Math.min(count, step > 0 ? high - first : first - low + 1);
    for (; index < stop; ++index) {
        const a = first + index * step, b = Math.ceil((2 * (b0 * length + (a * UNIT - a0) * slope) * step - UNIT * length * step) / (2 * UNIT * length * step));
        const x = steep ? b : a, y = steep ? a : b;
        if (x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom) pixel(x, y, index);
    }
    return count;
}

/** Lengths in pixels of what a dashed pen draws and leaves out in turn. */
const DASHES: Record<number, readonly number[]> = { 1: [18, 6], 2: [3, 3], 3: [9, 6, 3, 6], 4: [9, 3, 3, 3, 3, 3] };

/** An outline of one pixel. With the style of a dashed pen `gaps` gets the pixels between the dashes. */
export function outline(figures: readonly Figure[], style: number, bounds: Bounds, gaps: Rows): Rows {
    const rows: Rows = [], dashes = DASHES[style], period = dashes?.reduce((sum, length) => sum + length, 0) ?? 0;
    const drawn: boolean[] = dashes?.flatMap((length, i) => Array<boolean>(length).fill(!(i & 1))) ?? [];
    const put = (to: Rows, x: number, y: number) => {
        const last = to.length - 3;
        if (last >= 0 && to[last] === y) {
            if (to[last + 2] === x) { ++to[last + 2]!; return; }
            if (to[last + 1] === x + 1) { --to[last + 1]!; return; }
        }
        to.push(y, x, x + 1);
    };
    for (const { points, closed } of figures) {
        let phase = 0;
        const pixel = (x: number, y: number, index: number) => put(!period || drawn[(phase + index) % period] ? rows : gaps, x, y);
        for (let i = 2; i <= points.length; i += 2) {
            if (i === points.length && !closed) break;
            const next = i % points.length;
            phase += line(points[i - 2]!, points[i - 1]!, points[next]!, points[next + 1]!, bounds, pixel);
        }
    }
    return rows;
}

/** The pixels that a pen with this outline goes over. */
export function stroke(figures: readonly Figure[], pen: readonly number[], bounds: Bounds): Rows {
    const crossings = new Crossings(bounds), rows: Rows = [];
    for (const { points, closed } of figures) {
        const end = closed ? points.length : points.length - 2;
        // One place where the pen is put down is a line too.
        for (let i = 0; i < Math.max(end, 2); i += 2) {
            const next = (i + 2) % points.length;
            crossings.add({ points: sweep(pen, points[i]!, points[i + 1]!, points[next]!, points[next + 1]!), closed: true });
        }
    }
    crossings.fill(true, rows);
    return rows;
}

/** The area between a pen here and the same pen there: its outline, cut open where the way touches it. */
function sweep(pen: readonly number[], x0: number, y0: number, x1: number, y1: number): number[] {
    const dx = x1 - x0, dy = y1 - y0, area: number[] = [], count = pen.length / 2;
    // A side of the pen belongs to its front if the way goes out through it.
    const front = (i: number) => { const a = 2 * (i % count), b = 2 * ((i + 1) % count); return (pen[b + 1]! - pen[a + 1]!) * dx - (pen[b]! - pen[a]!) * dy < 0; };
    for (let i = 0; i < count; ++i) {
        const before = front(i + count - 1), after = front(i), x = pen[2 * i]!, y = pen[2 * i + 1]!;
        if (before) area.push(x + x1, y + y1);
        if (before !== after || !before) area.push(x + x0, y + y0);
        if (after && !before) area.push(x + x1, y + y1);
    }
    return area;
}
