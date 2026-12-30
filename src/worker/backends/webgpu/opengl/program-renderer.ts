/**
 * The renderer's half of draws with programs: copies of the buffers, pipelines and bind groups,
 * all made from what the frame packets bring. It never reads guest memory.
 */

import { GL_CONSTANT_ALPHA, GL_CONSTANT_COLOR } from "../../../modules/opengl32/constants";
import { TOPOLOGIES, PipelineFlag, PipelineWord, unpackVertexInput } from "../../../modules/opengl32/pipeline-key";
import { ColorFormat, OUTPUT_BITS } from "../../../modules/opengl32/draw-target";
import { STIPPLE_ROWS, stippledShader, stippleName } from "../../../modules/opengl32/polygon-stipple";
import { BUFFER_PADDING, FRAME_BYTES, KEPT_BYTES, UNIFORM_ALIGNMENT, type GLFramePacket, type GLProgramPacket } from "../../../modules/opengl32/frame-data";
import {
    CF_PROGRAM_BLEND_COLOR, CI_FLAGS, CI_PROGRAM_BASE, CI_PROGRAM_COUNT, CI_PROGRAM_DRIVER, CI_PROGRAM_FIRST, CI_PROGRAM_INDEX_BUFFER,
    CI_PROGRAM_INDEX_SIZE, CI_PROGRAM_INSTANCES, CI_PROGRAM_LINKS, CI_PROGRAM_PIPELINE, CI_PROGRAM_UNIFORMS, CI_STENCIL_REF, CI_TYPE,
    CMD_F32, CMD_I32, DF_ALPHA_TEST, DF_STENCIL_TEST, GLDrawCommandType, type GLCommandStream,
} from "../../../modules/opengl32/context";
import {
    BIND_GROUP_TEXTURES, BIND_GROUP_UNIFORMS, BINDING_DEFAULT_BLOCK, BINDING_DRIVER, BINDING_FIRST_BLOCK, broadcastText, countingText, STAGE_BIT,
    vertexModuleText, type ComponentClass,
} from "../../../modules/opengl32/glsl";
import { TEXTURE_FLAG } from "../../../modules/opengl32/glsl/helpers";
import { COUNTER_TARGET } from "../shared/occlusion-counters";
import { RecentModules } from "../shared/shader-modules";
import { mapBlendFactor, mapBlendOperation, mapCompareFunc, mapStencilOp, multisampleState } from "./gl-state-map";
import { polygonOffsetDepthBias } from "./opengl-pipeline-factory";

/** What the executor knows about the window. Images are RGBA8, and as large as the program says. */
export interface ProgramTarget {
    readonly format: GPUTextureFormat;
    /** Of images as well. */
    readonly depthFormat: GPUTextureFormat;
    /** Guest pixels to rendered ones. */
    readonly scale: number;
    readonly guestHeight: number;
}

export interface BoundTexture {
    readonly view: GPUTextureView;
    readonly sampler: GPUSampler;
    /** For comparisons, null for a texture without depth values. */
    readonly compare: GPUSampler | null;
}
/** The picture of a texture slot, null for one that is not complete. */
export type TextureSource = (id: number) => BoundTexture | null;

/** The layouts for draws with the same kinds of textures. */
interface TextureLayout {
    /** The slots that read depth values as numbers, which WebGPU does not filter. */
    readonly depthSlots: number;
    readonly group: GPUBindGroupLayout;
    readonly pipeline: GPUPipelineLayout;
    /** With the weights for counters, null before the first pipeline that has any. */
    counting: GPUPipelineLayout | null;
}
interface RenderProgram {
    readonly packet: GLProgramPacket;
    readonly uniformLayout: GPUBindGroupLayout;
    readonly textureLayouts: TextureLayout[];
    /** Uniform blocks whose offset is given with every draw; the others have it in their bind group. */
    readonly movingBlocks: number;
}
interface RenderPipeline {
    readonly key: Int32Array;
    readonly program: RenderProgram;
    readonly textures: TextureLayout;
    pipeline: GPURenderPipeline | null;
    /** Those that also count samples, by number and place of their counters. */
    counting: Map<number, GPURenderPipeline> | null;
    /** What `pipeline` was built for: the slope of a polygon offset grows with the picture, and a stipple pattern lies on the window. */
    scale: number;
    /** Null for an image, which has its lowest row first. */
    height: number | null;
    format: GPUTextureFormat | null;
    /** What its blend factors read of glBlendColor. */
    readonly constant: BlendConstant;
}
const enum BlendConstant { NONE, COLOR, ALPHA }

/** WebGPU allows eight uniform buffers with an offset of their own: driver block, default block and these. */
const MAX_MOVING_BLOCKS = 6;
const MAX_BIND_GROUPS = 4096;
const CLASS_NAMES: readonly ComponentClass[] = ["float", "int", "uint"];
const VIEW_DIMENSIONS: Readonly<Record<string, GPUTextureViewDimension>> = { "3d": "3d", cube: "cube", "1d-array": "2d-array", "2d-array": "2d-array" };

export class ProgramRenderer {
    /** Draws of the last batch that named an object this renderer does not have. */
    missing = 0;

    private readonly buffers = new Map<number, GPUBuffer>();
    private readonly programs = new Map<number, RenderProgram>();
    private readonly pipelines = new Map<number, RenderPipeline>();
    private readonly modules = new RecentModules<GPUShaderModule>();
    private readonly uniformGroups = new Map<string, GPUBindGroup>();
    private readonly textureGroups = new Map<string, GPUBindGroup>();
    private readonly placeholders = new Map<string, BoundTexture>();
    private readonly viewIds = new WeakMap<object, number>();
    private nextViewId = 1;

    private packet: GLFramePacket | null = null;
    private target: ProgramTarget | null = null;
    /** Attachments of the present pass that count samples, where they begin, and the bind group for them. */
    private counters = 0;
    private counterLocation = 0;
    private weightLayout: GPUBindGroupLayout | null = null;
    /** The bytes of the batch. */
    private bytes: GPUBuffer | null = null;

    // What the pass has set. Zero or null: unknown.
    private pipeline: RenderPipeline | null = null;
    private uniformGroup: GPUBindGroup | null = null;
    private textureGroup: GPUBindGroup | null = null;
    /** Program, links and layout that the two groups were made from. */
    private boundProgram: RenderProgram | null = null;
    private boundTextures: TextureLayout | null = null;
    private boundLink = 0;
    private readonly offsets = new Uint32Array(2 + MAX_MOVING_BLOCKS);
    private readonly boundOffsets = new Uint32Array(2 + MAX_MOVING_BLOCKS);
    private readonly boundStreams = new Float64Array(16);
    private indexBuffer = -1;
    private indexSize = 0;
    private stencilReference = -1;

    constructor(readonly device: GPUDevice) {}

    begin(packet: GLFramePacket, target: ProgramTarget): void {
        this.packet = packet;
        this.target = target;
        this.missing = 0;
        if (packet.reset) this.clear();
        const { device } = this, { queue } = device;
        for (let i = 0; i < packet.buffers.length; i += 2) {
            this.buffers.get(packet.buffers[i])?.destroy();
            this.buffers.set(packet.buffers[i], device.createBuffer({
                label: "OpenGL buffer", size: ((packet.buffers[i + 1] + 3) & ~3) + BUFFER_PADDING,
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.INDEX | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
            }));
        }
        const { bytes, uploads } = packet;
        for (let i = 0; i < uploads.length; i += 4) {
            const buffer = this.buffers.get(uploads[i]);
            if (buffer) queue.writeBuffer(buffer, uploads[i + 1], bytes as Uint8Array<ArrayBuffer>, uploads[i + 2], uploads[i + 3]);
        }
        const needed = 2 ** Math.ceil(Math.log2(Math.max(1 << 18, bytes.length + BUFFER_PADDING)));
        if (!this.bytes || this.bytes.size < needed || (this.bytes.size > KEPT_BYTES && needed < this.bytes.size / 4)) {
            this.bytes?.destroy();
            this.bytes = device.createBuffer({
                label: "OpenGL batch", size: needed,
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.INDEX | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
            });
            this.uniformGroups.clear();
        }
        this.completeDriverBlocks(packet);
        if (bytes.length) queue.writeBuffer(this.bytes, 0, bytes as Uint8Array<ArrayBuffer>);
        for (const program of packet.programs) this.programs.set(program.id, this.createProgram(program));
        for (const { id, key } of packet.pipelines) {
            const program = this.programs.get(key[PipelineWord.PROGRAM]);
            if (program) this.pipelines.set(id, { key, program, textures: this.textureLayoutOf(program, depthSlotsOf(program.packet, key)), pipeline: null, counting: null, scale: 0, height: 0, format: null, constant: blendConstant(key) });
        }
        this.newPass();
    }

    /** Lets go of what the program deleted, once the batch is submitted. */
    end(): void {
        const { packet } = this;
        this.packet = null;
        if (!packet) return;
        for (const id of packet.removedBuffers) {
            this.buffers.get(id)?.destroy();
            this.buffers.delete(id);
        }
        if (packet.removedBuffers.length) this.uniformGroups.clear();
        for (const id of packet.removedPrograms) {
            this.programs.delete(id);
            for (const [number, { key }] of this.pipelines) if (key[PipelineWord.PROGRAM] === id) this.pipelines.delete(number);
        }
    }

    /** A new pass has nothing set, and a draw of the fixed functions sets things of its own. */
    newPass(): void {
        this.pipeline = null;
        this.uniformGroup = this.textureGroup = null;
        this.boundProgram = null;
        this.boundStreams.fill(-1);
        this.indexBuffer = this.stencilReference = -1;
        this.indexSize = 0;
    }

    /** What the draws of the next pass count samples into, see OpenGLQueries. */
    countInto(counters: number, location: number, weightLayout: GPUBindGroupLayout | null): void {
        this.counters = counters;
        this.counterLocation = location;
        this.weightLayout = weightLayout;
    }

    /** The most that a draw can add to the count of one sample. */
    primitivesOf(I: Int32Array, command: number): number {
        const i = command * CMD_I32, known = this.pipelines.get(I[i + CI_PROGRAM_PIPELINE]), count = I[i + CI_PROGRAM_COUNT];
        if (!known) return 0;
        const topology = TOPOLOGIES[known.key[PipelineWord.TOPOLOGY]];
        const primitives = topology === "triangle-list" ? count / 3 : topology === "line-list" ? count / 2 : topology === "point-list" ? count : count - (topology === "line-strip" ? 1 : 2);
        return Math.max(0, Math.floor(primitives)) * I[i + CI_PROGRAM_INSTANCES];
    }

    /** The pictures behind the texture names are others from here on. */
    texturesChanged(): void {
        this.textureGroups.clear();
        this.forgetBoundTextures();
    }

    /** The next draw asks for its textures again, even with the names of the last one. */
    forgetBoundTextures(): void { this.textureGroup = null; }

    /** Whether the draw was recorded. */
    draw(pass: GPURenderPassEncoder, stream: GLCommandStream, command: number, textures: TextureSource): boolean {
        const I = stream.i32, i = command * CMD_I32;
        const known = this.pipelines.get(I[i + CI_PROGRAM_PIPELINE]);
        if (!this.packet || !known || !this.setBindings(pass, known, stream, command, textures)) { this.missing++; return false; }
        if (this.pipeline !== known) {
            pass.setPipeline(this.pipelineFor(known));
            this.pipeline = known;
        }
        const reference = I[i + CI_FLAGS] & DF_STENCIL_TEST ? I[i + CI_STENCIL_REF] : -1;
        if (reference >= 0 && reference !== this.stencilReference) pass.setStencilReference(this.stencilReference = reference);
        if (known.constant !== BlendConstant.NONE) {
            const color = command * CMD_F32 + CF_PROGRAM_BLEND_COLOR, a = stream.f32[color + 3];
            const part = (k: number): number => known.constant === BlendConstant.ALPHA ? a : stream.f32[color + k];
            pass.setBlendConstant({ r: part(0), g: part(1), b: part(2), a });
        }

        const count = I[i + CI_PROGRAM_COUNT], instances = I[i + CI_PROGRAM_INSTANCES], first = I[i + CI_PROGRAM_FIRST];
        if (I[i + CI_PROGRAM_INDEX_SIZE]) pass.drawIndexed(count, instances, first, I[i + CI_PROGRAM_BASE], 0);
        else pass.draw(count, instances, first, 0);
        return true;
    }

    clear(): void {
        for (const buffer of this.buffers.values()) buffer.destroy();
        this.buffers.clear();
        this.programs.clear();
        this.pipelines.clear();
        this.uniformGroups.clear();
        this.textureGroups.clear();
        this.modules.clear();
    }

    destroy(): void {
        this.clear();
        this.bytes?.destroy();
        this.bytes = null;
        this.placeholders.clear();
    }

    /** Vertex and index buffers, then both bind groups. False when one of them is not there. */
    private setBindings(pass: GPURenderPassEncoder, { key, program, textures: layout }: RenderPipeline, stream: GLCommandStream, command: number, textures: TextureSource): boolean {
        const { links } = this.packet!;
        const I = stream.i32, i = command * CMD_I32;
        let link = I[i + CI_PROGRAM_LINKS];
        for (let s = 0; s < key[PipelineWord.STREAMS]; s++) {
            const id = links[link++], offset = links[link++];
            if (this.boundStreams[s * 2] === id && this.boundStreams[s * 2 + 1] === offset) continue;
            const buffer = this.bufferOf(id);
            if (!buffer) return false;
            pass.setVertexBuffer(s, buffer, offset);
            this.boundStreams[s * 2] = id;
            this.boundStreams[s * 2 + 1] = offset;
        }
        const indexSize = I[i + CI_PROGRAM_INDEX_SIZE], indices = I[i + CI_PROGRAM_INDEX_BUFFER];
        if (indexSize && (this.indexBuffer !== indices || this.indexSize !== indexSize)) {
            const buffer = this.bufferOf(indices);
            if (!buffer) return false;
            pass.setIndexBuffer(buffer, indexSize === 2 ? "uint16" : "uint32");
            this.indexBuffer = indices;
            this.indexSize = indexSize;
        }

        const { offsets, boundOffsets } = this;
        const { blocks, textures: slots } = program.packet;
        const known = this.boundProgram === program ? this.boundLink : -1;
        const pictures = link + blocks.length * 2;
        offsets[0] = I[i + CI_PROGRAM_DRIVER];
        offsets[1] = I[i + CI_PROGRAM_UNIFORMS];
        const moving = 2 + program.movingBlocks;
        for (let b = 0; b < program.movingBlocks; b++) offsets[2 + b] = links[link + b * 2 + 1];
        const uniforms = known >= 0 && this.uniformGroup && sameBlocks(links, known, link, blocks.length, program.movingBlocks)
            ? this.uniformGroup : this.uniformGroupOf(program, link);
        if (!uniforms) return false;
        let same = uniforms === this.uniformGroup;
        for (let k = 0; same && k < moving; k++) same = offsets[k] === boundOffsets[k];
        if (!same) {
            pass.setBindGroup(BIND_GROUP_UNIFORMS, uniforms, offsets, 0, moving);
            boundOffsets.set(offsets);
            this.uniformGroup = uniforms;
        }
        if (known < 0 || !this.textureGroup || layout !== this.boundTextures || !sameLinks(links, known + blocks.length * 2, pictures, slots.length)) {
            const group = this.textureGroupOf(program, layout, pictures, textures);
            if (group !== this.textureGroup) pass.setBindGroup(BIND_GROUP_TEXTURES, this.textureGroup = group);
        }
        this.boundTextures = layout;
        this.boundProgram = program;
        this.boundLink = link;
        return true;
    }

    private bufferOf(id: number): GPUBuffer | null {
        return id === FRAME_BYTES ? this.bytes : this.buffers.get(id) ?? null;
    }

    private uniformGroupOf({ packet: { id, blocks, defaultBlockSize, driverBlockSize }, uniformLayout, movingBlocks }: RenderProgram, link: number): GPUBindGroup | null {
        const { links } = this.packet!;
        let name = `${id}`;
        for (let b = 0; b < blocks.length; b++) name += `|${links[link + b * 2]}${b < movingBlocks ? "" : `@${links[link + b * 2 + 1]}`}`;
        const known = this.uniformGroups.get(name);
        if (known) return known;
        const entries: GPUBindGroupEntry[] = [
            { binding: BINDING_DRIVER, resource: { buffer: this.bytes!, size: driverBlockSize } },
            { binding: BINDING_DEFAULT_BLOCK, resource: { buffer: this.bytes!, size: Math.max(16, defaultBlockSize) } },
        ];
        for (let b = 0; b < blocks.length; b++) {
            const buffer = this.bufferOf(links[link + b * 2]);
            if (!buffer) return null;
            entries.push({
                binding: BINDING_FIRST_BLOCK + b,
                resource: { buffer, size: blocks[b].size, offset: b < movingBlocks ? 0 : links[link + b * 2 + 1] },
            });
        }
        return remember(this.uniformGroups, name, this.device.createBindGroup({ layout: uniformLayout, entries }));
    }

    private textureGroupOf({ packet: { id, textures: slots } }: RenderProgram, { depthSlots, group: layout }: TextureLayout, link: number, textures: TextureSource): GPUBindGroup {
        const { links } = this.packet!;
        const views: GPUTextureView[] = [], samplers: GPUSampler[] = [];
        let name = `${id}/${depthSlots}`;
        for (let slot = 0; slot < slots.length; slot++) {
            const texture = links[link + slot], { shadow } = slots[slot], found = texture ? textures(texture) : null;
            // GL leaves open what a sampler reads from a texture of the other kind.
            const { view, sampler, compare } = found && (found.compare !== null) === (shadow || (depthSlots & 1 << slot) !== 0) ? found : this.placeholder(slots[slot]);
            views.push(view);
            samplers.push(shadow ? compare! : sampler);
            name += `|${this.idOf(view)}/${this.idOf(samplers[slot])}`;
        }
        return this.textureGroups.get(name) ?? remember(this.textureGroups, name, this.device.createBindGroup({
            layout, entries: views.flatMap((view, slot) => [{ binding: slot * 2, resource: view }, { binding: slot * 2 + 1, resource: samplers[slot] }]),
        }));
    }

    private idOf(object: object): number {
        let id = this.viewIds.get(object);
        if (!id) this.viewIds.set(object, id = this.nextViewId++);
        return id;
    }

    /** What a texture that is not complete reads as: black, alpha 1. */
    private placeholder({ dim, scalar, shadow }: GLProgramPacket["textures"][number]): BoundTexture {
        const dimension = VIEW_DIMENSIONS[dim] ?? "2d";
        const name = `${dimension}|${scalar}|${shadow}`;
        let picture = this.placeholders.get(name);
        if (picture) return picture;
        const { device } = this;
        const layers = dimension === "cube" ? 6 : 1;
        const texture = device.createTexture({
            size: [1, 1, layers], dimension: dimension === "3d" ? "3d" : "2d",
            format: shadow ? "depth16unorm" : scalar === "float" ? "rgba8unorm" : scalar === "int" ? "rgba8sint" : "rgba8uint",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        const texel = shadow ? new Uint8Array(2) : Uint8Array.of(0, 0, 0, scalar === "float" ? 255 : 1);
        for (let layer = 0; layer < layers; layer++) device.queue.writeTexture({ texture, origin: [0, 0, layer] }, texel, { bytesPerRow: texel.length }, [1, 1]);
        const sampler = device.createSampler(shadow ? { compare: "less-equal" } : {});
        picture = { view: texture.createView({ dimension }), sampler, compare: shadow ? sampler : null };
        this.placeholders.set(name, picture);
        return picture;
    }

    /** Where a pixel of the window is for the program. */
    private completeDriverBlocks({ bytes, driverBlocks }: GLFramePacket): void {
        const { scale, guestHeight } = this.target!, floats = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length >>> 2);
        for (const block of driverBlocks) {
            const at = block >>> 2;
            floats[at] = 1 / scale;
            floats[at + 1] = -1 / scale;
            floats[at + 3] = floats[at + 5] = guestHeight;
        }
    }

    private createProgram(packet: GLProgramPacket): RenderProgram {
        const { device } = this, { blocks } = packet;
        const everywhere = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
        const movingBlocks = Math.min(blocks.length, MAX_MOVING_BLOCKS);
        const uniformLayout = device.createBindGroupLayout({
            entries: [
                { binding: BINDING_DRIVER, visibility: everywhere, buffer: { hasDynamicOffset: true, minBindingSize: packet.driverBlockSize } },
                { binding: BINDING_DEFAULT_BLOCK, visibility: everywhere, buffer: { hasDynamicOffset: true, minBindingSize: Math.max(16, packet.defaultBlockSize) } },
                ...blocks.map(({ size, stages }, b): GPUBindGroupLayoutEntry => ({
                    binding: BINDING_FIRST_BLOCK + b, visibility: visibilityOf(stages), buffer: { hasDynamicOffset: b < movingBlocks, minBindingSize: size },
                })),
            ],
        });
        return { packet, uniformLayout, textureLayouts: [], movingBlocks };
    }

    private textureLayoutOf({ packet, uniformLayout, textureLayouts }: RenderProgram, depthSlots: number): TextureLayout {
        let layout = textureLayouts.find(known => known.depthSlots === depthSlots);
        if (!layout) {
            const { device } = this, group = device.createBindGroupLayout({
                entries: packet.textures.flatMap(({ dim, scalar, shadow, stages }, slot): GPUBindGroupLayoutEntry[] => {
                    const isDepth = (depthSlots & 1 << slot) !== 0, sampleType = shadow ? "depth" : isDepth ? "unfilterable-float" : scalar === "float" ? "float" : scalar === "int" ? "sint" : "uint";
                    return [
                        { binding: slot * 2, visibility: visibilityOf(stages), texture: { sampleType, viewDimension: VIEW_DIMENSIONS[dim] ?? "2d" } },
                        { binding: slot * 2 + 1, visibility: visibilityOf(stages), sampler: { type: shadow ? "comparison" : isDepth ? "non-filtering" : "filtering" } },
                    ];
                }),
            });
            textureLayouts.push(layout = { depthSlots, group, pipeline: device.createPipelineLayout({ bindGroupLayouts: [uniformLayout, group] }), counting: null });
        }
        return layout;
    }

    private pipelineFor(known: RenderPipeline): GPURenderPipeline {
        const { scale: windowScale, format, guestHeight } = this.target!, { key } = known, stippled = (key[PipelineWord.FLAGS] & PipelineFlag.STIPPLED) !== 0;
        const ofImage = (key[PipelineWord.FLAGS] & PipelineFlag.BOTTOM_UP) !== 0, scale = ofImage ? 1 : windowScale, height = ofImage ? null : guestHeight;
        if (known.format !== format || (known.scale !== scale && (key[PipelineWord.OFFSET_FACTOR] || stippled)) || (known.height !== height && stippled)) {
            known.pipeline = known.counting = null;
            known.scale = scale;
            known.height = height;
            known.format = format;
        }
        if (!this.counters) return known.pipeline ??= this.device.createRenderPipeline(this.describe(known));
        const variants = known.counting ??= new Map<number, GPURenderPipeline>(), variant = this.counterLocation * 8 + this.counters;
        let pipeline = variants.get(variant);
        if (!pipeline) variants.set(variant, pipeline = this.device.createRenderPipeline(this.describe(known)));
        return pipeline;
    }

    private countingLayoutOf({ uniformLayout }: RenderProgram, textures: TextureLayout): GPUPipelineLayout {
        return textures.counting ??= this.device.createPipelineLayout({ bindGroupLayouts: [uniformLayout, textures.group, this.weightLayout] });
    }

    private describe({ key, scale, height, program, textures }: RenderPipeline): GPURenderPipelineDescriptor {
        const { packet } = program, { counters, counterLocation } = this;
        const flags = key[PipelineWord.FLAGS], bottomUp = (flags & PipelineFlag.BOTTOM_UP) !== 0;
        const floats = new Float32Array(key.buffer, key.byteOffset, key.length);
        let at = PipelineWord.LAYOUT as number;
        const buffers = Array.from({ length: key[PipelineWord.STREAMS] }, () => ({ arrayStride: key[at++], attributes: [] as GPUVertexAttribute[] }));
        const classes = packet.vertexInputs.map((_, shaderLocation): ComponentClass => {
            const { format, stream, offset } = unpackVertexInput(key[at++]);
            buffers[stream].attributes.push({ shaderLocation, offset, format: format.name });
            return CLASS_NAMES[format.kind];
        });
        const values: Record<string, number> = {
            bsYFlip: bottomUp ? -1 : 1, bsZSign: flags & PipelineFlag.DEPTH_REVERSED ? -1 : 1, bsAlphaFunc: key[PipelineWord.ALPHA_FUNC],
            bsTwoSided: flags & PipelineFlag.TWO_SIDED ? 1 : 0,
        };
        packet.textures.forEach((_, slot) => { values[`bsTex${slot}`] = key[at++]; });
        const constants = (overrides: readonly string[]): Record<string, number> =>
            Object.fromEntries(overrides.filter(name => name in values).map(name => [name, values[name]]));
        const shader = (name: string, text: () => string, variant = ""): GPUShaderModule =>
            this.modules.get(`${packet.id} ${name} ${variant}`, () => this.device.createShaderModule({ label: `OpenGL program ${packet.id} ${name}`, code: text() }));

        const stencil = (word: number): GPUStencilFaceState => flags & PipelineFlag.STENCIL_TEST ? {
            compare: mapCompareFunc(key[word]), failOp: mapStencilOp(key[word + 1]), depthFailOp: mapStencilOp(key[word + 2]), passOp: mapStencilOp(key[word + 3]),
        } : {};
        const blend = (word: number): GPUBlendComponent => {
            const operation = mapBlendOperation(key[word + 2]);
            // GL ignores the factors of GL_MIN and GL_MAX, WebGPU insists on one.
            const plain = operation === "min" || operation === "max";
            return { operation, srcFactor: plain ? "one" : mapBlendFactor(key[word]), dstFactor: plain ? "one" : mapBlendFactor(key[word + 1]) };
        };
        const isFloat = (output: number): boolean => packet.outputs[packet.broadcast ? 0 : output] === "float";
        const targets: (GPUColorTargetState | null)[] = [], last = (1 << OUTPUT_BITS) - 1;
        for (let formats = key[PipelineWord.COLOR_FORMATS], masks = key[PipelineWord.COLOR_MASKS]; formats; formats >>>= OUTPUT_BITS, masks >>>= OUTPUT_BITS) {
            const output = targets.length;
            targets.push((formats & last) === ColorFormat.NONE ? null : {
                format: (formats & last) === ColorFormat.WINDOW ? this.target!.format : "rgba8unorm",
                // Without an output of the shader the colour is undefined: it stays.
                writeMask: isFloat(output) ? masks & last : 0,
                ...(flags & PipelineFlag.BLEND << output ? { blend: { color: blend(PipelineWord.BLEND_SRC_RGB), alpha: blend(PipelineWord.BLEND_SRC_ALPHA) } } : {}),
            });
        }
        const stipple = flags & PipelineFlag.STIPPLED ? key.subarray(-STIPPLE_ROWS) : null;
        const copies = packet.broadcast && targets.length > 1 ? targets.length : 1;
        const outputs = `${copies > 1 ? ` to ${copies}` : ""}${counters ? ` with ${counters} counters from ${counterLocation} on` : ""}`;
        const fragmentText = (): string => {
            const text = copies > 1 ? broadcastText(packet.fragment, copies) : packet.fragment.text;
            return counters ? countingText(text, counterLocation, counters) : text;
        };
        if (counters) targets.push(...Array.from({ length: counterLocation - targets.length }, () => null), ...Array.from({ length: counters }, () => COUNTER_TARGET));
        const topology = TOPOLOGIES[key[PipelineWord.TOPOLOGY]];
        const stripIndex = key[PipelineWord.STRIP_INDEX];
        const triangles = topology.startsWith("triangle");
        return {
            label: `OpenGL program ${packet.id}`, layout: counters ? this.countingLayoutOf(program, textures) : textures.pipeline,
            vertex: { module: shader(`vertex ${classes.join()}`, () => vertexModuleText(packet, classes)), entryPoint: "vertexMain", constants: constants(packet.vertex.overrides), buffers },
            fragment: {
                module: stipple
                    ? shader(`stippled fragment${outputs}`, () => stippledShader(fragmentText(), stipple, scale, height), stippleName(stipple, scale, height))
                    : shader(`fragment${outputs}`, fragmentText),
                entryPoint: "fragmentMain", constants: constants(packet.fragment.overrides),
                targets,
            },
            primitive: {
                // The other row order turns every triangle around.
                topology, frontFace: ((flags & PipelineFlag.FRONT_CW) !== 0) !== bottomUp ? "cw" : "ccw",
                cullMode: flags & PipelineFlag.CULL_FRONT ? "front" : flags & PipelineFlag.CULL_BACK ? "back" : "none",
                ...(stripIndex ? { stripIndexFormat: stripIndex === 2 ? "uint16" as const : "uint32" as const } : {}),
            },
            multisample: multisampleState(key[PipelineWord.SAMPLES], key[PipelineWord.COVERAGE], isFloat(0)),
            depthStencil: key[PipelineWord.DEPTH_FORMAT] === 0 ? undefined : {
                format: this.target!.depthFormat,
                depthWriteEnabled: (flags & PipelineFlag.DEPTH_WRITE) !== 0,
                depthCompare: flags & PipelineFlag.DEPTH_TEST ? mapCompareFunc(key[PipelineWord.DEPTH_FUNC]) : "always",
                depthBias: triangles ? polygonOffsetDepthBias(floats[PipelineWord.OFFSET_UNITS]) : 0,
                depthBiasSlopeScale: triangles ? floats[PipelineWord.OFFSET_FACTOR] * scale : 0,
                stencilFront: stencil(PipelineWord.STENCIL_FUNC_FRONT), stencilBack: stencil(PipelineWord.STENCIL_FUNC_BACK),
                stencilReadMask: key[PipelineWord.STENCIL_READ_MASK], stencilWriteMask: key[PipelineWord.STENCIL_WRITE_MASK],
            },
        };
    }
}

const visibilityOf = (stages: number): number => (stages & STAGE_BIT.vertex ? GPUShaderStage.VERTEX : 0) | (stages & STAGE_BIT.fragment ? GPUShaderStage.FRAGMENT : 0);

/** The slots of a pipeline whose texture has depth values that the shader does not compare. */
function depthSlotsOf({ textures, vertexInputs }: GLProgramPacket, key: Int32Array): number {
    const first = PipelineWord.LAYOUT + key[PipelineWord.STREAMS] + vertexInputs.length;
    return textures.reduce((slots, { shadow }, slot) => !shadow && key[first + slot] & TEXTURE_FLAG.depth ? slots | 1 << slot : slots, 0);
}

function sameLinks(links: Int32Array, a: number, b: number, count: number): boolean {
    for (let k = 0; k < count; k++) if (links[a + k] !== links[b + k]) return false;
    return true;
}

/** Whether the bind group of the blocks at `a` serves those at `b`: the offsets of the first ones come with the draw. */
function sameBlocks(links: Int32Array, a: number, b: number, count: number, moving: number): boolean {
    for (let k = 0; k < moving; k++) if (links[a + k * 2] !== links[b + k * 2]) return false;
    return sameLinks(links, a + moving * 2, b + moving * 2, (count - moving) * 2);
}

/** GL has factors for the colour and for its alpha, WebGPU one constant: a pipeline that uses both gets the colour. */
function blendConstant(key: Int32Array): BlendConstant {
    const uses = (first: number): boolean => (key[PipelineWord.FLAGS] & PipelineFlag.EVERY_BLEND) !== 0
        && [PipelineWord.BLEND_SRC_RGB, PipelineWord.BLEND_DST_RGB, PipelineWord.BLEND_SRC_ALPHA, PipelineWord.BLEND_DST_ALPHA]
            .some(word => key[word] === first || key[word] === first + 1);
    return uses(GL_CONSTANT_COLOR) ? BlendConstant.COLOR : uses(GL_CONSTANT_ALPHA) ? BlendConstant.ALPHA : BlendConstant.NONE;
}

function remember(groups: Map<string, GPUBindGroup>, name: string, group: GPUBindGroup): GPUBindGroup {
    if (groups.size >= MAX_BIND_GROUPS) groups.clear();
    groups.set(name, group);
    return group;
}
