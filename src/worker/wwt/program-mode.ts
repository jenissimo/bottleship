/** The mode that a program needs when neither the page nor its bundle names one. */
import { parsePeImports } from "@bottleship/formats/pe";
import { findFaultPagingFilters } from "@bottleship/formats/pe/fault-paging";
import { normalizeWgbZipPath } from "@bottleship/formats/wgb/layers";
import { MAX_WGB_ENTRYPOINT_BYTES } from "@bottleship/formats/wgb/limits";
import type { ZipEntry } from "@bottleship/formats/zip";
import { Logger, LogCategory } from "../core/logger";
import type { WgbBundle } from "../runtime/filesystem/wgb-loader";
import type { WwtMode } from "./mode";

/** Reads a file from the folder of the program, by its name in lower case; undefined: there is none. */
export type ReadBeside = (name: string) => Promise<Uint8Array | undefined>;

/**
 * Fast, unless the program or a DLL that is loaded with it from the same folder fills memory from an
 * exception filter: those pages never fault in Fast, and the program reads zeros. DLLs that a program
 * loads later stay unseen; a bundle names the mode for those.
 */
export async function modeForProgram(name: string, program: Uint8Array, readBeside: ReadBeside): Promise<WwtMode> {
    const images = [{ name, image: program }], seen = new Set<string>();
    for (const { name, image } of images) {
        const [filter] = findFaultPagingFilters(image);
        if (filter !== undefined) {
            Logger.log(LogCategory.SYSTEM,
                `WWT Protected: ${name} works with access violations (exception filter at file offset 0x${filter.toString(16)})`);
            return "protected";
        }
        for (const { dll } of parsePeImports(image).dlls) {
            const key = dll.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            const bytes = await readBeside(key);
            if (bytes) images.push({ name: dll, image: bytes });
        }
    }
    return "fast";
}

/** The files in the folder of the program that the bundle starts, by name in lower case. */
function filesBeside({ archive, manifest, layers }: WgbBundle): Map<string, ZipEntry> {
    const root = normalizeWgbZipPath(manifest.rom ?? "assets").replace(/\/*$/, "/");
    const program = normalizeWgbZipPath(manifest.entrypoint).toLowerCase(), folder = program.slice(0, program.lastIndexOf("/") + 1);
    const files = layers ? [...layers.files].map(([path, file]) => [root + path, file] as const)
        : archive.listEntries().map(file => [normalizeWgbZipPath(file.name), file] as const);
    const beside = new Map<string, ZipEntry>();
    for (const [path, file] of files) {
        const name = path.toLowerCase();
        if (name.startsWith(folder) && !name.includes("/", folder.length)) beside.set(name.slice(folder.length), file);
    }
    return beside;
}

/** @transient(the answer for a bundle that is asked about again when its runtime changes) */
const known = new WeakMap<Uint8Array, { layers: WgbBundle["layers"]; mode: Promise<WwtMode> }>();

export function modeForBundle(bundle: WgbBundle): Promise<WwtMode> {
    const { entrypointBytes, layers, archive, manifest } = bundle, before = known.get(entrypointBytes);
    if (before && before.layers === layers) return before.mode;
    const files = filesBeside(bundle);
    const mode = modeForProgram(manifest.entrypoint, entrypointBytes, async name => {
        const file = files.get(name);
        return file && archive.readEntry(file, MAX_WGB_ENTRYPOINT_BYTES);
    }).catch((error): WwtMode => {
        // The start itself reads these files again, and says what is wrong with them.
        Logger.warn(LogCategory.SYSTEM, `WWT mode: the program of the bundle cannot be examined: ${error}`);
        return "fast";
    });
    known.set(entrypointBytes, { layers, mode });
    return mode;
}
