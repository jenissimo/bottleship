/**
 * UDF volume + directory parsing (ECMA-167 with the OSTA UDF 1.02..2.01 profile).
 *
 * Many PC game DVDs carry UDF alone, with no ISO9660 tree beside it.
 *
 * The chain we follow:
 *   anchor (sector 256, or the last sectors) → volume descriptor sequence
 *     → partition descriptor (where the partition starts)
 *     → logical volume descriptor (partition maps, where the file set descriptor is)
 *   → file set descriptor → root directory ICB → file entries.
 * Everything below the volume descriptors is addressed as (partition reference, block).
 */

import type { IsoFileEntry, IsoFilesystem } from "./iso9660";
import { type DiscExtent, IsoImage, LOGICAL_BLOCK_SIZE } from "./sector-source";

const TAG_PRIMARY_VOLUME = 1;
const TAG_ANCHOR = 2;
const TAG_VOLUME_POINTER = 3;
const TAG_PARTITION = 5;
const TAG_LOGICAL_VOLUME = 6;
const TAG_TERMINATING = 8;
const TAG_FILE_SET = 256;
const TAG_FILE_IDENTIFIER = 257;
const TAG_ALLOCATION_EXTENT = 258;
const TAG_FILE_ENTRY = 261;
const TAG_EXTENDED_FILE_ENTRY = 266;

const FILE_TYPE_DIRECTORY = 4;
/** 0 = unspecified, 5 = byte-addressable, 249 = real-time (plain bytes to a reader). */
const FILE_TYPES_WITH_BYTES = new Set([0, 5, 249]);

const FID_DELETED = 0x04;
const FID_PARENT = 0x08;

const EXTENT_RECORDED = 0;
const EXTENT_CONTINUES = 3;

const MAX_DEPTH = 64;

interface Tagged { data: Uint8Array; view: DataView; }
interface LongAd { type: number; length: number; block: number; partition: number; }

class UdfVolume {
    volumeLabel = "";
    volumeName = "";
    /** Partition reference → absolute sector of the partition's first block. */
    private readonly partitionStart: number[] = [];
    private fileSet: LongAd | undefined;

    constructor(private readonly image: IsoImage) {
        this.readVolumeDescriptors(this.findAnchor(image.sectorCount));
    }

    private tagged(sector: number, bytes = LOGICAL_BLOCK_SIZE): Tagged | null {
        const data = this.image.readBlocks(sector, Math.ceil(bytes / LOGICAL_BLOCK_SIZE));
        return data.length >= bytes && tagIsValid(data, 0) ? { data, view: viewOf(data) } : null;
    }

    private findAnchor(sectorCount: number): DataView {
        for (const sector of [256, sectorCount - 1, sectorCount - 257, 512]) {
            if (sector < 0) continue;
            const d = this.tagged(sector);
            if (d && d.view.getUint16(0, true) === TAG_ANCHOR) return d.view;
        }
        throw new Error("UDF: no anchor volume descriptor");
    }

    private readVolumeDescriptors(anchor: DataView): void {
        const main = { length: anchor.getUint32(16, true), sector: anchor.getUint32(20, true) };
        const reserve = { length: anchor.getUint32(24, true), sector: anchor.getUint32(28, true) };
        for (const sequence of [main, reserve]) {
            if (this.readSequence(sequence.sector, sequence.length)) return;
        }
        throw new Error("UDF: neither volume descriptor sequence is complete");
    }

    private readSequence(sector: number, length: number): boolean {
        const newest = new Map<string, Tagged>();
        const keep = (key: string, d: Tagged) => {
            const old = newest.get(key);
            if (!old || d.view.getUint32(16, true) >= old.view.getUint32(16, true)) newest.set(key, d);
        };
        let end = sector + Math.ceil(length / LOGICAL_BLOCK_SIZE);
        for (let hops = 0; sector < end; sector++) {
            const d = this.tagged(sector);
            if (!d) break;
            const id = d.view.getUint16(0, true);
            if (id === TAG_TERMINATING) break;
            if (id === TAG_VOLUME_POINTER) {
                if (++hops > 16) throw new Error("UDF: volume descriptor sequence does not end");
                const next = d.view.getUint32(24, true);
                end = next + Math.ceil(d.view.getUint32(20, true) / LOGICAL_BLOCK_SIZE);
                sector = next - 1;
            }
            if (id === TAG_PRIMARY_VOLUME) keep("primary", d);
            if (id === TAG_LOGICAL_VOLUME) keep("logical", d);
            if (id === TAG_PARTITION) keep(`partition ${d.view.getUint16(22, true)}`, d);
        }

        const logical = newest.get("logical");
        if (!logical) return false;
        const blockSize = logical.view.getUint32(212, true);
        if (blockSize !== LOGICAL_BLOCK_SIZE) throw new Error(`UDF: logical block size ${blockSize} is not supported`);

        this.partitionStart.length = 0;
        const mapCount = logical.view.getUint32(268, true);
        for (let i = 0, at = 440; i < mapCount; i++) {
            const type = logical.data[at]!;
            if (type !== 1) {
                const id = new TextDecoder("latin1").decode(logical.data.subarray(at + 5, at + 28)).split("\0")[0];
                throw new Error(`UDF: partition map "${id || `type ${type}`}" is not supported`);
            }
            const partition = newest.get(`partition ${logical.view.getUint16(at + 4, true)}`);
            if (!partition) return false;
            this.partitionStart.push(partition.view.getUint32(188, true));
            at += logical.data[at + 1]!;
        }

        this.fileSet = longAd(logical.view, 248);
        this.volumeName = dstring(logical.data.subarray(84, 84 + 128));
        const primary = newest.get("primary");
        // Windows shows the primary descriptor's identifier as the drive label.
        this.volumeLabel = primary ? dstring(primary.data.subarray(24, 24 + 32)) : this.volumeName;
        return true;
    }

    private sectorOf(ad: { block: number; partition: number }): number {
        const start = this.partitionStart[ad.partition];
        if (start === undefined) throw new Error(`UDF: partition reference ${ad.partition} does not exist`);
        return start + ad.block;
    }

    rootIcb(): LongAd {
        const d = this.fileSet && this.tagged(this.sectorOf(this.fileSet));
        if (!d || d.view.getUint16(0, true) !== TAG_FILE_SET) throw new Error("UDF: no file set descriptor");
        return longAd(d.view, 400);
    }

    readFileEntry(icb: LongAd, path: string): { type: number; size: number; extents: DiscExtent[] } {
        const sector = this.sectorOf(icb);
        const d = this.tagged(sector);
        const id = d?.view.getUint16(0, true);
        if (!d || (id !== TAG_FILE_ENTRY && id !== TAG_EXTENDED_FILE_ENTRY)) {
            throw new Error(`UDF: no file entry for ${path || "the root directory"} at sector ${sector}`);
        }
        const size = d.view.getUint32(60, true) * 0x1_0000_0000 + d.view.getUint32(56, true);
        const head = id === TAG_FILE_ENTRY ? 176 : 216;
        const adsAt = head + d.view.getUint32(head - 8, true);
        const adsLength = d.view.getUint32(head - 4, true);
        const adType = d.view.getUint16(34, true) & 7;
        const type = d.data[27]!;

        if (adType === 3) {
            return { type, size, extents: size ? [{ lba: sector, offset: adsAt, length: size, recorded: true }] : [] };
        }
        if (adType > 1) throw new Error(`UDF: extended allocation descriptors are not supported: ${path}`);

        const extents: DiscExtent[] = [];
        let left = size;
        let ads = { view: d.view, at: adsAt, end: adsAt + adsLength };
        for (let hops = 0; left > 0 && ads.at < ads.end;) {
            const ad = adType === 0 ? shortAd(ads.view, ads.at, icb.partition) : longAd(ads.view, ads.at);
            ads.at += adType === 0 ? 8 : 16;
            if (ad.length === 0) break;
            if (ad.type === EXTENT_CONTINUES) {
                const more = this.tagged(this.sectorOf(ad));
                if (!more || more.view.getUint16(0, true) !== TAG_ALLOCATION_EXTENT || ++hops > 65536) {
                    throw new Error(`UDF: broken allocation chain: ${path}`);
                }
                ads = { view: more.view, at: 24, end: 24 + more.view.getUint32(20, true) };
                continue;
            }
            const length = Math.min(left, ad.length);
            left -= length;
            const recorded = ad.type === EXTENT_RECORDED;
            const lba = recorded ? this.sectorOf(ad) : 0;
            const last = extents[extents.length - 1];
            if (last && recorded && last.recorded && last.length % LOGICAL_BLOCK_SIZE === 0
                && last.lba + last.length / LOGICAL_BLOCK_SIZE === lba) last.length += length;
            else extents.push({ lba, offset: 0, length, recorded });
        }
        if (left > 0) throw new Error(`UDF: ${left} of ${size} bytes have no extent: ${path}`);
        return { type, size, extents };
    }
}

function viewOf(data: Uint8Array): DataView {
    return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

/** A descriptor tag guards its own 16 bytes with a checksum in byte 4. */
function tagIsValid(data: Uint8Array, at: number): boolean {
    let sum = 0;
    for (let i = 0; i < 16; i++) if (i !== 4) sum += data[at + i]!;
    return (sum & 0xff) === data[at + 4] && (data[at] !== 0 || data[at + 1] !== 0);
}

/** The top two bits of an extent length are its type. */
function shortAd(view: DataView, at: number, partition: number): LongAd {
    const raw = view.getUint32(at, true);
    return { type: raw >>> 30, length: raw & 0x3fffffff, block: view.getUint32(at + 4, true), partition };
}

function longAd(view: DataView, at: number): LongAd {
    return { ...shortAd(view, at, 0), partition: view.getUint16(at + 8, true) };
}

/** OSTA compressed Unicode: the first byte says 8 or 16 bits per character. */
function decodeCs0(raw: Uint8Array): string {
    if (raw.length === 0) return "";
    const wide = raw[0] === 16 || raw[0] === 255;
    if (!wide && raw[0] !== 8 && raw[0] !== 254) throw new Error(`UDF: unknown name compression ${raw[0]}`);
    let out = "";
    for (let i = 1; i + (wide ? 1 : 0) < raw.length; i += wide ? 2 : 1) {
        out += String.fromCharCode(wide ? (raw[i]! << 8) | raw[i + 1]! : raw[i]!);
    }
    return out;
}

/** A fixed-size field whose last byte is the number of bytes used. */
function dstring(field: Uint8Array): string {
    const used = Math.min(field[field.length - 1]!, field.length - 1);
    return decodeCs0(field.subarray(0, used)).split("\0")[0]!.trimEnd();
}

/** Mount and walk a UDF volume, returning every file with its extents. */
export function parseUdf(image: IsoImage): IsoFilesystem {
    const volume = new UdfVolume(image);
    const files: IsoFileEntry[] = [];

    const visit = (icb: LongAd, prefix: string, depth: number): void => {
        if (depth > MAX_DEPTH) throw new Error("UDF: directory nesting too deep (cyclic image?)");
        const dir = volume.readFileEntry(icb, prefix);
        if (dir.type !== FILE_TYPE_DIRECTORY) throw new Error(`UDF: not a directory: ${prefix || "root"}`);
        const data = image.readFile({ lba: 0, size: dir.size, extents: dir.extents });
        const view = viewOf(data);
        for (let at = 0; at + 38 <= data.length;) {
            if (!tagIsValid(data, at) || view.getUint16(at, true) !== TAG_FILE_IDENTIFIER) {
                throw new Error(`UDF: damaged directory: ${prefix || "root"}`);
            }
            const flags = data[at + 18]!;
            const nameLength = data[at + 19]!;
            const nameAt = at + 38 + view.getUint16(at + 36, true);
            const child = longAd(view, at + 20);
            const name = data.subarray(nameAt, nameAt + nameLength);
            at = (nameAt + nameLength + 3) & ~3;
            if (flags & (FID_DELETED | FID_PARENT)) continue;

            const path = prefix ? `${prefix}/${decodeCs0(name)}` : decodeCs0(name);
            const entry = volume.readFileEntry(child, path);
            if (entry.type === FILE_TYPE_DIRECTORY) visit(child, path, depth + 1);
            else if (FILE_TYPES_WITH_BYTES.has(entry.type)) {
                const only = entry.extents.length === 1 ? entry.extents[0]! : undefined;
                const contiguous = entry.size === 0 || (only && only.recorded && only.offset === 0);
                files.push(contiguous
                    ? { path, lba: only?.lba ?? 0, size: entry.size }
                    : { path, lba: 0, size: entry.size, extents: entry.extents });
            }
        }
    };

    visit(volume.rootIcb(), "", 0);
    return { volumeName: volume.volumeName, volumeLabel: volume.volumeLabel, joliet: false, files };
}
