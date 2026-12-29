import { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { textureCoordinatesOf, textureUnitsOf } from "./capabilities";
import { OpenGLContext } from "./context";
import { GL_TEXTURE0 } from "./constants";
import { guestViews } from "./client-arrays";
import { bitsToF32, bitsToF64 } from "./by-value";

export function createMultitextureExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    exports['glActiveTexture'] = (_c, _m, args): number => {
        const unit = (args[0] >>> 0) - GL_TEXTURE0;
        if (unit >= 0 && unit < textureUnitsOf(ctx.offer)) ctx.activeTextureUnit = unit;
        return 0;
    };

    exports['glClientActiveTexture'] = (_c, _m, args): number => {
        const unit = (args[0] >>> 0) - GL_TEXTURE0;
        if (unit >= 0 && unit < textureCoordinatesOf(ctx.offer)) ctx.clientActiveTextureUnit = unit;
        return 0;
    };

    // ARB aliases
    exports['glActiveTextureARB'] = exports['glActiveTexture'];
    exports['glClientActiveTextureARB'] = exports['glClientActiveTexture'];

    const coordinatesOf = (target: number): Float32Array | null => {
        const unit = (target >>> 0) - GL_TEXTURE0;
        return unit >= 0 && unit < textureCoordinatesOf(ctx.offer) ? ctx.currentTexCoord[unit] : null;
    };
    const set = (target: number, s: number, t: number, r: number, q: number): number => {
        const coordinates = coordinatesOf(target);
        if (coordinates) {
            coordinates[0] = s; coordinates[1] = t; coordinates[2] = r; coordinates[3] = q;
        }
        return 0;
    };
    // `before` is how many other arguments there are in front of the first component.
    type Component = (args: readonly number[], before: number, component: number) => number;
    const forms: [suffix: string, size: number, value: Component, read: (view: DataView, at: number) => number][] = [
        ["f", 4, (args, before, k) => bitsToF32(args[before + k]), (view, at) => view.getFloat32(at, true)],
        ["d", 8, (args, before, k) => bitsToF64(args[before + 2 * k], args[before + 2 * k + 1]), (view, at) => view.getFloat64(at, true)],
        ["i", 4, (args, before, k) => args[before + k] | 0, (view, at) => view.getInt32(at, true)],
        ["s", 2, (args, before, k) => (args[before + k] << 16) >> 16, (view, at) => view.getInt16(at, true)],
    ];
    for (const [suffix, size, value, read] of forms) {
        exports[`glTexCoord1${suffix}`] = (_c, _m, args) => set(GL_TEXTURE0, value(args, 0, 0), 0, 0, 1);
        exports[`glTexCoord2${suffix}`] = (_c, _m, args) => set(GL_TEXTURE0, value(args, 0, 0), value(args, 0, 1), 0, 1);
        exports[`glTexCoord3${suffix}`] = (_c, _m, args) => set(GL_TEXTURE0, value(args, 0, 0), value(args, 0, 1), value(args, 0, 2), 1);
        exports[`glTexCoord4${suffix}`] = (_c, _m, args) => set(GL_TEXTURE0, value(args, 0, 0), value(args, 0, 1), value(args, 0, 2), value(args, 0, 3));
        exports[`glMultiTexCoord1${suffix}`] = (_c, _m, args) => set(args[0], value(args, 1, 0), 0, 0, 1);
        exports[`glMultiTexCoord2${suffix}`] = (_c, _m, args) => set(args[0], value(args, 1, 0), value(args, 1, 1), 0, 1);
        exports[`glMultiTexCoord3${suffix}`] = (_c, _m, args) => set(args[0], value(args, 1, 0), value(args, 1, 1), value(args, 1, 2), 1);
        exports[`glMultiTexCoord4${suffix}`] = (_c, _m, args) => set(args[0], value(args, 1, 0), value(args, 1, 1), value(args, 1, 2), value(args, 1, 3));
        for (let count = 1; count <= 4; count++) {
            const setFrom = (target: number, pointer: number): number => {
                if (!coordinatesOf(target)) return 0;
                const { dv } = guestViews(ctx), at = pointer >>> 0;
                return set(target, read(dv, at), count > 1 ? read(dv, at + size) : 0, count > 2 ? read(dv, at + 2 * size) : 0,
                    count > 3 ? read(dv, at + 3 * size) : 1);
            };
            exports[`glTexCoord${count}${suffix}v`] = (_c, _m, [pointer]) => setFrom(GL_TEXTURE0, pointer);
            exports[`glMultiTexCoord${count}${suffix}v`] = (_c, _m, [target, pointer]) => setFrom(target, pointer);
        }
    }
    for (const name of ["2f", "2fv", "4f", "4fv"]) exports[`glMultiTexCoord${name}ARB`] = exports[`glMultiTexCoord${name}`];
    return exports;
}
