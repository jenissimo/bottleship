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
import { getContainerDir, MAX_SAVE_CONTENT_BYTES, PERSISTENT_ROOT_FILES, SHADOW_INDEX_FILE } from "./container-store";
import { Logger, LogCategory } from "../../core/logger";
import { asWriteChunk } from "../../../dom-buffer";

/** Recursively collect every file under a directory handle into `out` keyed by posix relpath. */
async function collectDir(dir: FileSystemDirectoryHandle, prefix: string, out: Map<string, Uint8Array>): Promise<void> {
    for await (const [name, handle] of (dir as any).entries()) {
        const rel = prefix ? `${prefix}/${name}` : name;
        if (handle.kind === "file") {
            const file = await (handle as FileSystemFileHandle).getFile();
            out.set(rel, new Uint8Array(await file.arrayBuffer()));
        } else {
            await collectDir(handle as FileSystemDirectoryHandle, rel, out);
        }
    }
}

/**
 * Export a game's persistent layer as a store-only ZIP (overlay/** + registry.json + meta.json + CoW tombstones).
 * Returns null if the container doesn't exist (nothing saved yet).
 */
export async function exportContainer(gameId: string): Promise<Uint8Array | null> {
    const container = await getContainerDir(gameId, false);
    if (!container) return null;

    const files = new Map<string, Uint8Array>();
    for (const name of PERSISTENT_ROOT_FILES) {
        try {
            const fh = await container.getFileHandle(name);
            const f = await fh.getFile();
            files.set(name, new Uint8Array(await f.arrayBuffer()));
        } catch { /* absent — skip */ }
    }
    try {
        const overlay = await container.getDirectoryHandle("overlay");
        await collectDir(overlay, "overlay", files);
    } catch { /* no overlay yet */ }

    if (files.size === 0) return null;
    Logger.log(LogCategory.SYSTEM, `save-export: "${gameId}" → ${files.size} files`);
    return buildZip(files);
}

const MAX_SAVE_INDEX_BYTES = 16 * 1024 * 1024;
const MAX_SAVE_ARCHIVE_BYTES = MAX_SAVE_CONTENT_BYTES + 2 * MAX_SAVE_INDEX_BYTES;

export async function readSaveArchive(data: Uint8Array | Blob): Promise<Map<string, Uint8Array>> {
    const source = data instanceof Blob ? new BlobSource(data) : new BufferSource(data);
    if (source.size > MAX_SAVE_ARCHIVE_BYTES) throw new Error("Save archive exceeds the download size limit");
    const archive = new ZipArchive(source, { maxIndexBytes: MAX_SAVE_INDEX_BYTES });
    await archive.init();

    const paths = new Map<string, ZipEntry>();
    const directories = new Set<string>();
    let totalBytes = 0;
    for (const entry of archive.listEntries()) {
        if (archive.hasDuplicateEntry(entry.name)) throw new Error(`Duplicate save archive path: ${entry.name}`);
        const normalized = entry.name.replace(/\\/g, "/");
        const directory = entry.isDirectory || normalized.endsWith("/");
        const path = directory ? normalized.slice(0, -1) : normalized;
        const parts = path.split("/");
        const validPath = parts.every(part => part && part !== "." && part !== ".." && !/[\x00-\x1f\x7f]/.test(part));
        const persistentRoot = !directory && PERSISTENT_ROOT_FILES.includes(path);
        const withinOverlay = parts[0] === "overlay" && (directory || parts.length > 1);
        if (!validPath || !(persistentRoot || withinOverlay)) throw new Error(`Invalid save archive path: ${entry.name}`);
        if (directory) directories.add(path);
        else {
            if (paths.has(path)) throw new Error(`Duplicate save archive path: ${path}`);
            paths.set(path, entry);
            if (entry.uncompressedSize > MAX_SAVE_CONTENT_BYTES - totalBytes) {
                throw new Error("Save archive exceeds the unpacked size limit");
            }
            totalBytes += entry.uncompressedSize;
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
    if (!files.has(SHADOW_INDEX_FILE)) {
        try { await container.removeEntry(SHADOW_INDEX_FILE); }
        catch (error) { if ((error as DOMException).name !== "NotFoundError") throw error; }
    }
    return files.size;
}

export async function importContainer(gameId: string, zipBytes: Uint8Array): Promise<number> {
    const files = await readSaveArchive(zipBytes);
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
export async function syncPush(gameId: string): Promise<boolean> {
    if (!activeSyncProvider) return false;
    const blob = await exportContainer(gameId);
    if (!blob) return false;
    await activeSyncProvider.push(gameId, blob);
    return true;
}

/** Pull remote save state into the local container (no-op if none configured / nothing remote). */
export async function syncPull(gameId: string): Promise<boolean> {
    if (!activeSyncProvider) return false;
    const blob = await activeSyncProvider.pull(gameId);
    if (!blob) return false;
    await importContainer(gameId, blob);
    return true;
}
