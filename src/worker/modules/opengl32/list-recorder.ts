/**
 * What a display list keeps of a call. A list owns everything its calls pointed at while it was
 * compiled (GL 2.1, 5.4): vertex attributes turn into their by-value form, draws from arrays keep
 * their vertices, and any other data is copied next to the command.
 */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { arrayDrawCalls, elementIndices } from "./arrays";
import { readBits } from "./bitmap";
import { pushF64 } from "./by-value";
import { hasAssemblyPrograms } from "./capabilities";
import {
    attributesWithoutArray, gatherVertices, guestViews, lastIndexMax, lastIndexMin, sequentialIndices, validateClientArrayRange,
} from "./client-arrays";
import { NO_SLICES, numberSize, pixelError, pixelLayout, pixelSize, sliceLayout, unpackSlices, unpackStore } from "./client-pixels";
import { GL_BITMAP, GL_COLOR, GL_COLOR_INDEX, GL_INVALID_OPERATION, GL_TEXTURE0 } from "./constants";
import { VERT_FLOATS, type GLListCommand, type OpenGLContext } from "./context";
import { canKeep } from "./depth-pixels";
import { AttributeClass } from "./objects";
import { element, readElement } from "./vertex-streams";

export type ListRecorder = (ctx: OpenGLContext, args: number[]) => void;

/** Calls that are executed even while a list is being compiled, besides everything that asks,
 *  names or deletes.
 *  @transient(constant) */
const AT_ONCE: ReadonlySet<string> = new Set([
    "glNewList", "glEndList",
    "glVertexPointer", "glNormalPointer", "glColorPointer", "glTexCoordPointer", "glIndexPointer", "glEdgeFlagPointer", "glSecondaryColorPointer",
    "glFogCoordPointer", "glInterleavedArrays",
    "glEnableClientState", "glDisableClientState", "glPushClientAttrib", "glPopClientAttrib",
    "glClientActiveTexture", "glClientActiveTextureARB", "glLockArraysEXT", "glUnlockArraysEXT",
    "glPixelStorei", "glPixelStoref", "glReadPixels", "glFinish", "glFlush",
    "glRenderMode", "glSelectBuffer", "glFeedbackBuffer", "glAreTexturesResident",
    "glDrawArraysInstanced", "glDrawElementsInstanced", "glDrawElementsInstancedBaseVertex",
]);
const AT_ONCE_FAMILIES = /^(?:wgl|gl(?:Get|Is|Delete|Gen(?!erate)))/;

const TYPE_SIZE: Readonly<Record<string, number>> = { b: 1, ub: 1, s: 2, us: 2, i: 4, ui: 4, f: 4, d: 8 };

const ATTRIBUTE_VECTOR = /^gl(?:Vertex|Normal|(?:Secondary)?Color|FogCoord|TexCoord|RasterPos|EvalCoord|Index|(MultiTexCoord|VertexAttribI?))([1-4]?)N?(ub|us|ui|b|s|i|f|d)v(?:ARB)?$/;

/** A pointer argument (from the end when negative) and the bytes the call reads behind it. */
type Extent = readonly [arg: number, bytes: number | ((args: number[]) => number)];

/** Parameters with more than one value; a pname means the same in every function that takes it. */
const PARAMETER_VALUES: Readonly<Record<number, number>> = {
    0x0B53: 4, 0x0B66: 4, 0x1004: 4, // light model ambient, fog colour, border colour
    0x1200: 4, 0x1201: 4, 0x1202: 4, 0x1203: 4, 0x1204: 3, // ambient, diffuse, specular, position, spot direction
    0x1600: 4, 0x1602: 4, 0x1603: 3, // emission, ambient and diffuse, colour indexes
    0x2201: 4, 0x2501: 4, 0x2502: 4, 0x8E46: 4, // environment colour, object plane, eye plane, swizzle
};
/** Values per control point, by the low digit of GL_MAP1_* and GL_MAP2_*. */
const MAP_VALUES = [4, 1, 3, 1, 2, 3, 4, 3, 4];
/** Bytes per list name, by the low digit of the type: from GL_BYTE to GL_4_BYTES. */
const LIST_NAME_SIZE = [1, 1, 2, 2, 4, 4, 4, 2, 3, 4];

function extentsOf(name: string): readonly Extent[] | null {
    let match;
    if ((match = /^gl(Fog|LightModel|Light|Material|TexEnv|TexGen|TexParameter)([fid])v$/.exec(name))) {
        const pname = match[1] === "Fog" || match[1] === "LightModel" ? 0 : 1, size = TYPE_SIZE[match[2]];
        return [[pname + 1, args => (PARAMETER_VALUES[args[pname]] ?? 1) * size]];
    }
    if ((match = /^gl(?:Load|Mult)(?:Transpose)?Matrix([fd])$/.exec(name))) return [[0, 16 * TYPE_SIZE[match[1]]]];
    if ((match = /^glUniform([1-4])(?:f|i|ui)v$/.exec(name))) {
        const size = Number(match[1]) * 4;
        return [[2, args => args[1] * size]];
    }
    if ((match = /^glUniformMatrix([2-4])(?:x([2-4]))?fv$/.exec(name))) {
        const size = Number(match[1]) * Number(match[2] ?? match[1]) * 4;
        return [[3, args => args[1] * size]];
    }
    if ((match = /^glProgram(?:Env|Local)Parameter4([fd])vARB$/.exec(name))) return [[2, 4 * TYPE_SIZE[match[1]]]];
    if (/^glCompressedTex(?:Sub)?Image[123]D$/.test(name)) return [[-1, args => args[args.length - 2]]];
    if ((match = ATTRIBUTE_VECTOR.exec(name))) return [[match[1] ? 1 : 0, Number(match[2] || 1) * TYPE_SIZE[match[3]]]];
    if ((match = /^glRect([dfis])v$/.exec(name))) return [[0, 2 * TYPE_SIZE[match[1]]], [1, 2 * TYPE_SIZE[match[1]]]];
    if ((match = /^glPixelMap(f|ui|us)v$/.exec(name))) {
        const size = TYPE_SIZE[match[1]];
        return [[2, args => args[1] * size]];
    }
    if ((match = /^glMap1([fd])$/.exec(name))) {
        const size = TYPE_SIZE[match[1]];
        return [[5, ([target, , , stride, order]) => ((order - 1) * stride + MAP_VALUES[target & 15]) * size]];
    }
    if ((match = /^glMap2([fd])$/.exec(name))) {
        const size = TYPE_SIZE[match[1]];
        return [[9, ([target, , , uStride, uOrder, , , vStride, vOrder]) =>
            ((uOrder - 1) * uStride + (vOrder - 1) * vStride + MAP_VALUES[target & 15]) * size]];
    }
    switch (name) {
        case "glCallLists": return [[2, args => args[0] * (LIST_NAME_SIZE[args[1] - 0x1400] ?? 0)]];
        case "glClipPlane": return [[1, 32]];
        case "glClearBufferfv": case "glClearBufferiv": case "glClearBufferuiv": return [[2, args => args[0] === GL_COLOR ? 16 : 4]];
        case "glDrawBuffers": return [[1, args => args[0] * 4]];
        case "glProgramStringARB": return [[3, args => args[2]]];
        case "glEdgeFlagv": return [[0, 1]];
        case "glPrioritizeTextures": return [[1, args => args[0] * 4], [2, args => args[0] * 4]];
        default: return null;
    }
}

/** An address outside of memory stays in the command, which then fails like the call itself. */
function readable(memory: Uint8Array, address: number, bytes: number): boolean {
    return address !== 0 && bytes > 0 && address + bytes <= memory.length;
}

function recordData(name: string, extents: readonly Extent[]): ListRecorder {
    return (ctx, args) => {
        const command: GLListCommand = { fn: name, args: [...args] };
        const memory = ctx.process.getCurrentMemory();
        const parts: Uint8Array[] = [], pointers: number[] = [];
        let size = 0;
        for (const [arg, extent] of extents) {
            const at = arg < 0 ? args.length + arg : arg;
            const address = args[at] >>> 0, bytes = typeof extent === "number" ? extent : extent(args);
            if (!readable(memory, address, bytes)) continue;
            parts.push(memory.slice(address, address + bytes));
            pointers.push(at, size);
            size += (bytes + 15) & ~15;
        }
        if (size) {
            const data = command.data = new Uint8Array(size);
            command.pointers = pointers;
            parts.forEach((part, i) => data.set(part, pointers[i * 2 + 1]));
        }
        ctx.compilingCommands.push(command);
    };
}

/** The call by value takes floats and doubles as their bits, and the rest as integers. */
function recordAttribute(name: string, [, indexed, count, type]: RegExpExecArray, scalar: string): ListRecorder {
    const prefix = indexed ? 1 : 0, size = TYPE_SIZE[type], n = Number(count || 1);
    return (ctx, args) => {
        const memory = ctx.process.getCurrentMemory();
        const address = args[prefix] >>> 0;
        if (!readable(memory, address, n * size)) {
            ctx.compilingCommands.push({ fn: name, args: [...args] });
            return;
        }
        const view = new DataView(memory.buffer, memory.byteOffset + address, n * size);
        const values = args.slice(0, prefix);
        for (let i = 0; i < n; i++) {
            const at = i * size;
            switch (type) {
                case "f": case "ui": values.push(view.getUint32(at, true)); break;
                case "d": pushF64(values, view.getFloat64(at, true)); break;
                case "i": values.push(view.getInt32(at, true)); break;
                case "s": values.push(view.getInt16(at, true)); break;
                case "us": values.push(view.getUint16(at, true)); break;
                case "b": values.push(view.getInt8(at)); break;
                case "ub": values.push(view.getUint8(at)); break;
            }
        }
        ctx.compilingCommands.push({ fn: scalar, args: values });
    };
}


/** Where an image call has its pointer, format, type, width, height and depth. */
export const IMAGES: Readonly<Record<string, readonly number[]>> = {
    glTexImage1D: [7, 5, 6, 3], glTexImage2D: [8, 6, 7, 3, 4], glTexImage3D: [9, 7, 8, 3, 4, 5],
    glTexSubImage1D: [6, 4, 5, 3], glTexSubImage2D: [8, 6, 7, 4, 5], glTexSubImage3D: [10, 8, 9, 5, 6, 7],
    glDrawPixels: [4, 2, 3, 0, 1],
};
/** The proxies of GL_TEXTURE_1D, 2D, 3D and GL_TEXTURE_CUBE_MAP.
 *  @transient(constant) */
const PROXY_TARGETS: ReadonlySet<number> = new Set([0x8063, 0x8064, 0x8070, 0x851B]);

/** Copies an image without the gaps that the unpack state describes, and with the byte order of the PC. */
function packedImage(ctx: OpenGLContext, address: number, format: number, type: number, width: number, height: number, depth: number, isVolume: boolean): Uint8Array | null {
    if (!address || width <= 0 || height <= 0 || depth <= 0) return null;
    if (type === GL_BITMAP) return readBits(ctx, address, width, height * depth);
    if (pixelError(ctx, format, type) || !canKeep(format, type)) return null;
    const memory = ctx.process.getCurrentMemory(), store = unpackStore(ctx);
    const { start, stride } = pixelLayout(width, height, format, type, store), slices = sliceLayout(width, height, depth, format, type, store, isVolume ? unpackSlices(ctx) : NO_SLICES);
    const first = address + slices.start + start;
    if (!readable(memory, first, slices.end - slices.start - start)) return null;
    const row = width * pixelSize(format, type), image = new Uint8Array(row * height * depth);
    for (let z = 0, to = 0; z < depth; z++) {
        for (let y = 0, from = first + z * slices.stride; y < height; y++, from += stride, to += row) image.set(memory.subarray(from, from + row), to);
    }
    if (store.swapBytes) swapNumbers(image, numberSize(type));
    return image;
}

function swapNumbers(bytes: Uint8Array, size: number): void {
    for (let at = 0; at < bytes.length; at += size) {
        for (let low = at, high = at + size - 1; low < high; low++, high--) {
            const byte = bytes[low];
            bytes[low] = bytes[high];
            bytes[high] = byte;
        }
    }
}

function recordImage(ctx: OpenGLContext, fn: string, args: number[], pointer: number, format: number, type: number, width: number, height: number, depth?: number): void {
    const data = packedImage(ctx, args[pointer] >>> 0, format, type, width, height, depth ?? 1, depth !== undefined);
    ctx.compilingCommands.push(data ? { fn, args: [...args], data, pointers: [pointer, 0], packed: true } : { fn, args: [...args] });
}

function recordDraw(ctx: OpenGLContext, mode: number, indices: Uint32Array | null, count: number): void {
    if (!indices || count <= 0) return;
    if (!hasFlatArrays(ctx)) {
        ctx.compilingCommands.push({ fn: "glBegin", args: [mode] });
        for (let i = 0; i < count; i++) recordElement(ctx, indices[i]);
        ctx.compilingCommands.push({ fn: "glEnd", args: [] });
        return;
    }
    if (!validateClientArrayRange(ctx, lastIndexMin(), lastIndexMax())) {
        ctx.error = GL_INVALID_OPERATION;
        return;
    }
    const vertices = new Float32Array(count * VERT_FLOATS);
    gatherVertices(ctx, indices, count, vertices, 0, false);
    ctx.compilingCommands.push({ fn: "glDrawArrays", args: [mode, 0, count, attributesWithoutArray(ctx)], vertices });
}

/** Whether the vertices of the fixed functions (VERT_FLOATS) have room for all that the arrays give. */
function hasFlatArrays(ctx: OpenGLContext): boolean {
    const { enabled, fixed: { secondaryColor, fogCoord } } = ctx.objects.vertexArray;
    return !enabled && !secondaryColor.enabled && !fogCoord.enabled
        && ctx.texCoordArrays.every((array, set) => !array.enabled || (set < 2 && (array.size <= 2 || !hasAssemblyPrograms(ctx.offer))));
}

const VERTEX_ATTRIBUTE: Readonly<Record<AttributeClass, string>> = {
    [AttributeClass.FLOAT]: "glVertexAttrib4f", [AttributeClass.INT]: "glVertexAttribI4i", [AttributeClass.UINT]: "glVertexAttribI4ui",
};

function recordElement(ctx: OpenGLContext, index: number): void {
    const { words, floats } = element;
    const keep = (fn: string, ...args: number[]) => { ctx.compilingCommands.push({ fn, args }); };
    const found = readElement(ctx, guestViews(ctx), index, (attribute, generic, kind) => {
        if (generic) keep(VERTEX_ATTRIBUTE[kind], attribute, ...words);
        else switch (attribute) {
            case 0: keep("glVertex4f", ...words); break;
            case 2: keep("glNormal3f", ...words.subarray(0, 3)); break;
            case 3: keep("glColor4f", ...words); break;
            case 4: keep("glSecondaryColor3f", ...words.subarray(0, 3)); break;
            case 5: keep("glFogCoordf", words[0]); break;
            default:
                if (element.size > 2) keep("glMultiTexCoord4f", GL_TEXTURE0 + attribute - 8, ...words);
                else keep("glMultiTexCoord2f", GL_TEXTURE0 + attribute - 8, ...words.subarray(0, 2));
        }
    });
    if (!found) ctx.error = GL_INVALID_OPERATION;
}

const RECORDERS: Readonly<Record<string, ListRecorder>> = {
    glArrayElement: (ctx, args) => recordElement(ctx, args[0] | 0),
    ...arrayDrawCalls({
        vertices: (ctx, mode, first, count) => recordDraw(ctx, mode, sequentialIndices(first, Math.max(0, count)), count),
        elements: (ctx, mode, count, type, pointer, baseVertex) => recordDraw(ctx, mode, elementIndices(ctx, count, type, pointer, baseVertex), count),
    }),
    glBitmap: (ctx, args) => recordImage(ctx, "glBitmap", args, 6, GL_COLOR_INDEX, GL_BITMAP, args[0] | 0, args[1] | 0),
    glPolygonStipple: (ctx, args) => recordImage(ctx, "glPolygonStipple", args, 0, GL_COLOR_INDEX, GL_BITMAP, 32, 32),
};

/** How a list records a function of `exports`; null for one that runs at once. */
export function listRecorder(name: string, exports: Record<string, ThunkImplementation>): ListRecorder | null {
    if (AT_ONCE.has(name) || AT_ONCE_FAMILIES.test(name)) return null;
    if (RECORDERS[name]) return RECORDERS[name];
    const image = IMAGES[name];
    if (image) {
        const [pointer, format, type, width, height, depth] = image;
        return (ctx, args) => recordImage(
            ctx, name, args, pointer, args[format] >>> 0, args[type] >>> 0, args[width] | 0, args[height] ?? 1, args[depth]);
    }
    const vector = ATTRIBUTE_VECTOR.exec(name), scalar = name.replace(/v(ARB)?$/, "$1");
    if (vector && exports[scalar]) return recordAttribute(name, vector, scalar);
    const extents = extentsOf(name);
    if (extents) return recordData(name, extents);
    return (ctx, args) => { ctx.compilingCommands.push({ fn: name, args: [...args] }); };
}

/** A proxy image is a question about the implementation, so it runs at once. */
export function isProxyImage(name: string, args: number[]): boolean {
    return IMAGES[name] !== undefined && PROXY_TARGETS.has(args[0]);
}
