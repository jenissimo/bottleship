/**
 * The shader list of a bundle: what the pipeline library remembers of a title, in the title's own
 * terms, so that a player's first start builds it during menus and loading instead of in the frame.
 */
import { ZipArchive } from "@bottleship/formats/zip";
import { MAX_WGB_SHADERS_BYTES, WGB_SHADERS_ENTRY, WGB_ZIP_OPTIONS } from "@bottleship/formats/wgb/limits";
import { bundleLog, parseLibrary } from "../../src/worker/backends/webgpu/shared/pipeline-library-file";
import { FileSource } from "./file-source";

async function bundledList(bundle: string): Promise<Uint8Array | null> {
    const file = new FileSource(bundle);
    try {
        const archive = new ZipArchive({ size: file.size, readRange: async (start, end) => file.readRangeSync(start, end) }, WGB_ZIP_OPTIONS);
        await archive.init();
        const entry = archive.getEntry(WGB_SHADERS_ENTRY);
        return entry ? await archive.readEntry(entry, MAX_WGB_SHADERS_BYTES) : null;
    } finally {
        file.close();
    }
}

export interface ShaderList {
    log: Uint8Array;
    pipelines: number;
}

/** One list of what `lists` hold, each pipeline once. Null when they hold none. */
export function mergeShaderLists(lists: readonly Uint8Array[]): ShaderList | null {
    const merged = bundleLog(lists.map(parseLibrary));
    if (merged && merged.log.length > MAX_WGB_SHADERS_BYTES) throw new Error(`the shader list is larger than ${MAX_WGB_SHADERS_BYTES >> 20} MB`);
    return merged;
}

/** `wgb.ts shaders`: say what the bundle carries, or `write` that with `files` added to it, or, to `replace` it, `files` alone. */
export async function bundleShaders(bundle: string, files: readonly string[], replace: boolean, write: (entry: string, log: Uint8Array) => void): Promise<void> {
    const own = await bundledList(bundle), before = own ? mergeShaderLists([own]) : null;
    if (files.length === 0) {
        console.log(before ? `  ${describeShaderList(before)}` : "  no shader list");
        return;
    }
    const added = await Promise.all(files.map(async (file) => {
        const list = new Uint8Array(await Bun.file(file).arrayBuffer());
        if (!mergeShaderLists([list])) throw new Error(`${file} is not a shader list, or an empty one`);
        return list;
    }));
    const merged = mergeShaderLists([...own && !replace ? [own] : [], ...added])!;
    if (replace) {
        write(WGB_SHADERS_ENTRY, merged.log);
        console.log(`  ${describeShaderList(merged)}, before: ${before ? describeShaderList(before) : "none"}`);
        return;
    }
    if (merged.pipelines === before?.pipelines) {
        console.log(`  nothing new: ${describeShaderList(before)}`);
        return;
    }
    write(WGB_SHADERS_ENTRY, merged.log);
    console.log(`  ${describeShaderList(merged)}, ${merged.pipelines - (before?.pipelines ?? 0)} of them new`);
}

export function describeShaderList({ log, pipelines }: ShaderList): string {
    return `${pipelines} pipelines, ${Math.ceil(log.length / 1024)} KB`;
}