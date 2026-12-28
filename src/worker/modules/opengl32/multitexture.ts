import { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { textureUnitsOf } from "./capabilities";
import { OpenGLContext } from "./context";
import { GL_TEXTURE0 } from "./constants";
import { guestViews } from "./client-arrays";
import { bitsToF32 } from "./immediate";

export function createMultitextureExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    exports['glActiveTexture'] = (_c, _m, args): number => {
        const unit = (args[0] >>> 0) - GL_TEXTURE0;
        if (unit >= 0 && unit < textureUnitsOf(ctx.offer)) ctx.activeTextureUnit = unit;
        return 0;
    };

    exports['glClientActiveTexture'] = (_c, _m, args): number => {
        const unit = (args[0] >>> 0) - GL_TEXTURE0;
        if (unit >= 0 && unit < ctx.texCoordArrays.length) ctx.clientActiveTextureUnit = unit;
        return 0;
    };

    // ARB aliases
    exports['glActiveTextureARB'] = exports['glActiveTexture'];
    exports['glClientActiveTextureARB'] = exports['glClientActiveTexture'];

    const set = (target: number, s: number, t: number, r: number, q: number): number => {
        const coordinates = ctx.currentTexCoord[(target >>> 0) - GL_TEXTURE0];
        if (coordinates) {
            coordinates[0] = s; coordinates[1] = t; coordinates[2] = r; coordinates[3] = q;
        }
        return 0;
    };
    const integer = (arg: number): number => arg | 0;
    const forms: [suffix: string, size: number, value: (arg: number) => number, read: (view: DataView, at: number) => number][] = [
        ["f", 4, bitsToF32, (view, at) => view.getFloat32(at, true)],
        ["d", 8, arg => arg, (view, at) => view.getFloat64(at, true)],
        ["i", 4, integer, (view, at) => view.getInt32(at, true)],
        ["s", 2, arg => (arg << 16) >> 16, (view, at) => view.getInt16(at, true)],
    ];
    for (const [suffix, size, value, read] of forms) {
        exports[`glTexCoord1${suffix}`] = (_c, _m, [s]) => set(GL_TEXTURE0, value(s), 0, 0, 1);
        exports[`glTexCoord2${suffix}`] = (_c, _m, [s, t]) => set(GL_TEXTURE0, value(s), value(t), 0, 1);
        exports[`glTexCoord3${suffix}`] = (_c, _m, [s, t, r]) => set(GL_TEXTURE0, value(s), value(t), value(r), 1);
        exports[`glTexCoord4${suffix}`] = (_c, _m, [s, t, r, q]) => set(GL_TEXTURE0, value(s), value(t), value(r), value(q));
        exports[`glMultiTexCoord1${suffix}`] = (_c, _m, [target, s]) => set(target, value(s), 0, 0, 1);
        exports[`glMultiTexCoord2${suffix}`] = (_c, _m, [target, s, t]) => set(target, value(s), value(t), 0, 1);
        exports[`glMultiTexCoord3${suffix}`] = (_c, _m, [target, s, t, r]) => set(target, value(s), value(t), value(r), 1);
        exports[`glMultiTexCoord4${suffix}`] = (_c, _m, [target, s, t, r, q]) => set(target, value(s), value(t), value(r), value(q));
        for (let count = 1; count <= 4; count++) {
            const setFrom = (target: number, pointer: number): number => {
                if (!ctx.currentTexCoord[(target >>> 0) - GL_TEXTURE0]) return 0;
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
