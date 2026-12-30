/**
 * Counts the samples of occlusion queries. The passes with their draws have attachments besides those of the target,
 * which add up what comes through every test (shared/occlusion-counters.ts); all other passes are as they were.
 */

import { CI_PROGRAM_QUERY, CI_TYPE, CMD_I32, GLDrawCommandType, type GLCommandStream } from "../../../modules/opengl32/context";
import { BIND_GROUP_COUNTERS } from "../../../modules/opengl32/glsl";
import { noSamples } from "../../../modules/opengl32/queries";
import { OcclusionCounters } from "../shared/occlusion-counters";
import { counterTargetsBeside, OcclusionPlanner, type OcclusionPlan } from "../shared/occlusion-plan";
import type { OpenGLPasses, PassTarget } from "./opengl-passes";
import type { ProgramRenderer } from "./program-renderer";

/** A query counts in the window apart from images, whose pixels are not scaled. */
const intervalOf = (query: number, { bottomUp }: PassTarget): number => query && query * 2 + +!bottomUp;

/** Bytes of one query in a buffer to read back: the samples in images, then those in the window. */
const RESULT_BYTES = 8;

export class OpenGLQueries {
    private readonly counters: OcclusionCounters;
    /** The record behind the last draw that the present pass counts, 0 for a pass that does not count. */
    private end = 0;
    /** The first record that the present pass has not come to. */
    private next = 0;
    /** The interval that counts, 0 for none. */
    private current = 0;
    private readonly spare: GPUBuffer[] = [];
    /** The queries that ended with this batch, and the buffer that gets their samples: null if none of them has any. */
    private batch: { readonly queries: readonly number[]; readonly scale: number; readonly buffer: GPUBuffer | null } | null = null;

    constructor(readonly device: GPUDevice) {
        this.counters = new OcclusionCounters(device, BIND_GROUP_COUNTERS);
    }

    /** The pass for draw `c`, which counts if the draw belongs to a query. */
    begin(passes: OpenGLPasses, target: PassTarget, stream: GLCommandStream, c: number, programs: ProgramRenderer): GPURenderPassEncoder {
        const { i32: I } = stream;
        if (this.end && c >= this.end) passes.end();
        let isMoved = !this.end;
        if (isMoved) {
            if (!I[c * CMD_I32 + CI_PROGRAM_QUERY]) return passes.begin(target);
            this.open(passes, target, stream, c, programs);
        }
        for (; this.next <= c; this.next++) {
            if (I[this.next * CMD_I32 + CI_TYPE] !== GLDrawCommandType.PROGRAM_DRAW) continue;
            const interval = intervalOf(I[this.next * CMD_I32 + CI_PROGRAM_QUERY], target);
            if (interval === this.current) continue;
            // The planner counts the end of the one interval and the beginning of the other.
            if (this.current) this.counters.boundary();
            if (interval) this.counters.boundary();
            this.current = interval;
            isMoved = true;
        }
        const pass = passes.begin(target);
        if (isMoved) this.counters.bindWeights(pass);
        return pass;
    }

    /** Before draws that cannot count. */
    leave(passes: OpenGLPasses): void { if (this.end) passes.end(); }

    private open(passes: OpenGLPasses, target: PassTarget, stream: GLCommandStream, c: number, programs: ProgramRenderer): void {
        const { counters } = this, { renderW, renderH, samples, colors } = target, encoder = passes.open(), { plan, carried, end } = this.plan(target, stream, c, programs);
        // The first output stays free: shaders test its alpha even where there are no colours.
        const location = Math.max(1, colors.length), attachments = counters.open(encoder, plan, renderW, renderH, Math.max(1, samples));
        programs.countInto(plan.targets, location, counters.weightLayout);
        passes.beginWith(target, location, attachments, () => {
            counters.reduce(encoder);
            programs.countInto(0, 0, null);
            this.end = 0;
        });
        this.end = end;
        this.next = c;
        this.current = carried;
    }

    /** Lays out the counting from draw `c` on, as far as one pass can take it. A pass that ends before that leaves the rest to the next one. */
    private plan(target: PassTarget, { i32: I, count }: GLCommandStream, c: number, programs: ProgramRenderer): { plan: OcclusionPlan; carried: number; end: number } {
        const first = intervalOf(I[c * CMD_I32 + CI_PROGRAM_QUERY], target), carried = this.counters.has(first) ? first : 0, { colors, format } = target;
        const planner = new OcclusionPlanner(carried ? [carried] : []);
        planner.setTargets(counterTargetsBeside(colors.length ? colors.map(view => view && format) : [null], this.device.limits));
        let current = carried, end = c + 1;
        for (; c < count; c++) {
            const type = I[c * CMD_I32 + CI_TYPE];
            if (type === GLDrawCommandType.VIEWPORT) continue;
            if (type !== GLDrawCommandType.PROGRAM_DRAW) break;
            const interval = intervalOf(I[c * CMD_I32 + CI_PROGRAM_QUERY], target);
            if (interval !== current) {
                if (interval && planner.isFull()) break;
                if (current) planner.end(current);
                if (interval) planner.begin(interval);
                current = interval;
            }
            if (!interval) continue;
            if (!planner.add(programs.primitivesOf(I, c))) break;
            end = c + 1;
        }
        return { plan: planner.finish(), carried, end };
    }

    /** Copies the samples of the queries that have ended, after the last pass. `scale` is that of the window. */
    resolve(encoder: GPUCommandEncoder, queries: readonly number[], scale: number): void {
        const { results } = this.counters, size = queries.length * RESULT_BYTES;
        let buffer: GPUBuffer | null = null;
        for (let k = 0; k < queries.length * 2; k++) {
            const offset = results.offsetOf(queries[k >> 1] * 2 + (k & 1));
            if (offset === undefined) continue;
            if (!buffer) encoder.clearBuffer(buffer = this.takeBuffer(size), 0, size);
            encoder.copyBufferToBuffer(results.buffer(), offset, buffer, k * 4, 4);
        }
        this.batch = { queries, scale, buffer };
    }

    /** The batch is submitted, or lost: then there is no answer. Answers are pairs: query, samples. */
    submitted(): Promise<Uint32Array<ArrayBuffer>> | null {
        const { batch, counters } = this;
        this.batch = null;
        for (const query of batch?.queries ?? []) {
            counters.retire(query * 2);
            counters.retire(query * 2 + 1);
        }
        counters.close();
        return batch && this.read(batch);
    }

    private async read({ queries, scale, buffer }: NonNullable<OpenGLQueries["batch"]>): Promise<Uint32Array<ArrayBuffer>> {
        const answers = noSamples(queries);
        if (!buffer) return answers;
        try {
            await buffer.mapAsync(GPUMapMode.READ);
        } catch {
            // The device is gone, and with it everything that the draws have left.
            return answers;
        }
        const samples = new Uint32Array(buffer.getMappedRange());
        for (let i = 0; i < queries.length; i++) {
            const inWindow = samples[i * 2 + 1];
            answers[i * 2 + 1] = samples[i * 2] + (inWindow && Math.max(1, Math.round(inWindow / (scale * scale))));
        }
        buffer.unmap();
        this.spare.push(buffer);
        return answers;
    }

    private takeBuffer(size: number): GPUBuffer {
        const at = this.spare.findIndex(buffer => buffer.size >= size);
        if (at >= 0) return this.spare.splice(at, 1)[0];
        return this.device.createBuffer({ label: "OpenGL query results", size: 2 ** Math.ceil(Math.log2(Math.max(256, size))), usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    }

    destroy(): void {
        this.counters.destroy();
        for (const buffer of this.spare) buffer.destroy();
        this.spare.length = 0;
    }
}
