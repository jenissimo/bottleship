import { expect, mock, spyOn, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { BufferSource, ZipArchive } from "@bottleship/formats/zip";
import { buildZip } from "@bottleship/formats/wgb/zip-build";
import { SabIoSource } from "../../src/worker/runtime/filesystem/sab-io-source";
import { WgbCache } from "../../src/worker/runtime/filesystem/wgb-cache";
import { readEntrypointBytes, WgbLoader } from "../../src/worker/runtime/filesystem/wgb-loader";

const encoder = new TextEncoder();

test("WGB loads the manifest, registry and entrypoint within their limits", async () => {
    const entrypoint = new Uint8Array([0x4d, 0x5a]);
    const blob = new Blob([buildZip(new Map([
        ["manifest.json", encoder.encode(JSON.stringify({ entrypoint: "rom\\game.exe", registry: "registry.json" }))],
        ["registry.json", encoder.encode("[]")],
        ["rom/game.exe", entrypoint],
    ]))]);
    const bundle = await WgbLoader.fromBlob(blob);
    expect(bundle.registry).toEqual([]);
    expect(bundle.entrypointBytes).toEqual(entrypoint);
});

test("WGB rejects an oversized manifest before parsing it", async () => {
    const blob = new Blob([buildZip(new Map([["manifest.json", new Uint8Array(1024 * 1024 + 1)]]))]);
    await expect(WgbLoader.fromBlob(blob)).rejects.toThrow("manifest.json exceeds the");
});

test("a single-file game of 180 MB is within the entrypoint limit, one above 256 MB is not", async () => {
    const archive = new ZipArchive(new BufferSource(buildZip(new Map([["rom/game.exe", new Uint8Array([0x4d, 0x5a])]]))));
    await archive.init();
    const entry = archive.getEntry("rom/game.exe")!;
    const read = spyOn(archive, "readEntryRange").mockResolvedValue(new Uint8Array([0x4d, 0x5a]));
    entry.uncompressedSize = entry.compressedSize = 188_000_000;
    await expect(readEntrypointBytes(archive, "rom\\game.exe")).resolves.toEqual(new Uint8Array([0x4d, 0x5a]));
    entry.uncompressedSize = entry.compressedSize = 256 * 1024 * 1024 + 1;
    await expect(readEntrypointBytes(archive, "rom\\game.exe")).rejects.toThrow("rom/game.exe exceeds the");
    read.mockRestore();
});

test("bounded ZIP reads stop when DEFLATE output exceeds its declared length", async () => {
    const input = encoder.encode("small fixture payload");
    const archive = new ZipArchive(new BufferSource(buildZip(new Map([["fixture", new Uint8Array(deflateRawSync(input))]]))));
    await archive.init();
    const entry = { ...archive.getEntry("fixture")!, compression: 8, uncompressedSize: input.length };
    await expect(archive.readEntry(entry, input.length)).resolves.toEqual(input);
    await expect(archive.readEntry({ ...entry, uncompressedSize: input.length - 1 }, input.length))
        .rejects.toThrow("DEFLATE");
});


test("ZIP rejects an index above the configured limit before parsing", async () => {
    const zip = buildZip(new Map([["fixture", new Uint8Array()]]));
    const archive = new ZipArchive(new BufferSource(zip), { maxIndexBytes: 16 });
    await expect(archive.init()).rejects.toThrow("central directory exceeds the 16-byte read limit");
});

test("an archive rejected on a URL's range path is not fetched in full", async () => {
    const source = new BufferSource(buildZip(new Map([["manifest.json", new Uint8Array(1024 * 1024 + 1)]])));
    const closeAsync = mock(async () => {});
    const restore = [
        spyOn(SabIoSource, "create").mockResolvedValue(Object.assign(source, { closeAsync }) as unknown as SabIoSource),
        spyOn(WgbCache, "openSyncSourceForUrl").mockResolvedValue(null),
        spyOn(WgbCache, "get").mockResolvedValue(null),
        spyOn(WgbCache, "downloadToSyncSource").mockResolvedValue(null),
        spyOn(WgbCache, "downloadWithProgress").mockResolvedValue(new Uint8Array()),
    ];
    try {
        await expect(WgbLoader.fromUrl("https://example.invalid/fixture.wgb")).rejects.toThrow("manifest.json exceeds the");
        expect(closeAsync).toHaveBeenCalledTimes(1);
        expect(WgbCache.downloadToSyncSource).not.toHaveBeenCalled();
        expect(WgbCache.downloadWithProgress).not.toHaveBeenCalled();
    } finally {
        for (const spy of restore) spy.mockRestore();
    }
});
