import { sha256Hex } from "../savestate/chunk-store";

const HEADER_BYTES = 32;
const DISK_BUDGET = 1024 * 1024 * 1024;
const MOST_SEEDS = 65_536;
/** Marks the usual targets, which older entries go without: their Wasm follows the seeds. */
const USUAL_TARGETS = 0x4c4c4143;
const stats = { hits: 0, misses: 0, writes: 0, writeErrors: 0, bytesRead: 0, bytesWritten: 0 };
type Directory = FileSystemDirectoryHandle & { entries(): AsyncIterable<[string, FileSystemHandle]> };

export function peAotCacheStats() { return { ...stats }; }

async function cacheDirectory(): Promise<Directory | null> {
    if (!globalThis.navigator?.storage?.getDirectory) return null;
    try {
        const root = await navigator.storage.getDirectory();
        const app = await root.getDirectoryHandle("bottleship", { create: true });
        return await app.getDirectoryHandle("wwt-pe-aot-v1", { create: true }) as Directory;
    } catch {
        return null;
    }
}

export async function getPeAotFile(key: string, dir?: Directory): Promise<File | undefined> {
    if (!/^[0-9a-f]{64}\.wasm$/.test(key)) return;
    try {
        const cache = dir ?? await cacheDirectory();
        const file = await (await cache?.getFileHandle(key))?.getFile();
        if (file && file.size > HEADER_BYTES && file.size <= DISK_BUDGET) return file;
    } catch { /* Missing or unreadable cache entries are rebuilt from the PE. */ }
}

export async function decodePeAotFile(raw: Uint8Array<ArrayBuffer>): Promise<PeAotCacheEntry | undefined> {
    if (raw.length <= HEADER_BYTES + 4 || raw.length > DISK_BUDGET) return;
    const payload = raw.subarray(HEADER_BYTES);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", payload));
    if (!raw.subarray(0, HEADER_BYTES).every((b, i) => b === hash[i])) return;
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const count = view.getUint32(0, true);
    const wasmStart = 4 + count * 4;
    if (count > MOST_SEEDS || wasmStart >= payload.length) return;
    const seeds = Array.from({ length: count }, (_, i) => view.getUint32(4 + i * 4, true));
    if (wasmStart + 8 > payload.length || view.getUint32(wasmStart, true) !== USUAL_TARGETS) return { bytes: payload.subarray(wasmStart), seeds };
    const targetsStart = wasmStart + 8, targetsEnd = targetsStart + view.getUint32(wasmStart + 4, true);
    if (targetsEnd >= payload.length) return;
    return { bytes: payload.subarray(targetsEnd), seeds, usualTargets: payload.slice(targetsStart, targetsEnd) };
}

async function readEntry(dir: Directory, key: string): Promise<PeAotCacheEntry | undefined> {
    try {
        const file = await getPeAotFile(key, dir);
        if (file) return await decodePeAotFile(new Uint8Array(await file.arrayBuffer()));
    } catch { /* Missing or unreadable cache entries are rebuilt from the PE. */ }
}

async function makeRoom(dir: Directory, except: string, required: number): Promise<void> {
    const files = [];
    let total = required;
    for await (const [, handle] of dir.entries()) {
        if (handle.kind !== "file" || !/^[0-9a-f]{64}\.wasm$/.test(handle.name) || handle.name === except) continue;
        const file = await (handle as FileSystemFileHandle).getFile();
        total += file.size;
        files.push({name: file.name, size: file.size, date: file.lastModified});
    }
    if (total <= DISK_BUDGET) return;
    files.sort((a,b) => a.date - b.date);
    for (const file of files) {
        if (total <= DISK_BUDGET) break;
        await dir.removeEntry(file.name);
        total -= file.size;
    }
}

export interface PeAotCacheEntry {
    bytes: Uint8Array<ArrayBuffer>;
    seeds: number[];
    /** Those it was translated with (peUsualTargets). */
    usualTargets?: Uint8Array<ArrayBuffer>;
}

/** `image` is the packed PE or its SHA-256. */
export async function peAotCacheKey(image: Uint8Array<ArrayBuffer> | string, modeKey: string,
    inlineProfile?: Uint8Array<ArrayBuffer>): Promise<string> {
    // Unlike discovery seeds, the order of inline candidates changes the emitted code.
    if (inlineProfile?.length) modeKey += "/inline-v1/" + await sha256Hex(inlineProfile);
    const digest = typeof image === "string" ? image : await sha256Hex(image);
    return await sha256Hex(new TextEncoder().encode(modeKey + "/" + digest)) + ".wasm";
}

async function writeFile(dir: Directory, name: string, parts: BufferSource[]): Promise<void> {
    const handle = await dir.getFileHandle(name, {create: true});
    const writer = await handle.createWritable();
    try {
        for (const part of parts) await writer.write(part);
        await writer.close();
    } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
    }
}

export async function readPeAot(key: string): Promise<PeAotCacheEntry | null> {
    const dir = await cacheDirectory();
    return dir ? (await readEntry(dir, key)) ?? null : null;
}

export function notePeAotLookup(hit: Uint8Array<ArrayBuffer> | null): void {
    if (!hit) { stats.misses++; return; }
    stats.hits++;
    stats.bytesRead += hit.byteLength;
}

/** New seeds are worth another translation once they are this part of the known ones, so a program that keeps finding a few does not translate all its files at every start. */
const WORTH_REFRESHING = 1 / 8;

export type PeAotPlan = "use" | "use-and-refresh" | "rebuild";

/** How many addresses of the profile a cached translation does not know yet. */
export function missingSeeds(cachedSeeds: readonly number[], profile: readonly number[]): number {
    const known = new Set(cachedSeeds);
    return profile.filter(address => !known.has(address)).length;
}

/** For a new translation: a bundle's one knows entries that this host did not come across. */
export function joinSeeds(cached: readonly number[], profile: readonly number[]): number[] {
    return [...new Set([...profile, ...cached])].slice(0, MOST_SEEDS).sort((a, b) => a - b);
}

export function planPeAot(cachedSeeds: readonly number[] | null, profile: readonly number[], refreshInBackground: boolean): PeAotPlan {
    if (!cachedSeeds) return "rebuild";
    const missing = missingSeeds(cachedSeeds, profile);
    if (!missing) return "use";
    if (!refreshInBackground) return "rebuild";
    return missing >= cachedSeeds.length * WORTH_REFRESHING ? "use-and-refresh" : "use";
}

/**
 * Whether so many usual targets were learned since a translation that a new one pays. They only make
 * calls faster, so the old one stays good.
 */
export function outgrewUsualTargets(cached: Uint8Array<ArrayBuffer> | undefined, learned: Uint8Array<ArrayBuffer> | undefined): boolean {
    return missingUsualTargets(cached, learned) * 4 > (joinUsualTargets(cached, learned)?.length ?? 0) / 8;
}

/**
 * For a new translation. The cached one can come from another machine, and calls that it knows a
 * target for are not recorded here. For the same call, what was learned here counts.
 */
export function joinUsualTargets(cached: Uint8Array<ArrayBuffer> | undefined, learned: Uint8Array<ArrayBuffer> | undefined): Uint8Array<ArrayBuffer> | undefined {
    if (!cached || !learned) return learned ?? cached;
    const targets = new Map<number, number>();
    for (const pairs of [cached, learned].map(bytes => new Uint32Array(bytes.slice().buffer))) {
        for (let i = 0; i < pairs.length; i += 2) targets.set(pairs[i]!, pairs[i + 1]!);
    }
    return new Uint8Array(Uint32Array.from([...targets].flat()).buffer);
}

/** How many of the learned pairs a cached translation was made without. */
export function missingUsualTargets(cached: Uint8Array<ArrayBuffer> | undefined, learned: Uint8Array<ArrayBuffer> | undefined): number {
    if (!learned) return 0;
    const pairs = (bytes: Uint8Array<ArrayBuffer>) => new BigUint64Array(bytes.slice().buffer);
    const known = new Set(cached && pairs(cached));
    return pairs(learned).filter(pair => !known.has(pair)).length;
}

export async function writePeAot(key: string, bytes: Uint8Array<ArrayBuffer>, seeds: readonly number[] = [],
    usualTargets?: Uint8Array<ArrayBuffer>): Promise<void> {
    const dir = await cacheDirectory();
    const seedsEnd = 4 + seeds.length * 4;
    const metadataBytes = seedsEnd + (usualTargets ? 8 + usualTargets.length : 0);
    const size = HEADER_BYTES + metadataBytes + bytes.length;
    if (!dir || !bytes.length || size > DISK_BUDGET) return;
    try {
        await makeRoom(dir, key, size);
        const payload = new Uint8Array(metadataBytes + bytes.length);
        const view = new DataView(payload.buffer);
        view.setUint32(0, seeds.length, true);
        for (let i = 0; i < seeds.length; i++) view.setUint32(4 + i * 4, seeds[i]!, true);
        if (usualTargets) {
            view.setUint32(seedsEnd, USUAL_TARGETS, true);
            view.setUint32(seedsEnd + 4, usualTargets.length, true);
            payload.set(usualTargets, seedsEnd + 8);
        }
        payload.set(bytes, metadataBytes);
        const hash = await crypto.subtle.digest("SHA-256", payload);
        await writeFile(dir, key, [hash, payload]);
        stats.writes++;
        stats.bytesWritten += bytes.byteLength;
    } catch { stats.writeErrors++; }
}

export async function getOrBuild(
    image: Uint8Array<ArrayBuffer>, modeKey: string,
    build: () => Uint8Array<ArrayBuffer> | Promise<Uint8Array<ArrayBuffer>>,
): Promise<Uint8Array<ArrayBuffer>> {
    const key = await peAotCacheKey(image, modeKey);
    const cached = await readPeAot(key);
    notePeAotLookup(cached?.bytes ?? null);
    if (cached) return cached.bytes;
    const bytes = await build();
    await writePeAot(key, bytes);
    return bytes;
}
