/**
 * Pipelines a recorded pass names and the driver has yet to build.
 *
 * Recording a draw needs a pipeline's id and its layout facts; only encoding needs the object. The
 * render worker can stop between two entries it replays, so there a missing pipeline is only noted
 * at the draw. Before the entry that ends the pass the replay asks sideBySide() (through
 * SplitDevice.splitReplayGate), which builds them with createRenderPipelineAsync: most drivers take
 * several shaders in parallel, and the GPU process stays free to deliver the screen and
 * requestAnimationFrame. Pipelines that share their shaders wait for the first of them, after which
 * the driver knows the shaders and builds the others in no time.
 *
 * That decides when and how a pipeline is built, never whether: finish() builds on the spot what
 * is still missing when the pass is encoded.
 */

import { Logger, LogCategory } from "../../../core/logger";

/** A lone build takes up to twice as long on the browser's worker thread as a synchronous one. */
const SIDE_BY_SIDE_FROM = 2;

export interface PipelineBuild {
    readonly device: GPUDevice;
    readonly descriptor: GPURenderPipelineDescriptor;
    /** The text of both shaders, for builds that other pipelines may share it with. */
    readonly shaders?: string;
    /** The same pipeline, built synchronously, with its errors observed. */
    now(): GPURenderPipeline;
}

const emptyStats = () => ({ sideBySide: 0, waits: 0, waitMs: 0, onTheSpot: 0 });

export class PipelineBuilds {
    private readonly missing = new Map<number, PipelineBuild>();
    /** Refused by the driver: finish() builds them again and reports why they cannot be. */
    private readonly refused = new Set<PipelineBuild>();
    stats = emptyStats();

    constructor(private readonly deliver: (id: number, pipeline: GPURenderPipeline) => void) {}

    note(id: number, build: PipelineBuild): void {
        this.missing.set(id, build);
    }

    /** Build what is missing side by side; resolves when all of it has ended. Null when there is
     *  nothing to win by waiting. */
    sideBySide(): Promise<void> | null {
        if (this.missing.size < SIDE_BY_SIDE_FROM) return null;
        const open = [...this.missing].filter(([, build]) => !this.refused.has(build));
        if (open.length < SIDE_BY_SIDE_FROM) return null;
        const started = performance.now();
        this.stats.waits++;
        this.stats.sideBySide += open.length;
        const firstOf = new Map<string, Promise<void>>();
        return Promise.all(open.map(([id, build]) => {
            const { shaders } = build, first = shaders === undefined ? undefined : firstOf.get(shaders);
            const ahead = first ? first.then(() => this.ahead(id, build)) : this.ahead(id, build);
            if (!first && shaders !== undefined) firstOf.set(shaders, ahead);
            return ahead;
        })).then(() => { this.stats.waitMs += performance.now() - started; });
    }

    private async ahead(id: number, build: PipelineBuild): Promise<void> {
        if (this.missing.get(id) !== build) return;
        try {
            const pipeline = await build.device.createRenderPipelineAsync(build.descriptor);
            if (this.missing.get(id) !== build) return;
            this.missing.delete(id);
            this.deliver(id, pipeline);
        } catch {
            this.refused.add(build);
        }
    }

    /** Before encoding: build now whatever is still missing. */
    finish(): void {
        if (this.missing.size === 0) return;
        for (const [id, build] of this.missing) {
            this.stats.onTheSpot++;
            try {
                this.deliver(id, build.now());
            } catch (error) {
                // Its draws are skipped, as those of any pipeline that could not be built.
                Logger.error(LogCategory.D3D9, `[D3D9] pipeline ${id} build failed: ${error}`);
            }
        }
        this.drop();
    }

    /** Forget what is missing: the device is gone, and the ids with it. */
    drop(): void {
        this.missing.clear();
        this.refused.clear();
    }

    resetStats(): void {
        this.stats = emptyStats();
    }
}
