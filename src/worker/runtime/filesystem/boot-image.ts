import { MAX_WGB_ENTRYPOINT_BYTES } from "@bottleship/formats/wgb/limits";
import type { VirtualFileSystem } from "./vfs";

const GENERIC_READ = 0x80000000;
const OPEN_EXISTING = 3;

/**
 * The bytes of the program a boot starts, when they are not the bundle's: a patch that replaced
 * the game's EXE, or a program a setup unpacked before starting it. Null when the bundle's copy
 * stands. The bundle is only the read-only lower half of the guest's disk, so an EXE read from
 * it alone ignores what the game wrote there.
 */
export async function readChangedImage(files: VirtualFileSystem, path: string): Promise<Uint8Array | null> {
    const stat = files.statEntry(path);
    if (stat?.kind !== "file" || stat.source !== "overlay") return null;
    if (stat.size > MAX_WGB_ENTRYPOINT_BYTES) throw new Error(`"${path}" is too large to start (${stat.size} bytes)`);
    const file = await files.open(path, GENERIC_READ, OPEN_EXISTING);
    if (!file) return null;
    const bytes = await files.read(file, stat.size);
    if (bytes.length !== stat.size) throw new Error(`"${path}" could not be read (${bytes.length} of ${stat.size} bytes)`);
    return bytes;
}
