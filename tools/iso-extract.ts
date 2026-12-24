#!/usr/bin/env bun
/**
 * iso-extract: Write the files of a disc image (ISO9660 or UDF) to a directory.
 *
 * For an installer whose volumes are too large to hold in memory: extract them here, then run
 * the installer's own reader (unshield-extract, cab-extract, msi-extract) on the result.
 *
 * Usage:
 *   bun tools/iso-extract.ts <image.iso> <out-dir> [--filter <prefix>]... [--list]
 *
 *   --filter <prefix>  only paths that start with this (repeatable, ignores case)
 *   --list             print the paths and sizes; do not extract
 */
import { closeSync, mkdirSync, openSync, writeSync } from "fs";
import { dirname } from "path";
import { IsoImage, readDisc } from "@bottleship/formats/iso";
import { resolveArchiveExtractPath } from "./internal/archive-extract-path";
import { FileSource } from "./internal/file-source";

const argv = process.argv.slice(2);
const filters: string[] = [];
const positional: string[] = [];
let list = false;
for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--filter" && argv[i + 1]) filters.push(argv[++i]!.replace(/\\/g, "/").toLowerCase());
    else if (argv[i] === "--list") list = true;
    else positional.push(argv[i]!);
}
const [input, outDir] = positional;
if (!input || (!outDir && !list)) {
    console.error("Usage: bun tools/iso-extract.ts <image.iso> <out-dir> [--filter <prefix>]... [--list]");
    process.exit(1);
}

const image = IsoImage.mount(new FileSource(input));
const disc = readDisc(image);
const files = disc.files.filter(f => !filters.length || filters.some(p => f.path.toLowerCase().startsWith(p)));
console.log(`"${disc.volumeLabel}": ${files.length} of ${disc.files.length} files`);
if (files.length === 0) process.exit(1);

for (const file of files) {
    console.log(`${String(file.size).padStart(12)}  ${file.path}`);
    if (list) continue;
    const dest = resolveArchiveExtractPath(outDir!, file.path);
    mkdirSync(dirname(dest), { recursive: true });
    const out = openSync(dest, "w");
    let written = 0;
    image.readFileChunked(file, chunk => {
        for (let at = 0; at < chunk.length;) at += writeSync(out, chunk, at, chunk.length - at);
        written += chunk.length;
    });
    closeSync(out);
    if (written !== file.size) throw new Error(`${file.path}: wrote ${written} of ${file.size} bytes, the image is cut short`);
}
