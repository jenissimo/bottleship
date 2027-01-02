import { MAX_RASTER_WIDTH, GL_FLAT, GL_LINES, GL_LINE_LOOP, GL_LINE_SMOOTH, GL_POINTS, GL_POINT_SMOOTH } from "./constants";
import { type OpenGLContext, VERT_FLOATS as V, VERT_SECONDARY_COLOR } from "./context";

// OpenGL 1.3 sections 3.3 and 3.4. Both backends otherwise draw one-pixel primitives.
// A smooth point gets a polygonal outline. Edge coverage still depends on the target.
const SIDES = 16;
const circle = Float32Array.from({ length: SIDES + 4 }, (_, i) => Math.cos(i * 2 * Math.PI / SIDES));

function corner(a: Float32Array, dst: number, src: number, dx: number, dy: number, color = src): void {
    const w = a[src + 3];
    a[dst] = a[src] + dx * w;
    a[dst + 1] = a[src + 1] + dy * w;
    for (let k = 2; k < V; k++) a[dst + k] = a[src + k];
    if (color !== src) {
        for (let k = 4; k < 8; k++) a[dst + k] = a[color + k];
        for (let k = VERT_SECONDARY_COLOR; k < V; k++) a[dst + k] = a[color + k];
    }
}

function snap(x: number, extent: number, diameter: number): number {
    const half = (diameter & 1) * 0.5;
    return (Math.round((x + 1) * extent * 0.5 - half) + half) * 2 / extent - 1 - x;
}

function points(ctx: OpenGLContext, base: number, count: number): void {
    const { vertArena: arena, viewportW: width, viewportH: height } = ctx;
    const round = ctx.enableFlags.has(GL_POINT_SMOOTH);
    const size = Math.min(MAX_RASTER_WIDTH, round ? ctx.pointSize : Math.round(ctx.pointSize));
    const rx = size / width, ry = size / height;
    arena.reserve(count * (round ? (SIDES - 2) * 3 : 6));
    const a = arena.data;
    let dst = arena.used;
    for (let p = base; p < base + count * V; p += V) {
        const w = a[p + 3];
        // Clip the centre before expanding, even when the footprint overlaps the viewport.
        if (w <= 0 || Math.abs(a[p]) > w || Math.abs(a[p + 1]) > w || Math.abs(a[p + 2]) > w) continue;
        if (round) {
            for (let j = 1; j < SIDES - 1; j++) {
                corner(a, dst, p, rx, 0);
                corner(a, dst + V, p, rx * circle[j], ry * circle[j + SIDES / 4]);
                corner(a, dst + 2 * V, p, rx * circle[j+1], ry * circle[j+1 + SIDES / 4]);
                dst += 3 * V;
            }
        } else {
            const x = snap(a[p] / w, width, size), y = snap(a[p+1] / w, height, size);
            corner(a, dst, p, x-rx, y-ry);
            corner(a, dst + V, p, x+rx, y-ry);
            corner(a, dst + 2*V, p, x+rx, y+ry);
            corner(a, dst + 3*V, p, x+rx, y+ry);
            corner(a, dst + 4*V, p, x-rx, y+ry);
            corner(a, dst + 5*V, p, x-rx, y-ry);
            dst += 6 * V;
        }
    }
    arena.used = dst;
}

function lines(ctx: OpenGLContext, mode: number, base: number, count: number): void {
    if (count < 2) return;
    const { vertArena: arena, viewportW: width, viewportH: height } = ctx;
    const smooth = ctx.enableFlags.has(GL_LINE_SMOOTH);
    const size = Math.min(MAX_RASTER_WIDTH, smooth ? ctx.lineWidth : Math.round(ctx.lineWidth));
    const segments = mode === GL_LINES ? count >> 1 : mode === GL_LINE_LOOP ? count : count - 1;
    arena.reserve(segments * 6);
    const a = arena.data;
    let dst = arena.used;
    for (let i = 0; i < segments; i++) {
        const p = base + (mode === GL_LINES ? 2 * i : i) * V;
        const q = p + V === base + count * V ? base : p + V;
        const pw = a[p+3], qw = a[q+3];
        if (pw <= 0 && qw <= 0) continue;
        // Homogeneous differences keep the normal finite for a segment crossing the eye plane.
        const x = (a[q] * pw - a[p] * qw) * width, y = (a[q+1] * pw - a[p+1] * qw) * height;
        if (!x && !y) continue;
        const length = smooth ? Math.hypot(x, y) : 1;
        const dx = (smooth ? -y / length : Math.abs(x) < Math.abs(y) ? -Math.sign(y) : 0) * size / width;
        const dy = (smooth ? x / length : Math.abs(x) >= Math.abs(y) ? Math.sign(x) : 0) * size / height;
        const c = ctx.shadeModel === GL_FLAT ? q : p;
        corner(a, dst, p, dx, dy, c);
        corner(a, dst + V, p, -dx, -dy, c);
        corner(a, dst + 2*V, q, -dx, -dy);
        corner(a, dst + 3*V, q, -dx, -dy);
        corner(a, dst + 4*V, q, dx, dy);
        corner(a, dst + 5*V, p, dx, dy, c);
        dst += 6 * V;
    }
    arena.used = dst;
}

/** Append triangles after the transformed range. The centres retain their original
 * depth, colour and texture coordinates, even when reserve moves the arena. */
export function expandWide(ctx: OpenGLContext, mode: number, base: number, count: number): void {
    if (ctx.viewportW <= 0 || ctx.viewportH <= 0) return;
    if (mode === GL_POINTS) points(ctx, base, count);
    else lines(ctx, mode, base, count);
}
