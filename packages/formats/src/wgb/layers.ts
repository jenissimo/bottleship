import { BufferSource, isRangeReadableEntry, type ZipArchive, type ZipEntry } from "../zip";
import type { ZipStreamEntry } from "./zip-stream";

const PREFIX = "__wgb/layers/";
/** One folder per content layer: patches, mods and languages (content-layers.ts). */
export const WGB_CONTENT_DIR = PREFIX + "content/";
export const WGB_LAYERS_INDEX = PREFIX + "index.json";
export const WGB_LAYER_MAX_ENTRIES = 128;
export const WGB_LAYER_MAX_MEMBER = 192 * 1024 * 1024;
export const WGB_LAYER_MAX_BYTES = 512 * 1024 * 1024;
const MAX_INDEX_BYTES = 256 * 1024;
const BASE_CHUNK_BYTES = 1024 * 1024;
const MAX_BASE_CHUNKS = 64 * 1024;
const HEX_256 = /^[a-f0-9]{64}$/;
/** An id names a folder in the archive and, for a mod, one in the save folder. */
export const WGB_LAYER_ID = /^[a-z0-9][a-z0-9_.-]{0,47}$/;
export const WGB_AOT_CACHE_KEY = /^[a-f0-9]{64}\.wasm$/;
const encoder = new TextEncoder();

/** A content layer; everything else about it is in its own folder. */
export interface WgbContentRef {
    readonly kind: "content";
    readonly id: string;
}

export interface WgbAotEntry {
    readonly key: string;
    readonly size: number;
    readonly sha256: string;
}

export interface WgbAotLayer {
    readonly kind: "wwt-pe-aot";
    readonly baseId: string;
    readonly catalogId: string;
    readonly signer: string;
    readonly signature: string;
    readonly entries: readonly WgbAotEntry[];
}

/** Version 2 has content layers, in the order in which they are applied. */
export interface WgbLayerIndex {
    readonly version: 1 | 2;
    readonly layers: readonly (WgbContentRef | WgbAotLayer)[];
}

export const aotEntryName = (key: string) => PREFIX + "aot/" + key;

export function normalizeWgbZipPath(path: string): string {
    return path.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^\.\/+/, "");
}

export function isWgbLayerMember(name: string): boolean {
    const path = name.replaceAll("\\", "/").replace(/^(?:\/|\.\/)+/, "").toLowerCase();
    return path === "__wgb/layers" || path.startsWith(PREFIX);
}

export const isWgbContentMember = (name: string): boolean => name.startsWith(WGB_CONTENT_DIR);

const hex = (bytes: Uint8Array): string =>
    Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

export function decodeHex(value: string): Uint8Array<ArrayBuffer> {
    return Uint8Array.from(value.match(/../g) ?? [], byte => Number.parseInt(byte, 16));
}

export async function wgbLayerHash(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

const digestText = (value: string) => wgbLayerHash(encoder.encode(value));

export function aotSigningBytes(layer: Omit<WgbAotLayer, "signature">): Uint8Array<ArrayBuffer> {
    return encoder.encode(JSON.stringify([
        1, layer.kind, layer.baseId, layer.catalogId, layer.signer,
        layer.entries.map(({ key, size, sha256 }) => [key, size, sha256]),
    ]));
}

export function encodeLayerIndex(aot: WgbAotLayer | undefined, contentIds: readonly string[] = []): Uint8Array<ArrayBuffer> {
    const content = contentIds.map(id => ({ kind: "content", id }) as const);
    return encoder.encode(JSON.stringify(
        { version: content.length ? 2 : 1, layers: aot ? [...content, aot] : content } satisfies WgbLayerIndex));
}

/** The index as it is in the archive, undefined when there is none. */
async function readIndex(archive: ZipArchive): Promise<{ version?: unknown; layers?: unknown } | null | undefined> {
    const index = archive.getEntry(WGB_LAYERS_INDEX);
    if (!index) return undefined;
    if (archive.hasDuplicateEntry(WGB_LAYERS_INDEX) || index.compression !== 0 ||
        index.uncompressedSize > MAX_INDEX_BYTES || index.compressedSize !== index.uncompressedSize) {
        throw new Error(`${WGB_LAYERS_INDEX} is damaged`);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await archive.readEntry(index)));
}

/** The content layers of the bundle, in the order in which they are applied. */
export async function contentLayerIds(archive: ZipArchive): Promise<string[]> {
    // Without content layers the index only speeds up the start, so its faults are no reason to stop.
    if (!archive.getEntry(WGB_LAYERS_INDEX) || !archive.listEntries().some(entry => isWgbContentMember(entry.name))) return [];
    const index = await readIndex(archive);
    if (index?.version === 1) return [];
    if (index?.version !== 2 || !Array.isArray(index.layers)) throw new Error("The layers of this bundle need a newer version of BottleShip.");
    const ids = index.layers.filter(layer => layer?.kind === "content").map(layer => layer.id);
    for (const id of ids) {
        if (typeof id !== "string" || !WGB_LAYER_ID.test(id) || ids.indexOf(id) !== ids.lastIndexOf(id)) {
            throw new Error(`${WGB_LAYERS_INDEX} is damaged: bad layer id ${JSON.stringify(id)}`);
        }
    }
    return ids;
}

export async function verifyAotLayer(layer: WgbAotLayer, trustedSigners: ReadonlySet<string>): Promise<boolean> {
    if (!trustedSigners.has(layer.signer)) return false;
    try {
        const key = await crypto.subtle.importKey("raw", decodeHex(layer.signer), "Ed25519", false, ["verify"]);
        return await crypto.subtle.verify("Ed25519", key, decodeHex(layer.signature), aotSigningBytes(layer));
    } catch { return false; }
}

function parseAotLayer(value: unknown): WgbAotLayer | undefined {
    if (!value || typeof value !== "object") return;
    const layer = value as WgbAotLayer;
    if (layer.kind !== "wwt-pe-aot" || typeof layer.baseId !== "string" || !HEX_256.test(layer.baseId) ||
        typeof layer.catalogId !== "string" || !HEX_256.test(layer.catalogId) ||
        typeof layer.signer !== "string" || !HEX_256.test(layer.signer) ||
        typeof layer.signature !== "string" || !/^[a-f0-9]{128}$/.test(layer.signature) ||
        !Array.isArray(layer.entries) || layer.entries.length === 0 || layer.entries.length > WGB_LAYER_MAX_ENTRIES) return;
    const keys = new Set<string>();
    let total = 0;
    for (const entry of layer.entries) {
        if (!entry || typeof entry.key !== "string" || !WGB_AOT_CACHE_KEY.test(entry.key) || keys.has(entry.key) ||
            !Number.isInteger(entry.size) || entry.size <= 36 || entry.size > WGB_LAYER_MAX_MEMBER ||
            typeof entry.sha256 !== "string" || !HEX_256.test(entry.sha256)) return;
        keys.add(entry.key);
        total += entry.size;
        if (total > WGB_LAYER_MAX_BYTES) return;
    }
    return layer;
}

export async function readAotLayer(archive: ZipArchive): Promise<WgbAotLayer | undefined> {
    try {
        const index = await readIndex(archive);
        if ((index?.version !== 1 && index?.version !== 2) || !Array.isArray(index.layers)) return;
        const derived = index.layers.filter(layer => layer?.kind !== "content");
        const layer = derived.length === 1 ? parseAotLayer(derived[0]) : undefined;
        if (!layer) return;
        const expected = new Set([WGB_LAYERS_INDEX, ...layer.entries.map(entry => aotEntryName(entry.key))]);
        const actual = archive.listEntries().filter(entry => isWgbLayerMember(entry.name) && !isWgbContentMember(entry.name));
        if (actual.length !== expected.size || actual.some(entry => !expected.has(entry.name) || archive.hasDuplicateEntry(entry.name))) return;
        return layer;
    } catch { return undefined; }
}

function aotMember(archive: ZipArchive, entry: WgbAotEntry): ZipEntry | undefined {
    const member = archive.getEntry(aotEntryName(entry.key));
    if (member && !member.isDirectory && member.compression === 0 &&
        member.compressedSize === entry.size && member.uncompressedSize === entry.size) return member;
}

export async function readAotLayerEntry(archive: ZipArchive, entry: WgbAotEntry): Promise<Uint8Array<ArrayBuffer> | undefined> {
    try {
        const member = aotMember(archive, entry);
        if (!member) return;
        const raw = await archive.readEntry(member);
        const bytes = raw.buffer instanceof ArrayBuffer ? raw as Uint8Array<ArrayBuffer> : Uint8Array.from(raw);
        if (bytes.length === entry.size && await wgbLayerHash(bytes) === entry.sha256) return bytes;
    } catch { /* Optional metadata must not change the ordinary boot path. */ }
}

/** The members of an AOT layer, with an index that also names the content layers of the bundle they go into. */
export function aotLayerSources(archive: ZipArchive, layer: WgbAotLayer, contentIds: readonly string[] = []): ZipStreamEntry[] {
    const sources: ZipStreamEntry[] = [{ name: WGB_LAYERS_INDEX, source: new BufferSource(encodeLayerIndex(layer, contentIds)) }];
    for (const entry of layer.entries) {
        const member = aotMember(archive, entry);
        if (!member) throw new Error(`Missing or invalid AOT layer member: ${entry.key}`);
        sources.push({ name: member.name, source: {
            size: entry.size,
            readRange: (start, end) => archive.readEntryRange(member, start, end - start),
        } });
    }
    return sources;
}

export async function attachAotLayer(base: ZipArchive, romRoot: string, sidecar: ZipArchive): Promise<ZipStreamEntry[]> {
    const layer = await readAotLayer(sidecar);
    if (!layer || !await verifyAotLayer(layer, new Set([layer.signer]))) throw new Error("Invalid AOT layer descriptor or signature");
    if (layer.baseId !== await wgbLayerBaseId(base, romRoot) || layer.catalogId !== await wgbAotCatalogId(base, romRoot)) {
        throw new Error("AOT layer was baked for a different guest ROM");
    }
    for (const entry of layer.entries) {
        if (!await readAotLayerEntry(sidecar, entry)) throw new Error(`Invalid or missing AOT payload: ${entry.key}`);
    }
    return aotLayerSources(sidecar, layer, await contentLayerIds(base));
}

/** A file of the archive as a path on the guest's drive C:, undefined when it is no file of the game. */
export function guestPathOf(name: string, romRoot: string): string | undefined {
    const root = normalizeWgbZipPath(romRoot).replace(/\/*$/, "/"), path = normalizeWgbZipPath(name);
    return path.toLowerCase().startsWith(root.toLowerCase()) ? path.slice(root.length) : undefined;
}

/** The files of the bundle itself, by guest path as spelled in the archive. */
export function guestFiles(archive: ZipArchive, romRoot: string): Map<string, ZipEntry> {
    const root = normalizeWgbZipPath(romRoot);
    const prefix = root.endsWith("/") ? root : root + "/";
    const result = new Map<string, ZipEntry>(), seen = new Set<string>();
    for (const member of archive.listEntries()) {
        const path = normalizeWgbZipPath(member.name);
        if (member.isDirectory || isWgbLayerMember(path) || !path.startsWith(prefix)) continue;
        const relative = path.slice(prefix.length), key = relative.toLowerCase();
        if (seen.has(key) || archive.hasDuplicateEntry(member.name) ||
            relative.split("/").some(part => !part || part === "." || part === "..")) {
            throw new Error(`Ambiguous guest ROM path: ${key}`);
        }
        seen.add(key);
        result.set(relative, member);
    }
    if (!result.size) throw new Error("Missing guest ROM files");
    return result;
}

function romEntries(archive: ZipArchive, romRoot: string): [string, ZipEntry][] {
    return [...guestFiles(archive, romRoot)].map(([path, entry]): [string, ZipEntry] => [path.toLowerCase(), entry])
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

/** Fast cache-discovery hint. The linked PE cache key is the executable compatibility check. */
export async function wgbAotCatalogId(archive: ZipArchive, romRoot: string): Promise<string> {
    return digestText(JSON.stringify(romEntries(archive, romRoot)
        .map(([path, entry]) => [path, entry.uncompressedSize, entry.crc32])));
}

/** Logical ROM identity independent of ZIP order, timestamps and storage format. */
export async function wgbLayerBaseId(archive: ZipArchive, romRoot: string): Promise<string> {
    const entries = romEntries(archive, romRoot);
    let remainingChunks = MAX_BASE_CHUNKS;
    const catalog: [string, number, string][] = [];
    for (const [path, entry] of entries) {
        const count = Math.ceil(entry.uncompressedSize / BASE_CHUNK_BYTES);
        remainingChunks -= Math.max(1, count);
        if (remainingChunks < 0 || !isRangeReadableEntry(entry)) throw new Error(`Cannot index guest ROM member: ${path}`);
        const parts = [];
        for (let at = 0; at < entry.uncompressedSize; at += BASE_CHUNK_BYTES) {
            const size = Math.min(BASE_CHUNK_BYTES, entry.uncompressedSize - at);
            const bytes = await archive.readEntryRange(entry, at, size);
            if (bytes.length !== size) throw new Error(`Truncated guest ROM member: ${path}`);
            parts.push(await wgbLayerHash(Uint8Array.from(bytes)));
        }
        catalog.push([path, entry.uncompressedSize, await digestText(JSON.stringify(parts))]);
    }
    return digestText(JSON.stringify(["wgb-rom-v1", catalog]));
}
