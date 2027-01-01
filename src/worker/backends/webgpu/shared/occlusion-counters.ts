/** Sample counts for occlusion queries: every query draw adds one to its bit field of the
 *  counter attachments after the discard, depth and stencil tests, and one compute pass adds the
 *  fields to the totals of the intervals they belong to (occlusion-plan.ts lays the fields out). */

import { MAX_COUNTER_FIELDS, MAX_COUNTER_TARGETS, MAX_FIELD_LINKS, type OcclusionField, type OcclusionPlan } from "./occlusion-plan";

/** The compute shader that adds the texels of `targets` attachments into the totals. */
export function counterReduction(sampleCount: number, targets: number): string {
    const multisampled = sampleCount > 1;
    const counters = Array.from({ length: targets }, (_, t) => t);
    return `
struct Params {
first: vec4<u32>, end: vec4<u32>, links: vec4<u32>,
fields: array<vec4<u32>, ${MAX_COUNTER_FIELDS}>,
fieldLinks: array<vec4<u32>, ${MAX_FIELD_LINKS}>,
}
@group(0) @binding(0) var<storage, read_write> totals: array<atomic<u32>>;
@group(0) @binding(1) var<uniform> params: Params;
${counters.map(t => `@group(0) @binding(${2 + t}) var counts${t}: ${multisampled ? "texture_multisampled_2d" : "texture_2d"}<f32>;`).join("\n")}
var<workgroup> sums: array<atomic<u32>, ${MAX_COUNTER_FIELDS}>;
fn split(texel: u32, first: u32, end: u32) {
for (var i = first; i < end; i++) {
let count = (texel >> params.fields[i].x) & params.fields[i].y;
if (count != 0u) { atomicAdd(&sums[i], count); }
}
}
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id: vec3<u32>, @builtin(local_invocation_index) local: u32) {
let size = textureDimensions(counts0);
if (id.x < size.x && id.y < size.y) {
for (var sample = 0; sample < ${sampleCount}; sample++) {
${counters.map(t => `let texel${t} = u32(textureLoad(counts${t}, vec2<i32>(id.xy), sample).r);
if (texel${t} != 0u) { split(texel${t}, params.first[${t}], params.end[${t}]); }`).join("\n")}
}
}
workgroupBarrier();
for (var i = local; i < params.links.x; i += 64u) {
let link = params.fieldLinks[i];
let sum = atomicLoad(&sums[link.x]);
if (sum != 0u) { atomicAdd(&totals[link.y * 2u], sum); }
}
}`;
}

/** Bytes one interval has in the totals: the u64 a WebGPU query resolves to. */
const TOTAL_BYTES = 8;
const TOTAL_SLOTS = 4096;
/** minUniformBufferOffsetAlignment every adapter accepts. */
const WEIGHTS_STRIDE = 256;
const FIELD_WORDS = 12;
const LINK_WORDS = FIELD_WORDS + MAX_COUNTER_FIELDS * 4;
const PARAMS_WORDS = LINK_WORDS + MAX_FIELD_LINKS * 4;

const ADD: GPUBlendComponent = { srcFactor: "one", dstFactor: "one", operation: "add" };
/** Of every counter attachment, for the pipelines that draw into it; writes are red alone. */
export const COUNTER_TARGET: GPUColorTargetState = { format: "r32float", writeMask: 1, blend: { color: ADD, alpha: ADD } };

/** What one counted pass reads. A write to a buffer runs before everything in a submission, so each of its passes has its own. */
interface PassBuffers {
    readonly params: GPUBuffer;
    weights: GPUBuffer | null;
    weightGroup: GPUBindGroup | null;
    /** Groups of pipelines with an implicit layout, which no other group fits, by step. */
    ownWeightGroups: WeakMap<GPURenderPipeline, GPUBindGroup[]>;
}

interface CountingPass {
    plan: OcclusionPlan;
    buffers: PassBuffers;
    views: GPUTextureView[];
    width: number;
    height: number;
    sampleCount: number;
    /** BEGINs and ENDs so far: the weights the next draws read. */
    step: number;
}

/** Counters blend floats, which not every adapter can. */
export const canCount = (device: GPUDevice): boolean => device.features.has("float32-blendable" as GPUFeatureName);

export type ResolvedField = OcclusionField & { slots: number[] };

interface AttachmentEncoder {
    reduceOcclusion?(totals: GPUBuffer, views: GPUTextureView[], fields: ResolvedField[]): void;
}

export class OcclusionCounters {
    private readonly reductions = new Map<number, GPUComputePipeline>();
    /** The counter attachments, reused by every counted pass of their extent: each pass clears
     *  them (loadOp "clear"), so nothing carries over, while fresh full-size MSAA textures per
     *  pass cost the GPU process ~1 ms of allocation each. */
    private textures: GPUTexture[] = [];
    private views: GPUTextureView[] = [];
    private readonly totals: GPUBuffer;
    private readonly slots = new Map<number, number>();
    private readonly slotUsed = new Uint8Array(TOTAL_SLOTS);
    private readonly paramWords = new Uint32Array(PARAMS_WORDS);
    private weightWords = new Float32Array(0);
    /** By place in the submission. */
    private readonly buffers: PassBuffers[] = [];
    private passes = 0;
    readonly weightLayout: GPUBindGroupLayout;
    private pass: CountingPass | null = null;
    /** What goes when the submission is out: intervals that ended in it, and attachments of another size. */
    private readonly ended: number[] = [];
    private readonly dropped: GPUTexture[] = [];

    /** `weightsGroup`: bind group of a counting pipeline that holds the weights of the current draw. */
    constructor(private readonly device: GPUDevice, private readonly weightsGroup: number) {
        this.totals = device.createBuffer({
            label: "occlusion totals", size: TOTAL_SLOTS * TOTAL_BYTES,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
        });
        this.weightLayout = device.createBindGroupLayout({
            entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform", hasDynamicOffset: true } }],
        });
    }

    /** The layout of a counting pipeline over the guest pipeline's own group. */
    pipelineLayout(guest: GPUBindGroupLayout): GPUPipelineLayout {
        return this.device.createPipelineLayout({ bindGroupLayouts: [guest, this.weightLayout] });
    }

    /** Whether the total of an interval is running. */
    has(id: number): boolean {
        return this.slots.has(id);
    }

    private takeSlot(id: number): number {
        const held = this.slots.get(id);
        if (held !== undefined) return held;
        const slot = this.slotUsed.indexOf(0);
        if (slot < 0) throw new Error("occlusion totals are exhausted");
        this.slotUsed[slot] = 1;
        this.slots.set(id, slot);
        return slot;
    }

    /** Open a counted pass: zeroes the totals of the intervals that begin in it (encoded before
     *  the render pass) and returns the attachments it needs. */
    open(encoder: GPUCommandEncoder, plan: OcclusionPlan, width: number, height: number, sampleCount: number): GPURenderPassColorAttachment[] {
        const fresh: number[] = [];
        for (const { id, carried, ended } of plan.intervals) {
            if (ended) this.ended.push(id);
            const running = carried && this.has(id);
            const slot = this.takeSlot(id);
            if (!running) fresh.push(slot);
        }
        fresh.sort((a, b) => a - b);
        for (let from = 0; from < fresh.length;) {
            let to = from + 1;
            while (to < fresh.length && fresh[to]! === fresh[to - 1]! + 1) to++;
            encoder.clearBuffer(this.totals, fresh[from]! * TOTAL_BYTES, (to - from) * TOTAL_BYTES);
            from = to;
        }
        this.ensureTextures(plan.targets, width, height, sampleCount);
        const buffers = this.buffers[this.passes] ??= this.createBuffers();
        this.passes++;
        this.ensureWeights(buffers, plan.steps + 1);
        const used = (plan.steps * WEIGHTS_STRIDE) / 4 + MAX_COUNTER_TARGETS;
        this.weightWords.fill(0, 0, used);
        for (const field of plan.fields) this.weightWords[(field.step * WEIGHTS_STRIDE) / 4 + field.target] = 2 ** field.shift;
        if (plan.targets > 0) this.device.queue.writeBuffer(buffers.weights!, 0, this.weightWords, 0, used);
        const views = this.views.slice(0, plan.targets);
        this.pass = { plan, buffers, views, width, height, sampleCount, step: 0 };
        return views.map((view) => ({ view, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } }));
    }

    /** BEGIN or END of an interval: the draws after it have a field of their own. */
    boundary(): void {
        this.pass!.step++;
    }

    /** Give the next draws, made with pipelines over weightLayout, their weights. */
    bindWeights(renderPass: GPURenderPassEncoder): void {
        const { step, buffers } = this.pass!;
        buffers.weightGroup ??= this.device.createBindGroup({
            layout: this.weightLayout,
            entries: [{ binding: 0, resource: { buffer: buffers.weights!, size: MAX_COUNTER_TARGETS * 4 } }],
        });
        renderPass.setBindGroup(this.weightsGroup, buffers.weightGroup, [step * WEIGHTS_STRIDE]);
    }

    /** Give the next draws, made with counting pipeline `pipeline`, their weights. */
    bind(renderPass: GPURenderPassEncoder, pipeline: GPURenderPipeline, implicitLayout: boolean): void {
        if (!implicitLayout) { this.bindWeights(renderPass); return; }
        const { step, buffers } = this.pass!;
        let groups = buffers.ownWeightGroups.get(pipeline);
        if (!groups) buffers.ownWeightGroups.set(pipeline, groups = []);
        renderPass.setBindGroup(this.weightsGroup, groups[step] ??= this.device.createBindGroup({
            layout: pipeline.getBindGroupLayout(this.weightsGroup),
            entries: [{ binding: 0, resource: { buffer: buffers.weights!, offset: step * WEIGHTS_STRIDE, size: MAX_COUNTER_TARGETS * 4 } }],
        }));
    }

    /** After the render pass: add the attachments to the totals. */
    reduce(encoder: GPUCommandEncoder): void {
        const { plan, buffers: { params }, views, width, height, sampleCount } = this.pass!;
        if (plan.targets === 0) return;
        const attachmentEncoder = encoder as GPUCommandEncoder & AttachmentEncoder;
        if (attachmentEncoder.reduceOcclusion) {
            attachmentEncoder.reduceOcclusion(this.totals, views, plan.fields.map(field => ({
                ...field, slots: field.ids.map(id => this.slots.get(id)!),
            })));
            return;
        }
        const words = this.paramWords;
        let links = 0;
        for (let t = 0; t < plan.targets; t++) {
            const next = plan.fields.findIndex((f) => f.target > t);
            words[t] = t === 0 ? 0 : words[3 + t]!;
            words[4 + t] = next < 0 ? plan.fields.length : next;
        }
        plan.fields.forEach((field, i) => {
            words[FIELD_WORDS + i * 4] = field.shift;
            words[FIELD_WORDS + i * 4 + 1] = 2 ** field.bits - 1;
            for (const id of field.ids) {
                words[LINK_WORDS + links * 4] = i;
                words[LINK_WORDS + links++ * 4 + 1] = this.slots.get(id)!;
            }
        });
        words[8] = links;
        this.device.queue.writeBuffer(params, 0, words, 0, LINK_WORDS + links * 4);
        const pipeline = this.reduction(sampleCount, plan.targets);
        const compute = encoder.beginComputePass();
        compute.setPipeline(pipeline);
        compute.setBindGroup(0, this.device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: this.totals } },
                { binding: 1, resource: { buffer: params } },
                ...views.map((view, t) => ({ binding: 2 + t, resource: view })),
            ],
        }));
        compute.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
        compute.end();
    }

    /** Where the total of an interval is, for the readback copy. */
    readonly results = {
        buffer: (): GPUBuffer => this.totals,
        offsetOf: (id: number): number | undefined => {
            const slot = this.slots.get(id);
            return slot === undefined ? undefined : slot * TOTAL_BYTES;
        },
    };

    /** The passes are submitted: the totals of the intervals that ended in them are copied. A later
     *  owner of a slot zeroes it in a later submission. */
    close(): void {
        for (const id of this.ended) this.retire(id);
        for (const texture of this.dropped) texture.destroy();
        this.ended.length = this.dropped.length = this.passes = 0;
        this.pass = null;
    }

    retire(id: number): void {
        const slot = this.slots.get(id);
        if (slot === undefined) return;
        this.slotUsed[slot] = 0;
        this.slots.delete(id);
    }

    private reduction(sampleCount: number, targets: number): GPUComputePipeline {
        const key = sampleCount * 8 + targets;
        let pipeline = this.reductions.get(key);
        if (pipeline) return pipeline;
        const device = this.device;
        const texture: GPUTextureBindingLayout = { sampleType: "unfilterable-float", multisampled: sampleCount > 1 };
        pipeline = device.createComputePipeline({
            layout: device.createPipelineLayout({ bindGroupLayouts: [device.createBindGroupLayout({ entries: [
                { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
                { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
                ...Array.from({ length: targets }, (_, t) => ({ binding: 2 + t, visibility: GPUShaderStage.COMPUTE, texture })),
            ] })] }),
            compute: { entryPoint: "main", module: device.createShaderModule({ code: counterReduction(sampleCount, targets) }) },
        });
        this.reductions.set(key, pipeline);
        return pipeline;
    }

    private ensureTextures(targets: number, width: number, height: number, sampleCount: number): void {
        const have = this.textures[0];
        if (have && (have.width !== width || have.height !== height || have.sampleCount !== sampleCount)) this.dropTextures();
        while (this.textures.length < targets) {
            const texture = this.device.createTexture({
                label: "occlusion counter", size: [width, height], format: "r32float", sampleCount,
                usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
            });
            this.textures.push(texture);
            this.views.push(texture.createView());
        }
    }

    /** An earlier pass of this submission may use them. */
    private dropTextures(): void {
        this.dropped.push(...this.textures);
        this.textures = [];
        this.views = [];
    }

    private createBuffers(): PassBuffers {
        const params = this.device.createBuffer({ label: "occlusion fields", size: PARAMS_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        return { params, weights: null, weightGroup: null, ownWeightGroups: new WeakMap() };
    }

    private ensureWeights(buffers: PassBuffers, steps: number): void {
        const size = 2 ** Math.ceil(Math.log2(Math.max(steps, 64))) * WEIGHTS_STRIDE;
        if (this.weightWords.length < size / 4) this.weightWords = new Float32Array(size / 4);
        if (buffers.weights && buffers.weights.size >= size) return;
        buffers.weights?.destroy();
        buffers.weights = this.device.createBuffer({ label: "occlusion weights", size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        buffers.weightGroup = null;
        buffers.ownWeightGroups = new WeakMap();
    }

    destroy(): void {
        this.dropTextures();
        this.close();
        this.totals.destroy();
        for (const { params, weights } of this.buffers) {
            params.destroy();
            weights?.destroy();
        }
        this.buffers.length = 0;
        this.weightWords = new Float32Array(0);
        this.slots.clear();
        this.slotUsed.fill(0);
    }
}
