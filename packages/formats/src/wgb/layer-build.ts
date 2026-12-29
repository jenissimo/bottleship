/** Makes a content layer from the files of a patch, a mod or a language (docs/wgb-layers.md). */
import { BufferSource, type ZipSource } from "../zip";
import { fnv1aHex } from "./container-id";
import {
    joinGuestPath, layerMember, layerStamp, parseContentLayer, sameStamp,
    type ContentLayer, type FileStamp, type GuestFile, type LayerFile, type LayerKind, type LoadedLayer,
} from "./content-layers";
import { encodeLayerIndex, WGB_LAYERS_INDEX } from "./layers";
import type { ZipStreamEntry } from "./zip-stream";

/** What the guest sees without the new layer, by lower-case path. */
type Game = ReadonlyMap<string, GuestFile<LayerFile>>;

const SETTINGS = ["removes", "registry", "args", "exe", "workingDir", "locale", "createDirs", "appDirDlls"] as const;

/**
 * The layer for a game. Files that the game has already are left out, and the ones that the layer
 * replaces are noted. `program` is the one that the game starts, which finds its folder in another bundle.
 */
export function buildLayer<F extends LayerFile>(draft: ContentLayer, brought: ReadonlyMap<string, F>, game: Game, program: string): LoadedLayer<F> {
    const { dir = "" } = draft, start = dir && `${dir}/`;
    const files = new Map<string, F>(), replaces: Record<string, FileStamp> = {};
    for (const [path, file] of brought) {
        const there = game.get(joinGuestPath(dir, path).toLowerCase());
        if (there && sameStamp(layerStamp(there.file), layerStamp(file))) continue;
        if (there) replaces[path] = layerStamp(there.file);
        files.set(path, file);
    }
    if (!files.size && SETTINGS.every(name => draft[name] === undefined)) throw new Error("The layer changes nothing: the game has all these files");
    const inside = program !== "" && program.toLowerCase().startsWith(start.toLowerCase());
    const layer: ContentLayer = {
        ...draft, dir: dir || undefined, anchor: draft.anchor ?? (inside ? program.slice(start.length) : undefined),
        replaces: Object.keys(replaces).length ? replaces : undefined,
    };
    return { layer: parseContentLayer(JSON.parse(JSON.stringify(layer)), draft.id, files.keys()), files };
}

/** The members of a `.wgbl`: the layer as a bundle has it, and nothing else. */
export function* layerFileEntries<F extends LayerFile>({ layer, files }: LoadedLayer<F>, open: (file: F) => ZipSource): Generator<ZipStreamEntry> {
    yield { name: WGB_LAYERS_INDEX, source: new BufferSource(encodeLayerIndex(undefined, [layer.id])) };
    yield { name: layerMember(layer.id), source: new BufferSource(new TextEncoder().encode(JSON.stringify(layer, null, 2))) };
    for (const [path, file] of files) yield { name: layerMember(layer.id, path), source: open(file), crc32: file.crc32 };
}

/** An id for a layer with this title. The same title gives the same one, so a new version takes the place of the old. */
export function layerIdFor(title: string, kind: LayerKind): string {
    const plain = title.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
    const id = plain.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 39);
    // What is left of a title in another script can be the same for two of them.
    return /^[\x20-\x7e]+$/.test(plain) && id.length < 39 && id ? id : `${id || kind}-${fnv1aHex(title)}`;
}

/** The folders that all files are in, from the outermost to the innermost. */
export function commonFolders(paths: readonly string[]): string[] {
    const parts = paths[0]?.split("/").slice(0, -1) ?? [];
    const folders = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
    return folders.filter(folder => paths.every(path => path.startsWith(`${folder}/`)));
}

/** All folders that these files are in. */
export function foldersOf(paths: Iterable<string>): Set<string> {
    const folders = new Set<string>();
    for (const path of paths) {
        for (let end = path.lastIndexOf("/"); end > 0 && !folders.has(path.slice(0, end)); end = path.lastIndexOf("/", end - 1)) folders.add(path.slice(0, end));
    }
    return folders;
}

/** The DLLs of Windows that a mod puts beside the program, to get into the game or to draw for it. They work only with `appDirDlls`. */
export function ownWindowsDlls(paths: Iterable<string>, dir: string, program: string): string[] {
    const home = program.slice(0, program.lastIndexOf("/") + 1).toLowerCase();
    return [...paths].map(path => joinGuestPath(dir, path).toLowerCase()).filter(path => path.startsWith(home)).map(path => path.slice(home.length))
        .filter(name => /^(d3d\d+|ddraw|dinput8?|dsound|dxgi|opengl32|version|winmm|wsock32|ws2_32|xinput\w+)\.dll$/.test(name));
}

/**
 * Where the files of a mod go: the folder `from` of the mod is the folder `dir` of the game. That is the
 * place where most of its files and folders have a namesake. It is only a guess for the player to check.
 */
export function guessPlace(paths: readonly string[], game: Game, program: string): { from: string; dir: string } {
    const home = program.split("/").slice(0, -1).join("/"), isHome = (dir: string) => !dir || `${home}/`.toLowerCase().startsWith(`${dir}/`.toLowerCase());
    const namesakes = new Map<string, string[]>(), files = [...game.values()].map(({ path }) => path);
    for (const path of [...files, ...foldersOf(files)]) {
        const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase(), same = namesakes.get(name);
        if (same) same.push(path);
        else namesakes.set(name, [path]);
    }
    const best = (from: string) => {
        const votes = new Map<string, number>(), own = from ? paths.map(path => path.slice(from.length + 1)) : paths;
        for (const path of [...own, ...foldersOf(own)]) for (const there of namesakes.get(path.slice(path.lastIndexOf("/") + 1).toLowerCase()) ?? []) {
            if (!`/${there}`.toLowerCase().endsWith(`/${path}`.toLowerCase())) continue;
            const dir = there.slice(0, there.length - path.length).replace(/\/$/, "");
            votes.set(dir, (votes.get(dir) ?? 0) + 1);
        }
        // A readme alone says little, so another folder than that of the program needs more.
        return [...votes].filter(([dir, count]) => isHome(dir) || (!from && count * 2 >= paths.length))
            .sort(([a, x], [b, y]) => y - x || +isHome(b) - +isHome(a))[0]?.[0];
    };
    // Many archives have everything in a folder with the name of the mod. But that can also be a new folder for the game.
    for (const from of ["", ...commonFolders(paths)]) {
        const dir = best(from);
        if (dir !== undefined) return { from, dir };
    }
    return { from: "", dir: home };
}
