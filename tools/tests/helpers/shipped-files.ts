/** A file system with what a bundle has shipped and an empty overlay. */
import { expect } from "bun:test";
import type { ZipArchive, ZipEntry } from "@bottleship/formats/zip";
import { VirtualFileSystem } from "../../../src/worker/runtime/filesystem/vfs";

const GENERIC_READ = 0x80000000, OPEN_EXISTING = 3;

/** The contents of each file under its ZIP name. */
type Shipped = Readonly<Record<string, number[]>>;

export function mount(files: VirtualFileSystem, shipped: Shipped): void {
    const entries = Object.entries(shipped).map(([name, bytes]): [string, ZipEntry] =>
        [name, { name, compressedSize: bytes.length, uncompressedSize: bytes.length, compression: 0, localHeaderOffset: 0, isDirectory: false }]);
    files.mountRom({
        readEntry: async (entry: ZipEntry) => Uint8Array.from(shipped[entry.name]!), readEntryRangeSync: () => null,
    } as unknown as ZipArchive, "", new Map(entries));
}

/** The current directory is C:\. */
export async function mountShipped(gameId: string, shipped: Shipped): Promise<VirtualFileSystem> {
    const files = new VirtualFileSystem();
    await files.initOverlay(gameId);
    await files.ensureOverlayIndex();
    mount(files, shipped);
    files.setCurrentDirectory("C:\\");
    return files;
}

export async function contents(files: VirtualFileSystem, path: string): Promise<number[] | undefined> {
    const entry = files.statEntry(path), handle = entry && files.openSync(path, GENERIC_READ, OPEN_EXISTING);
    if (!handle) return undefined;
    const bytes = new Uint8Array(entry.size);
    expect(await files.readInto(handle, bytes, 0, bytes.length)).toBe(bytes.length);
    return [...bytes];
}
