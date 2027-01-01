/**
 * Programs that work with access violations get Protected without being asked for by name: their
 * exception filter fills the page that faulted, and in Fast it never faults.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { findFaultPagingFilters } from "@bottleship/formats/pe/fault-paging";
import { layerMember } from "@bottleship/formats/wgb/content-layers";
import { encodeLayerIndex, WGB_LAYERS_INDEX } from "@bottleship/formats/wgb/layers";
import { buildZip } from "@bottleship/formats/wgb/zip-build";
import type { ZipArchive, ZipEntry } from "@bottleship/formats/zip";
import { setChildBootContext, startChildProcess, stopChildProcesses, type ChildBoot } from "../../src/worker/core/child-process";
import { applyLayers } from "../../src/worker/runtime/filesystem/bundle-layers";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { WgbLoader } from "../../src/worker/runtime/filesystem/wgb-loader";
import { modeForBundle, modeForProgram } from "../../src/worker/wwt/program-mode";
import { peWithImports } from "./helpers/pe-with-imports";

const hex = (text: string) => Uint8Array.from(text.trim().split(/\s+/), byte => parseInt(byte, 16));

/** The stream filter of Serious Engine 1: looks the address up in a list, has the page filled, goes on. */
const STREAM_FILTER = hex(`
    55 8b ec 8b 45 08 56 3d 05 00 00 c0 57 74 06 5f 33 c0 5e 5d c3
    8b 7d 0c 8b 07 8b 70 18 8b 0d 00 10 40 00 8b 01 85 c0 74 0a 3b 70 08 72 05 3b 70 0c 72 06
    5f 33 c0 5e 5d c3
    53 8b 10 33 db 53 50 ff 12 5b 5f 83 c8 ff 5e 5d c3`);
/** The same as a compiler of today writes it: reads the address first, compares in memory, returns 0FFFFFFFFh. */
const LATER_FILTER = hex(`
    cc cc 55 8b ec 8b 45 08 8b 00 8b 48 18 81 38 05 00 00 c0 75 0c
    51 e8 00 00 00 00 59 b8 ff ff ff ff 5d c3
    33 c0 5d c3`);
/** _XcptFilter-like: whether it is an access violation is all it wants to know. */
const CRT_FILTER = hex("55 8b ec 8b 45 08 8b 00 33 c9 81 38 05 00 00 c0 0f 94 c1 8b c1 5d c3");
/** Writes the address into a crash report and has the program ended. */
const CRASH_HANDLER = hex(`
    55 8b ec 8b 45 08 8b 00 81 38 05 00 00 c0 75 0b
    ff 70 18 e8 00 00 00 00 83 c4 04
    b8 01 00 00 00 5d c3`);
/** Goes on after an access violation without a look at where: it skips an instruction that it tried out. */
const PROBE_FILTER = hex(`
    55 8b ec 8b 45 08 8b 00 81 38 05 00 00 c0 75 05
    83 c8 ff 5d c3
    33 c0 5d c3`);

const program = (code?: Uint8Array, dlls: Record<string, string[]> = { "KERNEL32.dll": ["ExitProcess"] }) => peWithImports(dlls, 6, code);

describe("programs that work with access violations", () => {
    test("are known by the filter that fills the page and has the access repeated", () => {
        for (const filter of [STREAM_FILTER, LATER_FILTER]) {
            const image = program(filter), [found, ...more] = findFaultPagingFilters(image);
            expect(more).toEqual([]);
            expect(found! >= image.length - filter.length).toBe(true);
        }
    });

    test("are not those whose filters only look at the code, report a crash or skip an instruction", () => {
        for (const filter of [CRT_FILTER, CRASH_HANDLER, PROBE_FILTER]) expect(findFaultPagingFilters(program(filter))).toEqual([]);
        expect(findFaultPagingFilters(program())).toEqual([]);
        expect(findFaultPagingFilters(new Uint8Array(64))).toEqual([]);
    });

    test("a filter at the very end of the code, cut off anywhere, is read without an error", () => {
        for (let length = 12; length < STREAM_FILTER.length; length++) {
            expect(findFaultPagingFilters(program(STREAM_FILTER.subarray(0, length)))).toEqual([]);
        }
    });

    test("a DLL counts when it is loaded with the program, over others as well", async () => {
        const files: Record<string, Uint8Array> = {
            "game.dll": program(undefined, { "Engine.dll": ["Start"], "Game.dll": ["Again"] }),
            "engine.dll": program(STREAM_FILTER), "tool.dll": program(STREAM_FILTER),
        };
        const asked: string[] = [];
        const read = async (name: string) => { asked.push(name); return files[name]; };
        expect(await modeForProgram("game.exe", program(undefined, { "GAME.dll": ["Run"], "USER32.dll": ["GetMessageA"] }), read)).toBe("protected");
        expect(asked).toEqual(["game.dll", "user32.dll", "engine.dll"]);
        expect(await modeForProgram("other.exe", program(), read)).toBe("fast");
    });
});

describe("the mode of a bundle", () => {
    const manifest = (more: object = {}) => ({ gameId: "app:mode-test", name: "Game", entrypoint: "rom/Bin/Game.exe", rom: "rom", ...more });
    const bundle = async (files: Record<string, Uint8Array>, more?: object) => WgbLoader.fromBuffer(buildZip(new Map<string, Uint8Array>([
        ["manifest.json", new TextEncoder().encode(JSON.stringify(manifest(more)))], ...Object.entries(files),
    ])));
    const game = program(undefined, { "Engine.dll": ["Start"] });

    test("comes from the program and what lies beside it, whatever the spelling", async () => {
        expect(await modeForBundle(await bundle({ "rom/Bin/Game.exe": game, "rom/bin/ENGINE.DLL": program(STREAM_FILTER) }))).toBe("protected");
        expect(await modeForBundle(await bundle({ "rom/Bin/Game.exe": game, "rom/Engine.dll": program(STREAM_FILTER) }))).toBe("fast");
        expect(await modeForBundle(await bundle({ "rom/Bin/Game.exe": program(STREAM_FILTER) }))).toBe("protected");
    });

    test("follows the layers that are chosen after the first look", async () => {
        const mod = JSON.stringify({ id: "mod", title: "mod", kind: "mod", dir: "Bin" });
        const layered = await bundle({
            "rom/Bin/Game.exe": game, "rom/Bin/Engine.dll": program(),
            [WGB_LAYERS_INDEX]: encodeLayerIndex(undefined, ["mod"]),
            [layerMember("mod")]: new TextEncoder().encode(mod), [layerMember("mod", "Engine.dll")]: program(STREAM_FILTER),
        });
        expect(await modeForBundle(layered)).toBe("fast");
        await applyLayers(layered, ["mod"]);
        expect(await modeForBundle(layered)).toBe("protected");
    });
});

describe("the mode of a process that another one starts", () => {
    afterEach(async () => { await stopChildProcesses(); setChildBootContext(undefined); });

    const start = async (context: Pick<ChildBoot, "cpuBackend" | "wwtMode">, engine: Uint8Array) => {
        const files: Record<string, Uint8Array> = { "Bin/Game.exe": program(undefined, { "Engine.dll": ["Start"] }), "Bin/Engine.dll": engine };
        const entries = new Map(Object.entries(files).map(([name, { length }]) => [name, { name: `rom/${name}`, uncompressedSize: length,
            compressedSize: length, compression: 0, localHeaderOffset: 0, isDirectory: false } as ZipEntry]));
        const read = ({ name }: ZipEntry, offset: number, length: number) => files[name.slice(4)]!.slice(offset, offset + length);
        const vfs = new VirtualFileSystem();
        vfs.mountRom({ readEntryRangeSync: read, readEntryRange: async (...args: Parameters<typeof read>) => read(...args) } as unknown as ZipArchive, "rom", entries);
        setChildBootContext(() => context);
        const booted = Promise.withResolvers<ChildBoot>();
        const worker = { postMessage: (message: ChildBoot) => { if (message.type === "child_boot") booted.resolve(message); }, terminate() {} };
        const task = startChildProcess(vfs, { imagePath: "C:\\Bin\\Game.exe", commandLine: "", currentDirectory: "C:\\" }, () => worker as unknown as Worker);
        task.completion.catch(booted.reject);
        const { wwtMode, programWwtMode } = await booted.promise;
        return { wwtMode, programWwtMode };
    };

    test("comes from its own program, unless somebody asked for one", async () => {
        expect(await start({ cpuBackend: "wwt" }, program(STREAM_FILTER))).toEqual({ wwtMode: undefined, programWwtMode: "protected" });
        expect(await start({ cpuBackend: "wwt" }, program())).toEqual({ wwtMode: undefined, programWwtMode: "fast" });
        expect(await start({ cpuBackend: "wwt", wwtMode: "fast" }, program(STREAM_FILTER))).toEqual({ wwtMode: "fast", programWwtMode: undefined });
    });
});
