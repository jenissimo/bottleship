import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ZipArchive, ZipEntry } from "@bottleship/formats/zip";
import { System } from "../../src/worker/core/system";
import type { ThunkImplementation } from "../../src/worker/core/thunking/thunk-dispatcher";
import { registerCrtPathExports } from "../../src/worker/modules/crt-path";
import { exports as fileIo } from "../../src/worker/modules/kernel32/file-io";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { MemoryChunkStore } from "../../src/worker/savestate/chunk-store";
import { decodeSavestate, encodeSavestate } from "../../src/worker/savestate/container";
import { noteBootIdentity, target } from "../../src/worker/savestate/host";
import { ParticipantRegistry } from "../../src/worker/savestate/participant";
import { RAM_CHUNK_SIZE, writeRamChunks } from "../../src/worker/savestate/ram";
import { captureSession, restoreSession, type SavestateTarget } from "../../src/worker/savestate/session";

const GAME = "C:\\mods\\Game Two\\";
const PATH = 0x100, OUT = 0x400, FIND = 0x800;

describe("the current directory in a savestate", () => {
    preserveMemBinding();
    const system = System.getInstance();
    const flags = globalThis as { __savestates?: boolean };
    const fileSystem = system.fileSystem;
    const savestates = flags.__savestates;
    let mem: Uint8Array;
    let exports: Record<string, ThunkImplementation>;
    const participants = new ParticipantRegistry();

    const boot = (): void => {
        const vfs = new VirtualFileSystem();
        const entry = (name: string): [string, ZipEntry] =>
            [name, { name, compressedSize: 1, uncompressedSize: 1, compression: 0, localHeaderOffset: 0, isDirectory: false }];
        vfs.mountRom(null as unknown as ZipArchive, "", new Map([entry("game.exe"), entry("mods/Game Two/maps/menu.s2")]));
        vfs.setCurrentDirectory("C:\\");
        system.fileSystem = vfs;
        mem = new Uint8Array(2 * RAM_CHUNK_SIZE);
        Mem.bind(() => mem);
    };
    const text = (at: number): string => {
        let s = "";
        for (let i = at; mem[i] !== 0; i++) s += String.fromCharCode(mem[i]!);
        return s;
    };
    const put = (value: string, wide = false): void => {
        mem.fill(0, PATH, PATH + 0x200);
        for (let i = 0; i < value.length; i++) mem[PATH + i * (wide ? 2 : 1)] = value.charCodeAt(i);
    };
    const call = (name: string, ...args: number[]): number =>
        (exports[name] as unknown as (ctx: null, mem: Uint8Array, args: number[]) => number)(null, mem, args);
    const session = (): SavestateTarget => ({ ...target(""), guestMemory: () => mem, touchedModules: () => [] });
    const save = async () => {
        const store = new MemoryChunkStore();
        const result = await captureSession(session(), new Set(), undefined, participants);
        await writeRamChunks(result.pending, store, false);
        return { bytes: result.bytes, store };
    };

    beforeEach(async () => {
        flags.__savestates = true;
        exports = { ...fileIo };
        registerCrtPathExports(exports, {
            readCString: text, writeCString: () => undefined, malloc: () => 0,
            setErrno: () => true, nextTempnamSeq: () => 1,
        });
        boot();
        await noteBootIdentity({ gameId: "cwd", manifest: {}, entries: [], config: {}, layout: { thunks: [], modules: [] } });
    });
    afterEach(() => {
        system.fileSystem = fileSystem;
        flags.__savestates = savestates;
    });

    test.each([["SetCurrentDirectoryA", false, 1], ["SetCurrentDirectoryW", true, 1], ["_chdir", false, 0]] as const)(
        "%s survives a load in a new session", async (setter, wide, success) => {
            put("mods\\Game Two", wide);
            expect(call(setter, PATH)).toBe(success);
            const { bytes, store } = await save();

            boot();
            expect(system.fileSystem.currentDir).toBe("C:\\");
            await restoreSession(session(), decodeSavestate(bytes), store, participants);

            expect(system.fileSystem.currentDir).toBe(GAME);
            call("GetCurrentDirectoryA", 260, OUT);
            expect(text(OUT)).toBe("C:\\mods\\Game Two");
            put("maps\\menu.s2");
            call("GetFullPathNameA", PATH, 260, OUT, 0);
            expect(text(OUT)).toBe(`${GAME}maps\\menu.s2`);
            expect(system.fileSystem.fileExists("maps\\menu.s2")).toBe(true);
            put("maps\\*.s2");
            expect(call("FindFirstFileA", PATH, FIND)).not.toBe(-1 >>> 0);
            expect(text(FIND + 44)).toBe("menu.s2");
        });

    test("the directory is in place before the first participant restores", async () => {
        system.fileSystem.setCurrentDirectory("mods\\Game Two");
        let seen = "";
        const reg = new ParticipantRegistry();
        reg.add({ id: "time", version: 1, order: 0, capture: () => null, restore: () => { seen = system.fileSystem.currentDir; } });
        const store = new MemoryChunkStore();
        const result = await captureSession(session(), new Set(), undefined, reg);
        await writeRamChunks(result.pending, store, false);
        boot();
        await restoreSession(session(), decodeSavestate(result.bytes), store, reg);
        expect(seen).toBe(GAME);
    });

    test("a save without the field loads and keeps the directory of the boot", async () => {
        system.fileSystem.setCurrentDirectory("mods\\Game Two");
        const { bytes, store } = await save();
        const old = decodeSavestate(bytes);
        delete old.header.currentDirectory;
        const stripped = decodeSavestate(encodeSavestate(old));
        expect("currentDirectory" in stripped.header).toBe(false);
        boot();
        await restoreSession(session(), stripped, store, participants);
        expect(system.fileSystem.currentDir).toBe("C:\\");
    });

    test("the field adds no participant and no section an older build would refuse", async () => {
        const { bytes } = await save();
        const { header, sections } = decodeSavestate(bytes);
        expect(header.currentDirectory).toBe("C:\\");
        expect(Object.keys(header.key).sort()).toEqual(["bootLayout", "buildSha", "configHash", "contentHash", "participants"]);
        expect([...sections.keys()]).toEqual(["$objects"]);
    });

    test("a damaged directory is refused as an unreadable save", async () => {
        const state = decodeSavestate((await save()).bytes);
        (state.header as unknown as { currentDirectory: unknown }).currentDirectory = 7;
        expect(() => decodeSavestate(encodeSavestate(state))).toThrow(/currentDirectory is not a string/);
    });
});
