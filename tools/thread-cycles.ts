/**
 * Per-thread CPU per frame from a thread-clock trace (the bench runner's BS_THREAD_CLOCK=1
 * `thread-clock.jsonl`): every thread of the browser, including ones that start mid-run — a
 * split render worker is created at CreateDevice — so a work move between threads is seen
 * as one, not as a saving.
 *
 *   bun tools/thread-cycles.ts <thread-clock.jsonl> [--window 100 1100] [--top 8] [--json]
 *
 * Each line is [presentedFrames, ms, readMs, { "pid/tid": [name, created, kernel100ns,
 * user100ns, cycles] }]. The window is the samples nearest its two frame counts.
 */

import { readFileSync } from "node:fs";

export type ThreadSample = [name: string, created: number, kernel100ns: number, user100ns: number, cycles: number];
export type ThreadClockLine = [frames: number, ms: number, readMs: number, threads: Record<string, ThreadSample>];

export interface ThreadCost {
    id: string;
    name: string;
    cyclesPerFrame: number;
    cpuMsPerFrame: number;
    /** Started inside the window: counted from zero. */
    startedInWindow: boolean;
}

export interface ThreadCyclesReport {
    firstFrame: number;
    lastFrame: number;
    frames: number;
    wallMsPerFrame: number;
    threads: ThreadCost[];
}

function nearest(lines: readonly ThreadClockLine[], frame: number): ThreadClockLine {
    let best = lines[0]!;
    for (const l of lines) if (Math.abs(l[0] - frame) < Math.abs(best[0] - frame)) best = l;
    return best;
}

export function threadCycles(lines: readonly ThreadClockLine[], first = 100, last = 1100): ThreadCyclesReport {
    if (lines.length < 2) throw new Error("thread-clock trace has fewer than two samples");
    const a = nearest(lines, first), b = nearest(lines, last);
    const frames = b[0] - a[0];
    if (frames <= 0) throw new Error(`window ${first}..${last} covers no frames (samples at ${a[0]} and ${b[0]})`);
    const threads: ThreadCost[] = [];
    for (const [id, end] of Object.entries(b[3])) {
        const start = a[3][id];
        const base = start ?? [end[0], end[1], 0, 0, 0];
        threads.push({
            id, name: end[0],
            cyclesPerFrame: (end[4] - base[4]) / frames,
            cpuMsPerFrame: (end[2] - base[2] + end[3] - base[3]) / 1e4 / frames,
            startedInWindow: start === undefined,
        });
    }
    threads.sort((x, y) => y.cyclesPerFrame - x.cyclesPerFrame);
    return { firstFrame: a[0], lastFrame: b[0], frames, wallMsPerFrame: (b[1] - a[1]) / frames, threads };
}

if (import.meta.main) {
    const args = process.argv.slice(2);
    const path = args.find((x) => !x.startsWith("--") && !/^\d+$/.test(x));
    if (!path) throw new Error("usage: bun tools/thread-cycles.ts <thread-clock.jsonl> [--window A B] [--top N] [--json]");
    const w = args.indexOf("--window");
    const first = w >= 0 ? Number(args[w + 1]) : 100, last = w >= 0 ? Number(args[w + 2]) : 1100;
    const t = args.indexOf("--top");
    const top = t >= 0 ? Number(args[t + 1]) : 8;
    const lines = readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as ThreadClockLine);
    const report = threadCycles(lines, first, last);
    if (args.includes("--json")) {
        console.log(JSON.stringify({ ...report, threads: report.threads.slice(0, top) }));
    } else {
        console.log(`frames ${report.firstFrame}..${report.lastFrame} (${report.frames}), wall ${report.wallMsPerFrame.toFixed(2)} ms/frame`);
        for (const th of report.threads.slice(0, top)) {
            console.log(`${(th.cyclesPerFrame / 1e6).toFixed(2).padStart(8)} Mcyc/f ${th.cpuMsPerFrame.toFixed(2).padStart(7)} ms/f  ${th.name} ${th.id}${th.startedInWindow ? " (started in window)" : ""}`);
        }
    }
}
