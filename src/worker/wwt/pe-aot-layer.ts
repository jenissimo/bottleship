import { BlobSource, BufferSource, type ZipArchive } from "@bottleship/formats/zip";
import type { ZipStreamEntry } from "@bottleship/formats/wgb/zip-stream";
import {
    aotEntryName, aotSigningBytes, contentLayerIds, encodeLayerIndex, readAotLayer, readAotLayerEntry, verifyAotLayer, wgbAotCatalogId,
    wgbLayerBaseId, wgbLayerHash, WGB_AOT_CACHE_KEY, WGB_LAYERS_INDEX, WGB_LAYER_MAX_BYTES,
    WGB_LAYER_MAX_ENTRIES, WGB_LAYER_MAX_MEMBER, type WgbAotEntry, type WgbAotLayer,
} from "@bottleship/formats/wgb/layers";
import { getBottleshipRoot } from "../runtime/filesystem/container-store";
import { decodePeAotFile, getPeAotFile, type PeAotCacheEntry } from "./pe-aot-cache";

const CATALOG_DIR = "wwt-pe-aot-catalog-v1";
const KEY_DB = "bottleship-wgb-aot-signing-v1";
const KEY_STORE = "keys";
const LOCAL_KEY = "local";
const toHex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, "0")).join("");

type Directory = FileSystemDirectoryHandle & { entries(): AsyncIterable<[string, FileSystemHandle]> };

function request<T>(value: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        value.onsuccess = () => resolve(value.result);
        value.onerror = () => reject(value.error);
    });
}

async function browserSigner(create: boolean): Promise<CryptoKeyPair | undefined> {
    if (!globalThis.indexedDB) return;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(KEY_DB, 1);
        open.onupgradeneeded = () => open.result.createObjectStore(KEY_STORE);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
        open.onblocked = () => reject(new Error("AOT signing storage is blocked"));
    });
    try {
        const read = () => request<CryptoKeyPair | undefined>(db.transaction(KEY_STORE).objectStore(KEY_STORE).get(LOCAL_KEY));
        const found = await read();
        if (found || !create) return found;
        const keys = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
        try {
            await new Promise<void>((resolve, reject) => {
                const tx = db.transaction(KEY_STORE, "readwrite");
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error);
                tx.objectStore(KEY_STORE).add(keys, LOCAL_KEY);
            });
            return keys;
        } catch (error) {
            const concurrent = await read();
            if (concurrent) return concurrent;
            throw error;
        }
    } finally { db.close(); }
}

async function catalogDir(id: string, create: boolean): Promise<Directory | undefined> {
    try {
        const root = await getBottleshipRoot(create);
        if (!root) return;
        const dir = await root.getDirectoryHandle(CATALOG_DIR, { create });
        return await dir.getDirectoryHandle(id, { create }) as Directory;
    } catch { return undefined; }
}

export interface BundlePeAot {
    readonly hasLayer: boolean;
    has(key: string): boolean;
    read(key: string): Promise<PeAotCacheEntry | undefined>;
    record(key: string): Promise<void>;
}

export async function bundlePeAot(archive: ZipArchive, romRoot: string, pins: readonly string[]): Promise<BundlePeAot | undefined> {
    let catalogId: string;
    try { catalogId = await wgbAotCatalogId(archive, romRoot); } catch { return; }
    const candidate = await readAotLayer(archive);
    let entries: ReadonlyMap<string, WgbAotEntry> | undefined;
    if (candidate?.catalogId === catalogId) {
        const trusted = new Set(pins);
        try {
            const local = await browserSigner(false);
            if (local) trusted.add(toHex(await crypto.subtle.exportKey("raw", local.publicKey)));
        } catch { /* Pinned publisher keys still work if browser storage is unavailable. */ }
        if (await verifyAotLayer(candidate, trusted)) entries = new Map(candidate.entries.map(entry => [entry.key, entry]));
    }
    const seen = new Set<string>();
    return {
        hasLayer: !!entries,
        has: key => entries?.has(key) ?? false,
        async read(key) {
            const entry = entries?.get(key);
            if (!entry) return;
            const bytes = await readAotLayerEntry(archive, entry);
            if (bytes) return decodePeAotFile(bytes);
        },
        async record(key) {
            if (!WGB_AOT_CACHE_KEY.test(key) || seen.has(key) || seen.size >= WGB_LAYER_MAX_ENTRIES) return;
            seen.add(key);
            try {
                const dir = await catalogDir(catalogId, true);
                await dir?.getFileHandle(key, { create: true });
            } catch { seen.delete(key); }
        },
    };
}

export async function bakeBundlePeAot(archive: ZipArchive, romRoot: string): Promise<ZipStreamEntry[]> {
    const catalogId = await wgbAotCatalogId(archive, romRoot);
    const dir = await catalogDir(catalogId, false);
    if (!dir) throw new Error("No local AOT cache for this bundle. Launch this WGB with WWT first.");
    const entries: WgbAotEntry[] = [];
    const sources: ZipStreamEntry[] = [];
    const keys = [];
    for await (const [key] of dir.entries()) if (WGB_AOT_CACHE_KEY.test(key)) keys.push(key);
    let total = 0;
    for (const key of keys.sort()) {
        const file = await getPeAotFile(key);
        if (!file || file.size > WGB_LAYER_MAX_MEMBER || total + file.size > WGB_LAYER_MAX_BYTES) continue;
        const raw = new Uint8Array(await file.arrayBuffer());
        const decoded = await decodePeAotFile(raw);
        if (!decoded || !WebAssembly.validate(decoded.bytes)) continue;
        entries.push({ key, size: raw.length, sha256: await wgbLayerHash(raw) });
        sources.push({ name: aotEntryName(key), source: new BlobSource(file) });
        total += raw.length;
        if (entries.length >= WGB_LAYER_MAX_ENTRIES) break;
    }
    if (!entries.length) throw new Error("No usable AOT cache entries. Run the game again before baking its AOT layer.");
    const keysForSigning = await browserSigner(true);
    if (!keysForSigning) throw new Error("Browser AOT signing storage is unavailable");
    const layer: Omit<WgbAotLayer, "signature"> = {
        kind: "wwt-pe-aot", baseId: await wgbLayerBaseId(archive, romRoot), catalogId,
        signer: toHex(await crypto.subtle.exportKey("raw", keysForSigning.publicKey)), entries,
    };
    const signature = toHex(await crypto.subtle.sign("Ed25519", keysForSigning.privateKey, aotSigningBytes(layer)));
    sources.unshift({ name: WGB_LAYERS_INDEX, source: new BufferSource(encodeLayerIndex({ ...layer, signature }, await contentLayerIds(archive))) });
    return sources;
}
