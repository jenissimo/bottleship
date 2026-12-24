/** Reading a mounted disc without caring which filesystem it carries. */

import { type IsoFilesystem, parseIso9660 } from "./iso9660";
import type { IsoImage } from "./sector-source";
import { parseUdf } from "./udf";

/** Walk the disc's filesystem: ISO9660 when it has one, else UDF. */
export function readDisc(image: IsoImage): IsoFilesystem {
    const id = new TextDecoder("latin1").decode(image.readBlock(16).subarray(1, 6));
    return id === "CD001" ? parseIso9660(image) : parseUdf(image);
}

/**
 * Convenience: read every file of a disc into memory as a path → bytes map. For large discs
 * prefer streaming each entry via `IsoImage.readFileChunked`.
 */
export function extractIsoToMap(image: IsoImage): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>();
    for (const f of readDisc(image).files) out.set(f.path, image.readFile(f));
    return out;
}