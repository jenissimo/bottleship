/** The content layers of a bundle at the start of the game (docs/wgb-layers.md). */
import { resolveGameId } from "@bottleship/formats/wgb/container-id";
import { joinGuestPath, readContentLayers, readPathFields, resolveLayers, type ContentLayer } from "@bottleship/formats/wgb/content-layers";
import { normalizeWgbZipPath } from "@bottleship/formats/wgb/layers";
import { MAX_WGB_ENTRYPOINT_BYTES } from "@bottleship/formats/wgb/limits";
import type { ZipEntry } from "@bottleship/formats/zip";
import { storedPathReader, storedTextReader, type StoredTextReader } from "./stored-text";
import { buildRomIndex, type WgbBundle } from "./wgb-loader";

export interface BundleLayers {
    active: ContentLayer[];
    /** What the guest sees, by path below C:\ as it is spelled. */
    files: Map<string, ZipEntry>;
    /** Every path that the active layers change, in lower case, with the bundle's own file if it has one. */
    covered: Map<string, ZipEntry | undefined>;
    warnings: string[];
}

const guestPath = (dir: string, path: string) => `C:\\${joinGuestPath(dir, path).replaceAll("/", "\\")}`;
const append = <T>(list: T[] | undefined, more: readonly T[] | undefined) => more?.length ? [...(Array.isArray(list) ? list : []), ...more] : list;
/** "C:\Game\game.cfg" of a manifest as a path in the bundle. */
const bundlePath = (path: unknown) => typeof path === "string" ? path.replace(/^c:/i, "").replace(/[\\/]+/g, "/").replace(/^\//, "").toLowerCase() : "";

/** Names in the bundle that were stored as Western letters become the ones of its code page (stored-text.ts). */
function restoreBundleNames({ archive, manifest }: WgbBundle): StoredTextReader | undefined {
    const read = storedPathReader(manifest.emulator?.codepage ?? 0);
    if (!read) return;
    archive.renameEntries(read);
    readPathFields(manifest, ["entrypoint"], read);
    readPathFields(manifest.emulator, ["workingDir", "createDirs", "cdPath", "deleteOnBoot", "ephemeral", "persist", "prefetch"], read);
    for (const file of manifest.emulator?.writeFiles ?? []) file.path = read(file.path);
    return read;
}

/**
 * Changes the bundle to what the chosen layers make of it, and refuses a choice that does not fit.
 * Without a choice the default layers are active. Without layers only the names can change.
 */
export async function applyLayers(bundle: WgbBundle, chosen?: readonly string[]): Promise<void> {
    const { archive, manifest } = bundle, ownPage = manifest.emulator?.codepage;
    const readPath = restoreBundleNames(bundle);
    bundle.readStoredText = storedTextReader(ownPage ?? 0) ?? undefined;
    const layers = await readContentLayers(archive, readPath);
    if (!layers.length && !chosen?.length) return;
    const romRoot = manifest.rom ?? "assets";
    const base = buildRomIndex(archive, romRoot);
    const plan = resolveLayers(base, layers, chosen);
    const refused = plan.problems.filter(({ refuse }) => refuse);
    if (refused.length) throw new Error(refused.map(({ text }) => text).join(" "));

    const own = new Map([...base].map(([path, file]) => [path.toLowerCase(), file]));
    const covered: BundleLayers["covered"] = new Map();
    for (const [key, { file }] of plan.files) if (own.get(key) !== file) covered.set(key, own.get(key));
    for (const [key, file] of own) if (!plan.files.has(key)) covered.set(key, file);
    bundle.layers = {
        active: plan.active.map(({ layer }) => layer),
        files: new Map([...plan.files.values()].map(({ path, file }) => [path, file])),
        covered,
        warnings: plan.problems.map(({ text }) => text),
    };
    if (!plan.active.length) return;

    // An id that comes from the name of the program must not change with it: it names the save folder.
    manifest.gameId = resolveGameId(manifest);
    manifest.layers = plan.active.map(({ layer: { id, version } }) => version ? `${id} ${version}` : id);
    const emulator = manifest.emulator ??= {};
    // A file that a layer brings is not the one that the author of the manifest wanted to change.
    emulator.writeFiles = emulator.writeFiles?.filter(({ path }) => !plan.files.get(bundlePath(path))?.layer);
    const root = normalizeWgbZipPath(romRoot).replace(/\/*$/, "/");
    const entrypoint = normalizeWgbZipPath(manifest.entrypoint);
    const bundled = entrypoint.toLowerCase().startsWith(root.toLowerCase()) ? entrypoint.slice(root.length) : undefined;
    let program = bundled;
    for (const { layer, dir } of plan.active) {
        if (layer.args) manifest.args = manifest.args ? `${manifest.args} ${layer.args}` : layer.args;
        if (layer.exe !== undefined) program = joinGuestPath(dir, layer.exe);
        if (layer.workingDir !== undefined) emulator.workingDir = guestPath(dir, layer.workingDir);
        Object.assign(emulator, layer.locale);
        emulator.createDirs = append(emulator.createDirs, layer.createDirs?.map(path => guestPath(dir, path)));
        emulator.appDirDlls = append(emulator.appDirDlls, layer.appDirDlls);
    }
    // With another page the game asks for its files by the names that they were stored under.
    if (emulator.codepage !== ownPage) bundle.readStoredText = undefined;
    if (program === undefined) return;
    const image = plan.files.get(program.toLowerCase());
    if (!image) throw new Error(`The active layers remove ${program}, the program that the bundle starts.`);
    if (program === bundled && !image.layer) return;
    manifest.entrypoint = root + image.path;
    bundle.entrypointBytes = await archive.readEntry(image.file, MAX_WGB_ENTRYPOINT_BYTES);
}
