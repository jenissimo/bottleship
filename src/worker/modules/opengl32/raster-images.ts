/**
 * Pixels at the raster position: glBitmap, glDrawPixels and glCopyPixels. They become triangles in window
 * coordinates, and their fragments go the way of all others, but the viewport does not clip them and the state of
 * polygons does not count.
 */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { readBits } from "./bitmap";
import { bitsToF32 } from "./by-value";
import { canConvert, decodePixels, isIntegerFormat, pixelError, unpackStore } from "./client-pixels";
import {
    GL_CLAMP_TO_EDGE, GL_COLOR_SUM, GL_DEPTH_COMPONENT, GL_FILL, GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_INVALID_VALUE, GL_LIGHTING, GL_NEAREST, GL_RENDER, GL_REPLACE, GL_RGBA,
} from "./constants";
import {
    CF_DEPTH_RANGE_FAR, CF_DEPTH_RANGE_NEAR, CF_ENV_COLOR0, CF_ENV_COLOR1, CF_POLYGON_OFFSET_FACTOR, CF_POLYGON_OFFSET_UNITS, CI_COMBINE0_ALPHA, CI_COMBINE0_RGB, CI_COMBINE1_ALPHA,
    CI_COMBINE1_RGB, CI_COPY_TEX_DST_X, CI_COPY_TEX_DST_Y, CI_COPY_TEX_FORMAT, CI_COPY_TEX_H, CI_COPY_TEX_ID, CI_COPY_TEX_IMAGE, CI_COPY_TEX_REPLACING, CI_COPY_TEX_W, CI_COPY_TEX_X,
    CI_COPY_TEX_Y, CI_FLAGS, CI_POLYGON_MODE, CI_TEXENV0, CI_TEXENV1, CI_TEX_ID0, CI_TEX_ID1, CI_VP_H, CI_VP_W, CI_VP_X, CI_VP_Y, CMD_I32, COMBINER_WORD_DEFAULT, DF_CULL,
    GLDrawCommandType, VERT_FLOATS, VERT_FOG_DIST, VERT_SECONDARY_COLOR, type OpenGLContext,
} from "./context";
import { guestDrawableSize } from "./drawable";
import { arenaReserve, emitFinishedTriangles } from "./immediate";
import { fail } from "./objects";
import { stubWarn } from "./state";
import { createTexture, TextureTarget, type GLTextureObject } from "./texture-object";

const GL_COLOR = 0x1800, GL_DEPTH = 0x1801, GL_STENCIL = 0x1802;

/** Edges of a rectangle: left, bottom, right, top. By the corner of its two triangles, where x and y are. */
const EDGES = 4, CORNERS = 6;
const CORNER_X = [0, 2, 2, 0, 2, 0], CORNER_Y = [1, 1, 3, 1, 3, 3];

/** Writes `count` rectangles, moved by x and y in the window, and returns where their vertices begin. All vertices have what glRasterPos kept. */
function placeRectangles(ctx: OpenGLContext, edges: ArrayLike<number>, count: number, x: number, y: number): number {
    const { rasterColor, rasterSecondaryColor, rasterTexCoord: [first, second], enableFlags } = ctx;
    const { width, height } = guestDrawableSize(ctx.drawableDC);
    const base = arenaReserve(ctx, count * CORNERS), out = ctx.vertArena.data;
    const z = Math.min(1, Math.max(0, ctx.rasterPosZ)) * 2 - 1, sum = enableFlags.has(GL_COLOR_SUM) || enableFlags.has(GL_LIGHTING) ? 1 : 0;
    for (let r = 0, at = base; r < count; r++) for (let corner = 0; corner < CORNERS; corner++, at += VERT_FLOATS) {
        out[at] = (x + edges[r * EDGES + CORNER_X[corner]]) / width * 2 - 1;
        out[at + 1] = (y + edges[r * EDGES + CORNER_Y[corner]]) / height * 2 - 1;
        out[at + 2] = z;
        out[at + 3] = 1;
        for (let i = 0; i < 4; i++) out[at + 4 + i] = rasterColor[i];
        out[at + 9] = out[at + 10] = 0;
        out[at + VERT_FOG_DIST] = ctx.rasterDistance;
        out[at + 11] = first[0]; out[at + 12] = first[1];
        out[at + 13] = second[0]; out[at + 14] = second[1];
        for (let i = 0; i < 3; i++) out[at + VERT_SECONDARY_COLOR + i] = rasterSecondaryColor[i] * sum;
    }
    return base;
}

/** The draw record of such rectangles. Their depth is one of the window, and the viewport is the whole drawable. */
function finishRectangles(ctx: OpenGLContext, I: Int32Array, F: Float32Array, i: number, f: number): void {
    const { width, height } = guestDrawableSize(ctx.drawableDC);
    I[i + CI_FLAGS] &= ~DF_CULL;
    I[i + CI_POLYGON_MODE] = GL_FILL;
    I[i + CI_VP_X] = I[i + CI_VP_Y] = 0;
    I[i + CI_VP_W] = width;
    I[i + CI_VP_H] = height;
    F[f + CF_DEPTH_RANGE_NEAR] = 0;
    F[f + CF_DEPTH_RANGE_FAR] = 1;
    F[f + CF_POLYGON_OFFSET_FACTOR] = F[f + CF_POLYGON_OFFSET_UNITS] = 0;
}

// ---- glBitmap

/** The set bits of a packed image as rectangles: runs in a row, with the same runs of the rows above. */
function rectanglesOf(bits: Uint8Array, width: number, height: number): Float32Array {
    const pitch = Math.ceil(width / 8), edges: number[] = [];
    /** The rectangles that end with the row before, from left to right. */
    let below: number[] = [];
    for (let y = 0; y < height; y++) {
        const row: number[] = [], isSet = (x: number): boolean => (bits[y * pitch + (x >> 3)] & 0x80 >> (x & 7)) !== 0;
        for (let x = 0, b = 0; x < width; x++) {
            if (!isSet(x)) continue;
            const left = x;
            while (x < width && isSet(x)) x++;
            while (b < below.length && edges[below[b]] < left) b++;
            const goesOn = b < below.length && edges[below[b]] === left && edges[below[b] + 2] === x, at = goesOn ? below[b] : edges.length;
            if (goesOn) edges[at + 3] = y + 1;
            else edges.push(left, y, x, y + 1);
            row.push(at);
        }
        below = row;
    }
    return Float32Array.from(edges);
}

/** The rectangles of the images in display lists, by their bits. @transient(made again when they are missing) */
const kept = new WeakMap<Uint8Array, Float32Array>();

/** glBitmap with the bits of a display list, or with null for those at the address in the arguments. */
export function drawBitmap(ctx: OpenGLContext, args: readonly number[], bits: Uint8Array | null): number {
    const width = args[0] | 0, height = args[1] | 0;
    if (ctx.immediateMode) return fail(ctx, GL_INVALID_OPERATION);
    if (width < 0 || height < 0) return fail(ctx, GL_INVALID_VALUE);
    if (!ctx.rasterPosValid) return 0;
    if (ctx.renderMode === GL_RENDER && width && height) {
        let edges = bits ? kept.get(bits) : undefined;
        const image = edges ? null : bits ?? readBits(ctx, args[6] >>> 0, width, height);
        if (image) edges = rectanglesOf(image, width, height);
        if (edges && bits && image) kept.set(bits, edges);
        if (edges?.length) {
            const x = Math.floor(ctx.rasterPosX - bitsToF32(args[2])), y = Math.floor(ctx.rasterPosY - bitsToF32(args[3])), count = edges.length / EDGES;
            emitFinishedTriangles(ctx, placeRectangles(ctx, edges, count, x, y), count * CORNERS, finishRectangles);
        }
    }
    ctx.rasterPosX += bitsToF32(args[4]);
    ctx.rasterPosY += bitsToF32(args[5]);
    return 0;
}

// ---- glDrawPixels, glCopyPixels

/** A name that no program gets, for the texture with the pixels of the last call. */
const IMAGE_TEXTURE = 0x7FFFFF00;
/** The nearest texel of a pixel centre that lies between two of them, in pixels. */
const TIE = 1 / 4096;
/** Keeps the places of one call. @transient(written before every read) */
const imageEdges = new Float32Array(EDGES);

const usesFirstUnit = ({ textureUnits }: OpenGLContext): boolean => (textureUnits[0].enabled & 1 << TextureTarget.D2) !== 0;

/** The image takes the place of the colour in front of all units, so that the first unit goes on as the second. */
function finishImage(ctx: OpenGLContext, I: Int32Array, F: Float32Array, i: number, f: number): void {
    finishRectangles(ctx, I, F, i, f);
    if (usesFirstUnit(ctx)) {
        I[i + CI_TEX_ID1] = I[i + CI_TEX_ID0];
        I[i + CI_TEXENV1] = I[i + CI_TEXENV0];
        I[i + CI_COMBINE1_RGB] = I[i + CI_COMBINE0_RGB];
        I[i + CI_COMBINE1_ALPHA] = I[i + CI_COMBINE0_ALPHA];
        F.copyWithin(f + CF_ENV_COLOR1, f + CF_ENV_COLOR0, f + CF_ENV_COLOR0 + 4);
    }
    I[i + CI_TEX_ID0] = IMAGE_TEXTURE;
    I[i + CI_TEXENV0] = GL_REPLACE;
    I[i + CI_COMBINE0_RGB] = I[i + CI_COMBINE0_ALPHA] = COMBINER_WORD_DEFAULT;
    F.fill(0, f + CF_ENV_COLOR0, f + CF_ENV_COLOR0 + 4);
}

function imageTexture({ textures }: OpenGLContext): GLTextureObject {
    let texture = textures.get(IMAGE_TEXTURE);
    if (!texture) {
        texture = Object.assign(createTexture(IMAGE_TEXTURE, TextureTarget.D2), { wrapS: GL_CLAMP_TO_EDGE, wrapT: GL_CLAMP_TO_EDGE, minFilter: GL_NEAREST, magFilter: GL_NEAREST });
        textures.set(IMAGE_TEXTURE, texture);
    }
    return texture;
}

/** The first pixel whose centre is not before an edge. */
const firstPixel = (edge: number): number => Math.ceil(edge - 0.5);

/** Draws the texture with the pixels: one rectangle over the pixels whose centres the zoomed image covers. */
function drawImage(ctx: OpenGLContext, width: number, height: number): void {
    const { rasterPosX, rasterPosY } = ctx, wide = width * ctx.pixelZoomX, high = height * ctx.pixelZoomY;
    const [x0, x1] = [firstPixel(rasterPosX), firstPixel(rasterPosX + wide)], [y0, y1] = [firstPixel(rasterPosY), firstPixel(rasterPosY + high)];
    if (x0 === x1 || y0 === y1) return;
    imageEdges[0] = Math.min(x0, x1);
    imageEdges[1] = Math.min(y0, y1);
    imageEdges[2] = Math.max(x0, x1);
    imageEdges[3] = Math.max(y0, y1);
    const base = placeRectangles(ctx, imageEdges, 1, 0, 0), out = ctx.vertArena.data, first = usesFirstUnit(ctx);
    for (let corner = 0, at = base; corner < CORNERS; corner++, at += VERT_FLOATS) {
        if (first) {
            out[at + 13] = out[at + 11];
            out[at + 14] = out[at + 12];
        }
        out[at + 11] = (imageEdges[CORNER_X[corner]] - rasterPosX + TIE) / wide;
        out[at + 12] = (imageEdges[CORNER_Y[corner]] - rasterPosY + TIE) / high;
    }
    emitFinishedTriangles(ctx, base, CORNERS, finishImage);
}

/** Copies pixels of the window into the texture, in the order of the draws. */
function copyWindow(ctx: OpenGLContext, x: number, y: number, width: number, height: number): void {
    const texture = imageTexture(ctx), { textureChanges } = ctx.commands, image = texture.images[0];
    if (image?.width === width && image.height === height) textureChanges.leaveToRenderer(texture, 0);
    else textureChanges.setImage(texture, 0, { width, height, internalFormat: GL_RGBA, data: null });
    const i = ctx.commands.alloc(GLDrawCommandType.COPY_TEX_IMAGE) * CMD_I32, I = ctx.commands.i32;
    I[i + CI_COPY_TEX_ID] = IMAGE_TEXTURE;
    I[i + CI_COPY_TEX_REPLACING] = 1;
    I[i + CI_COPY_TEX_FORMAT] = GL_RGBA;
    I[i + CI_COPY_TEX_X] = x;
    I[i + CI_COPY_TEX_Y] = y;
    I[i + CI_COPY_TEX_W] = width;
    I[i + CI_COPY_TEX_H] = height;
    I[i + CI_COPY_TEX_IMAGE] = I[i + CI_COPY_TEX_DST_X] = I[i + CI_COPY_TEX_DST_Y] = 0;
}

export function createRasterImageExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const isDrawn = (width: number, height: number): boolean => ctx.rasterPosValid && ctx.renderMode === GL_RENDER && width > 0 && height > 0;
    return {
        glBitmap: (_c, _m, args) => drawBitmap(ctx, args, null),
        glDrawPixels: (_c, _m, args) => {
            const width = args[0] | 0, height = args[1] | 0, format = args[2] >>> 0, type = args[3] >>> 0, address = args[4] >>> 0;
            const error = ctx.immediateMode || isIntegerFormat(format) ? GL_INVALID_OPERATION : pixelError(ctx, format, type) || (width < 0 || height < 0 ? GL_INVALID_VALUE : 0);
            if (error) return fail(ctx, error);
            if (!isDrawn(width, height) || !address || !canConvert(format, type)) return 0;
            if (format === GL_DEPTH_COMPONENT) return stubWarn("glDrawPixels into the depth buffer");
            const data = decodePixels(ctx.process.getCurrentMemory(), address, width, height, format, type, unpackStore(ctx));
            ctx.commands.textureChanges.setImage(imageTexture(ctx), 0, { width, height, internalFormat: GL_RGBA, data });
            ctx.frameSnapshot.texUploads++;
            drawImage(ctx, width, height);
            return 0;
        },
        glCopyPixels: (_c, _m, args) => {
            const width = args[2] | 0, height = args[3] | 0, type = args[4] >>> 0;
            if (ctx.immediateMode) return fail(ctx, GL_INVALID_OPERATION);
            if (type !== GL_COLOR && type !== GL_DEPTH && type !== GL_STENCIL) return fail(ctx, GL_INVALID_ENUM);
            if (width < 0 || height < 0) return fail(ctx, GL_INVALID_VALUE);
            if (type !== GL_COLOR) return stubWarn("glCopyPixels of the depth or stencil buffer");
            if (!isDrawn(width, height) || !ctx.executor) return 0;
            copyWindow(ctx, args[0] | 0, args[1] | 0, width, height);
            drawImage(ctx, width, height);
            return 0;
        },
    };
}
