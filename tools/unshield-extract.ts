#!/usr/bin/env bun
/**
 * unshield-extract: Extract InstallShield Cabinet (ISc) version-5 AND version-6 cabinets.
 *
 * A self-contained TypeScript port of the file-reading core of `unshield`
 * (twogood/unshield) for IS5 (major_version 5) and IS6+ (major_version 6..13)
 * cabinets (signature "ISc(") — the format used by many 1998-2003 era Win32
 * game installers. Reads the <name>1.hdr header + <name>{1,2,...}.cab data
 * volumes, decompresses (per-chunk raw-deflate), de-obfuscates, follows
 * LINK_PREV dedup links (v6+), handles volume-split files, and validates each
 * file against its stored expanded size + MD5.
 *
 * The reader is the browser core (`packages/formats/src/installshield/index.ts`); this CLI
 * adds file access and sync zlib. Files are streamed to disk, so neither a volume nor a
 * file has to fit in memory.
 *
 * Usage:
 *   bun tools/unshield-extract.ts <data1.hdr> <out-dir> [--list] [--quiet]
 *
 *   <data1.hdr>   path to the cabinet header (the .hdr; .cab volumes sit beside it)
 *   <out-dir>     destination directory (created); files land under <dir-name>/<file-name>
 *   --list        only print the file table; do not extract
 *   --quiet       suppress per-file progress
 *   --ignore-obfuscation  explicitly recover plaintext payloads with a wrong flag
 *   --install-layout  place each file where setup would: under its FILE GROUP's
 *                 <TARGETDIR>-relative destination (All_Maps -> Maps\...), skipping
 *                 the installer's own support/runtime groups
 *
 * Not supported: encryption.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'fs';
import { createHash } from 'crypto';
import { inflateRawSync } from 'zlib';
import { dirname, join, basename } from 'path';
import { resolveArchiveExtractPath } from './internal/archive-extract-path';
import { FileSource } from './internal/file-source';
import {
  assignV5Volumes,
  parseInstallShieldHeader,
  fileRelPath,
  streamInstallShieldFile,
  FILE_SPLIT,
  FILE_OBFUSCATED,
  FILE_INVALID,
  LINK_PREV,
  type InstallShieldFile,
  type InstallShieldVolumes,
} from '@bottleship/formats/installshield/index.ts';

function parseArgs() {
  const a = process.argv.slice(2);
  if (a.length < 2) { console.error('Usage: bun tools/unshield-extract.ts <data1.hdr> <out-dir> [--list] [--quiet]'); process.exit(1); }
  return { hdrPath: a[0]!, outDir: a[1]!, list: a.includes('--list'), quiet: a.includes('--quiet'), ignoreObfuscation: a.includes('--ignore-obfuscation'), installLayout: a.includes('--install-layout') };
}

const { hdrPath, outDir, list, quiet, ignoreObfuscation, installLayout } = parseArgs();
const hdr = new Uint8Array(readFileSync(hdrPath));

let info;
try {
  info = parseInstallShieldHeader(hdr);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
const { major, dirs, files, groupDirByIndex } = info;

/** Where a file lands: its cabinet dir/name, or (--install-layout) under its group's
 *  destination; null = not installed by any game file group. */
function destRelPath(f: InstallShieldFile): string | null {
  if (!installLayout) return fileRelPath(f);
  const groupDir = groupDirByIndex.get(f.index);
  if (groupDir == null) return null;
  return groupDir ? `${groupDir}\\${fileRelPath(f)}` : fileRelPath(f);
}

/** Every volume beside the header. Read by range: a DVD set is several files of 2 GB each. */
function openVolumes(): InstallShieldVolumes {
  const stem = basename(hdrPath).replace(/1\.(?:hdr|cab)$/i, '');
  const volumes: InstallShieldVolumes = new Map();
  for (let vol = 1; ; vol++) {
    const path = join(dirname(hdrPath), `${stem}${vol}.cab`);
    if (!existsSync(path)) return volumes;
    volumes.set(vol, new FileSource(path));
  }
}

console.log(`ISc v${major}  dirs=${dirs.length}  files=${files.length}`);
console.log('directories:', JSON.stringify(dirs));

if (list) {
  const byVol: Record<number, number> = {}, byDir: Record<string, number> = {};
  let splits = 0, obf = 0, links = 0, invalid = 0, totalExp = 0;
  for (const f of files) {
    byVol[f.volume] = (byVol[f.volume] ?? 0) + 1;
    byDir[f.dir] = (byDir[f.dir] ?? 0) + 1;
    if (f.flags & FILE_SPLIT) splits++;
    if (f.flags & FILE_OBFUSCATED) obf++;
    if (f.linkFlags & LINK_PREV) links++;
    if ((f.flags & FILE_INVALID) || f.dataOffset === 0) invalid++; else totalExp += f.expanded;
  }
  console.log('by volume:', byVol, ' by dir:', byDir);
  console.log(`splits=${splits} obfuscated=${obf} links=${links} invalid/notInCab=${invalid} totalExpanded=${(totalExp/1048576).toFixed(1)}MB`);
  console.log('\nidx  vol off          flags exp        comp       dir/name');
  for (const f of files) {
    const tag = ((f.flags & FILE_INVALID) || f.dataOffset === 0) ? 'INVALID' : '';
    console.log(`${String(f.index).padStart(4)} ${f.volume}  0x${f.dataOffset.toString(16).padStart(9,'0')} ${f.flags.toString(2).padStart(4,'0')}  ${String(f.expanded).padStart(9)} ${String(f.compressed).padStart(9)}  ${fileRelPath(f)} ${tag}`);
  }
  process.exit(0);
}

// ---- extraction ----
const volumes = openVolumes();
assignV5Volumes(files, volumes, major);
const inflateRaw = (chunk: Uint8Array) => new Uint8Array(inflateRawSync(chunk));

let ok = 0, fail = 0, skipped = 0, md5fail = 0;
mkdirSync(outDir, { recursive: true });
for (const fd of files) {
  if ((fd.flags & FILE_INVALID) || fd.dataOffset === 0 || !fd.name) { skipped++; continue; }
  const rel = destRelPath(fd);
  if (rel == null) { skipped++; continue; }
  let dest: string | undefined;
  let out: number | undefined;
  try {
    dest = resolveArchiveExtractPath(outDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    const handle = out = openSync(dest, 'w');
    const md5 = createHash('md5');
    const length = await streamInstallShieldFile(fd, info, volumes, { inflateRaw, ignoreObfuscation, verifyMd5: false }, (piece) => {
      md5.update(piece);
      for (let at = 0; at < piece.length;) at += writeSync(handle, piece, at, piece.length - at);
    });
    closeSync(handle);
    out = undefined;
    if (length === null) { unlinkSync(dest); skipped++; continue; }
    if (fd.md5 && !md5.digest().equals(fd.md5)) { console.error(`MD5 FAIL ${fileRelPath(fd)}`); md5fail++; }
    ok++;
    if (!quiet && ok % 50 === 0) console.log(`  ...${ok} files`);
  } catch (e) {
    console.error(`FAIL ${fileRelPath(fd)}: ${(e as Error).message}`); fail++;
    if (out !== undefined) { closeSync(out); unlinkSync(dest!); }
  }
}
console.log(`\nDONE  extracted=${ok}  skipped=${skipped}  failed=${fail}  md5fail=${md5fail}`);
