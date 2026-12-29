import { ZipArchive } from "@bottleship/formats/zip";
import { WGB_ZIP_OPTIONS } from "@bottleship/formats/wgb/limits";
import { bundlePredatesTwoProcessors, bundleProcessorAdvice } from "@bottleship/repack/processor-advice";
import { FileSource } from "./file-source";

async function ask<T>(bundle: string, question: (archive: ZipArchive) => Promise<T>): Promise<T> {
    const file = new FileSource(bundle);
    try {
        const archive = new ZipArchive({ size: file.size, readRange: async (start, end) => file.readRangeSync(start, end) }, WGB_ZIP_OPTIONS);
        await archive.init();
        return await question(archive);
    } finally {
        file.close();
    }
}

/** How many processors the game gets on a large host if its bundle asks for nothing. */
export async function usualProcessors(bundle: string): Promise<1 | 2> {
    return await ask(bundle, bundlePredatesTwoProcessors) ? 1 : 2;
}

/** Prints what the files of this bundle say about a second guest processor, and how to compare. */
export async function printProcessorAdvice(bundle: string): Promise<void> {
    const { text } = await ask(bundle, bundleProcessorAdvice);
    console.log(`  processors: ${text}`);
    console.log(`              bun tools/harness.ts processors "${bundle}"`);
}
