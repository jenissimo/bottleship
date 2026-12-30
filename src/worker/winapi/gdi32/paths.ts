import { UNIT, addBezier } from "./bezier";

/** A line through points; `closed` joins the last one to the first. */
export interface Figure { points: number[]; closed: boolean }

/** Edges of a box in sixteenths of a pixel. `clockwise` is the direction in which its outline runs. */
export interface Box { left: number; top: number; right: number; bottom: number; clockwise: boolean }

/** How far the control points of a quarter are from the corner, as a part of the whole diameter. */
const CORNER = (1 - 4 / 3 * (Math.SQRT2 - 1)) / 2;

/** Windows reads sines from a table of 32 steps for a quarter and goes straight between them. */
const SINES = Array.from({ length: 34 }, (_, i) => Math.sin(i * Math.PI / 64));

/** Angles are counted in quarters of a circle. */
function sine(angle: number): number {
    const turn = angle - 4 * Math.floor(angle / 4), half = turn >= 2 ? turn - 2 : turn;
    const at = 32 * (half > 1 ? 2 - half : half), i = Math.floor(at);
    const value = SINES[i]! + (at - i) * (SINES[i + 1]! - SINES[i]!);
    return turn >= 2 ? -value : value;
}

const nearest = (value: number) => Math.floor(value + 0.5);

/** Draws quarters of an ellipse, or parts of them, in the direction of its box. */
class Curve {
    readonly points: number[] = [];
    private readonly up: number;
    private readonly start: number;

    constructor(private readonly box: Box) {
        this.up = box.clockwise ? -1 : 1;
        this.start = box.clockwise ? box.bottom : box.top;
    }

    private line(x: number, y: number): void { this.points.push(x, y); }

    private bezier(x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void {
        const at = this.points.length;
        addBezier(this.points, this.points[at - 2]!, this.points[at - 1]!, x1, y1, x2, y2, x3, y3);
    }

    /** One quarter between two sides; `first` puts its beginning down too. */
    quarter(index: number, width: number, height: number, first: boolean): void {
        const { box: { left, right, top, bottom }, up, start } = this, end = top + bottom - start;
        // The two axes round apart because y was turned over before.
        const x = Math.floor(2 * width * CORNER), y = up * (up > 0 ? Math.ceil(2 * height * CORNER) : Math.floor(2 * height * CORNER)), h = up * height;
        if (index === 0) {
            if (first) this.line(right, start + h);
            this.bezier(right, start + y, right - x, start, right - width, start);
        } else if (index === 1) {
            if (first) this.line(left + width, start);
            this.bezier(left + x, start, left, start + y, left, start + h);
        } else if (index === 2) {
            if (first) this.line(left, end - h);
            this.bezier(left, end - y, left + x, end, left + width, end);
        } else {
            if (first) this.line(right - width, end);
            this.bezier(right - x, end, right, end - y, right, end - h);
        }
    }

    /** From one angle to another one, going through the quarters between them. */
    arc(from: number, to: number, exact: boolean): void {
        const { left, right, top, bottom } = this.box, width = (right - left) / 2, height = (bottom - top) / 2;
        for (let at = from; at < to || at === from;) {
            const index = Math.floor(at), next = Math.min(index + 1, to);
            if (at === index && next === index + 1) this.quarter(index & 3, width, height, at === from);
            else this.part(at, next, at === from, exact && next - at < 1 / 30);
            if (next === to) break;
            at = next;
        }
    }

    private part(from: number, to: number, first: boolean, exact: boolean): void {
        const { left, right, top, bottom } = this.box, cx = (left + right) / 2, cy = (top + bottom) / 2, width = (right - left) / 2, height = this.up * (bottom - top) / 2;
        const sin = exact ? (a: number) => Math.sin(a * Math.PI / 2) : sine;
        const s0 = sin(from), c0 = sin(from + 1), s1 = sin(to), c1 = sin(to + 1), turn = c0 * s1 - s0 * c1;
        const x = (c: number) => nearest(cx + width * c), y = (s: number) => nearest(cy - height * s);
        if (first) this.line(x(c0), y(s0));
        if (!turn) return;
        // The control points lie on the way to the point in which the tangents of both ends meet.
        const mx = (s1 - s0) / turn, my = (c0 - c1) / turn, half = Math.cos((to - from) * Math.PI / 4), way = 4 / 3 * half / (1 + half);
        this.bezier(x(c0 + way * (mx - c0)), y(s0 + way * (my - s0)), x(c1 + way * (mx - c1)), y(s1 + way * (my - s1)), x(c1), y(s1));
    }

    angle(x: number, y: number, frame: Box): number {
        const cx = (frame.left + frame.right) / 2, cy = (frame.top + frame.bottom) / 2;
        const angle = Math.atan2(this.up * (cy - y) / (frame.bottom - frame.top), (x - cx) / (frame.right - frame.left)) * 2 / Math.PI;
        return angle < 0 ? angle + 4 : angle;
    }
}

export function ellipse(box: Box): Figure {
    const curve = new Curve(box);
    curve.arc(0, 4, false);
    return { points: curve.points, closed: true };
}

export function rectangle({ left, top, right, bottom, clockwise }: Box): Figure {
    return { points: clockwise ? [right, bottom, left, bottom, left, top, right, top] : [right, top, left, top, left, bottom, right, bottom], closed: true };
}

/** `width` and `height` are those of the ellipse in the corners, for the box that the program gave. */
export function roundRectangle(box: Box, frame: Box, width: number, height: number): Figure {
    const across = box.right - box.left, down = box.bottom - box.top;
    const corner = (size: number, whole: number, given: number) => nearest(Math.min(size * whole / given, whole) / 2);
    const x = corner(width, across, frame.right - frame.left), y = corner(height, down, frame.bottom - frame.top);
    if (!x || !y) return rectangle(box);
    const curve = new Curve(box);
    for (let i = 0; i < 4; ++i) curve.quarter(i, x, y, true);
    return { points: curve.points, closed: true };
}

/** The part of an ellipse between the rays to two points, which are measured in the box that the program gave. */
export function arc(box: Box, frame: Box, x1: number, y1: number, x2: number, y2: number): Figure {
    const curve = new Curve(box), from = curve.angle(x1, y1, frame), to = curve.angle(x2, y2, frame);
    curve.arc(from, to > from ? to : to + 4, false);
    return { points: curve.points, closed: false };
}

/** A part of a circle by its angles in degrees, which may go around more than once and in both directions. */
export function angleArc(x: number, y: number, radius: number, start: number, sweep: number): Figure {
    const box = { left: x - radius, top: y - radius, right: x + radius, bottom: y + radius, clockwise: sweep < 0 };
    const curve = new Curve(box), turned = (sweep < 0 ? -start : start) / 90, from = turned - 4 * Math.floor(turned / 4);
    curve.arc(from, from + Math.abs(sweep) / 90, true);
    return { points: curve.points, closed: false };
}

/** Points of a Bezier line: the first one, then three for every curve. */
export function beziers(points: number[]): Figure {
    const flat = [points[0]!, points[1]!];
    for (let i = 0; i + 7 < points.length; i += 6)
        addBezier(flat, points[i]!, points[i + 1]!, points[i + 2]!, points[i + 3]!, points[i + 4]!, points[i + 5]!, points[i + 6]!, points[i + 7]!);
    return { points: flat, closed: false };
}

/** Outlines of thin pens in pixels, by their width: they are drawn so that every one of them looks round. */
const THIN = [[], [], [8, -16, -8, -16, -16, 0], [8, -24, -8, -24, -24, -8, -24, 8], [8, -32, -8, -32, -24, -24, -32, -8, -32, 8, -24, 24],
    [8, -40, -8, -40, -24, -32, -32, -24, -40, -8, -40, 8, -32, 24, -24, 32], [8, -48, -8, -48, -24, -40, -40, -24, -48, -8, -48, 8, -40, 24, -24, 40]];

/** The outline of a round pen around the point it draws at, from its highest point over the left to the lowest one and on. */
export function roundPen(width: number): number[] {
    const thin = width % UNIT ? undefined : THIN[width / UNIT];
    let half: number[];
    if (thin?.length) {
        half = thin;
    } else {
        const radius = width / 2, curve = new Curve({ left: -radius, top: -radius, right: radius, bottom: radius, clockwise: false });
        curve.quarter(0, radius, radius, true);
        const top = curve.points.length - 2;
        curve.quarter(1, radius, radius, false);
        // The other half of the circle is this one turned around, so the quarter on the right goes to the left below.
        half = [...curve.points.slice(top, -2), ...curve.points.slice(0, top).map(value => -value)];
    }
    // Everything but the topmost point gives way by one, and with it the pen gets the size in pixels that it should have.
    const inside = half.map((value, i) => i < 2 ? value : value - Math.sign(value));
    return [...inside, ...inside.map(value => value ? -value : 0)];
}
