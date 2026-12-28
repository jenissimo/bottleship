import { ZipArchive } from "@bottleship/formats/zip";
import { WGB_ZIP_OPTIONS } from "@bottleship/formats/wgb/limits";
import { bundleProcessorAdvice } from "@bottleship/repack/processor-advice";
import { FileSource } from "./file-source";

/** Prints what the files of this bundle say about a second guest processor, and how to compare. */
export async function printProcessorAdvice(bundle: string): Promise<void> {
    const file = new FileSource(bundle);
    const archive = new ZipArchive({ size: file.size, readRange: async (start, end) => file.readRangeSync(start, end) }, WGB_ZIP_OPTIONS);
    await archive.init();
    const { text } = await bundleProcessorAdvice(archive);
    console.log(`  processors: ${text}`);
    console.log(`              bun tools/harness.ts processors "${bundle}"`);
}
