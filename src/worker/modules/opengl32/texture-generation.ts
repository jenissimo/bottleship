/** glTexGen* and its queries. */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { bitsToF32, bitsToF64 } from "./by-value";
import { guestViews } from "./client-arrays";
import {
    GL_EYE_LINEAR, GL_EYE_PLANE, GL_INVALID_ENUM, GL_NORMAL_MAP, GL_OBJECT_LINEAR, GL_OBJECT_PLANE, GL_Q, GL_R, GL_REFLECTION_MAP, GL_S,
    GL_SPHERE_MAP, GL_T, GL_TEXTURE_GEN_MODE,
} from "./constants";
import type { GLTexGenState, OpenGLContext } from "./context";
import { planeToEyeSpace } from "./matrix";
import { fail } from "./objects";

/** @transient(constant) */
const MODES: ReadonlySet<number> = new Set([GL_OBJECT_LINEAR, GL_EYE_LINEAR, GL_SPHERE_MAP, GL_NORMAL_MAP, GL_REFLECTION_MAP]);

/** By suffix: the argument by value, the bytes of a value in memory, and how to read and write one. */
const TYPES: readonly (readonly [string, (args: number[]) => number, number, (view: DataView, at: number) => number, (view: DataView, at: number, value: number) => void])[] = [
    ["i", args => args[2] >>> 0, 4, (view, at) => view.getInt32(at, true), (view, at, value) => view.setInt32(at, value, true)],
    ["f", args => bitsToF32(args[2]), 4, (view, at) => view.getFloat32(at, true), (view, at, value) => view.setFloat32(at, value, true)],
    ["d", args => bitsToF64(args[2], args[3]), 8, (view, at) => view.getFloat64(at, true), (view, at, value) => view.setFloat64(at, value, true)],
];

/** @transient(plane of one call) */
const plane = new Float64Array(4);

export function createTextureGenerationExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};
    const stateOf = (coordinate: number): GLTexGenState | null => {
        switch (coordinate) {
            case GL_S: return ctx.texGenS;
            case GL_T: return ctx.texGenT;
            case GL_R: return ctx.texGenR;
            case GL_Q: return ctx.texGenQ;
            default: return null;
        }
    };
    const setMode = (state: GLTexGenState, mode: number): number => {
        if (!MODES.has(mode)) return fail(ctx, GL_INVALID_ENUM);
        state.mode = mode;
        return 0;
    };

    for (const [suffix, byValue, size, read, write] of TYPES) {
        exports[`glTexGen${suffix}`] = (_c, _m, args) => {
            const state = stateOf(args[0] >>> 0);
            return state && args[1] >>> 0 === GL_TEXTURE_GEN_MODE ? setMode(state, byValue(args)) : fail(ctx, GL_INVALID_ENUM);
        };
        exports[`glTexGen${suffix}v`] = (_c, _m, args) => {
            const state = stateOf(args[0] >>> 0), pname = args[1] >>> 0, address = args[2] >>> 0, { dv } = guestViews(ctx);
            if (state && pname === GL_TEXTURE_GEN_MODE) return setMode(state, read(dv, address));
            if (!state || (pname !== GL_OBJECT_PLANE && pname !== GL_EYE_PLANE)) return fail(ctx, GL_INVALID_ENUM);
            for (let i = 0; i < 4; i++) plane[i] = read(dv, address + i * size);
            if (pname === GL_OBJECT_PLANE) state.objectPlane.set(plane);
            else if (planeToEyeSpace(ctx, plane)) state.eyePlane.set(plane);
            return 0;
        };
        exports[`glGetTexGen${suffix}v`] = (_c, _m, args) => {
            const state = stateOf(args[0] >>> 0), pname = args[1] >>> 0, address = args[2] >>> 0, { dv } = guestViews(ctx);
            const values = !state ? null : pname === GL_TEXTURE_GEN_MODE ? [state.mode]
                : pname === GL_OBJECT_PLANE ? state.objectPlane : pname === GL_EYE_PLANE ? state.eyePlane : null;
            if (!values) return fail(ctx, GL_INVALID_ENUM);
            for (let i = 0; i < values.length; i++) write(dv, address + i * size, values[i]);
            return 0;
        };
    }
    return exports;
}
