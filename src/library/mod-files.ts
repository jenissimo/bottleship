/** The files of a mod, a patch or a language as the player has them, in a folder or a ZIP, and the layer made of them. */
import { joinGuestPath, resolveLayers, type ContentLayer, type LayerFile, type LayerPlan } from "@bottleship/formats/wgb/content-layers";
import { buildLayer, layerFileEntries } from "@bottleship/formats/wgb/layer-build";
import { normalizeWgbZipPath } from "@bottleship/formats/wgb/layers";
import { WGB_ZIP_OPTIONS } from "@bottleship/formats/wgb/limits";
import { crc32Of, writeZipStream } from "@bottleship/formats/wgb/zip-stream";
import { BlobSource, ZipArchive, type ZipSource } from "@bottleship/formats/zip";
import { asWriteChunk } from "../dom-buffer";
import { putLayerFile, type LayerSettings } from "../wgb-library";
import { walkDirectory } from "../worker/runtime/filesystem/directory-files";

export interface ModFile extends LayerFile { crc32?: number; open(): ZipSource }
export interface ModFiles {
  /** The name of the folder or the ZIP. */
  name: string;
  files: Map<string, ModFile>;
  emptyDirs: string[];
}
export type Game = LayerPlan<LayerFile>["files"];

export async function readModFolder(folder: FileSystemDirectoryHandle): Promise<ModFiles> {
  const { files, emptyDirs } = await walkDirectory(folder);
  if (!files.size) throw new Error("That folder is empty.");
  return { name: folder.name, emptyDirs, files: new Map([...files].map(([path, file]) => [path, { uncompressedSize: file.size, open: () => new BlobSource(file) }])) };
}

export async function readModZip(file: File): Promise<ModFiles> {
  const archive = new ZipArchive(new BlobSource(file), WGB_ZIP_OPTIONS);
  try { await archive.init(); }
  catch { throw new Error(`"${file.name}" is not a ZIP. Unpack it and choose the folder with its files.`); }
  if (archive.getEntry("manifest.json") && /\.wgb$/i.test(file.name)) throw new Error(`"${file.name}" is a game. Add it with "Add a game".`);
  const files = new Map<string, ModFile>(), dirs = new Set<string>(), used = new Set<string>();
  for (const entry of archive.listEntries()) {
    const path = normalizeWgbZipPath(entry.name).replace(/\/$/, "");
    if (/(^|\/)(__MACOSX|\.DS_Store)(\/|$)/.test(path)) continue;
    if (path.includes("\ufffd")) throw new Error(`The file names in "${file.name}" are not readable here. Unpack it and choose the folder with its files.`);
    if (entry.isDirectory) dirs.add(path);
    else files.set(path, { uncompressedSize: entry.uncompressedSize, crc32: entry.crc32, open: () => archive.openEntry(entry) });
    used.add(path.split("/").slice(0, -1).join("/"));
  }
  if (!files.size) throw new Error(`There are no files in "${file.name}".`);
  return { name: file.name.replace(/\.[^.]*$/, ""), files, emptyDirs: [...dirs].filter((dir) => !used.has(dir)) };
}

/** What a new layer lies on: the game with the patches that are switched on. */
export function gameBelow({ files, layers }: LayerSettings, chosen: readonly string[]): Game {
  const patches = layers.filter(({ layer }) => layer.kind === "patch");
  return resolveLayers<LayerFile>(files, patches, chosen.filter((id) => patches.some(({ layer }) => layer.id === id))).files;
}

/** Writes the layer beside the bundle. `from` is the folder of the mod that becomes the folder `draft.dir` of the game. */
export async function createLayerFile(
  key: string, settings: LayerSettings, game: Game, draft: ContentLayer, mod: ModFiles, from: string,
  onProgress: (percent: number) => void, signal: AbortSignal,
): Promise<void> {
  const prefix = from && `${from}/`, brought = new Map([...mod.files].filter(([path]) => path.startsWith(prefix)).map(([path, file]) => [path.slice(prefix.length), file]));
  for (const [path, file] of brought) {
    const there = game.get(joinGuestPath(draft.dir ?? "", path).toLowerCase());
    // Only a file of the same size can be the same one.
    if (file.crc32 === undefined && there?.file.uncompressedSize === file.uncompressedSize) file.crc32 = await crc32Of(file.open());
    signal.throwIfAborted();
  }
  const createDirs = mod.emptyDirs.filter((dir) => dir.startsWith(prefix)).map((dir) => dir.slice(prefix.length));
  const layer = buildLayer({ ...draft, createDirs: createDirs.length ? createDirs : undefined }, brought, game, settings.program);
  const total = [...layer.files.values()].reduce((sum, file) => sum + file.uncompressedSize, 0);
  await putLayerFile(key, settings, draft.id, (out) => writeZipStream(layerFileEntries(layer, (file) => file.open()), {
    async write(bytes, at) {
      signal.throwIfAborted();
      await out.seek(at);
      await out.write(asWriteChunk(bytes));
    },
  }, (done) => onProgress(total ? Math.min(99, Math.round(done / total * 100)) : 0)));
}
