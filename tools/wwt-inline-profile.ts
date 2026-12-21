/** bun tools/wwt-inline-profile.ts worker.cpuprofile stats.json [--from 0.5 --to 1]
 *  stats.json is the wwtJitStats result from the profiled load. Redirect stdout
 *  to a JSON file for __wwtPeInlineProfile on a separate, freshly loaded run.
 */
import { parseArgs } from "node:util";

interface PeImage { name: string; base: number; end: number; digest: string }
interface CpuProfile {
    nodes: { id: number; children?: number[]; callFrame: { url: string; functionName: string } }[];
    samples: number[];
    timeDeltas: number[];
}

export function buildInlineProfile(profile: CpuProfile, stats: { peImages: PeImage[] },
    { from = 0, to = 1 }: { from?: number; to?: number } = {}) {
    if (!(0 <= from && from < to && to <= 1)) throw new Error("Require 0 <= from < to <= 1");
    if (!Array.isArray(stats.peImages) || !stats.peImages.length) throw new Error("Missing peImages in wwtJitStats");
    const ranges = [...stats.peImages].sort((a, b) => a.base - b.base);
    for (const [i, image] of ranges.entries()) {
        const { base, end, digest } = image;
        if (!Number.isSafeInteger(base) || !Number.isSafeInteger(end) || base < 0 || end <= base ||
            end > 2 ** 32 || typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest) ||
            (i > 0 && ranges[i - 1].end > base)) throw new Error("Invalid or overlapping PE images");
    }

    const { nodes, samples, timeDeltas } = profile;
    if (!Array.isArray(samples) || samples.length < 2 || samples.length !== timeDeltas?.length ||
        !timeDeltas.every(Number.isSafeInteger)) throw new Error("Expected aligned V8 samples and timeDeltas");
    const parents = new Map<number, number>();
    const frames = new Map<number, { image: PeImage; rva: number }>();
    for (const { id, children, callFrame } of nodes) {
        for (const child of children ?? []) {
            if (parents.has(child)) throw new Error("Ambiguous CPU profile parent");
            parents.set(child, id);
        }
        if (!callFrame.url.startsWith("wasm:")) continue;
        const hex = /(?:x86_|@)([0-9a-fA-F]{6,8})$/.exec(callFrame.functionName)?.[1];
        if (!hex) continue;
        const pc = parseInt(hex, 16);
        const image = ranges.find(r => r.base <= pc && pc < r.end);
        if (image) frames.set(id, { image, rva: pc - image.base });
    }

    // The first delta precedes the first sample. Keep all worker samples in the
    // denominator, including JS and idle time. V8 can report small negative deltas.
    const duration = timeDeltas.slice(1).reduce((sum, dt) => sum + dt, 0);
    if (!Number.isSafeInteger(duration) || duration <= 0) throw new Error("Invalid CPU profile duration");
    const start = duration * from, end = duration * to;
    const clip = (t: number) => Math.min(end, Math.max(start, t));
    type Edge = { caller: number; callee: number; weight: number };
    const byDigest = new Map<string, Map<string, Edge>>();
    let time = 0;
    for (let i = 1; i < samples.length; i++) {
        const before = time;
        time += timeDeltas[i];
        if (!Number.isSafeInteger(time)) throw new Error("Invalid CPU profile timestamp");
        const weight = clip(time) - clip(before);
        if (!weight) continue;
        const parent = parents.get(samples[i]);
        const caller = parent === undefined ? undefined : frames.get(parent);
        const callee = frames.get(samples[i]);
        if (!caller || !callee || caller.image !== callee.image || caller.rva === callee.rva) continue;
        const digest = caller.image.digest;
        let edges = byDigest.get(digest);
        if (!edges) byDigest.set(digest, edges = new Map());
        const key = caller.rva + ":" + callee.rva;
        const edge = edges.get(key);
        if (edge) edge.weight += weight;
        else edges.set(key, { caller: caller.rva, callee: callee.rva, weight });
    }

    const images: Record<string, [number, number][]> = {};
    for (const digest of [...byDigest.keys()].sort()) {
        const ranked = [...byDigest.get(digest)!.values()]
            .filter(e => e.weight * 2500 >= end - start)
            .sort((a, b) => b.weight - a.weight || a.caller - b.caller || a.callee - b.callee);
        if (ranked.length) images[digest] = ranked.slice(0, 512).map(e => [e.caller, e.callee]);
    }
    return { version: 1 as const, images };
}

if (import.meta.main) {
    const { values, positionals } = parseArgs({
        args: Bun.argv.slice(2), allowPositionals: true,
        options: { from: { type: "string", default: "0" }, to: { type: "string", default: "1" } },
    });
    if (positionals.length !== 2) throw new Error("Expected worker.cpuprofile and wwtJitStats JSON paths");
    const [profile, stats] = await Promise.all(positionals.map(path => Bun.file(path).json()));
    console.log(JSON.stringify(buildInlineProfile(profile, stats, { from: Number(values.from), to: Number(values.to) })));
}
