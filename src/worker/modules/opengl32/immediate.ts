import { ThunkImplementation, WriteBufHandler } from "../../core/thunking/thunk-dispatcher";
import {
    OpenGLContext, GLDrawCommandType, mat4Multiply, VERT_FLOATS, VERT_FOG_DIST,
    CMD_I32, CMD_F32,
    CI_MODE, CI_VERT_OFFSET, CI_VERT_COUNT, CI_FLAGS, CI_DEPTH_FUNC, CI_BLEND_SRC, CI_BLEND_DST, CI_OTHER_COLOR_MASKS,
    CI_ALPHA_FUNC, CI_CULL_FACE, CI_FRONT_FACE, CI_TEX_ID0, CI_TEX_ID1, CI_TEXENV0, CI_TEXENV1,
    CI_SHADE_MODEL, CI_FOG_MODE, CI_POLYGON_MODE, CI_STENCIL_FUNC, CI_STENCIL_REF, CI_STENCIL_MASK,
    CI_STENCIL_FAIL, CI_STENCIL_ZFAIL, CI_STENCIL_ZPASS, CI_STENCIL_WRITE_MASK,
    CI_SCISSOR_X, CI_SCISSOR_Y, CI_SCISSOR_W, CI_SCISSOR_H, CI_VP_X, CI_VP_Y, CI_VP_W, CI_VP_H,
    CF_ALPHA_REF, CF_FOG_R, CF_FOG_G, CF_FOG_B, CF_FOG_A, CF_FOG_DENSITY, CF_FOG_START, CF_FOG_END,
    CF_DEPTH_RANGE_NEAR, CF_DEPTH_RANGE_FAR, CF_POLYGON_OFFSET_FACTOR, CF_POLYGON_OFFSET_UNITS,
    DF_DEPTH_TEST, DF_DEPTH_MASK, DF_BLEND, DF_ALPHA_TEST, DF_CULL, DF_FOG,
    DF_COLOR_MASK_R, DF_STENCIL_TEST, DF_SCISSOR, DF_POLYGON_STIPPLE, DF_COVERAGE_SHIFT, DF_OTHER_BLENDS_SHIFT,
    writeTexEnvSlots, boundTextureStorageId, applyColorMaterial,
} from "./context";
import {
    GL_TRIANGLES, GL_TRIANGLE_STRIP, GL_TRIANGLE_FAN, GL_QUADS, GL_QUAD_STRIP,
    GL_POLYGON, GL_POINTS, GL_LINES, GL_LINE_STRIP, GL_LINE_LOOP,
    GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_POLYGON_OFFSET_FILL,
    GL_LIGHTING, GL_STENCIL_TEST, GL_RENDER, GL_SELECT, GL_FOG,
} from "./constants";
import { bitsToF32, bitsToF64 } from "./by-value";
import { selectDraw } from "./selection";
import { isStippled, STIPPLE_ROWS, writeStippleRows } from "./polygon-stipple";
import { transformTextureCoordinates } from "./texture-coordinates";
import { TextureTarget } from "./texture-object";
import { Logger, LogCategory } from "../../core/logger";
import { fillInherited, guestViews } from "./client-arrays";
import { coverageOf, isCulled, isNowhere, OUTPUT_BITS, writtenComponents } from "./draw-target";
import { captureGLDrawEmissionIfArmed, isCaptureArmed, type GLDrawEmissionCapture } from "./frame-capture";
import { useDrawTarget } from "./framebuffers";
import { afterImmediateMaterialChange, applyLightingFlat, beforeImmediateMaterialChange, immediateMaterialIndex, resetImmediateMaterials } from "./lighting";
import { hasOwnProgram, programInUse } from "./assembly-programs";
import { AttributeClass, fail } from "./objects";
import { drawVertices, feedOf, FLAT_PLACES, type ProgramFeed } from "./program-draw";
import { writeCurrent, type VertexWords } from "./vertex-streams";
import { bindWriteBufRun } from "../../core/thunking/wbuf-run";
import { ImmediateRun, RunOp } from "./ring-run";

// Module-level scratch buffers — zero allocations on hot paths
/** @transient(matrix product scratch, written before every read) */
const _mvpScratch = new Float32Array(16);

/** The guest DataView, from the SAME cache the gather path uses — a view keyed on the
 *  buffer alone reads the wrong base whenever the window's byteOffset moves under it. */
function getMemDV(ctx: OpenGLContext): DataView {
    return guestViews(ctx).dv;
}

// Helper to read from guest memory without null-returning Mem API
function getMem(ctx: OpenGLContext): Uint8Array { return ctx.process.getCurrentMemory(); }

/** The immediate buffer with room for `length` floats. */
function roomFor(ctx: OpenGLContext, length: number): Float32Array {
    const { immediateFlatBuf: buffer } = ctx;
    if (length <= buffer.length) return buffer;
    const larger = new Float32Array(Math.max(length, buffer.length * 2));
    larger.set(buffer);
    return ctx.immediateFlatBuf = larger;
}

/** The immediate buffer under both types. @transient(follows immediateFlatBuf) */
const wide: { -readonly [K in keyof VertexWords]: VertexWords[K] } = { floats: new Float32Array(0), words: new Uint32Array(0) };
function wideVertices(floats: Float32Array): VertexWords {
    if (wide.floats !== floats) {
        wide.floats = floats;
        wide.words = new Uint32Array(floats.buffer);
    }
    return wide;
}

/** The vertices of an open primitive for a program hold its inputs, four words each, those of the fixed functions VERT_FLOATS. */
export const floatsPerVertex = ({ immediateProgram }: OpenGLContext): number => immediateProgram ? immediateProgram.inputs.length * 4 : VERT_FLOATS;

/** One more vertex with the current value of every attribute that the program reads. */
export function pushInputs(ctx: OpenGLContext, { inputs }: ProgramFeed): void {
    const at = ctx.immediateFlatCount * inputs.length * 4, target = wideVertices(roomFor(ctx, at + inputs.length * 4));
    for (let i = 0; i < inputs.length; i++) writeCurrent(ctx, inputs[i], target, at + i * 4);
    ctx.immediateFlatCount++;
}

/** The vertex that glVertexAttrib*(0, ...) gives inside of a primitive. */
export function pushGenericVertex(ctx: OpenGLContext): void {
    const [x, y, z, w] = ctx.objects.attributeFloats;
    if (ctx.immediateProgram) pushInputs(ctx, ctx.immediateProgram);
    else pushVertex(ctx, x, y, z, w);
}

/** Null when the fixed functions draw without the GPU. A draw with a program has one material for all of its vertices. */
function feedInUse(ctx: OpenGLContext): ProgramFeed | null | undefined {
    const executable = programInUse(ctx);
    if (!executable) return executable;
    return immediateMaterialIndex(ctx) === 0 || hasOwnProgram(ctx) ? feedOf(executable) : null;
}

/** `sameState`: since a primitive of the fixed functions ended, only values of vertices changed. */
export function beginPrimitive(ctx: OpenGLContext, mode: number, sameState = false): void {
    if (ctx.immediateMode) { fail(ctx, GL_INVALID_OPERATION); return; }
    if (mode > GL_POLYGON) { fail(ctx, GL_INVALID_ENUM); return; }
    let feed: ProgramFeed | null | undefined = null;
    if (!sameState) {
        resetImmediateMaterials(ctx);
        feed = feedInUse(ctx);
        if (feed === undefined) return;
    }
    ctx.immediateMode = true;
    ctx.immediateProgram = feed;
    ctx.immediatePrimMode = mode;
    ctx.immediateFlatCount = 0;
}

/** Finds the program of a primitive that was open when its state was saved with this many floats. States of version 20 and
 *  older have vertices of the fixed functions in every open primitive, and it goes on with those. */
export function resumePrimitive(ctx: OpenGLContext, floats: number): void {
    ctx.immediateProgram = ctx.immediateMode ? feedInUse(ctx) ?? null : null;
    if (floats !== ctx.immediateFlatCount * floatsPerVertex(ctx)) ctx.immediateProgram = null;
}

/** Calls `change` between two vertices, each of which keeps its material. */
export function changeImmediateMaterial(ctx: OpenGLContext, change: () => void): void {
    if (ctx.immediateProgram && ctx.enableFlags.has(GL_LIGHTING) && !hasOwnProgram(ctx)) leaveProgram(ctx, ctx.immediateProgram);
    beforeImmediateMaterialChange(ctx);
    change();
    afterImmediateMaterialChange(ctx);
}

/** Goes on with vertices of the fixed functions. */
function leaveProgram(ctx: OpenGLContext, { inputs }: ProgramFeed): void {
    const count = ctx.immediateFlatCount, step = inputs.length * 4, vertices = ctx.immediateFlatBuf.slice(0, count * step);
    const flat = roomFor(ctx, count * VERT_FLOATS);
    ctx.immediateProgram = null;
    flat.fill(0, 0, count * VERT_FLOATS);
    inputs.forEach(({ attribute }, i) => {
        const [place, components] = FLAT_PLACES[attribute] ?? [0, 0];
        for (let v = 0; v < count; v++) for (let k = 0; k < components; k++) flat[v * VERT_FLOATS + place + k] = vertices[v * step + i * 4 + k];
    });
}

function pushVertex(ctx: OpenGLContext, x: number, y: number, z: number, w: number): void {
    if (ctx.immediateProgram) {
        const { attributeFloats, attributeClasses } = ctx.objects;
        attributeFloats[0] = x; attributeFloats[1] = y; attributeFloats[2] = z; attributeFloats[3] = w;
        attributeClasses[0] = AttributeClass.FLOAT;
        pushInputs(ctx, ctx.immediateProgram);
        return;
    }
    const b = ctx.immediateFlatCount * VERT_FLOATS, buf = roomFor(ctx, b + VERT_FLOATS);
    buf[b]    = x;  buf[b+1]  = y;  buf[b+2]  = z;  buf[b+3]  = w;
    buf[b+4]  = ctx.currentColor[0];  buf[b+5]  = ctx.currentColor[1];
    buf[b+6]  = ctx.currentColor[2];  buf[b+7]  = ctx.currentColor[3];
    buf[b+8]  = ctx.currentNormal[0]; buf[b+9]  = ctx.currentNormal[1]; buf[b+10] = ctx.currentNormal[2];
    buf[b+11] = ctx.currentTexCoord[0][0]; buf[b+12] = ctx.currentTexCoord[0][1];
    buf[b+13] = ctx.currentTexCoord[1][0]; buf[b+14] = ctx.currentTexCoord[1][1];
    buf[b+15] = immediateMaterialIndex(ctx); buf[b+16] = buf[b+17] = 0;
    ctx.immediateFlatCount++;
}

/** Reserve one vertex in the immediate buffer and return its float offset; the caller
 *  writes all VERT_FLOATS slots. Used by glArrayElement, which gathers straight in. */
export function immediateReserveVertex(ctx: OpenGLContext): number {
    const base = ctx.immediateFlatCount * VERT_FLOATS;
    roomFor(ctx, base + VERT_FLOATS);
    ctx.immediateFlatCount++;
    return base;
}

/** Copy one interleaved vertex. Explicit stores, not subarray()/set(): the view pair
 *  allocated per vertex dominated primitive assembly. */
function copyVert(src: Float32Array, srcVert: number, dst: Float32Array, d: number): void {
    const s = srcVert * VERT_FLOATS;
    dst[d]    = src[s];    dst[d+1]  = src[s+1];  dst[d+2]  = src[s+2];  dst[d+3]  = src[s+3];
    dst[d+4]  = src[s+4];  dst[d+5]  = src[s+5];  dst[d+6]  = src[s+6];  dst[d+7]  = src[s+7];
    dst[d+8]  = src[s+8];  dst[d+9]  = src[s+9];  dst[d+10] = src[s+10];
    dst[d+11] = src[s+11]; dst[d+12] = src[s+12]; dst[d+13] = src[s+13]; dst[d+14] = src[s+14];
    dst[d+15] = src[s+15]; dst[d+16] = src[s+16]; dst[d+17] = src[s+17];
}

/**
 * Exact assembled vertex count for `mode`/`srcCount`. MUST stay in lockstep with
 * assembleFlatVerts' loop bounds — the arena reserve is sized from it.
 */
export function assembledVertCount(mode: number, srcCount: number): number {
    switch (mode) {
        case GL_TRIANGLES:      return srcCount - (srcCount % 3);
        case GL_TRIANGLE_STRIP:
        case GL_TRIANGLE_FAN:
        case GL_POLYGON:        return srcCount >= 3 ? (srcCount - 2) * 3 : 0;
        case GL_QUADS:          return ((srcCount / 4) | 0) * 6;
        case GL_QUAD_STRIP:     return srcCount >= 4 ? (((srcCount - 2) / 2) | 0) * 6 : 0;
        default:                return srcCount;
    }
}

export function assembleFlatVerts(
    src: Float32Array, srcCount: number, mode: number, dst: Float32Array, dstOffset = 0,
): number {
    const V = VERT_FLOATS;
    let d = dstOffset;
    switch (mode) {
        case GL_TRIANGLES:
            for (let i = 0; i + 2 < srcCount; i += 3) {
                copyVert(src, i, dst, d); d += V;
                copyVert(src, i+1, dst, d); d += V;
                copyVert(src, i+2, dst, d); d += V;
            }
            break;
        case GL_TRIANGLE_STRIP:
            for (let i = 0; i + 2 < srcCount; i++) {
                if ((i & 1) === 0) {
                    copyVert(src, i, dst, d); d += V;
                    copyVert(src, i+1, dst, d); d += V;
                } else {
                    copyVert(src, i+1, dst, d); d += V;
                    copyVert(src, i, dst, d); d += V;
                }
                copyVert(src, i+2, dst, d); d += V;
            }
            break;
        case GL_TRIANGLE_FAN:
        case GL_POLYGON:
            for (let i = 1; i + 1 < srcCount; i++) {
                copyVert(src, 0, dst, d); d += V;
                copyVert(src, i, dst, d); d += V;
                copyVert(src, i+1, dst, d); d += V;
            }
            break;
        case GL_QUADS:
            for (let i = 0; i + 3 < srcCount; i += 4) {
                copyVert(src, i, dst, d); d += V;
                copyVert(src, i+1, dst, d); d += V;
                copyVert(src, i+2, dst, d); d += V;
                copyVert(src, i, dst, d); d += V;
                copyVert(src, i+2, dst, d); d += V;
                copyVert(src, i+3, dst, d); d += V;
            }
            break;
        case GL_QUAD_STRIP:
            for (let i = 0; i + 3 < srcCount; i += 2) {
                copyVert(src, i, dst, d); d += V;
                copyVert(src, i+1, dst, d); d += V;
                copyVert(src, i+2, dst, d); d += V;
                copyVert(src, i+2, dst, d); d += V;
                copyVert(src, i+1, dst, d); d += V;
                copyVert(src, i+3, dst, d); d += V;
            }
            break;
        default:
            // GL_POINTS, GL_LINES, GL_LINE_STRIP, GL_LINE_LOOP: pass through
            for (let i = 0; i < srcCount; i++) { copyVert(src, i, dst, d); d += V; }
            break;
    }
    return (d - dstOffset) / V;
}

/** @transient(diagnostic counter that limits log output) */
let transformDiagCount = 0;

/** `sameMatrices`: no matrix changed since the last call. */
export function transformFlatVerts(ctx: OpenGLContext, buf: Float32Array, offset: number, count: number, sameMatrices = false): void {
    const mv = ctx.modelviewStack.stack[ctx.modelviewStack.top];
    const proj = ctx.projectionStack.stack[ctx.projectionStack.top];
    if (!sameMatrices) mat4Multiply(_mvpScratch, proj, mv);
    const m = _mvpScratch;

    if (transformDiagCount < 2 && count > 0) {
        transformDiagCount++;
        const b0 = offset;
        Logger.log(LogCategory.SYSTEM,
            `[GL TRANSFORM] verts=${count} viewport=(${ctx.viewportX},${ctx.viewportY},${ctx.viewportW}x${ctx.viewportH}) ` +
            `obj_v0=(${buf[b0].toFixed(1)},${buf[b0+1].toFixed(1)},${buf[b0+2].toFixed(1)},${buf[b0+3].toFixed(1)})`);
        Logger.log(LogCategory.SYSTEM,
            `  proj=[${Array.from(proj).map(v => v.toFixed(4)).join(',')}]`);
        Logger.log(LogCategory.SYSTEM,
            `  mv=[${Array.from(mv).map(v => v.toFixed(4)).join(',')}]`);
        Logger.log(LogCategory.SYSTEM,
            `  mvp=[${Array.from(m).map(v => v.toFixed(4)).join(',')}]`);
    }

    const fog = ctx.enableFlags.has(GL_FOG);
    // The compiler cannot keep the elements of the matrices itself: the vertices may lie in the same memory.
    const m0 = m[0], m1 = m[1], m2 = m[2], m3 = m[3], m4 = m[4], m5 = m[5], m6 = m[6], m7 = m[7];
    const m8 = m[8], m9 = m[9], m10 = m[10], m11 = m[11], m12 = m[12], m13 = m[13], m14 = m[14], m15 = m[15];
    const f0 = mv[2], f1 = mv[6], f2 = mv[10], f3 = mv[14];
    // Output clip-space coordinates directly — GPU handles perspective divide,
    // near/far plane clipping, and viewport transform via setViewport().
    for (let b = offset, end = offset + count * VERT_FLOATS; b < end; b += VERT_FLOATS) {
        const x = buf[b], y = buf[b+1], z = buf[b+2], w = buf[b+3];
        if (fog) buf[b + VERT_FOG_DIST] = Math.abs(f0*x + f1*y + f2*z + f3*w);
        buf[b]   = m0*x + m4*y + m8*z  + m12*w;  // clip.x
        buf[b+1] = m1*x + m5*y + m9*z  + m13*w;  // clip.y
        buf[b+2] = m2*x + m6*y + m10*z + m14*w;  // clip.z
        buf[b+3] = m3*x + m7*y + m11*z + m15*w;  // clip.w
    }
}

/**
 * Merging two consecutive draws concatenates their vertex ranges into one draw.
 * That is only equivalent for topologies whose primitives are self-contained:
 * a line strip/loop would gain a segment joining the two ranges. Everything else
 * (points, line lists, and every triangle-ish mode — assembleFlatVerts has already
 * expanded those to triangle lists) is safe.
 */
function isMergeableMode(mode: number): boolean {
    return mode !== GL_LINE_STRIP && mode !== GL_LINE_LOOP;
}

/**
 * Vertices per primitive in the assembled stream. Concatenation is only safe on a
 * primitive boundary — an odd-length GL_LINES range would otherwise gain a segment
 * joining its dangling vertex to the next range's first.
 */
function mergePrimStride(mode: number): number {
    if (mode === GL_POINTS) return 1;
    if (mode === GL_LINES) return 2;
    return 3; // every triangle-ish mode has been expanded to a triangle list
}

/** Whether the vertices of the draw at p end with a whole primitive where new ones begin. */
function continues(i32: Int32Array, p: number, mode: number, vertOffset: number): boolean {
    const count = i32[p + CI_VERT_COUNT];
    return i32[p + CI_VERT_OFFSET] + count * VERT_FLOATS === vertOffset && count % mergePrimStride(mode) === 0;
}

/** True when two DRAW records differ only in their vertex range. */
function drawStateEqual(i32: Int32Array, f32: Float32Array, a: number, b: number): boolean {
    const ai = a * CMD_I32, bi = b * CMD_I32;
    if (i32[ai + CI_MODE] !== i32[bi + CI_MODE]) return false;
    for (let k = CI_FLAGS; k < CMD_I32; k++) {
        if (i32[ai + k] !== i32[bi + k]) return false;
    }
    const af = a * CMD_F32, bf = b * CMD_F32;
    for (let k = 0; k < CMD_F32; k++) {
        if (f32[af + k] !== f32[bf + k]) return false;
    }
    return true;
}

/** Cube maps and the other targets need a program. */
const TEXTURES_2D = 1 << TextureTarget.D2;

/** Changes the record of a draw before it can join the one in front of it; i and f are where it begins. */
export type DrawChange = (ctx: OpenGLContext, i32: Int32Array, f32: Float32Array, i: number, f: number) => void;

/** Puts the rows of the stipple pattern behind the last vertices of the arena. */
function keepStipple(ctx: OpenGLContext): void {
    const { vertArena: arena } = ctx, vertices = Math.ceil(STIPPLE_ROWS / VERT_FLOATS);
    arena.reserve(vertices);
    writeStippleRows(ctx, new Int32Array(arena.data.buffer, arena.data.byteOffset), arena.used);
    arena.used += vertices * VERT_FLOATS;
}

function pushGLDrawCommand(ctx: OpenGLContext, mode: number, vertOffset: number, vertCount: number, capture?: GLDrawEmissionCapture, change?: DrawChange, same = -1): number {
    // `same` is the record of a draw since which no state changed, so only the vertices have to fit.
    if (same >= 0 && same === ctx.commands.count - 1 && isMergeableMode(mode)) {
        const { i32 } = ctx.commands, p = same * CMD_I32;
        if (i32[p + CI_MODE] === mode && continues(i32, p, mode, vertOffset)) {
            i32[p + CI_VERT_COUNT] += vertCount;
            ctx.frameSnapshot.vertexCount += vertCount;
            if (capture) capture.commandIndex = same;
            return same;
        }
    }
    // GL_SELECT and GL_FEEDBACK do not touch the framebuffer (GL 1.3 §5.2). A picking
    // pass re-renders the whole scene, so rasterizing it would overwrite the frame the
    // guest just presented.
    if (ctx.renderMode !== GL_RENDER) return -1;
    const target = useDrawTarget(ctx);
    // Images and bitmaps, which change the record, have no faces.
    if (!target || isNowhere(target) || (!change && isCulled(ctx, mode))) return -1;

    const unit0 = ctx.textureUnits[0];
    const unit1 = ctx.textureUnits[1];
    const fc = ctx.fogColor;
    const en = ctx.enableFlags;

    const written = writtenComponents(ctx, target), blended = ctx.blendedOutputs & target.outputSet;
    let flags = (written & 15) * DF_COLOR_MASK_R | coverageOf(ctx, target) << DF_COVERAGE_SHIFT | blended >>> 1 << DF_OTHER_BLENDS_SHIFT;
    if (target.hasDepth && en.has(0x0B71)) flags |= DF_DEPTH_TEST;
    if (ctx.depthMask) flags |= DF_DEPTH_MASK;
    if (blended & 1) flags |= DF_BLEND;
    if (en.has(0x0BC0)) flags |= DF_ALPHA_TEST;
    if (en.has(0x0B44)) flags |= DF_CULL;
    if (en.has(0x0B60)) flags |= DF_FOG;
    if (target.hasStencil && en.has(GL_STENCIL_TEST)) flags |= DF_STENCIL_TEST;
    if (en.has(0x0C11)) flags |= DF_SCISSOR;
    if (mode >= GL_TRIANGLES && !change && isStippled(ctx)) {
        flags |= DF_POLYGON_STIPPLE;
        keepStipple(ctx);
    }

    const stream = ctx.commands;
    const idx = stream.alloc(GLDrawCommandType.DRAW);
    const I = stream.i32, F = stream.f32;
    const i = idx * CMD_I32;
    const f = idx * CMD_F32;

    I[i + CI_MODE] = mode;
    I[i + CI_VERT_OFFSET] = vertOffset;
    I[i + CI_VERT_COUNT] = vertCount;
    I[i + CI_FLAGS] = flags;
    I[i + CI_DEPTH_FUNC] = ctx.depthFunc;
    I[i + CI_BLEND_SRC] = ctx.blendSrc;
    I[i + CI_BLEND_DST] = ctx.blendDst;
    I[i + CI_ALPHA_FUNC] = ctx.alphaFunc;
    I[i + CI_CULL_FACE] = ctx.cullFace;
    I[i + CI_FRONT_FACE] = ctx.frontFace;
    I[i + CI_TEX_ID0] = unit0.enabled & TEXTURES_2D ? boundTextureStorageId(unit0) : 0;
    I[i + CI_TEX_ID1] = unit1.enabled & TEXTURES_2D ? boundTextureStorageId(unit1) : 0;
    I[i + CI_TEXENV0] = unit0.texEnvMode;
    I[i + CI_TEXENV1] = unit1.texEnvMode;
    writeTexEnvSlots(I, F, i, f, unit0, unit1);
    I[i + CI_OTHER_COLOR_MASKS] = written >>> OUTPUT_BITS;
    I[i + CI_SHADE_MODEL] = ctx.shadeModel;
    I[i + CI_FOG_MODE] = ctx.fogMode;
    I[i + CI_POLYGON_MODE] = ctx.polygonModeFront;
    I[i + CI_STENCIL_FUNC] = ctx.stencilFunc;
    I[i + CI_STENCIL_REF] = ctx.stencilRef;
    I[i + CI_STENCIL_MASK] = ctx.stencilMask;
    I[i + CI_STENCIL_FAIL] = ctx.stencilFail;
    I[i + CI_STENCIL_ZFAIL] = ctx.stencilZFail;
    I[i + CI_STENCIL_ZPASS] = ctx.stencilZPass;
    I[i + CI_STENCIL_WRITE_MASK] = ctx.stencilWriteMask;
    I[i + CI_SCISSOR_X] = ctx.scissorX;
    I[i + CI_SCISSOR_Y] = ctx.scissorY;
    I[i + CI_SCISSOR_W] = ctx.scissorW;
    I[i + CI_SCISSOR_H] = ctx.scissorH;
    I[i + CI_VP_X] = ctx.viewportX;
    I[i + CI_VP_Y] = ctx.viewportY;
    I[i + CI_VP_W] = ctx.viewportW;
    I[i + CI_VP_H] = ctx.viewportH;

    F[f + CF_ALPHA_REF] = ctx.alphaRef;
    F[f + CF_FOG_R] = fc[0];
    F[f + CF_FOG_G] = fc[1];
    F[f + CF_FOG_B] = fc[2];
    F[f + CF_FOG_A] = fc[3];
    F[f + CF_FOG_DENSITY] = ctx.fogDensity;
    F[f + CF_FOG_START] = ctx.fogStart;
    F[f + CF_FOG_END] = ctx.fogEnd;
    F[f + CF_DEPTH_RANGE_NEAR] = ctx.depthRangeNear;
    F[f + CF_DEPTH_RANGE_FAR] = ctx.depthRangeFar;
    const offsetFill = en.has(GL_POLYGON_OFFSET_FILL);
    F[f + CF_POLYGON_OFFSET_FACTOR] = offsetFill ? ctx.polygonOffsetFactor : 0;
    F[f + CF_POLYGON_OFFSET_UNITS] = offsetFill ? ctx.polygonOffsetUnits : 0;
    change?.(ctx, I, F, i, f);

    ctx.frameSnapshot.vertexCount += vertCount;

    // Fold into the previous draw when it is state-identical and its vertices end
    // exactly where ours begin — the concatenated range is the same draw.
    if (idx > 0 && isMergeableMode(mode) && stream.typeAt(idx - 1) === GLDrawCommandType.DRAW && !stream.textureChanges.changedAt(idx)) {
        const p = (idx - 1) * CMD_I32;
        if (continues(I, p, mode, vertOffset) && drawStateEqual(I, F, idx - 1, idx)) {
            I[p + CI_VERT_COUNT] += vertCount;
            stream.pop();
            if (capture) capture.commandIndex = idx - 1;
            return idx - 1;
        }
    }

    if (capture) capture.commandIndex = idx;
    ctx.frameSnapshot.drawCalls++;
    return idx;
}

export function emitDrawCommandFlat(
    ctx: OpenGLContext, mode: number, src: Float32Array, srcCount: number, preTransformed = false,
): void {
    if (ctx.renderMode === GL_SELECT) { selectDraw(ctx, mode, src, 0, srcCount); return; }
    emitAssembled(ctx, mode, src, srcCount, preTransformed ? Finished.POSITIONS : Finished.NOTHING);
}

/** What the vertices of a draw have already: clip coordinates, or everything that depends on the state. */
const enum Finished { NOTHING, POSITIONS, ALL }

function emitAssembled(ctx: OpenGLContext, mode: number, src: Float32Array, srcCount: number, finished: Finished, same = -1): number {
    const expected = assembledVertCount(mode, srcCount);
    if (expected === 0) return -1;

    const arena = ctx.vertArena;
    arena.reserve(expected);
    const base = arena.used;
    const asmCount = assembleFlatVerts(src, srcCount, mode, arena.data, base);
    return asmCount === 0 ? -1 : publish(ctx, mode, base, asmCount, finished, same);
}

/** Draws the open primitive. `same` and the result are records as pushGLDrawCommand has them. */
export function endPrimitive(ctx: OpenGLContext, same = -1): number {
    if (!ctx.immediateMode) {
        ctx.error = GL_INVALID_OPERATION;
        return -1;
    }
    const { immediateProgram, immediatePrimMode: mode, immediateFlatBuf: vertices, immediateFlatCount: count } = ctx;
    let record = -1;
    ctx.immediateMode = false;
    ctx.immediateProgram = null;
    if (immediateProgram) drawVertices(ctx, immediateProgram, mode, wideVertices(vertices).words, count);
    else if (ctx.renderMode === GL_SELECT) selectDraw(ctx, mode, vertices, 0, count);
    // The vertices are finished before a strip or a polygon takes them apart: there are fewer. Light needs the triangles.
    else if (assembledVertCount(mode, count) > count && !ctx.enableFlags.has(GL_LIGHTING) && !isCaptureArmed()) {
        finishVertices(ctx, mode, vertices, 0, count, Finished.NOTHING);
        record = emitAssembled(ctx, mode, vertices, count, Finished.ALL, same);
    } else record = emitAssembled(ctx, mode, vertices, count, Finished.NOTHING, same);
    ctx.immediateFlatCount = 0;
    resetImmediateMaterials(ctx);
    return record;
}

function finishVertices(ctx: OpenGLContext, mode: number, vertices: Float32Array, base: number, count: number, finished: Finished, sameMatrices = false): void {
    transformTextureCoordinates(ctx, vertices, base, count);
    applyLightingFlat(ctx, vertices, base, count, mode, ctx.immediateFlatCount > 0);
    if (finished === Finished.NOTHING) transformFlatVerts(ctx, vertices, base, count, sameMatrices);
}

/** Reserve room for `vertCount` vertices in the frame arena and return the float offset
 *  to write them at. Read `ctx.vertArena.data` AFTER this — reserve may reallocate, and
 *  `used` only advances once emitArenaDraw publishes the range. */
export function arenaReserve(ctx: OpenGLContext, vertCount: number): number {
    ctx.vertArena.reserve(vertCount);
    return ctx.vertArena.used;
}

/** Publish an already-assembled arena range as one DRAW. `preTransformed` means the
 *  positions are already in clip space (compiled vertex arrays), which also implies
 *  texgen is off — the caller only takes that path when nothing needs object space. */
export function emitArenaDraw(
    ctx: OpenGLContext, mode: number, base: number, count: number, preTransformed = false,
): void {
    if (count === 0) return;
    if (ctx.renderMode === GL_SELECT) { selectDraw(ctx, mode, ctx.vertArena.data, base, count); return; }
    publish(ctx, mode, base, count, preTransformed ? Finished.POSITIONS : Finished.NOTHING);
}

function publish(ctx: OpenGLContext, mode: number, base: number, count: number, finished: Finished, same = -1): number {
    const { vertArena: arena } = ctx;
    arena.used = base + count * VERT_FLOATS;
    const capture = captureGLDrawEmissionIfArmed(ctx, base, count);
    if (finished !== Finished.ALL) finishVertices(ctx, mode, arena.data, base, count, finished, same >= 0);
    return pushGLDrawCommand(ctx, mode, base, count, capture, undefined, same);
}

/** Publishes triangles whose vertices have everything already: clip coordinates, colours and the coordinates of both units. */
export function emitFinishedTriangles(ctx: OpenGLContext, base: number, count: number, change: DrawChange): void {
    ctx.vertArena.used = base + count * VERT_FLOATS;
    pushGLDrawCommand(ctx, GL_TRIANGLES, base, count, captureGLDrawEmissionIfArmed(ctx, base, count), change);
}

/** For pre-baked display list items — data is already triangle-assembled, apply texgen + transform now */
export function emitDrawCommandFromPrebaked(
    ctx: OpenGLContext, mode: number, flatVerts: Float32Array, count: number, inherited: number,
): void {
    if (count === 0) return;

    const arena = ctx.vertArena;
    arena.reserve(count);
    const base = arena.used;
    const floats = count * VERT_FLOATS;
    if (flatVerts.length === floats) arena.data.set(flatVerts, base);
    else arena.data.set(flatVerts.subarray(0, floats), base);
    if (inherited) fillInherited(ctx, arena.data, base, count, inherited);
    arena.used = base + floats;
    const capture = captureGLDrawEmissionIfArmed(ctx, base, count);

    transformTextureCoordinates(ctx, arena.data, base, count);
    applyLightingFlat(ctx, arena.data, base, count, mode, ctx.immediateFlatCount > 0);
    transformFlatVerts(ctx, arena.data, base, count);

    pushGLDrawCommand(ctx, mode, base, count, capture);
}

export function createImmediateExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    exports['glBegin'] = (_c, _m, args): number => {
        beginPrimitive(ctx, args[0] >>> 0);
        return 0;
    };

    exports['glEnd'] = (): number => { endPrimitive(ctx); return 0; };

    // glVertex variants
    exports['glVertex2f'] = (_c, _m, args): number => {
        pushVertex(ctx, bitsToF32(args[0]), bitsToF32(args[1]), 0, 1);
        return 0;
    };
    exports['glVertex3f'] = (_c, _m, args): number => {
        pushVertex(ctx, bitsToF32(args[0]), bitsToF32(args[1]), bitsToF32(args[2]), 1);
        return 0;
    };
    exports['glVertex4f'] = (_c, _m, args): number => {
        pushVertex(ctx, bitsToF32(args[0]), bitsToF32(args[1]), bitsToF32(args[2]), bitsToF32(args[3]));
        return 0;
    };
    exports['glVertex2d'] = (_c, _m, args): number => {
        pushVertex(ctx, bitsToF64(args[0], args[1]), bitsToF64(args[2], args[3]), 0, 1);
        return 0;
    };
    exports['glVertex3d'] = (_c, _m, args): number => {
        pushVertex(ctx, bitsToF64(args[0], args[1]), bitsToF64(args[2], args[3]), bitsToF64(args[4], args[5]), 1);
        return 0;
    };
    exports['glVertex4d'] = (_c, _m, args): number => {
        pushVertex(ctx, bitsToF64(args[0], args[1]), bitsToF64(args[2], args[3]), bitsToF64(args[4], args[5]), bitsToF64(args[6], args[7]));
        return 0;
    };
    exports['glVertex2i'] = (_c, _m, args): number => {
        pushVertex(ctx, args[0] | 0, args[1] | 0, 0, 1);
        return 0;
    };
    exports['glVertex3i'] = (_c, _m, args): number => {
        pushVertex(ctx, args[0] | 0, args[1] | 0, args[2] | 0, 1);
        return 0;
    };
    exports['glVertex4i'] = (_c, _m, args): number => {
        pushVertex(ctx, args[0] | 0, args[1] | 0, args[2] | 0, args[3] | 0);
        return 0;
    };
    exports['glVertex2s'] = (_c, _m, args): number => {
        pushVertex(ctx, (args[0] << 16) >> 16, (args[1] << 16) >> 16, 0, 1);
        return 0;
    };
    exports['glVertex3s'] = (_c, _m, args): number => {
        pushVertex(ctx, (args[0] << 16) >> 16, (args[1] << 16) >> 16, (args[2] << 16) >> 16, 1);
        return 0;
    };
    exports['glVertex4s'] = (_c, _m, args): number => {
        pushVertex(ctx, (args[0] << 16) >> 16, (args[1] << 16) >> 16, (args[2] << 16) >> 16, (args[3] << 16) >> 16);
        return 0;
    };

    // Vector variants - read from guest ptr using cached DataView
    exports['glVertex2fv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        pushVertex(ctx, dv.getFloat32(ptr, true), dv.getFloat32(ptr+4, true), 0, 1);
        return 0;
    };
    exports['glVertex3fv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        pushVertex(ctx, dv.getFloat32(ptr, true), dv.getFloat32(ptr+4, true), dv.getFloat32(ptr+8, true), 1);
        return 0;
    };
    exports['glVertex4fv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        pushVertex(ctx, dv.getFloat32(ptr, true), dv.getFloat32(ptr+4, true), dv.getFloat32(ptr+8, true), dv.getFloat32(ptr+12, true));
        return 0;
    };
    exports['glVertex2dv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        pushVertex(ctx, dv.getFloat64(ptr, true), dv.getFloat64(ptr+8, true), 0, 1);
        return 0;
    };
    exports['glVertex3dv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        pushVertex(ctx, dv.getFloat64(ptr, true), dv.getFloat64(ptr+8, true), dv.getFloat64(ptr+16, true), 1);
        return 0;
    };
    exports['glVertex4dv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        pushVertex(ctx, dv.getFloat64(ptr, true), dv.getFloat64(ptr+8, true), dv.getFloat64(ptr+16, true), dv.getFloat64(ptr+24, true));
        return 0;
    };
    exports['glVertex2iv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        pushVertex(ctx, dv.getInt32(ptr, true), dv.getInt32(ptr+4, true), 0, 1);
        return 0;
    };
    exports['glVertex3iv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        pushVertex(ctx, dv.getInt32(ptr, true), dv.getInt32(ptr+4, true), dv.getInt32(ptr+8, true), 1);
        return 0;
    };
    exports['glVertex4iv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        pushVertex(ctx, dv.getInt32(ptr, true), dv.getInt32(ptr+4, true), dv.getInt32(ptr+8, true), dv.getInt32(ptr+12, true));
        return 0;
    };
    exports['glVertex2sv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        pushVertex(ctx, dv.getInt16(ptr, true), dv.getInt16(ptr+2, true), 0, 1);
        return 0;
    };
    exports['glVertex3sv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        pushVertex(ctx, dv.getInt16(ptr, true), dv.getInt16(ptr+2, true), dv.getInt16(ptr+4, true), 1);
        return 0;
    };
    exports['glVertex4sv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        pushVertex(ctx, dv.getInt16(ptr, true), dv.getInt16(ptr+2, true), dv.getInt16(ptr+4, true), dv.getInt16(ptr+6, true));
        return 0;
    };

    // glColor variants
    exports['glColor3f'] = (_c, _m, args): number => {
        ctx.currentColor[0] = bitsToF32(args[0]);
        ctx.currentColor[1] = bitsToF32(args[1]);
        ctx.currentColor[2] = bitsToF32(args[2]);
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4f'] = (_c, _m, args): number => {
        ctx.currentColor[0] = bitsToF32(args[0]);
        ctx.currentColor[1] = bitsToF32(args[1]);
        ctx.currentColor[2] = bitsToF32(args[2]);
        ctx.currentColor[3] = bitsToF32(args[3]);
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor3ub'] = (_c, _m, args): number => {
        ctx.currentColor[0] = (args[0] & 0xFF) / 255;
        ctx.currentColor[1] = (args[1] & 0xFF) / 255;
        ctx.currentColor[2] = (args[2] & 0xFF) / 255;
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4ub'] = (_c, _m, args): number => {
        ctx.currentColor[0] = (args[0] & 0xFF) / 255;
        ctx.currentColor[1] = (args[1] & 0xFF) / 255;
        ctx.currentColor[2] = (args[2] & 0xFF) / 255;
        ctx.currentColor[3] = (args[3] & 0xFF) / 255;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor3d'] = (_c, _m, args): number => {
        ctx.currentColor[0] = bitsToF64(args[0], args[1]);
        ctx.currentColor[1] = bitsToF64(args[2], args[3]);
        ctx.currentColor[2] = bitsToF64(args[4], args[5]);
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4d'] = (_c, _m, args): number => {
        ctx.currentColor[0] = bitsToF64(args[0], args[1]);
        ctx.currentColor[1] = bitsToF64(args[2], args[3]);
        ctx.currentColor[2] = bitsToF64(args[4], args[5]);
        ctx.currentColor[3] = bitsToF64(args[6], args[7]);
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor3b'] = (_c, _m, args): number => {
        ctx.currentColor[0] = ((args[0] << 24) >> 24) / 127;
        ctx.currentColor[1] = ((args[1] << 24) >> 24) / 127;
        ctx.currentColor[2] = ((args[2] << 24) >> 24) / 127;
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4b'] = (_c, _m, args): number => {
        ctx.currentColor[0] = ((args[0] << 24) >> 24) / 127;
        ctx.currentColor[1] = ((args[1] << 24) >> 24) / 127;
        ctx.currentColor[2] = ((args[2] << 24) >> 24) / 127;
        ctx.currentColor[3] = ((args[3] << 24) >> 24) / 127;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor3i'] = (_c, _m, args): number => {
        ctx.currentColor[0] = (args[0] | 0) / 2147483647;
        ctx.currentColor[1] = (args[1] | 0) / 2147483647;
        ctx.currentColor[2] = (args[2] | 0) / 2147483647;
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4i'] = (_c, _m, args): number => {
        ctx.currentColor[0] = (args[0] | 0) / 2147483647;
        ctx.currentColor[1] = (args[1] | 0) / 2147483647;
        ctx.currentColor[2] = (args[2] | 0) / 2147483647;
        ctx.currentColor[3] = (args[3] | 0) / 2147483647;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor3s'] = (_c, _m, args): number => {
        ctx.currentColor[0] = ((args[0] << 16) >> 16) / 32767;
        ctx.currentColor[1] = ((args[1] << 16) >> 16) / 32767;
        ctx.currentColor[2] = ((args[2] << 16) >> 16) / 32767;
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4s'] = (_c, _m, args): number => {
        ctx.currentColor[0] = ((args[0] << 16) >> 16) / 32767;
        ctx.currentColor[1] = ((args[1] << 16) >> 16) / 32767;
        ctx.currentColor[2] = ((args[2] << 16) >> 16) / 32767;
        ctx.currentColor[3] = ((args[3] << 16) >> 16) / 32767;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor3ui'] = (_c, _m, args): number => {
        ctx.currentColor[0] = (args[0] >>> 0) / 4294967295;
        ctx.currentColor[1] = (args[1] >>> 0) / 4294967295;
        ctx.currentColor[2] = (args[2] >>> 0) / 4294967295;
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4ui'] = (_c, _m, args): number => {
        ctx.currentColor[0] = (args[0] >>> 0) / 4294967295;
        ctx.currentColor[1] = (args[1] >>> 0) / 4294967295;
        ctx.currentColor[2] = (args[2] >>> 0) / 4294967295;
        ctx.currentColor[3] = (args[3] >>> 0) / 4294967295;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor3us'] = (_c, _m, args): number => {
        ctx.currentColor[0] = (args[0] & 0xFFFF) / 65535;
        ctx.currentColor[1] = (args[1] & 0xFFFF) / 65535;
        ctx.currentColor[2] = (args[2] & 0xFFFF) / 65535;
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4us'] = (_c, _m, args): number => {
        ctx.currentColor[0] = (args[0] & 0xFFFF) / 65535;
        ctx.currentColor[1] = (args[1] & 0xFFFF) / 65535;
        ctx.currentColor[2] = (args[2] & 0xFFFF) / 65535;
        ctx.currentColor[3] = (args[3] & 0xFFFF) / 65535;
        applyColorMaterial(ctx);
        return 0;
    };

    // Vector color variants
    exports['glColor3fv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentColor[0] = dv.getFloat32(ptr, true);
        ctx.currentColor[1] = dv.getFloat32(ptr+4, true);
        ctx.currentColor[2] = dv.getFloat32(ptr+8, true);
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4fv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentColor[0] = dv.getFloat32(ptr, true);
        ctx.currentColor[1] = dv.getFloat32(ptr+4, true);
        ctx.currentColor[2] = dv.getFloat32(ptr+8, true);
        ctx.currentColor[3] = dv.getFloat32(ptr+12, true);
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor3dv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentColor[0] = dv.getFloat64(ptr, true);
        ctx.currentColor[1] = dv.getFloat64(ptr+8, true);
        ctx.currentColor[2] = dv.getFloat64(ptr+16, true);
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4dv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentColor[0] = dv.getFloat64(ptr, true);
        ctx.currentColor[1] = dv.getFloat64(ptr+8, true);
        ctx.currentColor[2] = dv.getFloat64(ptr+16, true);
        ctx.currentColor[3] = dv.getFloat64(ptr+24, true);
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor3bv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0; const mem = getMem(ctx);
        ctx.currentColor[0] = ((mem[ptr] << 24) >> 24) / 127;
        ctx.currentColor[1] = ((mem[ptr + 1] << 24) >> 24) / 127;
        ctx.currentColor[2] = ((mem[ptr + 2] << 24) >> 24) / 127;
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4bv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0; const mem = getMem(ctx);
        ctx.currentColor[0] = ((mem[ptr] << 24) >> 24) / 127;
        ctx.currentColor[1] = ((mem[ptr + 1] << 24) >> 24) / 127;
        ctx.currentColor[2] = ((mem[ptr + 2] << 24) >> 24) / 127;
        ctx.currentColor[3] = ((mem[ptr + 3] << 24) >> 24) / 127;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor3ubv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0; const mem = getMem(ctx);
        ctx.currentColor[0] = mem[ptr] / 255;
        ctx.currentColor[1] = mem[ptr + 1] / 255;
        ctx.currentColor[2] = mem[ptr + 2] / 255;
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4ubv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0; const mem = getMem(ctx);
        ctx.currentColor[0] = mem[ptr] / 255;
        ctx.currentColor[1] = mem[ptr + 1] / 255;
        ctx.currentColor[2] = mem[ptr + 2] / 255;
        ctx.currentColor[3] = mem[ptr + 3] / 255;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor3iv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentColor[0] = dv.getInt32(ptr, true) / 2147483647;
        ctx.currentColor[1] = dv.getInt32(ptr+4, true) / 2147483647;
        ctx.currentColor[2] = dv.getInt32(ptr+8, true) / 2147483647;
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4iv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentColor[0] = dv.getInt32(ptr, true) / 2147483647;
        ctx.currentColor[1] = dv.getInt32(ptr+4, true) / 2147483647;
        ctx.currentColor[2] = dv.getInt32(ptr+8, true) / 2147483647;
        ctx.currentColor[3] = dv.getInt32(ptr+12, true) / 2147483647;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor3sv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentColor[0] = dv.getInt16(ptr, true) / 32767;
        ctx.currentColor[1] = dv.getInt16(ptr+2, true) / 32767;
        ctx.currentColor[2] = dv.getInt16(ptr+4, true) / 32767;
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4sv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentColor[0] = dv.getInt16(ptr, true) / 32767;
        ctx.currentColor[1] = dv.getInt16(ptr+2, true) / 32767;
        ctx.currentColor[2] = dv.getInt16(ptr+4, true) / 32767;
        ctx.currentColor[3] = dv.getInt16(ptr+6, true) / 32767;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor3uiv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentColor[0] = dv.getUint32(ptr, true) / 4294967295;
        ctx.currentColor[1] = dv.getUint32(ptr + 4, true) / 4294967295;
        ctx.currentColor[2] = dv.getUint32(ptr + 8, true) / 4294967295;
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4uiv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentColor[0] = dv.getUint32(ptr, true) / 4294967295;
        ctx.currentColor[1] = dv.getUint32(ptr + 4, true) / 4294967295;
        ctx.currentColor[2] = dv.getUint32(ptr + 8, true) / 4294967295;
        ctx.currentColor[3] = dv.getUint32(ptr + 12, true) / 4294967295;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor3usv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentColor[0] = dv.getUint16(ptr, true) / 65535;
        ctx.currentColor[1] = dv.getUint16(ptr + 2, true) / 65535;
        ctx.currentColor[2] = dv.getUint16(ptr + 4, true) / 65535;
        ctx.currentColor[3] = 1;
        applyColorMaterial(ctx);
        return 0;
    };
    exports['glColor4usv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentColor[0] = dv.getUint16(ptr, true) / 65535;
        ctx.currentColor[1] = dv.getUint16(ptr + 2, true) / 65535;
        ctx.currentColor[2] = dv.getUint16(ptr + 4, true) / 65535;
        ctx.currentColor[3] = dv.getUint16(ptr + 6, true) / 65535;
        applyColorMaterial(ctx);
        return 0;
    };

    // glNormal variants
    exports['glNormal3f'] = (_c, _m, args): number => {
        ctx.currentNormal[0] = bitsToF32(args[0]);
        ctx.currentNormal[1] = bitsToF32(args[1]);
        ctx.currentNormal[2] = bitsToF32(args[2]);
        return 0;
    };
    exports['glNormal3fv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentNormal[0] = dv.getFloat32(ptr, true);
        ctx.currentNormal[1] = dv.getFloat32(ptr+4, true);
        ctx.currentNormal[2] = dv.getFloat32(ptr+8, true);
        return 0;
    };
    exports['glNormal3d'] = (_c, _m, args): number => {
        ctx.currentNormal[0] = bitsToF64(args[0], args[1]);
        ctx.currentNormal[1] = bitsToF64(args[2], args[3]);
        ctx.currentNormal[2] = bitsToF64(args[4], args[5]);
        return 0;
    };
    exports['glNormal3dv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentNormal[0] = dv.getFloat64(ptr, true);
        ctx.currentNormal[1] = dv.getFloat64(ptr+8, true);
        ctx.currentNormal[2] = dv.getFloat64(ptr+16, true);
        return 0;
    };
    exports['glNormal3b'] = (_c, _m, args): number => {
        ctx.currentNormal[0] = ((args[0] << 24) >> 24) / 127;
        ctx.currentNormal[1] = ((args[1] << 24) >> 24) / 127;
        ctx.currentNormal[2] = ((args[2] << 24) >> 24) / 127;
        return 0;
    };
    exports['glNormal3bv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0; const mem = getMem(ctx);
        ctx.currentNormal[0] = ((mem[ptr] << 24) >> 24) / 127;
        ctx.currentNormal[1] = ((mem[ptr + 1] << 24) >> 24) / 127;
        ctx.currentNormal[2] = ((mem[ptr + 2] << 24) >> 24) / 127;
        return 0;
    };
    exports['glNormal3i'] = (_c, _m, args): number => {
        ctx.currentNormal[0] = (args[0] | 0) / 2147483647;
        ctx.currentNormal[1] = (args[1] | 0) / 2147483647;
        ctx.currentNormal[2] = (args[2] | 0) / 2147483647;
        return 0;
    };
    exports['glNormal3iv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentNormal[0] = dv.getInt32(ptr, true) / 2147483647;
        ctx.currentNormal[1] = dv.getInt32(ptr+4, true) / 2147483647;
        ctx.currentNormal[2] = dv.getInt32(ptr+8, true) / 2147483647;
        return 0;
    };
    exports['glNormal3s'] = (_c, _m, args): number => {
        ctx.currentNormal[0] = ((args[0] << 16) >> 16) / 32767;
        ctx.currentNormal[1] = ((args[1] << 16) >> 16) / 32767;
        ctx.currentNormal[2] = ((args[2] << 16) >> 16) / 32767;
        return 0;
    };
    exports['glNormal3sv'] = (_c, _m, args): number => {
        const ptr = args[0] >>> 0;
        const dv = getMemDV(ctx);
        ctx.currentNormal[0] = dv.getInt16(ptr, true) / 32767;
        ctx.currentNormal[1] = dv.getInt16(ptr+2, true) / 32767;
        ctx.currentNormal[2] = dv.getInt16(ptr+4, true) / 32767;
        return 0;
    };

    return exports;
}

/**
 * Register Tier-0 write-buffer stubs for the highest-frequency OpenGL immediate-mode functions.
 *
 * These functions (glVertex*, glNormal*, glTexCoord*, glColor*) account for the bulk of
 * OUT-trap overhead in games using immediate mode.  Replacing them with JMP-trampoline stubs
 * saves ~75 ms/frame on a typical OpenGL game (140K glVertex3fv calls × 7 µs each).
 *
 * glEnd is ring-borne too (wbuf-state.ts), so it is applied in FIFO order right after its
 * vertices. drainWriteBuffer() runs at the top of handlePortWrite(), so every trapping call
 * (glFlush, SwapBuffers, glGet*) observes all buffered work.
 *
 * Display-list recording: each handler checks ctx.compilingList.  During GL_COMPILE the
 * args are recorded into compilingCommands and execution is skipped.  During
 * GL_COMPILE_AND_EXECUTE they are recorded AND executed.
 */
/** Returns what reads runs of these calls. */
export function registerWriteBufferGLFunctions(dispatcher: any, ctx: OpenGLContext): ImmediateRun | null {
    if (typeof dispatcher.registerWriteBufferFunction !== 'function') return null;
    // `globalThis.__noGlRingRun` gives every call to its own handler, for a comparison.
    const runs = (globalThis as { __noGlRingRun?: boolean }).__noGlRingRun ? null : new ImmediateRun(ctx);

    // GL_COMPILE = 0x1300.  Inline the constant to avoid an extra import at hot-path drain time.
    const _GL_COMPILE = 0x1300;

    // Wraps a WBUF handler to support display-list recording.
    // `readArgs` extracts the arg array from the ring buffer (same values the normal thunk
    // would pass in `args[]`).  When compiling a list we push {fn, args} and optionally
    // skip execution (GL_COMPILE).
    const reg = (name: string, argCount: number, readArgs: (mem32: Uint32Array, ptr: number) => number[], handler: WriteBufHandler, op?: RunOp) => {
        const wrapped: WriteBufHandler = (mem8, mem32, ptr) => {
            if (ctx.compilingList !== null) {
                ctx.compilingCommands.push({ fn: name, args: readArgs(mem32, ptr) });
                if (ctx.compilingListMode === _GL_COMPILE) return;
            }
            handler(mem8, mem32, ptr);
        };
        if (runs && op) bindWriteBufRun(wrapped, runs, op);
        dispatcher.registerWriteBufferFunction('opengl32', name, argCount, wrapped, true /* stdcall */);
    };

    // --- Pointer-dereference WBUF variants ---
    // These use PtrDeref trampolines that dereference the float* inline in x86,
    // writing actual float bits to the ring buffer (not the pointer).
    // Drain side is identical to the scalar variants.
    // IMPORTANT: display-list recording uses the SCALAR function name (e.g. 'glVertex3f'
    // instead of 'glVertex3fv') because the ring contains float bits, not a pointer.
    // lists.ts replay for *fv variants treats args[0] as a pointer — using the scalar
    // name ensures the replay switch-case interprets the args as float bits correctly.
    if (typeof dispatcher.registerPtrDerefWriteBufferFunction === 'function') {
        const regPd = (name: string, scalarName: string, floatCount: number, readArgs: (mem32: Uint32Array, ptr: number) => number[], handler: WriteBufHandler, op?: RunOp) => {
            const wrapped: WriteBufHandler = (mem8, mem32, ptr) => {
                if (ctx.compilingList !== null) {
                    ctx.compilingCommands.push({ fn: scalarName, args: readArgs(mem32, ptr) });
                    if (ctx.compilingListMode === _GL_COMPILE) return;
                }
                handler(mem8, mem32, ptr);
            };
            if (runs && op) bindWriteBufRun(wrapped, runs, op);
            dispatcher.registerPtrDerefWriteBufferFunction('opengl32', name, floatCount, wrapped, true /* stdcall */);
        };

        // glVertex3fv(const GLfloat *v) — ring contains 3 float bits, record as glVertex3f
        regPd('glVertex3fv', 'glVertex3f', 3,
            (m32, p) => [m32[p >> 2], m32[(p + 4) >> 2], m32[(p + 8) >> 2]],
            (_mem8, mem32, ptr) => {
                pushVertex(ctx,
                    bitsToF32(mem32[ptr >> 2]),
                    bitsToF32(mem32[(ptr + 4) >> 2]),
                    bitsToF32(mem32[(ptr + 8) >> 2]),
                    1);
            }, RunOp.VERTEX3);

        // glNormal3fv(const GLfloat *v) — ring contains 3 float bits, record as glNormal3f
        regPd('glNormal3fv', 'glNormal3f', 3,
            (m32, p) => [m32[p >> 2], m32[(p + 4) >> 2], m32[(p + 8) >> 2]],
            (_mem8, mem32, ptr) => {
                ctx.currentNormal[0] = bitsToF32(mem32[ptr >> 2]);
                ctx.currentNormal[1] = bitsToF32(mem32[(ptr + 4) >> 2]);
                ctx.currentNormal[2] = bitsToF32(mem32[(ptr + 8) >> 2]);
            }, RunOp.NORMAL3);

        if ((globalThis as { __noGlColorPtrDerefWbuf?: boolean }).__noGlColorPtrDerefWbuf !== true) {
        // glColor4ubv(const GLubyte *v) — ring contains the 4 bytes as one dword (r in the low
        // byte), record as glColor4ub with one byte per argument word.
        regPd('glColor4ubv', 'glColor4ub', 1,
            (m32, p) => { const c = m32[p >> 2]; return [c & 0xFF, (c >>> 8) & 0xFF, (c >>> 16) & 0xFF, c >>> 24]; },
            (_mem8, mem32, ptr) => {
                const c = mem32[ptr >> 2];
                ctx.currentColor[0] = (c & 0xFF) / 255;
                ctx.currentColor[1] = ((c >>> 8) & 0xFF) / 255;
                ctx.currentColor[2] = ((c >>> 16) & 0xFF) / 255;
                ctx.currentColor[3] = (c >>> 24) / 255;
                applyColorMaterial(ctx);
            }, RunOp.COLOR4UBV);

        // glColor4fv(const GLfloat *v) — ring contains 4 float bits, record as glColor4f
        regPd('glColor4fv', 'glColor4f', 4,
            (m32, p) => [m32[p >> 2], m32[(p + 4) >> 2], m32[(p + 8) >> 2], m32[(p + 12) >> 2]],
            (_mem8, mem32, ptr) => {
                ctx.currentColor[0] = bitsToF32(mem32[ptr >> 2]);
                ctx.currentColor[1] = bitsToF32(mem32[(ptr + 4) >> 2]);
                ctx.currentColor[2] = bitsToF32(mem32[(ptr + 8) >> 2]);
                ctx.currentColor[3] = bitsToF32(mem32[(ptr + 12) >> 2]);
                applyColorMaterial(ctx);
            }, RunOp.COLOR4F);

        // glColor3fv(const GLfloat *v) — ring contains 3 float bits, record as glColor3f
        regPd('glColor3fv', 'glColor3f', 3,
            (m32, p) => [m32[p >> 2], m32[(p + 4) >> 2], m32[(p + 8) >> 2]],
            (_mem8, mem32, ptr) => {
                ctx.currentColor[0] = bitsToF32(mem32[ptr >> 2]);
                ctx.currentColor[1] = bitsToF32(mem32[(ptr + 4) >> 2]);
                ctx.currentColor[2] = bitsToF32(mem32[(ptr + 8) >> 2]);
                ctx.currentColor[3] = 1.0;
                applyColorMaterial(ctx);
            }, RunOp.COLOR3F);

        }

        // glTexCoord2fv(const GLfloat *v) — ring contains 2 float bits, record as glTexCoord2f
        regPd('glTexCoord2fv', 'glTexCoord2f', 2,
            (m32, p) => [m32[p >> 2], m32[(p + 4) >> 2]],
            (_mem8, mem32, ptr) => {
                const tc = ctx.currentTexCoord[0];
                tc[0] = bitsToF32(mem32[ptr >> 2]);
                tc[1] = bitsToF32(mem32[(ptr + 4) >> 2]);
                tc[2] = 0; tc[3] = 1;
            }, RunOp.TEXCOORD2);
    }

    // --- glBegin (mode) ---
    // Safe on the ring even though glEnd stays an OUT trap: the ring is FIFO and
    // glEnd's trap drains it before running, so Begin still precedes its vertices.
    reg('glBegin', 1,
        (m32, p) => [m32[p >> 2]],
        (_mem8, mem32, ptr) => {
            beginPrimitive(ctx, mem32[ptr >> 2] >>> 0);
        }, RunOp.BEGIN);

    // --- glVertex3f (x, y, z) ---
    reg('glVertex3f', 3,
        (m32, p) => [m32[p >> 2], m32[(p + 4) >> 2], m32[(p + 8) >> 2]],
        (_mem8, mem32, ptr) => {
            pushVertex(ctx,
                bitsToF32(mem32[ptr >> 2]),
                bitsToF32(mem32[(ptr + 4) >> 2]),
                bitsToF32(mem32[(ptr + 8) >> 2]),
                1);
        }, RunOp.VERTEX3);

    // --- glVertex2f (x, y) ---
    reg('glVertex2f', 2,
        (m32, p) => [m32[p >> 2], m32[(p + 4) >> 2]],
        (_mem8, mem32, ptr) => {
            pushVertex(ctx, bitsToF32(mem32[ptr >> 2]), bitsToF32(mem32[(ptr + 4) >> 2]), 0, 1);
        }, RunOp.VERTEX2);

    // --- glNormal3f (nx, ny, nz) ---
    reg('glNormal3f', 3,
        (m32, p) => [m32[p >> 2], m32[(p + 4) >> 2], m32[(p + 8) >> 2]],
        (_mem8, mem32, ptr) => {
            ctx.currentNormal[0] = bitsToF32(mem32[ptr >> 2]);
            ctx.currentNormal[1] = bitsToF32(mem32[(ptr + 4) >> 2]);
            ctx.currentNormal[2] = bitsToF32(mem32[(ptr + 8) >> 2]);
        }, RunOp.NORMAL3);

    // --- glTexCoord2f (s, t) ---
    reg('glTexCoord2f', 2,
        (m32, p) => [m32[p >> 2], m32[(p + 4) >> 2]],
        (_mem8, mem32, ptr) => {
            const tc = ctx.currentTexCoord[0];
            tc[0] = bitsToF32(mem32[ptr >> 2]);
            tc[1] = bitsToF32(mem32[(ptr + 4) >> 2]);
            tc[2] = 0; tc[3] = 1;
        }, RunOp.TEXCOORD2);

    // --- glColor4f (r, g, b, a) ---
    reg('glColor4f', 4,
        (m32, p) => [m32[p >> 2], m32[(p + 4) >> 2], m32[(p + 8) >> 2], m32[(p + 12) >> 2]],
        (_mem8, mem32, ptr) => {
            ctx.currentColor[0] = bitsToF32(mem32[ptr >> 2]);
            ctx.currentColor[1] = bitsToF32(mem32[(ptr + 4) >> 2]);
            ctx.currentColor[2] = bitsToF32(mem32[(ptr + 8) >> 2]);
            ctx.currentColor[3] = bitsToF32(mem32[(ptr + 12) >> 2]);
            applyColorMaterial(ctx);
        }, RunOp.COLOR4F);

    // --- glColor3f (r, g, b) ---
    reg('glColor3f', 3,
        (m32, p) => [m32[p >> 2], m32[(p + 4) >> 2], m32[(p + 8) >> 2]],
        (_mem8, mem32, ptr) => {
            ctx.currentColor[0] = bitsToF32(mem32[ptr >> 2]);
            ctx.currentColor[1] = bitsToF32(mem32[(ptr + 4) >> 2]);
            ctx.currentColor[2] = bitsToF32(mem32[(ptr + 8) >> 2]);
            ctx.currentColor[3] = 1.0;
            applyColorMaterial(ctx);
        }, RunOp.COLOR3F);

    // --- glColor3ub (r, g, b) — like glColor4ub below ---
    reg('glColor3ub', 3,
        (m32, p) => [m32[p >> 2], m32[(p + 4) >> 2], m32[(p + 8) >> 2]],
        (_mem8, mem32, ptr) => {
            ctx.currentColor[0] = (mem32[ptr >> 2] & 0xFF) / 255;
            ctx.currentColor[1] = (mem32[(ptr + 4) >> 2] & 0xFF) / 255;
            ctx.currentColor[2] = (mem32[(ptr + 8) >> 2] & 0xFF) / 255;
            ctx.currentColor[3] = 1;
            applyColorMaterial(ctx);
        }, RunOp.COLOR3UB);

    // --- glColor4ub (r, g, b, a) — byte args packed as separate u32 words in ring buffer ---
    reg('glColor4ub', 4,
        (m32, p) => [m32[p >> 2], m32[(p + 4) >> 2], m32[(p + 8) >> 2], m32[(p + 12) >> 2]],
        (_mem8, mem32, ptr) => {
            ctx.currentColor[0] = (mem32[ptr >> 2] & 0xFF) / 255;
            ctx.currentColor[1] = (mem32[(ptr + 4) >> 2] & 0xFF) / 255;
            ctx.currentColor[2] = (mem32[(ptr + 8) >> 2] & 0xFF) / 255;
            ctx.currentColor[3] = (mem32[(ptr + 12) >> 2] & 0xFF) / 255;
            applyColorMaterial(ctx);
        }, RunOp.COLOR4UB);

    Logger.log(LogCategory.SYSTEM,
        'Registered Tier-0 write-buffer stubs for OpenGL immediate-mode functions');
    return runs;
}
