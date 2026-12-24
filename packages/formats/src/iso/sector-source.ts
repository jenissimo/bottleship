/**
 * CD/DVD image sector addressing.
 *
 * A disc image stores 2048-byte logical blocks, but the on-disk sector size and
 * the byte offset of the user-data field within each raw sector depend on the
 * track mode the image was dumped in:
 *
 *   plain ISO (MODE1/2048)   rawSectorSize 2048   userOffset  0   (clean .iso)
 *   MODE1/2352               rawSectorSize 2352   userOffset 16   (raw .bin, 12 sync + 4 header)
 *   MODE2/2352 Form1         rawSectorSize 2352   userOffset 24   (12 sync + 4 header + 8 subheader)
 *   MODE2/2336               rawSectorSize 2336   userOffset  8   (8 subheader)
 *
 * `IsoImage` hides that: callers address the filesystem in logical 2048-byte
 * blocks (LBA) and we map each one back to its raw byte range. ISO9660 always
 * places the first volume descriptor at logical sector 16.
 */

import type { RandomAccessSource } from "../unpack/source";

/** Bytes per logical block in an ISO9660 filesystem. */
export const LOGICAL_BLOCK_SIZE = 2048;

/** Logical sector number of the first volume descriptor (System Area is 16 sectors). */
export const FIRST_VD_LBA = 16;

/** Identifiers that open the descriptors at sector 16: ISO9660, and UDF without ISO9660. */
const ISO9660_MAGIC = "CD001";
const UDF_MAGIC = "BEA01";

export interface SectorLayout {
    /** Bytes per raw sector on the image. */
    rawSectorSize: number;
    /** Byte offset of the 2048-byte user-data field within a raw sector. */
    userOffset: number;
    /** Human-readable description for logging. */
    label: string;
}

export const LAYOUT_ISO: SectorLayout = { rawSectorSize: 2048, userOffset: 0, label: "MODE1/2048 (plain ISO)" };
export const LAYOUT_MODE1_2352: SectorLayout = { rawSectorSize: 2352, userOffset: 16, label: "MODE1/2352 (raw)" };
export const LAYOUT_MODE2_2352: SectorLayout = { rawSectorSize: 2352, userOffset: 24, label: "MODE2/2352 Form1 (raw)" };
export const LAYOUT_MODE2_2336: SectorLayout = { rawSectorSize: 2336, userOffset: 8, label: "MODE2/2336" };

// Probed in order; the first whose VD slot carries a known identifier wins.
const CANDIDATE_LAYOUTS: SectorLayout[] = [
    LAYOUT_ISO,
    LAYOUT_MODE1_2352,
    LAYOUT_MODE2_2352,
    LAYOUT_MODE2_2336,
];

/** A descriptor starts with a 1-byte type, then a 5-byte identifier. */
function descriptorIdAt(source: RandomAccessSource, byteOffset: number): string {
    return new TextDecoder("latin1").decode(source.readRangeSync(byteOffset + 1, byteOffset + 6));
}

/**
 * Detect the sector layout of a disc image by locating an ISO9660 or UDF identifier at the
 * first-volume-descriptor sector under each candidate framing. Returns null when the image
 * has neither filesystem (e.g. a pure audio disc).
 */
export function detectSectorLayout(source: RandomAccessSource): SectorLayout | null {
    for (const layout of CANDIDATE_LAYOUTS) {
        const vdByteOffset = FIRST_VD_LBA * layout.rawSectorSize + layout.userOffset;
        if (vdByteOffset + LOGICAL_BLOCK_SIZE > source.size) continue;
        const id = descriptorIdAt(source, vdByteOffset);
        if (id === ISO9660_MAGIC || id === UDF_MAGIC) return layout;
    }
    return null;
}

/** A run of a file's bytes: `offset` bytes into block `lba`, or zeros when never recorded. */
export interface DiscExtent {
    lba: number;
    offset: number;
    length: number;
    recorded: boolean;
}

/** What it takes to read one file: a single run of blocks, or `extents` when it is not one. */
export interface DiscFile {
    lba: number;
    size: number;
    extents?: DiscExtent[];
}

/**
 * A mounted disc image: maps logical block addresses to raw byte ranges through
 * its detected (or supplied) sector layout.
 */
export class IsoImage {
    readonly layout: SectorLayout;
    private readonly source: RandomAccessSource;
    /** Byte offset within the source where the data track begins (0 for plain images). */
    private readonly trackBaseByte: number;

    constructor(source: RandomAccessSource, layout: SectorLayout, trackBaseByte = 0) {
        this.source = source;
        this.layout = layout;
        this.trackBaseByte = trackBaseByte;
    }

    /** Mount, auto-detecting the sector layout. Throws when the image is neither ISO9660 nor UDF. */
    static mount(source: RandomAccessSource): IsoImage {
        const layout = detectSectorLayout(source);
        if (!layout) {
            throw new Error("not an ISO9660 or UDF image (no volume descriptor at sector 16)");
        }
        return new IsoImage(source, layout);
    }

    /** Whole sectors in the image. */
    get sectorCount(): number {
        return Math.floor((this.source.size - this.trackBaseByte) / this.layout.rawSectorSize);
    }

    private byteOffsetOfSector(lba: number): number {
        return this.trackBaseByte + lba * this.layout.rawSectorSize + this.layout.userOffset;
    }

    /** Read `count` logical 2048-byte blocks starting at `lba` into one contiguous buffer. */
    readBlocks(lba: number, count: number): Uint8Array {
        if (this.layout.rawSectorSize === LOGICAL_BLOCK_SIZE && this.layout.userOffset === 0 && this.trackBaseByte === 0) {
            // Plain ISO: user data is contiguous, read the whole span at once.
            const start = lba * LOGICAL_BLOCK_SIZE;
            return this.source.readRangeSync(start, start + count * LOGICAL_BLOCK_SIZE);
        }
        // Raw image: gather the user-data window out of each padded sector.
        const out = new Uint8Array(count * LOGICAL_BLOCK_SIZE);
        for (let i = 0; i < count; i++) {
            const off = this.byteOffsetOfSector(lba + i);
            const chunk = this.source.readRangeSync(off, off + LOGICAL_BLOCK_SIZE);
            out.set(chunk.subarray(0, LOGICAL_BLOCK_SIZE), i * LOGICAL_BLOCK_SIZE);
        }
        return out;
    }

    /** Read one logical block. */
    readBlock(lba: number): Uint8Array {
        return this.readBlocks(lba, 1);
    }

    /**
     * Read a file's extent (`size` bytes starting at `lba`) into one buffer.
     * Prefer `readExtentChunked` for large extents to keep memory bounded.
     */
    readExtent(lba: number, size: number): Uint8Array {
        const blocks = Math.ceil(size / LOGICAL_BLOCK_SIZE);
        const data = this.readBlocks(lba, blocks);
        return data.length === size ? data : data.subarray(0, size);
    }

    /**
     * Stream a file's extent to `onChunk` in slices of at most `chunkBlocks`
     * logical blocks (default 4096 = 8 MiB). The last chunk is trimmed to `size`.
     */
    readExtentChunked(
        lba: number,
        size: number,
        onChunk: (chunk: Uint8Array) => void,
        chunkBlocks = 4096,
    ): void {
        const totalBlocks = Math.ceil(size / LOGICAL_BLOCK_SIZE);
        let remaining = size;
        for (let block = 0; block < totalBlocks; block += chunkBlocks) {
            const blocks = Math.min(chunkBlocks, totalBlocks - block);
            const buf = this.readBlocks(lba + block, blocks);
            const take = Math.min(remaining, buf.length);
            onChunk(take === buf.length ? buf : buf.subarray(0, take));
            remaining -= take;
        }
    }

    /** Read a file, or its first `limit` bytes, into one buffer. */
    readFile(file: DiscFile, limit = file.size): Uint8Array {
        if (!file.extents) return this.readExtent(file.lba, Math.min(limit, file.size));
        const out = new Uint8Array(Math.min(limit, file.size));
        let at = 0;
        for (const e of file.extents) {
            if (at >= out.length) break;
            const length = Math.min(e.length, out.length - at);
            if (e.recorded) out.set(this.readExtent(e.lba, e.offset + length).subarray(e.offset), at);
            at += length;
        }
        return out;
    }

    /** Stream a file to `onChunk`, keeping memory bounded as `readExtentChunked` does. */
    readFileChunked(file: DiscFile, onChunk: (chunk: Uint8Array) => void, chunkBlocks = 4096): void {
        if (!file.extents) return this.readExtentChunked(file.lba, file.size, onChunk, chunkBlocks);
        for (const e of file.extents) {
            if (e.recorded && e.offset === 0) { this.readExtentChunked(e.lba, e.length, onChunk, chunkBlocks); continue; }
            if (e.recorded) { onChunk(this.readExtent(e.lba, e.offset + e.length).subarray(e.offset)); continue; }
            for (let left = e.length; left > 0;) {
                const take = Math.min(left, chunkBlocks * LOGICAL_BLOCK_SIZE);
                onChunk(new Uint8Array(take));
                left -= take;
            }
        }
    }
}