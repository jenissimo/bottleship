/** State that programs set, ask for and save, and that no draw reads. */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { isValidAddress } from "../../core/memory/address-guard";
import { bitsToF32, bitsToF64 } from "./by-value";
import { readBits, writeBits } from "./bitmap";
import { elemSize, guestViews } from "./client-arrays";
import {
    GL_DRAW_BUFFER, GL_FLOAT, GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_INVALID_VALUE, GL_READ_BUFFER, GL_UNSIGNED_INT, GL_UNSIGNED_SHORT, MAX_PIXEL_MAP_TABLE,
} from "./constants";
import type { OpenGLContext } from "./context";
import { fail } from "./objects";
import { argument, component, SUFFIX_TYPES } from "./vertex-arrays";

/** The first of the names that glPixelTransfer takes. */
const GL_MAP_COLOR = 0x0D10;
const GL_MAP_STENCIL = 0x0D11;
const GL_ZOOM_X = 0x0D16;
const GL_ZOOM_Y = 0x0D17;
const GL_DEPTH_BIAS = 0x0D1F;
/** The first of the ten names of pixel maps, and of those of their sizes. */
const GL_PIXEL_MAP_I_TO_I = 0x0C70;
const GL_PIXEL_MAP_I_TO_I_SIZE = 0x0CB0;
/** Maps that give an index and not a component: from indices and from stencil values. */
const INDEX_MAPS = 2;
/** Maps that an index chooses from. */
const MAPS_BY_INDEX = 6;

/** Colour buffers of a window with a back buffer and without a right side: GL_NONE, GL_FRONT_LEFT, GL_BACK_LEFT, GL_FRONT, GL_BACK, GL_LEFT, GL_FRONT_AND_BACK. */
const BUFFERS: readonly number[] = [0, 0x0400, 0x0402, 0x0404, 0x0405, 0x0406, 0x0408];
/** GL_FRONT_RIGHT, GL_BACK_RIGHT, GL_RIGHT and four auxiliary buffers. */
const MISSING_BUFFERS: readonly number[] = [0x0401, 0x0403, 0x0407, 0x0409, 0x040A, 0x040B, 0x040C];

/** State that GL keeps as integers; null for a name this file does not know. */
export function keptIntegers(ctx: OpenGLContext, pname: number): number | readonly number[] | null {
    const size = pname - GL_PIXEL_MAP_I_TO_I_SIZE;
    if (size >= 0 && size < ctx.pixelMaps.length) return ctx.pixelMaps[size].length;
    switch (pname) {
        case 0x0B43: return ctx.edgeFlag ? 1 : 0; // GL_EDGE_FLAG
        case 0x0C21: return ctx.indexMask; // GL_INDEX_WRITEMASK
        case GL_DRAW_BUFFER: return ctx.drawBuffer;
        case GL_READ_BUFFER: return ctx.readBuffer;
        case 0x0BB0: return ctx.attributeStack.depth; // GL_ATTRIB_STACK_DEPTH
        case 0x0BB1: return ctx.objects.clientAttributes.depth; // GL_CLIENT_ATTRIB_STACK_DEPTH
        case 0x0DD1: return ctx.mapGrid[0]; // GL_MAP1_GRID_SEGMENTS
        case 0x0DD3: return [ctx.mapGrid[3], ctx.mapGrid[6]]; // GL_MAP2_GRID_SEGMENTS
        case 0x80AB: return ctx.sampleCoverageInvert ? 1 : 0; // GL_SAMPLE_COVERAGE_INVERT
        // GL_PACK_SKIP_IMAGES, GL_PACK_IMAGE_HEIGHT, GL_UNPACK_SKIP_IMAGES, GL_UNPACK_IMAGE_HEIGHT
        case 0x806B: return ctx.packSkipImages;
        case 0x806C: return ctx.packImageHeight;
        case 0x806D: return ctx.unpackSkipImages;
        case 0x806E: return ctx.unpackImageHeight;
        // GL_FEEDBACK_BUFFER_SIZE, GL_FEEDBACK_BUFFER_TYPE, GL_SELECTION_BUFFER_SIZE, GL_NAME_STACK_DEPTH
        case 0x0DF1: return ctx.feedbackBufferSize;
        case 0x0DF2: return ctx.feedbackBufferType;
        case 0x0DF4: return ctx.selectBufferSize;
        case 0x0D70: return ctx.nameStackTop + 1;
        default: return null;
    }
}

/** Colours, of which an integer query makes 1.0 the largest integer. */
export function keptColors(ctx: OpenGLContext, pname: number): Float32Array | null {
    switch (pname) {
        case 0x0B04: return ctx.rasterColor; // GL_CURRENT_RASTER_COLOR
        case 0x845F: return ctx.rasterSecondaryColor; // GL_CURRENT_RASTER_SECONDARY_COLOR
        case 0x0B80: return ctx.clearAccum; // GL_ACCUM_CLEAR_VALUE
        default: return null;
    }
}

export function keptFloats(ctx: OpenGLContext, pname: number): number | ArrayLike<number> | null {
    if (pname >= GL_MAP_COLOR && pname <= GL_DEPTH_BIAS && pname !== GL_ZOOM_X && pname !== GL_ZOOM_Y) return ctx.pixelTransfer[pname - GL_MAP_COLOR];
    const { mapGrid } = ctx;
    switch (pname) {
        case 0x0B01: return ctx.currentIndex; // GL_CURRENT_INDEX
        case 0x0B05: return ctx.rasterIndex; // GL_CURRENT_RASTER_INDEX
        case 0x0B06: return ctx.rasterTexCoord[ctx.activeTextureUnit] ?? null; // GL_CURRENT_RASTER_TEXTURE_COORDS
        case 0x0B09: return ctx.rasterDistance; // GL_CURRENT_RASTER_DISTANCE
        case 0x0C20: return ctx.clearIndex; // GL_INDEX_CLEAR_VALUE
        case 0x80AA: return ctx.sampleCoverage; // GL_SAMPLE_COVERAGE_VALUE
        case 0x0DD0: return mapGrid.subarray(1, 3); // GL_MAP1_GRID_DOMAIN
        case 0x0DD2: return [mapGrid[4], mapGrid[5], mapGrid[7], mapGrid[8]]; // GL_MAP2_GRID_DOMAIN
        // Points and lines are one pixel wide, whatever their size: GL_POINT_SIZE_RANGE, GL_LINE_WIDTH_RANGE and both for aliased ones.
        case 0x0B12: case 0x0B22: case 0x846D: case 0x846E: return [1, 1];
        // GL_POINT_SIZE_GRANULARITY, GL_LINE_WIDTH_GRANULARITY. Programs divide by them.
        case 0x0B13: case 0x0B23: return 0.125;
        default: return null;
    }
}

const clamp = (value: number): number => Math.min(1, Math.max(0, value));

export function createKeptStateExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {
        glEdgeFlag: (_c, _m, args) => { ctx.edgeFlag = (args[0] & 0xff) !== 0; return 0; },
        glEdgeFlagv: (_c, _m, args) => { ctx.edgeFlag = guestViews(ctx).u8[args[0] >>> 0] !== 0; return 0; },
        glClearIndex: (_c, _m, args) => { ctx.clearIndex = bitsToF32(args[0]); return 0; },
        glIndexMask: (_c, _m, args) => { ctx.indexMask = args[0] >>> 0; return 0; },
        glClearAccum: (_c, _m, args) => {
            for (let i = 0; i < 4; i++) ctx.clearAccum[i] = Math.min(1, Math.max(-1, bitsToF32(args[i])));
            return 0;
        },
        glSampleCoverage: (_c, _m, args) => {
            ctx.sampleCoverage = clamp(bitsToF32(args[0]));
            ctx.sampleCoverageInvert = (args[1] & 0xff) !== 0;
            return 0;
        },
        glDrawBuffer: (_c, _m, args) => {
            const buffer = args[0] >>> 0;
            if (!BUFFERS.includes(buffer)) return fail(ctx, MISSING_BUFFERS.includes(buffer) ? GL_INVALID_OPERATION : GL_INVALID_ENUM);
            ctx.drawBuffer = buffer;
            return 0;
        },
        glReadBuffer: (_c, _m, args) => {
            const buffer = args[0] >>> 0;
            // The last one, GL_FRONT_AND_BACK, is not one buffer to read from.
            if (!BUFFERS.slice(0, -1).includes(buffer)) return fail(ctx, MISSING_BUFFERS.includes(buffer) ? GL_INVALID_OPERATION : GL_INVALID_ENUM);
            ctx.readBuffer = buffer;
            return 0;
        },
        glPolygonStipple: (_c, _m, args) => {
            const pattern = readBits(ctx, args[0] >>> 0, 32, 32);
            if (pattern) ctx.polygonStipple.set(pattern);
            return 0;
        },
        glGetPolygonStipple: (_c, _m, args) => {
            writeBits(ctx, ctx.polygonStipple, args[0] >>> 0, 32, 32);
            return 0;
        },
    };

    for (const suffix of ["d", "f", "i", "s", "ub"] as const) {
        const type = SUFFIX_TYPES[suffix];
        exports[`glIndex${suffix}`] = (_c, _m, args) => { ctx.currentIndex = argument(args, 0, 0, type); return 0; };
        exports[`glIndex${suffix}v`] = (_c, _m, args) => { ctx.currentIndex = component(guestViews(ctx).dv, args[0] >>> 0, type); return 0; };
    }

    // ---- glMapGrid

    const setGrid = (at: number, ...axes: (readonly [segments: number, from: number, to: number])[]): number => {
        if (axes.some(([segments]) => segments < 1)) return fail(ctx, GL_INVALID_VALUE);
        axes.forEach((axis, i) => ctx.mapGrid.set(axis, at + i * 3));
        return 0;
    };
    exports.glMapGrid1f = (_c, _m, a) => setGrid(0, [a[0] | 0, bitsToF32(a[1]), bitsToF32(a[2])]);
    exports.glMapGrid1d = (_c, _m, a) => setGrid(0, [a[0] | 0, bitsToF64(a[1], a[2]), bitsToF64(a[3], a[4])]);
    exports.glMapGrid2f = (_c, _m, a) => setGrid(3, [a[0] | 0, bitsToF32(a[1]), bitsToF32(a[2])], [a[3] | 0, bitsToF32(a[4]), bitsToF32(a[5])]);
    exports.glMapGrid2d = (_c, _m, a) =>
        setGrid(3, [a[0] | 0, bitsToF64(a[1], a[2]), bitsToF64(a[3], a[4])], [a[5] | 0, bitsToF64(a[6], a[7]), bitsToF64(a[8], a[9])]);

    // ---- glPixelTransfer, glPixelMap

    const setTransfer = (pname: number, value: number): number => {
        if (pname < GL_MAP_COLOR || pname > GL_DEPTH_BIAS || pname === GL_ZOOM_X || pname === GL_ZOOM_Y) return fail(ctx, GL_INVALID_ENUM);
        ctx.pixelTransfer[pname - GL_MAP_COLOR] = pname <= GL_MAP_STENCIL ? +(value !== 0) : value;
        return 0;
    };
    exports.glPixelTransferf = (_c, _m, args) => setTransfer(args[0] >>> 0, bitsToF32(args[1]));
    exports.glPixelTransferi = (_c, _m, args) => setTransfer(args[0] >>> 0, args[1] | 0);

    for (const [suffix, type, one] of [["f", GL_FLOAT, 1], ["ui", GL_UNSIGNED_INT, 0xFFFFFFFF], ["us", GL_UNSIGNED_SHORT, 0xFFFF]] as const) {
        const bytes = elemSize(type);
        exports[`glPixelMap${suffix}v`] = (_c, _m, args) => {
            const map = (args[0] >>> 0) - GL_PIXEL_MAP_I_TO_I, size = args[1] | 0, address = args[2] >>> 0, { u8, dv } = guestViews(ctx);
            if (map < 0 || map >= ctx.pixelMaps.length) return fail(ctx, GL_INVALID_ENUM);
            if (size < 1 || size > MAX_PIXEL_MAP_TABLE || (map < MAPS_BY_INDEX && size & size - 1)) return fail(ctx, GL_INVALID_VALUE);
            if (!isValidAddress(u8, address, size * bytes, "r")) return 0;
            ctx.pixelMaps[map] = Float32Array.from({ length: size }, (_, i) => {
                const value = component(dv, address + i * bytes, type);
                return map < INDEX_MAPS ? value : clamp(value / one);
            });
            return 0;
        };
        exports[`glGetPixelMap${suffix}v`] = (_c, _m, args) => {
            const map = (args[0] >>> 0) - GL_PIXEL_MAP_I_TO_I, address = args[1] >>> 0, values = ctx.pixelMaps[map], { u8, dv } = guestViews(ctx);
            if (!values) return fail(ctx, GL_INVALID_ENUM);
            if (!isValidAddress(u8, address, values.length * bytes, "rw")) return 0;
            values.forEach((value, i) => {
                const at = address + i * bytes;
                if (type === GL_FLOAT) dv.setFloat32(at, value, true);
                else {
                    const whole = Math.round(map < INDEX_MAPS ? value : value * one);
                    if (type === GL_UNSIGNED_INT) dv.setUint32(at, whole, true);
                    else dv.setUint16(at, whole, true);
                }
            });
            return 0;
        };
    }
    return exports;
}
