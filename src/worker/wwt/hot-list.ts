import type { Heat } from "./heat-sampler";
import { openPeProfiles } from "./pe-profile";

/** A linked image, with what its module says of its functions. */
export interface HotImage {
    /** SHA-256 of its file. */
    readonly digest: string;
    readonly base: number;
    readonly end: number;
    readonly functions: Uint32Array;
    /** A byte for each function (`abi::facts` of the compiler). */
    readonly facts: Uint8Array;
}

/**
 * The functions that a program spends its time in. Addresses are relative to their image, so the list
 * outlives another translator and another place in memory. A wrong list costs time and nothing else.
 */
export interface HotList {
    readonly images: readonly string[];
    /** Rows of image, address and weight, in millionths of the looks, the hottest first. */
    readonly functions: Uint32Array;
    /** Rows of image and return address of an indirect call, then image and address of its usual target. */
    readonly calls: Uint32Array;
}

/** `abi::facts::INSIDE`: another function contains the entry. */
const INSIDE = 4;
const MAX_IMAGES = 64;
const MAX_FUNCTIONS = 8192;
const MAX_CALLS = 16384;
const FUNCTION_ROW = 3;
const CALL_ROW = 4;
/** Seen once, a function may have been anywhere. */
const MIN_LOOKS = 2;
/** A look at a function that only waits for another one counts this much less than one that finds it running, or calling what runs. */
const WAITING = 16;
/** An entry where a function goes on costs all the rest of it once more. For a smaller part of the looks that does not pay. */
const LEAST_REST = 1 / 10_000;
const MILLION = 1_000_000;
/** What a merged list forgets: less than one look of a recording at a function that waits. */
const LEAST_SHARE = 2;
const MAGIC = 0x31544f48;
const HEADER = 4;
const DIGEST_WORDS = 8;
const MOST_WORDS = HEADER + MAX_IMAGES * DIGEST_WORDS + MAX_FUNCTIONS * FUNCTION_ROW + MAX_CALLS * CALL_ROW;
const BUNDLE_MAGIC = 0x42544f48;
const MAX_PROGRAMS = 16;

/** Finds the functions of addresses. */
class Functions {
    private readonly starts: Uint32Array[];
    private readonly inside: Set<number>[];

    constructor(readonly images: readonly HotImage[]) {
        const pick = ({ functions, facts }: HotImage, inside: boolean) => functions.filter((_, i) => !(facts[i]! & INSIDE) !== inside);
        this.starts = images.map(image => pick(image, false).sort());
        this.inside = images.map(image => new Set(pick(image, true)));
    }

    imageAt(address: number): number {
        return this.images.findIndex(({ base, end }) => address >= base && address < end);
    }

    isStart(address: number): boolean {
        return this.around(address) === address;
    }

    isInside(address: number): boolean {
        return !!this.inside[this.imageAt(address)]?.has(address);
    }

    /** Where the function around an address starts, 0 for none. */
    around(address: number): number {
        const starts = this.starts[this.imageAt(address)];
        if (!starts) return 0;
        let low = 0, high = starts.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (starts[middle]! <= address) low = middle + 1; else high = middle;
        }
        return low ? starts[low - 1]! : 0;
    }
}

function perFunction(functions: Functions, rows: Uint32Array): Map<number, number> {
    const looks = new Map<number, number>();
    for (let i = 0; i < rows.length; i += 2) {
        const start = functions.around(rows[i]!);
        if (start) looks.set(start, (looks.get(start) ?? 0) + rows[i + 1]!);
    }
    return looks;
}

/** The calls that were seen, the most often seen first, then others that are known. For the same call, what is known counts. */
function usualCalls(functions: Functions, rows: Uint32Array, known: ReadonlyMap<number, number>): [number, number][] {
    const calls = new Map<number, { all: number; best: number; target: number }>();
    for (let i = 0; i < rows.length; i += 3) {
        const [ret, target, votes] = rows.subarray(i, i + 3) as unknown as [number, number, number];
        if (!functions.isStart(target)) continue;
        const call = calls.get(ret) ?? { all: 0, best: 0, target: 0 };
        call.all += votes;
        if (votes > call.best) { call.best = votes; call.target = target; }
        calls.set(ret, call);
    }
    const seen = [...calls].filter(([, { all, best }]) => best >= MIN_LOOKS && best * 2 > all)
        .sort(([, a], [, b]) => b.best - a.best).map(([ret, { target }]) => [ret, target] as const);
    const targets = new Map(seen);
    for (const [ret, target] of known) if (functions.isStart(target) && functions.imageAt(ret) >= 0) targets.set(ret, target);
    return [...targets];
}

/** `known`: usual targets of indirect calls by return address, from elsewhere. */
export function hotListOf(heat: Heat, images: readonly HotImage[], known: ReadonlyMap<number, number> = new Map()): HotList {
    const functions = new Functions(images), scores = new Map<number, number>();
    // The way to a hot function has to come along: from an old copy of its caller a direct call stays in old code.
    for (const [rows, weight] of [[heat.running, 1], [heat.callers, 1], [heat.stacked, 1 / WAITING]] as const) {
        for (const [start, looks] of perFunction(functions, rows)) {
            if (looks >= MIN_LOOKS) scores.set(start, (scores.get(start) ?? 0) + looks * weight);
        }
    }
    // A stop ends all frames of a thread, and each needs an entry where it goes on. All that the rest of its function
    // calls directly is in the module of that entry. Where a stop was seen, the entry counts as much as its function.
    // The others count as often as a stop finds them on the stack, for as much of the time as their function is there.
    const waiting = perFunction(functions, heat.stacked);
    const goesOn = (rows: Uint32Array, weigh: (looks: number, start: number) => number) => {
        for (let i = 0; i < rows.length; i += 2) {
            const address = rows[i]!, looks = rows[i + 1]!;
            if (looks < MIN_LOOKS || !functions.isInside(address)) continue;
            const score = weigh(looks, functions.around(address));
            if (score >= heat.looks * LEAST_REST) scores.set(address, Math.max(scores.get(address) ?? 0, score));
        }
    };
    goesOn(heat.resumed, (_, start) => scores.get(start) ?? MIN_LOOKS);
    goesOn(heat.stacked, (looks, start) => looks * Math.min(1, waiting.get(start)! / heat.looks));
    const relative = (address: number) => {
        const image = functions.imageAt(address);
        return [image, address - images[image]!.base];
    };
    return withUsedImages({
        images: images.map(image => image.digest),
        functions: functionRows([...scores].map(([address, looks]) => [...relative(address), Math.round(looks / heat.looks * MILLION)])),
        calls: Uint32Array.from(usualCalls(functions, heat.calls, known).slice(0, MAX_CALLS).flatMap(([ret, target]) => [...relative(ret), ...relative(target)])),
    });
}

function functionRows(rows: number[][]): Uint32Array {
    return Uint32Array.from(rows.sort((a, b) => b[2]! - a[2]! || a[0]! - b[0]! || a[1]! - b[1]!).slice(0, MAX_FUNCTIONS).flat());
}

function* rowsOf(words: Uint32Array, length: number): Generator<number[]> {
    for (let i = 0; i < words.length; i += length) yield Array.from(words.subarray(i, i + length));
}

/** A list waits until all of its images are there, so it names only those that it needs. */
function withUsedImages(list: HotList): HotList {
    const functions = [...rowsOf(list.functions, FUNCTION_ROW)];
    const used = [...new Set(functions.map(([image]) => image!))].sort((a, b) => a - b).slice(0, MAX_IMAGES);
    const at = (image: number) => used.indexOf(image);
    return {
        images: used.map(image => list.images[image]!),
        functions: Uint32Array.from(functions.filter(([image]) => at(image!) >= 0).flatMap(([image, rva, share]) => [at(image!), rva!, share!])),
        calls: Uint32Array.from([...rowsOf(list.calls, CALL_ROW)].filter(([from, , to]) => at(from!) >= 0 && at(to!) >= 0)
            .flatMap(([from, ret, to, target]) => [at(from!), ret!, at(to!), target!])),
    };
}

/** How much of what ran in the looks is in these functions. */
export function shareOfLooks(heat: Heat, images: readonly HotImage[], starts: ReadonlySet<number>): number {
    let all = 0, found = 0;
    for (const [start, looks] of perFunction(new Functions(images), heat.running)) {
        all += looks;
        if (starts.has(start)) found += looks;
    }
    return all && found / all;
}

/** Whether the usual targets of many more calls are known by now. */
export function outgrewCalls(list: HotList, now: HotList): boolean {
    const keys = ({ images, calls }: HotList) => [...rowsOf(calls, CALL_ROW)].map(([from, ret, to, target]) => `${images[from!]} ${ret} ${images[to!]} ${target}`);
    const known = new Set(keys(list)), more = keys(now).filter(key => !known.has(key)).length;
    return more * 4 > known.size + more;
}

/** Another part of a game does not drop the parts before it at once: the older list counts as much as the new one. */
export function mergeHotLists(older: HotList, newer: HotList, linked: readonly Pick<HotImage, "digest">[]): HotList {
    const images = [...new Set([...newer.images, ...older.images])].filter(digest => linked.some(image => image.digest === digest));
    const shares = new Map<string, number[]>(), calls = new Map<string, number[]>();
    for (const list of [older, newer]) {
        const at = (image: number) => images.indexOf(list.images[image]!);
        for (const [image, rva, share] of rowsOf(list.functions, FUNCTION_ROW)) {
            const key = `${at(image!)} ${rva}`;
            if (at(image!) >= 0) shares.set(key, [at(image!), rva!, (shares.get(key)?.[2] ?? 0) + share! / 2]);
        }
        for (const [from, ret, to, target] of rowsOf(list.calls, CALL_ROW)) {
            if (at(from!) >= 0 && at(to!) >= 0) calls.set(`${at(from!)} ${ret}`, [at(from!), ret!, at(to!), target!]);
        }
    }
    return withUsedImages({ images,
        functions: functionRows([...shares.values()].filter(([, , share]) => share! >= LEAST_SHARE)),
        calls: Uint32Array.from([...calls.values()].slice(-MAX_CALLS).flat()) });
}

/** The addresses for the compiler. Nothing while an image is missing, unless it may be. */
export function placeHotList(list: HotList, images: readonly Pick<HotImage, "digest" | "base" | "end">[], complete = true): { used: number[]; places: Uint32Array; targets: Uint32Array } | undefined {
    const at = list.images.map(digest => images.findIndex(image => image.digest === digest)), used = at.filter(image => image >= 0);
    if (!used.length || (complete && used.length < at.length)) return;
    const address = (image: number, rva: number) => {
        const found = images[at[image]!];
        return found && rva < found.end - found.base ? found.base + rva : 0;
    };
    const places = [...rowsOf(list.functions, FUNCTION_ROW)].map(([image, rva]) => address(image!, rva!)).filter(Boolean);
    const targets = [...rowsOf(list.calls, CALL_ROW)].map(([from, ret, to, target]) => [address(from!, ret!), address(to!, target!)]).filter(pair => pair.every(Boolean));
    return { used, places: Uint32Array.from(places), targets: Uint32Array.from(targets.flat()) };
}

const digestWords = (digest: string) => digest.match(/.{8}/g)!.map(word => Number.parseInt(word, 16));
const digestText = (words: Iterable<number>) => Array.from(words, word => word.toString(16).padStart(8, "0")).join("");

export function encodeHotList({ images, functions, calls }: HotList): Uint8Array<ArrayBuffer> {
    const digests = images.flatMap(digestWords);
    const functionsAt = HEADER + digests.length, callsAt = functionsAt + functions.length, words = new Uint32Array(callsAt + calls.length);
    words.set([MAGIC, images.length, functions.length / FUNCTION_ROW, calls.length / CALL_ROW, ...digests]);
    words.set(functions, functionsAt);
    words.set(calls, callsAt);
    return new Uint8Array(words.buffer);
}

/** Nothing for a file that is not exactly what `encodeHotList` writes. */
export function decodeHotList(bytes: Uint8Array): HotList | undefined {
    if (bytes.length < HEADER * 4 || bytes.length % 4) return;
    const words = new Uint32Array(bytes.slice().buffer);
    const [magic, imageCount, functionCount, callCount] = words as unknown as [number, number, number, number];
    if (magic !== MAGIC || !imageCount || imageCount > MAX_IMAGES || !functionCount || functionCount > MAX_FUNCTIONS || callCount > MAX_CALLS) return;
    const functionsAt = HEADER + imageCount * DIGEST_WORDS, callsAt = functionsAt + functionCount * FUNCTION_ROW;
    if (words.length !== callsAt + callCount * CALL_ROW) return;
    const images = [...rowsOf(words.subarray(HEADER, functionsAt), DIGEST_WORDS)].map(digestText);
    const functions = words.slice(functionsAt, callsAt), calls = words.slice(callsAt);
    if (new Set(images).size !== imageCount) return;
    for (const [image] of rowsOf(functions, FUNCTION_ROW)) if (image! >= imageCount) return;
    for (const [from, , to] of rowsOf(calls, CALL_ROW)) if (from! >= imageCount || to! >= imageCount) return;
    return { images, functions, calls };
}

/** What a bundle brings: a list for each of its programs, by the SHA-256 of the file. */
export function encodeHotLists(lists: ReadonlyMap<string, HotList>): Uint8Array<ArrayBuffer> {
    if (lists.size > MAX_PROGRAMS) throw new Error(`lists of ${lists.size} programs, ${MAX_PROGRAMS} are allowed`);
    const words = [BUNDLE_MAGIC, lists.size];
    for (const [program, list] of lists) {
        const encoded = new Uint32Array(encodeHotList(list).buffer);
        words.push(...digestWords(program), encoded.length);
        for (const word of encoded) words.push(word);
    }
    return new Uint8Array(Uint32Array.from(words).buffer);
}

/** Nothing for a file that is not exactly what `encodeHotLists` writes: anybody can have made it. */
export function decodeHotLists(bytes: Uint8Array): Map<string, HotList> | undefined {
    if (bytes.length < 8 || bytes.length % 4) return;
    const words = new Uint32Array(bytes.slice().buffer), lists = new Map<string, HotList>();
    const [magic, count] = words as unknown as [number, number];
    if (magic !== BUNDLE_MAGIC || !count || count > MAX_PROGRAMS) return;
    let at = 2;
    for (let i = 0; i < count; i++) {
        const start = at + DIGEST_WORDS + 1;
        if (start > words.length) return;
        const program = digestText(words.subarray(at, start - 1)), end = start + words[start - 1]!;
        const list = end <= words.length ? decodeHotList(new Uint8Array(words.buffer, start * 4, (end - start) * 4)) : undefined;
        if (!list || lists.has(program)) return;
        lists.set(program, list);
        at = end;
    }
    return at === words.length ? lists : undefined;
}

/** `program`: SHA-256 of the file that the program was started from. */
export async function readHotList(program: string): Promise<HotList | undefined> {
    try {
        const file = await (await (await openPeProfiles(false))!.getFileHandle(program + ".hot")).getFile();
        if (file.size <= MOST_WORDS * 4) return decodeHotList(new Uint8Array(await file.arrayBuffer()));
    } catch { /* Never recorded. */ }
}

export async function writeHotList(program: string, list: HotList): Promise<void> {
    try {
        const writer = await (await (await openPeProfiles(true))!.getFileHandle(program + ".hot", { create: true })).createWritable();
        try {
            await writer.write(encodeHotList(list));
            await writer.close();
        } catch (error) {
            await writer.abort().catch(() => {});
            throw error;
        }
    } catch { /* Without it the next start records again. */ }
}
