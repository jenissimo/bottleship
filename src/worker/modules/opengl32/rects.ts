/** glRect*: a polygon of four corners in the plane z = 0. */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { f32ToBits } from "./by-value";
import { elemSize, guestViews } from "./client-arrays";
import { GL_INVALID_OPERATION, GL_POLYGON } from "./constants";
import type { OpenGLContext } from "./context";
import { fail } from "./objects";
import { argument, component, SUFFIX_TYPES } from "./vertex-arrays";

/** `primitives` has glBegin, glVertex2f and glEnd that draw at once: a list keeps the glRect itself. */
export function createRectExports(ctx: OpenGLContext, primitives: Readonly<Record<string, ThunkImplementation>>): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};
    for (const suffix of ["s", "i", "f", "d"] as const) {
        const type = SUFFIX_TYPES[suffix], size = elemSize(type);
        const draw = (sysCtx: Parameters<ThunkImplementation>[0], mem: Uint8Array, x1: number, y1: number, x2: number, y2: number): number => {
            if (ctx.immediateMode) return fail(ctx, GL_INVALID_OPERATION);
            const [left, bottom, right, top] = [x1, y1, x2, y2].map(f32ToBits);
            primitives.glBegin(sysCtx, mem, [GL_POLYGON]);
            for (const corner of [[left, bottom], [right, bottom], [right, top], [left, top]]) primitives.glVertex2f(sysCtx, mem, corner);
            primitives.glEnd(sysCtx, mem, []);
            return 0;
        };
        exports[`glRect${suffix}`] = (sysCtx, mem, args) =>
            draw(sysCtx, mem, argument(args, 0, 0, type), argument(args, 0, 1, type), argument(args, 0, 2, type), argument(args, 0, 3, type));
        exports[`glRect${suffix}v`] = (sysCtx, mem, args) => {
            const { dv } = guestViews(ctx), first = args[0] >>> 0, second = args[1] >>> 0;
            return draw(sysCtx, mem, component(dv, first, type), component(dv, first + size, type), component(dv, second, type), component(dv, second + size, type));
        };
    }
    return exports;
}
