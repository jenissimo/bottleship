/**
 * Pixels in buffer objects (GL_ARB_pixel_buffer_object): while a buffer is bound for them, the pointer of a call is an
 * offset into it. The storage of a buffer is guest memory, so the call stays the same and only gets another address.
 */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Logger, LogCategory } from "../../core/logger";
import { bitImageBytes } from "./bitmap";
import { everyVertexArray, heldBuffers, wrote } from "./buffers";
import { NO_SLICES, numberSize, packSlices, packStore, pixelError, sliceLayout, unpackSlices, unpackStore } from "./client-pixels";
import { GL_BITMAP, GL_INVALID_OPERATION } from "./constants";
import { boundTextureStorageId, type OpenGLContext } from "./context";
import { GL_PIXEL_MAP_I_TO_I } from "./kept-state";
import { IMAGES, isProxyImage } from "./list-recorder";
import { BUFFER_TARGETS, fail, PIXEL_PACK_BUFFER_SLOT, PIXEL_UNPACK_BUFFER_SLOT, type GLBuffer } from "./objects";
import { isBlocks, texelBytes } from "./texel-layout";
import { imageTargetOf, sidesOf, TextureTarget, type GLTextureImage } from "./texture-object";

type Args = readonly number[];
type Call = (...args: Parameters<ThunkImplementation>) => number | Promise<number>;
/** What a call touches from its pointer on, and what the offset has to be a multiple of. */
interface Extent { readonly bytes: number; readonly unit: number }
interface PixelCall {
    /** Where the pointer is among the arguments. */
    readonly pointer: number;
    /** Null for a call without pixels, or with an error of its own. */
    readonly extent: (ctx: OpenGLContext, args: Args) => Extent | null;
}

/** `depth` is there for a volume only. */
function pixels(ctx: OpenGLContext, format: number, type: number, width: number, height: number, packs: boolean, depth?: number): Extent | null {
    if (width <= 0 || height <= 0 || depth! <= 0) return null;
    if (type === GL_BITMAP) return { bytes: bitImageBytes(ctx, width, height * (depth ?? 1), packs), unit: 1 };
    if (pixelError(ctx, format, type)) return null;
    const slices = depth === undefined ? NO_SLICES : packs ? packSlices(ctx) : unpackSlices(ctx);
    return { bytes: sliceLayout(width, height, depth ?? 1, format, type, packs ? packStore(ctx) : unpackStore(ctx), slices).end, unit: numberSize(type) };
}

function boundImage(ctx: OpenGLContext, target: number, level: number): GLTextureImage | null {
    const named = imageTargetOf(target);
    if (!named) return null;
    const texture = ctx.textures.get(boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit], named.target));
    return texture?.images[level * sidesOf(named.target) + named.side] ?? null;
}

const numbers = (count: number, unit: number): Extent | null => count > 0 ? { bytes: count * unit, unit } : null;
/** glPixelMap and glGetPixelMap, by the suffix of the type. */
const forMaps = (prefix: string, call: (unit: number) => PixelCall): Record<string, PixelCall> =>
    Object.fromEntries(Object.entries({ f: 4, ui: 4, us: 2 }).map(([suffix, unit]) => [`${prefix}${suffix}v`, call(unit)]));

const UNPACKING: Readonly<Record<string, PixelCall>> = {
    ...Object.fromEntries(Object.entries(IMAGES).map(([name, [pointer, format, type, width, height, depth]]): [string, PixelCall] => [name, {
        pointer, extent: (ctx, args) => pixels(ctx, args[format] >>> 0, args[type] >>> 0, args[width] | 0, args[height] ?? 1, false, args[depth]),
    }])),
    glCompressedTexImage2D: { pointer: 7, extent: (_, args) => numbers(args[6] | 0, 1) },
    glCompressedTexSubImage2D: { pointer: 8, extent: (_, args) => numbers(args[7] | 0, 1) },
    glBitmap: { pointer: 6, extent: (ctx, args) => pixels(ctx, 0, GL_BITMAP, args[0] | 0, args[1] | 0, false) },
    glPolygonStipple: { pointer: 0, extent: ctx => pixels(ctx, 0, GL_BITMAP, 32, 32, false) },
    ...forMaps("glPixelMap", unit => ({ pointer: 2, extent: (_, args) => numbers(args[1] | 0, unit) })),
};

const PACKING: Readonly<Record<string, PixelCall>> = {
    glReadPixels: { pointer: 6, extent: (ctx, args) => pixels(ctx, args[4] >>> 0, args[5] >>> 0, args[2] | 0, args[3] | 0, true) },
    glGetTexImage: {
        pointer: 4,
        extent(ctx, args) {
            const image = boundImage(ctx, args[0] >>> 0, args[1] | 0);
            return image && pixels(ctx, args[2] >>> 0, args[3] >>> 0, image.width, image.height, true, imageTargetOf(args[0] >>> 0)!.target === TextureTarget.D3 ? image.depth : undefined);
        },
    },
    glGetCompressedTexImage: {
        pointer: 2,
        extent(ctx, args) {
            const image = boundImage(ctx, args[0] >>> 0, args[1] | 0);
            return image && isBlocks(image.layout) ? numbers(texelBytes(image.layout, image.width, image.height), 1) : null;
        },
    },
    glGetPolygonStipple: { pointer: 0, extent: ctx => pixels(ctx, 0, GL_BITMAP, 32, 32, true) },
    ...forMaps("glGetPixelMap", unit => ({ pointer: 1, extent: (ctx, args) => numbers(ctx.pixelMaps[args[0] - GL_PIXEL_MAP_I_TO_I]?.length ?? 0, unit) })),
};

/** Whether a draw could read the buffer without another call that names it first. */
function isHeld({ objects }: OpenGLContext, buffer: GLBuffer): boolean {
    const { boundBuffers, uniformBuffers, clientAttributes: { depth, records } } = objects;
    return boundBuffers.some((bound, slot) => bound === buffer && slot !== PIXEL_PACK_BUFFER_SLOT && slot !== PIXEL_UNPACK_BUFFER_SLOT)
        || uniformBuffers.some(binding => binding.buffer === buffer)
        || everyVertexArray(objects).some(vertexArray => heldBuffers(vertexArray).includes(buffer))
        || records.some(({ arrayBuffer }, i) => i < depth && arrayBuffer === buffer);
}

const DRAWS = [
    "glArrayElement", "glDrawArrays", "glDrawElements", "glDrawRangeElements", "glDrawElementsBaseVertex", "glDrawRangeElementsBaseVertex", "glMultiDrawArrays",
    "glMultiDrawElements", "glMultiDrawElementsBaseVertex", "glDrawArraysInstanced", "glDrawElementsInstanced", "glDrawElementsInstancedBaseVertex",
];

type Touched = (ctx: OpenGLContext, args: Args) => readonly (GLBuffer | null | undefined)[];
const atTarget = ({ objects }: OpenGLContext, target: number): GLBuffer | null | undefined => objects.boundBuffers[BUFFER_TARGETS.indexOf(target >>> 0)];
const everyLanding: Touched = ({ objects }) => [...objects.landing.keys()];
const heldLanding: Touched = (ctx, args) => everyLanding(ctx, args).filter(buffer => buffer && isHeld(ctx, buffer));
const byTarget: Touched = (ctx, args) => [atTarget(ctx, args[0])];
/** Buffers whose contents a call reads or changes, which it frees, or which it hands to the draws. */
const TOUCHING: Readonly<Record<string, Touched>> = {
    glBufferData: byTarget, glBufferSubData: byTarget, glGetBufferSubData: byTarget, glMapBuffer: byTarget, glMapBufferRange: byTarget,
    glCopyBufferSubData: (ctx, args) => [atTarget(ctx, args[0]), atTarget(ctx, args[1])],
    glBindBuffer: ({ objects }, args) => {
        const slot = BUFFER_TARGETS.indexOf(args[0] >>> 0);
        return slot === PIXEL_PACK_BUFFER_SLOT || slot === PIXEL_UNPACK_BUFFER_SLOT ? [] : [objects.buffers.get(args[1] >>> 0)];
    },
    glBindBufferBase: ({ objects }, args) => [objects.buffers.get(args[2] >>> 0)],
    glBindBufferRange: ({ objects }, args) => [objects.buffers.get(args[2] >>> 0)],
    glDeleteBuffers: everyLanding, wglDeleteContext: everyLanding,
    // A buffer that the ring bound: glBindBuffer did not wait there.
    ...Object.fromEntries(DRAWS.map(name => [name, heldLanding])),
};

/** The pixel functions with their buffers, and the functions that have to wait for pixels on their way into one. */
export function withPixelBuffers(ctx: OpenGLContext, exports: Readonly<Record<string, ThunkImplementation>>): Record<string, ThunkImplementation> {
    const result: Record<string, Call> = {}, calls = exports as Readonly<Record<string, Call>>;

    const wrap = (name: string, { pointer, extent }: PixelCall, packs: boolean): void => {
        const call = calls[name], slot = packs ? PIXEL_PACK_BUFFER_SLOT : PIXEL_UNPACK_BUFFER_SLOT;
        result[name] = (sysCtx, mem, args) => {
            const { boundBuffers, landing } = ctx.objects, buffer = boundBuffers[slot];
            // The commands of a display list have their pixels with them.
            if (!buffer || ctx.replayingList || isProxyImage(name, args)) return call(sysCtx, mem, args);
            const run = (): number | Promise<number> => {
                const offset = args[pointer] >>> 0, { bytes, unit } = extent(ctx, args) ?? { bytes: 0, unit: 1 };
                if (bytes && (buffer.mapAccess || offset % unit || offset + bytes > buffer.size)) return fail(ctx, GL_INVALID_OPERATION);
                const moved = [...args];
                moved[pointer] = buffer.address + offset;
                const answer = call(sysCtx, mem, moved);
                if (!packs) return answer;
                if (typeof answer === "number") {
                    wrote(buffer, offset, bytes);
                    return answer;
                }
                // The program goes on until it looks at the buffer: that is what it takes one for.
                const landed = answer.catch(error => Logger.warn(LogCategory.SYSTEM, `${name} into a buffer: ${String(error)}`)).then(() => {
                    landing.delete(buffer);
                    wrote(buffer, offset, bytes);
                    return 0;
                });
                landing.set(buffer, landed);
                return isHeld(ctx, buffer) ? landed : 0;
            };
            return landing.get(buffer)?.then(run) ?? run();
        };
    };
    for (const [name, call] of Object.entries(UNPACKING)) wrap(name, call, false);
    for (const [name, call] of Object.entries(PACKING)) wrap(name, call, true);

    for (const [name, touched] of Object.entries(TOUCHING)) {
        const call = calls[name];
        result[name] = (sysCtx, mem, args) => {
            const { landing } = ctx.objects;
            const waits = landing.size ? touched(ctx, args).flatMap(buffer => (buffer && landing.get(buffer)) ?? []) : null;
            return waits?.length ? Promise.all(waits).then(() => call(sysCtx, mem, args)) : call(sysCtx, mem, args);
        };
    }
    return result;
}
