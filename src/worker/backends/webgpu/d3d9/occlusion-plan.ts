/**
 * Where the draws of one frame count their samples for the occlusion queries around them.
 *
 * WebGPU's own occlusion query is a predicate, so a D3D9 count comes from additive r32float
 * attachments. One texel adds COUNTER_BITS bits exactly, and draws add at most one per primitive
 * to a sample, so they need a field of only as many bits as their primitive count has: a pass of
 * hundreds of queries takes a few render passes. A field belongs to the draws between two BEGINs
 * or ENDs, and an interval is the sum of the fields inside it, so nesting costs no bits.
 */

/** The integers a 32-bit float adds without rounding. */
export const COUNTER_BITS = 24;
export const MAX_COUNTER_TARGETS = 4;
/** No plan has more fields: each is at least one bit wide. */
export const MAX_COUNTER_FIELDS = COUNTER_BITS * MAX_COUNTER_TARGETS;
/** Intervals of one frame, those that draw nothing included. */
export const MAX_FRAME_INTERVALS = 1024;
/** (field, interval) pairs of one frame: a single field may be inside every open interval. */
export const MAX_FIELD_LINKS = MAX_FRAME_INTERVALS;

export interface OcclusionField {
    /** The counter attachment and the field's lowest bit in it. */
    readonly target: number;
    readonly shift: number;
    readonly bits: number;
    /** BEGINs and ENDs the frame records before the field's draws. */
    readonly step: number;
    /** The intervals its samples belong to. */
    readonly ids: readonly number[];
}

export interface OcclusionInterval {
    readonly id: number;
    /** BEGIN is in an earlier frame, so its total is already running. */
    readonly carried: boolean;
    /** END is in this frame. */
    readonly ended: boolean;
    /** It has draws in this frame. */
    readonly drawn: boolean;
}

export interface OcclusionPlan {
    /** Counter attachments the pass needs. */
    readonly targets: number;
    /** BEGINs and ENDs recorded in the frame. */
    readonly steps: number;
    /** By attachment. */
    readonly fields: readonly OcclusionField[];
    readonly intervals: readonly OcclusionInterval[];
}

function fieldBits(primitives: number): number {
    return primitives >= 2 ** COUNTER_BITS ? COUNTER_BITS : 32 - Math.clz32(primitives);
}

interface Run {
    primitives: number;
    step: number;
    ids: number[];
}

/** Collects the intervals of the frame being recorded and says when it has to be submitted. */
export class OcclusionPlanner {
    private readonly intervals: Array<{ id: number; carried: boolean; ended: boolean; drawn: boolean }> = [];
    private readonly runs: Run[] = [];
    /** The run the next draw continues; null after a BEGIN or an END. */
    private run: Run | null = null;
    private links = 0;
    private steps = 0;
    private targets = 1;
    private readonly used = new Uint8Array(MAX_COUNTER_TARGETS);

    /** `carried`: intervals left open by the frame before. */
    constructor(carried: readonly number[] = []) {
        for (const id of carried) this.intervals.push({ id, carried: true, ended: false, drawn: false });
    }

    has(id: number): boolean {
        return this.intervals.some((i) => i.id === id);
    }

    isFull(): boolean {
        return this.intervals.length >= MAX_FRAME_INTERVALS;
    }

    openIds(): number[] {
        return this.intervals.filter((i) => !i.ended).map((i) => i.id);
    }

    hasOpen(): boolean {
        for (const i of this.intervals) if (!i.ended) return true;
        return false;
    }

    /** Nothing is counted yet, so the pass may still get another number of attachments. */
    isEmpty(): boolean {
        return this.runs.length === 0;
    }

    setTargets(targets: number): void {
        this.targets = Math.max(1, Math.min(MAX_COUNTER_TARGETS, targets));
    }

    /** A second BEGIN restarts an interval still open from the frame before. */
    begin(id: number): void {
        const open = this.intervals.findIndex((i) => i.id === id);
        if (open >= 0) this.intervals.splice(open, 1);
        this.intervals.push({ id, carried: false, ended: false, drawn: false });
        this.steps++;
        this.run = null;
    }

    end(id: number): void {
        for (const i of this.intervals) if (i.id === id) i.ended = true;
        this.steps++;
        this.run = null;
    }

    /** Count a draw in every open interval. False, with nothing counted, when the fields would
     *  outgrow the attachments: the frame has to go out first. An empty frame takes any draw. */
    add(primitives: number): boolean {
        if (primitives <= 0) return true;
        const run = this.run ?? { primitives: 0, step: this.steps, ids: this.openIds() };
        if (!this.isEmpty() && !this.fits(run, primitives)) return false;
        run.primitives += primitives;
        if (this.run === null) {
            this.run = run;
            this.runs.push(run);
            this.links += run.ids.length;
            for (const i of this.intervals) if (!i.ended) i.drawn = true;
        }
        return true;
    }

    private place(bits: number): number {
        for (let t = 0; t < this.targets; t++) {
            if (this.used[t]! + bits <= COUNTER_BITS) {
                this.used[t]! += bits;
                return t;
            }
        }
        return -1;
    }

    private fits(run: Run, primitives: number): boolean {
        this.used.fill(0);
        for (const r of this.runs) if (r !== run && this.place(fieldBits(r.primitives)) < 0) return false;
        if (this.run === null && this.links + run.ids.length > MAX_FIELD_LINKS) return false;
        return this.place(fieldBits(run.primitives + primitives)) >= 0;
    }

    finish(): OcclusionPlan {
        this.used.fill(0);
        const fields = this.runs.map(({ primitives, step, ids }): OcclusionField => {
            const bits = fieldBits(primitives);
            const target = this.place(bits);
            return { target, shift: this.used[target]! - bits, bits, step, ids };
        }).sort((a, b) => a.target - b.target);
        const last = fields.at(-1);
        return {
            // One or all: a pipeline has a counting variant per attachment count.
            targets: !last ? 0 : last.target === 0 ? 1 : this.targets,
            steps: this.steps, fields, intervals: this.intervals,
        };
    }
}

/** Bytes one sample of a color attachment takes from maxColorAttachmentBytesPerSample, and its
 *  alignment there (WebGPU: "render target pixel byte cost"). */
function attachmentCost(format: GPUTextureFormat): [cost: number, align: number] {
    switch (format) {
        case "r8unorm": return [1, 1];
        case "rg8unorm": return [2, 1];
        case "rgba8unorm": case "rgba8unorm-srgb": case "bgra8unorm": case "bgra8unorm-srgb": return [8, 1];
        case "r16float": return [2, 2];
        case "rg16float": return [4, 2];
        case "rgba16float": return [8, 2];
        case "r32float": return [4, 4];
        case "rg32float": case "rgb10a2unorm": case "rg11b10ufloat": return [8, 4];
        default: return [16, 4];
    }
}

/** How many counter attachments fit into a pass beside the guest's color targets. */
export function counterTargetsBeside(
    formats: readonly (GPUTextureFormat | null)[],
    limits: { maxColorAttachments?: number; maxColorAttachmentBytesPerSample?: number } | undefined,
): number {
    let bytes = 0;
    for (const format of formats) {
        if (format === null) continue;
        const [cost, align] = attachmentCost(format);
        bytes = Math.ceil(bytes / align) * align + cost;
    }
    const room = Math.floor(((limits?.maxColorAttachmentBytesPerSample ?? 32) - Math.ceil(bytes / 4) * 4) / 4);
    return Math.max(1, Math.min(MAX_COUNTER_TARGETS, room, (limits?.maxColorAttachments ?? 8) - formats.length));
}
