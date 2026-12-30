/**
 * Pixels at the raster position: glBitmap, glDrawPixels and glCopyPixels. They become triangles in window
 * coordinates, and their fragments go the way of all others, but the viewport does not clip them and the state of
 * polygons does not count.
 */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { readBits } from "./bitmap";
import { bitsToF32 } from "./by-value";
import { recordBlit } from "./blit-framebuffer";
import { capabilitiesOf } from "./capabilities";
import { decodePixels, isIntegerFormat, pixelError, unpackStore } from "./client-pixels";
import {
    GL_ALWAYS, GL_CLAMP_TO_EDGE, GL_COLOR, GL_COLOR_SUM, GL_DEPTH, GL_DEPTH_BUFFER_BIT, GL_DEPTH_STENCIL, GL_DEPTH_TEST, GL_FILL, GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_INVALID_VALUE,
    GL_LIGHTING, GL_NEAREST, GL_RENDER, GL_REPLACE, GL_RGBA, GL_STENCIL, GL_STENCIL_BUFFER_BIT, GL_STENCIL_TEST,
} from "./constants";
import {
    BLIT_FROM_WINDOW, CF_DEPTH_RANGE_FAR, CF_DEPTH_RANGE_NEAR, CF_ENV_COLOR0, CF_ENV_COLOR1, CF_POLYGON_OFFSET_FACTOR, CF_POLYGON_OFFSET_UNITS, CI_COMBINE0_ALPHA, CI_COMBINE0_RGB, CI_COMBINE1_ALPHA,
    CI_COMBINE1_RGB, CI_FLAGS, CI_POLYGON_MODE, CI_TEXENV0, CI_TEXENV1, CI_TEX_ID0, CI_TEX_ID1, CI_VP_H, CI_VP_W, CI_VP_X, CI_VP_Y, COMBINER_WORD_DEFAULT, DF_CULL, DF_DEPTH_MASK, VERT_FLOATS, VERT_FOG_DIST, VERT_SECONDARY_COLOR, type OpenGLContext,
} from "./context";
import { canKeep, decodeDepth, DEPTH, depthStencilOf, STENCIL } from "./depth-pixels";
import type { GLAttachment } from "./draw-target";
import { drawSize, readDepthSource, readSource, recordCopy, useDrawTarget } from "./framebuffers";
import { arenaReserve, emitFinishedTriangles } from "./immediate";
import { fail } from "./objects";
import { stubWarn } from "./state";
import { DEPTH_LAYOUT } from "./texel-layout";
import { createTexture, TextureTarget, type GLTextureObject } from "./texture-object";

/** Edges of a rectangle: left, bottom, right, top. By the corner of its two triangles, where x and y are. */
const EDGES = 4, CORNERS = 6;
const CORNER_X = [0, 2, 2, 0, 2, 0], CORNER_Y = [1, 1, 3, 1, 3, 3];

/** Writes `count` rectangles, moved by x and y in the window, and returns where their vertices begin. All vertices have what glRasterPos kept. */
function placeRectangles(ctx: OpenGLContext, edges: ArrayLike<number>, count: number, x: number, y: number): number {
    const { rasterColor, rasterSecondaryColor, rasterTexCoord: [first, second], enableFlags } = ctx;
    const { width, height } = drawSize(ctx);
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

/** The draw record of such rectangles. Their depth is one of the window, and the viewport is all that draws write to. */
function finishRectangles(ctx: OpenGLContext, I: Int32Array, F: Float32Array, i: number, f: number): void {
    const { width, height } = drawSize(ctx);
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

/** Names that no program gets, for the textures with the pixels of the last call: colours, and depth and stencil values. */
const IMAGE_TEXTURE = 0x7FFFFF00, DEPTH_IMAGE_TEXTURE = IMAGE_TEXTURE + 1;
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

function imageTexture({ textures }: OpenGLContext, name = IMAGE_TEXTURE): GLTextureObject {
    let texture = textures.get(name);
    if (!texture) {
        texture = Object.assign(createTexture(name, TextureTarget.D2), { wrapS: GL_CLAMP_TO_EDGE, wrapT: GL_CLAMP_TO_EDGE, minFilter: GL_NEAREST, magFilter: GL_NEAREST });
        textures.set(name, texture);
    }
    return texture;
}

/** The first pixel whose centre is not before an edge. */
const firstPixel = (edge: number): number => Math.ceil(edge - 0.5);

/** Finds the edges of the pixels whose centres the zoomed image covers. False when there are none. */
function placeImage({ rasterPosX, rasterPosY, pixelZoomX, pixelZoomY }: OpenGLContext, width: number, height: number): boolean {
    const [x0, x1] = [firstPixel(rasterPosX), firstPixel(rasterPosX + width * pixelZoomX)], [y0, y1] = [firstPixel(rasterPosY), firstPixel(rasterPosY + height * pixelZoomY)];
    imageEdges[0] = Math.min(x0, x1);
    imageEdges[1] = Math.min(y0, y1);
    imageEdges[2] = Math.max(x0, x1);
    imageEdges[3] = Math.max(y0, y1);
    return x0 !== x1 && y0 !== y1;
}

/** Draws the texture with the pixels: one rectangle over all of them. */
function drawImage(ctx: OpenGLContext, width: number, height: number): void {
    if (!placeImage(ctx, width, height)) return;
    const { rasterPosX, rasterPosY } = ctx, wide = width * ctx.pixelZoomX, high = height * ctx.pixelZoomY;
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

/** Copies pixels of the window, or of an image, into the texture, in the order of the draws. */
function copyPixels(ctx: OpenGLContext, source: GLAttachment | null, x: number, y: number, width: number, height: number): void {
    const texture = imageTexture(ctx), { textureChanges } = ctx.commands, image = texture.images[0];
    if (image?.width === width && image.height === height) textureChanges.leaveToRenderer(texture, 0);
    else textureChanges.setImage(texture, 0, { width, height, internalFormat: GL_RGBA, data: null });
    recordCopy(ctx, source, texture, 0, true, x, y, width, height);
}

/** The colours of depth values. The depth is that of the image, which comes after them and may read what is there. */
function finishDepthColors(ctx: OpenGLContext, I: Int32Array, F: Float32Array, i: number, f: number): void {
    finishRectangles(ctx, I, F, i, f);
    I[i + CI_FLAGS] &= ~DF_DEPTH_MASK;
}

/**
 * Depth and stencil values at the raster position, out of an image or, for null, of the window. Stencil values, and depth
 * values that come with them, only pass the scissor test and the masks. Depth values alone belong to fragments with the
 * colour of the raster position.
 */
function drawDepth(ctx: OpenGLContext, parts: number, source: GLAttachment | null, x: number, y: number, width: number, height: number): void {
    const { rasterPosX, rasterPosY, pixelZoomX, pixelZoomY, enableFlags, depthFunc, depthMask, stencilWriteMask } = ctx, target = useDrawTarget(ctx);
    if (!target || !placeImage(ctx, width, height)) return;
    const hasFragments = parts === DEPTH, isTested = hasFragments && enableFlags.has(GL_DEPTH_TEST), passes = !isTested || depthFunc === GL_ALWAYS;
    const mask = (parts & DEPTH && depthMask && target.hasDepth && (isTested || !hasFragments) ? GL_DEPTH_BUFFER_BIT : 0) | (parts & STENCIL ? GL_STENCIL_BUFFER_BIT : 0);
    if (hasFragments && passes) emitFinishedTriangles(ctx, placeRectangles(ctx, imageEdges, 1, 0, 0), CORNERS, finishDepthColors);
    // The rectangle has one depth, so a test with those of the image cannot decide about its colours, nor the stencil test about them.
    if (hasFragments && (enableFlags.has(GL_STENCIL_TEST) || (!passes && ctx.colorMasks !== 0))) stubWarn("depth pixels with colours behind the depth test, or with the stencil test");
    if (!mask) return;
    const left = rasterPosX - TIE, bottom = rasterPosY - TIE;
    recordBlit(ctx, mask, source ? 0 : BLIT_FROM_WINDOW, [x, y, x + width, y + height, ...imageEdges], null, source, {
        depthFunc: hasFragments ? depthFunc : GL_ALWAYS, keptStencil: ~stencilWriteMask & 0xFF, to: [left, bottom, left + width * pixelZoomX, bottom + height * pixelZoomY],
    });
}

/** What glCopyPixels copies, by its name. */
const COPIED_PARTS: Readonly<Record<number, number>> = { [GL_COLOR]: 0, [GL_DEPTH]: DEPTH, [GL_STENCIL]: STENCIL, [GL_DEPTH_STENCIL]: DEPTH | STENCIL };

export function createRasterImageExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const isDrawn = (width: number, height: number): boolean => ctx.rasterPosValid && ctx.renderMode === GL_RENDER && width > 0 && height > 0;
    /** The error of values that need a stencil buffer to go to, 0 for none. */
    const targetError = (parts: number): number => parts & STENCIL && useDrawTarget(ctx)?.hasStencil === false ? GL_INVALID_OPERATION : 0;
    return {
        glBitmap: (_c, _m, args) => drawBitmap(ctx, args, null),
        glDrawPixels: (_c, _m, args) => {
            const width = args[0] | 0, height = args[1] | 0, format = args[2] >>> 0, type = args[3] >>> 0, address = args[4] >>> 0;
            const parts = depthStencilOf(format);
            const error = ctx.immediateMode || isIntegerFormat(format) ? GL_INVALID_OPERATION : pixelError(ctx, format, type) || (width < 0 || height < 0 ? GL_INVALID_VALUE : 0) || targetError(parts);
            if (error) return fail(ctx, error);
            if (!isDrawn(width, height) || !address || !canKeep(format, type)) return 0;
            const memory = ctx.process.getCurrentMemory(), { textureChanges } = ctx.commands;
            ctx.frameSnapshot.texUploads++;
            if (parts) {
                const texture = imageTexture(ctx, DEPTH_IMAGE_TEXTURE), data = decodeDepth(memory, address, width, height, format, type, unpackStore(ctx));
                textureChanges.setImage(texture, 0, { width, height, internalFormat: GL_DEPTH_STENCIL, layout: DEPTH_LAYOUT, data });
                drawDepth(ctx, parts, { texture, index: 0 }, 0, 0, width, height);
                return 0;
            }
            textureChanges.setImage(imageTexture(ctx), 0, { width, height, internalFormat: GL_RGBA, data: decodePixels(memory, address, width, height, format, type, unpackStore(ctx)) });
            drawImage(ctx, width, height);
            return 0;
        },
        glCopyPixels: (_c, _m, args) => {
            const x = args[0] | 0, y = args[1] | 0, width = args[2] | 0, height = args[3] | 0, type = args[4] >>> 0, parts = COPIED_PARTS[type];
            if (ctx.immediateMode) return fail(ctx, GL_INVALID_OPERATION);
            if (parts === undefined || (type === GL_DEPTH_STENCIL && capabilitiesOf(ctx.offer).version < 30)) return fail(ctx, GL_INVALID_ENUM);
            const error = (width < 0 || height < 0 ? GL_INVALID_VALUE : 0) || targetError(parts);
            if (error) return fail(ctx, error);
            const source = parts ? readDepthSource(ctx, parts) : readSource(ctx);
            if (source === undefined || !isDrawn(width, height) || !ctx.executor) return 0;
            if (parts) {
                drawDepth(ctx, parts, source, x, y, width, height);
                return 0;
            }
            copyPixels(ctx, source, x, y, width, height);
            drawImage(ctx, width, height);
            return 0;
        },
    };
}
