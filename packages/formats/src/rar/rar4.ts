import type { ExtractSink, RandomAccessSource } from '../unpack/source';
import { Crc32 } from '../unpack/checksums';
import { BinaryReader, crc32, payloadPath } from '../installer/binary';
import { Rar29Decoder, type RarPpmSession } from './lz29';
import { decodeRar4Name } from './filename';
import { joinVolumes, type JoinedFile, type Volume, type VolumeEntry } from './volumes';

export interface Rar4Entry extends VolumeEntry { unpackedSize: number; crc32: number; version: number; method: number; flags: number; solid: boolean; isDirectory: boolean; }
/** One volume of an archive. Most archives have only one. */
export type Rar4Archive = Volume<Rar4Entry>;

export function findRar4(bytes: Uint8Array): number | null {
    for (let i = 0; i + 7 <= Math.min(bytes.length, 1 << 20); i++) {
        if (bytes[i] === 0x52 && bytes[i + 1] === 0x61 && bytes[i + 2] === 0x72 && bytes[i + 3] === 0x21 &&
            bytes[i + 4] === 0x1a && bytes[i + 5] === 7 && bytes[i + 6] === 0) return i;
    }
    return null;
}

export function parseRar4(source: RandomAccessSource, offset = 0): Rar4Archive {
    if (findRar4(source.readRangeSync(offset, offset + 7)) !== 0) throw new Error('Not a RAR4 archive');
    const entries: Rar4Entry[] = [];
    let pos = offset + 7, main = false, end = false, moreVolumes = false, volumeNumber: number | null = null;
    while (pos + 7 <= source.size) {
        const fixed = new BinaryReader(source.readRangeSync(pos, pos + 7), 'RAR4');
        const checksum = fixed.u16(), type = fixed.u8(), flags = fixed.u16(), size = fixed.u16();
        if (size < 7 || pos + size > source.size) throw new Error('RAR4: invalid header extent');
        const bytes = source.readRangeSync(pos, pos + size), r = new BinaryReader(bytes, 'RAR4');
        if ((crc32(bytes.subarray(2)) & 65535) !== checksum) throw new Error(`RAR4: header CRC mismatch at ${pos}`);
        r.pos = 7;
        let dataSize = (flags & 0x8000) ? r.u32() : 0;
        if (type === 0x73) {
            if (main) throw new Error('RAR4: duplicate main header');
            main = true;
            if (flags & 128) throw new Error('RAR4: encrypted headers are unsupported');
        } else if (type === 0x74) {
            if (!main) throw new Error('RAR4: file before main header');
            let unpackedSize = r.u32();
            const hostOS = r.u8(), checksum = r.u32(); r.skip(4);
            const version = r.u8(), method = r.u8(), nameSize = r.u16(), attributes = r.u32();
            if (flags & 256) { dataSize += r.u32() * 2 ** 32; unpackedSize += r.u32() * 2 ** 32; }
            r.check(r.pos, nameSize);
            const name = payloadPath(decodeRar4Name(bytes.subarray(r.pos, r.pos + nameSize), !!(flags & 512)));
            r.skip(nameSize);
            const isDirectory = (flags & 0xe0) === 0xe0 || (hostOS <= 2 && !!(attributes & 16));
            entries.push({
                name, dataOffset: pos + size, packedSize: dataSize, unpackedSize, crc32: checksum, version, method, flags,
                splitBefore: !!(flags & 1), splitAfter: !!(flags & 2), solid: !!(flags & 16), isDirectory,
            });
        } else if (type === 0x7b) {
            moreVolumes = !!(flags & 1);
            if (flags & 2) r.skip(4); // CRC of the volume
            if (flags & 8) volumeNumber = r.u16();
            end = true;
            break;
        }
        if (!Number.isSafeInteger(dataSize) || pos + size + dataSize > source.size) throw new Error(`RAR4: truncated data at ${pos}`);
        pos += size + dataSize;
    }
    if (!main || !end) throw new Error('RAR4: missing main/end header');
    return { source, entries, volumeNumber, moreVolumes };
}

export type Rar4File = JoinedFile<Rar4Entry>;

/** The files of an archive, given all its volumes. Refuses what cannot be extracted before anything is written. */
export function rar4Files(volumes: Rar4Archive[]): Rar4File[] {
    const files = joinVolumes(volumes), names = new Set<string>();
    let compressed = false;
    for (const e of files) {
        const key = e.name.toLowerCase();
        if (names.has(key)) throw new Error(`RAR4: duplicate destination ${e.name}`);
        names.add(key);
        if (e.flags & 4) throw new Error(`RAR4: encrypted file ${e.name}`);
        if (e.isDirectory) continue;
        if (!Number.isSafeInteger(e.unpackedSize)) throw new Error('RAR4: invalid output size');
        if (!e.solid) compressed = false;
        if (e.method === 0x30) {
            if (e.solid) throw new Error('RAR4: stored members in solid groups are unsupported');
            if (e.packedSize !== e.unpackedSize) throw new Error(`RAR4: size mismatch for ${e.name}`);
        } else if (e.method >= 0x31 && e.method <= 0x35 && e.version === 29) {
            if (e.solid && !compressed) throw new Error(`RAR4: solid file without preceding compressed member ${e.name}`);
            compressed = true;
        } else throw new Error(`RAR4: unsupported coding ${e.version}/${e.method} for ${e.name}`);
    }
    return files;
}

const CHUNK = 1 << 20;

/**
 * Extracts in archive order, piece by piece, so that the size of a file does not matter for
 * memory. `sinkFor` returns null for a file that is not wanted. A file is complete when its sink
 * gets `end(true)`; after `end(false)` the extraction throws.
 */
export function extractRar4ToSink(files: Rar4File[], sinkFor: (file: Rar4File) => ExtractSink | null, createPpmSession?: () => RarPpmSession): void {
    const decoder = new Rar29Decoder(createPpmSession);
    const members = files.filter(file => !file.isDirectory);
    try {
        members.forEach((file, i) => {
            const sink = sinkFor(file);
            // A file that is not wanted is still decoded when a solid one continues its history.
            if (!sink && !members[i + 1]?.solid) return;
            const crc = new Crc32();
            const write = (bytes: Uint8Array) => { crc.update(bytes); sink?.data(bytes); };
            let ok = false;
            sink?.begin(file.name, file.unpackedSize);
            try {
                if (file.method !== 0x30) decoder.decode(file.packed, file.unpackedSize, file.solid, write);
                else for (let at = 0; at < file.packedSize; at += CHUNK) write(file.packed.readRangeSync(at, at + CHUNK));
                ok = crc.finalize() === file.crc32;
            } finally { sink?.end(ok); }
            if (!ok) throw new Error(`RAR4: CRC mismatch for ${file.name}`);
        });
    } finally { decoder.close(); }
}

/** A larger file has to go through `extractRar4ToSink`. */
const IN_MEMORY_LIMIT = 512 * 1024 * 1024;

/** Collects the files of a one-volume archive in memory. The key of a directory ends with a slash. */
export function extractRar4(source: RandomAccessSource, offset = 0, createPpmSession?: () => RarPpmSession): Map<string, Uint8Array> {
    const files = rar4Files([parseRar4(source, offset)]);
    const large = files.find(file => file.unpackedSize > IN_MEMORY_LIMIT);
    if (large) throw new Error(`RAR4: ${large.name} is too large to extract in memory`);
    const out = new Map(files.map(file => file.isDirectory
        ? [`${file.name}/`, new Uint8Array(0)] : [file.name, new Uint8Array(file.unpackedSize)]));
    extractRar4ToSink(files, ({ name }) => {
        const bytes = out.get(name)!;
        let at = 0;
        return { begin() {}, data(chunk) { bytes.set(chunk, at); at += chunk.length; }, end() {} };
    }, createPpmSession);
    return out;
}
