#!/usr/bin/env bun
/**
 * rar-extract: List or extract a RAR4/RAR5 archive using our own reader
 * (`packages/formats/src/rar/`). RAR5 supports stored entries; RAR4/SFX also supports
 * RAR 2.9 LZ/PPMd, solid groups, Unicode names and standard filters. --rar50 enables
 * independent RAR5 LZ files (codec version 0, with CRC). Unsupported coding is refused.
 *
 * Multi-volume sets (`name.part1.rar`, `name-1.bin` and so on, or `name.rar` with `name.r00`)
 * are followed from the first volume, which is the one to name.
 *
 * Usage:
 *   bun tools/rar-extract.ts <archive.rar> <out-dir> [--list] [--verbose] [--quiet] [--no-verify]
 */
import { openSync, writeSync, closeSync, mkdirSync, existsSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { tryResolveArchiveExtractPath } from "./internal/archive-extract-path";
import { parseRar, assertExtractable, joinVolumes, volumeName, RarError, type RarEntry, findRar4, parseRar4, rar4Files, extractRar4ToSink } from "@bottleship/formats/rar";
import { Crc32, UnpackDecoder, type RandomAccessSource } from "@bottleship/formats/unpack";
import { FileSource } from "./internal/file-source";
import { fileSink } from "./internal/file-sink";
import { decodeRar50 } from "../packages/formats/src/rar/lz50";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const positional = args.filter((a) => !a.startsWith("--"));
if (positional.length < 1) {
    console.error("Usage: bun tools/rar-extract.ts <archive.rar> <out-dir> [--list] [--quiet] [--no-verify]");
    process.exit(1);
}
const [archivePath, outDirArg] = positional as [string, string | undefined];
const listOnly = flags.has("--list");
const quiet = flags.has("--quiet");
const verify = !flags.has("--no-verify");
const rar50 = flags.has("--rar50");
if (!listOnly && !outDirArg) {
    console.error("An output directory is required unless --list is given.");
    process.exit(1);
}
const outDir = outDirArg ? resolve(outDirArg) : "";

const firstSource = new FileSource(archivePath);
const rar4Offset = findRar4(firstSource.readRangeSync(0, Math.min(firstSource.size, 1 << 20)));
if (rar4Offset !== null) {
    try {
        const files = rar4Files(openVolumes(source => parseRar4(source, source === firstSource ? rar4Offset : 0)));
        if (listOnly) {
            for (const e of files) {
                const coding = flags.has('--verbose') ? `\tv=${e.version} method=0x${e.method.toString(16)} flags=0x${e.flags.toString(16)}` : '';
                console.log(`${e.isDirectory ? '<DIR>' : e.unpackedSize}\t${e.name}${coding}`);
            }
        } else {
            const codec = new UnpackDecoder();
            await codec.init(await Bun.file(new URL('../public/unpack-streaming.wasm', import.meta.url)).arrayBuffer());
            for (const file of files) if (file.isDirectory) mkdirSync(safeJoin(outDir, file.name), { recursive: true });
            extractRar4ToSink(files, file => {
                if (!quiet) console.log(`  ${file.name}  ${human(file.unpackedSize)}`);
                return fileSink(safeJoin(outDir, file.name));
            }, () => codec.createRarPpmSession());
            console.log(`Extracted ${files.length} RAR4 entries with CRC verification to ${outDir}`);
        }
    } catch (err) {
        fail(err);
    }
    process.exit(0);
}

const CHUNK = 8 << 20;

function human(n: number): string {
    const units = ["B", "KiB", "MiB", "GiB"];
    let v = n, u = 0;
    while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
    return `${v.toFixed(u === 0 ? 0 : 1)} ${units[u]}`;
}

/** Every volume of the set, in order, starting from the given file. */
function openVolumes<T extends { moreVolumes: boolean }>(parse: (source: RandomAccessSource) => T): T[] {
    const volumes = [parse(firstSource)];
    while (volumes.at(-1)!.moreVolumes) {
        const next = volumeName(archivePath, volumes.length);
        if (!next) throw new RarError(`the archive goes on in another volume, and "${archivePath}" does not tell its name`);
        if (!existsSync(next)) throw new RarError(`missing volume "${next}"`);
        volumes.push(parse(new FileSource(next)));
    }
    return volumes;
}

interface Job {
    name: string;
    isDirectory: boolean;
    unpackedSize: number;
    crc32: number | null;
    dictionary: number | null;
    /** Why extraction would refuse this entry, for `--list`. null = extractable. */
    why: string | null;
    packed: RandomAccessSource;
}

const jobs: Job[] = [];
let volumeCount = 0;
try {
    const volumes = openVolumes(source => {
        const archive = parseRar(source);
        return { ...archive, entries: archive.entries.filter(entry => !entry.service) };
    });
    volumeCount = volumes.length;
    // Every part is checked, continuation included: a set can turn compressed or encrypted
    // at the volume boundary, and only the last part would be seen otherwise.
    if (!listOnly) for (const volume of volumes) volume.entries.forEach(assertExtractableOrExit);
    for (const entry of joinVolumes(volumes)) {
        jobs.push({
            name: entry.name,
            isDirectory: entry.isDirectory,
            unpackedSize: entry.unpackedSize,
            crc32: entry.crc32,
            dictionary: entry.method !== 0 ? 2 ** (17 + (((entry.compressionInfo ?? 0) >>> 10) & 15)) : null,
            why: whyNotExtractable(entry),
            packed: entry.packed,
        });
    }
} catch (err) {
    fail(err);
}

function assertJobExtractable(entry: RarEntry): void {
    if (!rar50 || entry.method === 0) return assertExtractable(entry);
    assertExtractable({ ...entry, method: 0 });
    if (entry.method > 5 || entry.compressionInfo === undefined || (entry.compressionInfo & 63) !== 0 ||
        entry.splitBefore || entry.splitAfter || entry.crc32 === null) {
        throw new RarError(`"${entry.name}": unsupported RAR5 LZ entry (compression info ${entry.compressionInfo}, method ${entry.method})`);
    }
    if (Math.max(entry.packedSize, entry.unpackedSize) > 512 * 1024 * 1024) {
        throw new RarError(`"${entry.name}": RAR5 LZ entry exceeds 512 MiB`);
    }
}

/** The reason this entry cannot be extracted, or null. Same authority as the refusal. */
function whyNotExtractable(entry: RarEntry): string | null {
    if (entry.isDirectory) return null;
    try {
        assertJobExtractable(entry);
        return null;
    } catch (err) {
        return err instanceof RarError ? err.message : String(err);
    }
}

function assertExtractableOrExit(entry: RarEntry): void {
    if (entry.isDirectory) return;
    try {
        assertJobExtractable(entry);
    } catch (err) {
        fail(err);
    }
}

/** Every failure leaves by this door: one message shape, one exit code, no stack dump. */
function fail(err: unknown): never {
    console.error(err instanceof RarError ? `rar: ${err.message}` : `rar: ${err}`);
    process.exit(1);
}

if (listOnly) {
    let refused = 0;
    for (const job of jobs) {
        const size = job.isDirectory ? "  <DIR>" : String(job.unpackedSize).padStart(12);
        // A listing that hides the refusal invites "it listed fine, why won't it extract".
        if (job.why) refused++;
        console.log(`${size}  ${job.name}${job.why ? `   [NOT EXTRACTABLE: ${job.why}]` : ""}`);
    }
    console.log(`--- ${jobs.length} entries across ${volumeCount} volume(s)`
        + (refused ? `, ${refused} NOT extractable` : ""));
    process.exit(0);
}

/** Reject an entry name that would escape the output directory (`..`, absolute, drive). */
function safeJoin(base: string, name: string): string {
    const resolved = tryResolveArchiveExtractPath(base, name);
    if (!resolved.ok) throw new RarError(`entry "${name}" escapes the output directory (${resolved.reason})`);
    return resolved.path;
}

mkdirSync(outDir, { recursive: true });
let written = 0;

for (const job of jobs) {
    let target: string;
    try {
        target = safeJoin(outDir, job.name);
    } catch (err) {
        fail(err);
    }
    if (job.isDirectory) {
        mkdirSync(target, { recursive: true });
        continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    const crc = new Crc32();
    if (job.dictionary !== null) {
        try {
            const packed = job.packed.readRangeSync(0, job.packed.size);
            if (packed.length !== job.packed.size) throw new Error("archive ended early");
            const bytes = decodeRar50(packed, job.unpackedSize, job.dictionary);
            crc.update(bytes);
            if (crc.finalize() !== job.crc32) throw new Error("CRC32 mismatch");
            writeFileSync(target, bytes, { flag: "wx" });
            written++;
            if (!quiet) console.log(`  ${job.name}  ${human(bytes.length)}  crc ok`);
        } catch (error) {
            fail(new RarError(`"${job.name}": ${error}`));
        }
        continue;
    }
    const fd = openSync(target, rar50 ? "wx" : "w");
    let done = 0;
    let ended: unknown = null;
    try {
        while (done < job.packed.size) {
            const chunk = job.packed.readRangeSync(done, done + CHUNK);
            if (chunk.length === 0) { ended = new RarError(`"${job.name}": archive ended early`); break; }
            writeSync(fd, chunk, 0, chunk.length);
            if (verify) crc.update(chunk);
            done += chunk.length;
            if (!quiet && job.unpackedSize > CHUNK) {
                process.stdout.write(`\r  ${job.name}  ${human(done)} / ${human(job.unpackedSize)}   `);
            }
        }
    } finally {
        closeSync(fd);
    }
    if (!quiet && job.unpackedSize > CHUNK) process.stdout.write("\r");
    if (ended) fail(ended);
    if (done !== job.unpackedSize) {
        console.error(`\nrar: "${job.name}" wrote ${done} bytes, header says ${job.unpackedSize}`);
        process.exit(1);
    }
    if (verify && job.crc32 !== null && crc.finalize() !== job.crc32) {
        console.error(`\nrar: "${job.name}" CRC32 mismatch (archive damaged)`);
        process.exit(1);
    }
    written++;
    if (!quiet) console.log(`  ${job.name}  ${human(job.unpackedSize)}${verify && job.crc32 !== null ? "  crc ok" : ""}`);
}

console.log(`Extracted ${written} file(s) to ${outDir}`);
