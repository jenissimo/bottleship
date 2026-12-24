/**
 * BINKFRAMEBUFFERS — the planar-YUV view of a Bink stream (bink.h, Bink 1.x).
 *
 * A title that converts YUV→RGB on the GPU asks `BinkGetFrameBuffersInfo` which planes a
 * stream needs, allocates them itself, and hands them over with `BinkRegisterFrameBuffers`;
 * `BinkDoFrame` then decodes into them. The info call never answers with memory: `Allocate`
 * is what the caller creates its textures from, and every pointer in the struct is zero.
 *
 * Our decoder hands back BGRA, not the stream's native planes, so each frame is converted
 * (BT.601 limited range — the inverse of the transform ffmpeg applied on the way out). That
 * costs one pass over the frame, and only for a title that registered buffers.
 */

/** bink.h: `BINKFRAMEPLANE Frames[BINKMAXFRAMEBUFFERS]`. */
export const BINK_MAX_FRAME_BUFFERS = 2;

/** BINKFRAMEPLANE { U32 Allocate; void *Buffer; U32 BufferPitch; } */
const PLANE_SIZE = 12;
/** YPlane, cRPlane, cBPlane, APlane. */
const PLANES_PER_SET = 4;
const SET_SIZE = PLANES_PER_SET * PLANE_SIZE;

export const BINKFRAMEBUFFERS_SIZE = 24 + BINK_MAX_FRAME_BUFFERS * SET_SIZE;

export const BFB = {
    TotalFrames: 0,
    YABufferWidth: 4,
    YABufferHeight: 8,
    cRcBBufferWidth: 12,
    cRcBBufferHeight: 16,
    FrameNum: 20,
    Frames: 24,
} as const;

/** Plane index within one BINKFRAMEPLANE set. */
export const enum BinkPlane { Y = 0, cR = 1, cB = 2, A = 3 }

/** Byte offset of `Frames[set].<plane>` inside a BINKFRAMEBUFFERS. */
export function planeOffset(set: number, plane: BinkPlane): number {
    return BFB.Frames + set * SET_SIZE + plane * PLANE_SIZE;
}

const align8 = (v: number) => (v + 7) & ~7;

/** Size of the planes one frame decodes into. */
export interface BinkPlaneGeometry {
    yWidth: number;
    yHeight: number;
    cWidth: number;
    cHeight: number;
}

/** Bink decodes whole 8x8 blocks, and 4:2:0 chroma rounds up before it is aligned. */
export function binkPlaneGeometry(width: number, height: number): BinkPlaneGeometry {
    return {
        yWidth: align8(width),
        yHeight: align8(height),
        cWidth: align8((width + 1) >> 1),
        cHeight: align8((height + 1) >> 1),
    };
}

/** Where one plane goes in guest memory. */
export interface BinkPlaneTarget {
    ptr: number;
    pitch: number;
}

/** The planes of one BINKFRAMEPLANESET; null where the caller supplied none. */
export interface BinkPlaneTargets {
    y: BinkPlaneTarget;
    cR: BinkPlaneTarget | null;
    cB: BinkPlaneTarget | null;
    a: BinkPlaneTarget | null;
}

/** Bytes of a plane from its first to its last pixel — the last row needs no padding. */
export function binkPlaneBytes(t: BinkPlaneTarget, width: number, height: number): number {
    return t.pitch * (height - 1) + width;
}

/** Repeat the last picture column and row over the block padding, as a decoded block has it. */
function extendPlane(dst: Uint8Array, t: BinkPlaneTarget, usedW: number, usedH: number, width: number, height: number): void {
    if (usedW < width) {
        for (let y = 0; y < usedH; y++) {
            const row = t.ptr + y * t.pitch;
            dst.fill(dst[row + usedW - 1], row + usedW, row + width);
        }
    }
    const last = t.ptr + (usedH - 1) * t.pitch;
    for (let y = usedH; y < height; y++) dst.copyWithin(t.ptr + y * t.pitch, last, last + width);
}

/**
 * BGRA (the decoder's output) → planar Y/cR/cB (+A), BT.601 limited range, straight into the
 * caller's planes. `dst` is a PLAIN guest view whose spans the caller has validated: a store
 * through the Proxy costs ~40x.
 *
 * Chroma is box-filtered over each 2x2 luma quad, which is what a 4:2:0 encoder does and
 * what the app's own upsampler expects to undo.
 */
export function bgraToBinkPlanes(
    bgra: Uint8Array,
    srcWidth: number,
    srcHeight: number,
    dst: Uint8Array,
    to: BinkPlaneTargets,
    g: BinkPlaneGeometry,
): void {
    for (let y = 0; y < srcHeight; y++) {
        let src = y * srcWidth * 4;
        let yd = to.y.ptr + y * to.y.pitch;
        for (let x = 0; x < srcWidth; x++, src += 4, yd++) {
            dst[yd] = ((66 * bgra[src + 2] + 129 * bgra[src + 1] + 25 * bgra[src] + 128) >> 8) + 16;
        }
    }
    extendPlane(dst, to.y, srcWidth, srcHeight, g.yWidth, g.yHeight);

    if (to.a) {
        for (let y = 0; y < srcHeight; y++) {
            let src = y * srcWidth * 4 + 3;
            let ad = to.a.ptr + y * to.a.pitch;
            for (let x = 0; x < srcWidth; x++, src += 4, ad++) dst[ad] = bgra[src];
        }
        extendPlane(dst, to.a, srcWidth, srcHeight, g.yWidth, g.yHeight);
    }

    const { cR, cB } = to;
    if (!cR || !cB) return;
    // Chroma, box-filtered per 2x2 quad.
    const maxCx = (srcWidth + 1) >> 1;
    const maxCy = (srcHeight + 1) >> 1;
    for (let cy = 0; cy < maxCy; cy++) {
        const y0 = cy * 2;
        const y1 = Math.min(y0 + 1, srcHeight - 1);
        let crd = cR.ptr + cy * cR.pitch;
        let cbd = cB.ptr + cy * cB.pitch;
        for (let cx = 0; cx < maxCx; cx++, crd++, cbd++) {
            const x0 = cx * 2;
            const x1 = Math.min(x0 + 1, srcWidth - 1);
            const p00 = (y0 * srcWidth + x0) * 4;
            const p01 = (y0 * srcWidth + x1) * 4;
            const p10 = (y1 * srcWidth + x0) * 4;
            const p11 = (y1 * srcWidth + x1) * 4;
            const b = (bgra[p00] + bgra[p01] + bgra[p10] + bgra[p11] + 2) >> 2;
            const gg = (bgra[p00 + 1] + bgra[p01 + 1] + bgra[p10 + 1] + bgra[p11 + 1] + 2) >> 2;
            const r = (bgra[p00 + 2] + bgra[p01 + 2] + bgra[p10 + 2] + bgra[p11 + 2] + 2) >> 2;
            dst[cbd] = ((-38 * r - 74 * gg + 112 * b + 128) >> 8) + 128;
            dst[crd] = ((112 * r - 94 * gg - 18 * b + 128) >> 8) + 128;
        }
    }
    extendPlane(dst, cR, maxCx, maxCy, g.cWidth, g.cHeight);
    extendPlane(dst, cB, maxCx, maxCy, g.cWidth, g.cHeight);
}
