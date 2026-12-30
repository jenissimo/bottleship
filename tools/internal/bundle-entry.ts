import { ZipArchive } from "@bottleship/formats/zip";
import { WGB_ZIP_OPTIONS } from "@bottleship/formats/wgb/limits";
import { FileSource } from "./file-source";

/** Reads from a bundle on disk without loading it. */
export async function withBundle<T>(bundle: string, read: (archive: ZipArchive) => Promise<T>): Promise<T> {
    const file = new FileSource(bundle);
    try {
        const archive = new ZipArchive({ size: file.size, readRange: async (start, end) => file.readRangeSync(start, end) }, WGB_ZIP_OPTIONS);
        await archive.init();
        return await read(archive);
    } finally {
        file.close();
    }
}
