/** glGetLight* and glGetMaterial*. */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { guestViews } from "./client-arrays";
import {
    GL_AMBIENT, GL_BACK, GL_CONSTANT_ATTENUATION, GL_DIFFUSE, GL_EMISSION, GL_FRONT, GL_INVALID_ENUM, GL_LIGHT0, GL_LINEAR_ATTENUATION, GL_POSITION,
    GL_QUADRATIC_ATTENUATION, GL_SHININESS, GL_SPECULAR, GL_SPOT_CUTOFF, GL_SPOT_DIRECTION, GL_SPOT_EXPONENT,
} from "./constants";
import type { OpenGLContext } from "./context";
import { fail } from "./objects";

const GL_COLOR_INDEXES = 0x1603;

function lightValue({ lights }: OpenGLContext, name: number, pname: number): number | Float32Array | null {
    const light = lights[name - GL_LIGHT0];
    if (!light) return null;
    switch (pname) {
        case GL_AMBIENT: return light.ambient;
        case GL_DIFFUSE: return light.diffuse;
        case GL_SPECULAR: return light.specular;
        case GL_POSITION: return light.position;
        case GL_SPOT_DIRECTION: return light.spotDirection;
        case GL_SPOT_EXPONENT: return light.spotExponent;
        case GL_SPOT_CUTOFF: return light.spotCutoff;
        case GL_CONSTANT_ATTENUATION: return light.constantAttenuation;
        case GL_LINEAR_ATTENUATION: return light.linearAttenuation;
        case GL_QUADRATIC_ATTENUATION: return light.quadraticAttenuation;
        default: return null;
    }
}

function materialValue(ctx: OpenGLContext, face: number, pname: number): number | Float32Array | null {
    if (face !== GL_FRONT && face !== GL_BACK) return null;
    const front = face === GL_FRONT;
    switch (pname) {
        case GL_AMBIENT: return front ? ctx.materialFrontAmbient : ctx.materialBackAmbient;
        case GL_DIFFUSE: return front ? ctx.materialFrontDiffuse : ctx.materialBackDiffuse;
        case GL_SPECULAR: return front ? ctx.materialFrontSpecular : ctx.materialBackSpecular;
        case GL_EMISSION: return front ? ctx.materialFrontEmission : ctx.materialBackEmission;
        case GL_SHININESS: return front ? ctx.materialFrontShininess : ctx.materialBackShininess;
        case GL_COLOR_INDEXES: return front ? ctx.materialFrontIndexes : ctx.materialBackIndexes;
        default: return null;
    }
}

const isColor = (pname: number): boolean => pname === GL_AMBIENT || pname === GL_DIFFUSE || pname === GL_SPECULAR || pname === GL_EMISSION;

export function createLightingQueryExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    /** Integers of colours take the whole range, other values are rounded. */
    const query = (valueOf: typeof lightValue, integer: boolean): ThunkImplementation => (_c, _m, args) => {
        const pname = args[1] >>> 0, address = args[2] >>> 0, value = valueOf(ctx, args[0] >>> 0, pname), { dv } = guestViews(ctx);
        if (value === null) return fail(ctx, GL_INVALID_ENUM);
        if (!address) return 0;
        const values = typeof value === "number" ? [value] : value, scale = isColor(pname) ? 0x7FFFFFFF : 1;
        for (let i = 0; i < values.length; i++) {
            if (integer) dv.setInt32(address + i * 4, Math.max(-0x80000000, Math.min(0x7FFFFFFF, Math.round(values[i] * scale))), true);
            else dv.setFloat32(address + i * 4, values[i], true);
        }
        return 0;
    };
    return {
        glGetLightfv: query(lightValue, false), glGetLightiv: query(lightValue, true),
        glGetMaterialfv: query(materialValue, false), glGetMaterialiv: query(materialValue, true),
    };
}
