/** The program a boot starts comes from the guest's disk: what the game wrote wins over the bundle. */

import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { readChangedImage } from "../../src/worker/runtime/filesystem/boot-image";
import type { ZipArchive, ZipEntry } from "@bottleship/formats/zip";
import { installFakeOpfs } from "./fixtures/fake-opfs";

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
afterEach(() => {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
});

const CREATE_ALWAYS = 2, OPEN_EXISTING = 3, GENERIC_WRITE = 0x40000000;
const ROM = Uint8Array.from({ length: 300 }, (_, i) => i & 0xff);

async function disk(gameId: string): Promise<VirtualFileSystem> {
    const vfs = new VirtualFileSystem();
    const entry = { name: "rom/Game/Play.exe", uncompressedSize: ROM.length, compressedSize: ROM.length, compression: 0,
        localHeaderOffset: 0, isDirectory: false } as ZipEntry;
    const archive = {
        canRangeReadSync: () => true,
        readEntryRangeSync: (_e: ZipEntry, at: number, n: number) => ROM.slice(at, at + n),
        readEntryRange: async (_e: ZipEntry, at: number, n: number) => ROM.slice(at, at + n),
        readEntry: async () => ROM.slice(),
    } as unknown as ZipArchive;
    vfs.mountRom(archive, "rom", new Map([["game/play.exe", entry]]));
    await vfs.initOverlay(gameId);
    return vfs;
}

async function write(vfs: VirtualFileSystem, path: string, bytes: Uint8Array): Promise<void> {
    const file = (await vfs.open(path, GENERIC_WRITE, CREATE_ALWAYS))!;
    await vfs.write(file, bytes);
    await vfs.flushAll();
}

test("an untouched EXE is the bundle's, a replaced one is the disk's, whatever the letter case", async () => {
    installFakeOpfs();
    const vfs = await disk("boot-image:replaced");
    expect(await readChangedImage(vfs, "C:\\Game\\Play.exe")).toBeNull();
    const patched = Uint8Array.from({ length: 512 }, (_, i) => (i * 7) & 0xff);
    await write(vfs, "C:\\Game\\Play.exe", patched);
    expect(await readChangedImage(vfs, "C:\\game\\PLAY.EXE")).toEqual(patched);
});

test("the change is there on the next launch", async () => {
    installFakeOpfs();
    const patched = Uint8Array.of(0x4d, 0x5a, 9);
    await write(await disk("boot-image:next"), "C:\\Game\\Play.exe", patched);
    const next = await disk("boot-image:next");
    await next.ensureOverlayIndex();
    expect(await readChangedImage(next, "C:\\Game\\Play.exe")).toEqual(patched);
});

test("a program the guest unpacked itself, a missing one and a directory", async () => {
    installFakeOpfs();
    const vfs = await disk("boot-image:unpacked");
    await write(vfs, "C:\\Game\\run.exe", Uint8Array.of(0x4d, 0x5a));
    expect(await readChangedImage(vfs, "C:\\Game\\run.exe")).toEqual(Uint8Array.of(0x4d, 0x5a));
    expect(await readChangedImage(vfs, "C:\\Game\\none.exe")).toBeNull();
    expect(await readChangedImage(vfs, "C:\\Game")).toBeNull();
});

test("a write in place keeps the rest of the bundle's bytes", async () => {
    installFakeOpfs();
    const vfs = await disk("boot-image:in-place");
    const file = (await vfs.open("C:\\Game\\Play.exe", GENERIC_WRITE, OPEN_EXISTING))!;
    file.position = 100;
    await vfs.write(file, Uint8Array.of(1, 2, 3));
    await vfs.flushAll();
    const wanted = ROM.slice();
    wanted.set([1, 2, 3], 100);
    expect(await readChangedImage(vfs, "C:\\Game\\Play.exe")).toEqual(wanted);
});

test("the boot asks the disk before it takes the bundle's bytes", () => {
    const worker = readFileSync("src/worker/emulator.worker.ts", "utf8");
    expect(worker).toMatch(/changedImage \?\?= await readChangedImage\(system\.fileSystem, executablePath\)/);
    expect(worker).toMatch(/loadPeData\(changedImage \?\? bundle\.entrypointBytes, true\)/);
});
