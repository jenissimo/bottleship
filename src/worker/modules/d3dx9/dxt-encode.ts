/**
 * RGBA8 to DXT1..DXT5, one 4x4 block at a time.
 *
 * Colour endpoints are the two extremes along the block's principal axis, then refined once by
 * least squares against the indices they produced. D3DX's own encoder is not documented, so the
 * bits differ from its output; the decoded picture is what has to match.
 */

import {
    D3DFMT_DXT1, D3DFMT_DXT2, D3DFMT_DXT3, D3DFMT_DXT4, dxtBlockBytes,
} from '../../backends/webgpu/shared/dxt';

const TEXELS = 16;

/** Weight of the first endpoint for each index of the four-colour block. */
const FOUR_COLOUR_WEIGHTS = [1, 0, 2 / 3, 1 / 3];

const pack565 = (r: number, g: number, b: number): number => {
    const level = (v: number, max: number): number => Math.max(0, Math.min(max, Math.round((v / 255) * max)));
    return (level(r, 31) << 11) | (level(g, 63) << 5) | level(b, 31);
};

function unpack565(c: number): [number, number, number] {
    const r = c >> 11, g = (c >> 5) & 63, b = c & 31;
    return [(r << 3) | (r >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2)];
}

function paletteOf(c0: number, c1: number): number[][] {
    const a = unpack565(c0), b = unpack565(c1);
    const mix = (wa: number, wb: number, d: number): number[] => a.map((v, i) => (v * wa + b[i]! * wb) / d);
    // c0 <= c1 selects three colours and a transparent fourth, which only DXT1 has.
    return c0 > c1 ? [a, b, mix(2, 1, 3), mix(1, 2, 3)] : [a, b, mix(1, 1, 2)];
}

/** Extremes of the opaque texels along the direction in which they vary most. */
function principalEndpoints(px: Uint8Array, opaque: number[]): [number, number] {
    const mean = [0, 0, 0];
    for (const t of opaque) for (let c = 0; c < 3; c++) mean[c]! += px[t * 4 + c]! / opaque.length;
    const cov = [0, 0, 0, 0, 0, 0];
    for (const t of opaque) {
        const r = px[t * 4]! - mean[0]!, g = px[t * 4 + 1]! - mean[1]!, b = px[t * 4 + 2]! - mean[2]!;
        cov[0]! += r * r; cov[1]! += r * g; cov[2]! += r * b;
        cov[3]! += g * g; cov[4]! += g * b; cov[5]! += b * b;
    }
    // Start from the row of the strongest channel: a fixed start can be orthogonal to the axis.
    let axis = cov[0]! >= cov[3]! && cov[0]! >= cov[5]! ? [cov[0]!, cov[1]!, cov[2]!]
        : cov[3]! >= cov[5]! ? [cov[1]!, cov[3]!, cov[4]!] : [cov[2]!, cov[4]!, cov[5]!];
    for (let i = 0; i < 4; i++) {
        const [x, y, z] = axis as [number, number, number];
        const next = [
            cov[0]! * x + cov[1]! * y + cov[2]! * z,
            cov[1]! * x + cov[3]! * y + cov[4]! * z,
            cov[2]! * x + cov[4]! * y + cov[5]! * z,
        ];
        const size = Math.hypot(...next);
        if (size === 0) break;
        axis = next.map((v) => v / size);
    }
    let lo = opaque[0]!, hi = lo, loDot = Infinity, hiDot = -Infinity;
    for (const t of opaque) {
        const dot = px[t * 4]! * axis[0]! + px[t * 4 + 1]! * axis[1]! + px[t * 4 + 2]! * axis[2]!;
        if (dot < loDot) { loDot = dot; lo = t; }
        if (dot > hiDot) { hiDot = dot; hi = t; }
    }
    const at = (t: number): number => pack565(px[t * 4]!, px[t * 4 + 1]!, px[t * 4 + 2]!);
    return [at(hi), at(lo)];
}

interface ColourFit { c0: number; c1: number; indices: number[]; error: number }

function fitIndices(px: Uint8Array, opaque: number[], c0: number, c1: number): ColourFit {
    const palette = paletteOf(c0, c1);
    const indices = new Array<number>(TEXELS).fill(3);
    let error = 0;
    for (const t of opaque) {
        let best = Infinity;
        palette.forEach((p, i) => {
            const r = px[t * 4]! - p[0]!, g = px[t * 4 + 1]! - p[1]!, b = px[t * 4 + 2]! - p[2]!;
            const d = r * r + g * g + b * b;
            if (d < best) { best = d; indices[t] = i; }
        });
        error += best;
    }
    return { c0, c1, indices, error };
}

/** The endpoints that minimise the squared error for the indices of `fit`. */
function refineEndpoints(px: Uint8Array, opaque: number[], fit: ColourFit): [number, number] | null {
    let aa = 0, ab = 0, bb = 0;
    const ax = [0, 0, 0], bx = [0, 0, 0];
    for (const t of opaque) {
        const a = FOUR_COLOUR_WEIGHTS[fit.indices[t]!]!, b = 1 - a;
        aa += a * a; ab += a * b; bb += b * b;
        for (let c = 0; c < 3; c++) {
            ax[c]! += a * px[t * 4 + c]!;
            bx[c]! += b * px[t * 4 + c]!;
        }
    }
    const det = aa * bb - ab * ab;
    if (Math.abs(det) < 1e-6) return null;
    const solve = (c: number): [number, number] =>
        [(ax[c]! * bb - bx[c]! * ab) / det, (bx[c]! * aa - ax[c]! * ab) / det];
    const [r, g, b] = [solve(0), solve(1), solve(2)];
    return [pack565(r[0], g[0], b[0]), pack565(r[1], g[1], b[1])];
}

function encodeColour(px: Uint8Array, out: Uint8Array, at: number, punchThrough: boolean): void {
    const opaque: number[] = [];
    for (let t = 0; t < TEXELS; t++) if (!punchThrough || px[t * 4 + 3]! >= 128) opaque.push(t);
    let fit: ColourFit = { c0: 0, c1: 0, indices: new Array<number>(TEXELS).fill(3), error: 0 };
    if (opaque.length > 0) {
        const transparent = opaque.length < TEXELS;
        const ordered = (a: number, b: number): [number, number] =>
            (a > b) !== transparent ? [a, b] : [b, a];
        fit = fitIndices(px, opaque, ...ordered(...principalEndpoints(px, opaque)));
        const refined = fit.c0 > fit.c1 ? refineEndpoints(px, opaque, fit) : null;
        if (refined && refined[0] !== refined[1]) {
            const second = fitIndices(px, opaque, ...ordered(...refined));
            if (second.error < fit.error) fit = second;
        }
    }
    out[at] = fit.c0 & 0xff; out[at + 1] = fit.c0 >> 8;
    out[at + 2] = fit.c1 & 0xff; out[at + 3] = fit.c1 >> 8;
    for (let row = 0; row < 4; row++) {
        const i = fit.indices, t = row * 4;
        out[at + 4 + row] = i[t]! | (i[t + 1]! << 2) | (i[t + 2]! << 4) | (i[t + 3]! << 6);
    }
}

function encodeAlpha4(px: Uint8Array, out: Uint8Array, at: number): void {
    for (let i = 0; i < 8; i++) {
        const low = Math.round(px[i * 8 + 3]! / 17), high = Math.round(px[i * 8 + 7]! / 17);
        out[at + i] = low | (high << 4);
    }
}

function encodeAlphaRamp(px: Uint8Array, out: Uint8Array, at: number): void {
    let lo = 255, hi = 0;
    for (let t = 0; t < TEXELS; t++) {
        lo = Math.min(lo, px[t * 4 + 3]!);
        hi = Math.max(hi, px[t * 4 + 3]!);
    }
    out[at] = hi;
    out[at + 1] = lo;
    for (let half = 0; half < 2; half++) {
        let bits = 0;
        for (let i = 0; i < 8; i++) {
            const alpha = px[(half * 8 + i) * 4 + 3]!;
            // Steps down from the maximum: 0 is index 0, 7 is index 1, the ones between are 2..7.
            const step = hi === lo ? 0 : Math.round(((hi - alpha) * 7) / (hi - lo));
            const index = step === 0 ? 0 : step === 7 ? 1 : step + 1;
            bits |= index << (i * 3);
        }
        for (let b = 0; b < 3; b++) out[at + 2 + half * 3 + b] = (bits >> (8 * b)) & 0xff;
    }
}

/** Encode a 4-row strip of straight-alpha RGBA8, `width` a multiple of four, into one row of blocks. */
export function encodeDxtStrip(format: number, rgba: Uint8Array, width: number, out: Uint8Array, offset: number): void {
    const px = new Uint8Array(TEXELS * 4);
    const blockBytes = dxtBlockBytes(format);
    const premultiplied = format === D3DFMT_DXT2 || format === D3DFMT_DXT4;
    for (let bx = 0; bx < width; bx += 4, offset += blockBytes) {
        for (let row = 0; row < 4; row++) {
            const from = (row * width + bx) * 4;
            px.set(rgba.subarray(from, from + 16), row * 16);
        }
        if (premultiplied) {
            for (let i = 0; i < px.length; i += 4) {
                for (let c = 0; c < 3; c++) px[i + c] = Math.round((px[i + c]! * px[i + 3]!) / 255);
            }
        }
        if (format === D3DFMT_DXT1) {
            encodeColour(px, out, offset, true);
            continue;
        }
        if (format === D3DFMT_DXT2 || format === D3DFMT_DXT3) encodeAlpha4(px, out, offset);
        else encodeAlphaRamp(px, out, offset);
        encodeColour(px, out, offset + 8, false);
    }
}
