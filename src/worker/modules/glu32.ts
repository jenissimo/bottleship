/**
 * GLU32 — OpenGL Utility Library
 *
 * Implements gluPerspective, gluOrtho2D, gluLookAt, gluBuild1DMipmaps,
 * gluBuild2DMipmaps, gluScaleImage, gluProject, gluUnProject and quadrics.
 *
 * All matrix functions operate on the opengl32 context's current matrix stack.
 */

import { IModule } from "../core/module";
import { Process } from "../core/process";
import { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { Logger, LogCategory } from "../core/logger";
import { Mem } from "../core/memory/mem-accessor";
import { System } from "../core/system";
import type { OpenGL32 } from "./opengl32";
import { bitsToF64, pushF64 } from "./opengl32/by-value";
import { maxTextureSize } from "./opengl32/capabilities";
import { canConvert, decodePixels, pixelError, unpackStore } from "./opengl32/client-pixels";
import { GL_COMPILE, GL_INVALID_ENUM, GL_INVALID_OPERATION } from "./opengl32/constants";
import { boundTextureStorageId, mat4Multiply } from "./opengl32/context";
import {
    cylinder, disk, drawQuadric, GLU_FILL, GLU_FLAT, GLU_INSIDE, GLU_LINE, GLU_NONE, GLU_OUTSIDE, GLU_POINT, GLU_SILHOUETTE, GLU_SMOOTH, NEW_QUADRIC, sphere, type GluQuadric, type QuadricSurface,
} from "./opengl32/glu-quadrics";
import { GLU_INVALID_ENUM, GLU_INVALID_VALUE, scaleImage } from "./opengl32/glu-scale-image";
import { halveTexels, scaleTexels } from "./opengl32/mipmaps";
import { fail } from "./opengl32/objects";
import { applyInternalFormatComponents, resolveTexImage2DInternalFormat, textureObject } from "./opengl32/texture";
import { dimensionsOf, imageTargetOf, sidesOf } from "./opengl32/texture-object";

// ---- f64 argument reader (each double = 2 DWORD slots in stdcall) ----

function readF64(args: number[], slot: number): number {
    return bitsToF64(args[slot], args[slot + 1]);
}

// ---- Matrix helpers (column-major) ----

function mat4Frustum(
    out: Float32Array,
    left: number, right: number, bottom: number, top: number, near: number, far: number,
): void {
    const rl = right - left;
    const tb = top - bottom;
    const fn = far - near;
    out.fill(0);
    out[0] = (2 * near) / rl;
    out[5] = (2 * near) / tb;
    out[8] = (right + left) / rl;
    out[9] = (top + bottom) / tb;
    out[10] = -(far + near) / fn;
    out[11] = -1;
    out[14] = -(2 * far * near) / fn;
}

function mat4Ortho(
    out: Float32Array,
    left: number, right: number, bottom: number, top: number, near: number, far: number,
): void {
    const rl = right - left;
    const tb = top - bottom;
    const fn = far - near;
    out.fill(0);
    out[0] = 2 / rl;
    out[5] = 2 / tb;
    out[10] = -2 / fn;
    out[12] = -(right + left) / rl;
    out[13] = -(top + bottom) / tb;
    out[14] = -(far + near) / fn;
    out[15] = 1;
}

/** @transient(matrix scratch, fully written before each multiply) */
const _tempMat = new Float32Array(16);
// @transient(scratch output of gluPickMatrix, overwritten on every call)
const _pickOut = new Float32Array(16);

function multiplyCurrentMatrix(process: Process, temp: Float32Array): void {
    const gl32 = process.getModule("opengl32") as OpenGL32 | undefined;
    const ctx = gl32?.getContext();
    if (!ctx) return;
    if (ctx.immediateMode) { fail(ctx, GL_INVALID_OPERATION); return; }
    if (ctx.compilingList !== null && !ctx.replayingList) {
        // For a list this is the glMultMatrix that GLU calls.
        ctx.compilingCommands.push({ fn: "glMultMatrixf", args: [0], data: new Uint8Array(temp.slice().buffer), pointers: [0, 0] });
        if (ctx.compilingListMode === GL_COMPILE) return;
    }
    const cur = ctx.currentMatrix();
    const result = new Float32Array(16);
    mat4Multiply(result, cur, temp);
    cur.set(result);
}

// ---- Mipmaps ----

/** The power of two that GLU scales an edge of an image to. */
function nearestTextureSize(size: number, largest: number): number {
    const lower = 2 ** Math.floor(Math.log2(size));
    return Math.min(size >= lower * 1.5 ? lower * 2 : lower, largest);
}

const GLU_INVALID_OPERATION = 100904;
const GLU_ERROR = 100103;
const GLU_VERSION = 100800, GLU_EXTENSIONS = 100801;
// ---- GLU error strings ----

const GLU_ERRORS: Record<number, string> = {
    0: "no error",
    0x0500: "invalid enumerant",
    0x0501: "invalid value",
    0x0502: "invalid operation",
    0x0503: "stack overflow",
    0x0504: "stack underflow",
    0x0505: "out of memory",
    [GLU_INVALID_ENUM]: "invalid enumerant",
    [GLU_INVALID_VALUE]: "invalid value",
    100902: "out of memory",
};

/** A text for the program, which ends with a zero. */
function keepText(process: Process, text: string): number {
    const at = process.memory.alloc(text.length + 1), mem = process.getCurrentMemory();
    for (let i = 0; i < text.length; i++) mem[at + i] = text.charCodeAt(i);
    mem[at + text.length] = 0;
    return at;
}

// ---- Quadric state ----

function quadricError(name: string, error: number): 0 {
    Logger.warn(LogCategory.SYSTEM, `GLU32: ${name}: ${GLU_ERRORS[error]}`);
    return 0;
}

export interface GluState {
    nextQuadricId: number;
    quadrics: Array<[number, GluQuadric]>;
}

/** @participant(opengl32) */
let nextQuadricId = 1;
/** @participant(opengl32) */
const quadrics = new Map<number, GluQuadric>();

export function captureGluState(): GluState {
    return {
        nextQuadricId,
        quadrics: [...quadrics].map(([id, q]) => [id, { normals: q.normals, texture: q.texture, orientation: q.orientation, drawStyle: q.drawStyle }]),
    };
}

export function restoreGluState(state: GluState): void {
    quadrics.clear();
    for (const [id, q] of state.quadrics) {
        quadrics.set(id, { normals: q.normals, texture: q.texture, orientation: q.orientation, drawStyle: q.drawStyle });
    }
    nextQuadricId = state.nextQuadricId;
}

export class Glu32 implements IModule {
    name = "glu32";
    exports: Record<string, ThunkImplementation> = {};
    private errorStringPtrs = new Map<number, number>();
    private gluStringPtr = 0;

    initialize(process: Process): void {
        // GLU picking post-multiplies the current matrix by translation * scale.
        // Arguments remain raw stdcall words, as for the other GLU double APIs.
        this.exports["gluPickMatrix"] = (_ctx, _mem, args) => {
            const x = readF64(args, 0), y = readF64(args, 2);
            const width = readF64(args, 4), height = readF64(args, 6);
            if (width <= 0 || height <= 0) return 0;
            const gl = process.getModule("opengl32") as OpenGL32 | undefined;
            const ctx = gl?.getContext();
            if (!gl || !ctx) return 0;
            if (ctx.immediateMode) { ctx.error = 0x0502 /* GL_INVALID_OPERATION */; return 0; }
            const ptr = args[8] >>> 0, mem = process.getCurrentMemory();
            if (!ptr || ptr + 16 > mem.byteLength) return 0;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const vx = view.getInt32(ptr, true), vy = view.getInt32(ptr + 4, true);
            const vw = view.getInt32(ptr + 8, true), vh = view.getInt32(ptr + 12, true);
            if (ctx.compilingList !== null && !ctx.replayingList) {
                // GLU expands into GL matrix operations. Let the existing wrappers
                // own scalar arguments and honor COMPILE / COMPILE_AND_EXECUTE;
                // never retain the caller's viewport pointer in the display list.
                const words = (x: number, y: number, z: number): number[] => {
                    const out: number[] = [];
                    for (const value of [x, y, z]) pushF64(out, value);
                    return out;
                };
                gl.exports["glTranslated"]!(_ctx, mem, words((vw + 2 * (vx - x)) / width, (vh + 2 * (vy - y)) / height, 0));
                gl.exports["glScaled"]!(_ctx, mem, words(vw / width, vh / height, 1));
                return 0;
            }
            _tempMat.fill(0);
            _tempMat[0] = vw / width;
            _tempMat[5] = vh / height;
            _tempMat[10] = _tempMat[15] = 1;
            _tempMat[12] = (vw + 2 * (vx - x)) / width;
            _tempMat[13] = (vh + 2 * (vy - y)) / height;
            const cur = ctx.currentMatrix();
            mat4Multiply(_pickOut, cur, _tempMat);
            cur.set(_pickOut);
            return 0;
        };


        // ==================== gluPerspective ====================
        // void gluPerspective(GLdouble fovy, GLdouble aspect, GLdouble zNear, GLdouble zFar)
        // Each GLdouble = 2 DWORD slots → 8 args total
        this.exports["gluPerspective"] = (_ctx, _mem, args) => {
            const fovy = readF64(args, 0);
            const aspect = readF64(args, 2);
            const zNear = readF64(args, 4);
            const zFar = readF64(args, 6);

            const radFovy = fovy * (Math.PI / 180);
            const f = 1.0 / Math.tan(radFovy / 2);
            const nf = zNear - zFar;
            // Without a frustum GLU leaves the matrix alone.
            if (nf === 0 || aspect === 0 || Math.sin(radFovy / 2) === 0) return 0;

            _tempMat.fill(0);
            _tempMat[0] = f / aspect;
            _tempMat[5] = f;
            _tempMat[10] = (zFar + zNear) / nf;
            _tempMat[11] = -1;
            _tempMat[14] = (2 * zFar * zNear) / nf;

            multiplyCurrentMatrix(process, _tempMat);
            return 0;
        };

        // ==================== gluOrtho2D ====================
        // void gluOrtho2D(GLdouble left, GLdouble right, GLdouble bottom, GLdouble top)
        this.exports["gluOrtho2D"] = (_ctx, _mem, args) => {
            const left = readF64(args, 0);
            const right = readF64(args, 2);
            const bottom = readF64(args, 4);
            const top = readF64(args, 6);
            mat4Ortho(_tempMat, left, right, bottom, top, -1, 1);
            multiplyCurrentMatrix(process, _tempMat);
            return 0;
        };

        // ==================== gluLookAt ====================
        // void gluLookAt(eyeX,eyeY,eyeZ, centerX,centerY,centerZ, upX,upY,upZ)
        // 9 doubles = 18 DWORD args
        this.exports["gluLookAt"] = (_ctx, _mem, args) => {
            const eyeX = readF64(args, 0);
            const eyeY = readF64(args, 2);
            const eyeZ = readF64(args, 4);
            const centerX = readF64(args, 6);
            const centerY = readF64(args, 8);
            const centerZ = readF64(args, 10);
            const upX = readF64(args, 12);
            const upY = readF64(args, 14);
            const upZ = readF64(args, 16);

            // Forward = normalize(center - eye)
            let fx = centerX - eyeX, fy = centerY - eyeY, fz = centerZ - eyeZ;
            let flen = Math.sqrt(fx * fx + fy * fy + fz * fz);
            if (flen > 1e-10) { flen = 1 / flen; fx *= flen; fy *= flen; fz *= flen; }

            // Side = normalize(forward x up)
            let sx = fy * upZ - fz * upY;
            let sy = fz * upX - fx * upZ;
            let sz = fx * upY - fy * upX;
            let slen = Math.sqrt(sx * sx + sy * sy + sz * sz);
            if (slen > 1e-10) { slen = 1 / slen; sx *= slen; sy *= slen; sz *= slen; }

            // Recompute up = side x forward
            const ux = sy * fz - sz * fy;
            const uy = sz * fx - sx * fz;
            const uz = sx * fy - sy * fx;

            // Column-major rotation matrix
            _tempMat[0] = sx;   _tempMat[1] = ux;   _tempMat[2] = -fx;  _tempMat[3] = 0;
            _tempMat[4] = sy;   _tempMat[5] = uy;   _tempMat[6] = -fy;  _tempMat[7] = 0;
            _tempMat[8] = sz;   _tempMat[9] = uz;   _tempMat[10] = -fz; _tempMat[11] = 0;
            _tempMat[12] = -(sx * eyeX + sy * eyeY + sz * eyeZ);
            _tempMat[13] = -(ux * eyeX + uy * eyeY + uz * eyeZ);
            _tempMat[14] = -(-fx * eyeX + -fy * eyeY + -fz * eyeZ);
            _tempMat[15] = 1;

            multiplyCurrentMatrix(process, _tempMat);
            return 0;
        };

        // ==================== gluBuild1DMipmaps, gluBuild2DMipmaps ====================
        // int gluBuild2DMipmaps(GLenum target, GLint internalFormat, GLsizei width, GLsizei height,
        //                       GLenum format, GLenum type, const void* data); the other one has no height
        const buildMipmaps = (dimensions: 1 | 2, args: readonly number[]): number => {
            const place = imageTargetOf(args[0] >>> 0);
            const internalFormat = resolveTexImage2DInternalFormat(args[1] | 0);
            const width = args[2] | 0;
            const height = dimensions > 1 ? args[3] | 0 : 1;
            const format = args[2 + dimensions] >>> 0;
            const type = args[3 + dimensions] >>> 0;
            const dataPtr = args[4 + dimensions] >>> 0;

            if (!place || dimensionsOf(place.target) !== dimensions || dataPtr === 0) return 0;
            if (width < 1 || height < 1) return GLU_INVALID_VALUE;
            const gl32 = process.getModule("opengl32") as OpenGL32 | undefined;
            const ctx = gl32?.getContext();
            if (!ctx) return 0;
            const error = pixelError(ctx, format, type);
            if (error) return error === GL_INVALID_ENUM ? GLU_INVALID_ENUM : GLU_INVALID_OPERATION;
            if (!canConvert(format, type)) return 0;

            let texels = decodePixels(process.getCurrentMemory(), dataPtr, width, height, format, type, unpackStore(ctx));
            applyInternalFormatComponents(texels, internalFormat);
            const largest = maxTextureSize(ctx);
            let w = nearestTextureSize(width, largest), h = nearestTextureSize(height, largest);
            if (w !== width || h !== height) texels = scaleTexels(texels, width, height, w, h);

            const { target, side } = place, sides = sidesOf(target);
            const texture = textureObject(ctx, boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit], target), target);
            for (let level = 0; ; level++) {
                ctx.commands.textureChanges.setImage(texture, level * sides + side, { width: w, height: h, internalFormat, data: texels });
                if (w === 1 && h === 1) break;
                texels = halveTexels(texels, w, h);
                w = Math.max(1, w >> 1);
                h = Math.max(1, h >> 1);
            }
            ctx.frameSnapshot.texUploads++;
            return 0;
        };
        this.exports["gluBuild1DMipmaps"] = (_ctx, _mem, args) => buildMipmaps(1, args);
        this.exports["gluBuild2DMipmaps"] = (_ctx, _mem, args) => buildMipmaps(2, args);
        // ==================== gluScaleImage ====================
        this.exports["gluScaleImage"] = (_ctx, _mem, args) => {
            const ctx = (process.getModule("opengl32") as OpenGL32 | undefined)?.getContext();
            return ctx ? scaleImage(ctx, args) : 0;
        };

        // ==================== gluProject ====================
        // int gluProject(objX,objY,objZ, model[16], proj[16], viewport[4], *winX, *winY, *winZ)
        // 3 doubles (6 slots) + 4 ptrs = 10 DWORD args
        this.exports["gluProject"] = (_ctx, _mem, args) => {
            const objX = readF64(args, 0);
            const objY = readF64(args, 2);
            const objZ = readF64(args, 4);
            const modelPtr = args[6] >>> 0;
            const projPtr = args[7] >>> 0;
            const viewPtr = args[8] >>> 0;
            const winXPtr = args[9] >>> 0;
            const winYPtr = args[10] >>> 0;
            const winZPtr = args[11] >>> 0;

            const mem = process.getCurrentMemory();
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

            // Read model and proj as f64 column-major matrices
            const model = new Float64Array(16);
            const proj = new Float64Array(16);
            for (let ii = 0; ii < 16; ii++) {
                model[ii] = view.getFloat64(modelPtr + ii * 8, true);
                proj[ii] = view.getFloat64(projPtr + ii * 8, true);
            }

            // Read viewport
            const vpX = view.getInt32(viewPtr, true);
            const vpY = view.getInt32(viewPtr + 4, true);
            const vpW = view.getInt32(viewPtr + 8, true);
            const vpH = view.getInt32(viewPtr + 12, true);

            // Transform: v = proj * model * [objX, objY, objZ, 1]
            // model * obj
            const ex = model[0] * objX + model[4] * objY + model[8] * objZ + model[12];
            const ey = model[1] * objX + model[5] * objY + model[9] * objZ + model[13];
            const ez = model[2] * objX + model[6] * objY + model[10] * objZ + model[14];
            const ew = model[3] * objX + model[7] * objY + model[11] * objZ + model[15];
            // proj * eye
            let cx = proj[0] * ex + proj[4] * ey + proj[8] * ez + proj[12] * ew;
            let cy = proj[1] * ex + proj[5] * ey + proj[9] * ez + proj[13] * ew;
            let cz = proj[2] * ex + proj[6] * ey + proj[10] * ez + proj[14] * ew;
            const cw = proj[3] * ex + proj[7] * ey + proj[11] * ez + proj[15] * ew;

            if (Math.abs(cw) < 1e-12) return 0; // GL_FALSE

            cx /= cw; cy /= cw; cz /= cw;
            // Map to window
            const winX = vpX + vpW * (cx * 0.5 + 0.5);
            const winY = vpY + vpH * (cy * 0.5 + 0.5);
            const winZ = cz * 0.5 + 0.5;

            if (winXPtr) view.setFloat64(winXPtr, winX, true);
            if (winYPtr) view.setFloat64(winYPtr, winY, true);
            if (winZPtr) view.setFloat64(winZPtr, winZ, true);
            return 1; // GL_TRUE
        };

        // ==================== gluUnProject ====================
        this.exports["gluUnProject"] = (_ctx, _mem, args) => {
            const winX = readF64(args, 0);
            const winY = readF64(args, 2);
            const winZ = readF64(args, 4);
            const modelPtr = args[6] >>> 0;
            const projPtr = args[7] >>> 0;
            const viewPtr = args[8] >>> 0;
            const objXPtr = args[9] >>> 0;
            const objYPtr = args[10] >>> 0;
            const objZPtr = args[11] >>> 0;

            const mem = process.getCurrentMemory();
            const dview = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

            const model = new Float64Array(16);
            const proj = new Float64Array(16);
            for (let ii = 0; ii < 16; ii++) {
                model[ii] = dview.getFloat64(modelPtr + ii * 8, true);
                proj[ii] = dview.getFloat64(projPtr + ii * 8, true);
            }

            const vpX = dview.getInt32(viewPtr, true);
            const vpY = dview.getInt32(viewPtr + 4, true);
            const vpW = dview.getInt32(viewPtr + 8, true);
            const vpH = dview.getInt32(viewPtr + 12, true);

            // Compute A = proj * model
            const A = new Float64Array(16);
            for (let col = 0; col < 4; col++) {
                for (let row = 0; row < 4; row++) {
                    let sum = 0;
                    for (let k = 0; k < 4; k++) sum += proj[k * 4 + row] * model[col * 4 + k];
                    A[col * 4 + row] = sum;
                }
            }

            // Invert A
            const inv = invert4x4(A);
            if (!inv) return 0; // GL_FALSE

            // Normalized device coords
            const ndcX = (winX - vpX) / vpW * 2 - 1;
            const ndcY = (winY - vpY) / vpH * 2 - 1;
            const ndcZ = winZ * 2 - 1;

            const ox = inv[0] * ndcX + inv[4] * ndcY + inv[8] * ndcZ + inv[12];
            const oy = inv[1] * ndcX + inv[5] * ndcY + inv[9] * ndcZ + inv[13];
            const oz = inv[2] * ndcX + inv[6] * ndcY + inv[10] * ndcZ + inv[14];
            const ow = inv[3] * ndcX + inv[7] * ndcY + inv[11] * ndcZ + inv[15];

            if (Math.abs(ow) < 1e-12) return 0;

            if (objXPtr) dview.setFloat64(objXPtr, ox / ow, true);
            if (objYPtr) dview.setFloat64(objYPtr, oy / ow, true);
            if (objZPtr) dview.setFloat64(objZPtr, oz / ow, true);
            return 1; // GL_TRUE
        };

        // ==================== Quadric Objects ====================
        this.exports["gluNewQuadric"] = () => {
            const id = nextQuadricId++;
            quadrics.set(id, { ...NEW_QUADRIC });
            return id;
        };
        this.exports["gluDeleteQuadric"] = (_ctx, _mem, args) => { quadrics.delete(args[0] >>> 0); return 0; };
        const setQuadric = (name: string, values: readonly number[], set: (quadric: GluQuadric, value: number) => void): void => {
            this.exports[name] = (_ctx, _mem, args) => {
                const quadric = quadrics.get(args[0] >>> 0), value = args[1] >>> 0;
                if (!quadric) return 0;
                if (!values.includes(value)) return quadricError(name, GLU_INVALID_ENUM);
                set(quadric, value);
                return 0;
            };
        };
        setQuadric("gluQuadricNormals", [GLU_SMOOTH, GLU_FLAT, GLU_NONE], (quadric, value) => { quadric.normals = value; });
        setQuadric("gluQuadricOrientation", [GLU_OUTSIDE, GLU_INSIDE], (quadric, value) => { quadric.orientation = value; });
        setQuadric("gluQuadricDrawStyle", [GLU_POINT, GLU_LINE, GLU_FILL, GLU_SILHOUETTE], (quadric, value) => { quadric.drawStyle = value; });
        this.exports["gluQuadricTexture"] = (_ctx, _mem, args) => {
            const quadric = quadrics.get(args[0] >>> 0);
            if (quadric) quadric.texture = (args[1] & 0xFF) !== 0;
            return 0;
        };
        // Errors of quadrics go to the log only.
        setQuadric("gluQuadricCallback", [GLU_ERROR], () => {});

        const drawsQuadric = (name: string, surface: (args: number[]) => QuadricSurface | null): void => {
            this.exports[name] = (sysCtx, mem, args) => {
                const quadric = quadrics.get(args[0] >>> 0), gl = process.getModule("opengl32") as OpenGL32 | undefined;
                if (!quadric || !gl) return 0;
                const shape = surface(args);
                if (!shape) return quadricError(name, GLU_INVALID_VALUE);
                drawQuadric(gl.exports, sysCtx, mem, quadric, shape);
                return 0;
            };
        };
        drawsQuadric("gluSphere", args => sphere(readF64(args, 1), args[3] | 0, args[4] | 0));
        drawsQuadric("gluCylinder", args => cylinder(readF64(args, 1), readF64(args, 3), readF64(args, 5), args[7] | 0, args[8] | 0));
        drawsQuadric("gluDisk", args => disk(readF64(args, 1), readF64(args, 3), args[5] | 0, args[6] | 0, 0, 360));
        drawsQuadric("gluPartialDisk", args => disk(readF64(args, 1), readF64(args, 3), args[5] | 0, args[6] | 0, readF64(args, 7), readF64(args, 9)));

        // ==================== Error/String ====================
        this.exports["gluErrorString"] = (_ctx, _mem, args) => {
            const error = args[0] >>> 0;
            let ptr = this.errorStringPtrs.get(error);
            if (!GLU_ERRORS[error]) return 0;
            if (!ptr) this.errorStringPtrs.set(error, ptr = keepText(process, GLU_ERRORS[error]));
            return ptr;
        };

        this.exports["gluGetString"] = (_ctx, _mem, args) => {
            const name = args[0] >>> 0, version = "1.2.2.0 Microsoft Corporation";
            if (name !== GLU_VERSION && name !== GLU_EXTENSIONS) return 0;
            if (!this.gluStringPtr) this.gluStringPtr = keepText(process, version);
            // There are no extensions, and the end of the version is an empty text.
            return this.gluStringPtr + (name === GLU_EXTENSIONS ? version.length : 0);
        };

        // ==================== NURBS stubs ====================
        this.exports["gluNewNurbsRenderer"] = () => 0xDEAD0001;
        this.exports["gluDeleteNurbsRenderer"] = () => 0;
        this.exports["gluNurbsProperty"] = () => 0;

        // ==================== Tesselator stubs ====================
        this.exports["gluNewTess"] = () => 0xDEAD0002;
        this.exports["gluDeleteTess"] = () => 0;
    }

    reset(): void {
        quadrics.clear();
        nextQuadricId = 1;
        this.dropCachedStrings();
    }

    dropCachedStrings(): void {
        this.errorStringPtrs.clear();
        this.gluStringPtr = 0;
    }
}

// ---- 4x4 matrix inversion (column-major f64) ----

function invert4x4(m: Float64Array): Float64Array | null {
    const inv = new Float64Array(16);
    const s = m;

    inv[0] = s[5]*s[10]*s[15] - s[5]*s[11]*s[14] - s[9]*s[6]*s[15] + s[9]*s[7]*s[14] + s[13]*s[6]*s[11] - s[13]*s[7]*s[10];
    inv[4] = -s[4]*s[10]*s[15] + s[4]*s[11]*s[14] + s[8]*s[6]*s[15] - s[8]*s[7]*s[14] - s[12]*s[6]*s[11] + s[12]*s[7]*s[10];
    inv[8] = s[4]*s[9]*s[15] - s[4]*s[11]*s[13] - s[8]*s[5]*s[15] + s[8]*s[7]*s[13] + s[12]*s[5]*s[11] - s[12]*s[7]*s[9];
    inv[12] = -s[4]*s[9]*s[14] + s[4]*s[10]*s[13] + s[8]*s[5]*s[14] - s[8]*s[6]*s[13] - s[12]*s[5]*s[10] + s[12]*s[6]*s[9];
    inv[1] = -s[1]*s[10]*s[15] + s[1]*s[11]*s[14] + s[9]*s[2]*s[15] - s[9]*s[3]*s[14] - s[13]*s[2]*s[11] + s[13]*s[3]*s[10];
    inv[5] = s[0]*s[10]*s[15] - s[0]*s[11]*s[14] - s[8]*s[2]*s[15] + s[8]*s[3]*s[14] + s[12]*s[2]*s[11] - s[12]*s[3]*s[10];
    inv[9] = -s[0]*s[9]*s[15] + s[0]*s[11]*s[13] + s[8]*s[1]*s[15] - s[8]*s[3]*s[13] - s[12]*s[1]*s[11] + s[12]*s[3]*s[9];
    inv[13] = s[0]*s[9]*s[14] - s[0]*s[10]*s[13] - s[8]*s[1]*s[14] + s[8]*s[2]*s[13] + s[12]*s[1]*s[10] - s[12]*s[2]*s[9];
    inv[2] = s[1]*s[6]*s[15] - s[1]*s[7]*s[14] - s[5]*s[2]*s[15] + s[5]*s[3]*s[14] + s[13]*s[2]*s[7] - s[13]*s[3]*s[6];
    inv[6] = -s[0]*s[6]*s[15] + s[0]*s[7]*s[14] + s[4]*s[2]*s[15] - s[4]*s[3]*s[14] - s[12]*s[2]*s[7] + s[12]*s[3]*s[6];
    inv[10] = s[0]*s[5]*s[15] - s[0]*s[7]*s[13] - s[4]*s[1]*s[15] + s[4]*s[3]*s[13] + s[12]*s[1]*s[7] - s[12]*s[3]*s[5];
    inv[14] = -s[0]*s[5]*s[14] + s[0]*s[6]*s[13] + s[4]*s[1]*s[14] - s[4]*s[2]*s[13] - s[12]*s[1]*s[6] + s[12]*s[2]*s[5];
    inv[3] = -s[1]*s[6]*s[11] + s[1]*s[7]*s[10] + s[5]*s[2]*s[11] - s[5]*s[3]*s[10] - s[9]*s[2]*s[7] + s[9]*s[3]*s[6];
    inv[7] = s[0]*s[6]*s[11] - s[0]*s[7]*s[10] - s[4]*s[2]*s[11] + s[4]*s[3]*s[10] + s[8]*s[2]*s[7] - s[8]*s[3]*s[6];
    inv[11] = -s[0]*s[5]*s[11] + s[0]*s[7]*s[9] + s[4]*s[1]*s[11] - s[4]*s[3]*s[9] - s[8]*s[1]*s[7] + s[8]*s[3]*s[5];
    inv[15] = s[0]*s[5]*s[10] - s[0]*s[6]*s[9] - s[4]*s[1]*s[10] + s[4]*s[2]*s[9] + s[8]*s[1]*s[6] - s[8]*s[2]*s[5];

    const det = s[0]*inv[0] + s[1]*inv[4] + s[2]*inv[8] + s[3]*inv[12];
    if (Math.abs(det) < 1e-20) return null;
    const invDet = 1 / det;
    for (let ii = 0; ii < 16; ii++) inv[ii] *= invDet;
    return inv;
}
