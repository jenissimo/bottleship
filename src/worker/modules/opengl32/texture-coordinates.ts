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
/** One vertex: its place in object space and in eye space, the direction from the eye, and the normal there.
 *  @transient(written before every read) */
const vertex = new Float64Array(14);
const enum At { OBJECT = 0, EYE = 4, DIRECTION = 8, NORMAL = 11 }

function normalize(at: At): void {
    const length = Math.hypot(vertex[at], vertex[at + 1], vertex[at + 2]) || 1;
    for (let i = 0; i < 3; i++) vertex[at + i] /= length;
}

function eyeVertex(modelview: Float32Array, buffer: Float32Array, at: number): void {
    const x = buffer[at], y = buffer[at + 1], z = buffer[at + 2], w = buffer[at + 3];
    for (let i = 0; i < 4; i++) {
        vertex[At.OBJECT + i] = buffer[at + i];
        vertex[At.EYE + i] = modelview[i] * x + modelview[4 + i] * y + modelview[8 + i] * z + modelview[12 + i] * w;
    }
    const nx = buffer[at + 8], ny = buffer[at + 9], nz = buffer[at + 10];
    for (let i = 0; i < 3; i++) {
        vertex[At.DIRECTION + i] = vertex[At.EYE + i];
        vertex[At.NORMAL + i] = normalMatrix[i] * nx + normalMatrix[3 + i] * ny + normalMatrix[6 + i] * nz;
    }
    normalize(At.DIRECTION);
    normalize(At.NORMAL);
}

const planeValue = (coefficients: Float32Array, at: At): number =>
    coefficients[0] * vertex[at] + coefficients[1] * vertex[at + 1] + coefficients[2] * vertex[at + 2] + coefficients[3] * vertex[at + 3];

/** Component `k` of the direction from the eye, mirrored at the surface. */
const reflected = (k: number): number => vertex[At.DIRECTION + k] - 2 * vertex[At.NORMAL + k]
    * (vertex[At.DIRECTION] * vertex[At.NORMAL] + vertex[At.DIRECTION + 1] * vertex[At.NORMAL + 1] + vertex[At.DIRECTION + 2] * vertex[At.NORMAL + 2]);

function generated({ mode, objectPlane, eyePlane }: GLTexGenState, coordinate: number): number {
    switch (mode) {
        case GL_OBJECT_LINEAR: return planeValue(objectPlane, At.OBJECT);
        case GL_EYE_LINEAR: return planeValue(eyePlane, At.EYE);
        case GL_SPHERE_MAP: return reflected(coordinate) / (2 * Math.hypot(reflected(0), reflected(1), reflected(2) + 1) || 1) + 0.5;
        case GL_REFLECTION_MAP: return reflected(coordinate);
        case GL_NORMAL_MAP: return vertex[At.NORMAL + coordinate];
        default: return 0;
    }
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
    if (enabled) prepareNormalMatrix(modelview, normalMatrix);
    for (let v = 0, at = base; v < count; v++, at += VERT_FLOATS) {
        let s = buffer[at + slot], t = buffer[at + slot + 1], r = 0, q = 1;
        if (enabled) {
            eyeVertex(modelview, buffer, at);
            if (enabled & 1) s = generated(coordinates[0], 0);
            if (enabled & 2) t = generated(coordinates[1], 1);
            if (enabled & 4) r = generated(coordinates[2], 2);
            if (enabled & 8) q = generated(coordinates[3], 3);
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
