/**
 * How many pipelines the library builds at a time.
 *
 * A driver compiles shaders side by side as long as there are processors for them. But one that keeps
 * them under a lock (NVIDIA's does it when its shader cache on disk is full) only takes longer over
 * each, and a synchronous build then waits for all of those ahead of it. So the width doubles, and stays
 * doubled only if the shaders do not take longer for it.
 */

const LEAST = 2, MOST = 8;
/** Builds to judge a width by. */
const ENOUGH = 24;
/** Below this the browser had the shaders in its cache, and the driver nothing to do. */
const COMPILED_FROM_MS = 8;
/** One after another, twice as many take twice as long. Side by side on busy processors it was up to 1.45 times. */
const LONGER = 1.7;

export class BuildWidth {
    /** The widths that were tried, and the usual time of a shader at each. */
    readonly tried: [width: number, ms: number][] = [];
    private width = LEAST;
    private times: number[] = [];
    private settled: boolean;
    private readonly most: number;

    /** The game's own threads keep two thirds of the processors. */
    constructor(processors: number) {
        this.most = Math.max(LEAST, Math.min(MOST, Math.floor(processors / 3)));
        this.settled = this.most === LEAST;
    }

    get value(): number { return this.width; }

    /**
     * A build took `ms`, in which the driver compiled `shaders` that it did not know. Pipelines differ in
     * how many that are, the later ones need fewer. `width` is what it was when the build started.
     */
    built(ms: number, shaders: number, width: number): void {
        const each = ms / shaders;
        if (this.settled || width !== this.width || shaders === 0 || each < COMPILED_FROM_MS) return;
        if (this.times.push(each) < ENOUGH) return;
        const usual = Math.round(this.times.sort((a, b) => a - b)[ENOUGH >> 1]!), narrower = this.tried.at(-1)?.[1] ?? Infinity;
        this.times = [];
        this.tried.push([width, usual]);
        const tooWide = usual > LONGER * narrower;
        this.settled = tooWide || width === this.most;
        this.width = tooWide ? Math.max(LEAST, width >> 1) : Math.min(this.most, width * 2);
    }
}