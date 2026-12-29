/** Secondary colour and fog coordinate of OpenGL 1.4: values without an array, and the arrays. */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { pointAt } from "./arrays";
import { elemSize, guestViews, normScale } from "./client-arrays";
import { GL_BYTE, GL_DOUBLE, GL_FLOAT, GL_HALF_FLOAT, GL_INT, GL_INVALID_ENUM, GL_INVALID_VALUE, GL_SHORT, GL_UNSIGNED_BYTE, GL_UNSIGNED_INT, GL_UNSIGNED_SHORT } from "./constants";
import type { GLArrayPointer, OpenGLContext } from "./context";
import { fail } from "./objects";
import { argument, component, SUFFIX_TYPES } from "./vertex-arrays";

const COLOR_TYPES: readonly number[] = [
    GL_BYTE, GL_UNSIGNED_BYTE, GL_SHORT, GL_UNSIGNED_SHORT, GL_INT, GL_UNSIGNED_INT, GL_FLOAT, GL_DOUBLE, GL_HALF_FLOAT,
];
const FOG_TYPES: readonly number[] = [GL_FLOAT, GL_DOUBLE, GL_HALF_FLOAT];

export function createSecondaryAttributeExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};
    for (const [suffix, type] of Object.entries(SUFFIX_TYPES)) {
        const scale = normScale(type), size = elemSize(type);
        exports[`glSecondaryColor3${suffix}`] = (_c, _m, args) => {
            for (let k = 0; k < 3; k++) ctx.currentSecondaryColor[k] = argument(args, 0, k, type) * scale;
            return 0;
        };
        exports[`glSecondaryColor3${suffix}v`] = (_c, _m, args) => {
            const { dv } = guestViews(ctx);
            for (let k = 0; k < 3; k++) ctx.currentSecondaryColor[k] = component(dv, (args[0] >>> 0) + k * size, type) * scale;
            return 0;
        };
        if (type !== GL_FLOAT && type !== GL_DOUBLE) continue;
        exports[`glFogCoord${suffix}`] = (_c, _m, args) => {
            ctx.currentFogCoord = argument(args, 0, 0, type);
            return 0;
        };
        exports[`glFogCoord${suffix}v`] = (_c, _m, args) => {
            ctx.currentFogCoord = component(guestViews(ctx).dv, args[0] >>> 0, type);
            return 0;
        };
    }

    const point = (array: GLArrayPointer, types: readonly number[], type: number, stride: number, pointer: number): number => {
        if (!types.includes(type)) return fail(ctx, GL_INVALID_ENUM);
        if (stride < 0) return fail(ctx, GL_INVALID_VALUE);
        array.type = type;
        array.stride = stride;
        pointAt(ctx, array, pointer);
        return 0;
    };
    exports["glSecondaryColorPointer"] = (_c, _m, args) => args[0] !== 3 ? fail(ctx, GL_INVALID_VALUE)
        : point(ctx.objects.vertexArray.fixed.secondaryColor, COLOR_TYPES, args[1] >>> 0, args[2] | 0, args[3] >>> 0);
    exports["glFogCoordPointer"] = (_c, _m, args) => point(ctx.objects.vertexArray.fixed.fogCoord, FOG_TYPES, args[0] >>> 0, args[1] | 0, args[2] >>> 0);
    return exports;
}