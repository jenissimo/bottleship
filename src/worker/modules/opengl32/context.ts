/**
 * OpenGL 1.3 context state machine.
 * Column-major 4x4 matrices (OpenGL convention). 16-element Float32Array per matrix.
 */

import { Process } from "../../core/process";
import { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import { GLCvaState, createCvaState } from "./client-arrays";
import { plainContextOffer, type GLContextOffer } from "./capabilities";
import { DEFAULT_LIMITS } from "./glsl/builtins";
import { PROGRAM_MATRICES } from "./assembly-programs";
import type { GLAttributeStack } from "./attribute-stack";
import { WINDOW_TARGET, type GLDrawTarget } from "./draw-target";
import { createGLObjects, drawBuffersOf, type GLBuffer, type GLObjects } from "./objects";
import { GLFrameData } from "./frame-data";
import type { ProgramFeed } from "./program-draw";
import { GLTextureChanges } from "./texture-changes";
import { TEXTURE_TARGETS, TextureTarget, type GLTextureObject } from "./texture-object";
import { GL_MODELVIEW, GL_LESS, GL_ONE, GL_ZERO, GL_FUNC_ADD, GL_ALWAYS, GL_BACK, GL_CCW, GL_SMOOTH,
         GL_EXP, GL_FILL, GL_MODULATE, GL_NEAREST, GL_REPEAT, GL_TEXTURE0,
         GL_EYE_LINEAR,
         GL_ADD, GL_REPLACE, GL_ADD_SIGNED, GL_INTERPOLATE, GL_SUBTRACT,
         GL_DOT3_RGB, GL_DOT3_RGBA, GL_DOT3_RGB_EXT, GL_DOT3_RGBA_EXT,
         GL_TEXTURE, GL_CONSTANT, GL_PRIMARY_COLOR, GL_PREVIOUS,
         GL_SRC_COLOR, GL_ONE_MINUS_SRC_COLOR, GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA,
         GL_BLEND, GL_COMBINE, GL_FRAGMENT_DEPTH, GL_RENDER, NAME_STACK_MAX_DEPTH,
         GL_MATRIX0, GL_COLOR_MATERIAL, GL_FRONT, GL_AMBIENT, GL_DIFFUSE, GL_SPECULAR,
         GL_EMISSION, GL_AMBIENT_AND_DIFFUSE, GL_DITHER, GL_MULTISAMPLE,
         MAX_TEXTURE_COORDS,
       } from "./constants";

// ---- Draw command types ----

/** Floats per vertex in the flat buffer: [x,y,z,w, r,g,b,a, nx,ny,nz, s0,t0,s1,t1, sr,sg,sb]; after
 *  transformFlatVerts with GL_FOG enabled, nx (VERT_FOG_DIST) holds the eye-space |z_e|. */
export const VERT_FLOATS = 18;
/** Separate specular RGB, added after texture application. */
export const VERT_SECONDARY_COLOR = 15;

export const VERT_FOG_DIST = 8;

// ---- Pre-baked display list types ----

export type GLPrebakedItem =
    | ({ kind: 'cmd' } & GLListCommand)
    /** `inherited` has the attributes (InheritedAttribute) that the list had not set at this primitive. */
    | {
        kind: 'verts'; mode: number; flatVerts: Float32Array; count: number; inherited: number;
        /** The commands of the list that make it. */
        from: number; to: number;
        /** Whether the vertices have everything that these commands say. */
        complete: boolean;
    };

export const enum GLDrawCommandType {
    CLEAR = 0,
    DRAW = 1,
    VIEWPORT = 2,
    SCISSOR = 3,
    COPY_TEX_IMAGE = 4,
    /** With a program; what the record points at is in GLFrameData. */
    PROGRAM_DRAW = 5,
    /** What the draws and clears from here on write to; a batch begins with the window. */
    TARGET = 6,
    /** Pixels of one frame buffer into the target. */
    BLIT = 7,
    /** Levels of a texture, each from the one above it. */
    MIPMAPS = 8,
}
/** The highest of them. */
export const LAST_COMMAND_TYPE = GLDrawCommandType.MIPMAPS;

// ---- Flat (SoA) command stream ----
//
// A frame's commands are fixed-size records over two parallel typed arrays: one
// Int32Array for enums/handles/bit flags, one Float32Array for the float state.
// Vertices are NOT owned by a command — they live in the per-frame GLVertexArena
// and a DRAW references them as (CI_VERT_OFFSET, CI_VERT_COUNT). Both the stream
// and the arena are reset (not reallocated) at present, so nothing may retain a
// command or an arena slice past executeFrame().

/** Int32 slots per command record. */
export const CMD_I32 = 38;
/** Float32 slots per command record. */
export const CMD_F32 = 20;
/** Slots that the records of old saved states have. */
export const LEGACY_CMD_I32 = 37;
export const LEGACY_CMD_F32 = 18;

export const CI_TYPE = 0;

// DRAW — integer state
export const CI_MODE = 1;
/** Float index of the first vertex inside the frame vertex arena. */
export const CI_VERT_OFFSET = 2;
export const CI_VERT_COUNT = 3;
export const CI_FLAGS = 4;
export const CI_DEPTH_FUNC = 5;
export const CI_BLEND_SRC = 6;
export const CI_BLEND_DST = 7;
export const CI_ALPHA_FUNC = 8;
export const CI_CULL_FACE = 9;
export const CI_FRONT_FACE = 10;
export const CI_TEX_ID0 = 11;
export const CI_TEX_ID1 = 12;
export const CI_TEXENV0 = 13;
export const CI_TEXENV1 = 14;
export const CI_SHADE_MODEL = 15;
export const CI_FOG_MODE = 16;
export const CI_POLYGON_MODE = 17;
export const CI_STENCIL_FUNC = 18;
export const CI_STENCIL_REF = 19;
export const CI_STENCIL_MASK = 20;
export const CI_STENCIL_FAIL = 21;
export const CI_STENCIL_ZFAIL = 22;
export const CI_STENCIL_ZPASS = 23;
export const CI_STENCIL_WRITE_MASK = 24;
export const CI_SCISSOR_X = 25;
export const CI_SCISSOR_Y = 26;
export const CI_SCISSOR_W = 27;
export const CI_SCISSOR_H = 28;
/** Viewport active when the draw was emitted; also the VIEWPORT command payload. */
export const CI_VP_X = 29;
export const CI_VP_Y = 30;
export const CI_VP_W = 31;
export const CI_VP_H = 32;
/** Packed GL_COMBINE state per unit (see "Combiner encoding" below). Only read when
 *  the matching CI_TEXENV slot is GL_COMBINE. */
export const CI_COMBINE0_RGB = 33;
export const CI_COMBINE0_ALPHA = 34;
export const CI_COMBINE1_RGB = 35;
export const CI_COMBINE1_ALPHA = 36;
/** What the colour masks let through for the outputs behind the first one, OUTPUT_BITS each. */
export const CI_OTHER_COLOR_MASKS = 37;

// CLEAR — aliases over the same slots (a record is only ever one command type)
export const CI_CLEAR_MASK = 1;
export const CI_CLEAR_STENCIL = 2;
/** With CLEAR_PART: components to clear by output, see GLDrawTarget, bits of the stencil values, and the scissor box where DRAW has it. */
export const CI_CLEAR_COMPONENTS = 3;
export const CI_CLEAR_STENCIL_MASK = 4;
/** In the mask: the buffers are not cleared as a whole. */
export const CLEAR_PART = 1 << 16;

export const CI_COPY_TEX_ID = 1;
/** COPY_* bits. */
export const CI_COPY_TEX_FLAGS = 2;
export const CI_COPY_TEX_FORMAT = 3;
export const CI_COPY_TEX_X = 4;
export const CI_COPY_TEX_Y = 5;
export const CI_COPY_TEX_W = 6;
export const CI_COPY_TEX_H = 7;
export const CI_COPY_TEX_DST_X = 8;
export const CI_COPY_TEX_DST_Y = 9;
export const CI_COPY_TEX_IMAGE = 10;
/** The image to copy from, with COPY_FROM_IMAGE. */
export const CI_COPY_TEX_SOURCE_ID = 11;
export const CI_COPY_TEX_SOURCE_IMAGE = 12;
/** The slice of a volume to copy to. */
export const CI_COPY_TEX_DST_Z = 13;

/** Nothing of the image stays but what is copied. */
export const COPY_REPLACING = 1;
/** The pixels are those of an image and not of the window. */
export const COPY_FROM_IMAGE = 2;
/** Depth values and not colours, with the stencil values if the format has them. */
export const COPY_DEPTH = 4;

// TARGET
/** 0 for the window; the other slots then say nothing. */
export const CI_TARGET_WIDTH = 1;
export const CI_TARGET_HEIGHT = 2;
/** Texture with the image for depth and stencil, 0 for none. */
export const CI_TARGET_DEPTH_ID = 3;
export const CI_TARGET_DEPTH_IMAGE = 4;
/** Components of the outputs, see GLDrawTarget. */
export const CI_TARGET_COMPONENTS = 5;
export const CI_TARGET_OUTPUT_COUNT = 6;
/** Pairs: texture, image. */
export const CI_TARGET_OUTPUTS = 7;

// BLIT; the scissor box lies where DRAW has it
/** GL_*_BUFFER_BIT of what both sides have. */
export const CI_BLIT_MASK = 1;
/** BLIT_* bits. */
export const CI_BLIT_FLAGS = 2;
/** Two corners of the source, then two of the target: x, y, x, y. */
export const CI_BLIT_FROM = 3;
export const CI_BLIT_TO = 7;
/** Textures and images to read, 0 where the mask or the window needs none. */
export const CI_BLIT_COLOR_ID = 11;
export const CI_BLIT_COLOR_IMAGE = 12;
export const CI_BLIT_DEPTH_ID = 13;
export const CI_BLIT_DEPTH_IMAGE = 14;
/** What a depth value has to be next to the one that is there, and the stencil bits that stay as they are. */
export const CI_BLIT_DEPTH_FUNC = 15;
export const CI_BLIT_KEPT_STENCIL = 16;
/** With BLIT_ZOOM, where the corners of the source lie in the target: between pixels, while CI_BLIT_TO has whole ones. */
export const CF_BLIT_TO = 0;

/** Colours are filtered. */
export const BLIT_LINEAR = 1;
export const BLIT_SCISSOR = 2;
/** The pixels are those of the window and not of images. */
export const BLIT_FROM_WINDOW = 4;
export const BLIT_ZOOM = 8;

// MIPMAPS
export const CI_MIPMAPS_ID = 1;
/** Images of one level, and which of them: the first, and the one behind the last. */
export const CI_MIPMAPS_SIDES = 2;
export const CI_MIPMAPS_FIRST_SIDE = 3;
export const CI_MIPMAPS_END_SIDE = 4;
/** The level that is there, and the last one to make. */
export const CI_MIPMAPS_BASE = 5;
export const CI_MIPMAPS_LAST = 6;
/** 1 when a later record makes the same levels before anything reads them. */
export const CI_MIPMAPS_REPEATED = 7;

// PROGRAM_DRAW; flags, stencil reference, scissor and viewport lie where DRAW has them
/** Number of its description (pipeline-key.ts). */
export const CI_PROGRAM_PIPELINE = 1;
/** First index, or first vertex without indices. */
export const CI_PROGRAM_FIRST = 2;
export const CI_PROGRAM_COUNT = 3;
export const CI_PROGRAM_BASE = 5;
export const CI_PROGRAM_INSTANCES = 6;
/** A buffer of the renderer, FRAME_BYTES, or -1 without indices. */
export const CI_PROGRAM_INDEX_BUFFER = 7;
export const CI_PROGRAM_INDEX_SIZE = 8;
/** Where buffers and textures of the draw begin in the links of the batch. */
export const CI_PROGRAM_LINKS = 10;
/** Where its textures begin in the links. */
export const CI_PROGRAM_TEXTURES = 11;
/** Where the default uniform block is in the bytes of the batch. */
export const CI_PROGRAM_UNIFORMS = 12;
export const CI_PROGRAM_TEXTURE_COUNT = 13;
/** Where its driver block is in the bytes of the batch. */
export const CI_PROGRAM_DRIVER = 14;
/** The occlusion query that counts its samples (GLQuery.number), 0 for none. */
export const CI_PROGRAM_QUERY = 15;

// PROGRAM_DRAW — float state next to CF_ALPHA_REF and the depth range
export const CF_PROGRAM_BLEND_COLOR = 1; // ..4

// DRAW — float state
export const CF_ALPHA_REF = 0;
export const CF_FOG_R = 1;
export const CF_FOG_G = 2;
export const CF_FOG_B = 3;
export const CF_FOG_A = 4;
export const CF_FOG_DENSITY = 5;
export const CF_FOG_START = 6;
export const CF_FOG_END = 7;
export const CF_DEPTH_RANGE_NEAR = 8;
export const CF_DEPTH_RANGE_FAR = 9;
/** GL_TEXTURE_ENV_COLOR per unit — the GL_CONSTANT combiner argument. */
export const CF_ENV_COLOR0 = 10; // ..13
export const CF_ENV_COLOR1 = 14; // ..17
export const CF_POLYGON_OFFSET_FACTOR = 18;
export const CF_POLYGON_OFFSET_UNITS = 19;

// CLEAR — float aliases
export const CF_CLEAR_R = 0;
export const CF_CLEAR_G = 1;
export const CF_CLEAR_B = 2;
export const CF_CLEAR_A = 3;
export const CF_CLEAR_DEPTH = 4;

/** DRAW boolean state, packed into CI_FLAGS. */
export const DF_DEPTH_TEST = 1 << 0;
export const DF_DEPTH_MASK = 1 << 1;
export const DF_BLEND = 1 << 2;
export const DF_ALPHA_TEST = 1 << 3;
export const DF_CULL = 1 << 4;
export const DF_FOG = 1 << 5;
/** Red to alpha are four bits in a row. They and DF_BLEND are about the first output. */
export const DF_COLOR_MASK_R = 1 << 6;
export const DF_COLOR_MASK_G = 1 << 7;
export const DF_COLOR_MASK_B = 1 << 8;
export const DF_COLOR_MASK_A = 1 << 9;
export const DF_STENCIL_TEST = 1 << 10;
export const DF_SCISSOR = 1 << 11;
/** The rows of the pattern (polygon-stipple.ts) follow the vertices of the draw. */
export const DF_POLYGON_STIPPLE = 1 << 12;
/** Five bits: coverageOf the target. */
export const DF_COVERAGE_SHIFT = 13;
/** A bit for every output behind the first one that is blended. */
export const DF_OTHER_BLENDS_SHIFT = 18;

export class GLCommandStream {
    readonly textureChanges = new GLTextureChanges(this);
    count = 0;
    /** The target of the last TARGET record; null while it is not known, after restore(). */
    target: GLDrawTarget | null = WINDOW_TARGET;
    i32: Int32Array;
    f32: Float32Array;
    private capacity: number;

    constructor(capacity = 2048) {
        this.capacity = capacity;
        this.i32 = new Int32Array(capacity * CMD_I32);
        this.f32 = new Float32Array(capacity * CMD_F32);
    }

    /** Reserve one record and return its index. Slots are NOT cleared — the
     *  emitter writes every slot its command type reads. */
    alloc(type: GLDrawCommandType): number {
        if (this.count === this.capacity) this.grow();
        const idx = this.count++;
        this.i32[idx * CMD_I32 + CI_TYPE] = type;
        return idx;
    }

    /** Drop the most recently allocated record (used when a draw merges backwards). */
    pop(): void {
        if (this.count > 0) this.count--;
    }

    typeAt(idx: number): number {
        return this.i32[idx * CMD_I32 + CI_TYPE];
    }

    reset(): void {
        this.textureChanges.reset();
        this.count = 0;
        this.target = WINDOW_TARGET;
    }

    restore(count: number, i32: Int32Array, f32: Float32Array): void {
        this.textureChanges.reset();
        while (this.capacity < count) this.grow();
        this.i32.set(i32.subarray(0, count * CMD_I32));
        this.f32.set(f32.subarray(0, count * CMD_F32));
        this.count = count;
        this.target = null;
    }

    private grow(): void {
        const capacity = this.capacity * 2;
        const i32 = new Int32Array(capacity * CMD_I32);
        i32.set(this.i32);
        const f32 = new Float32Array(capacity * CMD_F32);
        f32.set(this.f32);
        this.i32 = i32;
        this.f32 = f32;
        this.capacity = capacity;
    }
}

/** Growable per-frame vertex store. Draw commands hold (offset, count) into it. */
export class GLVertexArena {
    data: Float32Array;
    /** Write cursor, in floats. */
    used = 0;

    constructor(vertexCapacity = 65536) {
        this.data = new Float32Array(vertexCapacity * VERT_FLOATS);
    }

    /** Guarantee room for `vertexCount` more vertices at the cursor. Doubles on
     *  overflow and preserves written data — earlier commands hold offsets into it. */
    reserve(vertexCount: number): void {
        const need = this.used + vertexCount * VERT_FLOATS;
        if (need <= this.data.length) return;
        let capacity = this.data.length;
        while (capacity < need) capacity *= 2;
        const next = new Float32Array(capacity);
        next.set(this.data.subarray(0, this.used));
        this.data = next;
    }

    reset(): void {
        this.used = 0;
    }

    restore(data: Float32Array): void {
        if (data.length > this.data.length) {
            let capacity = this.data.length;
            while (capacity < data.length) capacity *= 2;
            this.data = new Float32Array(capacity);
        }
        this.data.set(data);
        this.used = data.length;
    }
}

// ---- Texture state ----

/** GL name 0 is the DEFAULT texture object, not "no texture": it exists per target from
 *  context creation, takes uploads and parameters, and is sampled when texturing is on.
 *  It is only unnameable — glGenTextures never returns it and glDeleteTextures ignores it.
 *  Its storage needs a key outside the generated name space because the command buffer
 *  spells "texturing disabled" as 0, and id Tech 2's Draw_StretchRaw uploads every
 *  cinematic frame into it. The one of the first target, the others follow. */
export const DEFAULT_TEXTURE_STORAGE_ID = 0x7FFFFF01;

export interface GLTextureUnit {
    /** By TextureTarget, one bit for each that the fixed functions may read. */
    enabled: number;
    /** Texture name by TextureTarget, 0 for the default texture object. */
    bound: number[];
    texEnvMode: number;
    /** GL_TEXTURE_ENV_COLOR — the GL_CONSTANT combiner argument. */
    envColor: Float32Array;
    // ARB/EXT_texture_env_combine. Defaults are the spec's (GL 1.3 table 3.20), which
    // reproduce GL_MODULATE exactly, so a unit that never sets them behaves as before.
    combineRgb: number;
    combineAlpha: number;
    srcRgb: Int32Array;    // [SOURCE0_RGB, SOURCE1_RGB, SOURCE2_RGB]
    srcAlpha: Int32Array;
    opRgb: Int32Array;     // [OPERAND0_RGB, OPERAND1_RGB, OPERAND2_RGB]
    opAlpha: Int32Array;
    rgbScale: number;      // GL_RGB_SCALE: 1, 2 or 4
    alphaScale: number;    // GL_ALPHA_SCALE
    /** GL_TEXTURE_LOD_BIAS of GL_TEXTURE_FILTER_CONTROL, added to that of the texture. */
    lodBias: number;
}

/** Storage key of a texture name. */
export const textureStorageId = (name: number, target: TextureTarget): number => name || DEFAULT_TEXTURE_STORAGE_ID + target;

/** Storage key for whatever this unit has bound, the default object included. */
export function boundTextureStorageId(unit: GLTextureUnit, target: TextureTarget = TextureTarget.D2): number {
    return textureStorageId(unit.bound[target], target);
}

export const TEXTURE_UNITS = DEFAULT_LIMITS.MaxCombinedTextureImageUnits;

export function createTextureUnit(): GLTextureUnit {
    return {
        enabled: 0,
        bound: new Array<number>(TEXTURE_TARGETS).fill(0),
        texEnvMode: GL_MODULATE,
        envColor: new Float32Array([0, 0, 0, 0]),
        combineRgb: GL_MODULATE,
        combineAlpha: GL_MODULATE,
        srcRgb: new Int32Array([GL_TEXTURE, GL_PREVIOUS, GL_CONSTANT]),
        srcAlpha: new Int32Array([GL_TEXTURE, GL_PREVIOUS, GL_CONSTANT]),
        opRgb: new Int32Array([GL_SRC_COLOR, GL_SRC_COLOR, GL_SRC_ALPHA]),
        opAlpha: new Int32Array([GL_SRC_ALPHA, GL_SRC_ALPHA, GL_SRC_ALPHA]),
        rgbScale: 1,
        alphaScale: 1,
        lodBias: 0,
    };
}

// ---- Combiner encoding ----
//
// The whole per-unit combiner is squeezed into ONE int per channel so a DRAW record
// stays flat and the merge comparison in commandsEqual keeps working by value. The
// executor decodes the same two words in WGSL; the two encodings are defined here and
// mirrored in the shader, so they cannot be edited independently.
//
//   bits 0..3   function        (COMBINER_FN_*)
//   bits 4..5   arg0 source     (COMBINER_SRC_*)
//   bits 6..7   arg0 operand    (COMBINER_OP_*)
//   bits 8..9   arg1 source     bits 10..11 arg1 operand
//   bits 12..13 arg2 source     bits 14..15 arg2 operand
//   bits 16..17 log2(scale)     (0, 1 or 2 => 1x, 2x, 4x)

export const COMBINER_FN_REPLACE = 0;
export const COMBINER_FN_MODULATE = 1;
export const COMBINER_FN_ADD = 2;
export const COMBINER_FN_ADD_SIGNED = 3;
export const COMBINER_FN_INTERPOLATE = 4;
export const COMBINER_FN_SUBTRACT = 5;
export const COMBINER_FN_DOT3_RGB = 6;
export const COMBINER_FN_DOT3_RGBA = 7;

export const COMBINER_SRC_TEXTURE = 0;
export const COMBINER_SRC_CONSTANT = 1;
export const COMBINER_SRC_PRIMARY = 2;
export const COMBINER_SRC_PREVIOUS = 3;

export const COMBINER_OP_SRC_COLOR = 0;
export const COMBINER_OP_ONE_MINUS_SRC_COLOR = 1;
export const COMBINER_OP_SRC_ALPHA = 2;
export const COMBINER_OP_ONE_MINUS_SRC_ALPHA = 3;

function combinerFn(glEnum: number): number {
    switch (glEnum) {
        case GL_REPLACE: return COMBINER_FN_REPLACE;
        case GL_ADD: return COMBINER_FN_ADD;
        case GL_ADD_SIGNED: return COMBINER_FN_ADD_SIGNED;
        case GL_INTERPOLATE: return COMBINER_FN_INTERPOLATE;
        case GL_SUBTRACT: return COMBINER_FN_SUBTRACT;
        case GL_DOT3_RGB: case GL_DOT3_RGB_EXT: return COMBINER_FN_DOT3_RGB;
        case GL_DOT3_RGBA: case GL_DOT3_RGBA_EXT: return COMBINER_FN_DOT3_RGBA;
        default: return COMBINER_FN_MODULATE;
    }
}

function combinerSrc(glEnum: number): number {
    switch (glEnum) {
        case GL_CONSTANT: return COMBINER_SRC_CONSTANT;
        case GL_PRIMARY_COLOR: return COMBINER_SRC_PRIMARY;
        case GL_PREVIOUS: return COMBINER_SRC_PREVIOUS;
        default: return COMBINER_SRC_TEXTURE;
    }
}

function combinerOp(glEnum: number): number {
    switch (glEnum) {
        case GL_ONE_MINUS_SRC_COLOR: return COMBINER_OP_ONE_MINUS_SRC_COLOR;
        case GL_SRC_ALPHA: return COMBINER_OP_SRC_ALPHA;
        case GL_ONE_MINUS_SRC_ALPHA: return COMBINER_OP_ONE_MINUS_SRC_ALPHA;
        default: return COMBINER_OP_SRC_COLOR;
    }
}

function scaleLog2(scale: number): number {
    if (scale >= 4) return 2;
    if (scale >= 2) return 1;
    return 0;
}

function packCombinerWord(fn: number, src: Int32Array, op: Int32Array, scale: number): number {
    return (combinerFn(fn)
        | (combinerSrc(src[0]) << 4) | (combinerOp(op[0]) << 6)
        | (combinerSrc(src[1]) << 8) | (combinerOp(op[1]) << 10)
        | (combinerSrc(src[2]) << 12) | (combinerOp(op[2]) << 14)
        | (scaleLog2(scale) << 16)) | 0;
}

export function packCombinerRgb(unit: GLTextureUnit): number {
    return packCombinerWord(unit.combineRgb, unit.srcRgb, unit.opRgb, unit.rgbScale);
}

export function packCombinerAlpha(unit: GLTextureUnit): number {
    return packCombinerWord(unit.combineAlpha, unit.srcAlpha, unit.opAlpha, unit.alphaScale);
}

/** Neutral combiner word for a synthesized draw that does not use GL_COMBINE. Slots
 *  are never cleared by alloc(), so every DRAW emitter must write them regardless. */
export const COMBINER_WORD_DEFAULT = (COMBINER_FN_MODULATE
    | (COMBINER_SRC_TEXTURE << 4) | (COMBINER_OP_SRC_COLOR << 6)
    | (COMBINER_SRC_PREVIOUS << 8) | (COMBINER_OP_SRC_COLOR << 10)
    | (COMBINER_SRC_CONSTANT << 12) | (COMBINER_OP_SRC_ALPHA << 14)) | 0;

/**
 * Write the combiner + env-colour slots of one DRAW record. A unit that does not combine
 * gets the neutral word, and one that uses no constant colour a zero one, so two draws that
 * differ only in state they never consult still merge.
 */
export function writeTexEnvSlots(
    I: Int32Array, F: Float32Array, i: number, f: number,
    unit0: GLTextureUnit, unit1: GLTextureUnit,
): void {
    writeOneTexEnvSlot(I, F, i + CI_COMBINE0_RGB, i + CI_COMBINE0_ALPHA, f + CF_ENV_COLOR0, unit0);
    writeOneTexEnvSlot(I, F, i + CI_COMBINE1_RGB, i + CI_COMBINE1_ALPHA, f + CF_ENV_COLOR1, unit1);
}

function writeOneTexEnvSlot(
    I: Int32Array, F: Float32Array,
    rgbSlot: number, alphaSlot: number, colorSlot: number, unit: GLTextureUnit,
): void {
    const combines = unit.texEnvMode === GL_COMBINE, hasConstant = combines || unit.texEnvMode === GL_BLEND;
    I[rgbSlot] = combines ? packCombinerRgb(unit) : COMBINER_WORD_DEFAULT;
    I[alphaSlot] = combines ? packCombinerAlpha(unit) : COMBINER_WORD_DEFAULT;
    for (let k = 0; k < 4; k++) F[colorSlot + k] = hasConstant ? unit.envColor[k] : 0;
}

// ---- Matrix stack ----

export interface GLMatrixStack {
    stack: Float32Array[];
    top: number;
    maxDepth: number;
}

// ---- Client array descriptor ----

export interface GLArrayPointer {
    size: number;
    type: number;
    stride: number;
    /** What the program gave: a guest address, or an offset into `buffer`. */
    pointer: number;
    buffer: GLBuffer | null;
    /** Guest address of element 0; resolveClientArrays sets it before every use. */
    address: number;
    enabled: boolean;
}

// ---- TexGen state ----

export interface GLTexGenState {
    mode: number;              // GL_OBJECT_LINEAR, GL_EYE_LINEAR, GL_SPHERE_MAP, etc.
    objectPlane: Float32Array; // 4 floats
    eyePlane: Float32Array;    // 4 floats, in eye space
}

export interface GLTextureGeneration {
    /** One bit for each of s, t, r and q that is generated. */
    enabled: number;
    readonly coordinates: readonly GLTexGenState[];
}

// ---- Display list ----

export interface GLListCommand {
    fn: string;
    args: number[];
    /** A copy of what the pointers among `args` led to. */
    data?: Uint8Array;
    /** Pairs of an index in `args` and an offset in `data`. */
    pointers?: number[];
    /** `data` is an image without the gaps of the unpack state it was recorded with. */
    packed?: boolean;
    /** The vertices of a draw from arrays; its `args` are mode, 0, count and the attributes that no array gave. */
    vertices?: Float32Array;
}

export interface GLDisplayList {
    commands: GLListCommand[];
    prebaked: GLPrebakedItem[] | null;
}

export interface GLStencilSide {
    func: number;
    ref: number;
    mask: number;
    fail: number;
    zFail: number;
    zPass: number;
    writeMask: number;
}

// ---- Frame snapshot for debug ----

export interface GLFrameSnapshot {
    frameId: number;
    drawCalls: number;
    presents: number;
    texUploads: number;
    clearCalls: number;
    vertexCount: number;
}

// ---- Main context ----

export interface OpenGLContext {
    process: Process;
    backend: WebGPUBackend | null;
    executor: any | null; // OpenGLBackendExecutor
    presenter: any | null;
    /** The DC the current WGL context was made current for — the drawable the default
     *  framebuffer belongs to. Kept across an unbind, which does not change what is on
     *  screen (see wglMakeCurrent). */
    drawableDC: number;
    /** What the context made current last offers; see capabilities.ts. */
    offer: GLContextOffer;
    objects: GLObjects;

    // Error
    error: number; // GL_NO_ERROR = 0

    // Matrix stacks
    matrixMode: number;
    modelviewStack: GLMatrixStack;
    projectionStack: GLMatrixStack;
    /** By texture unit. */
    textureStacks: GLMatrixStack[];
    /** Those of glMatrixMode(GL_MATRIX0_ARB) and up. */
    programStacks: GLMatrixStack[];

    // Current matrix getter
    currentStack(): GLMatrixStack;
    currentMatrix(): Float32Array;

    // Enable flags
    enableFlags: Set<number>;

    // Viewport
    viewportX: number;
    viewportY: number;
    viewportW: number;
    viewportH: number;
    /** The guest has called glViewport / glScissor. Until it does, the rectangle is the
     *  drawable's extent, taken when a context is first made current (see wgl.ts). */
    viewportFromGuest: boolean;
    scissorFromGuest: boolean;
    depthRangeNear: number;
    depthRangeFar: number;

    // Clear values
    clearR: number; clearG: number; clearB: number; clearA: number;
    clearDepth: number;
    clearStencil: number;

    // Depth
    depthFunc: number;
    depthMask: boolean;

    // Blend; without a suffix for red, green and blue
    blendSrc: number;
    blendDst: number;
    blendSrcAlpha: number;
    blendDstAlpha: number;
    blendEquationRgb: number;
    blendEquationAlpha: number;
    blendColor: Float32Array;

    // Alpha test
    alphaFunc: number;
    alphaRef: number;

    // Cull
    cullFace: number;
    frontFace: number;

    // Shade
    shadeModel: number;

    // Polygon
    polygonModeFront: number;
    polygonModeBack: number;

    // Fog
    fogMode: number;
    /** GL_FRAGMENT_DEPTH or GL_FOG_COORD. */
    fogCoordSource: number;
    fogDensity: number;
    fogStart: number;
    fogEnd: number;
    fogColor: Float32Array;

    // Lighting
    lights: GLLightState[];
    materialFrontAmbient: Float32Array;
    materialFrontDiffuse: Float32Array;
    materialFrontSpecular: Float32Array;
    materialFrontEmission: Float32Array;
    materialFrontShininess: number;
    materialBackAmbient: Float32Array;
    materialBackDiffuse: Float32Array;
    materialBackSpecular: Float32Array;
    materialBackEmission: Float32Array;
    materialBackShininess: number;
    /** Of colour index lighting, which no pixel format here has. */
    materialFrontIndexes: Float32Array;
    materialBackIndexes: Float32Array;
    lightModelAmbient: Float32Array;

    // Color material
    colorMaterialFace: number;
    colorMaterialParam: number;

    // Scissor
    scissorX: number; scissorY: number;
    scissorW: number; scissorH: number;

    // Pixel store
    unpackSwapBytes: boolean;
    unpackLsbFirst: boolean;
    unpackAlignment: number;
    unpackRowLength: number;
    unpackSkipPixels: number;
    unpackSkipRows: number;
    unpackImageHeight: number;
    unpackSkipImages: number;
    packSwapBytes: boolean;
    packLsbFirst: boolean;
    packAlignment: number;
    packRowLength: number;
    packSkipPixels: number;
    packSkipRows: number;
    packImageHeight: number;
    packSkipImages: number;

    // Color mask
    /** What glColorMask and glColorMaski let through: OUTPUT_BITS for every output, red the lowest one. */
    colorMasks: number;
    /** A bit for every output with GL_BLEND. */
    blendedOutputs: number;

    // Texture state
    activeTextureUnit: number;
    clientActiveTextureUnit: number;
    /** The fixed functions use the first two, programs all of them. */
    textureUnits: GLTextureUnit[];
    textures: Map<number, GLTextureObject>;
    nextTextureId: number;
    /** 6 user clip plane equations (4 doubles each), in eye coordinates (inverse-transpose modelview at definition time). */
    clipPlanes: Float64Array;

    // ---- Selection / feedback ----
    /** GL_RENDER, GL_SELECT or GL_FEEDBACK. Only GL_RENDER rasterizes. */
    renderMode: number;
    nameStack: Int32Array;
    /** Index of the top entry, -1 when the stack is empty. */
    nameStackTop: number;
    selectBufferPtr: number;
    selectBufferSize: number;
    selectBufferSet: boolean;
    selectWriteOffset: number;
    selectHits: number;
    selectOverflow: boolean;
    selectHit: boolean;
    selectMinZ: number;
    selectMaxZ: number;
    feedbackBufferPtr: number;
    feedbackBufferSize: number;
    feedbackBufferType: number;

    /** What the last glTexImage for a proxy target asked for. All zero means that it
     *  would NOT fit — that is the only way glGetTexLevelParameter can say no. */
    proxyTextureWidth: number;
    proxyTextureHeight: number;
    proxyTextureDepth: number;
    proxyTextureInternalFormat: number;

    // Immediate mode
    immediateMode: boolean;
    immediateFlatBuf: Float32Array;
    immediateFlatCount: number;
    immediatePrimMode: number;
    /** What the open primitive runs, null for the fixed functions without the GPU. It says what a vertex in the buffer has. */
    immediateProgram: ProgramFeed | null;
    currentColor: Float32Array;
    currentNormal: Float32Array;
    /** By MAX_TEXTURE_COORDS; the fixed functions read the first two. */
    currentTexCoord: Float32Array[];
    currentSecondaryColor: Float32Array;
    currentFogCoord: number;
    currentIndex: number;
    edgeFlag: boolean;

    // Client arrays
    vertexArray: GLArrayPointer;
    normalArray: GLArrayPointer;
    colorArray: GLArrayPointer;
    texCoordArrays: GLArrayPointer[];
    /** EXT_compiled_vertex_array: gathered/transformed cache for the locked range. */
    cva: GLCvaState;

    // Display lists
    displayLists: Map<number, GLDisplayList>;
    nextListId: number;
    listBase: number;
    compilingList: number | null;
    compilingListMode: number;
    compilingCommands: GLListCommand[];
    /** Guest memory that lends the data of list commands to their handlers. */
    listScratch: { address: number; size: number };
    replayingList: boolean;

    // Command stream for backend + the vertex arena its DRAW records point into
    commands: GLCommandStream;
    vertArena: GLVertexArena;
    /** What PROGRAM_DRAW records point at. */
    frame: GLFrameData;

    // Frame stats
    frameSnapshot: GLFrameSnapshot;
    frameId: number;

    // glGetString cache
    stringCache: Map<string, number>; // text -> guest ptr

    // Hints
    hints: Map<number, number>;

    // Point/line
    pointSize: number;
    lineWidth: number;

    // Stencil; the first ones for front faces
    stencilFunc: number;
    stencilRef: number;
    stencilMask: number;
    stencilFail: number;
    stencilZFail: number;
    stencilZPass: number;
    stencilWriteMask: number;
    stencilBack: GLStencilSide;

    // Raster position (window coordinates after MVP transform)
    rasterPosX: number;
    rasterPosY: number;
    rasterPosZ: number;
    rasterPosW: number;
    rasterPosValid: boolean;
    // What the vertex of glRasterPos had besides
    rasterColor: Float32Array;
    rasterSecondaryColor: Float32Array;
    rasterIndex: number;
    /** By MAX_TEXTURE_COORDS. */
    rasterTexCoord: Float32Array[];
    rasterDistance: number;

    // Pixel zoom
    pixelZoomX: number;
    pixelZoomY: number;

    // Logic op
    logicOp: number;

    // Line stipple
    lineStippleFactor: number;
    lineStipplePattern: number;

    // Polygon offset
    polygonOffsetFactor: number;
    polygonOffsetUnits: number;

    /** By texture unit, for those that have coordinates. */
    textureGeneration: GLTextureGeneration[];

    /** 32 by 32 bits; see bitmap.ts for their order. */
    polygonStipple: Uint8Array;

    attributeStack: GLAttributeStack;

    // State of kept-state.ts
    clearIndex: number;
    indexMask: number;
    clearAccum: Float32Array;
    /** By output. */
    drawBuffers: Int32Array;
    readBuffer: number;
    sampleCoverage: number;
    sampleCoverageInvert: boolean;
    /** By the names from GL_MAP_COLOR to GL_DEPTH_BIAS; the zoom between them is above. */
    pixelTransfer: Float32Array;
    /** By the names from GL_PIXEL_MAP_I_TO_I to GL_PIXEL_MAP_A_TO_A. */
    pixelMaps: Float32Array[];
    /** Segments, first and last value: of u for one dimension, then of u and v for two. */
    mapGrid: Float64Array;
}

function copyMaterialColor(target: Float32Array, color: ArrayLike<number>): void {
    for (let i = 0; i < 4; i++) target[i] = color[i];
}

/** Color material is persistent state, not just a lighting-time multiplier. */
export function applyColorMaterial(ctx: OpenGLContext, color: ArrayLike<number> = ctx.currentColor): void {
    if (!ctx.enableFlags.has(GL_COLOR_MATERIAL)) return;
    const front = ctx.colorMaterialFace !== GL_BACK;
    const back = ctx.colorMaterialFace !== GL_FRONT;
    switch (ctx.colorMaterialParam) {
        case GL_AMBIENT:
            if (front) copyMaterialColor(ctx.materialFrontAmbient, color);
            if (back) copyMaterialColor(ctx.materialBackAmbient, color);
            break;
        case GL_DIFFUSE:
            if (front) copyMaterialColor(ctx.materialFrontDiffuse, color);
            if (back) copyMaterialColor(ctx.materialBackDiffuse, color);
            break;
        case GL_SPECULAR:
            if (front) copyMaterialColor(ctx.materialFrontSpecular, color);
            if (back) copyMaterialColor(ctx.materialBackSpecular, color);
            break;
        case GL_EMISSION:
            if (front) copyMaterialColor(ctx.materialFrontEmission, color);
            if (back) copyMaterialColor(ctx.materialBackEmission, color);
            break;
        case GL_AMBIENT_AND_DIFFUSE:
            if (front) { copyMaterialColor(ctx.materialFrontAmbient, color); copyMaterialColor(ctx.materialFrontDiffuse, color); }
            if (back) { copyMaterialColor(ctx.materialBackAmbient, color); copyMaterialColor(ctx.materialBackDiffuse, color); }
            break;
    }
}

export interface GLLightState {
    ambient: Float32Array;
    diffuse: Float32Array;
    specular: Float32Array;
    position: Float32Array;
    spotDirection: Float32Array;
    spotExponent: number;
    spotCutoff: number;
    constantAttenuation: number;
    linearAttenuation: number;
    quadraticAttenuation: number;
}

export function createMatrixStack(maxDepth: number): GLMatrixStack {
    const initial = new Float32Array(16);
    mat4Identity(initial);
    return { stack: [initial], top: 0, maxDepth };
}

export const createTexCoord = (): Float32Array => new Float32Array([0, 0, 0, 1]);

function createLightDefault(index: number): GLLightState {
    return {
        ambient: new Float32Array([0, 0, 0, 1]),
        diffuse: index === 0 ? new Float32Array([1, 1, 1, 1]) : new Float32Array([0, 0, 0, 1]),
        specular: index === 0 ? new Float32Array([1, 1, 1, 1]) : new Float32Array([0, 0, 0, 1]),
        position: new Float32Array([0, 0, 1, 0]),
        spotDirection: new Float32Array([0, 0, -1]),
        spotExponent: 0,
        spotCutoff: 180,
        constantAttenuation: 1,
        linearAttenuation: 0,
        quadraticAttenuation: 0,
    };
}

export function createTextureGeneration(): GLTextureGeneration {
    return {
        enabled: 0,
        coordinates: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]].map(plane =>
            ({ mode: GL_EYE_LINEAR, objectPlane: new Float32Array(plane), eyePlane: new Float32Array(plane) })),
    };
}

export function mat4Identity(out: Float32Array): void {
    out.fill(0);
    out[0] = out[5] = out[10] = out[15] = 1;
}

export function mat4Multiply(out: Float32Array, a: Float32Array, b: Float32Array): void {
    // Column-major: out = a * b. Every primitive takes one, so the loops over rows and terms are written out.
    const a0 = a[0], a1 = a[1], a2 = a[2], a3 = a[3], a4 = a[4], a5 = a[5], a6 = a[6], a7 = a[7];
    const a8 = a[8], a9 = a[9], a10 = a[10], a11 = a[11], a12 = a[12], a13 = a[13], a14 = a[14], a15 = a[15];
    for (let c = 0; c < 16; c += 4) {
        const b0 = b[c], b1 = b[c + 1], b2 = b[c + 2], b3 = b[c + 3];
        out[c] = a0 * b0 + a4 * b1 + a8 * b2 + a12 * b3;
        out[c + 1] = a1 * b0 + a5 * b1 + a9 * b2 + a13 * b3;
        out[c + 2] = a2 * b0 + a6 * b1 + a10 * b2 + a14 * b3;
        out[c + 3] = a3 * b0 + a7 * b1 + a11 * b2 + a15 * b3;
    }
}

export function createOpenGLContext(process: Process): OpenGLContext {
    const modelviewStack = createMatrixStack(32);
    const projectionStack = createMatrixStack(32);
    const textureStacks = Array.from({ length: TEXTURE_UNITS }, () => createMatrixStack(32));
    const objects = createGLObjects();
    const { fixed } = objects.vertexArray;
    const commands = new GLCommandStream(), frame = new GLFrameData();
    commands.textureChanges.frame = frame;

    const ctx: OpenGLContext = {
        process,
        backend: null,
        executor: null,
        presenter: null,
        drawableDC: 0,
        offer: plainContextOffer(),
        objects,

        error: 0,

        matrixMode: GL_MODELVIEW,
        modelviewStack,
        projectionStack,
        textureStacks,
        programStacks: Array.from({ length: PROGRAM_MATRICES }, () => createMatrixStack(1)),

        currentStack() {
            switch (this.matrixMode) {
                case GL_MODELVIEW: return this.modelviewStack;
                case 0x1701: return this.projectionStack; // GL_PROJECTION
                case 0x1702: return this.textureStacks[this.activeTextureUnit]; // GL_TEXTURE
                default: return this.programStacks[this.matrixMode - GL_MATRIX0] ?? this.modelviewStack;
            }
        },
        currentMatrix() {
            const s = this.currentStack();
            return s.stack[s.top];
        },

        enableFlags: new Set([GL_DITHER, GL_MULTISAMPLE]),

        viewportX: 0, viewportY: 0, viewportW: 640, viewportH: 480,
        viewportFromGuest: false, scissorFromGuest: false,
        depthRangeNear: 0, depthRangeFar: 1,

        clearR: 0, clearG: 0, clearB: 0, clearA: 0,
        clearDepth: 1,
        clearStencil: 0,

        depthFunc: GL_LESS,
        depthMask: true,

        blendSrc: GL_ONE,
        blendDst: GL_ZERO,
        blendSrcAlpha: GL_ONE,
        blendDstAlpha: GL_ZERO,
        blendEquationRgb: GL_FUNC_ADD,
        blendEquationAlpha: GL_FUNC_ADD,
        blendColor: new Float32Array(4),

        alphaFunc: GL_ALWAYS,
        alphaRef: 0,

        cullFace: GL_BACK,
        frontFace: GL_CCW,

        shadeModel: GL_SMOOTH,

        polygonModeFront: GL_FILL,
        polygonModeBack: GL_FILL,

        fogMode: GL_EXP,
        fogCoordSource: GL_FRAGMENT_DEPTH,
        fogDensity: 1,
        fogStart: 0,
        fogEnd: 1,
        fogColor: new Float32Array([0, 0, 0, 0]),

        lights: Array.from({ length: 8 }, (_, i) => createLightDefault(i)),
        materialFrontAmbient: new Float32Array([0.2, 0.2, 0.2, 1]),
        materialFrontDiffuse: new Float32Array([0.8, 0.8, 0.8, 1]),
        materialFrontSpecular: new Float32Array([0, 0, 0, 1]),
        materialFrontEmission: new Float32Array([0, 0, 0, 1]),
        materialFrontShininess: 0,
        materialBackAmbient: new Float32Array([0.2, 0.2, 0.2, 1]),
        materialBackDiffuse: new Float32Array([0.8, 0.8, 0.8, 1]),
        materialBackSpecular: new Float32Array([0, 0, 0, 1]),
        materialBackEmission: new Float32Array([0, 0, 0, 1]),
        materialBackShininess: 0,
        materialFrontIndexes: new Float32Array([0, 1, 1]),
        materialBackIndexes: new Float32Array([0, 1, 1]),
        lightModelAmbient: new Float32Array([0.2, 0.2, 0.2, 1]),

        colorMaterialFace: 0x0408, // GL_FRONT_AND_BACK
        colorMaterialParam: 0x1602, // GL_AMBIENT_AND_DIFFUSE

        scissorX: 0, scissorY: 0, scissorW: 640, scissorH: 480,

        unpackSwapBytes: false,
        unpackLsbFirst: false,
        unpackAlignment: 4,
        unpackRowLength: 0,
        unpackSkipPixels: 0,
        unpackSkipRows: 0,
        unpackImageHeight: 0,
        unpackSkipImages: 0,
        packSwapBytes: false,
        packLsbFirst: false,
        packAlignment: 4,
        packRowLength: 0,
        packSkipPixels: 0,
        packSkipRows: 0,
        packImageHeight: 0,
        packSkipImages: 0,

        colorMasks: -1, blendedOutputs: 0,

        activeTextureUnit: 0,
        clientActiveTextureUnit: 0,
        textureUnits: Array.from({ length: TEXTURE_UNITS }, createTextureUnit),
        textures: new Map(),
        nextTextureId: 1,
        clipPlanes: new Float64Array(24),
        renderMode: GL_RENDER,
        nameStack: new Int32Array(NAME_STACK_MAX_DEPTH),
        nameStackTop: -1,
        selectBufferPtr: 0,
        selectBufferSize: 0,
        selectBufferSet: false,
        selectWriteOffset: 0,
        selectHits: 0,
        selectOverflow: false,
        selectHit: false,
        selectMinZ: 1,
        selectMaxZ: 0,
        feedbackBufferPtr: 0,
        feedbackBufferSize: 0,
        feedbackBufferType: 0x0600, // GL_2D
        proxyTextureWidth: 0,
        proxyTextureHeight: 0,
        proxyTextureDepth: 0,
        proxyTextureInternalFormat: 0,

        immediateMode: false,
        immediateFlatBuf: new Float32Array(65536 * VERT_FLOATS),
        immediateFlatCount: 0,
        immediatePrimMode: 0,
        immediateProgram: null,
        currentColor: new Float32Array([1, 1, 1, 1]),
        currentNormal: new Float32Array([0, 0, 1]),
        currentTexCoord: Array.from({ length: MAX_TEXTURE_COORDS }, createTexCoord),
        currentSecondaryColor: new Float32Array([0, 0, 0, 1]),
        currentFogCoord: 0,
        currentIndex: 1,
        edgeFlag: true,

        vertexArray: fixed.vertex,
        normalArray: fixed.normal,
        colorArray: fixed.color,
        texCoordArrays: fixed.texCoords,
        cva: createCvaState(),

        displayLists: new Map(),
        nextListId: 1,
        listBase: 0,
        compilingList: null,
        compilingListMode: 0,
        compilingCommands: [],
        listScratch: { address: 0, size: 0 },
        replayingList: false,

        commands,
        vertArena: new GLVertexArena(),
        frame,

        frameSnapshot: { frameId: 0, drawCalls: 0, presents: 0, texUploads: 0, clearCalls: 0, vertexCount: 0 },
        frameId: 0,

        stringCache: new Map(),
        hints: new Map(),

        pointSize: 1,
        lineWidth: 1,

        stencilFunc: GL_ALWAYS,
        stencilRef: 0,
        stencilMask: 0xFFFFFFFF,
        stencilFail: 0x1E00, // GL_KEEP
        stencilZFail: 0x1E00,
        stencilZPass: 0x1E00,
        stencilWriteMask: 0xFFFFFFFF,
        stencilBack: { func: GL_ALWAYS, ref: 0, mask: 0xFFFFFFFF, fail: 0x1E00, zFail: 0x1E00, zPass: 0x1E00, writeMask: 0xFFFFFFFF },

        rasterPosX: 0,
        rasterPosY: 0,
        rasterPosZ: 0,
        rasterPosW: 1,
        rasterPosValid: true,
        rasterColor: new Float32Array([1, 1, 1, 1]),
        rasterSecondaryColor: new Float32Array([0, 0, 0, 1]),
        rasterIndex: 1,
        rasterTexCoord: Array.from({ length: MAX_TEXTURE_COORDS }, createTexCoord),
        rasterDistance: 0,

        pixelZoomX: 1,
        pixelZoomY: 1,

        logicOp: 0x1503, // GL_COPY

        lineStippleFactor: 1,
        lineStipplePattern: 0xFFFF,

        polygonOffsetFactor: 0,
        polygonOffsetUnits: 0,

        textureGeneration: Array.from({ length: MAX_TEXTURE_COORDS }, createTextureGeneration),

        polygonStipple: new Uint8Array(128).fill(0xFF),
        attributeStack: { depth: 0, records: [] },

        clearIndex: 0,
        indexMask: 0xFFFFFFFF,
        clearAccum: new Float32Array(4),
        drawBuffers: drawBuffersOf(GL_BACK),
        readBuffer: GL_BACK,
        sampleCoverage: 1,
        sampleCoverageInvert: false,
        pixelTransfer: new Float32Array([0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 1, 0, 1, 0]),
        pixelMaps: Array.from({ length: 10 }, () => new Float32Array(1)),
        mapGrid: new Float64Array([1, 0, 1, 1, 0, 1, 1, 0, 1]),
    };

    return ctx;
}

export function resetOpenGLContext(ctx: OpenGLContext): void {
    // Exports close over this ctx object — rebuild state in place (keep process/backend/presenter).
    try {
        ctx.executor?.destroy();
    } catch {
        /* best-effort GPU teardown */
    }
    const backend = ctx.backend;
    const presenter = ctx.presenter;
    const fresh = createOpenGLContext(ctx.process);
    for (const key of Object.keys(fresh) as (keyof OpenGLContext)[]) {
        if (key === "process" || key === "backend" || key === "presenter" || key === "executor") continue;
        if (typeof fresh[key] === "function") continue;
        (ctx as any)[key] = (fresh as any)[key];
    }
    ctx.backend = backend;
    ctx.presenter = presenter;
    ctx.executor = null;
}
