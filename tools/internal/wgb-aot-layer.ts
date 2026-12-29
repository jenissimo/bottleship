import { open, unlink } from "node:fs/promises";
import { BlobSource, ZipArchive } from "@bottleship/formats/zip";
import {
    aotLayerSources, attachAotLayer, isWgbContentMember, isWgbLayerMember, readAotLayer, readAotLayerEntry, verifyAotLayer,
} from "@bottleship/formats/wgb/layers";
import { writeZipStream, type ZipStreamEntry } from "@bottleship/formats/wgb/zip-stream";

export async function openZip(path: string): Promise<ZipArchive> {
    const file = Bun.file(path);
    if (!await file.exists()) throw new Error(`File not found: ${path}`);
    const archive = new ZipArchive(new BlobSource(file));
    await archive.init();
    return archive;
}

export async function saveZip(path: string, entries: ZipStreamEntry[]): Promise<void> {
    const file = await open(path, "wx");
    try {
        await writeZipStream(entries, { async write(bytes, at) {
            for (let done = 0; done < bytes.length;) {
                const { bytesWritten } = await file.write(bytes, done, bytes.length - done, at + done);
                if (!bytesWritten) throw new Error(`Short write to ${path}`);
                done += bytesWritten;
            }
        } });
        await file.close();
    } catch (error) {
        await file.close().catch(() => {});
        await unlink(path).catch(() => {});
        throw error;
    }
}

export async function exportWgbAot(input: string, output: string): Promise<void> {
    const archive = await openZip(input);
    const layer = await readAotLayer(archive);
    if (!layer || !await verifyAotLayer(layer, new Set([layer.signer]))) throw new Error("No valid baked AOT layer found");
    for (const entry of layer.entries) {
        if (!await readAotLayerEntry(archive, entry)) throw new Error(`Invalid or missing AOT payload: ${entry.key}`);
    }
    await saveZip(output, aotLayerSources(archive, layer));
    console.log(`Exported ${layer.entries.length} AOT entries to ${output}`);
    console.log(`AOT signer (Ed25519 public key): ${layer.signer}`);
}

export async function bakeWgbAot(input: string, layerPath: string, output: string): Promise<void> {
    const [base, sidecar] = await Promise.all([openZip(input), openZip(layerPath)]);
    const manifestEntry = base.getEntry("manifest.json");
    if (!manifestEntry || base.hasDuplicateEntry("manifest.json") || manifestEntry.compression !== 0 ||
        manifestEntry.compressedSize !== manifestEntry.uncompressedSize || manifestEntry.uncompressedSize > 1024 * 1024) {
        throw new Error("Missing or invalid WGB manifest.json");
    }
    const manifest = JSON.parse(new TextDecoder().decode(await base.readEntry(manifestEntry))) as { rom?: unknown };
    const romRoot = typeof manifest?.rom === "string" ? manifest.rom : "assets";
    const entries: ZipStreamEntry[] = [];
    for (const entry of base.listEntries()) {
        if ((isWgbLayerMember(entry.name) && !isWgbContentMember(entry.name)) || entry.isDirectory) continue;
        if (entry.compression !== 0 || entry.uncompressedSize !== entry.compressedSize) {
            throw new Error("Baking an AOT layer requires a store-only WGB");
        }
        if (base.hasDuplicateEntry(entry.name)) throw new Error(`Duplicate WGB member: ${entry.name}`);
        entries.push({ name: entry.name, source: {
            size: entry.uncompressedSize,
            readRange: (start, end) => base.readEntryRange(entry, start, end - start),
        } });
    }
    entries.push(...await attachAotLayer(base, romRoot, sidecar));
    await saveZip(output, entries);
    console.log(`Baked AOT layer into ${output}`);
}
