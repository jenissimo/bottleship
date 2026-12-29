/**
 * Content layers: patches, mods and languages that lie on an untouched bundle (docs/wgb-layers.md).
 *
 * A layer changes the list "guest path -> archive entry" and a few settings. This module reads the
 * layers of an archive and decides what the guest sees; it touches no file contents, because size
 * and CRC-32 of every file are in the ZIP directory. The worker, the command line and the page use it.
 */
import type { RegSeed } from "../reg";
import type { ZipArchive, ZipEntry } from "../zip";
import { fnv1aHex } from "./container-id";
import { contentLayerIds, WGB_CONTENT_DIR, WGB_LAYER_ID } from "./layers";

const MAX_DESCRIPTOR_BYTES = 8 * 1024 * 1024;
const MAX_NAMES = 5;
/** Browser storage takes folder names of 255 characters, and the id of the game is in it too. */
const MAX_SET_NAME = 120;

export type LayerKind = "patch" | "mod" | "language";
/** Size and CRC-32 as eight hex digits. */
export type FileStamp = [size: number, crc32: string];

/** `layer.json`. Paths have forward slashes and are relative to `dir`. */
export interface ContentLayer {
    id: string;
    title: string;
    kind: LayerKind;
    version?: string;
    /** At most one layer of a group is active. All languages are one group. */
    group?: string;
    /** Active until the player chooses. */
    default?: boolean;
    /** The bundle does not work without it. */
    required?: boolean;
    /** Whose saves the game uses; a mod has its own unless it says otherwise. */
    saves?: "shared" | "own";
    requires?: string[];
    /** The folder of the game, from the root of the drive. */
    dir?: string;
    /** A file that is in `dir`. Another bundle may have the game in another folder: this file finds it. */
    anchor?: string;
    /** What the author had in place of the layer's files. A file that is not here is a new one. */
    replaces?: Record<string, FileStamp>;
    /** Files that the guest no longer sees. */
    removes?: Record<string, FileStamp>;
    registry?: RegSeed[];
    /** Added to the arguments of the bundle. */
    args?: string;
    exe?: string;
    workingDir?: string;
    locale?: { codepage?: number; oemCodepage?: number; lcid?: number };
    createDirs?: string[];
    appDirDlls?: string[];
}

export interface LayerFile {
    readonly uncompressedSize: number;
    readonly crc32?: number;
}

/** A layer with the files that it brings, by their path below `dir`. */
export interface LoadedLayer<F extends LayerFile = ZipEntry> {
    layer: ContentLayer;
    files: ReadonlyMap<string, F>;
    /** Why a layer from a file of its own cannot be used. */
    broken?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown) => typeof value === "string" && !/[\0-\x1f]/.test(value);
const isFlag = (value: unknown) => typeof value === "boolean";
const listOf = (check: (value: unknown) => boolean) => (value: unknown) => Array.isArray(value) && value.every(check);
const isNumber = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

/** A path that stays below the folder it starts in and that Windows takes as it is spelled. */
export function isLayerPath(value: unknown): value is string {
    return typeof value === "string" && !/[\0-\x1f\\:*?"<>|]/.test(value)
        && value.split("/").every(part => part !== "" && !/[. ]$/.test(part));
}

const isStamps = (value: unknown) => isRecord(value) && Object.entries(value).every(([path, stamp]) => isLayerPath(path) &&
    Array.isArray(stamp) && stamp.length === 2 && isNumber(stamp[0]) && typeof stamp[1] === "string" && /^[0-9a-f]{8}$/.test(stamp[1]));

const REG_TYPES = ["REG_SZ", "REG_DWORD", "REG_BINARY", "REG_MULTI_SZ"];
const isSeed = (value: unknown) => isRecord(value) && isText(value.root) && isText(value.path) && Array.isArray(value.values) &&
    value.values.every(entry => isRecord(entry) && typeof entry.name === "string" && REG_TYPES.includes(entry.type as string) &&
        (entry.type === "REG_DWORD" ? typeof entry.data === "number" : typeof entry.data === "string"));

const FIELDS: { [field in keyof Required<ContentLayer>]: (value: unknown) => boolean } = {
    id: isText,
    title: value => isText(value) && value !== "",
    kind: value => value === "patch" || value === "mod" || value === "language",
    version: isText,
    group: isText,
    default: isFlag,
    required: isFlag,
    saves: value => value === "shared" || value === "own",
    requires: listOf(value => typeof value === "string" && WGB_LAYER_ID.test(value)),
    dir: value => value === "" || isLayerPath(value),
    anchor: isLayerPath,
    replaces: isStamps,
    removes: isStamps,
    registry: listOf(isSeed),
    args: isText,
    exe: isLayerPath,
    workingDir: value => value === "" || isLayerPath(value),
    locale: value => isRecord(value) && Object.entries(value).every(([name, number]) => ["codepage", "oemCodepage", "lcid"].includes(name) && isNumber(number)),
    createDirs: listOf(isLayerPath),
    appDirDlls: listOf(value => isText(value) && value !== ""),
};

/** Refuses what it does not know by name: a layer that is applied only in part is a broken game. */
export function parseContentLayer(value: unknown, id: string, files: Iterable<string>): ContentLayer {
    const fail = (reason: string): never => { throw new Error(`Layer "${id}": ${reason}`); };
    if (!isRecord(value)) return fail("layer.json is not an object");
    for (const [name, data] of Object.entries(value)) {
        if (!Object.hasOwn(FIELDS, name)) fail(`this version of BottleShip does not know "${name}"`);
        if (!FIELDS[name as keyof ContentLayer](data)) fail(`"${name}" is not valid`);
    }
    for (const name of ["id", "title", "kind"]) if (!(name in value)) fail(`"${name}" is missing`);
    const layer = value as unknown as ContentLayer;
    if (layer.id !== id) fail(`layer.json belongs to "${layer.id}"`);
    const own = new Set<string>();
    for (const path of files) {
        if (!isLayerPath(path)) fail(`bad file name ${JSON.stringify(path)}`);
        if (own.has(path.toLowerCase())) fail(`"${path}" is there twice`);
        own.add(path.toLowerCase());
    }
    for (const path of Object.keys(layer.replaces ?? {})) if (!own.has(path.toLowerCase())) fail(`it replaces "${path}" but does not bring it`);
    for (const path of Object.keys(layer.removes ?? {})) if (own.has(path.toLowerCase())) fail(`it removes "${path}" and brings it`);
    return layer;
}

export const layerMember = (id: string, path?: string): string => `${WGB_CONTENT_DIR}${id}/${path === undefined ? "layer.json" : `files/${path}`}`;
export const isLayerPayload = (name: string): boolean => name.startsWith(WGB_CONTENT_DIR) && name.slice(WGB_CONTENT_DIR.length).split("/")[1] === "files";

/** Every path in these fields as `read` reads it, in texts, lists and the names of a record. */
export function readPathFields(record: object | undefined, fields: readonly string[], read: (path: string) => string): void {
    const readAll = (value: unknown): unknown => typeof value === "string" ? read(value)
        : Array.isArray(value) ? value.map(readAll)
        : isRecord(value) ? Object.fromEntries(Object.entries(value).map(([path, data]) => [read(path), data])) : value;
    if (isRecord(record)) for (const field of fields) if (Object.hasOwn(record, field)) record[field] = readAll(record[field]);
}

/**
 * All content layers of a bundle, in the order in which they are applied. `readPath` reads their paths
 * like the names in the archive were read. `beside` are the archives of layers in files of their own,
 * by name. Such a layer takes the place of the bundle's one with its id.
 */
export async function readContentLayers(
    archive: ZipArchive, readPath?: (path: string) => string, beside: Iterable<[string, ZipArchive]> = [],
): Promise<LoadedLayer[]> {
    let layers = await readLayers(archive, readPath);
    for (const [name, file] of beside) {
        // One bad file is no reason to lose the game and the other layers.
        const added = await readLayerFile(file, readPath).catch((error: Error): LoadedLayer =>
            ({ layer: { id: name, title: name, kind: "mod" }, files: new Map(), broken: error.message }));
        const same = layers.find(({ layer }) => layer.id === added.layer.id);
        if (!same?.layer.required) layers = insertLayer(layers.filter(other => other !== same), added);
    }
    return layers;
}

/** The layer of a `.wgbl`, which has the layer folder of a bundle with one layer in it, and no game. */
export async function readLayerFile(archive: ZipArchive, readPath?: (path: string) => string): Promise<LoadedLayer> {
    await archive.init();
    if (readPath) archive.renameEntries(readPath);
    const [loaded, ...others] = archive.getEntry("manifest.json") ? [] : await readLayers(archive, readPath);
    if (!loaded || others.length) throw new Error("This is not a file with one BottleShip layer.");
    if (loaded.layer.required) throw new Error(`Layer "${loaded.layer.id}": a layer in a file of its own cannot be required`);
    for (const entry of loaded.files.values()) entry.archive = archive;
    return loaded;
}

async function readLayers(archive: ZipArchive, readPath?: (path: string) => string): Promise<LoadedLayer[]> {
    const ids = await contentLayerIds(archive);
    if (!ids.length) return [];
    const files = new Map(ids.map(id => [id, new Map<string, ZipEntry>()]));
    for (const entry of archive.listEntries()) {
        if (entry.isDirectory || !isLayerPayload(entry.name)) continue;
        const [id, , ...path] = entry.name.slice(WGB_CONTENT_DIR.length).split("/");
        if (archive.hasDuplicateEntry(entry.name)) throw new Error(`Layer "${id}": "${path.join("/")}" is there twice`);
        files.get(id!)?.set(path.join("/"), entry);
    }
    const result: LoadedLayer[] = [];
    for (const id of ids) {
        const entry = archive.getEntry(layerMember(id));
        if (!entry || archive.hasDuplicateEntry(entry.name)) throw new Error(`Layer "${id}": layer.json is missing or there twice`);
        let value: unknown;
        try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await archive.readEntry(entry, MAX_DESCRIPTOR_BYTES))); }
        catch (error) { throw new Error(`Layer "${id}": layer.json is not readable (${(error as Error).message})`); }
        if (readPath) readPathFields(value as object, ["dir", "anchor", "replaces", "removes", "exe", "workingDir", "createDirs"], readPath);
        const own = files.get(id)!;
        result.push({ layer: parseContentLayer(value, id, own.keys()), files: own });
    }
    return result;
}

export interface GuestFile<F> {
    /** As the guest sees it spelled. */
    path: string;
    file: F;
    /** The layer it comes from, none for a file of the bundle itself. */
    layer?: ContentLayer;
}

export interface LayerProblem {
    /** Id of the layer to switch off. */
    layer: string;
    /** The game must not start like this. */
    refuse: boolean;
    text: string;
}

export interface LayerPlan<F> {
    /** The active layers in order, each with the folder in which this bundle has the game. */
    active: { layer: ContentLayer; dir: string }[];
    /** What the guest sees, by lower-case path. */
    files: Map<string, GuestFile<F>>;
    problems: LayerProblem[];
}

export const layerStamp = (file: LayerFile): FileStamp => [file.uncompressedSize, ((file.crc32 ?? 0) >>> 0).toString(16).padStart(8, "0")];
export const sameStamp = (a: FileStamp, b: FileStamp): boolean => a[0] === b[0] && a[1] === b[1];
const groupOf = (layer: ContentLayer) => layer.kind === "language" ? "language" : layer.group;
export const joinGuestPath = (dir: string, path: string): string => dir && path ? `${dir}/${path}` : dir || path;

export const nameList = (names: readonly string[]): string =>
    names.slice(0, MAX_NAMES).join(", ") + (names.length > MAX_NAMES ? ` and ${names.length - MAX_NAMES} more` : "");

/** Ids of the layers to use: the chosen ones, or without a choice the default ones, and always those that are required. */
export const wantedLayers = (layers: readonly ContentLayer[], chosen?: readonly string[]): string[] => [...new Set([
    ...chosen ?? layers.filter(layer => layer.default).map(({ id }) => id),
    ...layers.filter(layer => layer.required).map(({ id }) => id),
])];

/**
 * The choice after one layer is switched on or off. A layer brings those it needs and replaces the
 * active one of its group; without it, those that need it go as well.
 */
export function switchLayer(layers: readonly ContentLayer[], chosen: readonly string[], id: string, on: boolean): string[] {
    const active = new Set(chosen);
    const remove = (id: string) => {
        if (active.delete(id)) for (const other of layers) if (other.requires?.includes(id)) remove(other.id);
    };
    const add = (id: string) => {
        const layer = layers.find(layer => layer.id === id);
        if (!layer || active.has(id)) return;
        const group = groupOf(layer);
        if (group) for (const other of layers) if (groupOf(other) === group) remove(other.id);
        active.add(id);
        layer.requires?.forEach(add);
    };
    if (on) add(id);
    else remove(id);
    return [...active];
}

/** The folder in which the bundle has the game this layer was made for, or why there is none. */
function findDir<F>(files: ReadonlyMap<string, GuestFile<F>>, { dir = "", anchor }: ContentLayer): { dir: string } | { problem: string } {
    if (anchor === undefined) return { dir };
    const folderOf = (path: string) => path.slice(0, path.length - anchor.length).replace(/\/$/, "");
    const there = files.get(joinGuestPath(dir, anchor).toLowerCase());
    if (there) return { dir: folderOf(there.path) };
    const end = "/" + anchor.toLowerCase();
    const found = [...files].filter(([key]) => ("/" + key).endsWith(end)).map(([, { path }]) => folderOf(path));
    if (found.length === 1) return { dir: found[0]! };
    return { problem: found.length ? `"${anchor}" is there more than once: ${nameList(found.map(name => `C:/${name}`))}` : `"${anchor}" is not there` };
}

/**
 * What the guest sees with these layers. `chosen` are ids; without a choice the default layers are
 * active, and required ones always are. Never throws for a layer that does not fit: every reason is
 * in `problems`, so that the page can show all of them and the worker can stop.
 */
export function resolveLayers<F extends LayerFile>(
    base: ReadonlyMap<string, F>, layers: readonly LoadedLayer<F>[], chosen?: readonly string[],
): LayerPlan<F> {
    const files = new Map([...base].map(([path, file]): [string, GuestFile<F>] => [path.toLowerCase(), { path, file }]));
    const wanted = new Set(wantedLayers(layers.map(({ layer }) => layer), chosen));
    const plan: LayerPlan<F> = { active: [], files, problems: [] };
    const report = (layer: string, refuse: boolean, text: string) => plan.problems.push({ layer, refuse, text });

    const titles = new Map(layers.map(({ layer }) => [layer.id, layer.title]));
    for (const id of wanted) if (!titles.has(id)) report(id, true, `This bundle has no layer "${id}".`);

    const groups = new Map<string, ContentLayer>();
    for (const { layer, files: own, broken } of layers) {
        if (!wanted.has(layer.id)) continue;
        if (broken !== undefined) {
            report(layer.id, true, `"${layer.title}" cannot be used: ${broken}`);
            continue;
        }
        const missing = layer.requires?.find(id => !wanted.has(id));
        if (missing !== undefined) {
            report(layer.id, true, `"${layer.title}" needs "${titles.get(missing) ?? missing}".`);
            continue;
        }
        const group = groupOf(layer), rival = group ? groups.get(group) : undefined;
        if (rival) {
            report(layer.id, true, `Only one of "${rival.title}" and "${layer.title}" can be active.`);
            continue;
        }
        if (group) groups.set(group, layer);
        const place = findDir(files, layer);
        if ("problem" in place) {
            report(layer.id, true, `"${layer.title}" was made for another game or another version of it: ${place.problem}.`);
            continue;
        }

        const odd: string[] = [];
        const stamps = (expected: ContentLayer["replaces"] = {}) => new Map(Object.entries(expected).map(([path, stamp]) => [path.toLowerCase(), stamp]));
        const replaced = stamps(layer.replaces);
        for (const [path, file] of own) {
            const full = joinGuestPath(place.dir, path), key = full.toLowerCase();
            const below = files.get(key), expected = replaced.get(path.toLowerCase());
            if (!below) {
                if (expected) odd.push(`${path} (missing)`);
            } else if (!sameStamp(layerStamp(below.file), layerStamp(file)) && !(expected && sameStamp(layerStamp(below.file), expected))) {
                odd.push(`${path} (${below.layer ? `also in "${below.layer.title}"` : expected ? "another version" : "already there"})`);
            }
            files.set(key, { path: below?.path ?? full, file, layer });
        }
        for (const [path, expected] of stamps(layer.removes)) {
            const key = joinGuestPath(place.dir, path).toLowerCase(), below = files.get(key);
            if (below && !sameStamp(layerStamp(below.file), expected)) odd.push(`${path} (another version)`);
            else if (!below && layer.kind === "patch") odd.push(`${path} (missing)`);
            files.delete(key);
        }
        // Half a patch is a broken game. A mod or a language mostly brings whole files of its own and
        // is often used on another version than the one it was made for.
        if (odd.length && layer.kind === "patch") report(layer.id, true, `"${layer.title}" does not fit this version of the game: ${nameList(odd)}.`);
        else if (odd.length) report(layer.id, false, `"${layer.title}" was made for other files: ${nameList(odd)}. It is used anyway.`);
        if (layer.exe !== undefined && !files.has(joinGuestPath(place.dir, layer.exe).toLowerCase())) {
            report(layer.id, true, `"${layer.title}" starts ${layer.exe}, which is not there.`);
        }
        plan.active.push({ layer, dir: place.dir });
    }
    return plan;
}

export const hasOwnSaves = ({ kind, saves = kind === "mod" ? "own" : "shared" }: ContentLayer): boolean => saves === "own";

/**
 * The id of the save folder for these active layers. Each set of mods has its own, because a save of
 * one is of little use in another; a patch and a language use the saves of the game. The versions do
 * not count: an update of a mod keeps its saves.
 */
export function layerSavesId(gameId: string, active: readonly ContentLayer[]): string {
    const own = active.filter(hasOwnSaves).map(({ id }) => id).sort();
    const name = own.join("..");
    if (!name) return gameId;
    return `${gameId}.mods.${name.length > MAX_SET_NAME ? `${name.slice(0, MAX_SET_NAME)}-${fnv1aHex(name)}` : name}`;
}

/** Puts a layer where it belongs: patches, then mods, then languages, after the layers it needs and before those that need it. */
export function insertLayer<L extends { layer: ContentLayer }>(layers: readonly L[], added: L): L[] {
    const kinds: LayerKind[] = ["patch", "mod", "language"], rank = ({ layer }: L) => kinds.indexOf(layer.kind);
    let at = 0;
    layers.forEach((other, i) => {
        if (rank(other) <= rank(added) || added.layer.requires?.includes(other.layer.id)) at = i + 1;
    });
    const user = layers.findIndex(({ layer }) => layer.requires?.includes(added.layer.id));
    if (user >= 0) at = Math.min(at, user);
    return [...layers.slice(0, at), added, ...layers.slice(at)];
}

const MARK_PATH = "Software\\BottleShip\\Layers";
/** Released versions do not know layers, but each of them refuses a registry type it does not know and shows its name. */
const MARK: RegSeed = {
    root: "HKCU", path: MARK_PATH,
    values: [{ name: "", type: "BottleShip 1.0 or later is needed for this game" as "REG_SZ", data: "" }],
};
const isMark = (seed: unknown) => isRecord(seed) && seed.path === MARK_PATH;

/** `registry.json` with or without the mark that keeps old versions from starting the bundle without a required layer. */
export function markRequired(registry: unknown, required: boolean): unknown {
    const seeds = registry === undefined ? [] : Array.isArray(registry) ? registry : [registry];
    if (seeds.some(isMark) === required) return registry;
    return required ? [...seeds, MARK] : seeds.filter(seed => !isMark(seed));
}
