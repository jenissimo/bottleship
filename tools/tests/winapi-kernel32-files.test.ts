/**
 * Files by name for both ABIs: directories, attributes, FindFirstFile, and moving, copying and deleting.
 * https://learn.microsoft.com/en-us/windows/win32/fileio/file-management-functions
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { setFileApisAnsi } from "../../src/worker/modules/kernel32/file-io-strings";
import { FILE_NOTIFY_CHANGE_ATTRIBUTES, setFsChangeListener } from "../../src/worker/runtime/filesystem/fs-change";
import type { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { matchesMask } from "../../src/worker/winapi/kernel32/find";
import { WHOLE_FILE_BYTES } from "../../src/worker/winapi/kernel32/moves";
import { installFakeOpfs } from "./fixtures/fake-opfs";
import { guestRigs, type GuestRig } from "./helpers/both-abis";
import { contents, mount, mountShipped } from "./helpers/shipped-files";

const DIRECTORY = 0x10, FILE = 0x20, NONE = 0xffffffff;

/** What a bundle has shipped. */
const SHIPPED: Record<string, number[]> = { "Setup.exe": [1, 2, 3], "Data/a.dat": [4], "Data/b.txt": [5, 6], "Data/Deep/c.dat": [7], "Data/Deep/c.dat~": [8] };

/** The errors for names of what SHIPPED has and has not, as measured on Windows 11. */
const REFUSED: Record<string, Record<string, number>> = {
    CreateDirectoryW: {
        "": 3, "C:\\": 5, "G:\\": 5, "C:": 5, "Data": 183, "Data\\": 183, "Setup.exe": 183, "No\\a": 3, "Setup.exe\\a": 3,
        "a*": 123, "a|": 123, "No\\a*": 3, "*\\a": 123,
    },
    RemoveDirectoryW: { "Setup.exe\\": 267, "": 3, "Data": 145, "Setup.exe": 267, "No": 2, "No\\a": 3, "Setup.exe\\a": 3, "a*": 123 },
    SetCurrentDirectoryW: { "Setup.exe\\": 267, "": 123, "Setup.exe": 267, "No": 2, "No\\a": 3, "Setup.exe\\a": 3, "a*": 123, "No\\a*": 3, "*\\a": 123 },
    GetFileAttributesW: { "Setup.exe\\": 267, "No\\": 2, "": 3, "No": 2, "No\\a": 3, "Setup.exe\\a": 3, "*.exe": 123, "a|b": 123, "No\\*": 3, "*\\a": 123, "No\\*\\a": 3 },
    SetFileAttributesW: { "Setup.exe\\": 267, "": 3, "No": 2, "*.exe": 123 },
    FindFirstFileW: {
        "": 3, "C:\\": 2, "Data\\": 2, "Data\\Deep\\": 2, "Data\\*.zz": 2, "No": 2, "No\\": 3, "No\\*": 3, "No\\a": 3, "No\\a\\*": 3,
        "Setup.exe\\": 267, "Setup.exe\\*": 267, "Setup.exe\\a": 267, "Setup.exe\\a\\*": 3, "Setup.exe\\a\\b": 3,
        "*\\a": 123, "*\\*": 123, "No\\*\\a": 3, "Data\\a|b": 123,
    },
    DeleteFileW: { "Setup.exe\\": 267, "Data\\": 5, "": 3, "C:\\": 5, "Data": 5, "No": 2, "No\\a": 3, "Setup.exe\\a": 3, "Data\\*.zz": 123, "Data\\?.txt": 123, "No\\*": 3 },
};

describe("the mask of FindFirstFile", () => {
    test.each([
        ["*", "readme", true], ["*.*", "readme", true], ["*.*", "a.b.c", true],
        ["*.", "readme", true], ["*.", "readme.txt", false],
        ["*.txt", "a.TXT", true], ["*.txt", "a.txt2", false], ["*.txt", ".txt", true], ["*.txt", "a.b.txt", true], ["*.txt", "txt", false],
        ["read?e.*", "README", true], ["a?.dat", "a.dat", true], ["a?.dat", "ab.dat", true], ["a?.dat", "abc.dat", false],
        ["????.sav", "ab.sav", true], ["????.sav", "abcde.sav", false],
        ["*a*b*", "xxaxxbxx", true], ["*a*b*", "xxbxxaxx", false], ["save.*", "save.dat.bak", true],
        ["level[1].map", "level[1].map", true], ["level[1].map", "level1.map", false],
        ["данные*", "Данные.dat", true],
    ])("%s finds %s: %p", (mask, name, expected) => { expect(matchesMask(mask, name)).toBe(expected); });

    test("many stars take no longer than their number", () => {
        expect(matchesMask("*a".repeat(100) + "b", "a".repeat(250))).toBe(false);
    });
});

describe("files by name", () => {
    const config = EmulatorConfig.getInstance(), { ansiCodePage, oemCodePage } = config, { navigator } = globalThis;
    let games = 0, files: VirtualFileSystem;
    beforeEach(async () => {
        config.ansiCodePage = 1252;
        setFileApisAnsi(true);
        installFakeOpfs();
        files = await mountShipped("test:winapi-files-" + ++games, SHIPPED);
    });
    afterAll(() => {
        Object.assign(config, { ansiCodePage, oemCodePage });
        setFileApisAnsi(true);
        (globalThis as unknown as { navigator: unknown }).navigator = navigator;
    });

    describe.each(guestRigs())("%s", (_abi, create) => {
        let rig: GuestRig;
        beforeEach(() => { rig = create(files); });

        const wide = (text: string) => rig.data([...text, "\0"].flatMap(char => [char.charCodeAt(0) & 0xff, char.charCodeAt(0) >> 8]));
        const ansi = (text: string) => rig.data([...text, "\0"].map(char => char.charCodeAt(0)));
        const textAt = (address: number, isWide: boolean): string => {
            let text = "";
            for (let at = address; ; at += isWide ? 2 : 1) {
                const char = isWide ? rig.memory.u16(at) : rig.memory.u8(at);
                if (char === 0) return text;
                text += String.fromCharCode(char);
            }
        };
        /** A call that must fail: its result and the error that it left. */
        const failure = (name: string, ...args: number[]) => {
            rig.kernel.setLastError(0);
            return [rig.call(name, ...args), rig.lastError()];
        };
        const found = (pattern: string, kind: "A" | "W" = "W"): string[] => {
            const out = rig.data(592), handle = rig.call("FindFirstFile" + kind, kind === "W" ? wide(pattern) : ansi(pattern), out), names: string[] = [];
            if (handle === NONE) return names;
            do names.push(textAt(out + 44, kind === "W")); while (names.length < 100 && rig.call("FindNextFile" + kind, handle, out));
            expect(rig.lastError()).toBe(18);
            expect(rig.call("FindClose", handle)).toBe(1);
            return names;
        };

        test("directories are made once, and only where there is a parent", () => {
            expect(rig.call("CreateDirectoryW", wide("Saves"), 0)).toBe(1);
            expect(rig.call("CreateDirectoryA", ansi("Saves\\One"), 0)).toBe(1);
            expect(rig.call("GetFileAttributesW", wide("C:\\saves\\ONE"))).toBe(DIRECTORY);
            expect(failure("CreateDirectoryW", wide("Saves"), 0)).toEqual([0, 183]);
            expect(failure("CreateDirectoryW", 0, 0)).toEqual([0, 3]);
            expect(failure("SetCurrentDirectoryW", 0)).toEqual([0, 87]);
        });

        test("the root of a drive that holds the game is a directory like the folder of any other", () => {
            const answers = () => [".///", "c:\\", "G:\\"].map(name => failure("CreateDirectoryW", wide(name), 0)[1]);
            expect(answers()).toEqual([5, 5, 5]);
            files.programDir = "C:\\";
            expect(answers()).toEqual([183, 183, 5]);
            files.programDir = "C:\\Game\\";
            expect(answers()).toEqual([5, 5, 5]);
        });

        test("a directory is found by its own name, and the root of a drive only when it holds the game", () => {
            const names = ["C:", "C:.", ".", "C:\\", "C:\\\\", "\\", "G:\\"], search = () => names.map(name => found(name).join());
            expect(search()).toEqual(["", "", "", "", "", "", ""]);
            files.programDir = "C:\\";
            expect(search()).toEqual(["Game", "Game", "Game", "Game", "Game", "Game", ""]);
            expect(found("")).toEqual([]);
            expect(found("C:\\*")).toEqual(found("*"));
            expect(found("C:\\*")).toContain("Setup.exe");
            expect(rig.call("SetCurrentDirectoryW", wide("Data"))).toBe(1);
            files.programDir = "C:\\Data\\";
            expect(search()).toEqual(["Data", "Data", "Data", "", "", "", ""]);
        });

        test.each(Object.entries(REFUSED))("%s says what is wrong with a name", async (name, errors) => {
            const result = name === "FindFirstFileW" || name === "GetFileAttributesW" ? NONE : 0;
            for (const [path, error] of Object.entries(errors)) {
                const answer = await rig.finish(name, wide(path), rig.data(592));
                expect([path, answer.result >>> 0, answer.error]).toEqual([path, result, error]);
            }
        });

        test.each([
            ["CopyFileW", 0, 0, 5], ["CopyFileW", 1, 80, 5], ["MoveFileExW", 0, 183, 183], ["MoveFileExW", 1, 0, 5],
        ] as const)("%s with %d says what is wrong with its names", async (name, flag, onFile, onDirectory) => {
            for (const [source, target, error] of [
                ["Setup.exe", "Data", onDirectory], ["Setup.exe", "No\\a", 3], ["Setup.exe", "Data\\b.txt\\a", 3],
                ["Setup.exe", "*.x", 123], ["Setup.exe", "No\\*", 3], ["*.exe", "a", 123], ["No\\*", "a", 3], ["Data\\b.txt\\a", "a", 3],
                ["No", "a", 2], ["No", "*.x", 2], ["No", "Data\\b.txt", 2], ["", "a", 3], ["Setup.exe", "", 3], ["Setup.exe", "Data\\b.txt", onFile],
            ] as const) expect([source, target, await rig.finish(name, wide(source), wide(target), flag)]).toEqual([source, target, { result: +!error, error }]);
        });

        test("only an empty directory is removed", async () => {
            rig.call("CreateDirectoryW", wide("Saves"), 0);
            rig.call("CreateDirectoryW", wide("Saves\\One"), 0);
            expect(await rig.finish("RemoveDirectoryW", wide("Saves"))).toEqual({ result: 0, error: 145 });
            expect(await rig.finish("RemoveDirectoryA", ansi("Saves\\One"))).toEqual({ result: 1, error: 0 });
            expect(await rig.finish("RemoveDirectoryW", wide("Saves"))).toEqual({ result: 1, error: 0 });
            expect(rig.call("GetFileAttributesW", wide("Saves"))).toBe(NONE);
            expect(await rig.finish("RemoveDirectoryW", wide("Saves"))).toEqual({ result: 0, error: 2 });
            expect(await rig.finish("RemoveDirectoryW", wide("Saves\\One"))).toEqual({ result: 0, error: 3 });
            expect(await rig.finish("RemoveDirectoryW", wide("Setup.exe"))).toEqual({ result: 0, error: 267 });
            expect(rig.lastError()).toBe(2);
        });

        test("the current directory has no backslash at its end unless it is a drive", () => {
            const out = rig.data(64);
            expect(rig.call("GetCurrentDirectoryW", 32, out)).toBe(3);
            expect(textAt(out, true)).toBe("C:\\");
            expect(rig.call("SetCurrentDirectoryW", wide("data\\deep\\"))).toBe(1);
            expect(rig.call("GetCurrentDirectoryA", 0, 0)).toBe("C:\\data\\deep".length + 1);
            expect(rig.call("GetCurrentDirectoryA", 12, out)).toBe("C:\\data\\deep".length + 1);
            expect(rig.call("GetCurrentDirectoryA", 13, out)).toBe("C:\\data\\deep".length);
            expect(textAt(out, false).toLowerCase()).toBe("c:\\data\\deep");
            expect(rig.call("GetFileAttributesA", ansi("c.dat"))).toBe(FILE);
            expect(failure("SetCurrentDirectoryW", wide("c.dat"))).toEqual([0, 267]);
            expect(failure("SetCurrentDirectoryW", wide("C:\\Nowhere"))).toEqual([0, 2]);
            expect(failure("SetCurrentDirectoryW", wide("C:\\Nowhere\\Else"))).toEqual([0, 3]);
            expect(rig.call("GetFileAttributesA", ansi("c.dat"))).toBe(FILE);
        });

        test("attributes tell a file from a directory, and what is missing from where it would be", () => {
            const out = rig.data(36);
            expect(rig.call("GetFileAttributesW", wide("\\\\?\\C:\\Data"))).toBe(DIRECTORY);
            expect(rig.call("GetFileAttributesW", wide("C:\\"))).toBe(DIRECTORY);
            expect(rig.call("GetFileAttributesA", ansi("SETUP.EXE"))).toBe(FILE);
            expect(failure("GetFileAttributesW", wide("Setup.ex"))).toEqual([NONE, 2]);
            expect(failure("GetFileAttributesW", wide("Nowhere\\Setup.exe"))).toEqual([NONE, 3]);
            expect(failure("GetFileAttributesW", wide("*.exe"))).toEqual([NONE, 123]);
            const changes: [string, number][] = [];
            setFsChangeListener((path, change) => changes.push([path, change]));
            expect(rig.call("SetFileAttributesW", wide("Setup.exe"), 1)).toBe(1);
            setFsChangeListener(null);
            expect(changes).toEqual([["C:\\Setup.exe", FILE_NOTIFY_CHANGE_ATTRIBUTES]]);
            expect(failure("SetFileAttributesW", wide("Setup.ex"), 1)).toEqual([0, 2]);
            expect(rig.call("GetFileAttributesExW", wide("Data\\b.txt"), 0, out)).toBe(1);
            expect([rig.memory.u32(out), rig.memory.u32(out + 28), rig.memory.u32(out + 32)]).toEqual([FILE, 0, 2]);
            expect(rig.memory.u32(out + 24)).toBeGreaterThan(0);
            expect(rig.call("GetFileAttributesExA", ansi("C:\\"), 0, out)).toBe(1);
            expect(rig.memory.u32(out)).toBe(DIRECTORY);
            expect(failure("GetFileAttributesExW", wide("Data"), 1, out)).toEqual([0, 87]);
        });

        test("FindFirstFile lists what the mask names", async () => {
            expect(found("Data\\*")).toEqual([".", "..", ...found("Data\\*.*").slice(2)]);
            expect(found("Data\\*").slice(2).sort()).toEqual(["Deep", "a.dat", "b.txt"]);
            expect(found("*").sort()).toEqual(["Data", "Setup.exe"]);
            // The disc of the bundle is a directory, but to the program it is a drive.
            files.setCdRedirect("C:\\Data");
            expect(found("D:\\*").sort()).toEqual(["Deep", "a.dat", "b.txt"]);
            for (const kind of ["A", "W"] as const) expect(found("Data/?.DAT", kind)).toEqual(["a.dat"]);
            expect(found("Data\\*.").sort()).toEqual(["Deep"]);
            expect(found("setup.exe")).toEqual(["Setup.exe"]);
            expect(await files.replaceFile("Data\\b.txt", Uint8Array.of(1, 2, 3, 4, 5))).toBe(true);
            const out = rig.data(592), handle = rig.call("FindFirstFileW", wide("Data\\b.txt"), out);
            expect([rig.memory.u32(out), rig.memory.u32(out + 28), rig.memory.u32(out + 32)]).toEqual([FILE, 0, 5]);
            expect(rig.call("FindClose", handle)).toBe(1);
        });

        test("FindFirstFile says why it finds nothing, and its handle is of one kind", () => {
            const out = rig.data(592);
            for (const [pattern, error] of [["*.sav", 2], ["Nowhere\\*", 3], ["Nowhere\\a.dat", 3], ["Data\\", 2], ["C:\\", 2], ["", 3]] as const) {
                expect(failure("FindFirstFileW", wide(pattern), out)).toEqual([NONE, error]);
            }
            const event = rig.call("CreateEventW", 0, 0, 0, 0);
            expect(failure("FindNextFileW", event, out)).toEqual([0, 6]);
            expect(failure("FindClose", event)).toEqual([0, 6]);
            expect(failure("FindClose", -1)).toEqual([0, 6]);
            expect(rig.call("SetEvent", event)).toBe(1);
        });

        test("FindFirstFileEx can leave out the files", () => {
            const out = rig.data(592), handle = rig.call("FindFirstFileExW", wide("Data\\*"), 1, out, 1, 0, 0);
            const names = [textAt(out + 44, true)];
            while (rig.call("FindNextFileW", handle, out)) names.push(textAt(out + 44, true));
            expect(names).toEqual([".", "..", "Deep"]);
            expect(failure("FindFirstFileExW", wide("Data\\*"), 2, out, 0, 0, 0)).toEqual([NONE, 87]);
            expect(failure("FindFirstFileExW", wide("Data\\*"), 0, out, 2, 0, 0)).toEqual([NONE, 87]);
            expect(failure("FindFirstFileExW", wide("Data\\*"), 0, out, 0, out, 0)).toEqual([NONE, 87]);
        });

        test("ANSI names are in the code page that SetFileApisToOEM selects", () => {
            Object.assign(config, { ansiCodePage: 1251, oemCodePage: 866 });
            expect(rig.call("AreFileApisANSI")).toBe(1);
            expect(rig.call("CreateDirectoryW", wide("Миры"), 0)).toBe(1);
            const inAnsi = rig.data([0xcc, 0xe8, 0xf0, 0xfb, 0]), inOem = rig.data([0x8c, 0xa8, 0xe0, 0xeb, 0]);
            expect([rig.call("GetFileAttributesA", inAnsi), rig.call("GetFileAttributesA", inOem)]).toEqual([DIRECTORY, NONE]);
            rig.call("SetFileApisToOEM");
            expect(rig.call("AreFileApisANSI")).toBe(0);
            expect([rig.call("GetFileAttributesA", inAnsi), rig.call("GetFileAttributesA", inOem)]).toEqual([NONE, DIRECTORY]);
            expect(textAt(rig.data(8), false)).toBe("");
            expect(found("М*").length).toBe(1);
            const out = rig.data(320);
            rig.call("FindFirstFileA", inOem, out);
            expect(textAt(out + 44, false)).toBe("\x8c\xa8\xe0\xeb");
            rig.call("SetFileApisToANSI");
            // One character of UTF-8 can take more than one byte, and the program counts bytes.
            config.ansiCodePage = 65001;
            rig.call("SetCurrentDirectoryW", wide("Миры"));
            expect(rig.call("GetCurrentDirectoryA", 0, 0)).toBe("C:\\".length + 8 + 1);
        });

        test("DeleteFile takes files only", async () => {
            expect(await rig.finish("DeleteFileW", wide("Data\\a.dat"))).toEqual({ result: 1, error: 0 });
            expect(await rig.finish("DeleteFileA", ansi("Data\\a.dat"))).toEqual({ result: 0, error: 2 });
            expect(await rig.finish("DeleteFileW", wide("Data\\Deep"))).toEqual({ result: 0, error: 5 });
            expect(await rig.finish("DeleteFileW", wide("Nowhere\\a.dat"))).toEqual({ result: 0, error: 3 });
            expect(found("Data\\*.dat")).toEqual([]);
        });

        test("CopyFile replaces its target only when it may", async () => {
            const from = wide("Setup.exe"), to = wide("Data\\b.txt");
            expect(await rig.finish("CopyFileW", from, to, 1)).toEqual({ result: 0, error: 80 });
            expect(await contents(files, "Data\\b.txt")).toEqual([5, 6]);
            expect(await rig.finish("CopyFileW", from, to, 0)).toEqual({ result: 1, error: 0 });
            expect(await contents(files, "Data\\b.txt")).toEqual([1, 2, 3]);
            expect(await rig.finish("CopyFileA", ansi("Setup.exe"), ansi("Copy.exe"), 1)).toEqual({ result: 1, error: 0 });
            expect(await contents(files, "Copy.exe")).toEqual([1, 2, 3]);
            for (const [source, target, error] of [
                ["Nothing", "Copy.exe", 2], ["Data", "Copy.exe", 5], ["Setup.exe", "Data", 5], ["Setup.exe", "Nowhere\\x", 3], ["Setup.exe", "SETUP.EXE", 32],
                ["Setup.exe\\", "Copy.exe", 267], ["Setup.exe", "New\\", 267], ["Setup.exe", "Data\\b.txt\\", 267], ["Setup.exe", "Data\\", 3], ["Nothing", "", 2], ["Setup.exe", "", 3],
            ] as const) expect(await rig.finish("CopyFileW", wide(source), wide(target), 0)).toEqual({ result: 0, error });
            expect(await contents(files, "Setup.exe")).toEqual([1, 2, 3]);
        });

        test("MoveFile leaves nothing behind and keeps the time of the file", async () => {
            const time = (name: string) => {
                const out = rig.data(36);
                expect(rig.call("GetFileAttributesExW", wide(name), 0, out)).toBe(1);
                return [rig.memory.u32(out + 20), rig.memory.u32(out + 24)];
            };
            await rig.finish("CopyFileW", wide("Setup.exe"), wide("First.dat"), 1);
            const written = time("First.dat");
            expect(await rig.finish("MoveFileW", wide("First.dat"), wide("Data\\Second.dat"))).toEqual({ result: 1, error: 0 });
            expect(rig.call("GetFileAttributesW", wide("First.dat"))).toBe(NONE);
            expect(await contents(files, "Data\\Second.dat")).toEqual([1, 2, 3]);
            expect(time("Data\\Second.dat")).toEqual(written);
            expect(await rig.finish("MoveFileA", ansi("Setup.exe"), ansi("Data\\Second.dat"))).toEqual({ result: 0, error: 183 });
            expect(await rig.finish("MoveFileExW", wide("Data\\b.txt"), wide("Data\\Second.dat"), 1)).toEqual({ result: 1, error: 0 });
            expect(await contents(files, "Data\\Second.dat")).toEqual([5, 6]);
            expect(await rig.finish("MoveFileW", wide("Setup.exe"), wide("SETUP.exe"))).toEqual({ result: 1, error: 0 });
        });

        test("MoveFile refuses what it cannot do, and the file stays", async () => {
            for (const [source, target, flags, error] of [
                ["Nothing", "x", 2, 2], ["Nowhere\\Nothing", "x", 2, 3], ["Data", "Other", 2, 50], ["Setup.exe", "x", 4, 50],
                ["Setup.exe", "D:\\x", 0, 17], ["Setup.exe", "Data", 1, 5], ["Setup.exe", "Nowhere\\x", 2, 3],
                ["Setup.exe\\", "x", 2, 267], ["Nothing", "", 2, 2],
            ] as const) expect(await rig.finish("MoveFileExW", wide(source), wide(target), flags)).toEqual({ result: 0, error });
            expect(await contents(files, "Setup.exe")).toEqual([1, 2, 3]);
        });

        test("a shipped file moves over the backup that an earlier session left", async () => {
            await files.replaceFile("Data\\a.dat~", Uint8Array.of(9));
            await files.replaceFile("Data\\b.txt.old", Uint8Array.of(9));
            expect(await rig.finish("MoveFileW", wide("Data\\a.dat"), wide("Data\\a.dat~"))).toEqual({ result: 1, error: 0 });
            expect(await contents(files, "Data\\a.dat~")).toEqual([4]);
            expect(await rig.finish("MoveFileW", wide("Data\\b.txt"), wide("Data\\b.txt.old"))).toEqual({ result: 0, error: 183 });
            // Neither a file of the program nor a backup that is shipped is left from an earlier session.
            for (const name of ["Own.dat", "Own.dat~", "Data\\Deep\\c.dat~"]) await files.replaceFile(name, Uint8Array.of(9));
            for (const name of ["Own.dat", "Data\\Deep\\c.dat"]) expect(await rig.finish("MoveFileW", wide(name), wide(name + "~"))).toEqual({ result: 0, error: 183 });
        });

        test("nobody else gets at a file while a call changes it", async () => {
            const { replaceFile } = files;
            let finish!: () => void;
            const held = new Promise<void>(resolve => { finish = resolve; });
            files.replaceFile = async (path, ...rest) => {
                if (path.endsWith("Moved.exe")) await held;
                return replaceFile.call(files, path, ...rest);
            };
            const moving = rig.finish("MoveFileW", wide("Setup.exe"), wide("Moved.exe"));
            for (const [name, ...paths] of [
                ["DeleteFileW", "Setup.exe"], ["CopyFileW", "Setup.exe", "Copy.exe"], ["CopyFileW", "Data\\b.txt", "Moved.exe"], ["MoveFileW", "Data\\b.txt", "MOVED.exe"],
            ] as const) expect(await rig.finish(name, ...paths.map(wide), 0)).toEqual({ result: 0, error: 32 });
            finish();
            expect(await moving).toEqual({ result: 1, error: 0 });
            expect(await contents(files, "Moved.exe")).toEqual([1, 2, 3]);
            expect(await rig.finish("DeleteFileW", wide("Moved.exe"))).toEqual({ result: 1, error: 0 });
        });

        test("a file too large for one step moves in pieces", async () => {
            const large = Uint8Array.from({ length: WHOLE_FILE_BYTES + 5 }, (_, i) => i >> 12);
            await files.replaceFile("Large.dat", large);
            expect(await rig.finish("MoveFileW", wide("Large.dat"), wide("Moved.dat"))).toEqual({ result: 1, error: 0 });
            expect(files.statEntry("Large.dat")).toBeNull();
            const moved = new Uint8Array(large.length), handle = files.openSync("Moved.dat", 0x80000000, 3)!;
            expect(await files.readInto(handle, moved, 0, moved.length)).toBe(large.length);
            expect(Buffer.compare(moved, large)).toBe(0);

            // A piece that the storage does not take ends the move, and only the original stays.
            const { write } = files;
            let pieces = 0;
            files.write = (...args) => ++pieces === 3 ? Promise.reject(new DOMException("full", "QuotaExceededError")) : write.apply(files, args);
            expect(await rig.finish("MoveFileW", wide("Moved.dat"), wide("Third.dat"))).toEqual({ result: 0, error: 112 });
            files.write = write;
            expect(files.statEntry("Third.dat")).toBeNull();
            // Nor may the original go while its copy is in memory only.
            files.unsavedOverlayFiles = () => ["C:\\THIRD.dat"];
            expect(await rig.finish("MoveFileW", wide("Moved.dat"), wide("Third.dat"))).toEqual({ result: 0, error: 112 });
            expect(files.statEntry("Third.dat")).toBeNull();
            expect(files.getFileSize("Moved.dat")).toBe(large.length);
        });

        test.each(["readInto", "flushFile"] as const)("a large copy leaves the next bundle alone when %s loses the mounted one", async edge => {
            await files.replaceFile("Large.dat", new Uint8Array(WHOLE_FILE_BYTES + 5));
            const after: string[] = [], { readInto, write, deleteFile } = files;
            let gone = false;
            files.write = (...args) => { if (gone) after.push("write"); return write.apply(files, args); };
            files.deleteFile = path => { if (gone) after.push("delete"); return deleteFile.call(files, path); };
            if (edge === "readInto") files.readInto = async (...args) => { const count = await readInto.apply(files, args); mount(files, SHIPPED); gone = true; return count; };
            else files.flushFile = async () => { mount(files, SHIPPED); gone = true; throw new DOMException("full", "QuotaExceededError"); };
            expect(await rig.finish("CopyFileW", wide("Large.dat"), wide("Copy.dat"), 0)).toEqual({ result: 0, error: 995 });
            expect(after).toEqual([]);
        });

        test("the error of a call that waited belongs to its thread", async () => {
            rig.kernel.setLastError(77);
            files.deleteFile = async () => { throw new DOMException("busy", "NoModificationAllowedError"); };
            expect(await rig.finish("DeleteFileW", wide("Setup.exe"))).toEqual({ result: 0, error: 32 });
            expect(rig.lastError()).toBe(77);
        });
    });
});
