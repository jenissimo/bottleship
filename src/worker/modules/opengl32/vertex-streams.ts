/**
 * The arrays that a program reads, sorted into the vertex buffers of one draw. Attributes that lie
 * together in memory share a stream; what WebGPU has no format for, and values without an array, go
 * into a last stream of their own.
 */

import { isValidAddress } from "../../core/memory/address-guard";
import { elemSize, normScale, readComp, type GuestViews } from "./client-arrays";
import { GL_UNSIGNED_BYTE, GL_UNSIGNED_INT, GL_UNSIGNED_SHORT, MAX_VERTEX_ATTRIBS } from "./constants";
import type { GLArrayPointer, OpenGLContext } from "./context";
import type { LinkedProgram } from "./glsl";
import { AttributeClass, type GLBuffer } from "./objects";
import { VERTEX_FORMATS, vertexFormat, WIDE_FORMATS } from "./pipeline-key";

/** WebGPU has eight vertex buffers; the last one is for converted and constant attributes. */
export const MAX_ARRAY_STREAMS = 7;
/** Largest distance between vertices that a WebGPU vertex buffer can have. */
const MAX_STRIDE = 2048;
/** An input of the last stream: four components of 32 bits. */
const WIDE_BYTES = 16;

export interface ProgramInput {
    readonly attribute: number;
    readonly components: number;
    /** Reads the fixed-function array of this attribute, by its `gl_` name. */
    readonly legacy: boolean;
}

export function inputsOf({ attributes, vertexInputs }: LinkedProgram): ProgramInput[] {
    // `vertex.attrib[n]` of an assembly program is a generic attribute.
    const legacy = new Set(attributes.filter(({ name }) => /^gl_(?!arb)/.test(name)).map(({ location }) => location));
    return vertexInputs.map(({ attribute, components }) => ({ attribute, components, legacy: legacy.has(attribute) }));
}

/** The streams of one draw as parallel arrays. @transient(filled and read inside one draw) */
export const streams = {
    count: 0,
    buffer: Array.from({ length: MAX_ARRAY_STREAMS }, () => null as GLBuffer | null),
    /** Where the first attribute of vertex 0 begins, and where the last one ends. */
    low: new Float64Array(MAX_ARRAY_STREAMS),
    high: new Float64Array(MAX_ARRAY_STREAMS),
    stride: new Int32Array(MAX_ARRAY_STREAMS),
    /** Place of the first vertex in the bytes of the batch, -1 to read the renderer's copy. */
    offset: new Float64Array(MAX_ARRAY_STREAMS),
    /** Inputs in the last stream, and its place in the bytes of the batch. */
    others: 0,
    last: 0,
    /** Vertices that the shortest and the longest array in a buffer has; Infinity stands for client memory. */
    least: 0,
    most: 0,
};
/** By input: its index into VERTEX_FORMATS, its stream (-1 for the last one) and its place in a vertex.
 *  @transient(filled and read inside one draw) */
export const inputs = {
    format: new Int32Array(MAX_VERTEX_ATTRIBS),
    stream: new Int32Array(MAX_VERTEX_ATTRIBS),
    offset: new Float64Array(MAX_VERTEX_ATTRIBS),
};

/** The array behind one input. @transient(filled and read inside one draw) */
const array = { buffer: null as GLBuffer | null, pointer: 0, stride: 0, size: 0, type: 0, normalized: false, integer: false, bgra: false };

function fromFixed(source: GLArrayPointer, normalized: boolean): true {
    array.buffer = source.buffer;
    array.pointer = source.pointer;
    array.size = source.size;
    array.type = source.type;
    array.stride = source.stride || source.size * elemSize(source.type);
    array.normalized = normalized;
    array.integer = array.bgra = false;
    return true;
}

function fixedArray(ctx: OpenGLContext, attribute: number): boolean {
    if (attribute === 0) return ctx.vertexArray.enabled && fromFixed(ctx.vertexArray, false);
    if (attribute === 2) return ctx.normalArray.enabled && fromFixed(ctx.normalArray, true);
    if (attribute === 3) return ctx.colorArray.enabled && fromFixed(ctx.colorArray, true);
    const { secondaryColor, fogCoord } = ctx.objects.vertexArray.fixed;
    if (attribute === 4) return secondaryColor.enabled && fromFixed(secondaryColor, true);
    if (attribute === 5) return fogCoord.enabled && fromFixed(fogCoord, false);
    const coordinates = ctx.texCoordArrays[attribute - 8];
    return !!coordinates?.enabled && fromFixed(coordinates, false);
}

/** The class of an attribute that `array` gives. */
const classOfArray = (): AttributeClass => !array.integer ? AttributeClass.FLOAT
    : array.type === GL_UNSIGNED_BYTE || array.type === GL_UNSIGNED_SHORT || array.type === GL_UNSIGNED_INT ? AttributeClass.UINT : AttributeClass.INT;

function findArray(ctx: OpenGLContext, { attribute, legacy }: ProgramInput): boolean {
    // Attribute 0 is the vertex position under both names, and the generic array goes first.
    if (attribute === 0) return genericArray(ctx, 0) || fixedArray(ctx, 0);
    return (legacy && fixedArray(ctx, attribute)) || genericArray(ctx, attribute);
}

function genericArray(ctx: OpenGLContext, attribute: number): boolean {
    const { vertexArray } = ctx.objects, bit = 1 << attribute;
    if (!(vertexArray.enabled & bit)) return false;
    array.buffer = vertexArray.buffers[attribute];
    array.pointer = vertexArray.pointer[attribute];
    array.size = vertexArray.size[attribute];
    array.type = vertexArray.type[attribute];
    array.stride = vertexArray.stride[attribute] || array.size * elemSize(array.type);
    array.normalized = (vertexArray.normalized & bit) !== 0;
    array.integer = (vertexArray.integer & bit) !== 0;
    array.bgra = (vertexArray.bgra & bit) !== 0;
    return true;
}

/** How many elements of `array` lie inside its buffer. */
function elementsInBuffer(buffer: GLBuffer): number {
    const { pointer, size, type, stride } = array;
    return Math.max(0, Math.floor((buffer.size - pointer - size * elemSize(type)) / stride) + 1);
}

function joinStream(bytes: number): number {
    const { low, high } = streams, { buffer, pointer, stride } = array;
    for (let s = 0; s < streams.count; s++) {
        if (streams.buffer[s] !== buffer || streams.stride[s] !== stride) continue;
        const from = Math.min(low[s], pointer), to = Math.max(high[s], pointer + bytes);
        if (to - from > stride) continue;
        low[s] = from;
        high[s] = to;
        return s;
    }
    if (streams.count === MAX_ARRAY_STREAMS) return -1;
    const s = streams.count++;
    streams.buffer[s] = buffer;
    streams.stride[s] = stride;
    low[s] = pointer;
    high[s] = pointer + bytes;
    return s;
}

/** Sorts the inputs into streams. True when one of them has an array that has to be converted. */
export function layOutStreams(ctx: OpenGLContext, wanted: readonly ProgramInput[]): boolean {
    streams.count = streams.others = streams.most = 0;
    streams.least = Infinity;
    let converts = false;
    for (let i = 0; i < wanted.length; i++) {
        inputs.stream[i] = inputs.format[i] = -1;
        if (!findArray(ctx, wanted[i])) {
            streams.others++;
            continue;
        }
        const { pointer, size, type, stride, buffer } = array;
        const elements = buffer ? elementsInBuffer(buffer) : Infinity;
        streams.least = Math.min(streams.least, elements);
        streams.most = Math.max(streams.most, elements);
        const format = array.bgra || (pointer | stride) & 3 || stride > MAX_STRIDE ? -1 : vertexFormat(type, size, array.normalized, wanted[i].components);
        const bytes = format < 0 ? 0 : VERTEX_FORMATS[format].bytes;
        const stream = format >= 0 && bytes <= stride ? joinStream(bytes) : -1;
        if (stream >= 0) {
            inputs.stream[i] = stream;
            inputs.format[i] = format;
            inputs.offset[i] = pointer;
            continue;
        }
        converts = true;
        streams.others++;
        inputs.format[i] = WIDE_FORMATS[classOfArray()];
    }
    // The streams are complete, and with them the place of their first attribute.
    for (let i = 0; i < wanted.length; i++) if (inputs.stream[i] >= 0) inputs.offset[i] -= streams.low[inputs.stream[i]];
    return converts;
}

/** The same bytes as floats and as integers. */
export interface VertexWords { readonly floats: Float32Array; readonly words: Uint32Array }

const isCurrentGeneric = ({ attribute, legacy }: ProgramInput): boolean => !legacy || attribute === 0;

/** The class of the current value of an attribute. */
const currentClass = (ctx: OpenGLContext, input: ProgramInput): AttributeClass =>
    isCurrentGeneric(input) ? ctx.objects.attributeClasses[input.attribute] : AttributeClass.FLOAT;

/** The current value of an attribute, as four words from `at` on. */
export function writeCurrent(ctx: OpenGLContext, input: ProgramInput, { floats, words }: VertexWords, at: number): void {
    const { attribute } = input;
    if (isCurrentGeneric(input)) {
        const { attributeBits } = ctx.objects;
        for (let k = 0; k < 4; k++) words[at + k] = attributeBits[attribute * 4 + k];
        return;
    }
    if (attribute === 5) {
        floats[at] = ctx.currentFogCoord;
        floats[at + 1] = floats[at + 2] = 0;
        floats[at + 3] = 1;
        return;
    }
    const value = attribute === 2 ? ctx.currentNormal : attribute === 3 ? ctx.currentColor
        : attribute === 4 ? ctx.currentSecondaryColor : ctx.currentTexCoord[attribute - 8];
    for (let k = 0; k < 4; k++) floats[at + k] = value[k] ?? 1;
}

/** Vertices of `array` from `first` on, four words for each `step` words. False when client memory cannot be read. */
function convertArray(views: GuestViews, first: number, count: number, { floats, words }: VertexWords, at: number, step: number): boolean {
    const { buffer, pointer, stride, size, type, bgra, integer } = array;
    const bytes = elemSize(type), base = (buffer?.address ?? 0) + pointer + first * stride;
    if (!buffer && !isValidAddress(views.u8, base, (count - 1) * stride + size * bytes, "r")) return false;
    const readable = buffer ? elementsInBuffer(buffer) - first : count;
    // The lowest integer of a type is a little below -1, which is where its range ends.
    const scale = array.normalized ? normScale(type) : 1, least = array.normalized ? -1 : -Infinity;
    const target = integer ? words : floats;
    for (let v = 0; v < count; v++) {
        const from = base + v * stride;
        for (let k = 0; k < 4; k++) {
            target[at + v * step + k] = k >= size || v >= readable ? +(k === 3) : Math.max(least, readComp(views, from + (bgra && k < 3 ? 2 - k : k) * bytes, type) * scale);
        }
    }
    return true;
}

/** The value that `readElement` found, and how many components its array has. @transient(filled and read inside one call) */
export const element = { floats: new Float32Array(4), words: new Uint32Array(0), size: 0 };
element.words = new Uint32Array(element.floats.buffer);

/** Reads vertex `index` of every array that is on into `element`, that of the position last. False when client memory cannot be read. */
export function readElement(
    ctx: OpenGLContext, views: GuestViews, index: number, visit: (attribute: number, generic: boolean, kind: AttributeClass) => void,
): boolean {
    for (let attribute = MAX_VERTEX_ATTRIBS - 1; attribute >= 0; attribute--) {
        const generic = genericArray(ctx, attribute);
        if (generic && !visitElement(views, index, attribute, true, visit)) return false;
        // Attribute 0 is the vertex position under both names, and the generic array goes first.
        if (!(generic && attribute === 0) && fixedArray(ctx, attribute) && !visitElement(views, index, attribute, false, visit)) return false;
    }
    return true;
}

function visitElement(views: GuestViews, index: number, attribute: number, generic: boolean, visit: (attribute: number, generic: boolean, kind: AttributeClass) => void): boolean {
    if (!convertArray(views, index, 1, element, 0, 0)) return false;
    element.size = array.size;
    visit(attribute, generic, classOfArray());
    return true;
}

/** Vertices that are at `place` of the batch already, every input as four words, are all in the last stream. Returns its stride. */
export function layOutVertices(ctx: OpenGLContext, wanted: readonly ProgramInput[], place: number): number {
    streams.count = 0;
    streams.others = wanted.length;
    streams.last = place;
    for (let i = 0; i < wanted.length; i++) {
        inputs.stream[i] = -1;
        inputs.format[i] = WIDE_FORMATS[currentClass(ctx, wanted[i])];
        inputs.offset[i] = i * WIDE_BYTES;
    }
    return wanted.length * WIDE_BYTES;
}

/** Fills the last stream: converted arrays for the vertices from `first` on, and the constants. Returns its
 *  stride, or -1 when an array in client memory cannot be read. */
export function writeLastStream(ctx: OpenGLContext, views: GuestViews, wanted: readonly ProgramInput[], first: number, count: number): number {
    const { frame } = ctx;
    const vertexBytes = streams.others * WIDE_BYTES;
    const place = streams.last = frame.reserve(vertexBytes * count, 4);
    for (let i = 0, offset = 0; i < wanted.length; i++) {
        if (inputs.stream[i] >= 0) continue;
        const start = place + offset;
        inputs.offset[i] = offset;
        offset += WIDE_BYTES;
        if (inputs.format[i] < 0) {
            inputs.format[i] = WIDE_FORMATS[currentClass(ctx, wanted[i])];
            writeCurrent(ctx, wanted[i], frame, start >>> 2);
            for (let v = 1; v < count; v++) frame.bytes.copyWithin(start + v * vertexBytes, start, start + WIDE_BYTES);
            continue;
        }
        findArray(ctx, wanted[i]);
        if (!convertArray(views, first, count, frame, start >>> 2, vertexBytes >>> 2)) return -1;
    }
    return vertexBytes;
}
