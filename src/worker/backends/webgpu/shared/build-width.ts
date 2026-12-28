/**
 * How many pipelines the library builds at a time.
 *
 * A driver compiles shaders side by side as long as there are processors for them. But one that keeps
 * them under a lock (NVIDIA's does it when its shader cache on disk is full) only takes longer over
 * each, and a synchronous build then waits for all of those ahead of it. So the width doubles, and stays
 * doubled only if the builds do not take longer for it.
 */

const LEAST = 2, MOST = 8;
/** Builds to judge a width by. */
const ENOUGH = 12;
/** Below this the browser had the shaders in its cache, and the driver nothing to do. */
const COMPILED_FROM_MS = 15;
/** One after another, twice as many take twice as long. */
const LONGER = 1.5;

export class BuildWidth {
    private width = LEAST;
    private times: number[] = [];
    private narrower = 0;
    private settled: boolean;
    private readonly most: number;

    /** The game's own threads keep two thirds of the processors. */
    constructor(processors: number) {
        this.most = Math.max(LEAST, Math.min(MOST, Math.floor(processors / 3)));
        this.settled = this.most === LEAST;
    }

    get value(): number { return this.width; }

    /** A build took `ms`; `width` is what it was when the build started. */
    built(ms: number, width: number): void {
        if (this.settled || width !== this.width || ms < COMPILED_FROM_MS) return;
        if (this.times.push(ms) < ENOUGH) return;
        const usual = this.times.sort((a, b) => a - b)[ENOUGH >> 1]!;
        this.times = [];
        if (this.narrower > 0 && usual > LONGER * this.narrower) {
            this.width = Math.max(LEAST, this.width >> 1);
            this.settled = true;
            return;
        }
        this.narrower = usual;
        this.settled = this.width === this.most;
        this.width = Math.min(this.most, this.width * 2);
    }
}