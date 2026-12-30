/**
 * Points of GDI paths are x,y pairs in a flat list. They are counted in sixteenths of a pixel, because
 * that is where Windows rounds them, and a pixel more or less in a shape hangs on it.
 */
export const UNIT = 16;

/** One coordinate of a curve as it is stepped along: value, step, and the second differences at both ends of it. */
type Axis = [number, number, number, number];

const axis = (from: number, control1: number, control2: number, to: number, scale: number): Axis =>
    [from * scale, (to - from) * scale, 6 * (control1 - 2 * control2 + to) * scale, 6 * (from - 2 * control1 + control2) * scale];

const bend = (a: Axis) => Math.max(Math.abs(a[2]), Math.abs(a[3]));

function halve(a: Axis): void {
    a[2] = Math.floor((a[2] + a[3]) / 8);
    a[1] = Math.floor((a[1] - a[2]) / 2);
    a[3] = Math.floor(a[3] / 4);
}

function double(a: Axis): void {
    a[1] = 2 * a[1] + a[2];
    a[3] *= 4;
    a[2] = 8 * a[2] - a[3];
}

function advance(a: Axis): void {
    const [, step, here, before] = a;
    a[0] += step;
    a[1] = step + here;
    a[2] = 2 * here - before;
    a[3] = here;
}

/**
 * Adds the points of a Bezier curve after its first one: hybrid forward differencing, which makes the
 * steps shorter where the curve bends and longer where it does not. The precision of the numbers and
 * the limits are those that Windows shows, in one way for curves below 1024 pixels and in another above.
 */
export function addBezier(points: number[], x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void {
    const extent = Math.max(Math.max(x0, x1, x2, x3) - Math.min(x0, x1, x2, x3), Math.max(y0, y1, y2, y3) - Math.min(y0, y1, y2, y3));
    const large = extent >= 1024 * UNIT;
    let scale = large ? 2 ** 28 : 1024, limit = (large ? 64 : 63.94) * scale, left = 1;
    const x = axis(x0, x1, x2, x3, scale), y = axis(y0, y1, y2, y3, scale);
    if (large) {
        while (Math.max(bend(x), bend(y)) > limit) { halve(x); halve(y); left *= 2; }
    } else {
        // The first halvings leave the second differences undivided, so nothing of them is lost before the first step.
        let divided = 1;
        while (Math.max(bend(x), bend(y)) > limit * divided) {
            divided *= 4;
            for (const a of [x, y]) {
                a[2] = Math.floor((a[2] + a[3]) / 2);
                a[1] = Math.floor((a[1] - Math.floor(a[2] / divided)) / 2);
            }
            left *= 2;
        }
        for (const a of [x, y]) {
            a[0] *= 8;
            a[1] *= 8;
            a[2] = Math.floor(a[2] * 8 / divided);
            a[3] = Math.floor(a[3] * 8 / divided);
        }
        scale *= 8;
        limit *= 8;
    }
    while (left > 1) {
        advance(x);
        advance(y);
        --left;
        points.push(Math.floor(x[0] / scale + 0.5), Math.floor(y[0] / scale + 0.5));
        if (Math.max(bend(x), bend(y)) > limit) {
            halve(x);
            halve(y);
            left *= 2;
            continue;
        }
        while (left % 2 === 0 && Math.max(Math.abs(x[3]), Math.abs(2 * x[2] - x[3]), Math.abs(y[3]), Math.abs(2 * y[2] - y[3])) <= limit / 4) {
            double(x);
            double(y);
            left /= 2;
        }
    }
    points.push(x3, y3);
}
