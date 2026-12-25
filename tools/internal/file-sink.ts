import { closeSync, mkdirSync, openSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtractSink } from "@bottleship/formats/unpack";

/** Writes one extracted file to a new path. A file that fails its checksum is deleted again. */
export function fileSink(target: string): ExtractSink {
    let fd: number;
    return {
        begin() {
            mkdirSync(dirname(target), { recursive: true });
            fd = openSync(target, "wx");
        },
        data(bytes) {
            for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at, bytes.length - at);
        },
        end(checksumOk) {
            closeSync(fd);
            if (!checksumOk) unlinkSync(target);
        },
    };
}
