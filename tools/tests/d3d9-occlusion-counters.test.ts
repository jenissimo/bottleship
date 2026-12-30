/** D3D9 occlusion counts: many query intervals share one render pass, each in a bit field of the
 *  counter attachments. The fields have to hold every count exactly, whatever the overdraw. */

import { describe, expect, test } from "bun:test";
import { countingFragment, COUNTER_WEIGHTS_GROUP } from "../../src/worker/backends/webgpu/d3d9/counting-fragment";
import { counterReduction, OcclusionCounters } from "../../src/worker/backends/webgpu/shared/occlusion-counters";
import {
    counterTargetsBeside, MAX_FRAME_INTERVALS, OcclusionPlanner, type OcclusionPlan,
} from "../../src/worker/backends/webgpu/shared/occlusion-plan";
import { probeOfflineWgslValidator, validateWgslOffline } from "../d3d9-parity/wgsl-validator";
import { useProcessTestTimeout } from "./helpers/process-test-timeout";
import { useWebGpuFlags } from "./helpers/scoped-globals";

useProcessTestTimeout();
useWebGpuFlags("GPUTextureUsage", "GPUBufferUsage", "GPUShaderStage");

const validator = probeOfflineWgslValidator();
const MRT = "struct PsInput { @builtin(position) position: vec4<f32>, } struct PsOutput { @location(0) color0: vec4<f32>, @location(2) color2: vec4<f32>, @builtin(frag_depth) depth: f32, } @fragment fn fs_main(in: PsInput) -> PsOutput { var out: PsOutput; out.color0 = vec4<f32>(1.0); out.color2 = vec4<f32>(1.0); out.depth = in.position.z; return out; }";

describe("the counting shaders", () => {
    test.skipIf(!validator.available)("fragments and reductions validate as WGSL", () => {
        const sources = [1, 4].flatMap((targets) => [
            countingFragment(MRT, 3, targets), ...[1, 4].map((samples) => counterReduction(samples, targets)),
        ]);
        for (const source of sources) {
            const result = validateWgslOffline(source, validator);
            expect(result.status, JSON.stringify(result)).toBe("passed");
        }
    });

    test("a counting fragment keeps discard and the guest's color result", () => {
        const source = "@fragment fn fs_main(in: PsInput) -> @location(0) vec4<f32> { if(in.color.a<0.5){discard;} return in.color; }";
        const result = countingFragment(source, 1);
        expect(result).toContain("if(in.color.a<0.5){discard;}");
        expect(result).toContain("out.color = value;");
        expect(result).toContain("@location(1) querySamples0: f32");
        expect(result).toContain("let value = d3d9_query_fragment(in);");
        expect(result.match(/@fragment/g)).toHaveLength(1);
    });

    test("a counting fragment keeps MRT outputs and explicit depth", () => {
        const result = countingFragment(MRT, 3, 2);
        expect(result).toContain("out.color0 = value.color0;");
        expect(result).toContain("out.color2 = value.color2;");
        expect(result).toContain("out.depth = value.depth;");
        expect(result).toContain("@builtin(frag_depth) depth: f32");
        expect(result).toContain("@location(3) querySamples0: f32");
        expect(result).toContain("@location(4) querySamples1: f32");
    });
});

interface Draw { step: number; primitives: number }

/** One texel under the worst overdraw: every primitive covers it. */
function countsOfTexel(plan: OcclusionPlan, draws: readonly Draw[]): Map<number, number> {
    const texels = new Float32Array(4);
    for (const draw of draws) {
        const field = plan.fields.find((f) => f.step === draw.step)!;
        for (let p = 0; p < draw.primitives; p++) texels[field.target]! += 2 ** field.shift;
    }
    const sums = plan.fields.map((f) => (texels[f.target]! >>> f.shift) & (2 ** f.bits - 1));
    return new Map(plan.intervals.map(({ id }) =>
        [id, plan.fields.reduce((sum, f, i) => f.ids.includes(id) ? sum + sums[i]! : sum, 0)]));
}

describe("the plan of a frame", () => {
    /** Records `draws`, each inside its own set of intervals, and returns the frames it took. */
    function record(targets: number, script: ReadonlyArray<["begin" | "end", number] | ["draw", number]>) {
        const frames: Array<{ plan: OcclusionPlan; draws: Draw[] }> = [];
        let planner = new OcclusionPlanner();
        let draws: Draw[] = [];
        let step = 0;
        planner.setTargets(targets);
        const submit = (): void => {
            frames.push({ plan: planner.finish(), draws });
            planner = new OcclusionPlanner(planner.openIds());
            planner.setTargets(targets);
            draws = [];
            step = 0;
        };
        for (const [op, arg] of script) {
            if (op === "begin") { planner.begin(arg); step++; }
            else if (op === "end") { planner.end(arg); step++; }
            else {
                if (!planner.add(arg)) {
                    submit();
                    expect(planner.add(arg)).toBe(true);
                }
                draws.push({ step, primitives: arg });
            }
        }
        submit();
        return frames;
    }

    test("a visibility pass of 290 boxes takes a few passes, each count exact", () => {
        const script = Array.from({ length: 290 }, (_, i) => i + 1)
            .flatMap((id) => [["begin", id], ["draw", 12], ["end", id]] as Array<["begin" | "end" | "draw", number]>);
        const frames = record(4, script);
        expect(frames.length).toBe(13); // 24 fields of 4 bits in each pass
        const counts = new Map(frames.flatMap(({ plan, draws }) => [...countsOfTexel(plan, draws)]));
        expect(counts.size).toBe(290);
        for (const count of counts.values()) expect(count).toBe(12);
    });

    test("nested, repeated and split intervals add up to what each of them drew", () => {
        let seed = 7;
        const random = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
        for (let round = 0; round < 40; round++) {
            const script: Array<["begin" | "end" | "draw", number]> = [];
            const open = new Set<number>();
            const drawn = new Map<number, number>();
            let next = 1;
            for (let step = 0; step < 120; step++) {
                const op = random(4);
                if (op === 0 && open.size < 30) { open.add(next); drawn.set(next, 0); script.push(["begin", next++]); }
                else if (op === 1 && open.size > 0) {
                    const id = [...open][random(open.size)]!;
                    open.delete(id);
                    script.push(["end", id]);
                } else if (open.size > 0) {
                    const primitives = random(3) === 0 ? 1 + random(900) : 1 + random(12);
                    for (const id of open) drawn.set(id, drawn.get(id)! + primitives);
                    script.push(["draw", primitives]);
                }
            }
            for (const targets of [1, 4]) {
                const counts = new Map<number, number>();
                for (const { plan, draws } of record(targets, script)) {
                    for (const f of plan.fields) expect(f.target).toBeWithin(0, plan.targets);
                    for (const [id, count] of countsOfTexel(plan, draws)) counts.set(id, (counts.get(id) ?? 0) + count);
                }
                expect(counts).toEqual(drawn);
            }
        }
    });

    test("an interval without a draw needs no attachment, a small one needs one", () => {
        const empty = new OcclusionPlanner();
        empty.begin(1);
        empty.end(1);
        expect(empty.finish()).toMatchObject({ targets: 0, fields: [], intervals: [{ id: 1, ended: true, drawn: false }] });
        const small = new OcclusionPlanner();
        small.setTargets(4);
        small.begin(1);
        small.add(2);
        expect(small.finish()).toMatchObject({
            targets: 1, fields: [{ target: 0, shift: 0, bits: 2, ids: [1] }], intervals: [{ id: 1, ended: false, drawn: true }],
        });
    });

    test("a second BEGIN restarts an interval carried from the frame before", () => {
        const planner = new OcclusionPlanner([1]);
        planner.begin(1);
        expect(planner.finish().intervals).toMatchObject([{ id: 1, carried: false }]);
    });

    test("intervals around the same draws share one field, however many they are", () => {
        const planner = new OcclusionPlanner();
        for (let id = 1; id <= 400; id++) planner.begin(id);
        expect(planner.add(2 ** 25)).toBe(true);
        expect(planner.add(1)).toBe(true);
        const { fields } = planner.finish();
        expect(fields).toHaveLength(1);
        expect(fields[0]).toMatchObject({ bits: 24, step: 400 });
        expect(fields[0]!.ids).toHaveLength(400);
    });

    test("a frame has a bounded number of intervals", () => {
        const planner = new OcclusionPlanner();
        for (let id = 0; id < MAX_FRAME_INTERVALS; id++) {
            expect(planner.isFull()).toBe(false);
            planner.begin(id + 1);
        }
        expect(planner.isFull()).toBe(true);
    });

    test("the counters stay inside the attachment limits", () => {
        expect(counterTargetsBeside(["bgra8unorm"], undefined)).toBe(4);
        expect(counterTargetsBeside(["rgba16float", "rgba16float"], undefined)).toBe(4);
        expect(counterTargetsBeside(["rgba16float", "rgba16float", "r32float"], undefined)).toBe(3);
        expect(counterTargetsBeside(["rgba16float", "rgba16float", "rgba16float"], undefined)).toBe(2);
        expect(counterTargetsBeside(["rgba32float"], undefined)).toBe(4);
        expect(counterTargetsBeside(["rgba32float", "rgba32float"], undefined)).toBe(1);
        expect(counterTargetsBeside(["r8unorm", null, null, null, "r8unorm"], undefined)).toBe(3);
        expect(counterTargetsBeside(["rgba32float", "rgba32float"], { maxColorAttachmentBytesPerSample: 128 })).toBe(4);
    });
});

describe("the counters of a pass", () => {
    function setup() {
        const writes: Array<{ label: string; bytes: ArrayBuffer }> = [];
        const cleared: Array<[number, number]> = [];
        const dispatches: Array<[number, number]> = [];
        const destroyed: number[] = [];
        const device = {
            queue: {
                writeBuffer: (buffer: { label: string }, _at: number, data: Float32Array | Uint32Array, from: number, length: number) => {
                    writes.push({ label: buffer.label, bytes: data.slice(from, from + length).buffer as ArrayBuffer });
                },
            },
            createBuffer: (d: object) => ({ ...d, destroy() {} }),
            createTexture: (d: { size: number[]; sampleCount: number }) => ({
                width: d.size[0], height: d.size[1], sampleCount: d.sampleCount, createView: () => ({}), destroy() { destroyed.push(d.size[0]!); },
            }),
            createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createShaderModule: () => ({}),
            createBindGroup: (d: object) => d, createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
        };
        const encoder = {
            clearBuffer: (_b: unknown, at: number, bytes: number) => { cleared.push([at, bytes]); },
            beginComputePass: () => ({
                setPipeline() {}, setBindGroup() {}, end() {}, dispatchWorkgroups: (x: number, y: number) => { dispatches.push([x, y]); },
            }),
        };
        return { counters: new OcclusionCounters(device as never, COUNTER_WEIGHTS_GROUP), destroyed, encoder: encoder as never, writes, cleared, dispatches };
    }

    test("one reduction serves every interval, and each draw reads the weights of its own", () => {
        const s = setup();
        const planner = new OcclusionPlanner();
        const offsets: number[] = [];
        const renderPass = { setBindGroup: (_g: number, _b: unknown, o: number[]) => { offsets.push(o[0]!); } } as never;
        for (const id of [10, 20]) {
            planner.begin(id);
            planner.add(12);
            planner.end(id);
        }
        const attachments = s.counters.open(s.encoder, planner.finish(), 64, 32, 1);
        expect(attachments).toHaveLength(1);
        for (let i = 0; i < 2; i++) {
            s.counters.boundary();
            s.counters.bind(renderPass, {} as never, false);
            s.counters.boundary();
        }
        s.counters.reduce(s.encoder);
        expect(s.cleared).toEqual([[0, 16]]);
        expect(s.dispatches).toEqual([[8, 4]]);
        const weights = new Float32Array(s.writes.find((w) => w.label === "occlusion weights")!.bytes);
        expect(offsets.map((o) => weights[o / 4])).toEqual([1, 16]);
        const fields = new Uint32Array(s.writes.find((w) => w.label === "occlusion fields")!.bytes);
        expect([...fields.slice(0, 20)]).toEqual([0, 0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 0, 15, 0, 0, 4, 15, 0, 0]);
        expect([...fields.slice(-8)]).toEqual([0, 0, 0, 0, 1, 1, 0, 0]);
        expect([10, 20].map((id) => s.counters.results.offsetOf(id))).toEqual([0, 8]);
        s.counters.close();
        expect(s.counters.results.offsetOf(10)).toBeUndefined();
    });

    test("an interval split over two passes keeps its total; the next owner of the slot starts at zero", () => {
        const s = setup();
        const first = new OcclusionPlanner();
        first.begin(10);
        first.add(3);
        s.counters.open(s.encoder, first.finish(), 8, 8, 1);
        s.counters.reduce(s.encoder);
        s.counters.close();
        const second = new OcclusionPlanner(first.openIds());
        second.add(3);
        second.end(10);
        s.cleared.length = 0;
        s.counters.open(s.encoder, second.finish(), 8, 8, 1);
        expect(s.cleared).toEqual([]);
        expect(s.counters.results.offsetOf(10)).toBe(0);
        s.counters.reduce(s.encoder);
        s.counters.close();
        const third = new OcclusionPlanner();
        third.begin(20);
        third.end(20);
        s.counters.open(s.encoder, third.finish(), 8, 8, 1);
        expect(s.cleared).toEqual([[0, 8]]);
    });

    test("two passes of one submission: each has its own weights, and the attachments of the first stay until both are submitted", () => {
        const s = setup();
        const groups: unknown[] = [];
        const renderPass = { setBindGroup: (_g: number, group: unknown) => { groups.push(group); } } as never;
        for (const [id, size] of [[10, 8], [20, 16]] as const) {
            const planner = new OcclusionPlanner();
            planner.begin(id);
            planner.add(1);
            planner.end(id);
            s.counters.open(s.encoder, planner.finish(), size, size, 1);
            s.counters.boundary();
            s.counters.bindWeights(renderPass);
            s.counters.reduce(s.encoder);
        }
        const buffers = (groups as { entries: { resource: { buffer: unknown } }[] }[]).map(({ entries }) => entries[0]!.resource.buffer);
        expect(buffers[0]).not.toBe(buffers[1]);
        expect(s.destroyed).toEqual([]);
        expect([10, 20].map(id => s.counters.results.offsetOf(id))).toEqual([0, 8]);
        s.counters.close();
        expect(s.destroyed).toEqual([8]);
        expect([10, 20].map(id => s.counters.has(id))).toEqual([false, false]);
    });
});
