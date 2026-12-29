import { ZipArchive, BlobSource, type ZipEntry } from "@bottleship/formats/zip";
import { readLayerFile, wantedLayers, type LoadedLayer } from "@bottleship/formats/wgb/content-layers";
import { guestFiles, guestPathOf } from "@bottleship/formats/wgb/layers";
import { MAX_WGB_MANIFEST_BYTES, WGB_ZIP_OPTIONS } from "@bottleship/formats/wgb/limits";
import { bundleProcessorAdvice } from "@bottleship/repack/processor-advice";
import { asBlobPart } from "./dom-buffer";
import { readBundleLayers } from "./worker/runtime/filesystem/bundle-names";
import { openLayerFiles, removeLayerFiles, writeLayerFile } from "./worker/runtime/filesystem/layer-files";

/** A bring-your-own bundle the user has added — lives in OPFS bottleship/wgb-cache/. */
export interface AddedGame {
  /** OPFS cache filename / key (e.g. "morrowind.wgb"). */
  key: string;
  /** Display name from the bundle's manifest, or a prettified filename. */
  name: string;
  /** URL whose basename is the cache key → worker's load_bundle{url} hits the cached copy. */
  url: string;
  /** From manifest.meta (WgbMeta), when the bundle carries it. */
  developer?: string;
  year?: number;
  /** Object URL for the in-bundle cover image (manifest.meta.cover), if present. */
  coverUrl?: string;
  /** Titles of the active patches, mods and languages, if the bundle has any to choose from. */
  layers?: string[];
}

/** Partial manifest override authored in the editor (deep-merged onto the bundle at load). */
export interface ManifestOverride {
  name?: string;
  entrypoint?: string;
  args?: string;
  emulator?: Record<string, unknown>;
  /** Ids of the chosen content layers (docs/wgb-layers.md). The editor of the manifest does not touch them. */
  layers?: string[];
}

const MAX_COVER_BYTES = 16 * 1024 * 1024;
const OVERRIDES_FILE = "_manifest-overrides.json";

/** Read manifest.json from a .wgb without loading the whole file (tail + entry only). */
async function readManifest(file: File): Promise<Record<string, any> | null> {
  try {
    const archive = new ZipArchive(new BlobSource(file), WGB_ZIP_OPTIONS);
    await archive.init();
    const entry = archive.getEntry("manifest.json");
    if (!entry) return null;
    return JSON.parse(new TextDecoder().decode(await archive.readEntry(entry, MAX_WGB_MANIFEST_BYTES)));
  } catch {
    return null; // not a readable wgb / locked by a running game
  }
}

/** Cover object URLs by cache key — reused across refreshes, revoked when the bundle changes. */
const coverUrlCache = new Map<string, { stamp: string; url: string }>();

/**
 * Manifest + in-bundle cover for a library card, in one archive session.
 * The cover (manifest.meta.cover, ROM-relative e.g. "rom/cover.png" or "cover.png")
 * is materialized as a cached object URL.
 */
async function readCardMeta(
  key: string,
  file: File,
): Promise<{ manifest: Record<string, any> | null; coverUrl?: string; layers?: LoadedLayer[] }> {
  try {
    const archive = new ZipArchive(new BlobSource(file), WGB_ZIP_OPTIONS);
    await archive.init();
    const entry = archive.getEntry("manifest.json");
    if (!entry) return { manifest: null };
    const manifest = JSON.parse(new TextDecoder().decode(await archive.readEntry(entry, MAX_WGB_MANIFEST_BYTES)));
    const layers = await readBundleLayers(archive, manifest, await openLayerFiles(key)).catch(() => []);

    const cover = typeof manifest?.meta?.cover === "string" ? manifest.meta.cover : undefined;
    if (!cover) return { manifest, layers };

    const stamp = `${file.size}:${file.lastModified}`;
    const cached = coverUrlCache.get(key);
    if (cached?.stamp === stamp) return { manifest, layers, coverUrl: cached.url };
    if (cached) URL.revokeObjectURL(cached.url);

    const rom = typeof manifest?.rom === "string" ? manifest.rom : "rom";
    const coverEntry =
      archive.getEntry(cover) ?? archive.getEntry(`${rom}/${cover}`.replace(/\/+/g, "/"));
    if (!coverEntry || coverEntry.uncompressedSize > MAX_COVER_BYTES) return { manifest, layers };
    const url = URL.createObjectURL(new Blob([asBlobPart(await archive.readEntry(coverEntry, MAX_COVER_BYTES))]));
    coverUrlCache.set(key, { stamp, url });
    return { manifest, layers, coverUrl: url };
  } catch {
    return { manifest: null };
  }
}

async function bottleshipDir(create = false): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle("bottleship", { create });
}

async function cachedFile(key: string): Promise<File | null> {
  try {
    const cacheDir = await (await bottleshipDir()).getDirectoryHandle("wgb-cache");
    return await (await cacheDir.getFileHandle(key)).getFile();
  } catch {
    return null;
  }
}

/** Load the full per-bundle override DB ({ "<key>": {…} }). */
export async function loadOverrides(): Promise<Record<string, ManifestOverride>> {
  try {
    const fh = await (await bottleshipDir()).getFileHandle(OVERRIDES_FILE);
    const db = JSON.parse(await (await fh.getFile()).text());
    return db && typeof db === "object" ? db : {};
  } catch {
    return {};
  }
}

async function changeOverride(key: string, change: (old: ManifestOverride) => ManifestOverride): Promise<void> {
  const db = await loadOverrides();
  db[key] = change(db[key] ?? {});
  if (!Object.keys(db[key]).length) delete db[key];
  const dir = await bottleshipDir(true);
  const fh = await dir.getFileHandle(OVERRIDES_FILE, { create: true });
  const w = await fh.createWritable();
  await w.write(new TextEncoder().encode(JSON.stringify(db, null, 2)));
  await w.close();
}

/** Write (or clear, when `patch` is null) the manifest edits for one bundle. The choice of layers stays. */
export const saveOverride = (key: string, patch: ManifestOverride | null): Promise<void> =>
  changeOverride(key, ({ layers }) => ({ ...patch, ...(layers && { layers }) }));

/** Write the choice of layers for one bundle, or go back to its default ones when `layers` is null. */
export const saveLayerChoice = (key: string, layers: string[] | null): Promise<void> =>
  changeOverride(key, ({ layers: _, ...edits }) => ({ ...edits, ...(layers && { layers }) }));

/** The layers of a bundle, the files they lie on, and the player's choice if there is one. */
export interface LayerSettings {
  layers: LoadedLayer[];
  files: Map<string, ZipEntry>;
  chosen?: string[];
  /** Ids of the layers that are files of their own. */
  added: string[];
  /** The program that the bundle starts, as a path on the guest's drive C:. */
  program: string;
}

export async function readLayerSettings(key: string): Promise<LayerSettings> {
  const file = await cachedFile(key);
  if (!file) throw new Error("the game is not in this library, or it is running");
  const archive = new ZipArchive(new BlobSource(file), WGB_ZIP_OPTIONS);
  await archive.init();
  const manifest = await getEffectiveManifest(key), beside = await openLayerFiles(key);
  const layers = await readBundleLayers(archive, manifest, beside), { rom = "assets", entrypoint = "" } = manifest;
  return {
    layers,
    files: guestFiles(archive, rom),
    chosen: (await loadOverrides())[key]?.layers,
    added: [...beside.keys()],
    program: guestPathOf(entrypoint, rom) ?? "",
  };
}

/** Puts a `.wgbl` with this layer beside a bundle, in place of the one with the same id. */
export async function putLayerFile(key: string, { layers }: LayerSettings, id: string, write: Parameters<typeof writeLayerFile>[2]): Promise<void> {
  const same = layers.find(({ layer }) => layer.id === id)?.layer;
  if (same?.required) throw new Error(`The game does not work without its own "${same.title}", so another one cannot take its place.`);
  await writeLayerFile(key, id, write);
}

/** Adds a layer that is a `.wgbl` already, and returns its id. */
export async function addLayerFile(key: string, settings: LayerSettings, file: File): Promise<string> {
  const { layer } = await readLayerFile(new ZipArchive(new BlobSource(file), WGB_ZIP_OPTIONS));
  await putLayerFile(key, settings, layer.id, (out) => file.stream().pipeTo(out, { preventClose: true }));
  return layer.id;
}

/** Removes a layer that is a file of its own, or all of them when their bundle goes. The choice forgets them. */
export async function removeAddedLayers(key: string, id?: string): Promise<void> {
  const ids = id === undefined ? [...(await openLayerFiles(key)).keys()] : [id];
  await removeLayerFiles(key, id);
  const chosen = (await loadOverrides())[key]?.layers;
  if (chosen?.some((id) => ids.includes(id))) await saveLayerChoice(key, chosen.filter((id) => !ids.includes(id)));
}

/** Bundle manifest deep-merged with its override — what the editor shows and the loader applies. */
export async function getEffectiveManifest(key: string): Promise<Record<string, any>> {
  const file = await cachedFile(key);
  const base = (file && (await readManifest(file))) ?? {};
  const ov = (await loadOverrides())[key];
  return ov ? deepMerge(base, ov as Record<string, any>) : base;
}

/** Whether a second guest processor is worth a try, null if the bundle cannot be read now. */
export async function getProcessorAdvice(key: string): Promise<string | null> {
  const file = await cachedFile(key);
  if (!file) return null;
  try {
    const archive = new ZipArchive(new BlobSource(file), WGB_ZIP_OPTIONS);
    await archive.init();
    return (await bundleProcessorAdvice(archive)).text;
  } catch {
    return null;
  }
}

function deepMerge(a: Record<string, any>, b: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = Array.isArray(a) ? [...a] : { ...a };
  for (const k of Object.keys(b)) {
    const v = b[k];
    out[k] =
      v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])
        ? deepMerge(out[k], v)
        : v;
  }
  return out;
}

function prettifyKey(key: string): string {
  return key
    .replace(/\.wgb$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * List BYO bundles cached in OPFS wgb-cache/. `excludeKeys` drops bundles that are just
 * cached copies of built-in games (so they don't show twice).
 */
export async function listAddedGames(excludeKeys: Set<string> = new Set()): Promise<AddedGame[]> {
  try {
    const cacheDir = await (await bottleshipDir()).getDirectoryHandle("wgb-cache");
    const overrides = await loadOverrides();
    const out: AddedGame[] = [];
    for await (const [name, handle] of (cacheDir as any).entries()) {
      if (handle.kind !== "file") continue;
      if (!name.toLowerCase().endsWith(".wgb")) continue;
      if (excludeKeys.has(name.toLowerCase())) continue;
      const file = await (handle as FileSystemFileHandle).getFile();
      const overrideName = overrides[name]?.name?.trim();
      const { manifest, coverUrl, layers } = await readCardMeta(name, file);
      const active = wantedLayers(layers?.map(({ layer }) => layer) ?? [], overrides[name]?.layers);
      const manifestName = manifest?.name;
      const display = overrideName || (typeof manifestName === "string" && manifestName.trim()) || prettifyKey(name);
      const meta = manifest?.meta ?? {};
      out.push({
        key: name,
        name: display,
        url: `/apps/byo/${name}`,
        ...(typeof meta.developer === "string" ? { developer: meta.developer } : {}),
        ...(typeof meta.year === "number" ? { year: meta.year } : {}),
        ...(coverUrl ? { coverUrl } : {}),
        ...(layers?.length ? { layers: layers.filter(({ layer }) => active.includes(layer.id)).map(({ layer }) => layer.title) } : {}),
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  } catch {
    return []; // no cache dir yet / OPFS unavailable
  }
}

export async function removeAddedGame(key: string): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const bottleship = await root.getDirectoryHandle("bottleship");
  const cacheDir = await bottleship.getDirectoryHandle("wgb-cache");
  await cacheDir.removeEntry(key);
  await removeAddedLayers(key);
}
