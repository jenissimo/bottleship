/**
 * ROM underlay for sparse/stale overlay files (overlay EOF < ROM size).
 * GTA III: a partial models/txd.img in OPFS shadowed the baked ROM cache →
 * ReadFile at txd offsets returned 0 bytes and the loader spun forever.
 *
 * Equal-size overlay+ROM (e.g. engine.ini) must NOT use underlay merge — that
 * path previously padded reads to the request length and broke ReadFile loops.
 */
import { describe, expect, test, beforeEach } from "bun:test";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import type { ZipArchive, ZipEntry } from "@bottleship/formats/zip";

import { installFakeOpfs } from "./fixtures/fake-opfs";

function romFile(name: string, size: number): [string, ZipEntry] {
    return [
        name,
        { name, compressedSize: size, uncompressedSize: size, compression: 0, localHeaderOffset: 0, isDirectory: false },
    ];
}

describe("VFS ROM underlay sizing", () => {
    let vfs: VirtualFileSystem;
    beforeEach(() => {
        vfs = new VirtualFileSystem();
        vfs.mountRom(null as unknown as ZipArchive, "rom", new Map([
            romFile("models/txd.img", 100_000_000),
            romFile("engine.ini", 252),
        ]));
    });

    test("getFileSize reports ROM size when only ROM exists", () => {
        expect(vfs.getFileSize("C:\\models\\txd.img")).toBe(100_000_000);
    });

    test("getFileSize reports ROM size for rom-only engine.ini", () => {
        expect(vfs.getFileSize("C:\\engine.ini")).toBe(252);
    });

    test("exact stat and enumeration report the logical EOF after a partial overwrite", async () => {
        installFakeOpfs();
        await vfs.initOverlay("test:rom-underlay-metadata");
        const path = "C:\\engine.ini";
        const handle = vfs.openSync(path, 0x40000000, 3)!;
        expect(vfs.writeSync(handle, new Uint8Array(4))).toBe(4);

        expect(vfs.statEntry(path)?.size).toBe(252);
        expect(vfs.listDirectory("C:\\").find(entry => entry.name === "engine.ini")?.size).toBe(252);
        expect(vfs.getFileSize(path)).toBe(252);

        const truncated = vfs.openSync(path, 0x40000000, 2)!;
        expect(vfs.writeSync(truncated, new Uint8Array(4))).toBe(4);
        expect(vfs.statEntry(path)?.size).toBe(4);
        expect(vfs.listDirectory("C:\\").find(entry => entry.name === "engine.ini")?.size).toBe(4);
        expect(vfs.getFileSize(path)).toBe(4);
        await vfs.flushAll();
    });

    test("a file in the place of a deleted one has nothing of the shipped file", async () => {
        installFakeOpfs();
        await vfs.initOverlay("test:rom-underlay-after-delete");
        const path = "C:\\engine.ini", CREATE_NEW = 1, CREATE_ALWAYS = 2, OPEN_ALWAYS = 4;
        for (const disposition of [CREATE_NEW, CREATE_ALWAYS, OPEN_ALWAYS]) {
            expect(await vfs.deleteFile(path)).toBe(true);
            vfs.writeSync(vfs.openSync(path, 0x40000000, disposition)!, new Uint8Array(4));
            expect([disposition, vfs.getFileSize(path), vfs.statEntry(path)?.size]).toEqual([disposition, 4, 4]);
        }
        await vfs.flushAll();
    });

    test("fileExists finds rom-only files", () => {
        expect(vfs.fileExists("engine.ini")).toBe(true);
        expect(vfs.fileExists("C:\\missing.dat")).toBe(false);
    });
});
