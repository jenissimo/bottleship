/** `wgb.ts add-layer`, `remove-layer` and `layers`: patches, mods and languages in a bundle (docs/wgb-layers.md). */
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { parseArgs } from "node:util";
import {
    insertLayer, joinGuestPath, layerMember, layerStamp, markRequired, resolveLayers, sameStamp,
    type ContentLayer, type FileStamp, type LayerFile, type LayerKind, type LoadedLayer,
} from "@bottleship/formats/wgb/content-layers";
import { buildLayer, layerFileEntries, ownWindowsDlls } from "@bottleship/formats/wgb/layer-build";
import {
    encodeLayerIndex, guestFiles, guestPathOf, normalizeWgbZipPath, readAotLayer, WGB_CONTENT_DIR, WGB_LAYER_ID, WGB_LAYERS_INDEX,
} from "@bottleship/formats/wgb/layers";
import { BlobSource, ZipArchive } from "@bottleship/formats/zip";
import { parseRegFile, type RegSeed } from "@bottleship/formats/reg";
import { LANGUAGE_PRESETS } from "../../src/wizard/language-presets";
import { readBundleLayers } from "../../src/worker/runtime/filesystem/bundle-names";
import { openZip, saveZip } from "./wgb-aot-layer";
import { crc32Final, crc32Update } from "./zip-store-writer";

/** Rewrites the bundle once: without the members `drop` names, with `members` put in or replaced. */
export type RewriteBundle = (bundle: string, drop: (name: string) => boolean, members: Map<string, Buffer | { path: string }>) => void;

interface LocalFile extends LayerFile { source: string }

const OPTIONS = {
    id: { type: "string" }, title: { type: "string" }, kind: { type: "string" }, version: { type: "string" }, group: { type: "string" },
    dir: { type: "string" }, anchor: { type: "string" }, before: { type: "string" }, after: { type: "string" },
    remove: { type: "string", multiple: true }, registry: { type: "string" }, args: { type: "string" }, exe: { type: "string" },
    "working-dir": { type: "string" }, locale: { type: "string" }, "create-dirs": { type: "string" }, "app-dir-dlls": { type: "string" },
    requires: { type: "string" }, saves: { type: "string" }, default: { type: "boolean" }, required: { type: "boolean" },
    out: { type: "string" },
} as const;

const ADD_LAYER_USAGE = `Usage: wgb.ts add-layer <archive.wgb> [<folder>] --id <id> --kind patch|mod|language [options]
       wgb.ts add-layer <archive.wgb> --before <folder> --after <folder> --id <id> --kind patch [options]
  <folder>             what the layer puts into the folder of the game; files equal to the bundle's are left out
  --before, --after    the game without and with the patch: the layer is the difference
  --title <text>       name for the player (default: the id)
  --version <text>     version of the layer
  --dir <path>         folder of the game in the bundle (default: the folder of its program; "" is the root)
  --anchor <path>      a file that tells the folder of the game in another bundle (default: the program)
  --remove <path>      hide a file of the game, repeatable
  --registry <file>    registry values, .reg or .json
  --args <text>        added to the arguments of the program
  --exe <path>         start another program;  --working-dir <path>  in another folder
  --locale <id>        language for non-Unicode programs, for example ru-RU
  --create-dirs a,b    empty folders;  --app-dir-dlls dinput8,ddraw  DLLs of the layer that go before the built-in ones
  --requires a,b       layers it needs;  --group <name>  only one layer of a group is active
  --saves shared|own   default: own for a mod, shared for the others
  --default            active until the player chooses
  --required           the bundle does not work without it; BottleShip 0.9.2 and older refuse such a bundle
  --out <file.wgbl>    write the layer to a file of its own and leave the bundle as it is`;

const names = (value: string | undefined) => value?.split(/[,;]/).map(name => name.trim()).filter(Boolean);
const slashes = (path: string) => path.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
const mb = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`;

function localFile(source: string): LocalFile {
    const fd = openSync(source, "r");
    try {
        const uncompressedSize = fstatSync(fd).size, block = Buffer.allocUnsafe(1024 * 1024);
        let crc = 0xffffffff;
        for (let at = 0, got; at < uncompressedSize; at += got) {
            got = readSync(fd, block, 0, block.length, at);
            if (got <= 0) throw new Error(`${source}: short read`);
            crc = crc32Update(block.subarray(0, got), crc);
        }
        return { source, uncompressedSize, crc32: crc32Final(crc) };
    } finally { closeSync(fd); }
}

/** What is below `root`, by the path from there. */
function scanFolder(root: string): { files: Map<string, string>; emptyDirs: string[] } {
    const found = readdirSync(root, { recursive: true, withFileTypes: true });
    const full = (entry: { parentPath: string; name: string }) => join(entry.parentPath, entry.name);
    const inside = (path: string) => slashes(relative(root, path));
    const used = new Set(found.map(entry => join(entry.parentPath)));
    return {
        files: new Map(found.filter(entry => entry.isFile()).map(entry => [inside(full(entry)), full(entry)])),
        emptyDirs: found.filter(entry => entry.isDirectory() && !used.has(full(entry))).map(entry => inside(full(entry))),
    };
}

function readRegistry(path: string): RegSeed[] {
    if (!path.toLowerCase().endsWith(".reg")) {
        const value = JSON.parse(readFileSync(path, "utf8"));
        return Array.isArray(value) ? value : [value];
    }
    return parseRegFile(readFileSync(path), { foldWow6432Node: true, onSkip: (reason, key) => console.warn(`  registry: skipped ${reason}${key ? ` in ${key}` : ""}`) })
        .filter(seed => seed.values.length);
}

interface BundleManifest { rom?: string; entrypoint?: string; registry?: string }

/** A bundle with its layers and those of the files in `beside`. */
async function openBundle(path: string, beside: string[] = []) {
    const archive = await openZip(path);
    const json = async (name: string) => {
        const entry = archive.listEntries().find(({ name: other }) => normalizeWgbZipPath(other).toLowerCase() === name.toLowerCase());
        return { name: entry?.name ?? name, value: entry && JSON.parse(new TextDecoder().decode(await archive.readEntry(entry))) };
    };
    const manifest: BundleManifest | undefined = (await json("manifest.json")).value;
    if (!manifest) throw new Error(`${path} has no manifest.json`);
    const registry = await json(normalizeWgbZipPath(manifest.registry ?? "registry.json"));
    // Compared by the names that the game sees; the manifest of the bundle keeps those it has.
    const seen = structuredClone(manifest);
    const layers = await readBundleLayers(archive, seen, new Map(beside.map(file => [basename(file), new ZipArchive(new BlobSource(Bun.file(file)))])));
    const { rom = "assets", entrypoint = "" } = seen;
    return { archive, manifest, registry, layers, base: guestFiles(archive, rom), program: guestPathOf(entrypoint, rom) ?? "" };
}

/** The index, and the mark for old versions when the first required layer comes or the last one goes. */
async function layerMembers(
    { archive, manifest, registry }: Awaited<ReturnType<typeof openBundle>>, layers: readonly LoadedLayer<LayerFile>[],
): Promise<Map<string, Buffer>> {
    const members = new Map<string, Buffer>(), aot = await readAotLayer(archive), ids = layers.map(({ layer }) => layer.id);
    if (ids.length || aot) members.set(WGB_LAYERS_INDEX, Buffer.from(encodeLayerIndex(aot, ids)));
    const before = manifest.registry === undefined ? undefined : registry.value;
    const after = markRequired(before, layers.some(({ layer }) => layer.required));
    if (after !== before) {
        members.set(registry.name, Buffer.from(JSON.stringify(after, null, 2)));
        if (manifest.registry === undefined) members.set("manifest.json", Buffer.from(JSON.stringify({ ...manifest, registry: registry.name }, null, 2)));
    }
    return members;
}

/** Which of `layers` to switch on for the ones in `ids` to work. */
function withRequired(layers: readonly LoadedLayer<LayerFile>[], ids: readonly string[]): string[] {
    const wanted = new Set(ids);
    // A set visits what is added on the way.
    for (const id of wanted) layers.find(({ layer }) => layer.id === id)?.layer.requires?.forEach(other => wanted.add(other));
    return [...wanted];
}

export async function addLayer(argv: string[], rewrite: RewriteBundle): Promise<void> {
    // Arguments of a game mostly start with a dash, which parseArgs takes for another option.
    const at = argv.indexOf("--args");
    if (at >= 0 && at + 1 < argv.length) argv = [...argv.slice(0, at), `--args=${argv[at + 1]}`, ...argv.slice(at + 2)];
    const { values: opt, positionals: [bundlePath, folder, ...rest] } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
    if (!bundlePath || rest.length || !opt.id || !opt.kind || (opt.before === undefined) !== (opt.after === undefined) || (folder && opt.after)) {
        throw new Error(ADD_LAYER_USAGE);
    }
    if (!WGB_LAYER_ID.test(opt.id)) throw new Error(`--id ${opt.id}: use up to 48 small letters, digits, ".", "_" and "-"`);
    const id = opt.id, bundle = await openBundle(bundlePath);
    const others = bundle.layers.filter(({ layer }) => layer.id !== id), requires = names(opt.requires);

    // The files that the author sees: the bundle, with the layers this one needs.
    const needed = withRequired(others, requires ?? []), below = resolveLayers<LayerFile>(bundle.base, others, needed);
    const broken = below.problems.find(problem => problem.refuse);
    if (broken) throw new Error(broken.text);

    const dir = opt.dir !== undefined ? slashes(opt.dir).replace(/^[a-z]:\/?/i, "") : bundle.program.split("/").slice(0, -1).join("/");
    const inDir = (path: string) => below.files.get(joinGuestPath(dir, path).toLowerCase());
    const hasFolder = (path: string) => [...below.files.keys()].some(file => file.startsWith(path.toLowerCase() + "/"));
    if (dir && !hasFolder(dir)) throw new Error(`The bundle has no folder ${dir}`);

    const files = new Map<string, LocalFile>(), removes: Record<string, FileStamp> = {};
    const remove = (path: string) => {
        const there = inDir(path);
        if (!there) throw new Error(`${path} is not in the bundle, so the layer cannot remove it`);
        removes[path] = layerStamp(there.file);
    };
    const nothing = { files: new Map<string, string>(), emptyDirs: [] };
    const from = opt.after ?? folder, brought = from === undefined ? nothing : scanFolder(from);
    const game = opt.before === undefined ? nothing : scanFolder(opt.before);
    const old = new Map([...game.files].map(([path, source]) => [path.toLowerCase(), { path, source }]));
    const foreign: string[] = [];
    for (const [path, source] of brought.files) {
        const file = localFile(source), there = inDir(path), previous = old.get(path.toLowerCase());
        old.delete(path.toLowerCase());
        const before = previous && layerStamp(localFile(previous.source));
        if (before && sameStamp(before, layerStamp(file))) continue;
        if (opt.before !== undefined && !(before && there ? sameStamp(before, layerStamp(there.file)) : !before === !there)) foreign.push(path);
        files.set(path, file);
    }
    for (const { path, source } of old.values()) {
        const there = inDir(path);
        if (there && !sameStamp(layerStamp(there.file), layerStamp(localFile(source)))) foreign.push(path);
        else if (there) remove(path);
    }
    if (foreign.length) {
        throw new Error(`The bundle does not have these files as they are in ${opt.before}: ${foreign.slice(0, 5).join(", ")}` +
            `${foreign.length > 5 ? ` and ${foreign.length - 5} more` : ""}. Take the game of this bundle, or delete the files from both folders.`);
    }
    for (const path of opt.remove ?? []) remove(slashes(path));

    // A ZIP has no entry for an empty folder, and a game does not create the folder it writes to.
    const oldDirs = new Set(game.emptyDirs.map(path => path.toLowerCase()));
    const createDirs = [...names(opt["create-dirs"]) ?? [], ...brought.emptyDirs.filter(path => !oldDirs.has(path.toLowerCase()) && !hasFolder(joinGuestPath(dir, path)))];

    const locale = LANGUAGE_PRESETS.find(preset => preset.id.toLowerCase() === opt.locale?.toLowerCase());
    if (opt.locale && !locale) throw new Error(`--locale ${opt.locale}: use one of ${LANGUAGE_PRESETS.map(preset => preset.id).join(", ")}`);
    const some = <T extends object>(value: T) => Object.keys(value).length ? value : undefined;
    if (opt.out && opt.required) throw new Error("--required: a layer in a file of its own cannot be required");
    const added = buildLayer({
        id, title: opt.title ?? id, kind: opt.kind as LayerKind, version: opt.version, group: opt.group,
        default: opt.default, required: opt.required, saves: opt.saves as ContentLayer["saves"], requires,
        dir, anchor: opt.anchor && slashes(opt.anchor),
        removes: some(removes), registry: opt.registry ? readRegistry(opt.registry) : undefined,
        args: opt.args, exe: opt.exe && slashes(opt.exe), workingDir: opt["working-dir"] && slashes(opt["working-dir"]), locale: locale?.v,
        createDirs: some(createDirs.map(slashes)), appDirDlls: names(opt["app-dir-dlls"]),
    }, files, below.files, bundle.program);
    const layers = insertLayer<LoadedLayer<LayerFile>>(others, added);
    // The layer by itself, then what a player gets who has not chosen anything.
    const problem = resolveLayers<LayerFile>(bundle.base, layers, [...needed, id]).problems[0]
        ?? resolveLayers<LayerFile>(bundle.base, layers).problems.find(({ refuse }) => refuse);
    if (problem) throw new Error(problem.text);

    if (opt.out) {
        await saveZip(opt.out, [...layerFileEntries(added, ({ source }) => new BlobSource(Bun.file(source)))]);
        console.log(`Wrote ${opt.out}`);
    } else {
        const members = new Map<string, Buffer | { path: string }>(await layerMembers(bundle, layers));
        members.set(layerMember(id), Buffer.from(JSON.stringify(added.layer, null, 2)));
        for (const [path, { source }] of added.files) members.set(layerMember(id, path), { path: source });
        rewrite(bundlePath, name => name.startsWith(`${WGB_CONTENT_DIR}${id}/`), members);
    }

    const { title, anchor, exe, appDirDlls, replaces = {} } = added.layer;
    const changed = Object.keys(replaces), size = [...added.files.values()].reduce((sum, file) => sum + file.uncompressedSize, 0);
    console.log(`${opt.kind} "${title}" (${id}): ${added.files.size - changed.length} new files, ${changed.length} changed, ${Object.keys(removes).length} removed, ${mb(size)}`);
    console.log(`  goes to C:/${dir}${anchor ? `, found by ${anchor}` : ""}`);
    if (changed.length) console.log(`  changed files of the game, think of its owner before you share the layer: ${changed.slice(0, 20).join(", ")}${changed.length > 20 ? ` and ${changed.length - 20} more` : ""}`);
    const dlls = appDirDlls ? [] : ownWindowsDlls(brought.files.keys(), dir, exe ? joinGuestPath(dir, exe) : bundle.program);
    if (dlls.length) console.log(`  to use its ${dlls.join(", ")} and not the built-in one, add --app-dir-dlls ${dlls.join(",")}`);
    if (added.layer.required) console.log("  the bundle now needs this layer: BottleShip 0.9.2 and older refuse it");
    await listLayers([bundlePath, ...opt.out ? [opt.out] : []]);
}

export async function removeLayer([bundlePath, id]: string[], rewrite: RewriteBundle): Promise<void> {
    if (!bundlePath || !id) throw new Error("Usage: wgb.ts remove-layer <archive.wgb> <id>");
    const bundle = await openBundle(bundlePath), layers = bundle.layers.filter(({ layer }) => layer.id !== id);
    if (layers.length === bundle.layers.length) throw new Error(`The bundle has no layer "${id}"`);
    const needs = layers.filter(({ layer }) => layer.requires?.includes(id)).map(({ layer }) => layer.id);
    if (needs.length) throw new Error(`Remove these layers first, they need "${id}": ${needs.join(", ")}`);
    const members = await layerMembers(bundle, layers);
    rewrite(bundlePath, name => name.startsWith(`${WGB_CONTENT_DIR}${id}/`) || (name === WGB_LAYERS_INDEX && !members.has(name)), members);
}

/** Lists the layers in the order in which they are applied and checks each one, with the layers it needs, against the bundle. */
export async function listLayers([bundlePath, ...beside]: string[]): Promise<void> {
    if (!bundlePath) throw new Error("Usage: wgb.ts layers <archive.wgb> [<file.wgbl>...]");
    const { base, layers } = await openBundle(bundlePath, beside);
    if (!layers.length) console.log("no layers");
    for (const { layer, files, broken } of layers) {
        if (broken !== undefined) {
            console.log(`${layer.id}: ${broken}`);
            continue;
        }
        const { problems } = resolveLayers(base, layers, withRequired(layers, [layer.id]));
        const flags = [layer.version, layer.required ? "required" : layer.default && "on by default", layer.requires && `needs ${layer.requires.join(", ")}`].filter(Boolean);
        const size = [...files.values()].reduce((sum, file) => sum + file.uncompressedSize, 0);
        console.log(`${layer.id}: ${layer.kind} "${layer.title}"${flags.map(flag => `, ${flag}`).join("")}, ${files.size} files, ${mb(size)}, ${problems.length ? "does not fit" : "fits"}`);
        for (const { text } of problems) console.log(`  ${text}`);
    }
}
