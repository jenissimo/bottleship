/** The objects a program creates by name, what is bound of them, and how a call reports an error. */

import { Mem } from "../../core/memory/mem-accessor";
import { createGLAssembly, type GLAssembly } from "./assembly-programs";
import type { GLClientAttributeStack } from "./attribute-stack";
import type { GLArrayPointer, OpenGLContext } from "./context";
import { guestViews } from "./client-arrays";
import {
    GL_BACK, GL_COLOR_ATTACHMENT0, GL_FLOAT, GL_NONE, GL_NO_ERROR, GL_UNSIGNED_BYTE, MAX_COLOR_ATTACHMENTS, MAX_DRAW_BUFFERS, MAX_TEXTURE_COORDS, MAX_UNIFORM_BUFFER_BINDINGS, MAX_VERTEX_ATTRIBS,
} from "./constants";
import { WINDOW_TARGET, type GLAttachment, type GLDrawTarget } from "./draw-target";
import type { GLExecutable } from "./uniforms";
import type { ShaderUnit } from "./glsl";
import type { GLBufferCopy } from "./frame-data";
import { GLQueryAnswers, type GLQuery } from "./queries";
import type { GLTextureObject } from "./texture-object";

export interface GLBuffer {
    readonly name: number;
    usage: number;
    /** Guest memory, so a mapping is this address and stays valid. 0 while the buffer is empty. */
    address: number;
    size: number;
    capacity: number;
    /** Changes with the contents. */
    version: number;
    /** GL_MAP_*_BIT of the mapping, 0 while there is none. */
    mapAccess: number;
    mapOffset: number;
    mapLength: number;
    /** Deleted while a vertex array still holds it. */
    deleted: boolean;
    /** What the renderer has of it, null before the first draw with a program. */
    copy: GLBufferCopy | null;
}

/** The fixed-function arrays of one vertex array object; the context points at those in use. */
export interface GLFixedArrays {
    vertex: GLArrayPointer;
    normal: GLArrayPointer;
    color: GLArrayPointer;
    /** By MAX_TEXTURE_COORDS; the fixed functions read the first two. */
    texCoords: GLArrayPointer[];
    secondaryColor: GLArrayPointer;
    fogCoord: GLArrayPointer;
    // No draw reads these two.
    index: GLArrayPointer;
    edgeFlag: GLArrayPointer;
}

export const fixedArraysOf = ({ vertex, normal, color, texCoords, secondaryColor, fogCoord, index, edgeFlag }: GLFixedArrays): GLArrayPointer[] =>
    [vertex, normal, color, ...texCoords, secondaryColor, fogCoord, index, edgeFlag];

/** Generic attributes as parallel arrays, flags as one bit per attribute. */
export interface GLVertexArray {
    readonly name: number;
    elementBuffer: GLBuffer | null;
    enabled: number;
    normalized: number;
    /** Set with glVertexAttribIPointer: the shader gets integers. */
    integer: number;
    /** Size GL_BGRA: four components, red and blue exchanged. */
    bgra: number;
    readonly size: Int32Array;
    readonly type: Int32Array;
    readonly stride: Int32Array;
    /** Offset in the buffer, or a guest address without one. */
    readonly pointer: Uint32Array;
    readonly buffers: (GLBuffer | null)[];
    readonly fixed: GLFixedArrays;
}

export const enum AttributeClass { FLOAT = 0, INT = 1, UINT = 2 }

export interface GLUniformBufferBinding {
    buffer: GLBuffer | null;
    offset: number;
    /** 0 for the whole buffer (glBindBufferBase). */
    size: number;
}

export interface GLShader {
    readonly kind: "shader";
    readonly name: number;
    readonly type: number;
    source: string;
    /** The compiled shader, null before and after a failure. */
    unit: ShaderUnit | null;
    /** The text `unit` came from: glShaderSource may follow glCompileShader. */
    compiledSource: string;
    log: string;
    deleted: boolean;
}

export interface GLProgram {
    readonly kind: "program";
    readonly name: number;
    shaders: GLShader[];
    readonly attributeLocations: Map<string, number>;
    readonly outputLocations: Map<string, number>;
    linked: boolean;
    validated: boolean;
    log: string;
    /** What the last successful link made. It stays in use when a later link fails. */
    executable: GLExecutable | null;
    deleted: boolean;
}

/** Name 0 is the window, which has no attachments. */
export interface GLFramebuffer {
    readonly name: number;
    readonly color: (GLAttachment | null)[];
    depth: GLAttachment | null;
    stencil: GLAttachment | null;
    /** glDrawBuffers, by output, and glReadBuffer of this object; the context shows those of the bound ones. */
    readonly drawBuffers: Int32Array;
    readBuffer: number;
    /** What draws write to, null after a change until something asks. */
    target: GLDrawTarget | null;
}

/** One name space of objects. A generated name is taken, but names no object until its first bind. */
export class GLNames<T> {
    private next = 1;
    private readonly objects = new Map<number, T | null>();

    generate(): number {
        while (this.objects.has(this.next)) this.next++;
        this.objects.set(this.next, null);
        return this.next++;
    }

    get(name: number): T | null { return this.objects.get(name) ?? null; }
    isTaken(name: number): boolean { return this.objects.has(name); }
    set(name: number, object: T): void { this.objects.set(name, object); }
    /** Names that no object stands behind yet. */
    reserved(): number[] { return [...this.objects].filter(([, object]) => object === null).map(([name]) => name); }
    reserve(name: number): void { this.objects.set(name, null); }

    delete(name: number): T | null {
        const object = this.get(name);
        this.objects.delete(name);
        return object;
    }

    *[Symbol.iterator](): IterableIterator<T> {
        for (const object of this.objects.values()) if (object !== null) yield object;
    }
}

export interface GLObjects {
    readonly buffers: GLNames<GLBuffer>;
    /** By BUFFER_TARGETS; GL_ELEMENT_ARRAY_BUFFER is part of the vertex array instead. */
    readonly boundBuffers: (GLBuffer | null)[];
    /** Buffers that pixels are on their way to, and when they are there. */
    readonly landing: Map<GLBuffer, Promise<number>>;
    readonly uniformBuffers: readonly GLUniformBufferBinding[];
    readonly vertexArrays: GLNames<GLVertexArray>;
    readonly defaultVertexArray: GLVertexArray;
    vertexArray: GLVertexArray;
    /** It holds buffers. */
    readonly clientAttributes: GLClientAttributeStack;
    /** Attribute values without an array, as bits, and the AttributeClass of each. */
    readonly attributeBits: Uint32Array;
    readonly attributeFloats: Float32Array;
    readonly attributeClasses: Uint8Array;
    /** Shaders and programs share their names. */
    readonly shaders: GLNames<GLShader | GLProgram>;
    program: GLProgram | null;
    readonly assembly: GLAssembly;
    /** Nothing but names: a fence is signalled from the start. */
    readonly fences: GLNames<never>;
    readonly queries: GLNames<GLQuery>;
    /** Its name may be deleted by now. */
    activeQuery: GLQuery | null;
    readonly queryAnswers: GLQueryAnswers;
    readonly framebuffers: GLNames<GLFramebuffer>;
    readonly defaultFramebuffer: GLFramebuffer;
    drawFramebuffer: GLFramebuffer;
    readFramebuffer: GLFramebuffer;
    /** Textures of the context with the name as an id below zero. */
    readonly renderbuffers: GLNames<GLTextureObject>;
    renderbuffer: GLTextureObject | null;
}

const fixedArray = (size = 4): GLArrayPointer => ({ size, type: GL_FLOAT, stride: 0, pointer: 0, buffer: null, address: 0, enabled: false });

export function createVertexArray(name: number): GLVertexArray {
    return {
        name, elementBuffer: null, enabled: 0, normalized: 0, integer: 0, bgra: 0,
        size: new Int32Array(MAX_VERTEX_ATTRIBS).fill(4),
        type: new Int32Array(MAX_VERTEX_ATTRIBS).fill(GL_FLOAT),
        stride: new Int32Array(MAX_VERTEX_ATTRIBS),
        pointer: new Uint32Array(MAX_VERTEX_ATTRIBS),
        buffers: Array.from({ length: MAX_VERTEX_ATTRIBS }, () => null),
        fixed: {
            vertex: fixedArray(), normal: fixedArray(), color: fixedArray(), texCoords: Array.from({ length: MAX_TEXTURE_COORDS }, () => fixedArray()),
            secondaryColor: fixedArray(3), fogCoord: fixedArray(1), index: fixedArray(1), edgeFlag: { ...fixedArray(1), type: GL_UNSIGNED_BYTE },
        },
    };
}

/** Buffers of the outputs when only the first one has any. */
export const drawBuffersOf = (first: number): Int32Array => Int32Array.from({ length: MAX_DRAW_BUFFERS }, (_, output) => output ? GL_NONE : first);

export function createFramebuffer(name: number): GLFramebuffer {
    const buffer = name ? GL_COLOR_ATTACHMENT0 : GL_BACK;
    return {
        name, color: Array.from({ length: MAX_COLOR_ATTACHMENTS }, () => null), depth: null, stencil: null,
        drawBuffers: drawBuffersOf(buffer), readBuffer: buffer, target: name ? null : WINDOW_TARGET,
    };
}

export function createGLObjects(): GLObjects {
    const defaultVertexArray = createVertexArray(0), defaultFramebuffer = createFramebuffer(0);
    const attributeBits = new Uint32Array(MAX_VERTEX_ATTRIBS * 4);
    const attributeFloats = new Float32Array(attributeBits.buffer);
    for (let i = 0; i < MAX_VERTEX_ATTRIBS; i++) attributeFloats[i * 4 + 3] = 1;
    return {
        buffers: new GLNames(),
        boundBuffers: BUFFER_TARGETS.map(() => null),
        landing: new Map(),
        uniformBuffers: Array.from({ length: MAX_UNIFORM_BUFFER_BINDINGS }, () => ({ buffer: null, offset: 0, size: 0 })),
        vertexArrays: new GLNames(),
        defaultVertexArray,
        vertexArray: defaultVertexArray,
        clientAttributes: { depth: 0, records: [] },
        attributeBits,
        attributeFloats,
        attributeClasses: new Uint8Array(MAX_VERTEX_ATTRIBS),
        shaders: new GLNames(),
        program: null,
        assembly: createGLAssembly(),
        fences: new GLNames(),
        queries: new GLNames(),
        activeQuery: null,
        queryAnswers: new GLQueryAnswers(),
        framebuffers: new GLNames(),
        defaultFramebuffer,
        drawFramebuffer: defaultFramebuffer,
        readFramebuffer: defaultFramebuffer,
        renderbuffers: new GLNames(),
        renderbuffer: null,
    };
}

const GL_ARRAY_BUFFER = 0x8892;
const GL_PIXEL_PACK_BUFFER = 0x88EB;
const GL_PIXEL_UNPACK_BUFFER = 0x88EC;
const GL_UNIFORM_BUFFER = 0x8A11;
const GL_COPY_READ_BUFFER = 0x8F36;
const GL_COPY_WRITE_BUFFER = 0x8F37;
export const BUFFER_TARGETS: readonly number[] = [
    GL_ARRAY_BUFFER, GL_PIXEL_PACK_BUFFER, GL_PIXEL_UNPACK_BUFFER, GL_UNIFORM_BUFFER, GL_COPY_READ_BUFFER, GL_COPY_WRITE_BUFFER,
];
export const ARRAY_BUFFER_SLOT = 0;
export const PIXEL_PACK_BUFFER_SLOT = BUFFER_TARGETS.indexOf(GL_PIXEL_PACK_BUFFER);
export const PIXEL_UNPACK_BUFFER_SLOT = BUFFER_TARGETS.indexOf(GL_PIXEL_UNPACK_BUFFER);
export const UNIFORM_BUFFER_SLOT = BUFFER_TARGETS.indexOf(GL_UNIFORM_BUFFER);

/** glGetIntegerv for what is bound; null for a name this file does not know. */
export function boundObject({ objects, clientActiveTextureUnit }: OpenGLContext, pname: number): number | null {
    const { boundBuffers, vertexArray, program } = objects;
    const { vertex, normal, color, texCoords, secondaryColor, fogCoord, index, edgeFlag } = vertexArray.fixed;
    switch (pname) {
        case 0x8894: return boundBuffers[ARRAY_BUFFER_SLOT]?.name ?? 0;
        case 0x8895: return vertexArray.elementBuffer?.name ?? 0;
        case 0x8896: return vertex.buffer?.name ?? 0;
        case 0x8897: return normal.buffer?.name ?? 0;
        case 0x8898: return color.buffer?.name ?? 0;
        case 0x8899: return index.buffer?.name ?? 0;
        case 0x889B: return edgeFlag.buffer?.name ?? 0;
        case 0x889A: return texCoords[clientActiveTextureUnit]?.buffer?.name ?? 0;
        case 0x889C: return secondaryColor.buffer?.name ?? 0;
        case 0x889D: return fogCoord.buffer?.name ?? 0;
        case 0x8A28: return boundBuffers[UNIFORM_BUFFER_SLOT]?.name ?? 0;
        case 0x88ED: return boundBuffers[PIXEL_PACK_BUFFER_SLOT]?.name ?? 0;
        case 0x88EF: return boundBuffers[PIXEL_UNPACK_BUFFER_SLOT]?.name ?? 0;
        // GL_VERTEX_ARRAY_BINDING, GL_CURRENT_PROGRAM
        case 0x85B5: return vertexArray.name;
        case 0x8B8D: return program?.name ?? 0;
        default: return null;
    }
}

export function useVertexArray(ctx: OpenGLContext, vertexArray: GLVertexArray): void {
    const { fixed } = ctx.objects.vertexArray = vertexArray;
    ctx.vertexArray = fixed.vertex;
    ctx.normalArray = fixed.normal;
    ctx.colorArray = fixed.color;
    ctx.texCoordArrays = fixed.texCoords;
}

/** Records a GL error; the first one stays until glGetError takes it. The call then has no effect. */
export function fail(ctx: OpenGLContext, error: number): 0 {
    if (ctx.error === GL_NO_ERROR) ctx.error = error;
    return 0;
}

export function writeInts(address: number, values: ArrayLike<number>): void {
    for (let i = 0; i < values.length; i++) Mem.writeUint32(address + i * 4, values[i] >>> 0);
}

/** `length` below zero: the text ends at its NUL. */
export function readText(ctx: OpenGLContext, address: number, length = -1): string {
    if (!address) return "";
    const { u8 } = guestViews(ctx);
    const end = length < 0 ? u8.indexOf(0, address) : address + length;
    // slice, not subarray: a TextDecoder refuses shared memory.
    return end <= address ? "" : new TextDecoder("latin1").decode(u8.slice(address, end));
}

/** The `bufSize, length, text` triple of every query that returns a string. */
export function writeText(text: string, capacity: number, lengthAddress: number, address: number): void {
    const kept = capacity > 0 && address ? text.slice(0, capacity - 1) : "";
    if (capacity > 0 && address) Mem.writeBytes(address, new TextEncoder().encode(`${kept}\0`));
    if (lengthAddress) Mem.writeUint32(lengthAddress, kept.length);
}
