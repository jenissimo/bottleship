/**
 * Content layers at the start of a game: what the guest sees and is started with, and what becomes of
 * the player's files and settings when the choice of layers changes.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { resolveGameId } from "@bottleship/formats/wgb/container-id";
import { layerMember, layerSavesId, layerStamp, markRequired, resolveLayers, type ContentLayer } from "@bottleship/formats/wgb/content-layers";
import { guessPlace } from "@bottleship/formats/wgb/layer-build";
import { encodeLayerIndex, WGB_LAYERS_INDEX } from "@bottleship/formats/wgb/layers";
import { buildZip, crc32 } from "@bottleship/formats/wgb/zip-build";
import type { ZipArchive } from "@bottleship/formats/zip";
import { createLayerFile, gameBelow, readModFolder, readModZip, type ModFiles } from "../../src/library/mod-files";
import { listCachedBundles, type CachedBundleInfo } from "../../src/storage-manager";
import {
    addLayerFile, getEffectiveManifest, listAddedGames, loadOverrides, readLayerSettings, removeAddedGame, removeAddedLayers, saveLayerChoice, saveOverride,
} from "../../src/wgb-library";
import { encodeAnsiString } from "../../src/worker/core/emulator-config-manager";
import { applyLayers, LayerRefusal } from "../../src/worker/runtime/filesystem/bundle-layers";
import { getContainerDir, LAYER_STATE_FILE, SET_ASIDE_DIR } from "../../src/worker/runtime/filesystem/container-store";
import { getLayerFile, openLayerFiles, writeLayerFile } from "../../src/worker/runtime/filesystem/layer-files";
import { copySavesOnce } from "../../src/worker/runtime/filesystem/layer-saves";
import { MemoryFolder } from "../../src/worker/runtime/filesystem/memory-opfs";
import { RegistryStore, type RegistrySeed } from "../../src/worker/runtime/filesystem/registry";
import { exportContainer, importContainer } from "../../src/worker/runtime/filesystem/save-export";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { WgbCache } from "../../src/worker/runtime/filesystem/wgb-cache";
import { buildRomIndex, WgbLoader } from "../../src/worker/runtime/filesystem/wgb-loader";
import { ZipStoreWriter } from "../internal/zip-store-writer";

const [READ, WRITE, CREATE_ALWAYS, OPEN_EXISTING] = [0x80000000, 0x40000000, 2, 3];
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const json = (value: unknown) => encode(JSON.stringify(value));
const stamp = (text: string) => layerStamp({ uncompressedSize: text.length, crc32: crc32(encode(text)) });

const GAME = "app:layers-test";
const MANIFEST = { gameId: GAME, name: "Game", entrypoint: "rom/Game/Game.exe", rom: "rom", args: "-w", registry: "registry.json" };
type Layer = Partial<ContentLayer> & Pick<ContentLayer, "kind"> & { files?: Record<string, string> };

const RUSSIAN: Layer = { kind: "language", locale: { codepage: 1251, oemCodepage: 866, lcid: 0x419 }, files: { "data/TEXT.pak": "russian text" } };
const COOP: Layer = {
    kind: "mod", exe: "Coop/Coop.exe", workingDir: "Coop", args: "-coop", createDirs: ["Coop/Saves"], appDirDlls: ["d3d9.dll"],
    files: { "Coop/Coop.exe": "MZ coop", "Coop/Map.pak": "a map" },
};
const PATCH: Layer = {
    kind: "patch", version: "1.1", default: true, files: { "game.exe": "MZ 1.1", "Data/Text.pak": "patched text" },
    replaces: { "game.exe": stamp("MZ 1.0"), "Data/Text.pak": stamp("english text") }, removes: { "Data/old.txt": stamp("old") },
};

function bundleWith(layers: Record<string, Layer> = {}, manifest: object = {}): Uint8Array {
    const members = new Map([
        ["manifest.json", json({ ...MANIFEST, ...manifest })], ["registry.json", json([])],
        ["rom/Game/Game.exe", encode("MZ 1.0")], ["rom/Game/Data/Text.pak", encode("english text")], ["rom/Game/Data/old.txt", encode("old")],
    ]);
    if (Object.keys(layers).length) members.set(WGB_LAYERS_INDEX, encodeLayerIndex(undefined, Object.keys(layers)));
    for (const [id, { files = {}, ...layer }] of Object.entries(layers)) {
        members.set(layerMember(id), json({ id, title: id, dir: "Game", ...layer }));
        for (const [path, text] of Object.entries(files)) members.set(layerMember(id, path), encode(text));
    }
    return buildZip(members);
}

let disk: MemoryFolder;
const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
const newDisk = () => {
    disk = new MemoryFolder();
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { storage: { getDirectory: async () => disk } } });
};
beforeEach(newDisk);
afterEach(() => Object.defineProperty(globalThis, "navigator", navigatorBefore));

/** The part of a start that the layers take part in, in the order of the worker. */
async function start(bytes: Uint8Array, chosen?: string[], beside?: Map<string, ZipArchive>) {
    const bundle = await WgbLoader.fromBuffer(bytes);
    await applyLayers(bundle, chosen, beside);
    const vfs = new VirtualFileSystem(), savesId = layerSavesId(GAME, bundle.layers?.active ?? []);
    let copied = false;
    if (savesId !== GAME) await copySavesOnce(GAME, savesId, () => { copied = true; });
    await vfs.initOverlay(savesId);
    await vfs.ensureOverlayIndex();
    if (bundle.readStoredText) await vfs.restoreStoredNames(bundle.readStoredText);
    vfs.mountRom(bundle.archive, "rom", bundle.layers?.files ?? buildRomIndex(bundle.archive, "rom"));
    const setAside = await vfs.settleWrittenFiles(bundle.layers?.covered);
    return {
        bundle, vfs, savesId, copied, setAside,
        async read(path: string) {
            const file = await vfs.open(path, READ, OPEN_EXISTING);
            return file && decode(await vfs.read(file, 1000));
        },
        write(path: string, text: string, disposition = CREATE_ALWAYS) {
            const file = vfs.openSync(path, WRITE, disposition)!;
            expect(vfs.writeSync(file, encode(text))).toBe(text.length);
        },
        end: () => vfs.detachOverlay(),
    };
}

async function addToLibrary(name: string, bytes: Uint8Array) {
    const cache = await (await disk.getDirectoryHandle("bottleship", { create: true })).getDirectoryHandle("wgb-cache", { create: true });
    const writer = await (await cache.getFileHandle(name, { create: true })).createWritable() as unknown as FileSystemWritableFileStream;
    await writer.write(bytes as Uint8Array<ArrayBuffer>);
    await writer.close();
}

const TEXT = "C:\\Game\\Data\\Text.pak";
/** One start in which the game reads its text and writes something over its beginning. */
async function play(bytes: Uint8Array, chosen: string[], write?: string) {
    const game = await start(bytes, chosen), before = await game.read(TEXT);
    if (write !== undefined) game.write(TEXT, write, OPEN_EXISTING);
    await game.end();
    return { text: before, setAside: game.setAside };
}

describe("a start with layers", () => {
    test("a language and a mod change the files, the program and the settings", async () => {
        const game = await start(bundleWith({ coop: COOP, ru: RUSSIAN }), ["ru", "coop"]);
        expect(game.bundle.layers!.active.map(({ id }) => id)).toEqual(["coop", "ru"]);
        expect(game.bundle.manifest).toMatchObject({
            entrypoint: "rom/Game/Coop/Coop.exe", args: "-w -coop", layers: ["coop", "ru"],
            emulator: {
                workingDir: "C:\\Game\\Coop", createDirs: ["C:\\Game\\Coop\\Saves"], appDirDlls: ["d3d9.dll"],
                codepage: 1251, oemCodepage: 866, lcid: 0x419,
            },
        });
        expect(decode(game.bundle.entrypointBytes)).toBe("MZ coop");

        expect(await game.read("c:\\game\\data\\text.pak")).toBe("russian text");
        expect(await game.read("C:\\Game\\Game.exe")).toBe("MZ 1.0");
        // The game sees the names as the bundle and the layer spell them.
        expect(game.vfs.listDirectory("C:\\Game").map(({ name }) => name).sort()).toEqual(["Coop", "Data", "Game.exe"]);
        expect(game.vfs.listDirectory("C:\\Game\\Data").map(({ name }) => name).sort()).toEqual(["Text.pak", "old.txt"]);
        expect(game.vfs.statEntry("C:\\GAME\\COOP\\MAP.PAK")).toMatchObject({ path: "C:\\Game\\Coop\\Map.pak", name: "Map.pak", size: 5 });
    });

    test("a patch replaces the program and hides a file", async () => {
        const game = await start(bundleWith({ patch: PATCH }));
        expect(decode(game.bundle.entrypointBytes)).toBe("MZ 1.1");
        expect(game.bundle.manifest).toMatchObject({ entrypoint: "rom/Game/Game.exe", layers: ["patch 1.1"] });
        expect(await game.read("C:\\Game\\Data\\old.txt")).toBeNull();
        expect(game.vfs.fileExists("C:\\Game\\Data\\old.txt")).toBe(false);
        expect(game.savesId).toBe(GAME);
        expect(game.bundle.layers!.warnings).toEqual([]);
    });

    test("a patch for other files does not start, a language for other files does, and both say so", async () => {
        const bytes = bundleWith({
            patch: { ...PATCH, default: false, replaces: { ...PATCH.replaces, "game.exe": stamp("MZ 0.9") } },
            ru: { ...RUSSIAN, replaces: { "data/TEXT.pak": stamp("text of version 0.9") } },
        });
        await expect(start(bytes, ["patch"])).rejects.toThrow(`"patch" does not fit this version of the game: game.exe (another version).`);
        await expect(start(bytes, ["gone"])).rejects.toThrow(`no layer "gone"`);
        await expect(start(bundleWith(), ["gone"])).rejects.toThrow(`no layer "gone"`);
        const { bundle } = await start(bytes, ["ru"]);
        expect(bundle.layers!.warnings).toEqual([`"ru" was made for other files: data/TEXT.pak (another version). It is used anyway.`]);
        await expect(start(bundleWith({ no: { kind: "mod", removes: { "Game.exe": stamp("MZ 1.0") } } }), ["no"])).rejects.toThrow("remove Game/Game.exe");
    });

    test("a refusal says what the game can start without", async () => {
        const old = { "game.exe": stamp("MZ 0.9"), "Data/Text.pak": stamp("english text") };
        const refusal = async (patch: Partial<Layer>, chosen?: string[]) => {
            const bytes = bundleWith({ patch: { ...PATCH, title: "Patch 1.1", replaces: old, ...patch }, hud: { kind: "mod", requires: ["patch"], title: "Better HUD" }, ru: RUSSIAN });
            return start(bytes, chosen).then(() => undefined, error => (error as LayerRefusal).without);
        };
        expect(await refusal({})).toEqual({ titles: ["Patch 1.1"], rest: [] });
        expect(await refusal({}, ["patch", "hud", "ru"])).toEqual({ titles: ["Patch 1.1", "Better HUD"], rest: ["ru"] });
        expect(await refusal({}, ["ru", "gone"])).toEqual({ titles: ["gone"], rest: ["ru"] });
        expect(await refusal({ required: true })).toBeUndefined();
    });

    test("a bundle without layers, or with none chosen, is as it was", async () => {
        const plain = await start(bundleWith());
        expect(plain.bundle.layers).toBeUndefined();
        expect(plain.bundle.manifest).toEqual(MANIFEST as never);
        const none = await start(bundleWith({ coop: COOP }));
        expect(none.bundle.manifest).toEqual(plain.bundle.manifest);
        expect([...none.bundle.layers!.files.keys()]).toEqual([...buildRomIndex(plain.bundle.archive, "rom").keys()]);
        expect([plain.savesId, none.savesId]).toEqual([GAME, GAME]);
        expect([...(await getContainerDir(GAME, false) as unknown as MemoryFolder).children.keys()]).toEqual(["overlay"]);
    });

    test("a file that the manifest writes does not go over the one of a layer", async () => {
        const writeFiles = [{ path: "C:\\Game\\Data\\text.pak", content: "x" }, { path: "C:\\Game\\game.cfg", content: "y" }];
        const game = await start(bundleWith({ ru: RUSSIAN }, { emulator: { writeFiles } }), ["ru"]);
        expect(game.bundle.manifest.emulator!.writeFiles).toEqual([writeFiles[1]!] as never);
    });

    test("the game keeps its id when a layer starts another program", async () => {
        const bytes = bundleWith({ coop: COOP }, { gameId: undefined, name: "" });
        const without = await start(bytes), withMod = await start(bytes, ["coop"]);
        expect(resolveGameId(withMod.bundle.manifest)).toBe(resolveGameId(without.bundle.manifest));
    });

    test("the loader takes the mark for old versions away", async () => {
        const seeds = [{ root: "HKCU", path: "Software\\Game", values: [] }];
        const marked = buildZip(new Map([["manifest.json", json(MANIFEST)], ["rom/Game/Game.exe", encode("MZ")], ["registry.json", json(markRequired(seeds, true))]]));
        expect((await WgbLoader.fromBuffer(marked)).registry).toEqual(seeds as never);
    });
});

describe("a Japanese bundle whose names were stored as Western letters", () => {
    const western = (text: string) => new TextDecoder("windows-1252").decode(Uint8Array.from(encodeAnsiString(text.replaceAll("/", "\\"), 932)));
    const inZip = (text: string) => western(text).replaceAll("\\", "/");
    const SAVE = "ゲーム\\データ\\セーブ.sav", japanese = "日本語";
    const layer = (more: object) => ({ title: "x", kind: "language", dir: inZip("ゲーム"), ...more });
    /** One layer was made from the names in the bundle, one with the right names. */
    const bundled = (more: object = {}) => buildZip(new Map([
        ["manifest.json", json({ ...MANIFEST, entrypoint: inZip("rom/ゲーム/表示.exe"), emulator: { codepage: 932, createDirs: [western("C:/ゲーム/能力")], writeFiles: [{ path: western("C:/ゲーム/設定.ini"), text: "" }] }, ...more })],
        ["registry.json", json([])], [WGB_LAYERS_INDEX, encodeLayerIndex(undefined, ["old", "new", "en"])],
        [inZip("rom/ゲーム/表示.exe"), encode("MZ")], [inZip("rom/ゲーム/データ/本文.txt"), encode(japanese)],
        [layerMember("old"), json(layer({ id: "old", kind: "patch", replaces: { [inZip("データ/本文.txt")]: layerStamp({ uncompressedSize: 9, crc32: crc32(encode(japanese)) }) } }))],
        [layerMember("old", inZip("データ/本文.txt")), encode("old")],
        [layerMember("new"), json(layer({ id: "new", dir: "ゲーム", exe: "英語.exe" }))],
        [layerMember("new", "データ/本文.txt"), encode("new")], [layerMember("new", "英語.exe"), encode("MZ new")],
        [layerMember("en"), json(layer({ id: "en", locale: { codepage: 1252 } }))],
    ]));
    /** Release 0.9.2 has run the game. */
    const played = async () => {
        const vfs = new VirtualFileSystem();
        await vfs.initOverlay(GAME);
        await vfs.createDirectory("C:\\" + western("ゲーム"));
        await vfs.createDirectory("C:\\" + western("ゲーム/データ"));
        vfs.writeSync(vfs.openSync("C:\\" + western(SAVE), WRITE, CREATE_ALWAYS)!, encode("level 3"));
        await vfs.detachOverlay();
    };

    test.each([[[], japanese, "表示.exe"], [["old"], "old", "表示.exe"], [["new"], "new", "英語.exe"], [["old", "new"], "new", "英語.exe"]])("with the layers %p", async (chosen, text, program) => {
        await played();
        const game = await start(bundled(), chosen);
        expect(await game.read("C:\\ゲーム\\データ\\本文.txt")).toBe(text);
        expect(await game.read("C:\\" + SAVE)).toBe("level 3");
        expect(game.vfs.listDirectory("C:\\").map(({ name }) => name)).toEqual(["ゲーム"]);
        expect(game.bundle.layers!.warnings).toEqual(chosen.includes("new") ? [`"x" was made for other files: データ/本文.txt (${chosen[1] ? `also in "x"` : "already there"}). It is used anyway.`] : []);
        const { manifest, entrypointBytes, archive } = game.bundle;
        expect(manifest).toMatchObject({ entrypoint: "rom/ゲーム/" + program, emulator: { createDirs: ["C:\\ゲーム\\能力"], writeFiles: [{ path: "C:\\ゲーム\\設定.ini" }] } });
        expect(decode(entrypointBytes)).toBe(chosen.includes("new") ? "MZ new" : "MZ");
        // The bundle comes here again after a change of the runtime.
        const names = archive.listEntries().map(({ name }) => name), before = structuredClone(manifest);
        await applyLayers({ ...game.bundle, layers: undefined }, []);
        expect(archive.listEntries().map(({ name }) => name)).toEqual(names);
        expect(manifest.emulator).toEqual(before.emulator);
    });

    test("the save folder keeps the name it has from the stored name of the program", async () => {
        const nameless = { gameId: undefined, name: "" };
        const { bundle } = await start(bundled(nameless));
        expect(bundle.manifest.entrypoint).toBe("rom/ゲーム/表示.exe");
        expect(resolveGameId(bundle.manifest)).toBe(resolveGameId({ ...nameless, entrypoint: inZip("rom/ゲーム/表示.exe") }));
    });

    test("the card in the library judges its layers as the start does", async () => {
        await addToLibrary("game.wgb", bundled());
        const { layers, files } = await readLayerSettings("game.wgb");
        expect([...files.keys()]).toEqual(["ゲーム/表示.exe", "ゲーム/データ/本文.txt"]);
        for (const id of ["old", "new"]) {
            const { problems } = resolveLayers(files, layers, [id]), { bundle } = await start(bundled(), [id]);
            expect(problems.map(({ text }) => text)).toEqual(bundle.layers!.warnings);
        }
    });

    test.each([["stored", inZip], ["right", (text: string) => text]])("a layer in a file of its own with the %s names", async (_what, spell) => {
        const text = spell("データ/本文.txt"), replaced = layerStamp({ uncompressedSize: 9, crc32: crc32(encode(japanese)) });
        await addToLibrary("game.wgb", bundled());
        await writeLayerFile("game.wgb", "file", async out => out.write(buildZip(new Map([
            [WGB_LAYERS_INDEX, encodeLayerIndex(undefined, ["file"])],
            [layerMember("file"), json(layer({ id: "file", dir: spell("ゲーム"), replaces: { [text]: replaced } }))], [layerMember("file", text), encode("file")],
        ])) as Uint8Array<ArrayBuffer>));
        const { layers, files } = await readLayerSettings("game.wgb");
        expect(resolveLayers(files, layers, ["file"]).problems).toEqual([]);
        const game = await start(bundled(), ["file"], await openLayerFiles("game.wgb"));
        expect(await game.read("C:\\ゲーム\\データ\\本文.txt")).toBe("file");
        expect(game.bundle.layers!.warnings).toEqual([]);
    });

    test("a layer with a Western code page asks for the saves by their old names", async () => {
        await played();
        const game = await start(bundled(), ["en"]);
        expect(await game.read("C:\\" + western(SAVE))).toBe("level 3");
        expect(await game.read("C:\\ゲーム\\データ\\本文.txt")).toBe(japanese);
        await game.end();
        expect(await (await start(bundled())).read("C:\\" + SAVE)).toBe("level 3");
    });

    test("a layer with a Japanese code page leaves the saves of a Western bundle alone", async () => {
        const bytes = bundleWith({ ja: { kind: "language", locale: { codepage: 932 } } }), save = "C:\\Game\\Légende.sav";
        const western = await start(bytes);
        western.write(save, "level 3");
        await western.end();
        expect((await start(bytes, ["ja"])).vfs.listDirectory("C:\\Game").map(({ name }) => name)).toContain("Légende.sav");
    });
});

describe("layers in files of their own", () => {
    const KEY = "game.wgb", BUNDLE = bundleWith({ coop: COOP });
    /** A `.wgbl` with these layers. */
    const fileWith = (layers: Record<string, Layer>, more: [string, Uint8Array][] = []) => {
        const members = new Map([[WGB_LAYERS_INDEX, encodeLayerIndex(undefined, Object.keys(layers))], ...more]);
        for (const [id, { files = {}, ...layer }] of Object.entries(layers)) {
            members.set(layerMember(id), json({ id, title: id, dir: "Game", ...layer }));
            for (const [path, text] of Object.entries(files)) members.set(layerMember(id, path), encode(text));
        }
        return new File([buildZip(members) as Uint8Array<ArrayBuffer>], "any name.wgbl");
    };
    const add = async (file: File) => addLayerFile(KEY, await readLayerSettings(KEY), file);
    const opened = () => openLayerFiles(KEY, file => WgbCache.openLayerSource(file as never));
    const stored = async () => [...(await (await (await disk.getDirectoryHandle("bottleship")).getDirectoryHandle("wgb-layers")).getDirectoryHandle(KEY)).children.keys()];
    beforeEach(() => addToLibrary(KEY, BUNDLE));
    afterEach(() => WgbCache.releaseMountedSource());

    test("the game reads them like the layers of the bundle", async () => {
        expect(await add(fileWith({ ru: RUSSIAN }))).toBe("ru");
        const game = await start(BUNDLE, ["ru", "coop"], await opened());
        expect(game.bundle.layers!.active.map(({ id }) => id)).toEqual(["coop", "ru"]);
        expect(await game.read(TEXT)).toBe("russian text");
        const file = game.vfs.openSync(TEXT, READ, OPEN_EXISTING)!;
        expect(decode(game.vfs.readSync(file, 7)!)).toBe("russian");
        expect(await game.read("C:\\Game\\Coop\\Map.pak")).toBe("a map");
        expect(game.bundle.manifest.emulator).toMatchObject({ codepage: 1251 });
        // The running game keeps its files, like that of the bundle.
        await expect(removeAddedLayers(KEY, "ru")).rejects.toThrow("The game is running");
        await expect(add(fileWith({ ru: RUSSIAN }))).rejects.toThrow("The game is running");
        WgbCache.releaseMountedSource();
        await removeAddedLayers(KEY, "ru");
        expect(await stored()).toEqual([]);
    });

    test("one takes the place of the layer with its id, unless the game needs that", async () => {
        await add(fileWith({ coop: { ...COOP, version: "2" } }));
        const { layers, added } = await readLayerSettings(KEY);
        expect(layers.map(({ layer: { id, version } }) => [id, version])).toEqual([["coop", "2"]]);
        expect(added).toEqual(["coop"]);
        await addToLibrary(KEY, bundleWith({ coop: { ...COOP, required: true } }));
        expect((await readLayerSettings(KEY)).layers[0]!.layer.version).toBeUndefined();
        await expect(add(fileWith({ coop: COOP }))).rejects.toThrow("does not work without its own");
    });

    test("what is no layer file is refused and leaves nothing", async () => {
        for (const [file, message] of [
            [new File(["text"], "a.wgbl"), "EOCD"], [new File([BUNDLE as Uint8Array<ArrayBuffer>], "a.wgbl"), "not a file with one"], [fileWith({}), "not a file with one"],
            [fileWith({ a: RUSSIAN, b: RUSSIAN }), "not a file with one"], [fileWith({ a: { ...RUSSIAN, required: true } }), "cannot be required"],
            [fileWith({ a: { ...RUSSIAN, later: 1 } as never }), `does not know "later"`],
        ] as const) await expect(add(file)).rejects.toThrow(message);
        await expect(stored()).rejects.toThrow();
    });

    test("one that this version cannot read stops only a start with it", async () => {
        await writeLayerFile(KEY, "new", async out => out.write(await fileWith({ new: { ...RUSSIAN, later: 1 } as never }).arrayBuffer()));
        await add(fileWith({ ru: RUSSIAN }));
        expect((await readLayerSettings(KEY)).layers.map(({ layer, broken }) => [layer.id, broken?.includes(`"later"`)])).toEqual([["coop", undefined], ["new", true], ["ru", undefined]]);
        expect(await (await start(BUNDLE, ["ru"], await opened())).read(TEXT)).toBe("russian text");
        WgbCache.releaseMountedSource();
        const refusal = await start(BUNDLE, ["ru", "new"], await opened()).catch(error => error as LayerRefusal);
        expect(refusal).toMatchObject({ message: expect.stringContaining(`"new" cannot be used`), without: { rest: ["ru"], titles: ["new"] } });
    });

    test("they are on the card, and go with the game or one by one", async () => {
        await add(fileWith({ ru: RUSSIAN }));
        await add(fileWith({ de: { kind: "language", files: { "Data/Text.pak": "german text" } } }));
        await saveLayerChoice(KEY, ["coop", "ru"]);
        expect((await listAddedGames())[0]!.layers).toEqual(["coop", "ru"]);
        expect(decode(new Uint8Array(await (await getLayerFile(KEY, "ru")).arrayBuffer()))).toContain("russian text");
        const [{ bytes, layerBytes }] = await listCachedBundles() as [CachedBundleInfo];
        expect(layerBytes).toBeGreaterThan(0);
        expect(bytes - layerBytes).toBe(BUNDLE.length);
        await removeAddedLayers(KEY, "ru");
        expect([await stored(), await loadOverrides()]).toEqual([["de.wgbl"], { [KEY]: { layers: ["coop"] } }]);
        await saveLayerChoice(KEY, ["coop", "de"]);
        await removeAddedGame(KEY);
        await addToLibrary(KEY, BUNDLE);
        expect((await readLayerSettings(KEY)).layers.map(({ layer }) => layer.id)).toEqual(["coop"]);
        expect(await loadOverrides()).toEqual({ [KEY]: { layers: ["coop"] } });
    });

    describe("made from the files of a mod", () => {
        // Long enough to be more than one block when it is deflated.
        const long = Array.from({ length: 600_000 }, (_, i) => String.fromCharCode(33 + (Math.imul(i, i + 0x9e3779b1) >>> 26))).join("");
        const files = { "Mod/Data/Text.pak": long, "Mod/Game.exe": "MZ 1.0", "Mod/Data/New.pak": "new", "Mod/Empty/": "" };
        const asFolder = async () => {
            const root = new MemoryFolder("Mod 1.2");
            for (const [path, text] of Object.entries(files)) {
                const parts = path.split("/"), name = parts.pop()!;
                let folder = root;
                for (const part of parts) folder = await folder.getDirectoryHandle(part, { create: true });
                if (name) (await folder.getFileHandle(name, { create: true })).content.write(encode(text), 0);
            }
            return readModFolder(root as never);
        };
        const asZip = async (damaged = false) => {
            const root = await mkdtemp(join(tmpdir(), "bs-mod-zip-"));
            try {
                const writer = new ZipStoreWriter(join(root, "mod.zip"));
                for (const [path, text] of Object.entries(files)) writer.addDeflated(path, [deflateRawSync(encode(text))], text.length, crc32(encode(damaged ? text + "!" : text)));
                writer.addBuffer("__MACOSX/Mod/._Game.exe", Buffer.from("x"));
                writer.finish();
                return await readModZip(new File([await readFile(join(root, "mod.zip"))], "Mod 1.2.zip"));
            } finally { await rm(root, { recursive: true, force: true }); }
        };
        const create = async (mod: ModFiles, stop = new AbortController(), onProgress: (percent: number) => void = () => {}) => {
            const settings = await readLayerSettings(KEY), game = gameBelow(settings, []);
            const { from, dir } = guessPlace([...mod.files.keys()], game, settings.program);
            await createLayerFile(KEY, settings, game, { id: "mod", title: mod.name, kind: "mod", dir }, mod, from, onProgress, stop.signal);
        };

        test.each([["a folder", asFolder], ["a ZIP", asZip]])("%s", async (_what, read) => {
            const mod = await read(), percents: number[] = [];
            await create(mod, undefined, percent => percents.push(percent));
            expect(percents.at(-1)).toBeGreaterThan(90);
            const { layers } = await readLayerSettings(KEY), { layer, files: brought } = layers.find(({ layer }) => layer.id === "mod")!;
            // The program is the one that the game has.
            expect(layer).toEqual({
                id: "mod", title: "Mod 1.2", kind: "mod", dir: "Game", anchor: "Game.exe", createDirs: ["Empty"], replaces: { "Data/Text.pak": stamp("english text") },
            });
            expect([...brought.keys()].sort()).toEqual(["Data/New.pak", "Data/Text.pak"]);
            const game = await start(BUNDLE, ["mod"], await opened());
            expect(game.bundle.layers!.warnings).toEqual([]);
            const file = (await game.vfs.open(TEXT, READ, OPEN_EXISTING))!;
            expect(decode(await game.vfs.read(file, 1_000_000))).toBe(long);
        });

        test("a damaged ZIP, a stop and other archives leave nothing", async () => {
            await expect(create(await asZip(true))).rejects.toThrow("Damaged");
            const stop = new AbortController();
            await expect(create(await asZip(), stop, () => stop.abort())).rejects.toThrow();
            expect(await stored()).toEqual([]);
            await expect(readModZip(new File(["7z"], "mod.7z"))).rejects.toThrow("Unpack it");
            await expect(readModZip(new File([BUNDLE as Uint8Array<ArrayBuffer>], "a.wgb"))).rejects.toThrow("is a game");
        });
    });
});

describe("the choice in the library", () => {
    beforeEach(async () => {
        await addToLibrary("game.wgb", bundleWith({ patch: PATCH, coop: COOP }));
        await addToLibrary("plain.wgb", bundleWith());
    });
    const onCard = async () => (await listAddedGames()).map(({ key, layers }) => [key, layers]);

    test("is on the card and apart from the edits of the manifest", async () => {
        expect(await onCard()).toEqual([["game.wgb", ["patch"]], ["plain.wgb", undefined]]);
        await saveLayerChoice("game.wgb", ["coop"]);
        expect(await onCard()).toEqual([["game.wgb", ["coop"]], ["plain.wgb", undefined]]);
        await saveOverride("game.wgb", { args: "-window" });
        expect(await loadOverrides()).toEqual({ "game.wgb": { args: "-window", layers: ["coop"] } });
        expect(await getEffectiveManifest("game.wgb")).toMatchObject({ args: "-window", entrypoint: MANIFEST.entrypoint });
        await saveOverride("game.wgb", null);
        expect(await loadOverrides()).toEqual({ "game.wgb": { layers: ["coop"] } });
        await saveLayerChoice("game.wgb", []);
        expect(await onCard()).toEqual([["game.wgb", []], ["plain.wgb", undefined]]);
        await saveLayerChoice("game.wgb", null);
        expect(await loadOverrides()).toEqual({});
    });

    test("is read with the files that the layers lie on", async () => {
        await saveLayerChoice("game.wgb", ["coop"]);
        const { layers, files, chosen } = await readLayerSettings("game.wgb");
        expect(layers.map(({ layer }) => layer.id)).toEqual(["patch", "coop"]);
        expect([...files.keys()]).toEqual(["Game/Game.exe", "Game/Data/Text.pak", "Game/Data/old.txt"]);
        expect(chosen).toEqual(["coop"]);
        await expect(readLayerSettings("gone.wgb")).rejects.toThrow("not in this library");
    });
});

describe("the saves of a set of mods", () => {
    const active = (...layers: (Partial<ContentLayer> & { id: string })[]) => layers.map(layer => ({ title: layer.id, kind: "mod", ...layer }) as ContentLayer);

    test("each set of mods has its own, whatever else is active", () => {
        expect(layerSavesId(GAME, active({ id: "ru", kind: "language" }, { id: "p", kind: "patch" }, { id: "hud", saves: "shared" }))).toBe(GAME);
        const both = layerSavesId(GAME, active({ id: "b" }, { id: "a", version: "2" }, { id: "ru", kind: "language" }));
        expect(both).toBe(layerSavesId(GAME, active({ id: "a" }, { id: "b" })));
        expect(new Set([both, ...["a", "b", "a.b"].map(id => layerSavesId(GAME, active({ id })))]).size).toBe(4);
        const long = (last: string) => layerSavesId(GAME, active(...[..."abcdef"].map(letter => ({ id: letter.repeat(40) })), { id: last }));
        expect(long("y").length).toBeLessThan(180);
        expect(long("y")).not.toBe(long("z"));
    });

    const SAVE = "C:\\Game\\slot1.sav";
    test("a set starts with a copy of the game's saves and goes its own way", async () => {
        const bytes = bundleWith({ coop: COOP });
        const first = await start(bytes);
        first.write(SAVE, "level 3");
        await first.end();

        const mod = await start(bytes, ["coop"]);
        expect(mod.copied).toBe(true);
        expect(await mod.read(SAVE)).toBe("level 3");
        mod.write(SAVE, "level 4 with the mod");
        await mod.end();

        const plain = await start(bytes);
        expect(await plain.read(SAVE)).toBe("level 3");
        await plain.end();
        const again = await start(bytes, ["coop"]);
        expect(again.copied).toBe(false);
        expect(await again.read(SAVE)).toBe("level 4 with the mod");
    });

    test("an interrupted copy is made again, and a game without saves needs none", async () => {
        const bytes = bundleWith({ coop: COOP });
        const fresh = await start(bytes, ["coop"]);
        expect(fresh.copied).toBe(false);
        await fresh.end();

        newDisk();
        const first = await start(bytes);
        first.write(SAVE, "level 3");
        await first.end();
        for (let crash = 1, done = false; !done; crash++) {
            const { stopped } = await crashAt(crash, () => start(bytes, ["coop"]).then(game => game.end()));
            done = !stopped;
            const mod = await start(bytes, ["coop"]);
            expect(await mod.read(SAVE)).toBe("level 3");
            await mod.end();
            const games = await (await disk.getDirectoryHandle("bottleship")).getDirectoryHandle("games");
            for (const name of [...games.children.keys()]) if (name.includes("coop")) games.children.delete(name);
        }
    });
});

/** Runs `work` with a storage that fails from its `at`-th change on, like a tab that is closed there. */
async function crashAt(at: number, work: () => Promise<unknown>): Promise<{ stopped: boolean }> {
    const folder = new MemoryFolder(), file = Object.getPrototypeOf(await folder.getFileHandle("x", { create: true }));
    const targets: [Record<string, (...args: unknown[]) => unknown>, string][] = [
        [file, "move"], [file, "createWritable"], [MemoryFolder.prototype as never, "removeEntry"],
    ];
    const before = targets.map(([type, name]) => type[name]!);
    let changes = 0, stopped = false;
    targets.forEach(([type, name], i) => {
        type[name] = function (this: unknown, ...args: unknown[]) {
            if (++changes < at) return before[i]!.apply(this, args);
            stopped = true;
            throw new Error("the tab is closed");
        };
    });
    try { await work(); }
    catch (error) { if (!stopped) throw error; }
    finally { targets.forEach(([type, name], i) => { type[name] = before[i]!; }); }
    return { stopped };
}

describe("files that the game has written", () => {
    const bytes = bundleWith({ ru: RUSSIAN, de: { kind: "language", files: { "Data/Text.pak": "german text" } } });

    test("wait while another version of the file is in use, and come back with it", async () => {
        expect(await play(bytes, [], "E")).toEqual({ text: "english text", setAside: [] });
        expect(await play(bytes, ["ru"], "RUS")).toEqual({ text: "russian text", setAside: [TEXT] });
        expect(await play(bytes, ["ru"])).toEqual({ text: "RUSsian text", setAside: [] });
        expect(await play(bytes, ["de"])).toEqual({ text: "german text", setAside: [TEXT] });
        expect(await play(bytes, [])).toEqual({ text: "English text", setAside: [] });
        expect(await play(bytes, ["ru"])).toEqual({ text: "RUSsian text", setAside: [TEXT] });
        // Also when the layers are no longer in the bundle.
        expect(await play(bundleWith(), [])).toEqual({ text: "English text", setAside: [TEXT] });
    });

    test("nothing stays behind when all of them are back", async () => {
        await play(bytes, [], "E");
        await play(bytes, ["ru"]);
        const container = await getContainerDir(GAME, false) as unknown as MemoryFolder;
        expect(container.children.has(LAYER_STATE_FILE)).toBe(true);
        await play(bytes, []);
        expect(container.children.has(LAYER_STATE_FILE)).toBe(false);
        expect((await container.getDirectoryHandle(SET_ASIDE_DIR)).children.size).toBe(0);
    });

    test("a file of the game's own, and one that no layer changes, stay where they are", async () => {
        const first = await start(bytes, []);
        first.write("C:\\Game\\slot1.sav", "level 3");
        first.write("C:\\Game\\Game.exe", "cracked");
        await first.end();
        const russian = await start(bytes, ["ru"]);
        expect(russian.setAside).toEqual([]);
        expect(await russian.read("C:\\Game\\slot1.sav")).toBe("level 3");
        expect(await russian.read("C:\\Game\\Game.exe")).toBe("cracked");
    });

    test("a file where a layer brings a new one waits as well", async () => {
        const mod = bundleWith({ hud: { kind: "mod", saves: "shared", files: { "Data/hud.cfg": "of the mod" } } }), path = "C:\\Game\\Data\\hud.cfg";
        const first = await start(mod);
        first.write(path, "of the player");
        await first.end();
        const second = await start(mod, ["hud"]);
        expect(second.setAside).toEqual([path]);
        expect(await second.read(path)).toBe("of the mod");
        await second.end();
        expect(await (await start(mod)).read(path)).toBe("of the player");
    });

    test("a shortened file and its times come back as they were", async () => {
        const times = { creation: 11n, access: 12n, write: 13n };
        const first = await start(bytes, []);
        first.write(TEXT, "cut");
        await first.vfs.flushAll();
        first.vfs.setTimes(TEXT, times);
        await first.end();
        await play(bytes, ["ru"]);
        const again = await start(bytes, []);
        expect(await again.read(TEXT)).toBe("cut");
        expect(again.vfs.getFileSize(TEXT)).toBe(3);
        expect(again.vfs.statEntry(TEXT)!.times).toEqual(times);
    });

    test("no start that is interrupted loses one", async () => {
        const prepare = async () => {
            newDisk();
            await play(bytes, [], "E");
            await play(bytes, ["ru"], "RUS");
        };
        for (const next of [["ru"], ["de"], []]) for (const interrupted of [["de"], []]) {
            for (let crash = 1, done = false; !done; crash++) {
                await prepare();
                done = !(await crashAt(crash, () => start(bytes, interrupted).then(game => game.end()))).stopped;
                const expected: Record<string, string> = { ru: "RUSsian text", de: "german text", "": "English text" };
                expect((await play(bytes, next)).text).toBe(expected[next.join()]!);
                for (const chosen of [[], ["ru"], ["de"]]) expect((await play(bytes, chosen)).text).toBe(expected[chosen.join()]!);
            }
        }
    });

    test("an interrupted start leaves nothing that a later one takes for a file", async () => {
        for (let crash = 1, done = false; !done; crash++) for (const next of [["ru"], []]) {
            newDisk();
            const first = await start(bytes, []);
            first.write(TEXT, "cut");
            await first.end();
            done = !(await crashAt(crash, () => start(bytes, ["ru"]).then(game => game.end()))).stopped;
            if (next.length) {
                await play(bytes, next, "RUS");
                expect((await play(bytes, next)).text).toBe("RUSsian text");
            }
            const game = await start(bytes, []);
            expect(await game.read(TEXT)).toBe("cut");
            await game.vfs.deleteFile(TEXT);
            await game.end();
            expect((await play(bytes, [])).text).toBe("english text");
        }
    });

    test("go with an export of the saves", async () => {
        await play(bytes, [], "E");
        await play(bytes, ["ru"], "RUS");
        const archive = (await exportContainer(GAME))!;
        newDisk();
        await importContainer(GAME, archive);
        expect((await play(bytes, ["ru"])).text).toBe("RUSsian text");
        expect((await play(bytes, [])).text).toBe("English text");
    });
});

describe("registry values of layers", () => {
    const seed = (values: Record<string, number>, path = "Software\\Game"): RegistrySeed =>
        ({ root: "HKCU", path, values: Object.entries(values).map(([name, data]) => ({ name, type: "REG_DWORD", data })) });
    const BUNDLE = seed({ Language: 1, Sound: 1 });

    /** One start with these values of layers; the game then writes `changes`. */
    function boot(saved: ReturnType<RegistryStore["serialize"]> | null, layers: RegistrySeed[], changes: Record<string, number> = {}) {
        const registry = new RegistryStore();
        registry.seed(BUNDLE);
        registry.restoreWithLayers(saved, layers);
        const values = (path: string) => {
            const found = Object.entries(registry.serialize().keys).find(([key]) => key.toLowerCase().endsWith(path.toLowerCase()))?.[1];
            return found && Object.fromEntries(Object.values(found).map(({ name, data }) => [name, data]));
        };
        const before = values("Software\\Game"), mod = values("Software\\Mod");
        const key = registry.open("HKCU", "Software\\Game")!;
        for (const [name, data] of Object.entries(changes)) registry.setValue(key, name, { name, type: "REG_DWORD", data });
        return { values: before, mod, saved: JSON.parse(JSON.stringify(registry.serialize())) as ReturnType<RegistryStore["serialize"]> };
    }

    test("are there while the layer is active and leave with it", () => {
        const first = boot(null, []);
        const on = boot(first.saved, [seed({ language: 7, Extra: 1 }), seed({ Hud: 1 }, "Software\\Mod")]);
        expect(on.values).toEqual({ language: 7, Sound: 1, Extra: 1 });
        expect(on.mod).toEqual({ Hud: 1 });
        const off = boot(on.saved, []);
        expect(off.values).toEqual({ Language: 1, Sound: 1 });
        expect(off.mod).toBeUndefined();
        expect(off.saved).not.toHaveProperty("layers");
        expect(off.saved.keys).toEqual(first.saved.keys);
    });

    test("are the game's to change, until the layer brings another one", () => {
        const on = boot(null, [seed({ Language: 7 })], { Language: 9 });
        expect(boot(on.saved, [seed({ Language: 7 })]).values).toMatchObject({ Language: 9 });
        expect(boot(on.saved, []).values).toMatchObject({ Language: 9 });
        expect(boot(on.saved, [seed({ Language: 8 })]).values).toMatchObject({ Language: 8 });
    });

    test("the last layer wins", () => {
        expect(boot(null, [seed({ Language: 7 }), seed({ LANGUAGE: 8 })]).values).toEqual({ LANGUAGE: 8, Sound: 1 });
    });
});
