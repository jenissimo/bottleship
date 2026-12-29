/** glRasterPos*: a vertex whose place in the window and whose colours the next bitmaps and images take. */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { elemSize, guestViews } from "./client-arrays";
import { GL_INVALID_OPERATION, GL_LIGHTING, GL_POINTS, GL_SELECT } from "./constants";
import { VERT_FLOATS, VERT_SECONDARY_COLOR, type OpenGLContext } from "./context";
import { applyLightingFlat } from "./lighting";
import { fail } from "./objects";
import { insideUserClipPlanes, selectionDepth } from "./selection";
import { argument, component, SUFFIX_TYPES } from "./vertex-arrays";

/** The vertex in eye space and in clip space.
 *  @transient(written before every read) */
const eye = new Float64Array(4), clip = new Float64Array(4);
/** @transient(one vertex for the lighting, written before every read) */
const vertex = new Float32Array(VERT_FLOATS);

function transform(out: Float64Array, m: Float32Array, x: number, y: number, z: number, w: number): void {
    for (let i = 0; i < 4; i++) out[i] = m[i] * x + m[4 + i] * y + m[8 + i] * z + m[12 + i] * w;
}

function takeColors(ctx: OpenGLContext, x: number, y: number, z: number, w: number): void {
    const { rasterColor, rasterSecondaryColor, currentColor, currentSecondaryColor } = ctx;
    if (!ctx.enableFlags.has(GL_LIGHTING)) {
        rasterColor.set(currentColor);
        rasterSecondaryColor.set(currentSecondaryColor);
        return;
    }
    vertex[0] = x;
    vertex[1] = y;
    vertex[2] = z;
    vertex[3] = w;
    vertex.set(currentColor, 4);
    vertex.set(ctx.currentNormal, 8);
    applyLightingFlat(ctx, vertex, 0, 1, GL_POINTS);
    for (let i = 0; i < 4; i++) rasterColor[i] = vertex[4 + i];
    for (let i = 0; i < 3; i++) rasterSecondaryColor[i] = vertex[VERT_SECONDARY_COLOR + i];
}

/** A position that is clipped away only loses its validity. */
function setRasterPosition(ctx: OpenGLContext, x: number, y: number, z: number, w: number): number {
    if (ctx.immediateMode) return fail(ctx, GL_INVALID_OPERATION);
    const { modelviewStack, projectionStack } = ctx;
    transform(eye, modelviewStack.stack[modelviewStack.top], x, y, z, w);
    transform(clip, projectionStack.stack[projectionStack.top], eye[0], eye[1], eye[2], eye[3]);
    const [cx, cy, cz, cw] = clip;
    ctx.rasterPosValid = cw > 0 && Math.abs(cx) <= cw && Math.abs(cy) <= cw && Math.abs(cz) <= cw && insideUserClipPlanes(ctx, eye[0], eye[1], eye[2], eye[3]);
    if (!ctx.rasterPosValid) return 0;
    ctx.rasterPosX = ctx.viewportX + (cx / cw + 1) * 0.5 * ctx.viewportW;
    ctx.rasterPosY = ctx.viewportY + (cy / cw + 1) * 0.5 * ctx.viewportH;
    ctx.rasterPosZ = ctx.depthRangeNear + (cz / cw + 1) * 0.5 * (ctx.depthRangeFar - ctx.depthRangeNear);
    ctx.rasterPosW = cw;
    ctx.rasterDistance = Math.abs(eye[2]);
    ctx.rasterIndex = ctx.currentIndex;
    takeColors(ctx, x, y, z, w);
    for (let i = 0; i < ctx.rasterTexCoord.length; i++) ctx.rasterTexCoord[i].set(ctx.currentTexCoord[i]);
    if (ctx.renderMode === GL_SELECT) selectionDepth(ctx, ctx.rasterPosZ);
    return 0;
}

export function createRasterPositionExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};
    for (const suffix of ["s", "i", "f", "d"] as const) for (const count of [2, 3, 4]) {
        const type = SUFFIX_TYPES[suffix], size = elemSize(type);
        exports[`glRasterPos${count}${suffix}`] = (_c, _m, args) => setRasterPosition(ctx, argument(args, 0, 0, type), argument(args, 0, 1, type),
            count > 2 ? argument(args, 0, 2, type) : 0, count > 3 ? argument(args, 0, 3, type) : 1);
        exports[`glRasterPos${count}${suffix}v`] = (_c, _m, args) => {
            const { dv } = guestViews(ctx), at = args[0] >>> 0;
            return setRasterPosition(ctx, component(dv, at, type), component(dv, at + size, type),
                count > 2 ? component(dv, at + 2 * size, type) : 0, count > 3 ? component(dv, at + 3 * size, type) : 1);
        };
    }
    return exports;
}
