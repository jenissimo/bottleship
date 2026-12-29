import { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { programInUse } from "./assembly-programs";
import { applyColorMaterial, GLArrayPointer, OpenGLContext } from "./context";
import { isValidAddress } from "../../core/memory/address-guard";
import { Mem } from "../../core/memory/mem-accessor";
import { ARRAY_BUFFER_SLOT, AttributeClass, fail } from "./objects";
import { freeIfUnused } from "./buffers";
import { immediateMaterialIndex } from "./lighting";
import { drawWithProgram } from "./program-draw";
import {
    emitDrawCommandFlat, arenaReserve, emitArenaDraw, immediateReserveVertex, pushInputs,
} from "./immediate";
import { element, readElement } from "./vertex-streams";
import {
    guestViews, decodeIndices, moveIndices, sequentialIndices, gatherVertices, ensureGatherScratch,
    cvaLock, cvaUnlock, VertexSpace, validateClientArrayRange,
    lastIndexMin, lastIndexMax,
} from "./client-arrays";
import {
    GL_VERTEX_ARRAY, GL_NORMAL_ARRAY, GL_COLOR_ARRAY, GL_TEXTURE_COORD_ARRAY, GL_SECONDARY_COLOR_ARRAY, GL_FOG_COORD_ARRAY, GL_INDEX_ARRAY, GL_EDGE_FLAG_ARRAY,
    GL_TRIANGLES, GL_TRIANGLE_STRIP, GL_TRIANGLE_FAN, GL_POLYGON, GL_QUADS, GL_QUAD_STRIP,
    GL_INVALID_VALUE, GL_INVALID_ENUM, GL_INVALID_OPERATION,
    GL_FLOAT, GL_UNSIGNED_BYTE, GL_SHORT, GL_INT, GL_DOUBLE,
    GL_V2F, GL_V3F, GL_C4UB_V2F, GL_C4UB_V3F, GL_C3F_V3F, GL_N3F_V3F, GL_C4F_N3F_V3F,
    GL_T2F_V3F, GL_T4F_V4F, GL_T2F_C4UB_V3F, GL_T2F_C3F_V3F, GL_T2F_N3F_V3F,
    GL_T2F_C4F_N3F_V3F, GL_T4F_C4F_N3F_V4F,
} from "./constants";

/**
 * Vertices a mode consumes straight through, or -1 when it needs primitive assembly.
 * MUST agree with assembleFlatVerts: its default branch copies every source vertex, and
 * GL_TRIANGLES copies whole triangles only. For those the gather can write directly into
 * the frame arena and skip the assembly copy entirely.
 */
function passThroughCount(mode: number, count: number): number {
    switch (mode) {
        case GL_TRIANGLES: return count - (count % 3);
        case GL_TRIANGLE_STRIP: case GL_TRIANGLE_FAN: case GL_POLYGON:
        case GL_QUADS: case GL_QUAD_STRIP: return -1;
        default: return count;
    }
}

interface InterleavedFormat {
    /** Texture-coordinate components, 0 when the format carries none. */
    st: number;
    /** Colour components, 0 when the format carries none. */
    sc: number;
    colorType: number;
    hasNormal: boolean;
    /** Position components (always float). */
    sv: number;
    /** Byte offsets of colour / normal / position within one packed vertex. */
    pc: number; pn: number; pv: number;
    /** Packed stride, used when the caller passes 0. */
    stride: number;
}

/** GL 1.1 table 2.4, with sizeof(GLfloat)=4 and the 4-ubyte colour padded to 4. */
const INTERLEAVED_FORMATS: Record<number, InterleavedFormat> = {
    [GL_V2F]:             { st: 0, sc: 0, colorType: GL_FLOAT,         hasNormal: false, sv: 2, pc: 0,  pn: 0,  pv: 0,  stride: 8 },
    [GL_V3F]:             { st: 0, sc: 0, colorType: GL_FLOAT,         hasNormal: false, sv: 3, pc: 0,  pn: 0,  pv: 0,  stride: 12 },
    [GL_C4UB_V2F]:        { st: 0, sc: 4, colorType: GL_UNSIGNED_BYTE, hasNormal: false, sv: 2, pc: 0,  pn: 0,  pv: 4,  stride: 12 },
    [GL_C4UB_V3F]:        { st: 0, sc: 4, colorType: GL_UNSIGNED_BYTE, hasNormal: false, sv: 3, pc: 0,  pn: 0,  pv: 4,  stride: 16 },
    [GL_C3F_V3F]:         { st: 0, sc: 3, colorType: GL_FLOAT,         hasNormal: false, sv: 3, pc: 0,  pn: 0,  pv: 12, stride: 24 },
    [GL_N3F_V3F]:         { st: 0, sc: 0, colorType: GL_FLOAT,         hasNormal: true,  sv: 3, pc: 0,  pn: 0,  pv: 12, stride: 24 },
    [GL_C4F_N3F_V3F]:     { st: 0, sc: 4, colorType: GL_FLOAT,         hasNormal: true,  sv: 3, pc: 0,  pn: 16, pv: 28, stride: 40 },
    [GL_T2F_V3F]:         { st: 2, sc: 0, colorType: GL_FLOAT,         hasNormal: false, sv: 3, pc: 0,  pn: 0,  pv: 8,  stride: 20 },
    [GL_T4F_V4F]:         { st: 4, sc: 0, colorType: GL_FLOAT,         hasNormal: false, sv: 4, pc: 0,  pn: 0,  pv: 16, stride: 32 },
    [GL_T2F_C4UB_V3F]:    { st: 2, sc: 4, colorType: GL_UNSIGNED_BYTE, hasNormal: false, sv: 3, pc: 8,  pn: 0,  pv: 12, stride: 24 },
    [GL_T2F_C3F_V3F]:     { st: 2, sc: 3, colorType: GL_FLOAT,         hasNormal: false, sv: 3, pc: 8,  pn: 0,  pv: 20, stride: 32 },
    [GL_T2F_N3F_V3F]:     { st: 2, sc: 0, colorType: GL_FLOAT,         hasNormal: true,  sv: 3, pc: 0,  pn: 8,  pv: 20, stride: 32 },
    [GL_T2F_C4F_N3F_V3F]: { st: 2, sc: 4, colorType: GL_FLOAT,         hasNormal: true,  sv: 3, pc: 8,  pn: 24, pv: 36, stride: 48 },
    [GL_T4F_C4F_N3F_V4F]: { st: 4, sc: 4, colorType: GL_FLOAT,         hasNormal: true,  sv: 4, pc: 16, pn: 32, pv: 44, stride: 60 },
};

/** Gather + emit one client-array draw. `idx` must come from the index scratch so that
 *  the [min,max] recorded by the decode still describes it. */
function drawClientArrays(ctx: OpenGLContext, mode: number, idx: Uint32Array, count: number): void {
    if (count <= 0) return;
    if (!validateClientArrayRange(ctx, lastIndexMin(), lastIndexMax())) {
        ctx.error = GL_INVALID_OPERATION;
        return;
    }

    const direct = passThroughCount(mode, count);
    if (direct >= 0) {
        if (direct === 0) return;
        const base = arenaReserve(ctx, direct);
        const space = gatherVertices(ctx, idx, direct, ctx.vertArena.data, base, ctx.renderMode !== 0x1c02 /* GL_SELECT */);
        emitArenaDraw(ctx, mode, base, direct, space === VertexSpace.CLIP);
        return;
    }

    const scratch = ensureGatherScratch(count);
    const space = gatherVertices(ctx, idx, count, scratch, 0, ctx.renderMode !== 0x1c02 /* GL_SELECT */);
    emitDrawCommandFlat(ctx, mode, scratch, count, space === VertexSpace.CLIP);
}

/** The indices of a draw in the index scratch, `baseVertex` added; the pointer is an offset while an
 *  element buffer is bound. Null when there is nothing to draw. */
export function elementIndices(ctx: OpenGLContext, count: number, type: number, pointer: number, baseVertex: number): Uint32Array | null {
    const buffer = ctx.objects.vertexArray.elementBuffer;
    const address = buffer ? buffer.address && buffer.address + pointer : pointer;
    if (count <= 0 || !address) return null;
    const indices = decodeIndices(guestViews(ctx), address, type, count);
    if (!indices) ctx.error = GL_INVALID_ENUM;
    else if (baseVertex) moveIndices(count, baseVertex);
    return indices;
}

/** What every draw from arrays comes down to. A display list keeps the draw instead of making it. */
export interface ArrayDraws {
    vertices(ctx: OpenGLContext, mode: number, first: number, count: number): void;
    /** With `low` and `high` when the program tells the range of its indices. */
    elements(ctx: OpenGLContext, mode: number, count: number, type: number, pointer: number, baseVertex: number, low?: number, high?: number): void;
}

/** The calls that draw from arrays, without those for instances. */
export function arrayDrawCalls({ vertices, elements }: ArrayDraws): Record<string, (ctx: OpenGLContext, args: number[]) => void> {
    const rangeElements = (ctx: OpenGLContext, args: number[], baseVertex: number): void => {
        if (args[2] >>> 0 < args[1] >>> 0) ctx.error = GL_INVALID_VALUE;
        else elements(ctx, args[0] >>> 0, args[3] | 0, args[4] >>> 0, args[5] >>> 0, baseVertex, args[1] >>> 0, args[2] >>> 0);
    };
    /** Whether `draws` values can be read at each of the addresses. */
    const readable = (ctx: OpenGLContext, draws: number, ...addresses: number[]): boolean => {
        if (draws <= 0) {
            if (draws < 0) fail(ctx, GL_INVALID_VALUE);
            return false;
        }
        const { u8 } = guestViews(ctx);
        if (addresses.every(address => isValidAddress(u8, address, draws * 4, "r"))) return true;
        fail(ctx, GL_INVALID_OPERATION);
        return false;
    };
    const multiElements = (ctx: OpenGLContext, args: number[], baseVertices: number | null): void => {
        const mode = args[0] >>> 0, counts = args[1] >>> 0, type = args[2] >>> 0, pointers = args[3] >>> 0, draws = args[4] | 0;
        if (!readable(ctx, draws, counts, pointers, baseVertices ?? counts)) return;
        const { dv } = guestViews(ctx);
        for (let i = 0; i < draws; i++) {
            const baseVertex = baseVertices === null ? 0 : dv.getInt32(baseVertices + i * 4, true);
            elements(ctx, mode, dv.getInt32(counts + i * 4, true), type, dv.getUint32(pointers + i * 4, true), baseVertex);
        }
    };
    return {
        glDrawArrays: (ctx, args) => vertices(ctx, args[0] >>> 0, args[1] | 0, args[2] | 0),
        glDrawElements: (ctx, args) => elements(ctx, args[0] >>> 0, args[1] | 0, args[2] >>> 0, args[3] >>> 0, 0),
        glDrawElementsBaseVertex: (ctx, args) => elements(ctx, args[0] >>> 0, args[1] | 0, args[2] >>> 0, args[3] >>> 0, args[4] | 0),
        glDrawRangeElements: (ctx, args) => rangeElements(ctx, args, 0),
        glDrawRangeElementsBaseVertex: (ctx, args) => rangeElements(ctx, args, args[6] | 0),
        glMultiDrawArrays: (ctx, args) => {
            const mode = args[0] >>> 0, firsts = args[1] >>> 0, counts = args[2] >>> 0, draws = args[3] | 0;
            if (!readable(ctx, draws, firsts, counts)) return;
            const { dv } = guestViews(ctx);
            for (let i = 0; i < draws; i++) vertices(ctx, mode, dv.getInt32(firsts + i * 4, true), dv.getInt32(counts + i * 4, true));
        },
        glMultiDrawElements: (ctx, args) => multiElements(ctx, args, null),
        glMultiDrawElementsBaseVertex: (ctx, args) => multiElements(ctx, args, args[5] >>> 0),
    };
}

/** Every instance of the fixed functions is the same; a program can tell them apart. */
function drawVertices(ctx: OpenGLContext, mode: number, first: number, count: number, instances: number): void {
    const executable = programInUse(ctx);
    if (executable === undefined) return;
    if (executable) drawWithProgram(ctx, executable, mode, first, count, 0, 0, instances);
    else if (count > 0) while (instances-- > 0) drawClientArrays(ctx, mode, sequentialIndices(first, count), count);
}

function drawElements(
    ctx: OpenGLContext, mode: number, count: number, type: number, pointer: number, baseVertex: number, instances: number, low?: number, high?: number,
): void {
    const executable = programInUse(ctx);
    if (executable === undefined) return;
    if (executable) {
        if (type) drawWithProgram(ctx, executable, mode, pointer, count, type, baseVertex, instances, low, high);
        else fail(ctx, GL_INVALID_ENUM);
        return;
    }
    while (instances-- > 0) {
        const indices = elementIndices(ctx, count, type, pointer, baseVertex);
        if (!indices) return;
        drawClientArrays(ctx, mode, indices, count);
    }
}

const DRAWS: ArrayDraws = {
    vertices: (ctx, mode, first, count) => drawVertices(ctx, mode, first, count, 1),
    elements: (ctx, mode, count, type, pointer, baseVertex, low, high) => drawElements(ctx, mode, count, type, pointer, baseVertex, 1, low, high),
};

/** An array takes the buffer that is bound while its pointer is set. */
export function pointAt(ctx: OpenGLContext, array: GLArrayPointer, pointer: number): void {
    const previous = array.buffer;
    array.pointer = pointer;
    array.buffer = ctx.objects.boundBuffers[ARRAY_BUFFER_SLOT];
    if (previous && previous !== array.buffer) freeIfUnused(ctx, previous);
}

/** What glGetPointerv answers; null for a name that is none of a pointer. */
function pointerState(ctx: OpenGLContext, pname: number): number | null {
    const { vertex, normal, color, texCoords, secondaryColor, fogCoord, index, edgeFlag } = ctx.objects.vertexArray.fixed;
    switch (pname) {
        case 0x808E: return vertex.pointer;
        case 0x808F: return normal.pointer;
        case 0x8090: return color.pointer;
        case 0x8091: return index.pointer;
        case 0x8092: return texCoords[ctx.clientActiveTextureUnit].pointer;
        case 0x8093: return edgeFlag.pointer;
        case 0x8456: return fogCoord.pointer;
        case 0x845D: return secondaryColor.pointer;
        case 0x0DF0: return ctx.feedbackBufferPtr;
        case 0x0DF3: return ctx.selectBufferPtr;
        default: return null;
    }
}

/** glGetIntegerv for the size, type and stride of an array; null for a name this file does not know. */
export function arrayState(ctx: OpenGLContext, pname: number): number | null {
    const { vertex, normal, color, texCoords, secondaryColor, fogCoord, index, edgeFlag } = ctx.objects.vertexArray.fixed;
    switch (pname) {
        case 0x807A: return vertex.size;
        case 0x807B: return vertex.type;
        case 0x807C: return vertex.stride;
        case 0x807E: return normal.type;
        case 0x807F: return normal.stride;
        case 0x8081: return color.size;
        case 0x8082: return color.type;
        case 0x8083: return color.stride;
        case 0x8085: return index.type;
        case 0x8086: return index.stride;
        case 0x8088: return texCoords[ctx.clientActiveTextureUnit].size;
        case 0x8089: return texCoords[ctx.clientActiveTextureUnit].type;
        case 0x808A: return texCoords[ctx.clientActiveTextureUnit].stride;
        case 0x808C: return edgeFlag.stride;
        case 0x845A: return secondaryColor.size;
        case 0x845B: return secondaryColor.type;
        case 0x845C: return secondaryColor.stride;
        case 0x8454: return fogCoord.type;
        case 0x8455: return fogCoord.stride;
        default: return null;
    }
}

export function createArrayExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    const point = (array: GLArrayPointer, pointer: number): void => pointAt(ctx, array, pointer);

    exports['glVertexPointer'] = (_c, _m, args): number => {
        ctx.vertexArray.size = args[0] | 0;
        ctx.vertexArray.type = args[1] >>> 0;
        ctx.vertexArray.stride = args[2] | 0;
        point(ctx.vertexArray, args[3] >>> 0);
        return 0;
    };

    exports['glNormalPointer'] = (_c, _m, args): number => {
        ctx.normalArray.type = args[0] >>> 0;
        ctx.normalArray.stride = args[1] | 0;
        point(ctx.normalArray, args[2] >>> 0);
        ctx.normalArray.size = 3;
        return 0;
    };

    exports['glColorPointer'] = (_c, _m, args): number => {
        ctx.colorArray.size = args[0] | 0;
        ctx.colorArray.type = args[1] >>> 0;
        ctx.colorArray.stride = args[2] | 0;
        point(ctx.colorArray, args[3] >>> 0);
        return 0;
    };

    exports['glTexCoordPointer'] = (_c, _m, args): number => {
        const unit = ctx.clientActiveTextureUnit;
        if (unit < ctx.texCoordArrays.length) {
            ctx.texCoordArrays[unit].size = args[0] | 0;
            ctx.texCoordArrays[unit].type = args[1] >>> 0;
            ctx.texCoordArrays[unit].stride = args[2] | 0;
            point(ctx.texCoordArrays[unit], args[3] >>> 0);
        }
        return 0;
    };

    /** The array that glEnableClientState switches, null after an error. */
    const arrayOf = (cap: number): GLArrayPointer | null => {
        const { secondaryColor, fogCoord, index, edgeFlag } = ctx.objects.vertexArray.fixed;
        switch (cap) {
            case GL_INDEX_ARRAY: return index;
            case GL_EDGE_FLAG_ARRAY: return edgeFlag;
            case GL_VERTEX_ARRAY: return ctx.vertexArray;
            case GL_NORMAL_ARRAY: return ctx.normalArray;
            case GL_COLOR_ARRAY: return ctx.colorArray;
            case GL_TEXTURE_COORD_ARRAY: return ctx.texCoordArrays[ctx.clientActiveTextureUnit];
            case GL_SECONDARY_COLOR_ARRAY: return secondaryColor;
            case GL_FOG_COORD_ARRAY: return fogCoord;
        }
        fail(ctx, GL_INVALID_ENUM);
        return null;
    };
    exports['glEnableClientState'] = (_c, _m, args): number => {
        const array = arrayOf(args[0] >>> 0);
        if (array) array.enabled = true;
        return 0;
    };
    exports['glDisableClientState'] = (_c, _m, args): number => {
        const array = arrayOf(args[0] >>> 0);
        if (array) array.enabled = false;
        return 0;
    };
    /** The value of an array becomes the current one, and that of the position a vertex. */
    const takeElement = (attribute: number, generic: boolean, kind: AttributeClass): void => {
        const { floats, words } = element;
        if (generic || attribute === 0) {
            ctx.objects.attributeBits.set(words, attribute * 4);
            ctx.objects.attributeClasses[attribute] = kind;
            if (attribute === 0) pushInputs(ctx, ctx.immediateProgram!);
            return;
        }
        switch (attribute) {
            case 2: for (let k = 0; k < 3; k++) ctx.currentNormal[k] = floats[k]; return;
            case 3: ctx.currentColor.set(floats); applyColorMaterial(ctx); return;
            case 4: for (let k = 0; k < 3; k++) ctx.currentSecondaryColor[k] = floats[k]; return;
            case 5: ctx.currentFogCoord = floats[0]; return;
            default: ctx.currentTexCoord[attribute - 8].set(floats);
        }
    };
    exports['glArrayElement'] = (_c, _m, args): number => {
        if (ctx.immediateProgram) return readElement(ctx, guestViews(ctx), args[0] | 0, takeElement) ? 0 : fail(ctx, GL_INVALID_OPERATION);
        const idx = sequentialIndices(args[0] | 0, 1);
        if (!validateClientArrayRange(ctx, lastIndexMin(), lastIndexMax())) {
            ctx.error = GL_INVALID_OPERATION;
            return 0;
        }
        const base = immediateReserveVertex(ctx);
        // The immediate buffer is transformed at glEnd, so object space is mandatory here.
        gatherVertices(ctx, idx, 1, ctx.immediateFlatBuf, base, false);
        ctx.immediateFlatBuf[base+15] = immediateMaterialIndex(ctx);
        return 0;
    };

    for (const [name, draw] of Object.entries(arrayDrawCalls(DRAWS))) {
        exports[name] = (_c, _m, args): number => { draw(ctx, args); return 0; };
    }

    /** How many to draw. A display list takes none of these calls. */
    const instances = (count: number): number => {
        if (ctx.compilingList !== null && !ctx.replayingList) return fail(ctx, GL_INVALID_OPERATION);
        return count < 0 ? fail(ctx, GL_INVALID_VALUE) : count;
    };
    exports['glDrawArraysInstanced'] = (_c, _m, args): number => {
        drawVertices(ctx, args[0] >>> 0, args[1] | 0, args[2] | 0, instances(args[3] | 0));
        return 0;
    };
    exports['glDrawElementsInstanced'] = (_c, _m, args): number => {
        drawElements(ctx, args[0] >>> 0, args[1] | 0, args[2] >>> 0, args[3] >>> 0, 0, instances(args[4] | 0));
        return 0;
    };
    exports['glDrawElementsInstancedBaseVertex'] = (_c, _m, args): number => {
        drawElements(ctx, args[0] >>> 0, args[1] | 0, args[2] >>> 0, args[3] >>> 0, args[5] | 0, instances(args[4] | 0));
        return 0;
    };

    /**
     * glInterleavedArrays SETS the four client array pointers and their enables from one
     * packed buffer (GL 1.1 §2.8, table 2.4) — as a no-op it silently leaves whatever the
     * app configured before, so the next draw renders stale geometry.
     */
    exports['glInterleavedArrays'] = (_c, _m, args): number => {
        const format = args[0] >>> 0;
        let stride = args[1] | 0;
        const pointer = args[2] >>> 0;

        const fmt = INTERLEAVED_FORMATS[format];
        if (!fmt) { ctx.error = GL_INVALID_ENUM; return 0; }
        if (stride < 0) { ctx.error = GL_INVALID_VALUE; return 0; }
        if (stride === 0) stride = fmt.stride;

        const tc = ctx.texCoordArrays[ctx.clientActiveTextureUnit];
        if (tc) {
            tc.enabled = fmt.st > 0;
            if (fmt.st > 0) {
                tc.size = fmt.st; tc.type = GL_FLOAT; tc.stride = stride; point(tc, pointer);
            }
        }

        const { index, edgeFlag } = ctx.objects.vertexArray.fixed;
        index.enabled = edgeFlag.enabled = false;

        ctx.colorArray.enabled = fmt.sc > 0;
        if (fmt.sc > 0) {
            ctx.colorArray.size = fmt.sc;
            ctx.colorArray.type = fmt.colorType;
            ctx.colorArray.stride = stride;
            point(ctx.colorArray, pointer + fmt.pc);
        }

        ctx.normalArray.enabled = fmt.hasNormal;
        if (fmt.hasNormal) {
            ctx.normalArray.size = 3;
            ctx.normalArray.type = GL_FLOAT;
            ctx.normalArray.stride = stride;
            point(ctx.normalArray, pointer + fmt.pn);
        }

        ctx.vertexArray.enabled = true;
        ctx.vertexArray.size = fmt.sv;
        ctx.vertexArray.type = GL_FLOAT;
        ctx.vertexArray.stride = stride;
        point(ctx.vertexArray, pointer + fmt.pv);
        return 0;
    };
    exports['glEdgeFlagPointer'] = (_c, _m, args): number => {
        const { edgeFlag } = ctx.objects.vertexArray.fixed;
        if ((args[0] | 0) < 0) return fail(ctx, GL_INVALID_VALUE);
        edgeFlag.stride = args[0] | 0;
        point(edgeFlag, args[1] >>> 0);
        return 0;
    };
    exports['glIndexPointer'] = (_c, _m, args): number => {
        const { index } = ctx.objects.vertexArray.fixed, type = args[0] >>> 0;
        if (![GL_UNSIGNED_BYTE, GL_SHORT, GL_INT, GL_FLOAT, GL_DOUBLE].includes(type)) return fail(ctx, GL_INVALID_ENUM);
        if ((args[1] | 0) < 0) return fail(ctx, GL_INVALID_VALUE);
        index.type = type;
        index.stride = args[1] | 0;
        point(index, args[2] >>> 0);
        return 0;
    };

    exports['glGetPointerv'] = (_c, _m, args): number => {
        const pointer = pointerState(ctx, args[0] >>> 0), address = args[1] >>> 0;
        if (pointer === null) return fail(ctx, GL_INVALID_ENUM);
        if (address) Mem.writeUint32(address, pointer);
        return 0;
    };

    /**
     * EXT_compiled_vertex_array. The lock is the application promising that the arrays
     * enabled RIGHT NOW hold static data over [first, first+count) until the unlock, so
     * each unique vertex can be converted and transformed once and reused across the
     * draws that follow. It is a hint: everything renders identically if it never comes.
     */
    exports['glLockArraysEXT'] = (_c, _m, args): number => {
        cvaLock(ctx, args[0] | 0, args[1] | 0);
        return 0;
    };

    exports['glUnlockArraysEXT'] = (): number => {
        cvaUnlock(ctx);
        return 0;
    };

    return exports;
}
