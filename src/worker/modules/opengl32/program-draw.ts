/**
 * Draws with a program: turns arrays, uniforms and state into one PROGRAM_DRAW record and the
 * data behind it. An array in a buffer is drawn from the renderer's copy of the buffer; client
 * memory, and what an earlier draw of the batch still needs unchanged, travels with the batch.
 */

import { Logger, LogCategory } from "../../core/logger";
import { isValidAddress } from "../../core/memory/address-guard";
import { namesInUse } from "./assembly-programs";
import { elemSize, guestViews, InheritedAttribute, type GuestViews } from "./client-arrays";
import {
    GL_ALPHA_TEST, GL_CULL_FACE, GL_CW, GL_DEPTH_TEST, GL_FRONT, GL_INVALID_ENUM, GL_INVALID_OPERATION,
    GL_LINE, GL_LINE_LOOP, GL_NEVER, GL_POLYGON, GL_POLYGON_OFFSET_FILL, GL_RENDER, GL_SCISSOR_TEST, GL_STENCIL_TEST, GL_TRIANGLE_FAN,
    GL_TRIANGLES, GL_UNSIGNED_BYTE, GL_UNSIGNED_INT, GL_UNSIGNED_SHORT, MAX_VERTEX_ATTRIBS,
} from "./constants";
import {
    boundTextureStorageId, CF_ALPHA_REF, CF_DEPTH_RANGE_FAR, CF_DEPTH_RANGE_NEAR, CF_PROGRAM_BLEND_COLOR, CI_FLAGS, CI_PROGRAM_BASE,
    CI_PROGRAM_COUNT, CI_PROGRAM_FIRST, CI_PROGRAM_INDEX_BUFFER, CI_PROGRAM_INDEX_SIZE, CI_PROGRAM_INSTANCES, CI_PROGRAM_LINKS,
    CI_PROGRAM_DRIVER, CI_PROGRAM_QUERY, CI_PROGRAM_TEXTURE_COUNT, CI_PROGRAM_TEXTURES,
    CI_PROGRAM_PIPELINE, CI_PROGRAM_UNIFORMS, CI_SCISSOR_H, CI_SCISSOR_W, CI_SCISSOR_X, CI_SCISSOR_Y, CI_STENCIL_REF, CI_VP_H, CI_VP_W,
    CI_VP_X, CI_VP_Y, CMD_F32, CMD_I32, DF_ALPHA_TEST, DF_SCISSOR, DF_STENCIL_TEST, GLDrawCommandType, VERT_FLOATS, type OpenGLContext,
} from "./context";
import { updateDerived } from "./derived-values";
import { coverageOf, isCulled, isNowhere, writtenComponents, type GLDrawTarget } from "./draw-target";
import { BUFFER_PADDING, FRAME_BYTES, UNIFORM_ALIGNMENT, type GLFrameData } from "./frame-data";
import { useDrawTarget } from "./framebuffers";
import { fail, type GLBuffer } from "./objects";
import { packVertexInput, PipelineFlag, PipelineWord, Topology } from "./pipeline-key";
import { isStippled, STIPPLE_ROWS, writeStippleRows } from "./polygon-stipple";
import { assembledCount, assembleIndices } from "./primitive-indices";
import { TEXTURE_FLAG } from "./glsl/helpers";
import { writeBorder } from "./texture";
import { BORDER_FLAGS, samplingFlags, TextureTarget } from "./texture-object";
import type { GLExecutable } from "./uniforms";
import { inputs, inputsOf, layOutStreams, layOutVertices, MAX_ARRAY_STREAMS, streams, writeCurrent, writeLastStream, type ProgramInput } from "./vertex-streams";

const GL_VERTEX_PROGRAM_TWO_SIDE = 0x8643;

const TARGETS: Readonly<Record<string, TextureTarget | undefined>> = { "1d": TextureTarget.D1, "2d": TextureTarget.D2, "3d": TextureTarget.D3, cube: TextureTarget.CUBE };

/** What every draw with a linked program asks for. */
export interface ProgramFeed {
    readonly executable: GLExecutable;
    /** The attributes that it reads, in the order that a vertex of `drawVertices` has them. */
    readonly inputs: readonly ProgramInput[];
    /** gl_VertexID counts from the start of the arrays, so they cannot be cut off at the first vertex used. */
    readonly countsVertices: boolean;
    /** False for integer outputs, which are undefined in a frame buffer with normalized colours. */
    readonly writesColor: boolean;
    /** The binding that every sampler reads, null while there is no texture that fits its type. */
    readonly targets: readonly (TextureTarget | null)[];
    /** Where the default block of a version went in a batch. */
    batch: number;
    version: number;
    offset: number;
    /** And its last driver block. */
    driverBatch: number;
    driver: number;
}
/** @transient(derived from the executable, which a restored program gets anew) */
const feeds = new WeakMap<GLExecutable, ProgramFeed>();

export function feedOf(executable: GLExecutable): ProgramFeed {
    let feed = feeds.get(executable);
    if (!feed) {
        const { program } = executable;
        feed = {
            executable, inputs: inputsOf(program),
            countsVertices: program.vertex.text.includes("@builtin(vertex_index)"),
            writesColor: program.outputs.every(({ scalar }) => scalar === "float"),
            targets: program.textures.map(({ type: { dim, scalar } }) => scalar === "float" ? TARGETS[dim] ?? null : null), batch: 0, version: 0, offset: 0, driverBatch: 0, driver: -1,
        };
        feeds.set(executable, feed);
    }
    return feed;
}

/** The draw in work: what its record holds next to the state, and the vertices its arrays are read from and to.
 *  @transient(filled and read inside one draw) */
const draw = {
    first: 0, count: 0, base: 0, instances: 0, indexBuffer: 0, indexSize: 0, links: 0, textures: 0, uniforms: 0, driver: 0,
    firstVertex: 0, lastVertex: 0,
    /** Vertex that is number 0 of every stream. */
    start: 0,
    target: null as GLDrawTarget | null,
};

/** @transient(limits the messages) */
let leftOut = 0;

function leaveOut(ctx: OpenGLContext, reason: string): false {
    const { program } = ctx.objects;
    const name = program ? `program ${program.name}` : namesInUse(ctx);
    if (leftOut++ < 8) Logger.warn(LogCategory.SYSTEM, `opengl32: a draw with ${name} is left out: ${reason}`);
    return false;
}

// ---- State

/** The description of the pipeline; its last part is one word per texture, then the stipple pattern of a draw with one. @transient(filled and read inside one draw) */
const key = new Int32Array(PipelineWord.LAYOUT + MAX_ARRAY_STREAMS + 1 + MAX_VERTEX_ATTRIBS + 32 + STIPPLE_ROWS);
/** @transient(bits of a float) */
const keyFloats = new Float32Array(key.buffer);

const CULLING = PipelineFlag.CULL_FRONT | PipelineFlag.CULL_BACK;

/** Everything of the key but the layout; what a disabled test or blending leaves open is zero. */
function describeState(ctx: OpenGLContext, executable: GLExecutable, topology: Topology): void {
    const { enableFlags } = ctx, target = draw.target!;
    const triangles = topology >= Topology.TRIANGLES;
    let flags = target.width ? PipelineFlag.BOTTOM_UP : 0;
    key.fill(0, 0, PipelineWord.LAYOUT);
    key[PipelineWord.COLOR_FORMATS] = target.colorFormats;
    key[PipelineWord.COLOR_MASKS] = writtenComponents(ctx, target);
    key[PipelineWord.DEPTH_FORMAT] = target.depthFormat;
    key[PipelineWord.SAMPLES] = target.samples;
    key[PipelineWord.COVERAGE] = coverageOf(ctx, target);
    key[PipelineWord.PROGRAM] = executable.id;
    key[PipelineWord.TOPOLOGY] = topology;
    key[PipelineWord.ALPHA_FUNC] = enableFlags.has(GL_ALPHA_TEST) ? ctx.alphaFunc - GL_NEVER : 7;
    if (target.hasDepth && enableFlags.has(GL_DEPTH_TEST)) {
        flags |= PipelineFlag.DEPTH_TEST | (ctx.depthMask ? PipelineFlag.DEPTH_WRITE : 0);
        key[PipelineWord.DEPTH_FUNC] = ctx.depthFunc;
        if (triangles && enableFlags.has(GL_POLYGON_OFFSET_FILL)) {
            keyFloats[PipelineWord.OFFSET_FACTOR] = ctx.polygonOffsetFactor;
            keyFloats[PipelineWord.OFFSET_UNITS] = ctx.polygonOffsetUnits;
        }
    }
    const blended = ctx.blendedOutputs & target.outputSet;
    if (blended) {
        flags |= blended * PipelineFlag.BLEND;
        key[PipelineWord.BLEND_SRC_RGB] = ctx.blendSrc;
        key[PipelineWord.BLEND_DST_RGB] = ctx.blendDst;
        key[PipelineWord.BLEND_EQUATION_RGB] = ctx.blendEquationRgb;
        key[PipelineWord.BLEND_SRC_ALPHA] = ctx.blendSrcAlpha;
        key[PipelineWord.BLEND_DST_ALPHA] = ctx.blendDstAlpha;
        key[PipelineWord.BLEND_EQUATION_ALPHA] = ctx.blendEquationAlpha;
    }
    if (target.hasStencil && enableFlags.has(GL_STENCIL_TEST)) {
        flags |= PipelineFlag.STENCIL_TEST;
        const { stencilBack } = ctx;
        key[PipelineWord.STENCIL_FUNC_FRONT] = ctx.stencilFunc;
        key[PipelineWord.STENCIL_FAIL_FRONT] = ctx.stencilFail;
        key[PipelineWord.STENCIL_ZFAIL_FRONT] = ctx.stencilZFail;
        key[PipelineWord.STENCIL_ZPASS_FRONT] = ctx.stencilZPass;
        key[PipelineWord.STENCIL_FUNC_BACK] = stencilBack.func;
        key[PipelineWord.STENCIL_FAIL_BACK] = stencilBack.fail;
        key[PipelineWord.STENCIL_ZFAIL_BACK] = stencilBack.zFail;
        key[PipelineWord.STENCIL_ZPASS_BACK] = stencilBack.zPass;
        key[PipelineWord.STENCIL_READ_MASK] = ctx.stencilMask & 0xFF;
        key[PipelineWord.STENCIL_WRITE_MASK] = ctx.stencilWriteMask & 0xFF;
    }
    if (ctx.frontFace === GL_CW) flags |= PipelineFlag.FRONT_CW;
    if (triangles && enableFlags.has(GL_CULL_FACE)) flags |= ctx.cullFace === GL_FRONT ? PipelineFlag.CULL_FRONT : PipelineFlag.CULL_BACK;
    if (executable.twoSided ?? enableFlags.has(GL_VERTEX_PROGRAM_TWO_SIDE)) flags |= PipelineFlag.TWO_SIDED;
    if (ctx.depthRangeNear > ctx.depthRangeFar) flags |= PipelineFlag.DEPTH_REVERSED;
    if (triangles && isStippled(ctx)) flags |= PipelineFlag.STIPPLED;
    key[PipelineWord.FLAGS] = flags;
}

/** The driver block of the draw: two vectors of its own, then two for every texture. @transient(filled and read inside one draw) */
const driverValues = new Float32Array(8 + 32 * 8);
const ALPHA_REFERENCE = 4, TARGET_HEIGHT = 5;

/** What a shader has to do with the samples of each texture: the last part of the key, and its numbers in the driver block. */
function describeTextures(ctx: OpenGLContext, { program, units }: GLExecutable, feed: ProgramFeed, length: number): number {
    const { frame } = ctx, { links } = frame, { height } = draw.target!, size = program.driverBlockSize >>> 2;
    driverValues.fill(0, 0, size);
    if (height) {
        // gl_FragCoord is the position of the GPU.
        driverValues[0] = driverValues[1] = 1;
        driverValues[TARGET_HEIGHT] = height;
    }
    if (ctx.enableFlags.has(GL_ALPHA_TEST)) driverValues[ALPHA_REFERENCE] = Math.min(1, Math.max(0, ctx.alphaRef));
    for (let slot = 0, at = 8; slot < units.length; slot++, at += 8) {
        const texture = ctx.textures.get(links[draw.textures + slot]), unitBias = ctx.textureUnits[units[slot]]?.lodBias ?? 0;
        const flags = samplingFlags(texture) | (unitBias ? TEXTURE_FLAG.lodBias : 0);
        key[length++] = flags;
        if (flags & BORDER_FLAGS) writeBorder(texture!, driverValues, at);
        if (flags & TEXTURE_FLAG.lodBias) driverValues[at + 4] = Math.min(15, Math.max(-15, (texture?.lodBias ?? 0) + unitBias));
    }
    draw.driver = feed.driver = frame.driverBlock(driverValues, size, feed.driverBatch === frame.batch ? feed.driver : -1, !height);
    feed.driverBatch = frame.batch;
    return length;
}

/** Fills the key and returns its length. The textures are linked already. */
function describePipeline(ctx: OpenGLContext, executable: GLExecutable, feed: ProgramFeed, topology: Topology, lastStride: number): number {
    describeState(ctx, executable, topology);
    if (topology === Topology.LINE_STRIP || topology === Topology.TRIANGLE_STRIP) key[PipelineWord.STRIP_INDEX] = draw.indexSize;
    key[PipelineWord.STREAMS] = streams.count;
    let length = PipelineWord.LAYOUT as number;
    for (let s = 0; s < streams.count; s++) key[length++] = streams.stride[s];
    if (streams.others) {
        key[PipelineWord.STREAMS]++;
        key[length++] = lastStride;
    }
    for (let i = 0; i < feed.inputs.length; i++) {
        const stream = inputs.stream[i];
        key[length++] = packVertexInput(inputs.format[i], stream < 0 ? streams.count : stream, inputs.offset[i]);
    }
    length = describeTextures(ctx, executable, feed, length);
    if (!(key[PipelineWord.FLAGS] & PipelineFlag.STIPPLED)) return length;
    writeStippleRows(ctx, key, length);
    return length + STIPPLE_ROWS;
}

/** WebGPU has one reference value and one pair of masks for both faces. */
function stencilNeedsTwoDraws(ctx: OpenGLContext): boolean {
    const { stencilBack } = ctx;
    return (key[PipelineWord.FLAGS] & PipelineFlag.STENCIL_TEST) !== 0 && key[PipelineWord.TOPOLOGY] >= Topology.TRIANGLES
        && ((ctx.stencilRef ^ stencilBack.ref) & 0xFF || (ctx.stencilMask ^ stencilBack.mask) & 0xFF || (ctx.stencilWriteMask ^ stencilBack.writeMask) & 0xFF) !== 0;
}

// ---- Vertices and indices

/** Finds the vertices that a draw reads, as far as the arrays need it: those in buffers that the renderer
 *  has as they are do without. A range from the program counts only while it stays inside the arrays. */
function findVertices(
    ctx: OpenGLContext, views: GuestViews, converts: boolean, elements: GLBuffer | null, address: number, type: number, low: number, high: number,
): boolean {
    const { frame } = ctx;
    let named = converts || !type;
    for (let s = 0; s < streams.count; s++) {
        const buffer = streams.buffer[s];
        if (buffer && !buffer.address) return leaveOut(ctx, `buffer ${buffer.name} is empty`);
        if (!buffer || frame.copyOf(buffer).staleCount) named = true;
    }
    draw.firstVertex = 0;
    draw.lastVertex = -1;
    if (!named || !(converts || streams.count)) return true;
    if (!type) { low = draw.first; high = draw.first + draw.count - 1; }
    else if (high < low || high + draw.base >= streams.most) {
        frame.indexRanges.scan(views, elements, elements ? frame.copyOf(elements).id : FRAME_BYTES, address, type, draw.count);
        ({ low, high } = frame.indexRanges);
    }
    draw.firstVertex = low + draw.base;
    draw.lastVertex = Math.min(high + draw.base, streams.most - 1);
    return draw.firstVertex >= 0 && draw.lastVertex >= draw.firstVertex || leaveOut(ctx, `it has no vertex ${draw.firstVertex}`);
}

/** Brings the arrays to the renderer. As soon as one of them travels with the batch, the first vertex becomes
 *  number 0 of them all. Returns the stride of the last stream, -1 when client memory cannot be read. */
function bringArrays(ctx: OpenGLContext, views: GuestViews, feed: ProgramFeed, converts: boolean): number {
    const { frame } = ctx, { firstVertex, lastVertex } = draw;
    const named = lastVertex >= 0;
    let travels = converts;
    for (let s = 0; s < streams.count; s++) {
        const buffer = streams.buffer[s], stride = streams.stride[s];
        streams.offset[s] = -1;
        if (buffer && !named) buffer.copy!.useAll(frame.batch);
        else if (!buffer || !frame.resident(views.u8, buffer, Math.min(buffer.size, streams.low[s] + firstVertex * stride),
            Math.min(buffer.size, streams.high[s] + lastVertex * stride))) {
            streams.offset[s] = 0;
            travels = true;
        }
    }
    const start = draw.start = travels && !feed.countsVertices ? firstVertex : 0;
    const vertices = lastVertex - start + 1;
    for (let s = 0; s < streams.count; s++) {
        if (streams.offset[s] < 0) continue;
        const buffer = streams.buffer[s], from = streams.low[s] + start * streams.stride[s];
        const wanted = (vertices - 1) * streams.stride[s] + streams.high[s] - streams.low[s];
        const length = buffer ? Math.max(0, Math.min(wanted, buffer.size - from)) : wanted;
        const address = (buffer?.address ?? 0) + from;
        if (!buffer && !isValidAddress(views.u8, address, length, "r")) return -1;
        streams.offset[s] = frame.reserve(length + BUFFER_PADDING, 4);
        frame.bytes.set(views.u8.subarray(address, address + length), streams.offset[s]);
    }
    if (!streams.others) return 0;
    if (converts) return writeLastStream(ctx, views, feed.inputs, start, vertices);
    // One set of constants serves every vertex.
    writeLastStream(ctx, views, feed.inputs, 0, 1);
    return 0;
}

/** Brings the indices to the renderer: they are at `address`, which is `offset` of `elements` if there is that buffer. */
function bringIndices(
    ctx: OpenGLContext, views: GuestViews, mode: number, outlines: boolean, elements: GLBuffer | null, offset: number, address: number, type: number,
): void {
    const { frame } = ctx, { count } = draw;
    const size = type ? elemSize(type) : 0;
    draw.base -= draw.start;
    draw.indexBuffer = FRAME_BYTES;
    if (outlines || mode === GL_LINE_LOOP || mode >= GL_TRIANGLE_FAN) {
        draw.indexSize = size === 4 || (!type && count > 0xFFFF) ? 4 : 2;
        if (!type) draw.base += draw.first;
        draw.count = assembledCount(mode, outlines, count);
        const at = frame.reserve(draw.count * draw.indexSize, 4);
        assembleIndices(views, draw.indexSize === 4 ? frame.words : frame.halves, at / draw.indexSize, mode, outlines, count, address, type);
        draw.first = at / draw.indexSize;
    } else if (!type) {
        draw.indexBuffer = -1;
        draw.indexSize = 0;
        draw.first -= draw.start;
        draw.base = 0;
    } else if (elements && size > 1 && offset % size === 0 && frame.resident(views.u8, elements, offset, offset + count * size)) {
        draw.indexBuffer = elements.copy!.id;
        draw.indexSize = size;
        draw.first = offset / size;
    } else {
        draw.indexSize = Math.max(2, size);
        const at = size > 1 ? frame.copy(views.u8, address, count * size, 4) : frame.reserve(count * 2, 4);
        if (size === 1) for (let i = 0; i < count; i++) frame.halves[(at >> 1) + i] = views.u8[address + i];
        draw.first = at / draw.indexSize;
    }
}

// ---- Uniforms and textures

function defaultBlock(frame: GLFrameData, executable: GLExecutable, feed: ProgramFeed): number {
    if (!executable.words.length) return 0;
    if (feed.batch !== frame.batch || feed.version !== executable.version) {
        feed.batch = frame.batch;
        feed.version = executable.version;
        feed.offset = frame.reserve(executable.words.byteLength, UNIFORM_ALIGNMENT);
        frame.words.set(executable.words, feed.offset >>> 2);
    }
    return feed.offset;
}

function linkBlocks(ctx: OpenGLContext, views: GuestViews, { program, blockBindings }: GLExecutable): void {
    const { frame } = ctx;
    for (let b = 0; b < program.blocks.length; b++) {
        const { size } = program.blocks[b];
        const { buffer, offset, size: bound } = ctx.objects.uniformBuffers[blockBindings[b]];
        const available = buffer ? Math.max(0, Math.min(size, buffer.size - offset, bound || size)) : 0;
        if (buffer && available && offset + size <= buffer.size + BUFFER_PADDING && frame.resident(views.u8, buffer, offset, offset + available)) {
            frame.link(buffer.copy!.id);
            frame.link(offset);
            continue;
        }
        const at = frame.reserve(size, UNIFORM_ALIGNMENT);
        if (available) frame.bytes.set(views.u8.subarray(buffer!.address + offset, buffer!.address + offset + available), at);
        frame.bytes.fill(0, at + available, at + size);
        frame.link(FRAME_BYTES);
        frame.link(at);
    }
}

/** What the record points at: buffer and offset of every stream and block, then the textures. */
function linkResources(ctx: OpenGLContext, views: GuestViews, executable: GLExecutable, { targets }: ProgramFeed): void {
    const { frame } = ctx;
    draw.links = frame.linkCount;
    for (let s = 0; s < streams.count; s++) {
        const offset = streams.offset[s], resident = offset < 0;
        frame.link(resident ? streams.buffer[s]!.copy!.id : FRAME_BYTES);
        frame.link(resident ? streams.low[s] + draw.start * streams.stride[s] : offset);
    }
    if (streams.others) {
        frame.link(FRAME_BYTES);
        frame.link(streams.last);
    }
    linkBlocks(ctx, views, executable);
    draw.textures = frame.linkCount;
    for (let slot = 0; slot < executable.units.length; slot++) {
        const unit = ctx.textureUnits[executable.units[slot]], target = targets[slot];
        frame.link(unit && target !== null ? boundTextureStorageId(unit, target) : 0);
    }
}

// ---- The draw

/** Topology of the modes from GL_POINTS to GL_TRIANGLE_STRIP; the others become triangles. */
const TOPOLOGY_OF: readonly Topology[] = [
    Topology.POINTS, Topology.LINES, Topology.LINE_STRIP, Topology.LINE_STRIP, Topology.TRIANGLES, Topology.TRIANGLE_STRIP,
];

const drawsOutlines = (ctx: OpenGLContext, mode: number): boolean => mode >= GL_TRIANGLES && ctx.polygonModeFront === GL_LINE;

/** Whether a draw can leave something in the frame buffer. */
function isVisible(ctx: OpenGLContext, { writesColor }: ProgramFeed, mode: number, count: number): boolean {
    if (count <= 0) return false;
    if (!writesColor) return leaveOut(ctx, "it writes integers");
    const target = draw.target = useDrawTarget(ctx);
    return target !== null && !isNowhere(target) && !isCulled(ctx, mode);
}

/** Draws the vertices at `place` of the batch, which hold every input as four words. */
function drawPlaced(ctx: OpenGLContext, feed: ProgramFeed, mode: number, place: number, count: number): void {
    const outlines = drawsOutlines(ctx, mode), stride = layOutVertices(ctx, feed.inputs, place);
    draw.first = draw.base = draw.start = 0;
    draw.count = count;
    draw.instances = 1;
    bringIndices(ctx, guestViews(ctx), mode, outlines, null, 0, 0, 0);
    finishDraw(ctx, feed, mode, outlines, stride);
}

/** Draws vertices whose words are the inputs of the program, one after the other. */
export function drawVertices(ctx: OpenGLContext, feed: ProgramFeed, mode: number, words: Uint32Array, count: number): void {
    if (!isVisible(ctx, feed, mode, count)) return;
    const { frame } = ctx, length = feed.inputs.length * 4 * count, place = frame.reserve(length * 4, 4);
    frame.words.set(words.subarray(0, length), place >>> 2);
    drawPlaced(ctx, feed, mode, place, count);
}

/** Where a vertex of the fixed functions (VERT_FLOATS) has an attribute, and how many components of it. */
export const FLAT_PLACES: Readonly<Record<number, readonly [place: number, components: number, inherited: InheritedAttribute | 0]>> = {
    0: [0, 4, 0], 2: [8, 3, InheritedAttribute.NORMAL], 3: [4, 4, InheritedAttribute.COLOR], 8: [11, 2, InheritedAttribute.TEXTURE0], 9: [13, 2, InheritedAttribute.TEXTURE1],
};

/** Draws vertices of a display list. The attributes in `inherited`, and those the vertices have no place for, are the current ones. */
export function drawFlatVertices(ctx: OpenGLContext, executable: GLExecutable, mode: number, flat: Float32Array, count: number, inherited: number): void {
    const feed = feedOf(executable);
    if (!isVisible(ctx, feed, mode, count)) return;
    const { frame } = ctx, step = feed.inputs.length * 4, place = frame.reserve(step * 4 * count, 4), { floats, words } = frame;
    for (let i = 0; i < feed.inputs.length; i++) {
        const input = feed.inputs[i], at = (place >>> 2) + i * 4;
        const source = input.legacy || input.attribute === 0 ? FLAT_PLACES[input.attribute] : undefined;
        if (!source || inherited & source[2]) {
            writeCurrent(ctx, input, frame, at);
            for (let v = 1; v < count; v++) words.copyWithin(at + v * step, at, at + 4);
            continue;
        }
        const [from, components] = source;
        for (let v = 0; v < count; v++) for (let k = 0; k < 4; k++) {
            floats[at + v * step + k] = k < components ? flat[v * VERT_FLOATS + from + k] : +(k === 3);
        }
    }
    drawPlaced(ctx, feed, mode, place, count);
}

/**
 * `type` 0 draws vertices from `first` on, otherwise `first` is where the indices are. `low` and
 * `high` are the range the program promises for its indices, `high` below `low` without a promise.
 */
export function drawWithProgram(
    ctx: OpenGLContext, executable: GLExecutable, mode: number, first: number, count: number, type: number, baseVertex: number, instances: number,
    low = 0, high = -1,
): void {
    if (mode > GL_POLYGON) { fail(ctx, GL_INVALID_ENUM); return; }
    if (type && type !== GL_UNSIGNED_BYTE && type !== GL_UNSIGNED_SHORT && type !== GL_UNSIGNED_INT) { fail(ctx, GL_INVALID_ENUM); return; }
    const feed = feedOf(executable);
    if (instances <= 0 || !isVisible(ctx, feed, mode, count)) return;

    const views = guestViews(ctx), outlines = drawsOutlines(ctx, mode);
    const converts = layOutStreams(ctx, feed.inputs);
    const elements = type ? ctx.objects.vertexArray.elementBuffer : null;
    const address = elements ? elements.address + first : first;
    if (elements) count = Math.min(count, Math.floor((elements.size - first) / elemSize(type)));
    else if (type && !isValidAddress(views.u8, first, count * elemSize(type), "r")) { fail(ctx, GL_INVALID_OPERATION); return; }
    // WebGPU refuses a draw without indices that reads past the end of a buffer; GL leaves the result open.
    if (!type) count = Math.min(count, streams.least - first);
    if (count <= 0) return;

    draw.first = first;
    draw.count = count;
    draw.base = type ? baseVertex : 0;
    draw.instances = instances;
    if (!findVertices(ctx, views, converts, elements, address, type, low, high)) return;
    const lastStride = bringArrays(ctx, views, feed, converts);
    if (lastStride < 0) { fail(ctx, GL_INVALID_OPERATION); return; }
    bringIndices(ctx, views, mode, outlines, elements, first, address, type);
    finishDraw(ctx, feed, mode, outlines, lastStride);
}

/** Records the draw whose streams and indices are in place. */
function finishDraw(ctx: OpenGLContext, feed: ProgramFeed, mode: number, outlines: boolean, lastStride: number): void {
    if (!draw.count) return;
    const { executable } = feed;
    ctx.frame.useProgram(executable);
    updateDerived(ctx, executable);
    draw.uniforms = defaultBlock(ctx.frame, executable, feed);
    linkResources(ctx, guestViews(ctx), executable, feed);
    const topology = outlines ? Topology.LINES : TOPOLOGY_OF[mode] ?? Topology.TRIANGLES;
    const length = describePipeline(ctx, executable, feed, topology, lastStride);

    if (!stencilNeedsTwoDraws(ctx)) { record(ctx, length, ctx.stencilRef); return; }
    const flags = key[PipelineWord.FLAGS] & ~CULLING, culls = key[PipelineWord.FLAGS] & CULLING;
    if (culls !== PipelineFlag.CULL_FRONT) {
        key[PipelineWord.FLAGS] = flags | PipelineFlag.CULL_BACK;
        record(ctx, length, ctx.stencilRef);
    }
    if (culls === PipelineFlag.CULL_BACK) return;
    key[PipelineWord.FLAGS] = flags | PipelineFlag.CULL_FRONT;
    key[PipelineWord.STENCIL_READ_MASK] = ctx.stencilBack.mask & 0xFF;
    key[PipelineWord.STENCIL_WRITE_MASK] = ctx.stencilBack.writeMask & 0xFF;
    record(ctx, length, ctx.stencilBack.ref);
}

/** Appends the draw with the pipeline that the first `length` words of the key describe. */
function record(ctx: OpenGLContext, length: number, stencilReference: number): void {
    const { commands, enableFlags } = ctx;
    const pipeline = ctx.frame.pipeline(key, length);
    const command = commands.alloc(GLDrawCommandType.PROGRAM_DRAW);
    const i = command * CMD_I32, f = command * CMD_F32;
    const { i32: I, f32: F } = commands;
    I[i + CI_PROGRAM_PIPELINE] = pipeline;
    I[i + CI_PROGRAM_FIRST] = draw.first;
    I[i + CI_PROGRAM_COUNT] = draw.count;
    I[i + CI_FLAGS] = (enableFlags.has(GL_SCISSOR_TEST) ? DF_SCISSOR : 0) | (enableFlags.has(GL_STENCIL_TEST) ? DF_STENCIL_TEST : 0)
        | (enableFlags.has(GL_ALPHA_TEST) ? DF_ALPHA_TEST : 0);
    I[i + CI_PROGRAM_BASE] = draw.base;
    I[i + CI_PROGRAM_INSTANCES] = draw.instances;
    I[i + CI_PROGRAM_INDEX_BUFFER] = draw.indexBuffer;
    I[i + CI_PROGRAM_INDEX_SIZE] = draw.indexSize;
    I[i + CI_PROGRAM_LINKS] = draw.links;
    I[i + CI_PROGRAM_TEXTURES] = draw.textures;
    I[i + CI_PROGRAM_TEXTURE_COUNT] = ctx.frame.linkCount - draw.textures;
    I[i + CI_PROGRAM_UNIFORMS] = draw.uniforms;
    I[i + CI_PROGRAM_DRIVER] = draw.driver;
    I[i + CI_PROGRAM_QUERY] = ctx.objects.activeQuery?.number ?? 0;
    I[i + CI_STENCIL_REF] = Math.min(255, Math.max(0, stencilReference));
    I[i + CI_SCISSOR_X] = ctx.scissorX;
    I[i + CI_SCISSOR_Y] = ctx.scissorY;
    I[i + CI_SCISSOR_W] = ctx.scissorW;
    I[i + CI_SCISSOR_H] = ctx.scissorH;
    I[i + CI_VP_X] = ctx.viewportX;
    I[i + CI_VP_Y] = ctx.viewportY;
    I[i + CI_VP_W] = ctx.viewportW;
    I[i + CI_VP_H] = ctx.viewportH;
    F[f + CF_ALPHA_REF] = ctx.alphaRef;
    F.set(ctx.blendColor, f + CF_PROGRAM_BLEND_COLOR);
    F[f + CF_DEPTH_RANGE_NEAR] = ctx.depthRangeNear;
    F[f + CF_DEPTH_RANGE_FAR] = ctx.depthRangeFar;
    ctx.frameSnapshot.drawCalls++;
    ctx.frameSnapshot.vertexCount += draw.count * draw.instances;
}
