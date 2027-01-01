/**
 * Texture coordinates of the fixed functions: glTexGen*, what glEnable switches for one unit, and
 * the way of assembled vertices through generation and texture matrix.
 */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { bitsToF32, bitsToF64 } from "./by-value";
import { guestViews } from "./client-arrays";
import {
    GL_EYE_LINEAR, GL_EYE_PLANE, GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_NORMAL_MAP, GL_OBJECT_LINEAR, GL_OBJECT_PLANE, GL_REFLECTION_MAP,
    GL_S, GL_SPHERE_MAP, GL_TEXTURE_GEN_MODE, GL_TEXTURE_GEN_S,
} from "./constants";
import { VERT_FLOATS, type GLTexGenState, type GLTextureGeneration, type OpenGLContext } from "./context";
import { prepareNormalMatrix } from "./lighting";
import { isIdentity, planeToEyeSpace } from "./matrix";
import { fail } from "./objects";
import { textureTargetOf } from "./texture-object";

// ---- glEnable

/** Whether `capability` is on for the active unit; null when it does not belong to a unit. */
export function unitCapability(ctx: OpenGLContext, capability: number): boolean | null {
    const target = textureTargetOf(capability);
    if (target !== null) return (ctx.textureUnits[ctx.activeTextureUnit].enabled >> target & 1) !== 0;
    const coordinate = capability - GL_TEXTURE_GEN_S;
    if (coordinate < 0 || coordinate > 3) return null;
    return ((ctx.textureGeneration[ctx.activeTextureUnit]?.enabled ?? 0) >> coordinate & 1) !== 0;
}

/** Switches a capability of the active unit; false when `capability` does not belong to a unit. */
export function setUnitCapability(ctx: OpenGLContext, capability: number, on: boolean): boolean {
    const target = textureTargetOf(capability), coordinate = capability - GL_TEXTURE_GEN_S;
    if (target === null && (coordinate < 0 || coordinate > 3)) return false;
    const state = target !== null ? ctx.textureUnits[ctx.activeTextureUnit] : ctx.textureGeneration[ctx.activeTextureUnit];
    const bit = 1 << (target ?? coordinate);
    if (state) state.enabled = on ? state.enabled | bit : state.enabled & ~bit;
    else fail(ctx, GL_INVALID_OPERATION);
    return true;
}

// ---- glTexGen

/** @transient(constant) */
const MODES: ReadonlySet<number> = new Set([GL_OBJECT_LINEAR, GL_EYE_LINEAR, GL_SPHERE_MAP, GL_NORMAL_MAP, GL_REFLECTION_MAP]);

/** By suffix: the argument by value, the bytes of a value in memory, and how to read and write one. */
const TYPES: readonly (readonly [string, (args: number[]) => number, number, (view: DataView, at: number) => number, (view: DataView, at: number, value: number) => void])[] = [
    ["i", args => args[2] >>> 0, 4, (view, at) => view.getInt32(at, true), (view, at, value) => view.setInt32(at, Math.round(value), true)],
    ["f", args => bitsToF32(args[2]), 4, (view, at) => view.getFloat32(at, true), (view, at, value) => view.setFloat32(at, value, true)],
    ["d", args => bitsToF64(args[2], args[3]), 8, (view, at) => view.getFloat64(at, true), (view, at, value) => view.setFloat64(at, value, true)],
];

/** @transient(plane of one call) */
const plane = new Float64Array(4);

export function createTextureGenerationExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};
    /** The coordinate of the active unit that a call names, null after an error. */
    const stateOf = (name: number): GLTexGenState | null => {
        const generation = ctx.textureGeneration[ctx.activeTextureUnit];
        const state = generation?.coordinates[(name >>> 0) - GL_S];
        if (!state) fail(ctx, generation ? GL_INVALID_ENUM : GL_INVALID_OPERATION);
        return state ?? null;
    };
    const setMode = (state: GLTexGenState, mode: number): number => {
        if (!MODES.has(mode)) return fail(ctx, GL_INVALID_ENUM);
        state.mode = mode;
        return 0;
    };

    for (const [suffix, byValue, size, read, write] of TYPES) {
        exports[`glTexGen${suffix}`] = (_c, _m, args) => {
            const state = stateOf(args[0]);
            if (!state) return 0;
            return args[1] >>> 0 === GL_TEXTURE_GEN_MODE ? setMode(state, byValue(args)) : fail(ctx, GL_INVALID_ENUM);
        };
        exports[`glTexGen${suffix}v`] = (_c, _m, args) => {
            const state = stateOf(args[0]), pname = args[1] >>> 0, address = args[2] >>> 0, { dv } = guestViews(ctx);
            if (!state) return 0;
            if (pname === GL_TEXTURE_GEN_MODE) return setMode(state, read(dv, address));
            if (pname !== GL_OBJECT_PLANE && pname !== GL_EYE_PLANE) return fail(ctx, GL_INVALID_ENUM);
            for (let i = 0; i < 4; i++) plane[i] = read(dv, address + i * size);
            if (pname === GL_OBJECT_PLANE) state.objectPlane.set(plane);
            else if (planeToEyeSpace(ctx, plane)) state.eyePlane.set(plane);
            return 0;
        };
        exports[`glGetTexGen${suffix}v`] = (_c, _m, args) => {
            const state = stateOf(args[0]), pname = args[1] >>> 0, address = args[2] >>> 0, { dv } = guestViews(ctx);
            if (!state) return 0;
            const values = pname === GL_TEXTURE_GEN_MODE ? [state.mode]
                : pname === GL_OBJECT_PLANE ? state.objectPlane : pname === GL_EYE_PLANE ? state.eyePlane : null;
            if (!values) return fail(ctx, GL_INVALID_ENUM);
            for (let i = 0; i < values.length; i++) write(dv, address + i * size, values[i]);
            return 0;
        };
    }
    return exports;
}

// ---- Assembled vertices

/** Units that an assembled vertex has coordinates for, s and t of each. */
const VERTEX_UNITS = 2;
const VERTEX_COORDINATES = 11;

/** Whether the coordinates of assembled vertices come from positions and normals in object space. */
export const generatesCoordinates = ({ textureGeneration }: OpenGLContext): boolean =>
    (textureGeneration[0].enabled | textureGeneration[1].enabled) !== 0;

/** @transient(normal matrix of one draw) */
const normalMatrix = new Float64Array(9);
/** What the coordinates of one vertex are made from. @transient(written before every read) */
const vertex = new Float64Array(20);
const enum At { OBJECT = 0, EYE = 4, NORMAL = 8, REFLECTION = 12, SPHERE = 16 }
/** Where a coordinate comes from: a plane of numbers and the place it stands in, or the generated value itself. */
interface Source { plane: Float32Array | null; at: number }

function sourceOf({ mode, objectPlane, eyePlane }: GLTexGenState, coordinate: number): Source {
    switch (mode) {
        case GL_OBJECT_LINEAR: return { plane: objectPlane, at: At.OBJECT };
        case GL_EYE_LINEAR: return { plane: eyePlane, at: At.EYE };
        case GL_NORMAL_MAP: return { plane: null, at: At.NORMAL + coordinate };
        case GL_REFLECTION_MAP: return { plane: null, at: At.REFLECTION + coordinate };
        default: return { plane: null, at: At.SPHERE + coordinate };
    }
}

const generated = ({ plane, at }: Source): number =>
    plane ? plane[0] * vertex[at] + plane[1] * vertex[at + 1] + plane[2] * vertex[at + 2] + plane[3] * vertex[at + 3] : vertex[at];

function placeVertex(modelview: Float32Array, buffer: Float32Array, at: number): void {
    const x = buffer[at], y = buffer[at + 1], z = buffer[at + 2], w = buffer[at + 3];
    vertex[At.OBJECT] = x; vertex[At.OBJECT + 1] = y; vertex[At.OBJECT + 2] = z; vertex[At.OBJECT + 3] = w;
    vertex[At.EYE] = modelview[0] * x + modelview[4] * y + modelview[8] * z + modelview[12] * w;
    vertex[At.EYE + 1] = modelview[1] * x + modelview[5] * y + modelview[9] * z + modelview[13] * w;
    vertex[At.EYE + 2] = modelview[2] * x + modelview[6] * y + modelview[10] * z + modelview[14] * w;
    vertex[At.EYE + 3] = modelview[3] * x + modelview[7] * y + modelview[11] * z + modelview[15] * w;
}

/** The normal, the direction from the eye mirrored at the surface, and its place on the sphere. Math.hypot takes several times as long. */
function mirrorVertex(buffer: Float32Array, at: number): void {
    const x = buffer[at + 8], y = buffer[at + 9], z = buffer[at + 10], m = normalMatrix;
    let nx = m[0] * x + m[3] * y + m[6] * z, ny = m[1] * x + m[4] * y + m[7] * z, nz = m[2] * x + m[5] * y + m[8] * z;
    const normal = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= normal; ny /= normal; nz /= normal;
    let dx = vertex[At.EYE], dy = vertex[At.EYE + 1], dz = vertex[At.EYE + 2];
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    dx /= distance; dy /= distance; dz /= distance;
    const twice = 2 * (dx * nx + dy * ny + dz * nz), rx = dx - nx * twice, ry = dy - ny * twice, rz = dz - nz * twice;
    const sphere = 2 * Math.sqrt(rx * rx + ry * ry + (rz + 1) * (rz + 1)) || 1;
    vertex[At.NORMAL] = nx; vertex[At.NORMAL + 1] = ny; vertex[At.NORMAL + 2] = nz;
    vertex[At.REFLECTION] = rx; vertex[At.REFLECTION + 1] = ry; vertex[At.REFLECTION + 2] = rz;
    vertex[At.SPHERE] = rx / sphere + 0.5; vertex[At.SPHERE + 1] = ry / sphere + 0.5; vertex[At.SPHERE + 2] = rz / sphere + 0.5;
}

/** What the fixed functions make of the coordinates of assembled vertices, whose positions are still in object
 *  space when a unit generates coordinates. A vertex has no place for q, so it divides here. */
export function transformTextureCoordinates(ctx: OpenGLContext, buffer: Float32Array, base: number, count: number): void {
    for (let unit = 0; unit < VERTEX_UNITS; unit++) {
        if (!ctx.textureUnits[unit].enabled) continue;
        const stack = ctx.textureStacks[unit], matrix = stack.stack[stack.top], generation = ctx.textureGeneration[unit];
        const isPlain = isIdentity(matrix);
        if (!isPlain || generation.enabled) transformUnit(ctx, generation, isPlain ? null : matrix, buffer, base, count, VERTEX_COORDINATES + unit * 2);
    }
}

function transformUnit(
    { modelviewStack }: OpenGLContext, { enabled, coordinates }: GLTextureGeneration, matrix: Float32Array | null,
    buffer: Float32Array, base: number, count: number, slot: number,
): void {
    const modelview = modelviewStack.stack[modelviewStack.top];
    const [s0, t0, r0, q0] = coordinates.map(sourceOf);
    const mirrors = [s0, t0, r0, q0].some(({ at }, k) => (enabled >> k & 1) !== 0 && at >= At.NORMAL);
    if (mirrors) prepareNormalMatrix(modelview, normalMatrix);
    for (let v = 0, at = base; v < count; v++, at += VERT_FLOATS) {
        let s = buffer[at + slot], t = buffer[at + slot + 1], r = 0, q = 1;
        if (enabled) {
            placeVertex(modelview, buffer, at);
            if (mirrors) mirrorVertex(buffer, at);
            if (enabled & 1) s = generated(s0);
            if (enabled & 2) t = generated(t0);
            if (enabled & 4) r = generated(r0);
            if (enabled & 8) q = generated(q0);
        }
        if (matrix) {
            const x = s, y = t, w = q;
            s = matrix[0] * x + matrix[4] * y + matrix[8] * r + matrix[12] * w;
            t = matrix[1] * x + matrix[5] * y + matrix[9] * r + matrix[13] * w;
            q = matrix[3] * x + matrix[7] * y + matrix[11] * r + matrix[15] * w;
        }
        buffer[at + slot] = q ? s / q : s;
        buffer[at + slot + 1] = q ? t / q : t;
    }
}
