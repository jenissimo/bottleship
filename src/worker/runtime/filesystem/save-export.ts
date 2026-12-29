/**
 * Per-container save export / import + cloud-sync seam (Stage 5).
 *
 * A game container's PERSISTENT layer (its `overlay/` save tree + `registry.json` + `meta.json`) is
 * small and lives under one OPFS root, so backing it up is just zipping that subtree. This gives:
 *   - local Download/Restore of saves (no OAuth),
 *   - a `SyncProvider` seam so a cloud adapter (Dropbox/Drive/WebDAV — DEFERRED) only has to move the
 *     same store-only zip blob; the emulator core never learns which backend.
 *
 * The ROM (the .wgb) is deliberately NOT included — saves travel, game files don't.
 */
import { buildZip, crc32 } from "@bottleship/formats/wgb/zip-build";
import { BlobSource, BufferSource, ZipArchive, type ZipEntry } from "@bottleship/formats/zip";
import {
    getContainerDir, LAYER_STATE_FILE, MAX_SAVE_CONTENT_BYTES, PERSISTENT_DIRS, PERSISTENT_ROOT_FILES, SHADOW_INDEX_FILE,
} from "./container-store";
import { OVERLAY_JOURNAL_FILES, readLeftoverRecords, type JournalRecord } from "./overlay-journal";
import { Logger, LogCategory } from "../../core/logger";
import { asWriteChunk } from "../../../dom-buffer";

export interface SaveLimits {
    readonly contentBytes: number;
    readonly indexBytes: number;
}

const MAX_SAVE_INDEX_BYTES = 16 * 1024 * 1024;
export const SAVE_LIMITS: SaveLimits = { contentBytes: MAX_SAVE_CONTENT_BYTES, indexBytes: MAX_SAVE_INDEX_BYTES };

function maxSaveArchiveBytes(limits: SaveLimits): number {
    return limits.contentBytes + 2 * limits.indexBytes;
}

export class SaveBudget {
    private used = 0;
    constructor(private readonly limits: SaveLimits = SAVE_LIMITS) {}

    take(bytes: number): void {
        if (bytes > this.limits.contentBytes - this.used) {
            throw new Error("Save data exceeds the unpacked size limit");
        }
        this.used += bytes;
    }
}

export interface CollectOptions {
    readonly limits?: SaveLimits;
    readonly skipLocked?: boolean;
}

async function collectDir(
    dir: FileSystemDirectoryHandle,
    prefix: string,
    out: Map<string, Uint8Array>,
    budget: SaveBudget,
    skipLocked: boolean,
): Promise<void> {
    for await (const [name, handle] of (dir as any).entries()) {
        const rel = prefix ? `${prefix}/${name}` : name;
        if (handle.kind === "file") {
            let file: File;
            try { file = await (handle as FileSystemFileHandle).getFile(); }
            catch (error) { if (skipLocked) continue; throw error; }
            budget.take(file.size);
            try { out.set(rel, new Uint8Array(await file.arrayBuffer())); }
            catch (error) { if (!skipLocked) throw error; }
        } else {
            await collectDir(handle as FileSystemDirectoryHandle, rel, out, budget, skipLocked);
        }
    }
}

export async function collectPersistentFiles(
    container: FileSystemDirectoryHandle,
    options: CollectOptions = {},
): Promise<Map<string, Uint8Array>> {
    const budget = new SaveBudget(options.limits ?? SAVE_LIMITS);
    const skipLocked = options.skipLocked ?? false;
    const files = new Map<string, Uint8Array>();
    for (const name of PERSISTENT_ROOT_FILES) {
        let file: File;
        try { file = await (await container.getFileHandle(name)).getFile(); }
        catch { continue; }
        budget.take(file.size);
        files.set(name, new Uint8Array(await file.arrayBuffer()));
    }
    for (const name of PERSISTENT_DIRS) {
        let dir: FileSystemDirectoryHandle;
        try { dir = await container.getDirectoryHandle(name); }
        catch { continue; }
        await collectDir(dir, name, files, budget, skipLocked);
    }
    let records: JournalRecord[] = [];
    try { records = await readLeftoverRecords(container); }
    catch (error) { if (!skipLocked) throw error; }
    finishInterruptedSave(files, records);
    return files;
}

/** The tab may have been closed in the middle of a save; the next start of the game would complete it. */
function finishInterruptedSave(files: Map<string, Uint8Array>, records: JournalRecord[]): void {
    const written = new Map<string, { path: string; bytes: Uint8Array; shadowed: boolean }>();
    const removed = new Set<string>();
    const stored = new Map([...files.keys()].map(name => [name.toLowerCase(), name]));
    const nameOf = (path: string) => `overlay/${path[0]!.toUpperCase()}/${path.slice(3).replace(/\\/g, "/")}`;
    for (const { files: changed, forget = [], remove = [] } of records) {
        for (const path of [...forget, ...remove]) written.delete(nameOf(path).toLowerCase());
        for (const path of forget) removed.delete(nameOf(path).toLowerCase());
        for (const path of remove) removed.add(nameOf(path).toLowerCase());
        for (const { path, replace, offset, bytes, shadowed } of changed) {
            const name = nameOf(path), key = name.toLowerCase();
            const before = replace ? undefined : written.get(key)?.bytes ?? files.get(stored.get(key) ?? name);
            const after = new Uint8Array(Math.max(before?.length ?? 0, offset + bytes.length));
            if (before) after.set(before);
            after.set(bytes, offset);
            written.set(key, { path, bytes: after, shadowed });
            removed.delete(key);
        }
    }
    for (const key of [...removed, ...written.keys()]) if (stored.has(key)) files.delete(stored.get(key)!);
    for (const { path, bytes } of written.values()) files.set(nameOf(path), bytes);
    const shadowed = [...written.values()].filter(file => file.shadowed).map(file => file.path.toLowerCase());
    if (shadowed.length === 0) return;
    const index = files.get(SHADOW_INDEX_FILE);
    const known = index ? (JSON.parse(new TextDecoder().decode(index)) as { shadowed: string[] }).shadowed : [];
    files.set(SHADOW_INDEX_FILE, new TextEncoder().encode(JSON.stringify({ shadowed: [...new Set([...known, ...shadowed])] })));
}

export function buildSaveArchive(files: Map<string, Uint8Array>, limits: SaveLimits = SAVE_LIMITS): Uint8Array {
    const budget = new SaveBudget(limits);
    const encoder = new TextEncoder();
    let indexBytes = 0;
    for (const [name, data] of files) {
        budget.take(data.byteLength);
        indexBytes += 46 + encoder.encode(name).length;
    }
    if (indexBytes > limits.indexBytes) throw new Error("Save data exceeds the archive index size limit");
    const zip = buildZip(files);
    if (zip.byteLength > maxSaveArchiveBytes(limits)) throw new Error("Save data exceeds the archive size limit");
    return zip;
}

/**
 * Export a game's persistent layer as a store-only ZIP (overlay/** + registry.json + meta.json + CoW tombstones).
 * Returns null if the container doesn't exist (nothing saved yet).
 */
export async function exportContainer(gameId: string, limits: SaveLimits = SAVE_LIMITS): Promise<Uint8Array | null> {
    const container = await getContainerDir(gameId, false);
    if (!container) return null;

    const files = await collectPersistentFiles(container, { limits });
    if (files.size === 0) return null;
    Logger.log(LogCategory.SYSTEM, `save-export: "${gameId}" → ${files.size} files`);
    return buildSaveArchive(files, limits);
}

export async function readSaveArchive(
    data: Uint8Array | Blob,
    limits: SaveLimits = SAVE_LIMITS,
): Promise<Map<string, Uint8Array>> {
    const source = data instanceof Blob ? new BlobSource(data) : new BufferSource(data);
    if (source.size > maxSaveArchiveBytes(limits)) throw new Error("Save archive exceeds the download size limit");
    const archive = new ZipArchive(source, { maxIndexBytes: limits.indexBytes });
    const budget = new SaveBudget(limits);
    await archive.init();

    const paths = new Map<string, ZipEntry>();
    const directories = new Set<string>();
    for (const entry of archive.listEntries()) {
        if (archive.hasDuplicateEntry(entry.name)) throw new Error(`Duplicate save archive path: ${entry.name}`);
        const normalized = entry.name.replace(/\\/g, "/");
        const directory = entry.isDirectory || normalized.endsWith("/");
        const path = directory ? normalized.slice(0, -1) : normalized;
        const parts = path.split("/");
        const validPath = parts.every(part => part && part !== "." && part !== ".." && !/[\x00-\x1f\x7f]/.test(part));
        const persistentRoot = !directory && PERSISTENT_ROOT_FILES.includes(path);
        const withinDir = PERSISTENT_DIRS.includes(parts[0]!) && (directory || parts.length > 1);
        if (!validPath || !(persistentRoot || withinDir)) throw new Error(`Invalid save archive path: ${entry.name}`);
        if (directory) directories.add(path);
        else {
            if (paths.has(path)) throw new Error(`Duplicate save archive path: ${path}`);
            paths.set(path, entry);
            budget.take(entry.uncompressedSize);
        }
        for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
            directories.add(path.slice(0, i));
        }
    }
    for (const path of directories) {
        if (paths.has(path)) throw new Error(`Conflicting file and directory in save archive: ${path}`);
    }

    const files = new Map<string, Uint8Array>();
    for (const [path, entry] of paths) {
        const bytes = await archive.readEntry(entry, entry.uncompressedSize);
        if (bytes.byteLength !== entry.uncompressedSize || (entry.crc32 !== undefined && crc32(bytes) !== entry.crc32)) {
            throw new Error(`Save archive member is incomplete or damaged: ${path}`);
        }
        files.set(path, bytes);
    }
    return files;
}

export async function restorePersistentFiles(
    container: FileSystemDirectoryHandle,
    files: ReadonlyMap<string, Uint8Array>,
): Promise<number> {
    for (const [path, data] of files) {
        const parts = path.split("/");
        let dir = container;
        for (const part of parts.slice(0, -1)) {
            dir = await dir.getDirectoryHandle(part, { create: true });
        }
        const file = await dir.getFileHandle(parts[parts.length - 1]!, { create: true });
        const writer = await file.createWritable();
        try {
            await writer.write(asWriteChunk(data));
            await writer.close();
        } catch (error) {
            await writer.abort().catch(() => undefined);
            throw error;
        }
    }
    // Commits an interrupted session left behind must not be replayed over the import.
    for (const name of [SHADOW_INDEX_FILE, LAYER_STATE_FILE, ...OVERLAY_JOURNAL_FILES]) {
        if (files.has(name)) continue;
        try { await container.removeEntry(name); }
        catch (error) { if ((error as DOMException).name !== "NotFoundError") throw error; }
    }
    return files.size;
}

export async function importContainer(
    gameId: string,
    zipBytes: Uint8Array,
    limits: SaveLimits = SAVE_LIMITS,
): Promise<number> {
    const files = await readSaveArchive(zipBytes, limits);
    const container = await getContainerDir(gameId, true);
    if (!container) throw new Error("OPFS unavailable: cannot open container for import");
    const written = await restorePersistentFiles(container, files);
    Logger.log(LogCategory.SYSTEM, `save-import: "${gameId}" ← ${written} files`);
    return written;
}

/** Quick integrity check used by sync adapters before pushing a blob. */
export function checksum(bytes: Uint8Array): number {
    return crc32(bytes);
}

/**
 * Cloud-sync seam. A concrete adapter (Dropbox/Drive/WebDAV — deferred)
 * implements pull/push over the per-container export blob from
 * exportContainer/importContainer. Conflict resolution uses the container
 * meta.json `lastModified` (left to the adapter).
 */
export interface SyncProvider {
    readonly name: string;
    /** Fetch the remote save blob for a game, or null if none exists remotely. */
    pull(gameId: string): Promise<Uint8Array | null>;
    /** Upload the local save blob for a game. */
    push(gameId: string, blob: Uint8Array): Promise<void>;
}

let activeSyncProvider: SyncProvider | null = null;
export function setSyncProvider(p: SyncProvider | null): void { activeSyncProvider = p; }
export function getSyncProvider(): SyncProvider | null { return activeSyncProvider; }

/** Push the current local save state to the active provider (no-op if none configured). */
export async function syncPush(gameId: string, limits: SaveLimits = SAVE_LIMITS): Promise<boolean> {
    if (!activeSyncProvider) return false;
    const blob = await exportContainer(gameId, limits);
    if (!blob) return false;
    await activeSyncProvider.push(gameId, blob);
    return true;
}

/** Pull remote save state into the local container (no-op if none configured / nothing remote). */
export async function syncPull(gameId: string, limits: SaveLimits = SAVE_LIMITS): Promise<boolean> {
    if (!activeSyncProvider) return false;
    const blob = await activeSyncProvider.pull(gameId);
    if (!blob) return false;
    await importContainer(gameId, blob, limits);
    return true;
}
