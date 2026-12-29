/**
 * Whether a game was written for several processors, read from its files: one that puts single threads
 * on processors of its choice was. One that only creates threads says nothing: a sound library does
 * that too, and a game that binds the whole process to one processor asks for the opposite.
 *
 * The answer is never written into a bundle. A large host gives a game two processors, unless its
 * program is older than PCs with two, and only playing shows whether a game cannot stand them.
 */

import { parsePeImports, predatesTwoProcessors, readPeHeaders } from "@bottleship/formats/pe";
import type { ZipArchive } from "@bottleship/formats/zip";

const PLACES_A_THREAD = new Set(["SetThreadIdealProcessor", "SetThreadAffinityMask"]);
const CREATES_A_THREAD = new Set(["CreateThread", "_beginthreadex", "_beginthread"]);
/** C runtimes, the video player, stand-ins for system libraries and the GOG client: they place threads of their own in any game. */
const NOT_THE_GAME = /^(msvc[rp]|concrt|vcomp|binkw|ddraw|d3d|dsound|dinput|galaxy)/i;
/** Larger files are archives with an .exe in front. */
const LARGEST_IMAGE = 128 * 1024 * 1024;

export function placesThreads(image: Uint8Array): boolean {
    const headers = readPeHeaders(image);
    if (!headers || headers.is64) return false;
    const names = parsePeImports(image, headers).dlls.flatMap(dll => dll.entries.map(entry => entry.name ?? ""));
    return names.some(name => PLACES_A_THREAD.has(name)) && names.some(name => CREATES_A_THREAD.has(name));
}

export interface GameFile { name: string; size: number; read(): Promise<Uint8Array> | Uint8Array }

/** The images of a game that place their threads. Holds one file in memory at a time. */
export async function imagesThatPlaceThreads(files: Iterable<GameFile>): Promise<string[]> {
    const found = new Set<string>();
    for (const file of files) {
        if (!/\.(exe|dll)$/i.test(file.name) || file.size > LARGEST_IMAGE) continue;
        // Setups of the libraries that a game needs, not the game.
        if (/(^|[\\/])[^\\/]*(redist|directx)[^\\/]*[\\/]/i.test(file.name)) continue;
        const name = file.name.split(/[\\/]/).pop()!;
        if (!NOT_THE_GAME.test(name) && placesThreads(await file.read())) found.add(name);
    }
    return [...found].sort();
}

/** Whether the program that the bundle starts is too old to get two processors without being asked for. */
export async function bundlePredatesTwoProcessors(archive: ZipArchive): Promise<boolean> {
    const plain = (path: string) => path.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
    try {
        const manifest = JSON.parse(new TextDecoder().decode(await archive.readEntry(archive.getEntry("manifest.json")!))) as { entrypoint: string };
        const program = archive.listEntries().find(entry => plain(entry.name) === plain(manifest.entrypoint));
        return !!program && program.uncompressedSize <= LARGEST_IMAGE && predatesTwoProcessors(await archive.readEntry(program));
    } catch {
        return false;
    }
}

export async function bundleProcessorAdvice(archive: ZipArchive): Promise<{ images: string[]; text: string }> {
    const images = await imagesThatPlaceThreads(archive.listEntries().map(entry =>
        ({ name: entry.name, size: entry.uncompressedSize, read: () => archive.readEntry(entry) })));
    return { images, text: processorAdvice(images, await bundlePredatesTwoProcessors(archive)) };
}

export function processorAdvice(images: readonly string[], old = false): string {
    if (images.length === 0) return old
        ? "The program is older than PCs with two processors, so it gets one. Keep the default."
        : "No file of the game places its threads on processors. On a large PC it gets two all the same: if it crashes or hangs there, try it with 1.";
    const shown = images.slice(0, 3).join(", ") + (images.length > 3 ? ` and ${images.length - 3} more` : "");
    const made = `${shown} ${images.length === 1 ? "places its" : "place their"} threads on processors: made for several.`;
    return old ? `${made} But the program was built with tools from before PCs had two, so it gets one: try it with 2.` : `${made} Keep the default.`;
}
