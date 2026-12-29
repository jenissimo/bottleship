/** The names in a bundle, for the start of the game and for its card in the library. */
import { resolveGameId } from "@bottleship/formats/wgb/container-id";
import { readContentLayers, readPathFields, type LoadedLayer } from "@bottleship/formats/wgb/content-layers";
import type { ZipArchive } from "@bottleship/formats/zip";
import { storedPathReader, type StoredTextReader } from "./stored-text";
import type { WgbManifest } from "./wgb-loader";

/** Names that were stored as Western letters become the ones of the bundle's code page (stored-text.ts). */
function restoreBundleNames(archive: ZipArchive, manifest: Partial<WgbManifest>): StoredTextReader | undefined {
    const read = storedPathReader(manifest.emulator?.codepage ?? 0);
    if (!read) return;
    // An id that comes from the name of the program must not change with it: it names the save folder.
    manifest.gameId = resolveGameId(manifest);
    archive.renameEntries(read);
    readPathFields(manifest, ["entrypoint", "rom"], read);
    readPathFields(manifest.meta, ["cover"], read);
    readPathFields(manifest.emulator, ["workingDir", "createDirs", "cdPath", "deleteOnBoot", "ephemeral", "persist", "prefetch"], read);
    for (const file of manifest.emulator?.writeFiles ?? []) file.path = read(file.path);
    return read;
}

/**
 * The content layers of a bundle with those in files of their own (layer-files.ts). The names in the
 * archives and in the manifest are the right ones after that.
 */
export async function readBundleLayers(
    archive: ZipArchive, manifest: Partial<WgbManifest>, beside?: ReadonlyMap<string, ZipArchive>,
): Promise<LoadedLayer[]> {
    return readContentLayers(archive, restoreBundleNames(archive, manifest), beside);
}
