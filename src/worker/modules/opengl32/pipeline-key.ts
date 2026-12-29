/**
 * How a pipeline of a program is described: numbers only, so that a description can be compared,
 * sent to the renderer and written down. GL enumerants stay what they are.
 */

import { GL_BYTE, GL_FLOAT, GL_HALF_FLOAT, GL_INT, GL_SHORT, GL_UNSIGNED_BYTE, GL_UNSIGNED_INT, GL_UNSIGNED_SHORT } from "./constants";
import { AttributeClass } from "./objects";

export const enum PipelineWord {
    PROGRAM = 0,
    /** Index into TOPOLOGIES. */
    TOPOLOGY,
    /** Bytes of an index when a strip is drawn with indices, else 0. */
    STRIP_INDEX,
    FLAGS,
    /** GL function minus GL_NEVER, 7 (always) without the test. */
    ALPHA_FUNC,
    DEPTH_FUNC,
    BLEND_SRC_RGB, BLEND_DST_RGB, BLEND_EQUATION_RGB,
    BLEND_SRC_ALPHA, BLEND_DST_ALPHA, BLEND_EQUATION_ALPHA,
    STENCIL_FUNC_FRONT, STENCIL_FAIL_FRONT, STENCIL_ZFAIL_FRONT, STENCIL_ZPASS_FRONT,
    STENCIL_FUNC_BACK, STENCIL_FAIL_BACK, STENCIL_ZFAIL_BACK, STENCIL_ZPASS_BACK,
    STENCIL_READ_MASK, STENCIL_WRITE_MASK,
    /** Bits of the floats. */
    OFFSET_FACTOR, OFFSET_UNITS,
    /** The target: ColorFormat and written components of every output (OUTPUT_BITS each), and DepthFormat. */
    COLOR_FORMATS, COLOR_MASKS, DEPTH_FORMAT,
    /** Samples of its pixels, and coverageOf it. */
    SAMPLES, COVERAGE,
    STREAMS,
    /** Strides of the streams, one word for each vertex input (packVertexInput), one of TEXTURE_FLAG for each texture. */
    LAYOUT,
}

export const enum PipelineFlag {
    /** The target has its lowest row first, as images have it and the window does not. */
    BOTTOM_UP = 1,
    DEPTH_TEST = 32, DEPTH_WRITE = 64, STENCIL_TEST = 128,
    CULL_FRONT = 256, CULL_BACK = 512, FRONT_CW = 1024,
    /** Back faces take gl_BackColor. */
    TWO_SIDED = 2048,
    /** glDepthRange with near behind far. */
    DEPTH_REVERSED = 4096,
    /** The last STIPPLE_ROWS words are the pattern of glPolygonStipple. */
    STIPPLED = 8192,
    /** The first of eight, one for each output. */
    BLEND = 1 << 14, EVERY_BLEND = 0xFF << 14,
}

export const TOPOLOGIES = ["point-list", "line-list", "line-strip", "triangle-list", "triangle-strip"] as const satisfies readonly GPUPrimitiveTopology[];
export const enum Topology { POINTS = 0, LINES, LINE_STRIP, TRIANGLES, TRIANGLE_STRIP }

export interface VertexFormat {
    readonly name: GPUVertexFormat;
    readonly bytes: number;
    readonly components: number;
    /** What the shader is given. */
    readonly kind: AttributeClass;
}

const FLOAT = AttributeClass.FLOAT, INT = AttributeClass.INT, UINT = AttributeClass.UINT;

/** Per component type: name, bytes of a component, class, and the component counts there are. */
const FAMILIES: readonly (readonly [type: number, normalized: boolean, name: string, bytes: number, kind: AttributeClass, counts: readonly number[]])[] = [
    [GL_FLOAT, false, "float32", 4, FLOAT, [1, 2, 3, 4]],
    [GL_HALF_FLOAT, false, "float16", 2, FLOAT, [2, 4]],
    [GL_INT, false, "sint32", 4, INT, [1, 2, 3, 4]],
    [GL_UNSIGNED_INT, false, "uint32", 4, UINT, [1, 2, 3, 4]],
    [GL_SHORT, false, "sint16", 2, INT, [2, 4]],
    [GL_UNSIGNED_SHORT, false, "uint16", 2, UINT, [2, 4]],
    [GL_BYTE, false, "sint8", 1, INT, [2, 4]],
    [GL_UNSIGNED_BYTE, false, "uint8", 1, UINT, [2, 4]],
    [GL_SHORT, true, "snorm16", 2, FLOAT, [2, 4]],
    [GL_UNSIGNED_SHORT, true, "unorm16", 2, FLOAT, [2, 4]],
    [GL_BYTE, true, "snorm8", 1, FLOAT, [2, 4]],
    [GL_UNSIGNED_BYTE, true, "unorm8", 1, FLOAT, [2, 4]],
];

export const VERTEX_FORMATS: readonly VertexFormat[] = FAMILIES.flatMap(([, , name, bytes, kind, counts]) => counts.map(components => ({
    name: (components === 1 ? name : `${name}x${components}`) as GPUVertexFormat, bytes: bytes * components, components, kind,
})));

/** By type and normalization, then by component count: the first format that holds as many. @transient(constant, derived from FAMILIES) */
const FORMAT_OF: ReadonlyMap<number, readonly number[]> = new Map(FAMILIES.map(([type, normalized, name]) => [
    formatKey(type, normalized),
    [1, 2, 3, 4].map(count => VERTEX_FORMATS.findIndex(format => format.name.split("x")[0] === name && format.components >= count)),
]));

function formatKey(type: number, normalized: boolean): number { return normalized ? -type : type; }

/** The format of an array element, or -1 when the values have to be converted: WebGPU has no doubles, no
 *  normalized 32-bit integers, and a format that is too wide would show the shader what lies behind. Integers
 *  for a float input stay integers here, the vertex module turns them into floats. */
export function vertexFormat(type: number, size: number, normalized: boolean, read: number): number {
    const normalizes = normalized && type !== GL_FLOAT && type !== GL_HALF_FLOAT;
    const format = FORMAT_OF.get(formatKey(type, normalizes))?.[size - 1] ?? -1;
    return format >= 0 && VERTEX_FORMATS[format].components > size && read > size ? -1 : format;
}

/** Four 32-bit components of each class, for converted and constant attributes. */
export const WIDE_FORMATS: readonly number[] = ["float32x4", "sint32x4", "uint32x4"].map(name => VERTEX_FORMATS.findIndex(format => format.name === name));

export const packVertexInput = (format: number, stream: number, offset: number): number => format | stream << 8 | offset << 12;
export const unpackVertexInput = (word: number): { format: VertexFormat; stream: number; offset: number } =>
    ({ format: VERTEX_FORMATS[word & 0xFF], stream: word >>> 8 & 15, offset: word >>> 12 });
