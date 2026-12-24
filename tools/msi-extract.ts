#!/usr/bin/env bun
/**
 * Read an MSI installed tree using our CFB/MSI/CAB readers; no installer execution.
 *
 * Usage: bun tools/msi-extract.ts <installer.msi|setup.exe> <output-dir> [options]
 *
 *   --root <key>           Directory key to extract beneath (default INSTALLDIR)
 *   --drive                Extract the whole C: drive instead: Program Files, Windows/System32, ...
 *                          For a runtime a game needs installed (PhysX, a codec), whose tree
 *                          merges into the game directory of a bundle
 *   --filter <prefix>      Only installed paths that start with this (repeatable, ignores case)
 *   --registry <out.reg>   Also write the Registry table, for make-wgb --reg-import
 *   --list                 Print the files; extract nothing
 *   --allow-hash-mismatch  Keep a file whose MSI hash is stale, and report it
 *
 * An .exe is searched for the MSI it carries.
 */
import {readFileSync, writeFileSync, mkdirSync, existsSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {inflateRawSync} from 'node:zlib';
import {MSI_DRIVE, MsiDatabase, msiFilePaths, msiRegistry} from '@bottleship/formats/msi';
import {formatRegFile} from '@bottleship/formats/reg';
import {extractMsiPayload} from '@bottleship/repack/msi-extract';
import {resolveArchiveExtractPath} from './internal/archive-extract-path';

const CFB_SIGNATURE = Buffer.from('d0cf11e0a1b11ae1', 'hex');

const positional: string[] = [], filters: string[] = [];
let root: string | undefined, registry: string | undefined;
let drive = false, list = false, allowHashMismatch = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
    const value = () => {const next = args[++i]; if (!next) throw new Error(`${args[i - 1]} requires a value`); return next;};
    if (args[i] === '--root') root = value();
    else if (args[i] === '--filter') filters.push(value().replace(/\\/g, '/').toLowerCase());
    else if (args[i] === '--registry') registry = value();
    else if (args[i] === '--drive') drive = true;
    else if (args[i] === '--list') list = true;
    else if (args[i] === '--allow-hash-mismatch') allowHashMismatch = true;
    else if (args[i]!.startsWith('--')) throw new Error(`Unknown option ${args[i]}`);
    else positional.push(args[i]!);
}
const [input, output] = positional;
if (!input || !output) {
    console.error('Usage: bun tools/msi-extract.ts <installer.msi|setup.exe> <output-dir> [--root INSTALLDIR | --drive] [--filter <prefix>]... [--registry <out.reg>] [--list] [--allow-hash-mismatch]'); process.exit(1);
}
if (drive && root) throw new Error('--drive and --root exclude each other');

/** The input itself, or the first MSI inside it (a setup.exe carries one after its stub). */
function findMsi(bytes: Buffer): {msi: Uint8Array; db: MsiDatabase} {
    let failure: unknown = new Error('no MSI database in the file');
    for (let at = bytes.indexOf(CFB_SIGNATURE); at >= 0; at = bytes.indexOf(CFB_SIGNATURE, at + 1)) {
        const msi = bytes.subarray(at);
        try {return {msi, db: new MsiDatabase(msi)};} catch (e) {failure = e;}
    }
    throw failure;
}

const {msi, db} = findMsi(readFileSync(input));
const installDirectory = drive ? MSI_DRIVE : root ?? 'INSTALLDIR';
const include = (path: string) => !filters.length || filters.some(prefix => path.toLowerCase().startsWith(prefix));
if (list) {
    for (const file of msiFilePaths(db, installDirectory)) if (include(file.path)) console.log(`${file.size}\t${file.path}\t${file.key}`);
} else {
    const base = dirname(resolve(input));
    const files = await extractMsiPayload(msi, name => {
        const path = resolveArchiveExtractPath(base, name);
        return existsSync(path) ? readFileSync(path) : null;
    }, {installDirectory, include, inflateBlock: (chunk, dictionary) => inflateRawSync(chunk, {dictionary}),
        onHashMismatch: allowHashMismatch
            ? (path, expected, actual) => console.warn(`MSI hash mismatch: ${path} expected=${expected} actual=${actual}; keeping source bytes`)
            : undefined,
    });
    let size = 0;
    for (const [name, bytes] of files) {
        const path = resolveArchiveExtractPath(output, name); mkdirSync(dirname(path), {recursive: true}); writeFileSync(path, bytes); size += bytes.length;
    }
    console.log(`Extracted ${files.size} files, ${size} bytes into ${output}`);
}
if (registry) {
    const seeds = msiRegistry(db);
    writeFileSync(registry, formatRegFile(seeds));
    console.log(`Wrote ${seeds.length} registry keys to ${registry}`);
}