/** Indices of draws with a program: the range they cover, and those of the modes that WebGPU does not have. */

import { elemSize, readComp, type GuestViews } from "./client-arrays";
import { GL_LINE_LOOP, GL_POLYGON, GL_QUAD_STRIP, GL_QUADS, GL_TRIANGLE_FAN, GL_TRIANGLE_STRIP, GL_TRIANGLES } from "./constants";
import type { GLBuffer } from "./objects";

const SLOT_BITS = 10;
const SLOTS = 1 << SLOT_BITS;
const KEY_WORDS = 5;

/** The range that the indices of a draw cover. A pass over the same geometry finds it again: it is remembered
 *  by where the indices are and by the version of their buffer. */
export class IndexRanges {
    /** The range of the last scan. */
    low = 0;
    high = -1;

    private readonly keys = new Float64Array(SLOTS * KEY_WORDS);
    private readonly lows = new Uint32Array(SLOTS);
    private readonly highs = new Uint32Array(SLOTS);

    /** `buffer` is null for client memory, `id` stands for the buffer. */
    scan(views: GuestViews, buffer: GLBuffer | null, id: number, address: number, type: number, count: number): void {
        const { keys } = this;
        const slot = Math.imul(address ^ count * 31 ^ id * 127, 0x9E3779B1) >>> 32 - SLOT_BITS;
        const at = slot * KEY_WORDS;
        // A mapping changes the contents without a new version.
        const settled = buffer && !buffer.mapAccess;
        if (settled && keys[at] === id && keys[at + 1] === buffer.version && keys[at + 2] === address && keys[at + 3] === count && keys[at + 4] === type) {
            this.low = this.lows[slot];
            this.high = this.highs[slot];
            return;
        }
        const size = elemSize(type);
        const source = size === 1 ? views.u8 : size === 2 ? views.u16 : views.u32;
        let low = 0xFFFFFFFF, high = 0;
        if (source && address % size === 0) {
            for (let i = address / size, end = i + count; i < end; i++) {
                const index = source[i];
                if (index < low) low = index;
                if (index > high) high = index;
            }
        } else for (let i = 0; i < count; i++) {
            const index = readComp(views, address + i * size, type);
            if (index < low) low = index;
            if (index > high) high = index;
        }
        this.low = low;
        this.high = high;
        if (!settled) return;
        keys[at] = id;
        keys[at + 1] = buffer.version;
        keys[at + 2] = address;
        keys[at + 3] = count;
        keys[at + 4] = type;
        this.lows[slot] = low;
        this.highs[slot] = high;
    }
}

/** A primitive as a polygon: which vertex of the draw is its corner `k`. */
function corner(mode: number, face: number, k: number): number {
    switch (mode) {
        case GL_TRIANGLE_STRIP: return face + (k === 2 ? 2 : face & 1 ? 1 - k : k);
        case GL_TRIANGLE_FAN: return k ? face + k : 0;
        case GL_QUADS: return face * 4 + k;
        case GL_QUAD_STRIP: return face * 2 + (k ^ k >> 1);
        case GL_POLYGON: return k;
        default: return face * 3 + k;
    }
}

function faceCount(mode: number, count: number): number {
    switch (mode) {
        case GL_TRIANGLES: return Math.floor(count / 3);
        case GL_QUADS: return count >> 2;
        case GL_QUAD_STRIP: return count - 2 >> 1;
        case GL_POLYGON: return count > 2 ? 1 : 0;
        default: return count - 2;
    }
}

const cornerCount = (mode: number, count: number): number =>
    mode === GL_POLYGON ? count : mode === GL_QUADS || mode === GL_QUAD_STRIP ? 4 : 3;

/** How many indices `assembleIndices` writes. */
export function assembledCount(mode: number, outlines: boolean, count: number): number {
    if (mode === GL_LINE_LOOP) return count > 1 ? count + 1 : 0;
    const corners = cornerCount(mode, count);
    return Math.max(0, faceCount(mode, count)) * (outlines ? corners * 2 : (corners - 2) * 3);
}

/** Writes the indices of a mode that WebGPU does not draw, or of the outlines of its polygons, from `out[o]` on.
 *  `type` 0 stands for the vertices in their order. */
export function assembleIndices(
    views: GuestViews, out: Uint16Array | Uint32Array, o: number, mode: number, outlines: boolean, count: number, address: number, type: number,
): void {
    const step = type ? elemSize(type) : 0;
    const put = (position: number): void => { out[o++] = type ? readComp(views, address + position * step, type) : position; };
    if (mode === GL_LINE_LOOP) {
        for (let k = 0; k <= count; k++) put(k % count);
        return;
    }
    const corners = cornerCount(mode, count);
    for (let face = 0, faces = faceCount(mode, count); face < faces; face++) {
        if (outlines) for (let k = 0; k < corners; k++) {
            put(corner(mode, face, k));
            put(corner(mode, face, (k + 1) % corners));
        } else for (let k = 2; k < corners; k++) {
            put(corner(mode, face, 0));
            put(corner(mode, face, k - 1));
            put(corner(mode, face, k));
        }
    }
}
