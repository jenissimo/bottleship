import { describe, expect, it } from "bun:test";
import { bundlePredatesTwoProcessors, bundleProcessorAdvice, imagesThatPlaceThreads, placesThreads, processorAdvice } from "@bottleship/repack/processor-advice";
import { buildZip } from "@bottleship/formats/wgb/zip-build";
import { BufferSource, ZipArchive } from "@bottleship/formats/zip";
import { peWithImports } from "./helpers/pe-with-imports";

const placing = peWithImports({ "KERNEL32.dll": ["CreateThread", "SetThreadIdealProcessor"] });
const creating = peWithImports({ "KERNEL32.dll": ["CreateThread", "SetProcessAffinityMask"] });

describe("the sign that a game is made for several processors", () => {
    it("is an image that creates threads and places them", () => {
        expect(placesThreads(placing)).toBe(true);
        expect(placesThreads(peWithImports({ "KERNEL32.dll": ["SetThreadAffinityMask"], "MSVCR80.dll": ["_beginthreadex"] }))).toBe(true);
    });

    it("is not one that only creates threads, or binds the process to a processor", () => {
        expect(placesThreads(creating)).toBe(false);
        expect(placesThreads(peWithImports({ "KERNEL32.dll": ["SetThreadAffinityMask"] }))).toBe(false);
        expect(placesThreads(new Uint8Array(64))).toBe(false);
    });

    it("counts in the game's own files only", async () => {
        const at = (name: string, bytes = placing) => ({ name, size: bytes.length, read: () => bytes });
        expect(await imagesThatPlaceThreads([
            at("rom/Game/bin/engine.dll"), at("rom/Game/game.exe", creating), at("rom/Game/BINKW32.DLL"), at("rom/Game/msvcr100.dll"),
            at("rom/Game/DirectX/dxsetup.exe"), at("rom/Game/data.pak"),
            { name: "rom/Game/setup.exe", size: 1 << 30, read: () => { throw new Error("read an archive as a program"); } },
        ])).toEqual(["engine.dll"]);
    });

    it("is found in a bundle", async () => {
        const archive = new ZipArchive(new BufferSource(buildZip(new Map([["manifest.json", new Uint8Array(2)], ["rom/Game/game.exe", placing]]))));
        await archive.init();
        expect((await bundleProcessorAdvice(archive)).images).toEqual(["game.exe"]);
    });

    it("goes with the age of the program that the bundle starts", async () => {
        const bundle = async (program: Uint8Array, entrypoint: string) => {
            const manifest = new TextEncoder().encode(JSON.stringify({ entrypoint }));
            const archive = new ZipArchive(new BufferSource(buildZip(new Map([["manifest.json", manifest], ["rom/Game/Game.exe", program]]))));
            await archive.init();
            return archive;
        };
        const old = peWithImports({ "KERNEL32.dll": ["CreateThread"] }, 7);
        expect(await bundlePredatesTwoProcessors(await bundle(old, "rom\\game\\game.exe"))).toBe(true);
        expect(await bundlePredatesTwoProcessors(await bundle(creating, "rom/Game/Game.exe"))).toBe(false);
        expect(await bundlePredatesTwoProcessors(await bundle(old, "rom/Game/other.exe"))).toBe(false);
        expect((await bundleProcessorAdvice(await bundle(old, "rom/Game/Game.exe"))).text).toBe("The program is older than PCs with two processors, so it gets one. Keep the default.");
        expect(processorAdvice(["engine.dll"], true)).toEndWith("try it with 2.");
    });

    it("never asks for a setting on its own", () => {
        expect(processorAdvice([])).toContain("if it crashes or hangs there, try it with 1");
        expect(processorAdvice(["a.dll", "b.dll", "c.dll", "d.dll"])).toBe("a.dll, b.dll, c.dll and 1 more place their threads on processors: made for several. Keep the default.");
    });
});
