import { asBlobPart } from "../dom-buffer";
import { inflateRawSync as inflateRawInto } from './inflate';
import { dosDateTimeToUnix } from './dos-time';
import { applyBlockIndex, decodeBlockIndex, WGB_BLOCK_INDEX_ENTRY } from './block-index';
import type { BlockIndexRow, ZipBlockMap } from './block-index';
import { inflateRawBlock } from './block-codec';
import { applyAudioIndex, decodeAudioIndex, audioHeadBytes, WGB_AUDIO_INDEX_ENTRY } from './audio-index';
import type { AudioIndexRow, ZipAudioMap } from './audio-index';
import { AudioMemberDecoder, planAudio, type AudioPlan } from './audio-member';
export { WGB_BLOCK_INDEX_ENTRY, WGB_BLOCK_INDEX_VERSION, encodeBlockIndex, decodeBlockIndex } from './block-index';
export type { ZipBlockMap, BlockIndexRow, WgbBlockIndexRef } from './block-index';
export { inflateRawBlock, deflateRawBlock, BLOCK_STREAM_END } from './block-codec';
export { WGB_AUDIO_INDEX_ENTRY, WGB_AUDIO_INDEX_VERSION, WGB_AUDIO_METHOD, audioUnitEnd } from './audio-index';
export type { WgbAudioIndexRef } from './audio-index';
export { dosDateTimeToUnix, unixToDosDateTime, wallClockToInstant, instantToWallClock } from './dos-time';

// Synchronous inflate — usable where DecompressionStream is not (guest traps).
export { adler32, inflateRawSync, inflateZlibSync } from "./inflate";
export type { InflateOutcome, InflateStatus } from "./inflate";

const EOCD_SIGNATURE = 0x06054b50;
const EOCD64_SIGNATURE = 0x06064b50;
const EOCD64_LOC_SIGNATURE = 0x07064b50;
const CEN_SIGNATURE = 0x02014b50;
const LOC_SIGNATURE = 0x04034b50;
const MAX_EOCD_SEARCH = 0x10000 + 22;
const U32_MAX = 0xffffffff;
const U16_MAX = 0xffff;

/** A ZIP64 64-bit field. Sizes here are file offsets, so Number (2^53) is the honest type. */
function readU64(view: DataView, off: number): number {
    return Number(view.getBigUint64(off, true));
}

/**
 * What the layer that holds the FILE knows and the layers below it cannot infer:
 * which entry this read belongs to, where its cursor is, and whether the caller is
 * scanning. Everything below `ZipArchive` sees archive offsets only, so it cannot
 * tell "sequential through a 50 MB entry" from "two unrelated adjacent reads" —
 * which is the difference between a readahead that lands and one that evicts live
 * data. Mirrors NT's per-file shared cache map: `CcScheduleReadAhead` reads ahead
 * inside the file's extent, on the file object's own sequential state.
 *
 * All offsets are ARCHIVE offsets (the entry's data start, not 0), because that is
 * the coordinate space every consumer of this hint already works in.
 */
export interface ReadHint {
    /** Archive offset of the entry's first data byte. */
    entryStart: number;
    /** Archive offset one past the entry's last data byte. Readahead must not cross it. */
    entryEnd: number;
    /** Archive offset this read starts at (the file object's cursor). */
    cursor: number;
    /** FILE_FLAG_SEQUENTIAL_SCAN, or NT's heuristic: two consecutive contiguous
     *  requests on the same file object. Only a sequential caller is speculated on. */
    sequential: boolean;
    /** This read is itself readahead — nobody is waiting on it. Without the
     *  distinction a transport serves speculation and a caller's blocking read from
     *  the same connection budget, and the blocking one waits behind the guesses. */
    speculative?: boolean;
    entryName?: string;
}

export interface ZipSource {
    size: number;
    readRange(start: number, end: number, hint?: ReadHint): Promise<Uint8Array>;
    /**
     * Optional sync range read. Returns the bytes when they can be served
     * synchronously (BufferSource / SAH always can), or `null` when a sync read
     * is not possible right now (e.g. a CachedSource block-cache miss) — callers
     * must then fall back to the async `readRange`. Existing always-sync sources
     * never return null, so this widening is behavior-preserving for them.
     */
    readRangeSync?(start: number, end: number, hint?: ReadHint): Uint8Array | null;
    /** False when `readRangeSync` exists but cannot fault a cold range in — a block
     *  cache over an async-only transport. Absent/true means a sync read can always be
     *  satisfied. Callers deciding whether an entry needs a RAM copy to be readable
     *  without awaiting must consult this, not the method's presence. */
    syncFaultCapable?: boolean;
}

export interface ZipEntry {
    name: string;
    compressedSize: number;
    uncompressedSize: number;
    compression: number;
    localHeaderOffset: number;
    isDirectory: boolean;
    /** CRC-32 from the central directory; absent on entries built in memory. */
    crc32?: number;
    /** Last-modified time from the DOS stamp, as wall-clock seconds (zip/dos-time.ts); absent when the entry has none. */
    modified?: number;
    blocks?: ZipBlockMap;
    audio?: ZipAudioMap;
    /** Where the bytes are when they are not in the archive that is asked for them: a layer in a file of its own. */
    archive?: ZipArchive;
}

export interface ZipArchiveOptions {
    blockCacheBytes?: number;
    maxIndexBytes?: number;
}

export class ZipReadLimitError extends Error {}

/** The bytes contradict the archive's own structure: a fresh copy may help, another reader will not. */
export class ZipDamagedError extends Error {}

const DEFAULT_BLOCK_CACHE_BYTES = 16 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 256 * 1024;

export function isRangeReadableEntry(entry: ZipEntry): boolean {
    return entry.compression === 0 || entry.blocks !== undefined || entry.audio !== undefined;
}

export class BufferSource implements ZipSource {
    size: number;
    private data: Uint8Array;

    constructor(data: Uint8Array) {
        this.data = data;
        this.size = data.byteLength;
    }

    async readRange(start: number, end: number): Promise<Uint8Array> {
        return this.readRangeSync(start, end);
    }

    readRangeSync(start: number, end: number): Uint8Array {
        const clampedStart = Math.max(0, Math.min(start, this.size));
        const clampedEnd = Math.max(clampedStart, Math.min(end, this.size));
        return this.data.subarray(clampedStart, clampedEnd);
    }
}

/**
 * `FileReaderSync` is a Worker-only global (declared in lib.webworker.d.ts). Our
 * tsconfig uses the DOM lib set, so declare the one method we use here. It lets a
 * Worker read a Blob slice SYNCHRONOUSLY — the key to serving the guest's sync
 * read path (GetPrivateProfileString, msvcrt fgetc, mmioOpen) straight off a
 * no-copy Blob without a false EOF.
 */
declare class FileReaderSync {
    readAsArrayBuffer(blob: Blob): ArrayBuffer;
}

export class BlobSource implements ZipSource {
    size: number;
    private blob: Blob;
    private syncReader?: FileReaderSync;

    constructor(blob: Blob) {
        this.blob = blob;
        this.size = blob.size;
    }

    async readRange(start: number, end: number): Promise<Uint8Array> {
        const clampedStart = Math.max(0, Math.min(start, this.size));
        const clampedEnd = Math.max(clampedStart, Math.min(end, this.size));
        const buf = await this.blob.slice(clampedStart, clampedEnd).arrayBuffer();
        return new Uint8Array(buf);
    }

    /**
     * Synchronous slice read via FileReaderSync (Worker-only). Lets the sync read
     * path serve real bytes off the Blob instead of a false EOF. It's a per-call
     * read of the requested range, so callers that stream should layer a block
     * cache on top (CachedSource) — see withBlockCache in wgb-loader. Returns null
     * on any failure so the caller falls back to the async path.
     */
    readRangeSync(start: number, end: number): Uint8Array | null {
        const clampedStart = Math.max(0, Math.min(start, this.size));
        const clampedEnd = Math.max(clampedStart, Math.min(end, this.size));
        if (clampedEnd <= clampedStart) return new Uint8Array(0);
        try {
            const reader = (this.syncReader ??= new FileReaderSync());
            const buf = reader.readAsArrayBuffer(this.blob.slice(clampedStart, clampedEnd));
            return new Uint8Array(buf);
        } catch {
            return null;
        }
    }
}

export { HttpRangeSource, BundleVersionError } from "./http-range-source";
import { HttpRangeSource } from "./http-range-source";

/**
 * Like {@link HttpRangeSource}, but serves the guest's SYNCHRONOUS reads directly
 * off the server via a synchronous XHR range request (allowed in Workers, unlike the
 * main thread). This is what lets a URL source run without first staging the whole
 * bundle into an OPFS SyncAccessHandle — the multi-GB blocking copy that makes the
 * first open of a big WGB slow. Each cold `readRangeSync` blocks the worker on a
 * range fetch from a local dev server (sub-ms/ms off disk); `withBlockCache` absorbs
 * repeats. Requires the server to honor Range (206) — `create` verifies it, so a
 * server that ignores Range throws here and the caller falls back to OPFS staging.
 * Dev-only ingestion path.
 */
export class SyncHttpRangeSource implements ZipSource {
    size: number;
    private url: string;

    private constructor(url: string, size: number) {
        this.url = url;
        this.size = size;
    }

    static async create(url: string): Promise<SyncHttpRangeSource> {
        // Probe Range support AND size in one request: a compliant server answers
        // bytes=0-0 with 206 + `Content-Range: bytes 0-0/<total>`.
        const probe = await fetch(url, { headers: { Range: "bytes=0-0" } });
        if (probe.status !== 206) {
            try { await probe.body?.cancel(); } catch {}
            throw new Error(`SyncHttpRangeSource requires Range (expected 206, got ${probe.status}) for ${url}`);
        }
        const contentRange = probe.headers.get("content-range");
        const match = contentRange?.match(/\/(\d+)\s*$/);
        try { await probe.body?.cancel(); } catch {}
        if (!match) throw new Error(`SyncHttpRangeSource: missing/invalid Content-Range for ${url}`);
        return new SyncHttpRangeSource(url, Number(match[1]));
    }

    async readRange(start: number, end: number): Promise<Uint8Array> {
        const resp = await fetch(this.url, { headers: { Range: `bytes=${start}-${end - 1}` } });
        if (resp.status !== 206) {
            try { await resp.body?.cancel(); } catch {}
            throw new Error(`Range request failed (${resp.status}) for ${this.url}`);
        }
        return new Uint8Array(await resp.arrayBuffer());
    }

    readRangeSync(start: number, end: number): Uint8Array {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", this.url, false); // synchronous — worker-only
        xhr.timeout = 25_000;
        xhr.responseType = "arraybuffer"; // permitted for sync XHR inside a Worker
        xhr.setRequestHeader("Range", `bytes=${start}-${end - 1}`);
        xhr.send();
        if (xhr.status !== 206) {
            throw new Error(`sync range request failed (${xhr.status}) for ${this.url}`);
        }
        return new Uint8Array(xhr.response as ArrayBuffer);
    }
}

/**
 * Minimal subset of the OPFS `FileSystemSyncAccessHandle` surface we rely on.
 * Declared locally so we don't depend on the DOM lib shipping the type; the real
 * handle structurally satisfies this.
 */
export interface SyncAccessHandleLike {
    read(buffer: Uint8Array, options?: { at?: number }): number;
    write(buffer: Uint8Array, options?: { at?: number }): number;
    truncate(newSize: number): void;
    flush(): void;
    close(): void;
    getSize(): number;
}

/**
 * Sync ZipSource backed by an OPFS `FileSystemSyncAccessHandle` (worker-only).
 *
 * This is the key to loading large bundles from a disk Blob WITHOUT either holding
 * the whole file in RAM (BufferSource → OOM on 1.5GB bundles) or reading async
 * (BlobSource → `readRangeSync` returns null → fgetc sees a false EOF → games that
 * inline getc, e.g. Discworld Noir's LZSS decompressor, fail with "Decompression
 * error"). The SAH gives synchronous random-access reads straight off disk.
 */
export class SyncAccessHandleSource implements ZipSource {
    size: number;
    private sah: SyncAccessHandleLike;

    constructor(sah: SyncAccessHandleLike, size: number) {
        this.sah = sah;
        this.size = size;
    }

    async readRange(start: number, end: number): Promise<Uint8Array> {
        return this.readRangeSync(start, end);
    }

    readRangeSync(start: number, end: number): Uint8Array {
        const clampedStart = Math.max(0, Math.min(start, this.size));
        const clampedEnd = Math.max(clampedStart, Math.min(end, this.size));
        const len = clampedEnd - clampedStart;
        const out = new Uint8Array(len);
        if (len === 0) return out;
        let got = 0;
        // SAH.read may short-read; loop until the requested span is filled or EOF.
        while (got < len) {
            const n = this.sah.read(out.subarray(got), { at: clampedStart + got });
            if (n <= 0) break;
            got += n;
        }
        return got === len ? out : out.subarray(0, got);
    }

    close(): void {
        try { this.sah.close(); } catch { /* best-effort */ }
    }
}

export class ZipArchive {
    private source: ZipSource;
    private entries: Map<string, ZipEntry> = new Map();
    private readonly duplicateNames = new Set<string>();
    private localDataOffsets: Map<string, number> = new Map();
    /**
     * Byte offset of the actual ZIP data from the start of the source. Non-zero for a
     * self-extractor (a PE stub prepended to the archive): WinZip/7z SFX write the central
     * directory / local-header offsets relative to the START OF THE ZIP, not the file, so
     * every stored offset is short by the stub size. `init` recovers the prefix from ground
     * truth — the CD always sits immediately before the EOCD — and adds it to every offset.
     */
    private prefixDelta = 0;
    private readonly blockCache = new Map<number, Uint8Array>();
    private blockCacheBytes = 0;
    private readonly blockCacheBudget: number;
    private readonly maxIndexBytes: number | undefined;
    blockIndexState: "absent" | "loaded" | "rejected" = "absent";
    blockIndexError: string | null = null;
    audioIndexState: "absent" | "loaded" | "rejected" = "absent";
    audioIndexError: string | null = null;
    private readonly audioDecoders = new Map<string, AudioMemberDecoder>();

    constructor(source: ZipSource, options: ZipArchiveOptions = {}) {
        this.source = source;
        this.blockCacheBudget = options.blockCacheBytes ?? DEFAULT_BLOCK_CACHE_BYTES;
        this.maxIndexBytes = options.maxIndexBytes;
    }

    getEntry(name: string): ZipEntry | undefined {
        return this.entries.get(name);
    }

    hasDuplicateEntry(name: string): boolean { return this.duplicateNames.has(name); }

    listEntries(): ZipEntry[] {
        return Array.from(this.entries.values());
    }

    /** Each entry gets the name that `read` makes of its own, unless another entry has it. */
    renameEntries(read: (name: string) => string): void {
        const entries = new Map<string, ZipEntry>();
        for (const entry of this.entries.values()) {
            const name = read(entry.name);
            if (!this.entries.has(name)) entry.name = name;
            entries.set(entry.name, entry);
        }
        this.entries = entries;
    }

    async init(): Promise<void> {
        const size = this.source.size;
        const tailSize = Math.min(size, MAX_EOCD_SEARCH);
        const tailBase = size - tailSize;
        const tail = await this.source.readRange(tailBase, size);
        const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);

        let eocdOffset = -1;
        for (let i = tail.length - 22; i >= 0; i--) {
            if (view.getUint32(i, true) === EOCD_SIGNATURE) {
                eocdOffset = i;
                break;
            }
        }
        if (eocdOffset < 0) {
            throw new ZipDamagedError("EOCD not found");
        }

        let cdSize = view.getUint32(eocdOffset + 12, true);
        let cdOffset = view.getUint32(eocdOffset + 16, true);
        const entryCount = view.getUint16(eocdOffset + 10, true);

        // Where the central directory actually ENDS — ground truth for the SFX prefix below.
        // In a plain archive the EOCD follows it; in a ZIP64 one the ZIP64 EOCD record does.
        let cdEndFileOffset = tailBase + eocdOffset;

        // ZIP64: any sentinel in the 32-bit EOCD means the real values live in the ZIP64 EOCD
        // record, which the locator (immediately before the EOCD) points at.
        if (cdSize === U32_MAX || cdOffset === U32_MAX || entryCount === U16_MAX) {
            const locRel = eocdOffset - 20;
            if (locRel < 0 || view.getUint32(locRel, true) !== EOCD64_LOC_SIGNATURE) {
                throw new ZipDamagedError("ZIP64 EOCD locator not found");
            }
            // The locator's stored offset is archive-relative, so an SFX prefix would skew it
            // exactly like the CD offset — and it is the value we would need to MEASURE that
            // prefix. Take the record's position from the bytes we already hold instead: it
            // ends where the locator begins.
            let z64Rel = locRel - 56;
            if (z64Rel < 0 || view.getUint32(z64Rel, true) !== EOCD64_SIGNATURE) {
                z64Rel = -1;
                for (let i = locRel - 4; i >= 0; i--) {
                    if (view.getUint32(i, true) === EOCD64_SIGNATURE) { z64Rel = i; break; }
                }
            }
            if (z64Rel < 0) throw new ZipDamagedError("ZIP64 EOCD record not found");
            cdSize = readU64(view, z64Rel + 40);
            cdOffset = readU64(view, z64Rel + 48);
            cdEndFileOffset = tailBase + z64Rel;
        }

        // Recover the SFX prefix: WinZip/7z SFX write offsets relative to the START OF THE ZIP,
        // not the file, so every stored offset is short by the stub size. For a plain zip the
        // measured end matches the stored one (delta 0). Negative (malformed) → fall back to 0.
        const delta = cdEndFileOffset - cdSize - cdOffset;
        this.prefixDelta = delta > 0 ? delta : 0;

        const cdStart = cdOffset + this.prefixDelta;
        if (this.maxIndexBytes !== undefined) {
            if (cdSize > this.maxIndexBytes) {
                throw new ZipReadLimitError(`ZIP: central directory exceeds the ${this.maxIndexBytes}-byte read limit`);
            }
            if (cdStart + cdSize > cdEndFileOffset) {
                throw new ZipDamagedError("ZIP: central directory extends beyond the end of the index");
            }
        }
        const cd = await this.source.readRange(cdStart, cdStart + cdSize);
        this.parseCentralDirectory(cd);
        await this.loadBlockIndex();
        await this.loadAudioIndex();
    }

    private async loadAudioIndex(): Promise<void> {
        const entry = this.entries.get(WGB_AUDIO_INDEX_ENTRY);
        if (!entry || entry.isDirectory || entry.compression !== 0 || entry.compressedSize !== entry.uncompressedSize) return;
        let rows: AudioIndexRow[];
        try {
            rows = decodeAudioIndex(await this.readEntry(entry, this.maxIndexBytes));
        } catch (e) {
            if (e instanceof ZipReadLimitError) throw e;
            this.audioIndexState = "rejected";
            this.audioIndexError = e instanceof Error ? e.message : String(e);
            return;
        }
        applyAudioIndex(rows, name => this.entries.get(name));
        this.audioIndexState = "loaded";
    }

    private async loadBlockIndex(): Promise<void> {
        const entry = this.entries.get(WGB_BLOCK_INDEX_ENTRY);
        if (!entry || entry.isDirectory || entry.compression !== 0) return;
        let rows: BlockIndexRow[];
        try {
            rows = decodeBlockIndex(await this.readEntry(entry, this.maxIndexBytes));
        } catch (e) {
            if (e instanceof ZipReadLimitError) throw e;
            this.blockIndexState = "rejected";
            this.blockIndexError = e instanceof Error ? e.message : String(e);
            return;
        }
        applyBlockIndex(rows, name => this.entries.get(name));
        this.blockIndexState = "loaded";
    }

    isRangeReadable(entry: ZipEntry): boolean {
        return isRangeReadableEntry(entry);
    }

    private parseCentralDirectory(cd: Uint8Array): void {
        this.duplicateNames.clear();
        const encounteredNames = new Set<string>();
        const view = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
        const decoderUtf8 = new TextDecoder("utf-8");
        let offset = 0;

        while (offset + 46 <= cd.length) {
            const sig = view.getUint32(offset, true);
            if (sig !== CEN_SIGNATURE) {
                break;
            }

            const flags = view.getUint16(offset + 8, true);
            const compression = view.getUint16(offset + 10, true);
            const crc32 = view.getUint32(offset + 16, true);
            let compressedSize = view.getUint32(offset + 20, true);
            let uncompressedSize = view.getUint32(offset + 24, true);
            const nameLen = view.getUint16(offset + 28, true);
            const extraLen = view.getUint16(offset + 30, true);
            const commentLen = view.getUint16(offset + 32, true);
            let localHeaderOffset = view.getUint32(offset + 42, true);
            const modified = dosDateTimeToUnix(view.getUint16(offset + 14, true), view.getUint16(offset + 12, true));

            // ZIP64 extended info (0x0001): the 64-bit values appear in this fixed order, but
            // ONLY for the 32-bit fields that actually held the sentinel — reading all three
            // unconditionally would shift every later field.
            if (compressedSize === U32_MAX || uncompressedSize === U32_MAX || localHeaderOffset === U32_MAX) {
                let ex = offset + 46 + nameLen;
                const exEnd = ex + extraLen;
                while (ex + 4 <= exEnd) {
                    const id = view.getUint16(ex, true);
                    const dlen = view.getUint16(ex + 2, true);
                    if (id === 0x0001) {
                        let dp = ex + 4;
                        if (uncompressedSize === U32_MAX) { uncompressedSize = readU64(view, dp); dp += 8; }
                        if (compressedSize === U32_MAX) { compressedSize = readU64(view, dp); dp += 8; }
                        if (localHeaderOffset === U32_MAX) { localHeaderOffset = readU64(view, dp); dp += 8; }
                        break;
                    }
                    ex += 4 + dlen;
                }
            }

            const nameBytes = cd.slice(offset + 46, offset + 46 + nameLen);
            const name = (flags & 0x0800) ? decoderUtf8.decode(nameBytes) : decoderUtf8.decode(nameBytes);
            const isDirectory = name.endsWith("/");

            if (encounteredNames.has(name)) this.duplicateNames.add(name);
            encounteredNames.add(name);
            this.entries.set(name, {
                name,
                compressedSize,
                uncompressedSize,
                compression,
                localHeaderOffset,
                isDirectory,
                crc32,
                ...(modified !== undefined ? { modified } : {}),
            });

            offset += 46 + nameLen + extraLen + commentLen;
        }
    }

    /**
     * Can this entry be served at any offset by {@link readEntryRangeSync}? True only
     * for a STORED entry over a source with a synchronous range read.
     *
     * The distinction a speculative caller needs: such an entry is ALREADY
     * sync-readable, so pulling its whole body into a second RAM cache buys no
     * capability — it only duplicates bytes and forces the transport to move the
     * entire file for reads the caller may never make.
     */
    canRangeReadSync(entry: ZipEntry): boolean {
        if (entry.archive && entry.archive !== this) return entry.archive.canRangeReadSync(entry);
        if (!this.isRangeReadable(entry)) return false;
        if (typeof this.source.readRangeSync !== "function") return false;
        // A decorator can EXPOSE readRangeSync and still fail it: a block cache over an
        // async-only transport answers null for a block it has not faulted. Taking the
        // method's presence as the answer would tell a caller a cold entry is
        // sync-readable when the first read of it returns null, which reads as EOF.
        return this.source.syncFaultCapable !== false;
    }

    async readEntry(entry: ZipEntry, maxBytes?: number): Promise<Uint8Array> {
        if (entry.archive && entry.archive !== this) return entry.archive.readEntry(entry, maxBytes);
        if (maxBytes !== undefined && (
            entry.uncompressedSize > maxBytes || entry.compressedSize > maxBytes + 64 * 1024
        )) {
            throw new ZipReadLimitError(`ZIP: ${entry.name} exceeds the ${maxBytes}-byte read limit`);
        }
        if (entry.compression === 0 || entry.audio) {
            return this.readEntryRange(entry, 0, entry.uncompressedSize);
        }

        const dataStart = await this.getEntryDataStart(entry);
        const dataEnd = dataStart + entry.compressedSize;
        const compressed = await this.source.readRange(dataStart, dataEnd, entry.blocks ? this.blockHint(entry, dataStart, dataStart, true) : undefined);

        if (entry.compression === 8) {
            return inflateRaw(compressed, entry.uncompressedSize, maxBytes !== undefined);
        }
        throw new Error(`Unsupported compression ${entry.compression} for ${entry.name}`);
    }

    /** An entry for a reader that goes through it once, from the beginning to the end: a deflated one is never whole in memory. */
    openEntry(entry: ZipEntry): ZipSource {
        const { source } = this, size = entry.uncompressedSize;
        if (this.isRangeReadable(entry)) return { size, readRange: (start, end) => this.readEntryRange(entry, start, end - start, true) };
        if (entry.compression !== 8) throw new Error(`Unsupported compression ${entry.compression} for ${entry.name}`);
        let at = 0, rest: Uint8Array = new Uint8Array(0);
        const packed = new ReadableStream<Uint8Array<ArrayBuffer>>({
            pull: async to => {
                if (at >= entry.compressedSize) return to.close();
                const start = await this.getEntryDataStart(entry), end = Math.min(entry.compressedSize, at + STREAM_CHUNK_BYTES);
                to.enqueue(await source.readRange(start + at, start + end) as Uint8Array<ArrayBuffer>);
                at = end;
            },
        });
        const reader = packed.pipeThrough(new DecompressionStream("deflate-raw")).getReader();
        return { size, async readRange(start, end) {
            const out = new Uint8Array(end - start);
            let got = 0;
            while (got < out.length) {
                if (!rest.length) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    rest = value;
                }
                const part = rest.subarray(0, out.length - got);
                out.set(part, got);
                got += part.length;
                rest = rest.subarray(part.length);
            }
            return out.subarray(0, got);
        } };
    }

    /**
     * Reads an uncompressed (STORED) entry range without loading the whole file.
     */
    async readEntryRange(entry: ZipEntry, offset: number, length: number, sequential = false): Promise<Uint8Array> {
        if (entry.archive && entry.archive !== this) return entry.archive.readEntryRange(entry, offset, length, sequential);
        if (entry.audio) return this.readAudioRange(entry, offset, length, sequential);
        if (entry.blocks) {
            const plan = this.planBlocks(entry, offset, length);
            if (!plan) return new Uint8Array();
            const dataStart = await this.getEntryDataStart(entry);
            const span = this.missingSpan(entry, dataStart, plan.first, plan.last);
            const compressed = span ? await this.source.readRange(span.start, span.end, this.blockHint(entry, dataStart, span.start, sequential)) : null;
            if (span && compressed!.byteLength < span.end - span.start) {
                throw new Error(`short read in ${entry.name}: ${compressed!.byteLength} of ${span.end - span.start} compressed bytes`);
            }
            const out = this.assembleBlocks(entry, dataStart, plan, span, compressed);
            if (out) return out;
            const offsets = entry.blocks.offsets;
            const whole = { start: dataStart + offsets[plan.first], end: dataStart + offsets[plan.last + 1], first: plan.first, last: plan.last };
            const all = await this.source.readRange(whole.start, whole.end, this.blockHint(entry, dataStart, whole.start, sequential));
            if (all.byteLength < whole.end - whole.start) {
                throw new Error(`short read in ${entry.name}: ${all.byteLength} of ${whole.end - whole.start} compressed bytes`);
            }
            return this.assembleBlocks(entry, dataStart, plan, whole, all)!;
        }
        if (entry.compression !== 0) {
            throw new Error(`Range read is supported only for STORED entries (${entry.name})`);
        }
        if (length <= 0 || offset >= entry.uncompressedSize) {
            return new Uint8Array();
        }

        const clampedOffset = Math.max(0, offset);
        const clampedEnd = Math.min(entry.uncompressedSize, clampedOffset + length);
        if (clampedOffset >= clampedEnd) {
            return new Uint8Array();
        }

        const dataStart = await this.getEntryDataStart(entry);
        return this.source.readRange(dataStart + clampedOffset, dataStart + clampedEnd, {
            entryName: entry.name,
            entryStart: dataStart,
            entryEnd: dataStart + entry.uncompressedSize,
            cursor: dataStart + clampedOffset,
            sequential,
        });
    }

    /** Sync range read for STORED entries when ZipSource supports readRangeSync.
     *  `sequential` is the caller's own read-pattern state (it owns the file object);
     *  this is the layer that can turn it into an entry-bounded {@link ReadHint}. */
    readEntryRangeSync(entry: ZipEntry, offset: number, length: number, sequential = false): Uint8Array | null {
        if (entry.archive && entry.archive !== this) return entry.archive.readEntryRangeSync(entry, offset, length, sequential);
        if (entry.audio) {
            try {
                return this.readAudioRangeSync(entry, offset, length, sequential);
            } catch {
                return null;
            }
        }
        if (entry.blocks) {
            if (!this.source.readRangeSync) return null;
            const plan = this.planBlocks(entry, offset, length);
            if (!plan) return new Uint8Array();
            const dataStart = this.getEntryDataStartSync(entry);
            if (dataStart === null) return null;
            const span = this.missingSpan(entry, dataStart, plan.first, plan.last);
            let compressed: Uint8Array | null = null;
            if (span) {
                compressed = this.source.readRangeSync(span.start, span.end, this.blockHint(entry, dataStart, span.start, sequential));
                if (!compressed || compressed.byteLength < span.end - span.start) return null;
            }
            try {
                return this.assembleBlocks(entry, dataStart, plan, span, compressed);
            } catch {
                return null;
            }
        }
        if (entry.compression !== 0 || !this.source.readRangeSync) return null;
        if (length <= 0 || offset >= entry.uncompressedSize) return new Uint8Array();
        const clampedOffset = Math.max(0, offset);
        const clampedEnd = Math.min(entry.uncompressedSize, clampedOffset + length);
        if (clampedOffset >= clampedEnd) return new Uint8Array();
        const dataStart = this.getEntryDataStartSync(entry);
        if (dataStart === null) return null;
        const hint: ReadHint = {
            entryName: entry.name,
            entryStart: dataStart,
            entryEnd: dataStart + entry.uncompressedSize,
            cursor: dataStart + clampedOffset,
            sequential,
        };
        return this.source.readRangeSync(dataStart + clampedOffset, dataStart + clampedEnd, hint);
    }

    private planBlocks(entry: ZipEntry, offset: number, length: number): { from: number; to: number; first: number; last: number } | null {
        if (length <= 0 || offset >= entry.uncompressedSize) return null;
        const from = Math.max(0, offset);
        const to = Math.min(entry.uncompressedSize, from + length);
        if (from >= to) return null;
        const shift = entry.blocks!.shift;
        return { from, to, first: Math.floor(from / 2 ** shift), last: Math.floor((to - 1) / 2 ** shift) };
    }

    private missingSpan(entry: ZipEntry, dataStart: number, first: number, last: number): { start: number; end: number; first: number; last: number } | null {
        const offsets = entry.blocks!.offsets;
        let lo = first;
        while (lo <= last && this.blockCache.has(dataStart + offsets[lo])) lo++;
        if (lo > last) return null;
        let hi = last;
        while (hi > lo && this.blockCache.has(dataStart + offsets[hi])) hi--;
        return { start: dataStart + offsets[lo], end: dataStart + offsets[hi + 1], first: lo, last: hi };
    }

    private blockHint(entry: ZipEntry, dataStart: number, cursor: number, sequential: boolean): ReadHint {
        return { entryName: entry.name, entryStart: dataStart, entryEnd: dataStart + entry.compressedSize, cursor, sequential };
    }

    private assembleBlocks(
        entry: ZipEntry, dataStart: number,
        plan: { from: number; to: number; first: number; last: number },
        span: { start: number; first: number; last: number } | null,
        compressed: Uint8Array | null,
    ): Uint8Array | null {
        const { shift, offsets } = entry.blocks!;
        const blockSize = 2 ** shift;
        const parts: Array<Uint8Array | undefined> = [];
        for (let b = plan.first; b <= plan.last; b++) {
            const key = dataStart + offsets[b];
            const block = this.blockCache.get(key);
            if (block) {
                this.blockCache.delete(key);
                this.blockCache.set(key, block);
            }
            parts.push(block);
        }
        for (let b = plan.first; b <= plan.last; b++) {
            if (parts[b - plan.first]) continue;
            if (!span || !compressed || b < span.first || b > span.last) return null;
            const rel = dataStart + offsets[b] - span.start;
            const expected = Math.min(blockSize, entry.uncompressedSize - b * blockSize);
            const block = new Uint8Array(expected);
            const written = inflateRawBlock(compressed.subarray(rel, rel + offsets[b + 1] - offsets[b]), block);
            if (written !== expected) throw new Error(`block inflate: block ${b} of ${entry.name} gave ${written} bytes, expected ${expected}`);
            this.cacheBlock(dataStart + offsets[b], block);
            parts[b - plan.first] = block;
        }
        const base = plan.first * blockSize;
        if (parts.length === 1) return parts[0]!.subarray(plan.from - base, plan.to - base);
        const out = new Uint8Array(plan.to - plan.from);
        let w = 0;
        for (let i = 0; i < parts.length; i++) {
            const blockStart = base + i * blockSize;
            const s = Math.max(plan.from, blockStart) - blockStart;
            const block = parts[i]!;
            const e = Math.min(plan.to, blockStart + block.length) - blockStart;
            out.set(block.subarray(s, e), w);
            w += e - s;
        }
        return out;
    }

    private async readAudioRange(entry: ZipEntry, offset: number, length: number, sequential: boolean): Promise<Uint8Array> {
        const map = entry.audio!;
        const plan = planAudio(map, entry.uncompressedSize, offset, length);
        if (!plan) return new Uint8Array();
        const dataStart = await this.getEntryDataStart(entry);
        const headLen = audioHeadBytes(map);
        const head = this.audioDecoderFor(entry)?.head ??
            await this.source.readRange(dataStart, dataStart + headLen, this.blockHint(entry, dataStart, dataStart, sequential));
        if (head.byteLength < headLen) throw new Error(`short read in ${entry.name}: ${head.byteLength} of ${headLen} header bytes`);
        const cached = new Map<number, Uint8Array>();
        const span = this.missingAudioSpan(map, dataStart, plan, cached);
        let bytes: Uint8Array | null = null;
        if (span) {
            bytes = await this.source.readRange(span.start, span.end, this.blockHint(entry, dataStart, span.start, sequential));
            if (bytes.byteLength < span.end - span.start) {
                throw new Error(`short read in ${entry.name}: ${bytes.byteLength} of ${span.end - span.start} encoded bytes`);
            }
        }
        const dec = this.audioDecoderFor(entry) ?? this.openAudioDecoder(entry, head);
        return this.assembleAudio(dec, dataStart, plan, span, bytes, cached);
    }

    private readAudioRangeSync(entry: ZipEntry, offset: number, length: number, sequential: boolean): Uint8Array | null {
        if (!this.source.readRangeSync) return null;
        const map = entry.audio!;
        const plan = planAudio(map, entry.uncompressedSize, offset, length);
        if (!plan) return new Uint8Array();
        const dataStart = this.getEntryDataStartSync(entry);
        if (dataStart === null) return null;
        let dec = this.audioDecoderFor(entry);
        if (!dec) {
            const headLen = audioHeadBytes(map);
            const head = this.source.readRangeSync(dataStart, dataStart + headLen, this.blockHint(entry, dataStart, dataStart, sequential));
            if (!head || head.byteLength < headLen) return null;
            dec = this.openAudioDecoder(entry, head);
        }
        const cached = new Map<number, Uint8Array>();
        const span = this.missingAudioSpan(map, dataStart, plan, cached);
        let bytes: Uint8Array | null = null;
        if (span) {
            bytes = this.source.readRangeSync(span.start, span.end, this.blockHint(entry, dataStart, span.start, sequential));
            if (!bytes || bytes.byteLength < span.end - span.start) return null;
        }
        return this.assembleAudio(dec, dataStart, plan, span, bytes, cached);
    }

    private audioDecoderFor(entry: ZipEntry): AudioMemberDecoder | undefined {
        const dec = this.audioDecoders.get(entry.name);
        if (dec) {
            this.audioDecoders.delete(entry.name);
            this.audioDecoders.set(entry.name, dec);
        }
        return dec;
    }

    private openAudioDecoder(entry: ZipEntry, head: Uint8Array): AudioMemberDecoder {
        const dec = new AudioMemberDecoder(entry.audio!, head.slice(0, audioHeadBytes(entry.audio!)));
        this.audioDecoders.set(entry.name, dec);
        while (this.audioDecoders.size > ZipArchive.MAX_AUDIO_DECODERS) {
            const oldest = this.audioDecoders.keys().next().value as string;
            this.audioDecoders.get(oldest)!.close();
            this.audioDecoders.delete(oldest);
        }
        return dec;
    }

    private static readonly MAX_AUDIO_DECODERS = 4;

    private missingAudioSpan(
        map: ZipAudioMap, dataStart: number, plan: AudioPlan, cached: Map<number, Uint8Array>,
    ): { start: number; end: number } | null {
        if (plan.first < 0) return null;
        let first = -1;
        let last = -1;
        for (let c = plan.first; c <= plan.last; c++) {
            const key = dataStart + map.chunkStart[c];
            const pcm = this.blockCache.get(key);
            if (pcm) {
                cached.set(key, pcm);
            } else {
                if (first === -1) first = c;
                last = c;
            }
        }
        if (first === -1) return null;
        return { start: dataStart + map.chunkStart[first], end: dataStart + map.chunkEnd[last] };
    }

    private assembleAudio(
        dec: AudioMemberDecoder, dataStart: number, plan: AudioPlan,
        span: { start: number } | null, bytes: Uint8Array | null, cached: Map<number, Uint8Array>,
    ): Uint8Array {
        const map = dec.map;
        const out = new Uint8Array(plan.to - plan.from);
        const put = (src: Uint8Array, at: number) => {
            const s = Math.max(plan.from, at);
            const e = Math.min(plan.to, at + src.length);
            if (e > s) out.set(src.subarray(s - at, e - at), s - plan.from);
        };
        if (plan.from < plan.pcmStart) put(dec.prefix(), 0);
        if (plan.to > plan.pcmEnd) put(dec.suffix(), plan.pcmEnd);
        const ba = map.channels * (map.bitsPerSample >> 3);
        for (let c = plan.first; c <= plan.last; c++) {
            const key = dataStart + map.chunkStart[c];
            let pcm = this.blockCache.get(key) ?? cached.get(key);
            if (pcm) {
                this.blockCache.delete(key);
                this.cacheBlock(key, pcm);
            } else {
                if (!span || !bytes) throw new Error(`audio chunk ${c} not fetched`);
                const rel = key - span.start;
                pcm = dec.decodeChunk(c, bytes.subarray(rel, rel + map.chunkEnd[c] - map.chunkStart[c]));
                this.cacheBlock(key, pcm);
            }
            put(pcm, plan.pcmStart + Math.max(0, map.rawStart[c] - map.lead) * ba);
        }
        return out;
    }

    private cacheBlock(key: number, block: Uint8Array): void {
        if (this.blockCacheBudget <= 0) return;
        this.blockCache.set(key, block);
        this.blockCacheBytes += block.byteLength;
        while (this.blockCacheBytes > this.blockCacheBudget && this.blockCache.size > 1) {
            const oldest = this.blockCache.keys().next().value as number;
            this.blockCacheBytes -= this.blockCache.get(oldest)!.byteLength;
            this.blockCache.delete(oldest);
        }
    }

    private async getEntryDataStart(entry: ZipEntry): Promise<number> {
        const cached = this.localDataOffsets.get(entry.name);
        if (cached !== undefined) return cached;
        const locStart = entry.localHeaderOffset + this.prefixDelta;
        const header = await this.source.readRange(locStart, locStart + 30);
        const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
        if (view.getUint32(0, true) !== LOC_SIGNATURE) {
            throw new ZipDamagedError(`Local header missing for ${entry.name}`);
        }
        const nameLen = view.getUint16(26, true);
        const extraLen = view.getUint16(28, true);
        const dataStart = locStart + 30 + nameLen + extraLen;
        this.localDataOffsets.set(entry.name, dataStart);
        return dataStart;
    }

    private getEntryDataStartSync(entry: ZipEntry): number | null {
        const cached = this.localDataOffsets.get(entry.name);
        if (cached !== undefined) return cached;
        if (!this.source.readRangeSync) return null;
        const locStart = entry.localHeaderOffset + this.prefixDelta;
        const header = this.source.readRangeSync(locStart, locStart + 30);
        if (!header || header.length < 30) return null;
        const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
        if (view.getUint32(0, true) !== LOC_SIGNATURE) return null;
        const nameLen = view.getUint16(26, true);
        const extraLen = view.getUint16(28, true);
        const dataStart = locStart + 30 + nameLen + extraLen;
        this.localDataOffsets.set(entry.name, dataStart);
        return dataStart;
    }
}

/**
 * Read every (STORED or DEFLATE) file entry of a ZIP buffer into a rel-path → bytes Map.
 * Transparently handles a self-extractor prefix (see {@link ZipArchive}). Directories are
 * skipped. Shared by the build service and the container-extract installer registry.
 */
export async function unzipToMap(data: Uint8Array): Promise<Map<string, Uint8Array>> {
    const archive = new ZipArchive(new BufferSource(data));
    await archive.init();
    const out = new Map<string, Uint8Array>();
    for (const entry of archive.listEntries()) {
        if (entry.isDirectory) continue;
        out.set(entry.name, await archive.readEntry(entry));
    }
    return out;
}

async function inflateRaw(data: Uint8Array, expectedSize: number, bounded: boolean): Promise<Uint8Array> {
    if (typeof DecompressionStream === "undefined") {
        const out = new Uint8Array(expectedSize), result = inflateRawInto(data, out);
        if (bounded && result.status === "output-full") {
            throw new ZipReadLimitError(`ZIP: DEFLATE exceeds declared size (${expectedSize} bytes)`);
        }
        if (result.status !== 'ok' || result.written !== expectedSize) throw new Error(`ZIP: invalid DEFLATE (${result.status}, ${result.written}/${expectedSize})`);
        return out;
    }
    const stream = new Blob([asBlobPart(data)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    if (!bounded) return new Uint8Array(await new Response(stream).arrayBuffer());

    const output = new Uint8Array(expectedSize);
    const reader = stream.getReader();
    let written = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value.byteLength > output.byteLength - written) {
                await reader.cancel();
                throw new ZipReadLimitError(`ZIP: DEFLATE exceeds declared size (${expectedSize} bytes)`);
            }
            output.set(value, written);
            written += value.byteLength;
        }
    } finally {
        reader.releaseLock();
    }
    if (written !== expectedSize) throw new Error(`ZIP: short DEFLATE output (${written}/${expectedSize} bytes)`);
    return output;
}
