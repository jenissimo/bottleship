/** Sample counts for D3D9 occlusion queries: every query draw adds one to its bit field of the
 *  counter attachments after the discard, depth and stencil tests, and one compute pass adds the
 *  fields to the totals of the intervals they belong to (occlusion-plan.ts lays the fields out). */

import { MAX_COUNTER_FIELDS, MAX_COUNTER_TARGETS, MAX_FIELD_LINKS, type OcclusionPlan } from "./occlusion-plan";

/** Bind group of a counting pipeline that holds the weights of the current draw. */
export const COUNTER_WEIGHTS_GROUP = 1;

/** The D3D9 fragment shader `wgsl` with `targets` counter outputs from `location` on. */
export function countingFragment(wgsl: string, location: number, targets = 1): string {
    const entry = /@fragment\s+fn fs_main\((\w+):\s*(\w+)\)\s*->\s*(?:@location\(0\)\s*)?(\w+(?:<[^>]+>)?)\s*\{/;
    const match = entry.exec(wgsl);
    if (!match) throw new Error("Unrecognized D3D9 fragment entry point");
    const [, argument, inputType, outputType] = match;
    let fields: string, assignments: string;
    if (outputType === "vec4<f32>") {
        fields = "@location(0) color: vec4<f32>,";
        assignments = "out.color = value;";
    } else {
        const body = new RegExp("struct " + outputType + "\\s*\\{([^}]+)\\}").exec(wgsl)?.[1];
        if (!body) throw new Error("Missing D3D9 fragment output structure");
        fields = body;
        const names = [...body.matchAll(/(?:@\w+\([^)]*\)\s*)+(\w+)\s*:/g)].map(m => m[1]);
        if (!names.length) throw new Error("Empty D3D9 fragment output structure");
        assignments = names.map(name => `out.${name} = value.${name};`).join("\n");
    }
    const counters = Array.from({ length: targets }, (_, t) => t);
    const original = wgsl.replace(entry, `fn d3d9_query_fragment(${argument}: ${inputType}) -> ${outputType} {`);
    return original + `
@group(${COUNTER_WEIGHTS_GROUP}) @binding(0) var<uniform> d3d9QueryWeights: vec4<f32>;
struct D3D9CountOutput {
${fields}
${counters.map(t => `@location(${location + t}) querySamples${t}: f32,`).join("\n")}
}
@fragment fn fs_main(${argument}: ${inputType}) -> D3D9CountOutput {
let value = d3d9_query_fragment(${argument});
var out: D3D9CountOutput;
${assignments}
${counters.map(t => `out.querySamples${t} = d3d9QueryWeights[${t}];`).join("\n")}
return out;
}`;
}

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

interface CountingPass {
    plan: OcclusionPlan;
    views: GPUTextureView[];
    width: number;
    height: number;
    sampleCount: number;
    /** BEGINs and ENDs so far: the weights the next draws read. */
    step: number;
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
    private readonly params: GPUBuffer;
    private readonly paramWords = new Uint32Array(PARAMS_WORDS);
    private weightBuffer: GPUBuffer | null = null;
    private weightWords = new Float32Array(0);
    private weightGroup: GPUBindGroup | null = null;
    /** Weights groups of pipelines with an implicit layout, which no other group fits, by step. */
    private ownWeightGroups = new WeakMap<GPURenderPipeline, GPUBindGroup[]>();
    private readonly weightLayout: GPUBindGroupLayout;
    private pass: CountingPass | null = null;

    constructor(private readonly device: GPUDevice) {
        this.totals = device.createBuffer({
            label: "D3D9 occlusion totals", size: TOTAL_SLOTS * TOTAL_BYTES,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
        });
        this.params = device.createBuffer({
            label: "D3D9 occlusion fields", size: PARAMS_WORDS * 4,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        this.weightLayout = device.createBindGroupLayout({
            entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform", hasDynamicOffset: true } }],
        });
    }

    /** The layout of a counting pipeline over the guest pipeline's own group. */
    pipelineLayout(guest: GPUBindGroupLayout): GPUPipelineLayout {
        return this.device.createPipelineLayout({ bindGroupLayouts: [guest, this.weightLayout] });
    }

    private takeSlot(id: number): number {
        const held = this.slots.get(id);
        if (held !== undefined) return held;
        const slot = this.slotUsed.indexOf(0);
        if (slot < 0) throw new Error("D3D9 occlusion totals are exhausted");
        this.slotUsed[slot] = 1;
        this.slots.set(id, slot);
        return slot;
    }

    /** Open a counted pass: zeroes the totals of the intervals that begin in it (encoded before
     *  the render pass) and returns the attachments it needs. */
    open(encoder: GPUCommandEncoder, plan: OcclusionPlan, width: number, height: number, sampleCount: number): GPURenderPassColorAttachment[] {
        const fresh: number[] = [];
        for (const { id, carried } of plan.intervals) {
            const running = carried && this.slots.has(id);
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
        this.ensureWeights(plan.steps + 1);
        const used = (plan.steps * WEIGHTS_STRIDE) / 4 + MAX_COUNTER_TARGETS;
        this.weightWords.fill(0, 0, used);
        for (const field of plan.fields) this.weightWords[(field.step * WEIGHTS_STRIDE) / 4 + field.target] = 2 ** field.shift;
        if (plan.targets > 0) this.device.queue.writeBuffer(this.weightBuffer!, 0, this.weightWords, 0, used);
        const views = this.views.slice(0, plan.targets);
        this.pass = { plan, views, width, height, sampleCount, step: 0 };
        return views.map((view) => ({ view, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } }));
    }

    /** BEGIN or END of an interval: the draws after it have a field of their own. */
    boundary(): void {
        this.pass!.step++;
    }

    /** Give the next draws, made with counting pipeline `pipeline`, their weights. */
    bind(renderPass: GPURenderPassEncoder, pipeline: GPURenderPipeline, implicitLayout: boolean): void {
        const step = this.pass!.step;
        if (!implicitLayout) {
            this.weightGroup ??= this.device.createBindGroup({
                layout: this.weightLayout,
                entries: [{ binding: 0, resource: { buffer: this.weightBuffer!, size: MAX_COUNTER_TARGETS * 4 } }],
            });
            renderPass.setBindGroup(COUNTER_WEIGHTS_GROUP, this.weightGroup, [step * WEIGHTS_STRIDE]);
            return;
        }
        let groups = this.ownWeightGroups.get(pipeline);
        if (!groups) this.ownWeightGroups.set(pipeline, groups = []);
        renderPass.setBindGroup(COUNTER_WEIGHTS_GROUP, groups[step] ??= this.device.createBindGroup({
            layout: pipeline.getBindGroupLayout(COUNTER_WEIGHTS_GROUP),
            entries: [{ binding: 0, resource: { buffer: this.weightBuffer!, offset: step * WEIGHTS_STRIDE, size: MAX_COUNTER_TARGETS * 4 } }],
        }));
    }

    /** After the render pass: add the attachments to the totals. */
    reduce(encoder: GPUCommandEncoder): void {
        const { plan, views, width, height, sampleCount } = this.pass!;
        if (plan.targets === 0) return;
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
        this.device.queue.writeBuffer(this.params, 0, words, 0, LINK_WORDS + links * 4);
        const pipeline = this.reduction(sampleCount, plan.targets);
        const compute = encoder.beginComputePass();
        compute.setPipeline(pipeline);
        compute.setBindGroup(0, this.device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: this.totals } },
                { binding: 1, resource: { buffer: this.params } },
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

    /** The pass is submitted: the totals of the intervals that ended in it are copied. A later
     *  owner of a slot zeroes it in a later submission. */
    close(): void {
        for (const { id, ended } of this.pass?.plan.intervals ?? []) if (ended) this.retire(id);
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
                label: "D3D9 occlusion counter", size: [width, height], format: "r32float", sampleCount,
                usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
            });
            this.textures.push(texture);
            this.views.push(texture.createView());
        }
    }

    /** Earlier uses are all in submitted command buffers: destroy() waits for them. */
    private dropTextures(): void {
        for (const texture of this.textures) texture.destroy();
        this.textures = [];
        this.views = [];
    }

    private ensureWeights(steps: number): void {
        if (this.weightBuffer && this.weightWords.length >= steps * WEIGHTS_STRIDE / 4) return;
        const size = 2 ** Math.ceil(Math.log2(Math.max(steps, 64))) * WEIGHTS_STRIDE;
        this.weightBuffer?.destroy();
        this.weightBuffer = this.device.createBuffer({
            label: "D3D9 occlusion weights", size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        this.weightWords = new Float32Array(size / 4);
        this.weightGroup = null;
        this.ownWeightGroups = new WeakMap();
    }

    destroy(): void {
        this.dropTextures();
        this.totals.destroy();
        this.params.destroy();
        this.weightBuffer?.destroy();
        this.weightBuffer = null;
        this.weightWords = new Float32Array(0);
        this.slots.clear();
        this.slotUsed.fill(0);
        this.pass = null;
    }
}
