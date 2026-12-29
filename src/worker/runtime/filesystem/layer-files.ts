/**
 * Layers in files of their own (docs/wgb-layers.md), beside the bundle they were added to:
 * bottleship/wgb-layers/<file name of the bundle>/<id>.wgbl. The page writes them and the worker reads them.
 */
import { WGB_ZIP_OPTIONS } from "@bottleship/formats/wgb/limits";
import { BlobSource, ZipArchive, type ZipSource } from "@bottleship/formats/zip";
import { getBottleshipRoot } from "./container-store";

const LAYERS_DIR = "wgb-layers", SUFFIX = ".wgbl";

async function layersDir(bundle: string, create = false): Promise<FileSystemDirectoryHandle | null> {
    try {
        const all = await (await getBottleshipRoot(create))?.getDirectoryHandle(LAYERS_DIR, { create });
        return await all?.getDirectoryHandle(bundle, { create }) ?? null;
    } catch (error) {
        if (create) throw error;
        return null;
    }
}

async function layerFiles(bundle: string): Promise<[id: string, FileSystemFileHandle][]> {
    const files: [string, FileSystemFileHandle][] = [], dir = await layersDir(bundle);
    if (dir) for await (const [name, handle] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
        if (handle.kind === "file" && name.endsWith(SUFFIX)) files.push([name.slice(0, -SUFFIX.length), handle as FileSystemFileHandle]);
    }
    return files.sort(([a], [b]) => a < b ? -1 : 1);
}

/** The archives of these layers by id, for readContentLayers. */
export async function openLayerFiles(
    bundle: string, open = async (file: FileSystemFileHandle): Promise<ZipSource> => new BlobSource(await file.getFile()),
): Promise<Map<string, ZipArchive>> {
    return new Map(await Promise.all((await layerFiles(bundle)).map(async ([id, file]): Promise<[string, ZipArchive]> =>
        [id, new ZipArchive(await open(file), WGB_ZIP_OPTIONS)])));
}

export async function getLayerFile(bundle: string, id: string): Promise<File> {
    const found = (await layerFiles(bundle)).find(([other]) => other === id);
    if (!found) throw new Error("the file is no longer there");
    return found[1].getFile();
}

export async function layerFilesSize(bundle: string): Promise<number> {
    const files = await Promise.all((await layerFiles(bundle)).map(([, file]) => file.getFile()));
    return files.reduce((sum, { size }) => sum + size, 0);
}

/** A layer that is there with this id stays as it is until `write` has written all of the new one. */
export async function writeLayerFile(bundle: string, id: string, write: (out: FileSystemWritableFileStream) => Promise<unknown>): Promise<void> {
    const dir = (await layersDir(bundle, true))!, file = await dir.getFileHandle(id + SUFFIX, { create: true });
    let out: FileSystemWritableFileStream | undefined;
    try {
        out = await file.createWritable();
        await write(out);
        await out.close();
    } catch (error) {
        await out?.abort().catch(() => {});
        if (!(await file.getFile()).size) await dir.removeEntry(file.name);
        const { name } = error as DOMException;
        if (name === "QuotaExceededError") throw new Error("Browser storage is full. Free cached files in Settings → Storage and try again.");
        if (name === "NoModificationAllowedError") throw new Error("The game is running. Close it and try again.");
        throw error;
    }
}

/** Without an id all of them, when their bundle goes. */
export async function removeLayerFiles(bundle: string, id?: string): Promise<void> {
    try {
        if (id !== undefined) await (await layersDir(bundle))?.removeEntry(id + SUFFIX);
        else await (await (await getBottleshipRoot(false))?.getDirectoryHandle(LAYERS_DIR))?.removeEntry(bundle, { recursive: true });
    } catch (error) {
        const { name } = error as DOMException;
        if (name === "NoModificationAllowedError") throw new Error("The game is running. Close it and try again.");
        if (name !== "NotFoundError") throw error;
    }
}
