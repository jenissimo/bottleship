/**
 * Names of files under a double-byte ANSI page: what a program gives CreateFileA comes back from
 * FindFirstFileA and GetCurrentDirectoryA, and what release 0.9.2 stored under a mangled name is
 * still there.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildZip } from "@bottleship/formats/wgb/zip-build";
import { BufferSource, ZipArchive } from "@bottleship/formats/zip";
import { EmulatorConfig, encodeAnsiString } from "../../src/worker/core/emulator-config-manager";
import { setFileApisAnsi } from "../../src/worker/modules/kernel32/file-io-strings";
import { buildRomIndex } from "../../src/worker/runtime/filesystem/wgb-loader";
import { RegistryPersistence } from "../../src/worker/runtime/filesystem/registry-persistence";
import { storedTextReader } from "../../src/worker/runtime/filesystem/stored-text";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { FakeDirHandle, FakeFileHandle, installFakeOpfs } from "./fixtures/fake-opfs";
import { guestRigs, type GuestRig } from "./helpers/both-abis";
import { contents, mount, mountShipped } from "./helpers/shipped-files";

const config = EmulatorConfig.getInstance(), { ansiCodePage } = config, { navigator } = globalThis;
let games = 0;
beforeEach(() => {
    config.ansiCodePage = 932;
    setFileApisAnsi(true);
    installFakeOpfs();
});
afterAll(() => {
    config.ansiCodePage = ansiCodePage;
    (globalThis as unknown as { navigator: unknown }).navigator = navigator;
});

/** The text that release 0.9.2 made of the bytes of `text`. */
const mangled = (text: string, page = 932) => new TextDecoder("windows-1252").decode(Uint8Array.from(encodeAnsiString(text, page)));

describe.each(guestRigs())("%s", (_abi, create) => {
    let rig: GuestRig;
    const ansi = (text: string) => rig.data([...encodeAnsiString(text + "\0", config.ansiCodePage)]);
    const bytesAt = (address: number) => {
        const bytes: number[] = [];
        for (let at = address; rig.memory.u8(at); at++) bytes.push(rig.memory.u8(at));
        return bytes;
    };

    // The second byte of 能, 表, ソ, 功, 許 and 蓋 is a backslash.
    test.each([
        [932, "能力", "表示ソ.txt"], [932, "ﾃﾞｰﾀ", "①髙.dat"], [936, "存档", "進度.sav"], [949, "저장", "똠방.sav"], [950, "存檔", "功許蓋.sav"],
    ])("code page %d keeps %s\\%s", async (page, directory, file) => {
        config.ansiCodePage = page;
        rig = create(await mountShipped("test:double-byte-" + ++games, {}));
        expect(rig.call("CreateDirectoryA", ansi(directory), 0)).toBe(1);
        expect(rig.call("SetCurrentDirectoryA", ansi(directory))).toBe(1);
        const handle = rig.call("CreateFileA", ansi(file), 0x40000000, 0, 0, 1, 0x80, 0);
        expect(handle).not.toBe(0xffffffff);
        expect(rig.call("CloseHandle", handle)).toBe(1);

        const out = rig.data(592), found = rig.call("FindFirstFileA", ansi("*" + file.slice(-4)), out);
        expect(found).not.toBe(0xffffffff);
        expect(bytesAt(out + 44)).toEqual([...encodeAnsiString(file, page)]);
        expect(rig.call("FindClose", found)).toBe(1);
        const path = [...encodeAnsiString("C:\\" + directory, page)];
        expect(rig.call("GetCurrentDirectoryA", 0, 0)).toBe(path.length + 1);
        expect(rig.call("GetCurrentDirectoryA", 260, out)).toBe(path.length);
        expect(bytesAt(out)).toEqual(path);
        expect(rig.call("GetFileAttributesA", ansi(`C:\\${directory}\\${file}`))).toBe(0x20);
    });
});

describe("text that was stored as windows-1252", () => {
    test("is read as the program meant it", () => {
        const read = storedTextReader(932)!;
        for (const text of ["C:\\能力\\表示ソ.txt", "ﾃﾞｰﾀ", "セーブ１", "日本語 save.dat"]) expect(read(mangled(text))).toBe(text);
        // ISO 8859-1 instead of windows-1252.
        expect(read(String.fromCharCode(...encodeAnsiString("セーブ", 932)))).toBe("セーブ");
        expect(storedTextReader(949)!(mangled("저장", 949))).toBe("저장");
        expect([1252, 1251, 0, 65001].map(storedTextReader)).toEqual([null, null, null, null]);
    });

    test("stays when it was right", () => {
        const read = storedTextReader(932)!;
        for (const text of ["C:\\能力\\表示ソ.txt", "save.dat", "Direct3D® 9", "© 2003", "Müller", "Привет", "–", ""]) expect(read(text)).toBe(text);
    });

    const shipped = { "rom/Data/ok.dat": "ok", ["rom/" + mangled("能力\\表示.txt").replace(/\\/g, "/")]: "names" };

    test("a bundle that was packed with such names", async () => {
        const archive = new ZipArchive(new BufferSource(buildZip(new Map(Object.entries(shipped).map(([name, text]) => [name, new TextEncoder().encode(text)])))));
        await archive.init();
        const read = storedTextReader(932)!, names = archive.listEntries().length;
        archive.renameEntries(name => read(name.replace(/\//g, "\\")).replace(/\\/g, "/"));
        expect(archive.listEntries().length).toBe(names);
        const files = new VirtualFileSystem();
        files.mountRom(archive, "rom", buildRomIndex(archive, "rom"));
        expect(String.fromCharCode(...await contents(files, "C:\\能力\\表示.txt") ?? [])).toBe("names");
        expect(String.fromCharCode(...await contents(files, "C:\\data\\OK.dat") ?? [])).toBe("ok");
        expect(archive.getEntry("rom/能力/表示.txt")?.name).toBe("rom/能力/表示.txt");
    });

    test("an entry does not take the name of another one", async () => {
        const archive = new ZipArchive(new BufferSource(buildZip(new Map([["a", new Uint8Array(1)], ["b", new Uint8Array(2)]]))));
        await archive.init();
        archive.renameEntries(() => "b");
        expect(archive.listEntries().map(({ name, uncompressedSize }) => [name, uncompressedSize])).toEqual([["a", 1], ["b", 2]]);
    });

    const write = async (files: VirtualFileSystem, path: string, bytes: number[], disposition = 2) => {
        const handle = files.openSync(path, 0x40000000, disposition)!;
        files.writeSync(handle, Uint8Array.from(bytes));
        await files.flushAll();
    };
    /** Release 0.9.2 has run the program, and this one starts it again. */
    const restart = async (old: VirtualFileSystem, game: string, roms: Record<string, number[]> = {}) => {
        await old.flushAll();
        const files = new VirtualFileSystem();
        await files.initOverlay(game);
        await files.ensureOverlayIndex();
        await files.restoreStoredNames(storedTextReader(932)!);
        mount(files, roms);
        return files;
    };
    const moved: string[] = [];
    const move = async function (this: FakeFileHandle, directory: FakeDirHandle, name: string) {
        moved.push(name);
        directory.children.set(name, new FakeFileHandle(name, this.file));
        for (const parent of parents) if (parent.children.get(this.name) === this) parent.children.delete(this.name);
    };
    let parents: FakeDirHandle[] = [];
    afterEach(() => { delete (FakeFileHandle.prototype as { move?: unknown }).move; });

    test.each([["can move files", true], ["copies them", false]])("the saved files of 0.9.2, in a browser that %s", async (_name, moves) => {
        const game = "test:double-byte-" + ++games, root = installFakeOpfs();
        const old = await mountShipped(game, { [mangled("設定.ini")]: [9, 9, 9, 9], "readme.txt": [1] });
        await old.createDirectory("C:\\" + mangled("データ"));
        await write(old, "C:\\" + mangled("データ\\セーブ１.dat"), [1, 2, 3]);
        await write(old, "C:\\" + mangled("データ\\セーブ２.dat"), [4]);
        // One that is shorter than the shipped file.
        await write(old, "C:\\" + mangled("設定.ini"), [5]);
        await write(old, "C:\\plain.dat", [6]);
        if (moves) {
            const all = (directory: FakeDirHandle): FakeDirHandle[] =>
                [directory, ...[...directory.children.values()].flatMap(child => child.kind === "directory" ? all(child as FakeDirHandle) : [])];
            parents = all(root);
            Object.assign(FakeFileHandle.prototype, { move });
        }
        moved.length = 0;
        const files = await restart(old, game, { "設定.ini": [9, 9, 9, 9], "readme.txt": [1] });
        expect(moved.length > 0).toBe(moves);
        expect(await contents(files, "C:\\データ\\セーブ１.dat")).toEqual([1, 2, 3]);
        expect(await contents(files, "C:\\データ\\セーブ２.dat")).toEqual([4]);
        expect(await contents(files, "C:\\設定.ini")).toEqual([5]);
        expect(await contents(files, "C:\\plain.dat")).toEqual([6]);
        for (const name of ["データ", "データ\\セーブ１.dat", "設定.ini"]) expect(files.statEntry("C:\\" + mangled(name))).toBeNull();
        expect(files.listDirectory("C:\\").map(({ name }) => name).sort()).toEqual(["plain.dat", "readme.txt", "データ", "設定.ini"].sort());
        // The next start finds nothing to do.
        moved.length = 0;
        const again = await restart(files, game, { "設定.ini": [9, 9, 9, 9] });
        expect(moved).toEqual([]);
        expect(await contents(again, "C:\\設定.ini")).toEqual([5]);
    });

    test("a file that already has the right name stays", async () => {
        const game = "test:double-byte-" + ++games, shippedSave = { "セーブ.dat": [9, 9, 9, 9] }, old = await mountShipped(game, shippedSave);
        const names = ["C:\\セーブ.dat", "C:\\" + mangled("セーブ.dat")], times = [11n, 22n].map(time => ({ creation: time, access: time, write: time }));
        // The program has written over the beginning of the one, and all of the other.
        await write(old, names[0]!, [1], 3);
        await write(old, names[1]!, [2]);
        names.forEach((name, i) => old.setTimes(name, times[i]!));
        const files = await restart(old, game, shippedSave);
        expect(await contents(files, names[0]!)).toEqual([1, 9, 9, 9]);
        expect(await contents(files, names[1]!)).toEqual([2]);
        expect(names.map(name => files.statEntry(name)!.times)).toEqual(times);
    });

    test("of two files with one name only the first gets it", async () => {
        // 褜 has a second code, which only decodes.
        const game = "test:double-byte-" + ++games, old = await mountShipped(game, {}), names = ["\xed\x41.dat", "\xfa\x5d.dat"].map(name => "C:\\" + name);
        for (const [i, name] of names.entries()) await write(old, name, [i]);
        const files = await restart(old, game);
        expect(await contents(files, "C:\\褜.dat")).toEqual([0]);
        expect(files.listDirectory("C:\\").length).toBe(2);
    });

    test("a folder that is there takes the files of the other one", async () => {
        const game = "test:double-byte-" + ++games, old = await mountShipped(game, {});
        for (const [i, name] of ["データ", mangled("データ")].entries()) {
            await old.createDirectory("C:\\" + name);
            await write(old, `C:\\${name}\\${i}.dat`, [i]);
        }
        const times = [11n, 22n].map(time => ({ creation: time, access: time, write: time }));
        ["データ", mangled("データ")].forEach((name, i) => old.setTimes("C:\\" + name, times[i]!));
        await old.createDirectory("C:\\" + mangled("空"));
        const files = await restart(old, game);
        expect(files.listDirectory("C:\\").map(({ name }) => name).sort()).toEqual(["データ", "空"].sort());
        expect(files.statEntry("C:\\データ")!.times).toEqual(times[0]!);
        expect(files.listDirectory("C:\\データ").map(({ name }) => name).sort()).toEqual(["0.dat", "1.dat"]);
    });

    test("the registry", async () => {
        const game = "test:double-byte-" + ++games, key = "hkcu\\software\\" + mangled("設定");
        const value = (name: string, type: string, data: string | number) => ({ [name.toLowerCase()]: { name, type, data } });
        await RegistryPersistence.save(game, {
            version: 2, gameId: game, lastModified: 0,
            keys: { [key]: { ...value(mangled("名前"), "REG_SZ", mangled("勇者")), ...value("Level", "REG_DWORD", 3), ...value("Raw", "REG_BINARY", "82a0") } },
        });
        expect((await RegistryPersistence.load(game))!.keys[key]).toBeDefined();
        expect((await RegistryPersistence.load(game, storedTextReader(932)))!.keys).toEqual({
            "hkcu\\software\\設定": { ...value("名前", "REG_SZ", "勇者"), Level: value("Level", "REG_DWORD", 3)["level"]!, Raw: value("Raw", "REG_BINARY", "82a0")["raw"]! },
        });
    });
});
