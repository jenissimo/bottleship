import { MAX_ENTRIES, openPeProfiles } from "./pe-profile";

const ROW = 3;
/** Seen less often, a call is not worth its comparison. */
const MIN_VOTES = 3;
/** Seen this often without a usual target, a call has none. */
const SETTLED_VOTES = 16;
const SAMPLE_MS = 100;
const FLUSH_MS = 30_000;
const MAX_FLUSH_MS = 240_000;
/** What is learned pays only after another translation in the background, which takes a processor from the game. */
const FEWEST_PROCESSORS = 4;

/** Any other host uses the pairs that its cache or the bundle has. */
export function hostLearnsCalls(navigator: { hardwareConcurrency?: unknown } | undefined = globalThis.navigator): boolean {
    return Number(navigator?.hardwareConcurrency) >= FEWEST_PROCESSORS;
}

const fileName = (digest: string) => digest + ".calls";

/**
 * Rows of three words in the order of the first two: the return address and the target of a call, both
 * relative to the image (0: outside of it), and how often it was seen.
 */
async function readRows(dir: FileSystemDirectoryHandle, digest: string): Promise<Uint32Array> {
    try {
        const file = await (await dir.getFileHandle(fileName(digest))).getFile();
        if (file.size > MAX_ENTRIES * ROW * 4 || file.size % (ROW * 4)) return new Uint32Array();
        return new Uint32Array(await file.arrayBuffer());
    } catch {
        return new Uint32Array();
    }
}

/** Both are in order. Runs on the thread of the game, where a frame has no room for more than one pass. */
function mergeRows(a: Uint32Array, b: Uint32Array): Uint32Array<ArrayBuffer> {
    const merged = new Uint32Array(Math.min(a.length + b.length, MAX_ENTRIES * ROW));
    let i = 0, j = 0, n = 0;
    while ((i < a.length || j < b.length) && n < merged.length) {
        const order = i >= a.length ? 1 : j >= b.length ? -1 : a[i]! - b[j]! || a[i + 1]! - b[j + 1]!;
        const from = order <= 0 ? a : b, at = order <= 0 ? i : j;
        merged[n] = from[at]!;
        merged[n + 1] = from[at + 1]!;
        merged[n + 2] = order ? from[at + 2]! : Math.min(a[i + 2]! + b[j + 2]!, 0xffffffff);
        if (order <= 0) i += ROW;
        if (order >= 0) j += ROW;
        n += ROW;
    }
    return merged.slice(0, n);
}

/** Of the calls that are known: the return address, and the usual target or 0. */
function usualTargets(rows: Uint32Array): Array<[number, number]> {
    const places = new Map<number, { all: number; best: number; target: number }>();
    for (let i = 0; i < rows.length; i += ROW) {
        const ret = rows[i]!, target = rows[i + 1]!, votes = rows[i + 2]!;
        const place = places.get(ret) ?? { all: 0, best: 0, target: 0 };
        place.all += votes;
        if (votes > place.best) { place.best = votes; place.target = target; }
        places.set(ret, place);
    }
    const usual = ({ all, best }: { all: number; best: number }) => best >= MIN_VOTES && best * 2 > all;
    return [...places].filter(([, place]) => usual(place) || place.all >= SETTLED_VOTES)
        .map(([ret, place]): [number, number] => [ret, usual(place) ? place.target : 0]).sort((a, b) => a[0] - b[0]);
}

/**
 * Where the indirect calls of an image mostly go, for its translation: pairs of the address that the
 * call returns to and the function, both in the image. The function is 0 for a call without a usual
 * one in the image, which need not be recorded any more. A wrong pair costs time and nothing else.
 */
export async function peUsualTargets(digest: string, base: number, size: number,
    executable: (pc: number) => boolean,
    given: unknown = (globalThis as { __wwtPeUsualTargets?: unknown }).__wwtPeUsualTargets): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const dir = given ? undefined : await openPeProfiles(false);
    const pairs = given ? (given as { images?: Record<string, unknown> }).images?.[digest] : dir && usualTargets(await readRows(dir, digest));
    if (!Array.isArray(pairs)) return;
    const valid = (rva: unknown) => Number.isSafeInteger(rva) && (rva as number) >= 0 && (rva as number) < size && executable(base + (rva as number));
    const words = pairs.filter(pair => Array.isArray(pair) && pair.length === 2 && valid(pair[0]) && (pair[1] === 0 || valid(pair[1])))
        .flatMap(([ret, target]: [number, number]) => [base + ret, target && base + target]);
    return words.length ? new Uint8Array(Uint32Array.from(words).buffer) : undefined;
}

/**
 * Learns the usual targets while the program runs. Its indirect calls overwrite the slots of a table
 * behind the registers (`cpu::CALL_TARGETS` of the compiler). What a slot holds now and then is a fair
 * sample of the calls that share it.
 */
export class PeCallRecorder {
    private images: Array<{ digest: string; base: number; end: number }> = [];
    private readonly votes = new Map<number, Map<number, number>>();
    private nextSample = 0;
    private nextFlush = 0;
    /** What a program still shows after minutes is little. */
    private flushMs = FLUSH_MS;
    private pending = Promise.resolve();

    constructor(private readonly words: Int32Array, private readonly cpus: ReadonlySet<number>,
        private readonly offset: number, private readonly slots: number) {}

    watch(digest: string, base: number, end: number): void {
        const others = this.images.filter(image => image.end <= base || image.base >= end);
        // What was seen so far belongs to the image that lay here before.
        if (others.length < this.images.length) void this.flush();
        this.images = [...others, { digest, base, end }];
    }

    poll(now: number): void {
        if (now < this.nextSample) return;
        // In step with the frames of a game it would only see the last calls of each.
        this.nextSample = now + SAMPLE_MS * (0.5 + Math.random());
        for (const cpu of this.cpus) this.sample((cpu + this.offset) >>> 2);
        this.nextFlush ||= now + this.flushMs;
        if (now < this.nextFlush) return;
        this.flushMs = Math.min(this.flushMs * 2, MAX_FLUSH_MS);
        void this.flush();
    }

    private sample(table: number): void {
        const { words, votes } = this;
        for (let at = table, end = table + this.slots * 2; at < end; at += 2) {
            const ret = words[at]! >>> 0;
            if (!ret) continue;
            words[at] = 0;
            const target = words[at + 1]! >>> 0;
            let place = votes.get(ret);
            if (!place) votes.set(ret, place = new Map());
            place.set(target, (place.get(target) ?? 0) + 1);
        }
    }

    /** What was seen since the last time, for each image. */
    private take(): Map<string, Uint32Array> {
        const taken = new Map<string, number[]>();
        for (const ret of [...this.votes.keys()].sort((a, b) => a - b)) {
            const image = this.images.find(({ base, end }) => ret >= base && ret < end);
            if (!image) continue;
            let rows = taken.get(image.digest);
            if (!rows) taken.set(image.digest, rows = []);
            const inside = new Map<number, number>();
            for (const [target, votes] of this.votes.get(ret)!) {
                const rva = target >= image.base && target < image.end ? target - image.base : 0;
                inside.set(rva, (inside.get(rva) ?? 0) + votes);
            }
            for (const [rva, votes] of [...inside].sort((a, b) => a[0] - b[0])) rows.push(ret - image.base, rva, votes);
        }
        this.votes.clear();
        return new Map(Array.from(taken, ([digest, rows]) => [digest, Uint32Array.from(rows)]));
    }

    flush(): Promise<void> {
        this.nextFlush = 0;
        const taken = this.take();
        if (!taken.size) return this.pending;
        return this.pending = this.pending.then(async () => {
            const dir = await openPeProfiles(true);
            if (!dir) return;
            for (const [digest, rows] of taken) {
                const merge = async () => {
                    const merged = mergeRows(await readRows(dir, digest), rows);
                    const writer = await (await dir.getFileHandle(fileName(digest), { create: true })).createWritable();
                    try {
                        await writer.write(new Uint8Array(merged.buffer));
                        await writer.close();
                    } catch (error) {
                        await writer.abort().catch(() => {});
                        throw error;
                    }
                };
                try {
                    if (navigator.locks) await navigator.locks.request("bottleship-wwt-profile-" + fileName(digest), merge);
                    else await merge();
                } catch { /* A quota error or an interrupted tab can lose hints. The calls look their targets up. */ }
            }
        });
    }
}
