/**
 * Content layers: patches, mods and languages on an untouched bundle. The rules of which file the
 * guest sees, what the tools write, and that baking and the wizard keep them.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
    insertLayer, layerMember, markRequired, parseContentLayer, readContentLayers, resolveLayers, switchLayer, wantedLayers,
    type ContentLayer, type FileStamp, type LayerFile, type LoadedLayer,
} from "@bottleship/formats/wgb/content-layers";
import { guessPlace, layerIdFor, ownWindowsDlls } from "@bottleship/formats/wgb/layer-build";
import {
    aotEntryName, aotSigningBytes, encodeLayerIndex, guestFiles, readAotLayer, wgbAotCatalogId, wgbLayerBaseId, wgbLayerHash, WGB_LAYER_ID, WGB_LAYERS_INDEX,
    type WgbAotLayer,
} from "@bottleship/formats/wgb/layers";
import { buildZip } from "@bottleship/formats/wgb/zip-build";
import { BlobSource, BufferSource, ZipArchive } from "@bottleship/formats/zip";
import { MemoryFolder } from "../../src/worker/runtime/filesystem/memory-opfs";
import { RegistryStore } from "../../src/worker/runtime/filesystem/registry";
import { finalizeBundle } from "../../src/worker/runtime/filesystem/wgb-build";
import { buildRomIndex } from "../../src/worker/runtime/filesystem/wgb-loader";
import { compressWgb } from "../wgb-compress";

/** A file whose contents are the number `version`. */
const file = (version: number): LayerFile => ({ uncompressedSize: 100, crc32: version });
const stamp = (version: number): FileStamp => [100, version.toString(16).padStart(8, "0")];
const files = (content: Record<string, number>) => new Map(Object.entries(content).map(([path, version]) => [path, file(version)]));

function layer(id: string, kind: ContentLayer["kind"], content: Record<string, number>, more: Partial<ContentLayer> = {}): LoadedLayer<LayerFile> {
    return { layer: { id, title: id.toUpperCase(), kind, dir: "Game", ...more }, files: files(content) };
}

const GAME = files({ "Game/Game.exe": 1, "Game/Data/Text.pak": 2, "Game/intro.bik": 3 });
const see = (layers: LoadedLayer<LayerFile>[], chosen?: string[], base = GAME) => {
    const plan = resolveLayers(base, layers, chosen);
    return {
        files: Object.fromEntries([...plan.files.values()].map(({ path, file }) => [path, file.crc32])),
        active: plan.active.map(({ layer }) => layer.id),
        refused: plan.problems.filter(({ refuse }) => refuse).map(({ text }) => text),
        warned: plan.problems.filter(({ refuse }) => !refuse).map(({ text }) => text),
    };
};

describe("what the guest sees", () => {
    const patch = layer("patch", "patch", { "game.exe": 11, "data/new.pak": 12 }, { replaces: { "game.exe": stamp(1) }, removes: { "INTRO.bik": stamp(3) } });

    test("a layer replaces, adds and removes files, whatever case the names are in", () => {
        expect(see([patch], ["patch"])).toEqual({
            files: { "Game/Game.exe": 11, "Game/Data/Text.pak": 2, "Game/data/new.pak": 12 }, active: ["patch"], refused: [], warned: [],
        });
        expect(see([patch], [])).toMatchObject({ files: { "Game/Game.exe": 1, "Game/intro.bik": 3 }, active: [] });
    });

    test("without a choice the default layers are active, and required ones always are", () => {
        const layers = [layer("a", "patch", { a: 1 }, { required: true }), layer("b", "mod", { b: 1 }, { default: true }), layer("c", "mod", { c: 1 })];
        expect(see(layers).active).toEqual(["a", "b"]);
        expect(see(layers, []).active).toEqual(["a"]);
        expect(see(layers, ["c"]).active).toEqual(["a", "c"]);
    });

    test("the last layer wins, and a file that two of them bring is named", () => {
        const layers = [layer("one", "mod", { "Data/Text.pak": 20 }, { replaces: { "Data/Text.pak": stamp(2) } }),
            layer("two", "mod", { "data/text.PAK": 21 }, { replaces: { "data/text.PAK": stamp(2) } })];
        const both = see(layers, ["one", "two"]);
        expect(both.files["Game/Data/Text.pak"]).toBe(21);
        expect(both.refused).toEqual([]);
        expect(both.warned).toEqual([`"TWO" was made for other files: data/text.PAK (also in "ONE"). It is used anyway.`]);
        expect(see(layers, ["two"]).warned).toEqual([]);
    });

    test("a patch for another version of the game stops the start and says why", () => {
        const other = files({ "Game/Game.exe": 9, "Game/Data/new.pak": 5 });
        expect(see([patch], ["patch"], other).refused).toEqual([
            `"PATCH" does not fit this version of the game: game.exe (another version), data/new.pak (already there), intro.bik (missing).`,
        ]);
        const many = layer("many", "patch", Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i}`, 1])),
            { replaces: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i}`, stamp(7)])) });
        expect(see([many], ["many"]).refused[0]).toEndWith("f3 (missing), f4 (missing) and 3 more.");
    });

    test("a patch fits a game that has it already", () => {
        const patched = files({ "Game/Game.exe": 11, "Game/Data/new.pak": 12, "Game/intro.bik": 3 });
        expect(see([patch], ["patch"], patched)).toMatchObject({ refused: [], warned: [] });
    });

    test("a language for another version of the game is used, with a warning", () => {
        const russian = layer("ru", "language", { "Data/Text.pak": 30 }, { replaces: { "Data/Text.pak": stamp(8) }, removes: { "Data/Old.pak": stamp(1) } });
        const seen = see([russian], ["ru"]);
        expect(seen.files["Game/Data/Text.pak"]).toBe(30);
        expect(seen.refused).toEqual([]);
        expect(seen.warned).toEqual([`"RU" was made for other files: Data/Text.pak (another version). It is used anyway.`]);
    });

    test("a missing requirement, two languages and an unknown layer are refused", () => {
        const layers = [layer("a", "patch", { a: 1 }), layer("b", "mod", { b: 1 }, { requires: ["a"] }),
            layer("ru", "language", { ru: 1 }), layer("de", "language", { de: 1 }),
            layer("x", "mod", { x: 1 }, { group: "textures" }), layer("y", "mod", { y: 1 }, { group: "textures" })];
        expect(see(layers, ["b"]).refused).toEqual([`"B" needs "A".`]);
        expect(see(layers, ["a", "b"]).refused).toEqual([]);
        expect(see(layers, ["ru", "de"]).refused).toEqual([`Only one of "RU" and "DE" can be active.`]);
        expect(see(layers, ["x", "y", "ru"]).refused).toEqual([`Only one of "X" and "Y" can be active.`]);
        expect(see(layers, ["gone"]).refused).toEqual([`This bundle has no layer "gone".`]);
    });

    test("the anchor finds the game in another folder", () => {
        const mod = layer("mod", "mod", { "mods/a.pak": 40 }, { anchor: "game.EXE" });
        const elsewhere = files({ "Program Files/The Game/Game.exe": 1 });
        expect(Object.keys(see([mod], ["mod"], elsewhere).files)).toContain("Program Files/The Game/mods/a.pak");
        // The folder the author names wins over other places that have such a file.
        expect(Object.keys(see([mod], ["mod"], files({ "Game/Game.exe": 1, "Backup/Game.exe": 1 })).files)).toContain("Game/mods/a.pak");
        expect(see([mod], ["mod"], files({ "A/Game.exe": 1, "B/Game.exe": 1 })).refused[0]).toEndWith(`"game.EXE" is there more than once: C:/A, C:/B.`);
        expect(see([mod], ["mod"], files({ "Game/NotGame.exe": 1 })).refused[0]).toEndWith(`"game.EXE" is not there.`);
        const atRoot = layer("root", "mod", { "a.pak": 1 }, { dir: undefined, anchor: "Game.exe" });
        expect(Object.keys(see([atRoot], ["root"], files({ "Game.exe": 1 })).files)).toContain("a.pak");
    });

    test("a program that a layer starts has to be there", () => {
        expect(see([layer("m", "mod", { "bin/mod.exe": 1 }, { exe: "BIN/mod.exe" })], ["m"]).refused).toEqual([]);
        expect(see([layer("m", "mod", {}, { exe: "bin/mod.exe" })], ["m"]).refused).toEqual([`"M" starts bin/mod.exe, which is not there.`]);
    });
});

test("a switched layer takes along what it needs, and leaves with what it needed", () => {
    const layers = [layer("p", "patch", {}, { default: true }), layer("base", "mod", {}, { requires: ["p"] }), layer("extra", "mod", {}, { requires: ["base"] }),
        layer("ru", "language", {}), layer("de", "language", {}), layer("fix", "patch", {}, { required: true })].map(({ layer }) => layer);
    expect(wantedLayers(layers)).toEqual(["p", "fix"]);
    expect(wantedLayers(layers, ["ru"])).toEqual(["ru", "fix"]);
    expect(switchLayer(layers, [], "extra", true)).toEqual(["extra", "base", "p"]);
    expect(switchLayer(layers, ["ru", "extra", "base", "p"], "p", false)).toEqual(["ru"]);
    expect(switchLayer(layers, ["ru", "p"], "de", true)).toEqual(["p", "de"]);
    expect(switchLayer(layers, ["gone", "p"], "gone", false)).toEqual(["p"]);
});

test("layers are applied as patches, mods, languages, and after what they need", () => {
    let order: LoadedLayer<LayerFile>[] = [];
    const add = (...added: LoadedLayer<LayerFile>[]) => { for (const one of added) order = insertLayer(order, one); };
    add(layer("ru", "language", {}), layer("mod", "mod", {}), layer("p1", "patch", {}), layer("p2", "patch", {}, { requires: ["p1"] }),
        layer("fix", "patch", {}, { requires: ["mod"] }));
    expect(order.map(({ layer }) => layer.id)).toEqual(["p1", "p2", "mod", "fix", "ru"]);
    order = order.filter(({ layer }) => layer.id !== "p1");
    add(layer("p1", "patch", {}));
    expect(order.map(({ layer }) => layer.id)).toEqual(["p1", "p2", "mod", "fix", "ru"]);
});

describe("the place that a mod is given", () => {
    const game = (...paths: string[]) => new Map(paths.map(path => [path.toLowerCase(), { path, file: file(1) }]));
    const HL = game("Half-Life/hl.exe", "Half-Life/valve/liblist.gam", "Half-Life/valve/maps/c1a0.bsp", "Half-Life/valve/sound/x.wav");
    const UT = game("UT/System/UT.exe", "UT/System/Core.u", "UT/Maps/a.ut2", "UT/Textures/a.utx", "UT/Help/readme.txt");

    test.each([
        ["files with namesakes in the game", UT, "UT/System/UT.exe", ["system/core.u", "maps/new.ut2"], { from: "", dir: "UT" }],
        ["new files in folders of the game", UT, "UT/System/UT.exe", ["Maps/new.ut2", "Textures/new.utx", "readme.txt"], { from: "", dir: "UT" }],
        ["the content of one folder of the game", UT, "UT/System/UT.exe", ["a.ut2", "b.ut2"], { from: "", dir: "UT/Maps" }],
        ["the folder of the game itself", UT, "UT/System/UT.exe", ["UT/Maps/a.ut2"], { from: "", dir: "" }],
        ["a folder named after the mod", UT, "UT/System/UT.exe", ["My Mod 1.2/Files/Maps/new.ut2", "My Mod 1.2/Files/System/new.u"], { from: "My Mod 1.2/Files", dir: "UT" }],
        ["a new folder beside those of the game", HL, "Half-Life/hl.exe", ["cstrike/liblist.gam", "cstrike/maps/de_x.bsp", "cstrike/sound/y.wav"], { from: "", dir: "Half-Life" }],
        ["nothing that the game knows", UT, "UT/System/UT.exe", ["new.dll"], { from: "", dir: "UT/System" }],
        ["only a readme with a namesake", UT, "UT/System/UT.exe", ["readme.txt", "a.dll", "b.dll"], { from: "", dir: "UT/System" }],
    ])("%s", (_what, game, program, paths, place) => expect(guessPlace(paths, game, program)).toEqual(place));
});

test("a DLL of Windows counts only beside the program", () => {
    const paths = ["DInput8.dll", "d3d9.dll", "d3dx9_43.dll", "binkw32.dll", "scripts/winmm.dll"];
    expect(ownWindowsDlls(paths, "Game", "game/Game.exe")).toEqual(["dinput8.dll", "d3d9.dll"]);
    expect(ownWindowsDlls(paths, "", "Game.exe")).toEqual(["dinput8.dll", "d3d9.dll"]);
    expect(ownWindowsDlls(paths, "Game", "Game/scripts/Game.exe")).toEqual(["winmm.dll"]);
    expect(ownWindowsDlls(paths, "Game", "Game/System/Game.exe")).toEqual([]);
});

test("the id of a new layer comes from its title", () => {
    expect(layerIdFor("Better HUD 1.2!", "mod")).toBe("better-hud-1-2");
    expect(layerIdFor("Hochauflösend", "mod")).toBe("hochauflosend");
    const others = ["Мод 2", "Карта 2", "Русский", "a".repeat(60), "a".repeat(61), "!!!", "…"].map(title => layerIdFor(title, "language"));
    expect(new Set(others).size).toBe(others.length);
    for (const id of others) expect(id).toMatch(WGB_LAYER_ID);
});

test("a description that is not understood completely is refused by name", () => {
    const good = { id: "m", title: "Mod", kind: "mod" };
    const parse = (more: object, names: string[] = ["a.pak"]) => () => parseContentLayer({ ...good, ...more }, "m", names);
    expect(parse({})()).toMatchObject(good);
    expect(parse({ shaders: 1 })).toThrow(`Layer "m": this version of BottleShip does not know "shaders"`);
    expect(parse({ kind: "dlc" })).toThrow(`"kind" is not valid`);
    expect(parse({ title: undefined })).toThrow(`"title" is not valid`);
    expect(parse({ id: "n" })).toThrow(`belongs to "n"`);
    for (const path of ["../a", "a/../b", "C:/a", "/a", "a//b", "a\\b", "a/.", "a ", ""]) {
        expect(parse({}, [path])).toThrow("bad file name");
        if (path) expect(parse({ dir: path })).toThrow(`"dir" is not valid`);
    }
    expect(parse({}, ["a.pak", "A.PAK"])).toThrow(`"A.PAK" is there twice`);
    expect(parse({ replaces: { "b.pak": stamp(1) } })).toThrow(`replaces "b.pak" but does not bring it`);
    expect(parse({ removes: { "A.pak": stamp(1) } })).toThrow(`removes "A.pak" and brings it`);
    expect(parse({ registry: [{ root: "HKLM", path: "A", values: [{ name: "x", type: "REG_DWORD", data: "1" }] }] })).toThrow(`"registry" is not valid`);
});

const encode = (text: string) => new TextEncoder().encode(text);
const hex = (buffer: ArrayBuffer) => Buffer.from(buffer).toString("hex");
const MANIFEST = { gameId: "layers-test", entrypoint: "rom/Game/Game.exe", rom: "rom" };
const BUNDLE = buildZip(new Map([
    ["manifest.json", encode(JSON.stringify(MANIFEST))],
    ["rom/Game/Game.exe", encode("MZ version 1.0")], ["rom/Game/Data/Text.pak", encode("english")], ["rom/Game/intro.bik", encode("intro")],
]));

async function open(bytes: Uint8Array): Promise<ZipArchive> {
    const archive = new ZipArchive(new BufferSource(bytes));
    await archive.init();
    return archive;
}

/** What a player with these layers sees, as text. */
async function contents(archive: ZipArchive, chosen: string[]): Promise<Record<string, string>> {
    const plan = resolveLayers(guestFiles(archive, "rom"), await readContentLayers(archive), chosen);
    expect(plan.problems).toEqual([]);
    return Object.fromEntries(await Promise.all([...plan.files.values()].map(async ({ path, file }) =>
        [path, new TextDecoder().decode(await archive.readEntry(file))])));
}

/** A signed layer of translated code for BUNDLE; the code itself is never run here. */
async function aotLayer(): Promise<{ layer: WgbAotLayer; member: Uint8Array }> {
    const base = await open(BUNDLE), member = new Uint8Array(64), keys = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
    const unsigned = {
        kind: "wwt-pe-aot" as const, baseId: await wgbLayerBaseId(base, "rom"), catalogId: await wgbAotCatalogId(base, "rom"),
        signer: hex(await crypto.subtle.exportKey("raw", keys.publicKey)),
        entries: [{ key: `${"a".repeat(64)}.wasm`, size: member.length, sha256: await wgbLayerHash(member) }],
    };
    return { member, layer: { ...unsigned, signature: hex(await crypto.subtle.sign("Ed25519", keys.privateKey, aotSigningBytes(unsigned))) } };
}

describe("wgb.ts", () => {
    let root: string, bundle: string;
    beforeAll(async () => { root = await mkdtemp(join(tmpdir(), "bs-wgb-layers-test-")); });
    afterAll(() => rm(root, { recursive: true, force: true }));

    async function run(...args: string[]) {
        const proc = Bun.spawn([process.execPath, fileURLToPath(new URL("../wgb.ts", import.meta.url)), ...args], { stdout: "pipe", stderr: "pipe" });
        const [status, output, error] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
        return { status, output, error };
    }
    async function ok(...args: string[]) {
        const result = await run(...args);
        expect(result.error).toBe("");
        expect(result.status).toBe(0);
        return result.output;
    }
    async function folder(name: string, content: Record<string, string>) {
        for (const [path, text] of Object.entries(content)) {
            await mkdir(dirname(join(root, name, path)), { recursive: true });
            await writeFile(join(root, name, path), text);
        }
        return join(root, name);
    }
    const bundleNamed = async (name: string, bytes = BUNDLE) => {
        bundle = join(root, name);
        await writeFile(bundle, bytes);
        return bundle;
    };
    const archive = async () => open(new Uint8Array(await readFile(bundle)));

    test("adds, lists and removes layers and leaves the game as it was", async () => {
        await bundleNamed("game.wgb");
        const before = await folder("before", { "game.exe": "MZ version 1.0", "Data/Text.pak": "english", "intro.bik": "intro", "not-packed.txt": "x" });
        const after = await folder("after", { "game.exe": "MZ version 1.1", "Data/Text.pak": "english", "Data/New.pak": "new" });
        const mod = await folder("mod", { "Data/Text.pak": "english with a mod", "Game.exe": "MZ version 1.1" });
        await mkdir(join(mod, "Saves", "Slots"), { recursive: true });
        const russian = await folder("russian", { "data/text.pak": "по-русски" });
        await writeFile(join(root, "mod.reg"), "Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\Game]\r\n\"Level\"=dword:00000007\r\n");

        await ok("add-layer", bundle, russian, "--id", "ru", "--title", "Русский", "--kind", "language", "--locale", "ru-RU");
        expect(await ok("add-layer", bundle, "--before", before, "--after", after, "--id", "patch-1.1", "--title", "Patch 1.1", "--kind", "patch", "--default"))
            .toContain(`patch "Patch 1.1" (patch-1.1): 1 new files, 1 changed, 1 removed`);
        await ok("add-layer", bundle, mod, "--id", "mod", "--kind", "mod", "--requires", "patch-1.1", "--registry", join(root, "mod.reg"), "--args", "-mod x");

        const zip = await archive(), layers = await readContentLayers(zip);
        expect(layers.map(({ layer }) => layer.id)).toEqual(["patch-1.1", "mod", "ru"]);
        // The mod folder has the patched program too, but the patch brings that one.
        expect([...layers[1]!.files.keys()]).toEqual(["Data/Text.pak"]);
        expect(layers[1]!.layer).toMatchObject({
            dir: "Game", anchor: "Game.exe", args: "-mod x", createDirs: ["Saves/Slots"], requires: ["patch-1.1"],
            registry: [{ root: "HKCU", path: "Software\\Game", values: [{ name: "Level", type: "REG_DWORD", data: 7 }] }],
        });
        expect(layers[2]!.layer.locale).toEqual({ codepage: 1251, oemCodepage: 866, lcid: 0x419 });

        expect(await contents(zip, [])).toEqual({ "Game/Game.exe": "MZ version 1.0", "Game/Data/Text.pak": "english", "Game/intro.bik": "intro" });
        expect(await contents(zip, ["patch-1.1", "mod"])).toEqual({ "Game/Game.exe": "MZ version 1.1", "Game/Data/Text.pak": "english with a mod", "Game/Data/New.pak": "new" });
        expect(await contents(zip, ["ru"])).toMatchObject({ "Game/Data/Text.pak": "по-русски" });
        // A version without layers finds the game and nothing else.
        expect([...buildRomIndex(zip, "rom").keys()].sort()).toEqual(["Game/Data/Text.pak", "Game/Game.exe", "Game/intro.bik"]);

        expect(await ok("layers", bundle)).toMatch(/patch-1\.1: patch "Patch 1\.1", on by default, 2 files, .* fits\s+mod: mod "mod", needs patch-1\.1, 1 files, .* fits\s+ru: /);
        expect((await run("remove-layer", bundle, "patch-1.1")).error).toContain(`they need "patch-1.1": mod`);
        for (const id of ["mod", "patch-1.1", "ru"]) await ok("remove-layer", bundle, id);
        expect(await ok("layers", bundle)).toContain("no layers");
        expect((await archive()).listEntries().map(({ name }) => name)).toEqual((await open(BUNDLE)).listEntries().map(({ name }) => name));
    });

    test("refuses what cannot work and leaves the bundle alone", async () => {
        await bundleNamed("refuse.wgb");
        const other = await folder("other-before", { "Game.exe": "MZ version 0.9" }), patched = await folder("other-after", { "Game.exe": "MZ version 1.1" });
        const same = await folder("same", { "Data/Text.pak": "english" });
        const cases: [string[], string][] = [
            [["--before", other, "--after", patched, "--id", "p", "--kind", "patch"], "does not have these files as they are in"],
            [[same, "--id", "p", "--kind", "patch"], "changes nothing"],
            [[patched, "--id", "p", "--kind", "dlc"], `"kind" is not valid`],
            [[patched, "--id", "../p", "--kind", "patch"], "--id ../p"],
            [[patched, "--id", "p", "--kind", "patch", "--requires", "gone"], `no layer "gone"`],
            [[patched, "--id", "p", "--kind", "patch", "--dir", "Elsewhere"], "no folder Elsewhere"],
            [[patched, "--id", "p", "--kind", "patch", "--remove", "none.txt"], "none.txt is not in the bundle"],
            [["--id", "p", "--kind", "mod", "--exe", "mod.exe"], "starts mod.exe, which is not there"],
            [[patched], "Usage: wgb.ts add-layer"],
        ];
        for (const [args, message] of cases) {
            const { status, error } = await run("add-layer", bundle, ...args);
            expect(error).toContain(message);
            expect(status).toBe(1);
        }
        expect(new Uint8Array(await readFile(bundle))).toEqual(BUNDLE);
    });

    test("writes a layer to a file of its own that does the same as one in the bundle", async () => {
        await bundleNamed("beside.wgb");
        const mod = await folder("beside", { "Data/Text.pak": "modded", "intro.bik": "intro", "Data/New.pak": "new", "dinput8.dll": "MZ" }), out = join(root, "mod.wgbl");
        const adding = (...more: string[]) => ["add-layer", bundle, mod, "--id", "mod", "--kind", "mod", ...more];
        expect((await run(...adding("--out", out, "--required"))).error).toContain("cannot be required");
        expect(await ok(...adding("--out", out))).toMatch(/Wrote .*mod\.wgbl[^]*2 new files, 1 changed[^]*add --app-dir-dlls dinput8\.dll\n[^]*mod: mod "mod", 3 files, .* fits/);
        expect(new Uint8Array(await readFile(bundle))).toEqual(BUNDLE);
        expect((await run(...adding("--out", out))).error).toContain("EEXIST");
        const text = join(root, "text.wgbl");
        await writeFile(text, "no archive");
        expect(await ok("layers", bundle, out, text)).toMatch(/text\.wgbl: EOCD not found/);

        const beside = new ZipArchive(new BlobSource(Bun.file(out))), base = await archive();
        const [layer] = await readContentLayers(base, undefined, [["mod", beside]]);
        // Nothing of the game is in the file.
        expect(beside.listEntries().map(({ name }) => name).sort()).toEqual([WGB_LAYERS_INDEX, ...[undefined, "Data/New.pak", "Data/Text.pak", "dinput8.dll"].map(path => layerMember("mod", path))].sort());
        const plan = resolveLayers(guestFiles(base, "rom"), [layer!], ["mod"]), read = async (path: string) => new TextDecoder().decode(await base.readEntry(plan.files.get(path)!.file));
        expect([await read("game/data/text.pak"), await read("game/data/new.pak"), await read("game/game.exe")]).toEqual(["modded", "new", "MZ version 1.0"]);
        await ok(...adding());
        expect((await readContentLayers(await archive()))[0]!.layer).toEqual(layer!.layer);
    });

    test("versions without layers refuse a bundle that needs one", async () => {
        await bundleNamed("required.wgb");
        const patch = await folder("required", { "Game.exe": "MZ version 1.1" });
        await ok("add-layer", bundle, patch, "--id", "p", "--kind", "patch", "--required");
        const zip = await archive(), json = async (name: string) => JSON.parse(new TextDecoder().decode(await zip.readEntry(zip.getEntry(name)!)));
        expect(await json("manifest.json")).toEqual({ ...MANIFEST, registry: "registry.json" });
        const registry = await json("registry.json");
        expect(() => new RegistryStore().seed(registry)).toThrow(`Unknown registry type "BottleShip 1.0 or later is needed for this game"`);
        await ok("remove-layer", bundle, "p");
        const after = await archive();
        expect(JSON.parse(new TextDecoder().decode(await after.readEntry(after.getEntry("registry.json")!)))).toEqual([]);
    });

    test("translated code and layers live in one bundle", async () => {
        const { layer: aot, member } = await aotLayer(), key = aotEntryName(aot.entries[0]!.key);
        const sidecar = join(root, "aot.zip");
        await writeFile(sidecar, buildZip(new Map([[WGB_LAYERS_INDEX, encodeLayerIndex(aot)], [key, member]])));
        await bundleNamed("mixed.wgb");
        const mod = await folder("mixed", { "Data/Text.pak": "modded" });
        await ok("add-layer", bundle, mod, "--id", "mod", "--kind", "mod");
        const baked = join(root, "baked.wgb");
        await ok("bake-aot", bundle, sidecar, baked);
        bundle = baked;
        expect(await readAotLayer(await archive())).toEqual(aot);
        expect(await contents(await archive(), ["mod"])).toMatchObject({ "Game/Data/Text.pak": "modded" });
        await ok("add-layer", bundle, mod, "--id", "other", "--kind", "mod");
        expect(await readAotLayer(await archive())).toEqual(aot);
        for (const id of ["mod", "other"]) await ok("remove-layer", bundle, id);
        const zip = await archive();
        expect(await zip.readEntry(zip.getEntry(WGB_LAYERS_INDEX)!)).toEqual(encodeLayerIndex(aot));
    });

    test("a compressed bundle keeps its layers readable", async () => {
        await bundleNamed("stored.wgb");
        const text = "a long text ".repeat(4000), mod = await folder("compressed", { "Data/Text.pak": text });
        await ok("add-layer", bundle, mod, "--id", "mod", "--kind", "mod");
        const packed = join(root, "packed.wgb");
        await compressWgb(bundle, packed);
        bundle = packed;
        const zip = await archive();
        expect(zip.getEntry(layerMember("mod", "Data/Text.pak"))!.compression).not.toBe(0);
        expect((await contents(zip, ["mod"]))["Game/Data/Text.pak"]).toBe(text);
    });
});

test("the wizard keeps the layers when it changes the game, and drops translated code of the old one", async () => {
    const { layer: aot, member } = await aotLayer(), zip = await open(BUNDLE);
    const members = new Map(await Promise.all(zip.listEntries().map(async entry => [entry.name, await zip.readEntry(entry)] as const)));
    members.set(WGB_LAYERS_INDEX, encodeLayerIndex(aot, ["mod"]));
    members.set(aotEntryName(aot.entries[0]!.key), member);
    members.set(layerMember("mod"), encode(JSON.stringify({ id: "mod", title: "Mod", kind: "mod", dir: "Game" })));
    members.set(layerMember("mod", "Mods/a.pak"), encode("a mod"));

    const disk = new MemoryFolder(), saved = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { storage: { getDirectory: async () => disk } } });
    try {
        const wizard = await (await disk.getDirectoryHandle("bottleship", { create: true })).getDirectoryHandle("_wizard", { create: true });
        const finalize = async (editedFiles?: Record<string, string>) => {
            const writer = await (await wizard.getFileHandle("staged.wgb", { create: true })).createWritable();
            await writer.write(buildZip(members));
            await writer.close();
            const { file } = await finalizeBundle({ stagedPath: "_wizard/staged.wgb", manifest: MANIFEST, editedFiles, destination: "download" });
            return open(new Uint8Array(await file!.arrayBuffer()));
        };
        const plain = await finalize();
        expect(await readAotLayer(plain)).toEqual(aot);
        expect(await contents(plain, ["mod"])).toMatchObject({ "Game/Mods/a.pak": "a mod" });
        const edited = await finalize({ "rom/Game/intro.bik": "edited" });
        expect(await readAotLayer(edited)).toBeUndefined();
        expect(await contents(edited, ["mod"])).toMatchObject({ "Game/intro.bik": "edited", "Game/Mods/a.pak": "a mod" });
    } finally { Object.defineProperty(globalThis, "navigator", saved); }
});

test("the mark for older versions comes and goes without touching other values", () => {
    const own = { root: "HKCU", path: "Software\\Game", values: [] };
    expect(markRequired([own], false)).toEqual([own]);
    const marked = markRequired(own, true) as unknown[];
    expect(marked).toHaveLength(2);
    expect(markRequired(marked, true)).toBe(marked);
    expect(markRequired(marked, false)).toEqual([own]);
    expect(markRequired(undefined, false)).toBeUndefined();
});
