import { romAliases } from "./short-names";
import { enterIoReadPolicy, restoreIoReadPolicy, type IoReadPolicy } from "./io-read-policy";
import { audioUnitEnd, isRangeReadableEntry, ZipArchive, ZipEntry } from "@bottleship/formats/zip";
import { layerStamp } from "@bottleship/formats/wgb/content-layers";
import { LruCache } from "../../core/collections/lru-cache";
import { Logger, LogCategory } from "../../core/logger";
import { harnessBus } from "../../harness/event-bus";
import { getContainerDir, SHADOW_INDEX_FILE } from "./container-store";
import { settleWrittenFiles, type SetAsideFile, type WrittenFiles } from "./layer-saves";
import { PathPolicy, DEFAULT_PATH_POLICY } from "./path-policy";
import { OverlayJournal, type JournalFile, type JournalRecord } from "./overlay-journal";
import { isVirtualHleSystemFile, VIRTUAL_HLE_DLL_SIZE } from "../../core/hle-system-catalog";
import { expandFileLookupPaths } from "./guest-path-resolver";
import { asArrayBuffer } from "../../../dom-buffer";
import type { StoredTextReader } from "./stored-text";
import { fileTimeNow, fileTimeOfUnix, fileTimesOf, type FileTimes } from "./file-time";
import {
    publishFsChange, fsChangeWatched, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_DIR_NAME,
    FILE_NOTIFY_CHANGE_SIZE, FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_LAST_ACCESS, FILE_NOTIFY_CHANGE_CREATION,
    FILE_ACTION_ADDED, FILE_ACTION_REMOVED,
} from "./fs-change";

/** In SetFileTime: operations through this handle do not change the time. */
const NEVER_UPDATE_TIME = 0xffff_ffff_ffff_ffffn;

export type VfsEntryKind = "file" | "dir";

export interface VfsEntry {
    path: string;
    name: string;
    kind: VfsEntryKind;
    size: number;
    source: "rom" | "overlay";
    /** Last-write time the ROM entry records, as DOS wall-clock seconds (see file-time.ts); absent when storage has none. */
    modified?: number;
    /** What the program has made of its times, in this session or an earlier one. */
    times?: Readonly<FileTimes>;
}

export interface VfsFileHandle {
    kind: "file";
    path: string;
    position: number;
    access: number;
    source: "rom" | "overlay";
    /** Sliding window buffer for sequential reads */
    buffer?: Uint8Array;
    /** File offset of buffer[0] */
    bufferOffset?: number;
    /** Epoch `buffer` was filled under — see VirtualFileSystem.windowEpochs. */
    bufferEpoch?: number;
    /** This path's epoch cell, resolved on first use: comparing against it costs a property
     *  read, so a per-path epoch is no dearer on the hot path than a global one was. */
    epochRef?: { e: number };
    /** In-flight prefetch for next sequential chunk */
    prefetchPromise?: Promise<Uint8Array> | null;
    /** File offset where prefetched chunk starts */
    prefetchOffset?: number;
    /** Epoch the in-flight prefetch was issued under. */
    prefetchEpoch?: number;
    /** Serialises async reads on this handle — see `read()`. */
    io?: Promise<unknown>;
    /** FILE_FLAG_SEQUENTIAL_SCAN as the opener passed it: the caller's own promise
     *  that it will scan, which NT takes at face value. */
    sequentialFlag?: boolean;
    /** Where the previous read on this file object ended. A read starting exactly
     *  here is the second of two contiguous requests — NT's own sequential test
     *  (CcScheduleReadAhead). A seek moves `position` and leaves this behind, which
     *  is what makes the pattern un-detect itself the instant the guest jumps. */
    lastReadEnd?: number;
    /** SetFileTime gave the write time through this handle, so writes through it leave the time alone. */
    keepsWriteTime?: boolean;
}

/** Files in the memory of the program, which has to agree with them. */
export interface MappedFiles {
    /** Puts what the program has changed in memory over `bytes`, which were read at `position`. */
    overlay(path: string, position: number, bytes: Uint8Array): void;
    /** `by` has written `bytes` at `position`. */
    written(by: VfsFileHandle, position: number, bytes: Uint8Array): void;
    /** The file is deleted, or another one has got its name. */
    gone(path: string): void;
}

/**
 * Direct children of one ROM directory, in ROM index order. Parallel arrays (DOD):
 * `keys` is the romIndex key for a file or the lowercase directory path for a
 * subdirectory (`isDir` selects which); `names` is the whole original-case rel path
 * for a file and just the original-case segment for a subdirectory — which is exactly
 * what each one's VfsEntry.path is built from.
 */
interface RomDirNode {
    names: string[];
    keys: string[];
    isDir: boolean[];
    /** An explicit ZIP directory entry (trailing "/") names this directory. */
    selfEntry: boolean;
}

function syncWidenTarget(entry: ZipEntry, position: number, length: number): number {
    if (entry.audio) return audioUnitEnd(entry.audio, position, length) - position;
    if (!entry.blocks) return VirtualFileSystem.SYNC_WIDEN_BYTES;
    const blockSize = 2 ** entry.blocks.shift;
    const blockEnd = (Math.floor((position + Math.max(1, length) - 1) / blockSize) + 1) * blockSize;
    return blockEnd - position;
}

export interface VfsFindHandle {
    kind: "find";
    entries: VfsEntry[];
    index: number;
}

// Guest I/O trace, opt-in via __vfsTrace. Records (path,pos,len) for every read the
// guest makes through any API, so "which path does this file go through" is answerable
// without guessing which of kernel32/CRT the title happens to use.
/** Win32 dwDesiredAccess bits — the only ones this layer branches on. */
const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const GENERIC_ALL = 0x10000000;
const FILE_WRITE_DATA = 0x0002;
const FILE_APPEND_DATA = 0x0004;

/** File Access Rights docs (FILE_APPEND_DATA without FILE_WRITE_DATA): every write goes to
 * EOF, and opening does not move the position; also the documented WriteFile behavior.
 * NtWriteFile docs: with only append access the ByteOffset is ignored.
 * VFS retains raw generic bits; GENERIC_WRITE/ALL also grant FILE_WRITE_DATA. */
function isAppendOnlyAccess(access: number): boolean {
    return (access & FILE_APPEND_DATA) !== 0
        && (access & (FILE_WRITE_DATA | GENERIC_WRITE | GENERIC_ALL)) === 0;
}

/** Grow the logical length of a byte view geometrically while keeping the exposed view
 * exact-length. Repeated append-only guest writes then copy once per capacity growth,
 * not once per WriteFile; callers still see `.length` as the real EOF/run length.
 *
 * GROW ONLY: the spare capacity past `.length` holds stale bytes, so a shrink must
 * REALLOCATE (as truncateFileAt does) — re-`subarray`ing a shorter view over the same
 * buffer would resurrect them on the next grow. */
function growByteView(view: Uint8Array, length: number, maxCapacity = Number.MAX_SAFE_INTEGER): Uint8Array {
    if (length <= view.length) return view;
    const available = view.buffer.byteLength - view.byteOffset;
    if (length <= available) return new Uint8Array(view.buffer, view.byteOffset, length);
    // Silently returning a shorter view makes the caller record a length it never wrote.
    if (length > maxCapacity) {
        throw new RangeError(`growByteView: ${length} bytes requested past the ${maxCapacity}-byte cap`);
    }

    const floor = Math.max(4096, available);
    const capacity = Math.min(maxCapacity, Math.max(length, Math.min(floor * 2, floor + 256 * 1024)));
    const storage = new Uint8Array(capacity);
    storage.set(view);
    return storage.subarray(0, length);
}

const vfsTraceRecords: string[] = [];
(globalThis as { getVfsTrace?: () => string[] }).getVfsTrace = () => vfsTraceRecords.slice();
function vfsTrace(path: string, pos: number, len: number): void {
    if ((globalThis as { __vfsTrace?: unknown }).__vfsTrace !== true) return;
    if (vfsTraceRecords.length >= 20000) return;
    const tid = (globalThis as { __curTid?: () => number }).__curTid?.() ?? -1;
    vfsTraceRecords.push(`${path}|${pos}|${len}|T${tid}`);
}

/**
 * Session-wide read census. The streamed-bundle counters (`ioReport`) only exist when a
 * SabIoSource is armed, and the frame profiler only accumulates once frames are running —
 * so the boot, which is almost entirely file I/O, had NO instrument at all. This one is
 * always on and counts what the guest's reads actually cost us: which arm of the sync
 * ladder served them, and how many fell through to the async park (the expensive answer,
 * because it suspends the guest thread and marshals a context).
 *
 * `syncMs`/`asyncMs` bracket the VFS call itself, so they exclude the dispatcher's own
 * park/resume — an async read costs strictly MORE than `asyncMs` says.
 */
export type VfsSyncArm = "hitHandleWindow" | "hitRomCache" | "hitRomRangeSync" | "hitOverlaySync";
export interface VfsPathStat {
    reads: number; bytes: number; sync: number; async: number; ms: number;
    /** Handles opened on this path. A guest that re-opens one archive per asset shows up
     *  here and nowhere else — `reads` alone cannot tell 1 open x N reads from N x 1. */
    opens: number;
    /** Reads landing in the last TAIL_BYTES of the file. A ZIP reader locating the EOCD
     *  scans exactly that region on every open, so this is the re-open tax, separated
     *  from the payload reads the guest actually wanted. Entries physically stored in the
     *  tail are misfiled here; `tailUnsized` says when the split could not be made at all. */
    tailReads: number; tailBytes: number;
    /** File size at first read, cached. -1 = unknown → the tail split is not available. */
    size: number;
}
export const vfsIoCensus = {
    enabled: true,
    /** Every readIntoSync/readSync entry, whichever arm answers. The async read path has
     *  its own entry counter (`asyncReads`): a read is counted by exactly one of the two,
     *  so the session total is `reads + asyncReads`. */
    reads: 0,
    /** Bytes delivered by BOTH arms (a sync fallback contributes none — the async read it
     *  turns into does), so any bytes-per-read must divide by `reads + asyncReads`. */
    bytes: 0,
    /** File handles opened this session (the `opened()` chokepoint). */
    opens: 0,
    /** Reads whose file size was not obtainable, so they could be classified neither
     *  tail nor payload. Non-zero means the per-path tail split understates. */
    tailUnsized: 0,
    /** Which arm of the sync ladder answered. They partition `reads - asyncFallbacks`. */
    hitHandleWindow: 0,
    hitRomCache: 0,
    hitRomRangeSync: 0,
    hitOverlaySync: 0,
    /** Sync ladder returned null → the caller must park the guest thread and await. */
    asyncFallbacks: 0,
    /** Sync ROM reads that came back SHORT mid-file and were refused rather than answered.
     *  A short answer is indistinguishable from the truth to a caller reading an archive
     *  header, so these fall through to the blocking path; the count says how often. */
    romSyncShortFalls: 0,
    /** Served synchronously but by a branch that named no arm — a ladder branch the
     *  census cannot see. MUST be 0; anything else means the arm split below is
     *  under-counting and the rates built on it are wrong. */
    armUnattributed: 0,
    syncMs: 0,
    asyncMs: 0,
    asyncReads: 0,
    asyncBytes: 0,
    /** Overlay sync-handle warm-at-open (§4.2). `warmSkipped` is broken out by reason
     *  because "no effect" and "never ran" are different answers and a single attempt
     *  counter cannot tell them apart. `warmLanded` counts handles a warm actually
     *  published; `warmRaced` counts the demand reads that still parked because the warm
     *  had not finished. Every exit of prewarmSyncHandle is counted, so
     *  `warmAttempted + warmSkipped*` reconciles with the opens that reached it — an
     *  uncounted exit reads as a warm that never happened for no stated reason. */
    warmAttempted: 0,
    warmLanded: 0,
    warmSkippedHandle: 0,
    warmSkippedEphemeral: 0,
    warmSkippedCached: 0,
    warmSkippedNoFile: 0,
    warmSkippedWriter: 0,
    warmSkippedCapacity: 0,
    /** Per-path detail, capped so a pathological guest cannot grow it without bound. */
    perPath: new Map<string, VfsPathStat>(),
    reset(): void {
        this.reads = 0; this.bytes = 0; this.opens = 0; this.tailUnsized = 0;
        this.hitHandleWindow = 0; this.hitRomCache = 0; this.hitRomRangeSync = 0;
        this.hitOverlaySync = 0; this.asyncFallbacks = 0; this.armUnattributed = 0;
        this.syncMs = 0; this.asyncMs = 0; this.asyncReads = 0; this.asyncBytes = 0;
        this.warmAttempted = 0; this.warmLanded = 0; this.warmSkippedCached = 0;
        this.warmSkippedNoFile = 0; this.warmSkippedWriter = 0; this.warmSkippedCapacity = 0;
        this.warmSkippedHandle = 0; this.warmSkippedEphemeral = 0;
        this.perPath.clear();
    },
};
const VFS_CENSUS_MAX_PATHS = 4096;
function censusPath(path: string): VfsPathStat | null {
    let e = vfsIoCensus.perPath.get(path);
    if (e) return e;
    if (vfsIoCensus.perPath.size >= VFS_CENSUS_MAX_PATHS) return null;
    e = { reads: 0, bytes: 0, sync: 0, async: 0, ms: 0, opens: 0, tailReads: 0, tailBytes: 0, size: -1 };
    vfsIoCensus.perPath.set(path, e);
    return e;
}
/** The window a ZIP/archive reader scans to find its trailer. minizip caps its backwards
 *  EOCD hunt at 0xffff; round up to a page multiple so a reader that adds its own slack
 *  still lands inside it. */
const VFS_TAIL_BYTES = 0x10000;
function censusOpen(path: string): void {
    if (!vfsIoCensus.enabled) return;
    vfsIoCensus.opens++;
    const e = censusPath(path);
    if (e) e.opens++;
}
/** Classify one read as trailer-scan or payload. `size` is resolved once per path by the
 *  caller (which is the only layer that can), and a path we never sized is counted in
 *  `tailUnsized` rather than silently filed as payload. */
function censusTail(e: VfsPathStat | null, pos: number, bytes: number): void {
    if (!e) return;
    if (e.size < 0) { vfsIoCensus.tailUnsized++; return; }
    if (pos >= e.size - VFS_TAIL_BYTES) { e.tailReads++; e.tailBytes += bytes; }
}
/** One accounting call per read. `arm` names which sync arm answered; null means the
 *  ladder did not answer — which `served` then has to agree with. Keeping them separate
 *  is what lets the report catch a ladder branch that returns bytes and names no arm;
 *  with the arm alone standing in for both, such a branch is silently filed as an async
 *  fallthrough and every rate reads plausible. */
function censusSync(
    path: string, bytes: number, ms: number, arm: VfsSyncArm | null, served: boolean,
    pos: number, sizeOf: (p: string) => number,
): void {
    if (!vfsIoCensus.enabled) return;
    vfsIoCensus.reads++;
    vfsIoCensus.syncMs += ms;
    const e = censusPath(path);
    if (e) {
        e.reads++; e.ms += ms;
        if (e.size < 0) e.size = sizeOf(path) || -1;
        if (served) censusTail(e, pos, bytes);
    }
    if (arm === null) {
        if (served) { vfsIoCensus.armUnattributed++; vfsIoCensus.bytes += bytes; if (e) { e.bytes += bytes; e.sync++; } }
        else { vfsIoCensus.asyncFallbacks++; if (e) e.async++; }
        return;
    }
    vfsIoCensus[arm]++;
    vfsIoCensus.bytes += bytes;
    if (e) { e.bytes += bytes; e.sync++; }
}
function censusAsync(path: string, bytes: number, ms: number, pos: number, sizeOf: (p: string) => number): void {
    if (!vfsIoCensus.enabled) return;
    vfsIoCensus.asyncReads++;
    vfsIoCensus.asyncBytes += bytes;
    vfsIoCensus.asyncMs += ms;
    vfsIoCensus.bytes += bytes;
    const e = censusPath(path);
    if (e) {
        e.bytes += bytes; e.ms += ms;
        if (e.size < 0) e.size = sizeOf(path) || -1;
        censusTail(e, pos, bytes);
    }
}

export class VirtualFileSystem {
    /** Set while the program has a file mapped. */
    // @participant(resources)
    mapped: MappedFiles | null = null;
    private romArchive: ZipArchive | null = null;
    private romPrefix = "assets";
    private readonly ROM_CACHE_MAX_BYTES = 256 * 1024 * 1024; // 256MB LRU cache
    private readonly MAX_CACHE_ENTRY_SIZE = 64 * 1024 * 1024; // 64MB per file
    private romIndex: Map<string, ZipEntry> = new Map();
    /** How the guest sees a file spelled whose name in the archive does not tell it: one of a content layer. */
    private romSpelling: Map<string, string> = new Map();
    /**
     * All directory paths present in the ROM (lowercased, "/"-separated, no trailing
     * slash), including every intermediate parent. Built once at mount so
     * directoryExists() is O(1) instead of scanning the whole index per call —
     * the hot path for GetFileAttributes / _access existence probes.
     */
    private romDirs: Set<string> = new Set();
    /**
     * dirLower → its direct children, built in the same mount pass as romDirs so
     * listRomDirectory() is O(children) instead of a full index scan (with a regex
     * de-prefixing per entry) on every wildcard FindFirstFile/_findfirst.
     * ROM is immutable, so this index is too: whiteouts are applied at READ time —
     * baking them in would resurrect a deleted file on the next enumeration.
     */
    private romChildren: Map<string, RomDirNode> = new Map();
    private romCache = new LruCache<string, Uint8Array>({
        maxBytes: this.ROM_CACHE_MAX_BYTES,
        sizeOf: (value) => value.byteLength,
    });
    private romWhiteouts: Set<string> = new Set();
    private romLoadPromises: Map<string, { generation: number; promise: Promise<Uint8Array> }> = new Map();
    private mountVersion = 0;
    /**
     * Un-evictable pin of small ROM files, consulted first by the sync read path.
     * Sync consumers (GetPrivateProfileString, msvcrt buffered fgetc) can't await,
     * so a romCache LRU eviction or a non-resident CachedSource block on the
     * no-copy loader makes readSync return null — a false EOF the game reads as an
     * empty file. Pinning keeps a file permanently sync-readable. Bounded by the
     * caps below; populated via pinRomFiles().
     */
    private romPinned: Map<string, Uint8Array> = new Map();
    private romPinnedBytes = 0;
    private readonly PIN_FILE_MAX = 1 * 1024 * 1024; // 1MB — configs/text are tiny
    private readonly PIN_TOTAL_MAX = 24 * 1024 * 1024; // 24MB total ceiling
    private overlay: OpfsOverlay | null = null;
    /** gameId the current overlay is rooted at — re-init when it changes (game switch). */
    private overlayGameId: string | null = null;
    /** Chunk size for readInto async path to avoid huge temp buffers (256KB) */
    private static readonly READ_INTO_CHUNK = 256 * 1024;
    /** Sequential read-ahead chunk size (512KB) */
    private static readonly PREFETCH_CHUNK_SIZE = 512 * 1024;
    static readonly SYNC_WIDEN_BYTES = VirtualFileSystem.PREFETCH_CHUNK_SIZE;
    /** Trigger prefetch when less than this many bytes remain in current window */
    private static readonly PREFETCH_TRIGGER_REMAINING = 256 * 1024;
    /** Align ROM/OPFS range reads to 4KB pages for steadier I/O behavior */
    private static readonly IO_ALIGN = 4096;

    /**
     * Bumped whenever a file is truncated, deleted or re-created. Read windows live on
     * the HANDLES, which the VFS does not own or track — a path-keyed truncate therefore
     * has no way to reach the window another open cursor is holding, and that window can
     * cover bytes that no longer exist. Stamping every window with the epoch and
     * rejecting a stale stamp is the reach, at the cost of one integer compare per read.
     *
     * PER PATH, not global. A global counter means any file the game creates or truncates —
     * a profile, a log, a shader cache, written continuously — discards the read window of
     * every OTHER open handle, including the multi-gigabyte archive being streamed from. The
     * per-read cost the global version avoided is paid once per handle instead: a handle
     * holds its path's epoch cell, so the check stays a property compare.
     */
    private windowEpochs = new Map<string, { e: number }>();

    currentDir = "C:\\";
    /** The folder of the program that the bundle starts, with its backslash. */
    programDir = "";
    /** When set, D:\ (the CD-ROM drive) is redirected to this guest path. See manifest emulator.cdPath. */
    private cdRedirect: string | null = null;
    /** The disc's volume label, as GetVolumeInformation reports it for D:\. See manifest emulator.cdLabel. */
    private cdVolumeLabel: string | null = null;

    async describeOverlay(): Promise<string[]> {
        return this.overlay ? this.overlay.describeEntries() : [];
    }

    /** Overlay (game save tree) writes not yet durable in OPFS. */
    pendingOverlayWrites(): number {
        return this.overlay?.pendingWriteCount() ?? 0;
    }

    overlayWriteProgress(): number {
        return this.overlay?.writeProgress ?? 0;
    }

    unsavedOverlayFiles(): string[] {
        return this.overlay?.unsavedFiles() ?? [];
    }

    /** A composite operation must still own the same ROM and writable tree after each yield. */
    get mountGeneration(): number { return this.mountVersion; }

    private checkMount(generation: number): void {
        if (generation !== this.mountVersion) throw new DOMException("VFS: filesystem changed", "AbortError");
    }

    async detachOverlay(): Promise<void> {
        const previous = this.overlay;
        this.mountVersion++;
        this.overlay = null;
        this.overlayGameId = null;
        this.romWhiteouts.clear();
        this.windowEpochs.clear();
        await previous?.close();
    }

    /**
     * Open the writable overlay for a game's container (bottleship/games/<containerDir>/overlay/).
     * On a game switch (different gameId) the previous overlay is closed and re-rooted, so game B
     * never sees game A's written files (per-game isolation). gameId is the namespaced container key.
     */
    async initOverlay(gameId: string): Promise<void> {
        if (this.overlay && this.overlayGameId === gameId) return;
        const closing = this.detachOverlay();
        const generation = this.mountVersion;
        await closing;
        const overlay = new OpfsOverlay();
        await overlay.initialize(gameId);
        if (generation !== this.mountVersion) {
            await overlay.close();
            throw new Error("VFS: filesystem changed while opening overlay");
        }
        this.mountVersion++;
        this.overlay = overlay;
        this.overlayGameId = gameId;
    }

    reset(): void {
        this.mountVersion++;
        this.romArchive = null;
        this.romIndex.clear();
        this.romSpelling.clear();
        this.romDirs.clear();
        this.romChildren.clear();
        this.romCache.clear();
        this.romWhiteouts.clear();
        this.romLoadPromises.clear();
        this.romPinned.clear();
        this.romPinnedBytes = 0;
        // Per-game path state must not leak across a game switch.
        this.currentDir = "C:\\";
        this.programDir = "";
        this.cdRedirect = null;
        this.cdVolumeLabel = null;
    }

    mountRom(archive: ZipArchive, romPrefix: string, index: Map<string, ZipEntry>): void {
        this.mountVersion++;
        this.romCache.clear();
        this.romLoadPromises.clear();
        this.romArchive = archive;
        this.romPrefix = romPrefix.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
        
        // Build case-insensitive index
        this.romIndex.clear();
        this.romSpelling.clear();
        this.romDirs.clear();
        this.romChildren.clear();
        this.romWhiteouts.clear();
        this.romPinned.clear();
        this.romPinnedBytes = 0;
        let compressedEntries = 0;
        let firstCompressedName: string | null = null;
        let firstCompressedMethod: number | null = null;
        for (const [key, entry] of index) {
            const spelled = canonicalRomRel(key), lowerKey = spelled.toLowerCase();
            this.romIndex.set(lowerKey, entry);
            if (spelled !== lowerKey && this.romEntryOriginalRel(entry, lowerKey) === lowerKey) this.romSpelling.set(lowerKey, spelled);
            // Record every parent directory (and explicit dir entries) for O(1) lookup.
            const normKey = lowerKey.replace(/\/+$/, "");
            const dirPath = entry.isDirectory
                ? normKey
                : (normKey.includes("/") ? normKey.replace(/\/[^/]*$/, "") : "");
            let dir = dirPath;
            while (dir && !this.romDirs.has(dir)) {
                this.romDirs.add(dir);
                const slash = dir.lastIndexOf("/");
                dir = slash === -1 ? "" : dir.slice(0, slash);
            }
            this.indexRomChildren(lowerKey, entry);
            if (!entry.isDirectory && !isRangeReadableEntry(entry)) {
                compressedEntries++;
                if (firstCompressedName === null) {
                    firstCompressedName = entry.name;
                    firstCompressedMethod = entry.compression;
                }
            }
        }
        
        if (compressedEntries > 0) {
            const message =
                `Invalid WGB archive: found ${compressedEntries} compressed ZIP entr` +
                `${compressedEntries === 1 ? "y" : "ies"} ` +
                `(first="${firstCompressedName ?? "n/a"}", method=${firstCompressedMethod ?? -1}). ` +
                `BottleShip expects WGB entries STORED (method=0), block-indexed DEFLATE or indexed audio (see docs/bundles.md). ` +
                `Compressed entries without a block index or audio index force full decompression and break deterministic range reads. ` +
                `Repack archive with STORE-only entries, or block-compress it with tools/wgb-compress.ts, and retry.`;
            Logger.error(LogCategory.SYSTEM, `VFS: ${message}`);
            throw new Error(message);
        }
        Logger.verbose(LogCategory.SYSTEM, `VFS: ROM mounted, prefix="${this.romPrefix}", index size=${this.romIndex.size}`);
        //const files = Array.from(this.romIndex.keys()).sort();
        //Logger.log(LogCategory.SYSTEM, `VFS: ROM files list (${files.length} files):`);
    }

    async ensureOverlayIndex(): Promise<void> {
        if (!this.overlay) return;
        await this.overlay.loadIndex();
    }

    /** Files of the program whose names `read` reads differently get those names. Call it before the program runs. */
    async restoreStoredNames(read: StoredTextReader): Promise<void> {
        await this.overlay?.restoreNames(read);
    }

    /**
     * After mountRom: files that the game wrote over another version of a file than the one that is mounted
     * now wait until theirs is back (layer-saves.ts). `covered` has the bundle's own file for every path
     * that the content layers change. Returns the paths that were put aside.
     */
    async settleWrittenFiles(covered: ReadonlyMap<string, ZipEntry | undefined> = new Map()): Promise<string[]> {
        const versionOf = (entry: ZipEntry | undefined) => entry ? layerStamp(entry).join("-") : "none";
        return await this.overlay?.settleFiles(
            new Map([...covered].map(([path, own]) => [toKey(`C:\\${path}`), versionOf(own)])),
            key => versionOf(this.romIndex.get(this.relRomPath(key).toLowerCase())),
        ) ?? [];
    }

    /** Install the per-game persist/ephemeral policy on the active overlay. */
    setPathPolicy(policy: PathPolicy): void {
        if (this.overlay) this.overlay.setPolicy(policy);
    }

    resolvePath(path: string): string {
        // CRT callers can pass an extended drive path directly, without the
        // Win32 file-name reader. Keep UNC, device and drive-relative names separate.
        const local = path.startsWith("\\\\?\\") && /^[A-Za-z]:\\/.test(path.slice(4)) ? path.slice(4) : path;
        const trimmed = local.trim().replace(/\//g, "\\");
        const driveRelative = trimmed.match(/^([A-Za-z]):(.*)$/);

        let absolute: string;
        if (driveRelative) {
            const drive = driveRelative[1].toUpperCase();
            const tail = driveRelative[2];

            if (tail.startsWith("\\")) {
                // Drive-rooted path, e.g. C:\foo
                absolute = `${drive}:${tail}`;
            } else {
                // Drive-relative path, e.g. C:foo -> current directory on drive C + foo
                const currentDirOnDrive = this.currentDir.toUpperCase().startsWith(`${drive}:\\`)
                    ? this.currentDir
                    : `${drive}:\\`;
                if (!tail) {
                    absolute = currentDirOnDrive;
                } else {
                    const base = currentDirOnDrive.endsWith("\\") ? currentDirOnDrive : `${currentDirOnDrive}\\`;
                    absolute = `${base}${tail}`;
                }
            }
        } else {
            absolute = trimmed.startsWith("\\")
                ? `C:${trimmed}`
                : `${this.currentDir}${trimmed}`;
        }
        // Redirect the CD-ROM drive: D:\<rest> → <cdRedirect>\<rest> (see manifest emulator.cdPath).
        // Lets one C:-mounted bundle serve both the install dir and the "CD" a run-from-CD game scans.
        if (this.cdRedirect && absolute.length >= 2 && (absolute[0] === "D" || absolute[0] === "d") && absolute[1] === ":") {
            absolute = this.cdRedirect + absolute.slice(2);
        }
        const full = normalizePath(absolute);
        return full.includes("~") ? this.romPathNames(full, false) : full;
    }

    private readonly aliases = new WeakMap<RomDirNode, ReturnType<typeof romAliases>>();

    /** No new aliases for writable files. Rebuild the same ROM names after restore. */
    romPathNames(path: string, shorten: boolean): string {
        if (!/^c:\\/i.test(path)) return path;
        let dir = "", parent = "C:\\";
        const output: string[] = [];
        for (const part of path.slice(3).split("\\")) {
            const node = this.romChildren.get(dir);
            let name = part, display = part;
            if (node && (shorten || part.includes("~"))) {
                let table = this.aliases.get(node);
                if (!table) {
                    table = romAliases(node.names.map(n => n.slice(n.lastIndexOf("/") + 1)));
                    this.aliases.set(node, table);
                }
                const alias = shorten ? table.short.get(part.toUpperCase()) : part;
                if (alias && table.long.has(alias.toUpperCase()) &&
                    !this.overlay?.listDirectory(parent).some(e => e.name.toUpperCase() === alias.toUpperCase())) {
                    name = table.long.get(alias.toUpperCase())!;
                    display = shorten ? alias : name;
                }
            }
            output.push(display);
            dir = (dir ? dir + "/" : "") + name.toLowerCase();
            parent += name + "\\";
        }
        return path.slice(0, 3) + output.join("\\");
    }

    /** The label of the disc in D:\, reported as given; null or blank means the generic one. */
    setCdVolumeLabel(label: string | null): void {
        this.cdVolumeLabel = label && label.trim() ? label : null;
    }

    getCdVolumeLabel(): string | null {
        return this.cdVolumeLabel;
    }

    /** Redirect the CD-ROM drive (D:\) into the ROM at a guest path; null disables. */
    setCdRedirect(guestPath: string | null): void {
        this.cdRedirect = guestPath && guestPath.trim() ? guestPath.trim().replace(/[\\/]+$/, "") : null;
    }

    /**
     * Fast synchronous check if file exists in ROM
     * Used for fast-path in CreateFileA
     */
    hasRomFile(path: string): boolean {
        const full = this.resolvePath(path);
        const relRom = this.relRomPath(full);
        return !this.isRomWhiteout(full) && this.romIndex.has(relRom.toLowerCase());
    }

    /**
     * True when the path resolves to a stored file (ROM/overlay) or a virtual HLE system file.
     * Use for GetFileAttributes / _access / SearchPath instead of hasRomFile alone.
     */
    fileExists(path: string): boolean {
        const full = normalizePath(this.resolvePath(path));
        if (this.directoryExists(full)) return false;
        if (this.resolveStoredFile(full)) return true;
        return isVirtualHleSystemFile(full);
    }

    /**
     * The directory entry a real install has for a file of the system directory that is not stored
     * under this path: an HLE system DLL (ddraw.dll), or a file the package keeps in the directory
     * of the other Windows line (SYSTEM for SYSTEM32) — the stat-shaped counterpart of fileExists.
     * Kept apart from statEntry, which names STORED files the loader may map.
     */
    statVirtualSystemFile(path: string): VfsEntry | null {
        const full = normalizePath(this.resolvePath(path));
        if (this.directoryExists(full)) return null;
        const stored = this.resolveStoredFile(full);
        if (stored) {
            const entry = stored.path.toLowerCase() === full.toLowerCase() ? null : this.statEntry(stored.path);
            return entry && { ...entry, path: full };
        }
        if (!isVirtualHleSystemFile(full)) return null;
        const name = full.slice(full.lastIndexOf("\\") + 1).toLowerCase();
        return { path: full, name, kind: "file", size: VIRTUAL_HLE_DLL_SIZE, source: "rom" };
    }

    /** Resolve a stored file (ROM/overlay), trying Win9x/NT system-directory aliases. */
    resolveStoredFile(fullPath: string): { path: string; source: "rom" | "overlay" } | null {
        const normalized = normalizePath(fullPath);
        for (const candidate of expandFileLookupPaths(normalized)) {
            if (this.overlay?.hasFile(candidate)) {
                const resolved = this.overlay.resolveExistingPath(candidate) ?? candidate;
                return { path: resolved, source: "overlay" };
            }
            if (this.isRomWhiteout(candidate)) continue;
            const rel = this.relRomPath(candidate).toLowerCase();
            if (this.romIndex.has(rel)) {
                return { path: normalizePath(candidate), source: "rom" };
            }
        }
        return null;
    }

    /**
     * Synchronous open for CRT/Win16 paths. OPEN_EXISTING hits ROM/overlay directly;
     * create dispositions register the file in overlay immediately and flush to OPFS async.
     * Returns null when overlay is unavailable or CREATE_NEW would clobber an existing file.
     */
    openSync(path: string, access: number, disposition: number): VfsFileHandle | null {
        const full = this.resolvePath(path);
        const relRom = this.relRomPath(full);
        const existsInRom = !this.isRomWhiteout(full) && this.romIndex.has(relRom.toLowerCase());
        const createDisposition = disposition >>> 0;
        const hasOverlay = this.overlay?.hasFile(full) ?? false;

        if (createDisposition === 3) {
            if (!this.parentDirectoryExists(full)) {
                Logger.verbose(LogCategory.SYSTEM, `VFS: openSync("${path}") OPEN_EXISTING parent missing for "${full}"`);
                return null;
            }
            if (existsInRom && hasOverlay) {
                const overlayPath = this.overlay!.resolveExistingPath(full) ?? full;
                Logger.verbose(LogCategory.SYSTEM, `VFS: openSync("${path}") -> overlay (overlay takes priority over ROM)`);
                return this.opened({ kind: "file" as const, path: overlayPath, position: 0, access, source: "overlay" });
            }
            if (hasOverlay) {
                const overlayPath = this.overlay!.resolveExistingPath(full) ?? full;
                Logger.verbose(LogCategory.SYSTEM, `VFS: openSync("${path}") -> found in overlay`);
                return this.opened({ kind: "file" as const, path: overlayPath, position: 0, access, source: "overlay" });
            }
            if (existsInRom) {
                Logger.verbose(LogCategory.SYSTEM, `VFS: openSync("${path}") -> found in ROM as "${relRom}"`);
                return this.opened({ kind: "file" as const, path: full, position: 0, access, source: "rom" });
            }
            Logger.verbose(LogCategory.SYSTEM, `VFS: openSync("${path}") -> NOT found (relRom="${relRom}", existsInRom=${existsInRom})`);
            return null;
        }

        if (!this.overlay) {
            Logger.verbose(LogCategory.SYSTEM, `VFS: openSync("${path}") create disposition=${createDisposition} failed: overlay not initialized`);
            return null;
        }

        if (!this.parentDirectoryExists(full)) {
            Logger.verbose(LogCategory.SYSTEM, `VFS: openSync("${path}") create disposition=${createDisposition} parent missing for "${full}"`);
            return null;
        }

        if (createDisposition === 1) {
            if (hasOverlay || existsInRom) {
                Logger.verbose(LogCategory.SYSTEM, `VFS: openSync("${path}") CREATE_NEW failed: file already exists`);
                return null;
            }
            this.clearRomWhiteout(full);
            this.resetOverlayFileSync(full, false);
            Logger.verbose(LogCategory.SYSTEM, `VFS: openSync("${path}") -> CREATE_NEW overlay`);
            return this.opened({ kind: "file" as const, path: full, position: 0, access, source: "overlay" });
        }

        if (createDisposition === 2) {
            this.clearRomWhiteout(full);
            this.resetOverlayFileSync(full, hasOverlay || existsInRom);
            // Truncation over a ROM file must mask it (empty read, overlay size). See shadowed set.
            if (existsInRom) this.overlay.markShadowed(full);
            Logger.verbose(LogCategory.SYSTEM, `VFS: openSync("${path}") -> CREATE_ALWAYS overlay`);
            return this.opened({ kind: "file" as const, path: full, position: 0, access, source: "overlay" });
        }

        if (createDisposition === 4) {
            if (!hasOverlay && !existsInRom) {
                this.clearRomWhiteout(full);
                this.resetOverlayFileSync(full, false);
            }
            const source = hasOverlay ? "overlay" : (existsInRom ? "rom" : "overlay");
            const resolvedPath = source === "overlay"
                ? (this.overlay.resolveExistingPath(full) ?? full)
                : full;
            Logger.verbose(LogCategory.SYSTEM, `VFS: openSync("${path}") -> OPEN_ALWAYS source=${source}`);
            return this.opened({ kind: "file" as const, path: resolvedPath, position: 0, access, source });
        }

        if (createDisposition === 5) {
            if (!hasOverlay && !existsInRom) {
                Logger.verbose(LogCategory.SYSTEM, `VFS: openSync("${path}") TRUNCATE_EXISTING failed: file not found`);
                return null;
            }
            this.clearRomWhiteout(full);
            this.resetOverlayFileSync(full, true);
            if (existsInRom) this.overlay.markShadowed(full);
            Logger.verbose(LogCategory.SYSTEM, `VFS: openSync("${path}") -> TRUNCATE_EXISTING overlay`);
            return this.opened({ kind: "file" as const, path: full, position: 0, access, source: "overlay" });
        }

        return null;
    }

    /**
     * Every exit of open/openSync that hands back a handle. An overlay file's sync access
     * handle is opened ASYNCHRONOUSLY, so a first read that finds none has to park the
     * guest thread — a cost the guest pays inside ReadFile, where the CRT's own opens have
     * no async escape at all. Starting it here overlaps it with whatever the guest does
     * between open and read; the read path is unchanged and still parks if it loses the
     * race. READ-ONLY intent only: the handle is an exclusive lock, so warming one for an
     * open that may also write (an "r+b" is GENERIC_READ|GENERIC_WRITE) just takes a lock
     * the first write has to break — through createWritable's NoModificationAllowedError.
     */
    private opened(handle: VfsFileHandle): VfsFileHandle {
        censusOpen(handle.path);
        if (handle.source === "overlay"
            && (handle.access & GENERIC_READ) !== 0 && (handle.access & GENERIC_WRITE) === 0) {
            this.overlay?.prewarmSyncHandle(handle.path);
        }
        return handle;
    }

    /**
     * The two content-reset chokepoints (create-fresh / truncate-to-zero). Both bump the
     * window epoch: any read window another open handle holds on this path now describes
     * a file that no longer exists, and the VFS cannot reach those handles directly.
     */
    private resetOverlayFileSync(full: string, existed: boolean): void {
        this.bumpWindowEpoch(full);
        this.overlay!.prepareCreateSync(full);
        this.noteWritten(full, !existed);
        if (existed) publishFsChange(full, FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE);
        else publishFsChange(full, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_ACTION_ADDED);
    }

    private async resetOverlayFile(overlay: OpfsOverlay, full: string, existed: boolean): Promise<void> {
        this.bumpWindowEpoch(full);
        await overlay.truncateFile(full);
        this.noteWritten(full, !existed);
        if (existed) publishFsChange(full, FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE);
        else publishFsChange(full, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_ACTION_ADDED);
    }

    /** Parent directory must exist before CreateFile (Windows does not mkdir implicitly). */
    parentDirectoryExists(fullPath: string): boolean {
        const normalized = normalizePath(fullPath);
        const lastSlash = normalized.lastIndexOf("\\");
        if (lastSlash <= 2) {
            return true; // C:\file — drive root always exists
        }
        const parent = normalized.slice(0, lastSlash);
        return this.directoryExists(parent);
    }

    /**
     * The Win32 error for a resolved path where nothing is: ERROR_INVALID_NAME, ERROR_PATH_NOT_FOUND or
     * ERROR_FILE_NOT_FOUND. NT follows the path name by name and stops at the first that is wrong or missing.
     */
    missingError(fullPath: string): number {
        const wrong = fullPath.search(/[*?<>|"]/);
        if (wrong >= 0) return this.parentDirectoryExists(fullPath.slice(0, wrong + 1)) ? 123 : 3;
        return this.parentDirectoryExists(fullPath) ? 2 : 3;
    }

    /**
     * Map a failed open to a Win32 error code (GetLastError after INVALID_HANDLE_VALUE).
     */
    classifyOpenFailure(path: string, disposition: number): number {
        const full = this.resolvePath(path);
        const disp = disposition >>> 0;
        if (!this.parentDirectoryExists(full)) {
            return 3; // ERROR_PATH_NOT_FOUND
        }
        if (!this.overlay && disp !== 3) {
            return 5; // ERROR_ACCESS_DENIED
        }
        // A directory is not openable as a file: ERROR_ACCESS_DENIED, never "not found".
        // Callers probe for a folder exactly this way and create it only on "not found".
        if (this.directoryExists(full)) {
            return 5;
        }
        const relRom = this.relRomPath(full).toLowerCase();
        const existsInRom = !this.isRomWhiteout(full) && this.romIndex.has(relRom);
        const hasOverlay = this.overlay?.hasFile(full) ?? false;
        if (disp === 3) {
            return 2; // ERROR_FILE_NOT_FOUND
        }
        if (disp === 1 && (hasOverlay || existsInRom)) {
            return 183; // ERROR_ALREADY_EXISTS
        }
        if (disp === 5 && !hasOverlay && !existsInRom) {
            return 2; // ERROR_FILE_NOT_FOUND
        }
        return 2;
    }

    /**
     * Synchronous CreateDirectory — registers the directory in overlay index immediately
     * (Windows-visible before the call returns). OPFS persistence is scheduled async.
     */
    createDirectorySync(path: string): { ok: true } | { ok: false; error: number } {
        const full = normalizePath(this.resolvePath(path));
        if (/^[A-Za-z]:\\$/.test(full)) {
            // ERROR_ACCESS_DENIED. No installer puts a game into the root of a drive, but some bundles do. For such a game
            // the root is its own folder, and creating that to be sure must say ERROR_ALREADY_EXISTS.
            return { ok: false, error: full.toLowerCase() === this.programDir.toLowerCase() ? 183 : 5 };
        }
        if (this.overlay?.hasFile(full) || this.hasRomFile(full) || this.directoryExists(full)) {
            return { ok: false, error: 183 }; // ERROR_ALREADY_EXISTS
        }
        const error = this.missingError(full);
        if (error !== 2) return { ok: false, error };
        if (!this.overlay) {
            return { ok: false, error: 5 }; // ERROR_ACCESS_DENIED
        }
        this.overlay.registerDirectorySync(full);
        this.overlay.ensureDirectory(full).catch((e) => {
            Logger.error(LogCategory.SYSTEM, `VFS: ensureDirectory("${full}") failed: ${e}`);
        });
        this.noteWritten(full, true);
        publishFsChange(full, FILE_NOTIFY_CHANGE_DIR_NAME, FILE_ACTION_ADDED);
        return { ok: true };
    }

    async createDirectory(path: string): Promise<boolean> {
        const result = this.createDirectorySync(path);
        if (!result.ok) {
            return false;
        }
        const full = this.resolvePath(path);
        if (this.overlay) {
            await this.overlay.ensureDirectory(full);
        }
        return true;
    }

    /**
     * mkdir -p for the PARENT directory of a file path: create the path's
     * directory and every missing ancestor. For EMULATOR-SIDE file injection
     * only (manifest writeFiles) — i.e. setup-time
     * conveniences that mirror what a real installer would do. The guest's own
     * CreateFile path stays faithful Win32 (ERROR_PATH_NOT_FOUND when a parent
     * dir is missing); do NOT route guest calls through here.
     *
     * Walks components top-down so each parent exists before its child is
     * created; createDirectorySync is idempotent (ALREADY_EXISTS is ignored).
     */
    ensureParentDirsSync(filePath: string): void {
        const full = normalizePath(this.resolvePath(filePath));
        const lastSlash = full.lastIndexOf("\\");
        if (lastSlash <= 2) return; // file sits directly in the drive root
        this.ensureDirTreeSync(full.slice(0, lastSlash));
    }

    /**
     * mkdir -p for a DIRECTORY path: create it and every missing ancestor. Same
     * emulator-side-injection caveat as ensureParentDirsSync — recreates what a real
     * installer laid down (manifest createDirs); guest calls stay faithful Win32.
     */
    ensureDirTreeSync(dirPath: string): void {
        const full = normalizePath(this.resolvePath(dirPath));
        const driveMatch = full.match(/^([A-Za-z]:)\\(.+)$/);
        if (!driveMatch) return;
        let cur = driveMatch[1];
        for (const part of driveMatch[2].split("\\").filter(Boolean)) {
            cur += "\\" + part;
            this.createDirectorySync(cur); // idempotent: ALREADY_EXISTS is fine
        }
    }

    async open(path: string, access: number, disposition: number): Promise<VfsFileHandle | null> {
        Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}", access=0x${access.toString(16)}, disposition=0x${disposition.toString(16)}) starting`);
        try {
            // Try sync fast-path first
            const syncResult = this.openSync(path, access, disposition);
            if (syncResult !== null) {
                Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") completed via sync fast-path, source=${syncResult.source}`);
                return syncResult;
            }

            // Async path for other dispositions
            Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") using async path`);
            const full = this.resolvePath(path);
            const overlay = this.overlay;
            const relRom = this.relRomPath(full);
            const existsInOverlay = overlay?.hasFile(full) ?? false;
            const existsInRom = !this.isRomWhiteout(full) && this.romIndex.has(relRom.toLowerCase());
            const createDisposition = disposition >>> 0;

            if (createDisposition === 3 && !this.parentDirectoryExists(full)) {
                Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") OPEN_EXISTING parent missing`);
                return null;
            }
            if (createDisposition !== 3 && !this.parentDirectoryExists(full)) {
                Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") create disposition=${createDisposition} parent missing`);
                return null;
            }

            Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") -> full="${full}", relRom="${relRom}", existsInOverlay=${existsInOverlay}, existsInRom=${existsInRom}, disposition=${createDisposition}`);

            if (createDisposition === 1) {
                // CREATE_NEW
                if (existsInOverlay || existsInRom) {
                    Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") CREATE_NEW failed: file already exists`);
                    return null;
                }
                Logger.warn(LogCategory.SYSTEM, `VFS: open("${path}") CREATE_NEW not fully handled in async path`);
            }
            if (createDisposition === 2) {
                // CREATE_ALWAYS
                if (!overlay) {
                    Logger.error(LogCategory.SYSTEM, `VFS: open("${path}") CREATE_ALWAYS failed: overlay not initialized`);
                    return null;
                }
                Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") CREATE_ALWAYS: calling truncateFile`);
                this.clearRomWhiteout(full);
                await this.resetOverlayFile(overlay, full, existsInOverlay || existsInRom);
                if (existsInRom) overlay.markShadowed(full);
                Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") CREATE_ALWAYS: truncateFile completed`);
                return this.opened({ kind: "file", path: full, position: 0, access, source: "overlay" });
            }
            if (createDisposition === 3) {
                // OPEN_EXISTING - must exist
                if (!existsInOverlay && !existsInRom) {
                    Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") OPEN_EXISTING failed: file not found`);
                    
                    // Diagnostic: Search for this filename in any ROM directory
                    const fileName = path.split(/[\\/]/).pop()?.toLowerCase();
                    if (fileName) {
                        const matches = Array.from(this.romIndex.keys()).filter(k => k.toLowerCase().endsWith("/" + fileName) || k.toLowerCase() === fileName);
                        if (matches.length > 0) {
                            Logger.verbose(LogCategory.SYSTEM, `VFS: Diagnostic - Found potential matches in ROM: ${matches.join(", ")}`);
                        }
                    }
                    
                    return null;
                }
                const source = existsInOverlay ? "overlay" : "rom";
                Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") OPEN_EXISTING: returning handle, source=${source}`);
                const resolvedPath = source === "overlay"
                    ? (overlay?.resolveExistingPath(full) ?? full)
                    : full;
                return this.opened({ kind: "file", path: resolvedPath, position: 0, access, source });
            }

            if (createDisposition === 4) {
                // OPEN_ALWAYS - open if exists, create if not
                Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") OPEN_ALWAYS: checking if file exists`);
                if (!overlay) {
                    Logger.error(LogCategory.SYSTEM, `VFS: open("${path}") OPEN_ALWAYS failed: overlay not initialized`);
                    return null;
                }
                if (!existsInOverlay && !existsInRom) {
                    Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") OPEN_ALWAYS: file doesn't exist, creating via truncateFile`);
                    this.clearRomWhiteout(full);
                    await this.resetOverlayFile(overlay, full, false);
                    Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") OPEN_ALWAYS: truncateFile completed`);
                } else {
                    Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") OPEN_ALWAYS: file exists, opening without truncate`);
                }
                const source = existsInOverlay ? "overlay" : (existsInRom ? "rom" : "overlay");
                Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") OPEN_ALWAYS: returning handle, source=${source}`);
                const resolvedPath = source === "overlay"
                    ? (overlay.resolveExistingPath(full) ?? full)
                    : full;
                return this.opened({ kind: "file", path: resolvedPath, position: 0, access, source });
            }
            if (createDisposition === 5) {
                // TRUNCATE_EXISTING - file must exist, truncate to 0
                Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") TRUNCATE_EXISTING: checking if file exists`);
                if (!overlay) {
                    Logger.error(LogCategory.SYSTEM, `VFS: open("${path}") TRUNCATE_EXISTING failed: overlay not initialized`);
                    return null;
                }
                if (!existsInOverlay && !existsInRom) {
                    Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") TRUNCATE_EXISTING failed: file doesn't exist`);
                    return null;
                }
                Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") TRUNCATE_EXISTING: calling truncateFile`);
                this.clearRomWhiteout(full);
                await this.resetOverlayFile(overlay, full, true);
                if (existsInRom) overlay.markShadowed(full);
                Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") TRUNCATE_EXISTING: truncateFile completed`);
                return this.opened({ kind: "file", path: full, position: 0, access, source: "overlay" });
            }

            // Default case (shouldn't reach here for valid dispositions)
            Logger.warn(LogCategory.SYSTEM, `VFS: open("${path}") unhandled disposition=${createDisposition}, using default logic`);
            const source = existsInOverlay ? "overlay" : (existsInRom ? "rom" : "overlay");
            if (source === "overlay" && overlay && !existsInOverlay) {
                Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") default case: creating file via truncateFile`);
                this.clearRomWhiteout(full);
                await this.resetOverlayFile(overlay, full, false);
            }
            Logger.verbose(LogCategory.SYSTEM, `VFS: open("${path}") default case: returning handle, source=${source}`);
            const resolvedPath = source === "overlay"
                ? (overlay?.resolveExistingPath(full) ?? full)
                : full;
            return this.opened({ kind: "file", path: resolvedPath, position: 0, access, source });
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `VFS: open("${path}", access=0x${access.toString(16)}, disposition=0x${disposition.toString(16)}) failed: ${e}`);
            throw e;
        }
    }

    /**
     * Synchronous version of read for fast-path scenarios (e.g. cached ROM files)
     */
    readSync(handle: VfsFileHandle, length: number, policy: IoReadPolicy = "may-block"): Uint8Array | null {
        if (handle.io) return null;
        const t0 = performance.now();
        const pos = handle.position;
        const previousPolicy = enterIoReadPolicy(policy);
        let r: Uint8Array | null;
        try { r = this.readSyncInner(handle, length); } finally { restoreIoReadPolicy(previousPolicy); }
        censusSync(handle.path, r ? r.length : 0, performance.now() - t0, this.lastSyncArm, r !== null,
            pos, this.censusSizeOf);
        return r;
    }

    /** Bound once so the census can size a path without importing the VFS. */
    private readonly censusSizeOf = (p: string): number => {
        try { return this.getFileSize(p); } catch { return 0; }
    };

    private readSyncInner(handle: VfsFileHandle, length: number): Uint8Array | null {
        this.lastSyncArm = null;
        const buffered = this.readFromHandleBuffer(handle, length);
        if (buffered !== null) {
            this.maybeSchedulePrefetch(handle);
            this.lastSyncArm = "hitHandleWindow";
            return buffered;
        }

        if (this.sourceOf(handle) === "rom") {
            const rom = this.readRomSync(handle, length);
            if (rom !== null) return rom;
        }

        // Overlay: try cached sync handle
        if (handle.source === "overlay" && this.overlay) {
            const merged = this.readOverlayRomUnderlaySync(handle.path, handle.position, length);
            if (merged !== null) {
                this.advanceCursor(handle, merged.length);
                this.lastSyncArm = "hitOverlaySync";
                return merged;
            }
            const data = this.overlay.readFileSyncVia(handle.path, handle.position, length);
            if (data !== null) {
                this.advanceCursor(handle, data.length);
                this.lastSyncArm = "hitOverlaySync";
                return data;
            }
        }
        return null;
    }

    /**
     * The ROM arm of the sync ladder, shared by readSync and readIntoSync so the two
     * cannot drift (they had: only one of them installed a window, and only one of them
     * treated an empty range read as the EOF it is). Returns the bytes for this read —
     * empty at EOF — or null when nothing below can answer synchronously.
     *
     * Sets `lastSyncArm` itself, since it is the branch that knows which arm ran.
     */
    private readRomSync(handle: VfsFileHandle, length: number): Uint8Array | null {
        const rel = this.relRomPath(handle.path).toLowerCase();
        const cached = this.romPinned.get(rel) ?? this.romCache.get(rel);
        if (cached) {
            const offset = handle.position;
            this.lastSyncArm = "hitRomCache";
            if (offset >= cached.byteLength) return new Uint8Array();
            const data = cached.subarray(offset, Math.min(cached.byteLength, offset + length));
            this.advanceCursor(handle, data.length);
            this.installWindow(handle, cached, 0, this.epochOf(handle));
            return data;
        }

        // Large uncached STORED ROM entries: sync range read (BufferSource WGB cache).
        const entry = this.romIndex.get(rel);
        if (!entry || !this.romArchive || !isRangeReadableEntry(entry)) return null;

        // A run of small sequential reads (a pak read record-by-record) would otherwise
        // re-cross VFS → ZipArchive → source once per read. Widen to the readahead chunk
        // and publish it as this handle's window, which is what the async path already
        // does — the run's remaining reads are then served out of RAM by the window arm
        // above, and that arm is also the only one that arms the async prefetch.
        //
        // Not for a handle that has DEMONSTRATED random access: widening a scattered read
        // makes the transport below fault blocks past it that nobody will consume. A
        // handle that has not read yet is not evidence of either pattern, and gating on
        // that alone would leave the first read of every scan narrow — which is the
        // mistake §4.3 of the perf plan records at the transport layer. The `sequential`
        // HINT keeps NT's stricter two-contiguous-requests test, since that one steers
        // speculation below this layer.
        const sequential = this.isSequentialRead(handle);
        const epoch = this.epochOf(handle);
        // A/B kill-switch: globalThis.__noRomReadWindow restores the un-widened read.
        const widen = !(globalThis as { __noRomReadWindow?: boolean }).__noRomReadWindow
            && (sequential || handle.lastReadEnd === undefined);
        const want = widen ? Math.max(length, syncWidenTarget(entry, handle.position, length)) : length;
        const data = this.romArchive.readEntryRangeSync(entry, handle.position, want, sequential);
        if (!data) return null;
        // A SHORT answer mid-file is not a small read, it is a MISS: the block cache below
        // could not serve the whole range synchronously. Returning it anyway hands the guest
        // fewer bytes than it asked for at a position where the file has more — which a
        // caller reading an archive header cannot tell from the truth, and which surfaces
        // much later as the game reporting its own assets missing. Fall through to the
        // blocking path instead, which fetches what is not resident.
        const endOfEntry = handle.position + data.byteLength >= entry.uncompressedSize;
        if (data.byteLength < length && !endOfEntry) {
            vfsIoCensus.romSyncShortFalls++;
            return null;
        }
        this.lastSyncArm = "hitRomRangeSync";
        // The window's extent is what came BACK: readEntryRangeSync clamps to the entry, and a
        // window sized from the request would then serve bytes nobody read.
        if (data.byteLength > length) this.installWindow(handle, data, handle.position, epoch);
        const out = data.subarray(0, Math.min(length, data.byteLength));
        this.advanceCursor(handle, out.length);
        return out;
    }

    /**
     * A handle's cursor, window and prefetch are shared mutable state, and the async
     * path below yields twice while holding a pre-await snapshot of the position. Two
     * guest threads on ONE handle (a loader on the level assets, an audio thread
     * streaming music out of the same archive) then double-advance the cursor and every
     * later read is served from further ahead — silently, at full length.
     *
     * NT makes this impossible: a synchronous file object serialises its I/O on the
     * file-object lock and updates CurrentByteOffset under it. Reproduce that. The SYNC
     * fast path stays outside the queue — it completes in one JS turn, so it cannot
     * interleave, and serialising it would cost without buying anything.
     */
    async read(handle: VfsFileHandle, length: number): Promise<Uint8Array> {
        if (length <= 0) {
            return new Uint8Array();
        }

        Logger.verbose(LogCategory.SYSTEM, `VFS: read(handle.path="${handle.path}", position=${handle.position}, length=${length}) starting`);
        const sync = this.readSync(handle, length, "park-preferred");
        if (sync) {
            Logger.verbose(LogCategory.SYSTEM, `VFS: read("${handle.path}") completed via sync fast-path, read ${sync.length} bytes`);
            return sync;
        }

        const generation = this.mountVersion;
        const mine = this.enqueueRead(handle, () => this.readLocked(handle, length, generation));
        // The census charges the async answer here, where the queue wait is included —
        // `readLocked` alone would price the fetch and hide the serialisation behind it.
        const t0 = performance.now();
        const pos = handle.position;
        return mine.then((d) => {
            censusAsync(handle.path, d.length, performance.now() - t0, pos, this.censusSizeOf);
            return d;
        });
    }

    private enqueueRead<T>(handle: VfsFileHandle, operation: () => Promise<T>): Promise<T> {
        const prior = handle.io ?? Promise.resolve();
        const mine = prior.then(operation, operation);
        const queued = mine.then(() => undefined, () => undefined).finally(() => {
            if (handle.io === queued) handle.io = undefined;
        });
        handle.io = queued;
        return mine;
    }

    private async readLocked(handle: VfsFileHandle, length: number, generation: number): Promise<Uint8Array> {
        this.checkMount(generation);
        // Re-check the window: a read that queued behind another one may now be a hit.
        // Deliberately the UNCENSUSED inner ladder — this read was already counted on the
        // way in, and counting the re-check would make one guest read look like two.
        const previousPolicy = enterIoReadPolicy("park-preferred");
        let sync: Uint8Array | null;
        try { sync = this.readSyncInner(handle, length); } finally { restoreIoReadPolicy(previousPolicy); }
        if (sync) return sync;

        try {
            let offset = handle.position;

            if (handle.prefetchPromise && handle.prefetchOffset !== undefined && offset >= handle.prefetchOffset) {
                // The bytes come from the promise we had BEFORE the await; its offset must
                // come from the same instant. Anything that ran during the yield may have
                // invalidated the window and scheduled a different prefetch — installing
                // these bytes under that one's offset makes the window lie, and a lying
                // window is served silently at full length by readFromHandleBuffer.
                const pending = handle.prefetchPromise;
                const prefetchOffset = handle.prefetchOffset;
                const prefetchEpoch = handle.prefetchEpoch ?? this.epochOf(handle);
                const prefetched = await pending;
                this.checkMount(generation);
                if (handle.prefetchPromise === pending) {
                    handle.prefetchPromise = null;
                    handle.prefetchOffset = undefined;
                    handle.prefetchEpoch = undefined;
                    // A truncate during the fetch makes these bytes stale; installWindow
                    // refuses them and the read falls through to a fresh fetchRange below.
                    const installed = this.installWindow(handle, prefetched, prefetchOffset, prefetchEpoch);

                    const buffered = installed ? this.readFromHandleBuffer(handle, length) : null;
                    if (buffered !== null) {
                        this.maybeSchedulePrefetch(handle);
                        Logger.verbose(LogCategory.SYSTEM, `VFS: read("${handle.path}") completed from prefetched window, read ${buffered.length} bytes, new position=${handle.position}`);
                        return buffered;
                    }
                }
            }

            // Re-read the cursor: the prefetch await above is a yield point, and the sync
            // read path is deliberately not serialised, so it may have moved.
            offset = handle.position;
            const fileSize = this.getFileSize(handle.path);
            const remaining = Math.max(0, fileSize - offset);
            if (remaining === 0) {
                return new Uint8Array();
            }

            // One-shot full-tail reads (e.g. startup asset loads) should not force
            // a 512KB prefetch window for small files.
            const isWholeTailRead = length >= remaining;
            const readSize = isWholeTailRead
                ? remaining
                : Math.max(length, VirtualFileSystem.PREFETCH_CHUNK_SIZE);
            const readEpoch = this.epochOf(handle);
            const dataWindow = await this.fetchRange(handle, offset, readSize);
            this.checkMount(generation);
            this.installWindow(handle, dataWindow, offset, readEpoch);

            const data = dataWindow.subarray(0, Math.min(length, dataWindow.byteLength));
            this.advanceCursor(handle, data.length);
            this.maybeSchedulePrefetch(handle);

            Logger.verbose(
                LogCategory.SYSTEM,
                `VFS: read("${handle.path}") completed from ${handle.source === "overlay" ? "overlay" : "ROM"} window, read ${data.length} bytes, new position=${handle.position}`
            );
            return data;
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `VFS: read("${handle.path}", position=${handle.position}, length=${length}) failed: ${e}`);
            throw e;
        }
    }

    /**
     * Synchronous read-into for fast-path (cached ROM): writes into target, returns bytes read or null if async needed.
     */
    readIntoSync(handle: VfsFileHandle, target: Uint8Array, targetOffset: number, length: number, policy: IoReadPolicy = "may-block"): number | null {
        if (handle.io) return null;
        const t0 = performance.now();
        const pos = handle.position;
        const previousPolicy = enterIoReadPolicy(policy);
        let n: number | null;
        try { n = this.readIntoSyncInner(handle, target, targetOffset, length); } finally { restoreIoReadPolicy(previousPolicy); }
        if (n && this.mapped) this.mapped.overlay(handle.path, pos, target.subarray(targetOffset, targetOffset + n));
        censusSync(handle.path, n ?? 0, performance.now() - t0, this.lastSyncArm, n !== null,
            pos, this.censusSizeOf);
        return n;
    }

    /** Which arm of the sync ladder answered the most recent readIntoSync/readSync;
     *  null means it fell through to the async path. Written by the ladder itself, so
     *  the census cannot drift from the branch that actually ran. */
    private lastSyncArm: VfsSyncArm | null = null;

    private readIntoSyncInner(handle: VfsFileHandle, target: Uint8Array, targetOffset: number, length: number): number | null {
        this.lastSyncArm = null;
        // Every file API the guest can use — kernel32 ReadFile and the CRT's fread alike —
        // funnels through here, so this is the only place that sees ALL of a guest's I/O.
        vfsTrace(handle.path, handle.position, length);
        // Check handle buffer first (works for both ROM and overlay)
        const buffered = this.readFromHandleBuffer(handle, length);
        if (buffered !== null) {
            target.set(buffered, targetOffset);
            this.maybeSchedulePrefetch(handle);
            this.lastSyncArm = "hitHandleWindow";
            return buffered.length;
        }

        if (this.sourceOf(handle) === "rom") {
            const rom = this.readRomSync(handle, length);
            if (rom !== null) {
                target.set(rom, targetOffset);
                return rom.length;
            }
        }

        // Overlay: try cached sync handle (read directly into target — zero-copy)
        if (handle.source === "overlay" && this.overlay) {
            const merged = this.readOverlayRomUnderlayIntoSync(
                handle.path, handle.position, target, targetOffset, length,
            );
            if (merged !== null) {
                this.advanceCursor(handle, merged);
                this.lastSyncArm = "hitOverlaySync";
                return merged;
            }
            const data = this.overlay.readFileSyncVia(handle.path, handle.position, length);
            if (data !== null) {
                target.set(data, targetOffset);
                this.advanceCursor(handle, data.length);
                this.lastSyncArm = "hitOverlaySync";
                return data.length;
            }
        }
        return null;
    }

    /**
     * Read directly into target buffer (no intermediate allocation). Uses chunks on async path to limit temp buffer size.
     */
    async readInto(handle: VfsFileHandle, target: Uint8Array | (() => Uint8Array), targetOffset: number, length: number): Promise<number> {
        const currentTarget = () => typeof target === "function" ? target() : target;
        const sync = this.readIntoSync(handle, currentTarget(), targetOffset, length, "park-preferred");
        if (sync !== null) {
            Logger.verbose(LogCategory.SYSTEM, `VFS: readInto("${handle.path}") sync fast-path, read ${sync} bytes`);
            return sync;
        }

        const t0 = performance.now(), pos = handle.position;
        const generation = this.mountVersion;
        // Keep the file-object queue for the entire read, including all bounded chunks.
        return this.enqueueRead(handle, async () => {
            const chunkSize = VirtualFileSystem.READ_INTO_CHUNK;
            let totalRead = 0;
            const startPos = handle.position;
            try {
                while (totalRead < length) {
                    const chunk = Math.min(chunkSize, length - totalRead);
                    const data = await this.readLocked(handle, chunk, generation);
                    this.checkMount(generation);
                    if (data.length === 0) break;
                    const to = currentTarget(), start = targetOffset + totalRead;
                    to.set(data, start);
                    this.mapped?.overlay(handle.path, startPos + totalRead, to.subarray(start, start + data.length));
                    totalRead += data.length;
                    if (data.length < chunk) break;
                }
                Logger.verbose(LogCategory.SYSTEM, `VFS: readInto("${handle.path}") async, read ${totalRead} bytes`);
                return totalRead;
            } catch (e) {
                Logger.error(LogCategory.SYSTEM, `VFS: readInto("${handle.path}", position=${startPos}, length=${length}) failed: ${e}`);
                throw e;
            }
        }).then(n => {
            censusAsync(handle.path, n, performance.now() - t0, pos, this.censusSizeOf);
            return n;
        });
    }

    /** Fill only the untouched ROM prefix that a positioned overlay write would otherwise zero. */
    private romPrefixEnd(overlay: OpfsOverlay, path: string, offset: number): number {
        return overlay.isShadowed(path) ? 0 : Math.min(offset, this.romUncompressedSize(path));
    }

    private copyRomPrefixSync(overlay: OpfsOverlay, path: string, offset: number): boolean {
        const end = this.romPrefixEnd(overlay, path, offset);
        let cursor = overlay.getSize(path) ?? 0;
        while (cursor < end) {
            const count = Math.min(end - cursor, 1024 * 1024);
            const rom: VfsFileHandle = { kind: "file", path, position: cursor, access: 0, source: "rom" };
            const bytes = this.readRomSync(rom, count);
            if (!bytes || bytes.length !== count || overlay.writeFileSync(path, cursor, bytes) !== count) return false;
            cursor += count;
        }
        return true;
    }

    private async copyRomPrefix(overlay: OpfsOverlay, path: string, offset: number): Promise<void> {
        const generation = this.mountVersion;
        for (;;) {
            const start = overlay.getSize(path) ?? 0;
            const count = Math.min(this.romPrefixEnd(overlay, path, offset) - start, 1024 * 1024);
            if (count <= 0) return;
            const bytes = await this.readRom(path, start, count);
            if (this.overlay !== overlay || this.mountVersion !== generation) {
                throw new Error(`VFS: ROM changed while preserving "${path}"`);
            }
            // Another writer may have filled the prefix or truncated the file during the read.
            const cursor = overlay.getSize(path) ?? 0;
            const end = Math.min(start + count, this.romPrefixEnd(overlay, path, offset));
            if (cursor < start || cursor >= end) continue;
            const remaining = bytes.subarray(cursor - start, end - start);
            if (remaining.length !== end - cursor || overlay.writeFileSync(path, cursor, remaining) !== remaining.length) {
                throw new Error(`VFS: could not preserve ROM prefix for "${path}"`);
            }
        }
    }

    /** Synchronous write for CRT _write paths — buffers to overlay and schedules OPFS flush. */
    writeSync(handle: VfsFileHandle, data: Uint8Array): number {
        if (!this.overlay || data.length === 0) {
            return data.length === 0 ? 0 : -1;
        }
        // Same first move as the async twin: the window predates this write, so leaving
        // it installed serves pre-write bytes to a read-after-write on this very handle
        // (fopen "r+b" → fread → fseek → fwrite → fseek → fread). Flipping `source` to
        // overlay under a still-installed whole-ROM-entry window is the same lie.
        this.invalidateReadWindow(handle);
        const appendOnly = isAppendOnlyAccess(handle.access);
        const offset = appendOnly ? this.getFileSize(handle.path) : handle.position;
        const sizeBefore = fsChangeWatched() ? this.getFileSize(handle.path) : 0;
        try {
            if (!this.copyRomPrefixSync(this.overlay, handle.path, offset)) return -1;
            const written = this.overlay.writeFileSync(handle.path, offset, data);
            if (written < 0) return -1;
            if (handle.source === "rom") handle.source = "overlay";
            this.bumpEpochOf(handle);
            if (written > 0) this.publishWrite(handle, sizeBefore, offset, data.subarray(0, written));
            // Harness fileWritten event (gated — this is the hot guest-write path).
            if (harnessBus.fileEvents && written > 0) harnessBus.emit("fileWritten", { path: handle.path, offset, length: written, sync: true });
            if (appendOnly) this.setPosition(handle, offset, 0);
            this.advanceCursor(handle, written);
            return written;
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `VFS: writeSync("${handle.path}") failed: ${e}`);
            return -1;
        }
    }

    async write(handle: VfsFileHandle, data: Uint8Array): Promise<number> {
        Logger.verbose(LogCategory.SYSTEM, `VFS: write(handle.path="${handle.path}", position=${handle.position}, size=${data.length}) starting`);
        this.invalidateReadWindow(handle);
        const overlay = this.overlay;
        if (!overlay) {
            Logger.warn(LogCategory.SYSTEM, `VFS: write("${handle.path}") failed: overlay not initialized`);
            return 0;
        }
        const appendOnly = isAppendOnlyAccess(handle.access);
        if (data.length === 0) return 0;
        try {
            const writeStart = performance.now();
            let offset = appendOnly ? this.getFileSize(handle.path) : handle.position;
            const sizeBefore = fsChangeWatched() ? this.getFileSize(handle.path) : 0;
            let payload = data;
            const generation = this.mountVersion;
            if ((overlay.getSize(handle.path) ?? 0) < this.romPrefixEnd(overlay, handle.path, offset)) {
                payload = data.slice();
                await this.copyRomPrefix(overlay, handle.path, offset);
                if (this.overlay !== overlay || this.mountVersion !== generation) {
                    throw new Error("VFS: mounted filesystem changed during write");
                }
                if (appendOnly) offset = this.getFileSize(handle.path);
            }
            // Append admission must publish its EOF extension before another writer can
            // select EOF. The existing buffered path does so in this host turn; explicit
            // flush/close retains responsibility for durable OPFS persistence.
            const written = appendOnly
                ? overlay.writeFileSync(handle.path, offset, payload)
                : await overlay.writeFile(handle.path, offset, payload);
            this.checkMount(generation);
            this.bumpEpochOf(handle);
            const writeTime = performance.now() - writeStart;
            if (written > 0) this.publishWrite(handle, sizeBefore, offset, payload.subarray(0, written));
            if (harnessBus.fileEvents && written > 0) harnessBus.emit("fileWritten", { path: handle.path, offset, length: written, sync: false });
            if (appendOnly) this.setPosition(handle, offset, 0);
            this.advanceCursor(handle, written);
            // Promote source to overlay so subsequent reads from this handle see written data
            if (handle.source === "rom") handle.source = "overlay";
            Logger.verbose(LogCategory.SYSTEM, `VFS: write("${handle.path}") completed: wrote ${written} bytes in ${writeTime.toFixed(2)}ms, new position=${handle.position}`);
            return written;
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `VFS: write("${handle.path}", position=${handle.position}, size=${data.length}) failed: ${e}`);
            throw e;
        }
    }

    /** A write always changes the last-write time; it changes the size only past the old EOF. */
    private publishWrite(handle: VfsFileHandle, sizeBefore: number, offset: number, bytes: Uint8Array): void {
        const { path, keepsWriteTime } = handle;
        this.mapped?.written(handle, offset, bytes);
        if (!keepsWriteTime) this.noteWritten(path, false);
        publishFsChange(path, FILE_NOTIFY_CHANGE_LAST_WRITE | (offset + bytes.length > sizeBefore ? FILE_NOTIFY_CHANGE_SIZE : 0));
    }

    /** The write time of a file is now, and with `made` every time of it. */
    private noteWritten(path: string, made: boolean): void {
        const { overlay } = this, now = fileTimeNow();
        if (!overlay) return;
        // A first write to a shipped file has given it an entry of the overlay, which has no times yet.
        const known = made ? { creation: now, access: now }
            : overlay.timesOf(path) ?? fileTimesOf(this.romIndex.get(this.relRomPath(this.resolvePath(path)).toLowerCase()));
        overlay.setTimes(path, { ...known, write: now });
    }

    /** Gives a file or directory new times. Zero and all ones leave a time as it is. */
    setTimes(path: string, { creation, access, write }: Readonly<FileTimes>): void {
        const full = this.resolvePath(path), known = fileTimesOf(this.statEntry(full));
        const given = (time: bigint) => time !== 0n && time !== NEVER_UPDATE_TIME;
        this.overlay?.setTimes(full, {
            creation: given(creation) ? creation : known.creation,
            access: given(access) ? access : known.access,
            write: given(write) ? write : known.write,
        });
        publishFsChange(full, (given(creation) ? FILE_NOTIFY_CHANGE_CREATION : 0)
            | (given(access) ? FILE_NOTIFY_CHANGE_LAST_ACCESS : 0) | (given(write) ? FILE_NOTIFY_CHANGE_LAST_WRITE : 0));
    }

    /** SetFileTime: `setTimes`, after which writes through this handle no longer change a write time it gave or forbade to update. */
    setTimesByHandle(handle: VfsFileHandle, times: Readonly<FileTimes>): void {
        if (times.write !== 0n) handle.keepsWriteTime = true;
        this.setTimes(handle.path, times);
    }

    /** `withBurst`: the file reaches the disk together with the files the guest saves and deletes next to it. */
    async replaceFile(path: string, bytes: Uint8Array, overwrite = true, withBurst = false): Promise<boolean> {
        const full = this.resolvePath(path);
        const overlay = this.overlay;
        if (!overlay || !this.parentDirectoryExists(full)) return false;
        const existsInRom = this.romIndex.has(this.relRomPath(full).toLowerCase());
        const visibleInRom = existsInRom && !this.isRomWhiteout(full);
        if (!overwrite && visibleInRom) return false;
        const existed = visibleInRom || overlay.hasFile(full);
        const generation = this.mountVersion;
        if (withBurst && overlay.keepsWhole(bytes.length)) {
            if (!overwrite && overlay.hasFile(full)) return false;
            overlay.replaceFileWithBurst(full, bytes);
        } else if (!await overlay.replaceFile(full, bytes, overwrite)) return false;
        this.checkMount(generation);
        this.mapped?.gone(full);
        this.bumpWindowEpoch(full);
        this.clearRomWhiteout(full);
        if (existsInRom) overlay.markShadowed(full);
        this.noteWritten(full, !existed);
        if (existed) publishFsChange(full, FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE);
        else publishFsChange(full, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_ACTION_ADDED);
        return true;
    }

    async flushFile(path: string): Promise<void> {
        if (!this.overlay) return;
        await this.overlay.flushFile(path);
    }

    holdFlush(path: string): void {
        this.overlay?.holdFlush(path);
    }

    /**
     * The guest's FlushFileBuffers: what it wrote so far is worth keeping. A file that replaces
     * another one still waits for the rest of its burst, as the disk holds the old one until then.
     */
    async commitWritten(path: string): Promise<void> {
        if (this.overlay?.replaces(path)) this.overlay.holdFlush(path);
        else await this.flushFile(path);
    }

    /** As holdFlush, but a file that is closed again and again is left to the idle commit. */
    holdFlushUnlessRepeated(path: string): void {
        this.overlay?.holdFlushUnlessRepeated(path);
    }

    setPageHidden(hidden: boolean): void {
        this.overlay?.setHidden(hidden);
    }

    async flushAll(): Promise<void> {
        if (!this.overlay) return;
        await this.overlay.flushAll();
    }

    /** `withBurst`: on disk the file goes together with the files the guest saves next to it. */
    async deleteFile(path: string, withBurst = false): Promise<boolean> {
        const full = normalizePath(this.resolvePath(path));
        if (!this.overlay) return false;
        const rel = this.relRomPath(full).toLowerCase();
        const romEntry = rel ? this.romIndex.get(rel) : undefined;
        const hasRomFile = !!romEntry && !romEntry.isDirectory && !this.romWhiteouts.has(rel);
        this.bumpWindowEpoch(full); // windows on a deleted (or now whited-out) file describe nothing
        const generation = this.mountVersion;
        const deletedOverlay = await (withBurst ? this.overlay.deleteWithBurst(full) : this.overlay.deleteFile(full));
        this.checkMount(generation);
        if (hasRomFile || deletedOverlay) this.mapped?.gone(full);
        if (hasRomFile) {
            this.romWhiteouts.add(rel);
            publishFsChange(full, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_ACTION_REMOVED);
            return true;
        }
        if (deletedOverlay) publishFsChange(full, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_ACTION_REMOVED);
        return deletedOverlay;
    }

    /**
     * Drop the user's copy-on-write copy of `path` and go back to the shipped ROM file.
     *
     * NOT the same as deleteFile, and the difference is load-bearing: a guest DeleteFile on a
     * ROM-shadowed file must leave a whiteout, or the shipped file would reappear and the
     * delete would be a lie. That is correct and stays. But "undo my override" is a different
     * operation with no spelling until now, and reaching for deleteFile to perform it leaves
     * the file GONE rather than shipped — which is silent, because the caller asked for a
     * delete and got one. Every fixture reset (a game's own written config shadowing the
     * bundle's) needs this, not that.
     *
     * Returns what actually happened, so a caller cannot mistake "nothing to revert" for
     * "reverted".
     */
    async revertToRom(path: string, timeoutMs = 4000): Promise<{ reverted: boolean; hadOverlay: boolean; hadWhiteout: boolean; romExists: boolean; blocked?: string }> {
        const full = normalizePath(this.resolvePath(path));
        const rel = this.relRomPath(full).toLowerCase();
        const romEntry = rel ? this.romIndex.get(rel) : undefined;
        const romExists = !!romEntry && !romEntry.isDirectory;
        const hadWhiteout = rel !== "" && this.romWhiteouts.has(rel);
        this.bumpWindowEpoch(full);
        // Settle the commit that may still be writing this file before removing it — a game
        // whose config is mid-flush is exactly when a fixture reset gets asked for, and racing
        // the commit leaves the delete waiting on a lock it cannot get.
        // OPFS hands `createWritable` an EXCLUSIVE lock, so settling the in-flight commit for a
        // file the RUNNING guest still holds — and then removing it — can wait indefinitely.
        // Answering "blocked" beats never answering: a verb that hangs takes the whole harness
        // chain with it and looks like a dead worker. The timeout covers BOTH steps, because the
        // settle is the one that actually stalls.
        let blocked: string | null = null;
        const overlay = this.overlay;
        const removal = overlay
            ? (async () => {
                await overlay.settlePendingFlush(full);
                const removed = await overlay.deleteFile(full);
                // Here, not after the race: a removal that outlasts the timeout still changes the file.
                if (removed && romExists) publishFsChange(full, FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE);
                else if (removed) publishFsChange(full, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_ACTION_REMOVED);
                return removed;
            })().catch((e: unknown) => {
                // The running guest still has the file open, so OPFS refuses removeEntry.
                blocked = String((e as { name?: string })?.name ?? e);
                return false;
            })
            : Promise.resolve(false);
        const hadOverlay = await Promise.race([
            removal,
            new Promise<boolean>((resolve) => setTimeout(() => { blocked = "timeout"; resolve(false); }, timeoutMs)),
        ]);
        if (hadWhiteout && !blocked) {
            this.romWhiteouts.delete(rel);
            publishFsChange(full, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_ACTION_ADDED);
        }
        return {
            reverted: !blocked && romExists && (hadOverlay || hadWhiteout),
            hadOverlay, hadWhiteout, romExists,
            ...(blocked ? { blocked } : {}),
        };
    }

    /**
     * Faithful RemoveDirectory: the directory must exist, be empty (across ROM
     * and overlay), and be overlay-backed (there is no whiteout for ROM
     * directories — removing one would need per-dir whiteout plumbing).
     * Win32 error codes: 2 FILE_NOT_FOUND / 145 DIR_NOT_EMPTY / 5 ACCESS_DENIED.
     */
    async removeDirectory(path: string): Promise<{ ok: true } | { ok: false; error: number }> {
        const full = normalizePath(this.resolvePath(path));
        if (/^[A-Za-z]:\\$/.test(full)) {
            return { ok: false, error: 5 }; // ERROR_ACCESS_DENIED — drive root
        }
        if (!this.directoryExists(full)) {
            if (this.fileExists(full)) return { ok: false, error: 267 }; // ERROR_DIRECTORY
            return { ok: false, error: this.missingError(full) };
        }
        if ((this.listDirectory(full) ?? []).length > 0) {
            return { ok: false, error: 145 }; // ERROR_DIR_NOT_EMPTY
        }
        const rel = this.relRomPath(full).toLowerCase();
        const romEntry = rel ? this.romIndex.get(rel) : undefined;
        if (romEntry?.isDirectory) {
            return { ok: false, error: 5 }; // ROM dir — no whiteout support
        }
        if (!this.overlay) {
            return { ok: false, error: 5 };
        }
        const deleted = await this.overlay.deleteDirectory(full);
        if (deleted) publishFsChange(full, FILE_NOTIFY_CHANGE_DIR_NAME, FILE_ACTION_REMOVED);
        return deleted ? { ok: true } : { ok: false, error: 5 };
    }

    /**
     * Store the executable in the overlay so it can be accessed by the game
     * (e.g., for CRC checksum verification)
     */
    async storeExecutable(data: Uint8Array, filename: string = "app.exe"): Promise<void> {
        if (!this.overlay) {
            Logger.warn(LogCategory.SYSTEM, `VFS: storeExecutable failed: overlay not initialized`);
            return;
        }
        try {
            // Ensure the file doesn't exist or is truncated
            await this.resetOverlayFile(this.overlay, filename, false);
            await this.overlay.writeFile(filename, 0, data);
            Logger.verbose(LogCategory.SYSTEM, `VFS: Stored executable "${filename}" (${data.length} bytes)`);
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `VFS: storeExecutable("${filename}") failed: ${e}`);
        }
    }

    /**
     * Truncate a file to a specific size. Used by SetEndOfFile.
     */
    async truncateAt(path: string, size: number): Promise<void> {
        if (!this.overlay) throw new Error('VFS overlay not initialized');
        const full = this.resolvePath(path);
        // Every window taken before now may cover bytes past the new EOF, including
        // windows on handles this call cannot see. Bump BEFORE the await so a read that
        // interleaves with the truncate cannot install bytes under the old epoch.
        this.bumpWindowEpoch(normalizePath(full));
        await this.copyRomPrefix(this.overlay, normalizePath(full), size);
        await this.overlay.truncateFileAt(full, size);
        this.noteWritten(full, false);
        publishFsChange(full, FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE);
        // SetEndOfFile sets the authoritative EOF; beyond it Windows reads zero, never ROM.
        // Once a ROM-backed file's end is set here, the overlay masks the ROM underlay.
        if (this.romUncompressedSize(normalizePath(full)) > 0) this.overlay.markShadowed(full);
    }

    /**
     * A second, INDEPENDENT cursor onto the same open file. Win32 operations that read a
     * file without being a read on the file object — MapViewOfFile populating a view,
     * FlushViewOfFile writing one back — must not disturb the guest's file pointer. The
     * cursor is per-handle state, so those paths take their own handle instead of
     * save/restoring the guest's around an await (during which the guest can legitimately
     * seek, and the restore then silently reverts it).
     */
    /** The handle's current byte offset (Win32 CurrentByteOffset / C ftell). */
    tell(handle: VfsFileHandle): number {
        return handle.position;
    }

    /**
     * The ONE cursor advance. Written as an explicit read-then-write because
     * tools/validate-file-cursor.ts bans `position +=` outright: a compound assignment
     * is a read-modify-write, and every double-advance bug in this file looked like one
     * — two paths each crediting the same bytes, silently, at full length.
     */
    private advanceCursor(handle: VfsFileHandle, bytes: number): void {
        handle.position = handle.position + bytes;
        handle.lastReadEnd = handle.position;
    }

    /**
     * Does this read continue the previous one on the same file object? That, or the
     * opener's FILE_FLAG_SEQUENTIAL_SCAN, is the whole of NT's readahead trigger, and
     * it is the only thing below this layer that can tell "streaming a 50 MB station"
     * from "two unrelated reads that happen to be adjacent in the archive".
     * Must be asked BEFORE the cursor advances for this read.
     */
    private isSequentialRead(handle: VfsFileHandle): boolean {
        return handle.sequentialFlag === true || handle.lastReadEnd === handle.position;
    }

    duplicateHandle(handle: VfsFileHandle, position = 0): VfsFileHandle {
        return {
            kind: "file",
            path: handle.path,
            position,
            access: handle.access,
            source: handle.source,
        };
    }

    setPosition(handle: VfsFileHandle, offset: number, method: number): number {
        vfsTrace(handle.path, offset, -1);
        const oldPosition = handle.position;
        let next = oldPosition;
        if (method === 0) {
            next = offset;
        } else if (method === 1) {
            next = oldPosition + offset;
        } else if (method === 2) {
            next = this.getFileSize(handle.path) + offset;
        }
        // Win32 would fail the call with ERROR_NEGATIVE_SEEK and leave the pointer
        // alone; clamping is the pre-existing behaviour and changing it is a contract
        // change across every seek caller (see the report accompanying this work).
        if (next < 0) next = 0;
        handle.position = next;
        if (handle.position !== oldPosition) {
            // Only invalidate if new position is outside the buffered range
            if (handle.buffer && handle.bufferOffset !== undefined) {
                const relPos = handle.position - handle.bufferOffset;
                if (relPos < 0 || relPos > handle.buffer.byteLength) {
                    this.invalidateReadWindow(handle);
                }
            } else {
                this.invalidateReadWindow(handle);
            }
        }
        return handle.position;
    }

    getFileSize(path: string): number {
        // Exact cwd-aware resolution first. The fuzzy media-path fallback matches any
        // ROM path by suffix, so consulting it first returns a different same-named
        // file's size for relative paths (e.g. "Pak\pf.pak" from C:\Maps\Casa hit
        // another map's pak).
        const fullExact = this.resolvePath(path);
        const romSizeExact = this.romUncompressedSize(fullExact);
        const overlaySizeExact = this.overlay?.getSize(fullExact);
        if (overlaySizeExact !== undefined) {
            return this.overlayFileSize(fullExact, overlaySizeExact, romSizeExact);
        }
        if (romSizeExact > 0) return romSizeExact;

        const resolved = this.resolveRomMediaPath(path);
        if (resolved !== null) {
            const full = this.resolvePath(resolved);
            const overlaySize = this.overlay?.getSize(full);
            const romSize = this.romUncompressedSize(full);
            if (overlaySize !== undefined) {
                return this.overlayFileSize(full, overlaySize, romSize);
            }
            if (romSize > 0) return romSize;
        }
        return 0;
    }

    private overlayFileSize(path: string, storedSize: number, romSize = this.romUncompressedSize(path)): number {
        // Partial writes keep the ROM tail. Truncation makes the overlay EOF authoritative.
        return romSize > storedSize && !this.overlay!.isShadowed(path) ? romSize : storedSize;
    }

    private romUncompressedSize(fullPath: string): number {
        if (this.isRomWhiteout(fullPath)) return 0;
        const entry = this.romIndex.get(this.relRomPath(fullPath).toLowerCase());
        return entry?.uncompressedSize ?? 0;
    }

    /**
     * Sparse/stale overlay entry is smaller than ROM — reads must continue from ROM
     * past overlay EOF. Equal-size overlay+ROM (e.g. engine.ini) uses overlay only.
     */
    private overlayHasRomUnderlay(path: string): boolean {
        if (!this.overlay?.hasFile(path)) return false;
        const full = this.resolvePath(path);
        // A truncated / created-fresh overlay file fully masks the ROM: reads past its EOF
        // are EOF, never stale ROM bytes. Only a partially-overwritten (never-truncated)
        // overlay file keeps the ROM underlay for its untouched tail.
        if (this.overlay.isShadowed(full)) return false;
        const overlaySize = this.overlay.getSize(full) ?? 0;
        const romSize = this.romUncompressedSize(full);
        return romSize > overlaySize;
    }

    /** Sync read for sparse overlay+ROM merge; null when direct overlay read suffices. */
    private readOverlayRomUnderlaySync(path: string, offset: number, length: number): Uint8Array | null {
        if (!this.overlayHasRomUnderlay(path) || length <= 0) return null;
        const fileSize = this.getFileSize(path);
        if (offset >= fileSize) return new Uint8Array(0);
        const toRead = Math.min(length, fileSize - offset);
        const out = new Uint8Array(toRead);
        const copied = this.fillOverlayRomUnderlay(path, offset, out, 0, toRead);
        if (copied === null) return null; // not serviceable synchronously — caller goes async
        return out.subarray(0, copied);
    }

    /** readIntoSync variant — returns bytes copied or null if not underlay. */
    private readOverlayRomUnderlayIntoSync(
        path: string,
        offset: number,
        target: Uint8Array,
        targetOffset: number,
        length: number,
    ): number | null {
        if (!this.overlayHasRomUnderlay(path) || length <= 0) return null;
        const fileSize = this.getFileSize(path);
        if (offset >= fileSize) return 0;
        const toRead = Math.min(length, fileSize - offset);
        return this.fillOverlayRomUnderlay(path, offset, target, targetOffset, toRead);
    }

    /**
     * Copy up to `toRead` bytes from overlay then ROM underlay into `target`. Returns the
     * byte count, or null when the overlay cannot be served synchronously at all (the
     * caller must retry on the async path — reporting 0 there would be a false EOF).
     *
     * The ROM underlay covers only the region PAST the overlay's EOF. A read that comes
     * up short INSIDE the overlay's own extent is a short read, not an EOF — filling that
     * gap from ROM hands back pre-write bytes in the middle of a file the guest already
     * overwrote. So the fall-through is gated on the cursor actually having reached
     * overlaySize, and a short overlay read returns short.
     */
    private fillOverlayRomUnderlay(
        path: string,
        offset: number,
        target: Uint8Array,
        targetOffset: number,
        toRead: number,
    ): number | null {
        const full = this.resolvePath(path);
        const overlaySize = this.overlay!.getSize(full) ?? 0;
        let copied = 0;

        if (offset < overlaySize) {
            const ovLen = Math.min(toRead, overlaySize - offset);
            const ov = this.overlay!.readFileSyncVia(full, offset, ovLen);
            if (ov === null) return null; // cannot be served synchronously — caller falls back
            const n = Math.min(ov.length, ovLen);
            if (n > 0) target.set(ov.subarray(0, n), targetOffset);
            copied += n;
            if (n < ovLen) return copied;
        }
        if (copied < toRead && offset + copied >= overlaySize) {
            const shipped: VfsFileHandle = { kind: "file", path: full, position: offset + copied, access: 0, source: "rom" };
            const rom = this.readRomSync(shipped, toRead - copied);
            if (rom === null) return null;
            target.set(rom, targetOffset + copied);
            copied += rom.length;
        }
        return copied;
    }

    private async readOverlayRomUnderlayAsync(path: string, offset: number, length: number): Promise<Uint8Array> {
        const fileSize = this.getFileSize(path);
        if (offset >= fileSize || length <= 0) return new Uint8Array(0);
        const toRead = Math.min(length, fileSize - offset);
        const full = this.resolvePath(path);
        const overlaySize = this.overlay?.getSize(full) ?? 0;
        const out = new Uint8Array(toRead);
        let copied = 0;

        if (offset < overlaySize && this.overlay) {
            const ovLen = Math.min(toRead, overlaySize - offset);
            const generation = this.mountVersion;
            const ov = await this.overlay.readFile(full, offset, ovLen);
            this.checkMount(generation);
            const n = Math.min(ov.length, ovLen);
            if (n > 0) out.set(ov.subarray(0, n), 0);
            copied += n;
            // Short INSIDE the overlay extent — a short read, not an EOF for ROM to patch.
            if (n < ovLen) return out.subarray(0, copied);
        }
        if (copied < toRead && offset + copied >= overlaySize) {
            const rom = await this.readRom(full, offset + copied, toRead - copied);
            out.set(rom.subarray(0, Math.min(rom.length, toRead - copied)), copied);
            copied += Math.min(rom.length, toRead - copied);
        }
        return out.subarray(0, copied);
    }

    /**
     * Resolve a guest media path to a ROM entry (case-insensitive).
     * Handles Windows paths like media\\logo.avi vs rom/media/logo.AVI in the bundle.
     */
    resolveRomMediaPath(requestedPath: string): string | null {
        const stripped = requestedPath.trim().replace(/\\/g, "/");
        const noDrive = stripped.replace(/^[A-Za-z]:/i, "").replace(/^\/+/, "");
        if (!noDrive) return null;

        const tryRel = (rel: string): string | null => {
            const key = rel.toLowerCase().replace(/\/+/g, "/").replace(/^\/+/, "");
            if (this.romIndex.has(key)) {
                return this.romPathFromRel(key);
            }
            return null;
        };

        let hit = tryRel(noDrive);
        if (hit) return hit;

        // Basename under media/ (e.g. logo.avi → media/logo.avi)
        const base = noDrive.split("/").pop();
        if (base) {
            hit = tryRel(`media/${base}`);
            if (hit) return hit;
        }

        // Any ROM path ending with the requested suffix
        const suffix = noDrive.toLowerCase();
        for (const key of this.romIndex.keys()) {
            if (key === suffix || key.endsWith(`/${suffix}`)) {
                return this.romPathFromRel(key);
            }
        }

        return null;
    }

    listDirectory(path: string): VfsEntry[] {
        const full = this.resolvePath(path);
        const entries = new Map<string, VfsEntry>();

        if (this.overlay) {
            for (const entry of this.overlay.listDirectory(full)) {
                if (entry.kind === "file") entry.size = this.overlayFileSize(entry.path, entry.size);
                entries.set(entry.name.toLowerCase(), entry);
            }
        }

        for (const entry of this.listRomDirectory(full)) {
            if (!entries.has(entry.name.toLowerCase())) {
                entries.set(entry.name.toLowerCase(), entry);
            }
        }

        // The system directory is one, whichever Windows line the package was made for.
        const directory = normalizePath(full);
        for (const other of expandFileLookupPaths(directory).slice(1)) {
            for (const entry of [...this.overlay?.listDirectory(other) ?? [], ...this.listRomDirectory(other)]) {
                const key = entry.name.toLowerCase();
                if (entry.kind === "file" && !entries.has(key)) entries.set(key, { ...this.withTimes(entry), path: `${directory}\\${entry.name}` });
            }
        }
        return Array.from(entries.values(), entry => this.withTimes(entry));
    }

    private withTimes(entry: VfsEntry): VfsEntry {
        const times = this.overlay?.timesOf(entry.path);
        if (times) entry.times = times;
        return entry;
    }

    /**
     * Exact-path stat for a single name (no wildcards). Resolves overlay-then-ROM
     * with the same precedence and dir-vs-file semantics as listDirectory(), but in
     * O(1)/O(children) instead of O(total-files). Returns null if nothing matches.
     *
     * This is the fast path for the extremely common "FindFirstFile as existence
     * check" idiom: enumerating the whole directory just to confirm one file exists
     * (e.g. Morrowind probing Data Files\*.esm on every load) scans the entire ROM
     * index per call. There is no whiteout for ROM files (overlay.deleteFile only
     * removes overlay entries), so "present in overlay OR present in ROM" is exactly
     * what listDirectory would surface.
     */
    statEntry(path: string): VfsEntry | null {
        const full = normalizePath(this.resolvePath(path));
        const basename = (p: string): string => {
            const parts = p.split("\\");
            return parts[parts.length - 1] ?? p;
        };

        // Overlay wins over ROM (mirrors the listDirectory merge order).
        if (this.overlay) {
            const ov = this.overlay.getEntry(full);
            if (ov) {
                return this.withTimes({
                    path: ov.path,
                    name: basename(ov.path),
                    kind: ov.kind,
                    size: ov.kind === "dir" ? 0 : this.overlayFileSize(full, ov.size),
                    source: "overlay",
                });
            }
            // Implicit overlay directory (a file exists under this prefix).
            if (this.overlay.hasDirectory(full)) {
                return this.withTimes({ path: full, name: basename(full), kind: "dir", size: 0, source: "overlay" });
            }
        }

        // ROM is mounted as C:\ only.
        if (!full.startsWith("C:\\")) return null;
        const rel = this.relRomPath(full).toLowerCase();
        if (!rel) return null;

        const fileEntry = this.romIndex.get(rel);
        if (fileEntry && !fileEntry.isDirectory && !this.romWhiteouts.has(rel)) {
            const originalRel = this.romEntryOriginalRel(fileEntry, rel);
            return this.withTimes({
                path: this.romPathFromRel(originalRel),
                name: basename(originalRel.replace(/\//g, "\\")),
                kind: "file",
                size: fileEntry.uncompressedSize,
                source: "rom",
                ...(fileEntry.modified !== undefined ? { modified: fileEntry.modified } : {}),
            });
        }

        // ROM directory. O(1) existence check first (keeps not-found probes cheap);
        // only when it really is a dir do we scan for a child to recover the
        // original-case segment (rare path — exact dir queries only).
        if (!this.romDirs.has(rel)) return null;
        const dirPrefix = `${rel}/`;
        const depth = rel.split("/").length - 1;
        for (const [key, entry] of this.romIndex.entries()) {
            if (!key.startsWith(dirPrefix)) continue;
            if (this.romWhiteouts.has(key)) continue;
            const originalRel = this.romEntryOriginalRel(entry, key);
            const name = originalRel.split("/")[depth] ?? basename(full);
            return this.withTimes({ path: this.romPathFromRel(rel), name, kind: "dir", size: 0, source: "rom" });
        }

        return null;
    }

    directoryExists(path: string): boolean {
        const full = this.resolvePath(path);
        const normalized = normalizePath(full);
        if (/^[A-Za-z]:\\$/.test(normalized)) return true;

        if (this.overlay && this.overlay.hasDirectory(normalized)) {
            return true;
        }

        const rel = this.relRomPath(normalized).toLowerCase();
        if (rel === "") {
            return false;
        }
        // O(1): romDirs holds every directory (with all intermediate parents) seen at mount.
        return this.romDirs.has(rel.replace(/\/+$/, ""));
    }

    setCurrentDirectory(path: string): boolean {
        const resolved = this.resolvePath(path);
        if (!this.directoryExists(resolved)) {
            return false;
        }
        const normalized = normalizePath(resolved);
        this.currentDir = normalized.endsWith("\\") ? normalized : `${normalized}\\`;
        return true;
    }

    private listRomDirectory(path: string): VfsEntry[] {
        const normalizedPath = normalizePath(path);
        // ROM is mounted as C:\ only; other drives should not enumerate ROM root.
        if (!normalizedPath.startsWith("C:\\")) {
            return [];
        }

        const rel = this.relRomPath(path).toLowerCase();
        const node = this.romChildren.get(rel);
        if (!node) return [];

        const prefix = rel ? `${rel}/` : "";
        const dirEntries: Map<string, VfsEntry> = new Map();
        // Whiteouts are the only mutable part of the ROM view, and they are normally
        // empty — skip the filtering work entirely then.
        const filtering = this.romWhiteouts.size > 0;

        // Names come from the archive's original path, not the lowercased index key.
        // Guests can be case-sensitive about returned names: Python 1.5's import
        // check_case compares FindFirstFile's cFileName via strncmp, so a lowercased
        // "bladex.dll" makes Blade of Darkness `import Bladex` fail.
        for (let i = 0; i < node.keys.length; i++) {
            const name = node.names[i];
            const key = node.keys[i];
            if (node.isDir[i]) {
                // A subdirectory exists only as long as something under it is visible.
                if (filtering && !this.romDirHasVisibleEntry(key)) continue;
                if (dirEntries.has(name.toLowerCase())) continue;
                dirEntries.set(name.toLowerCase(), {
                    path: this.romPathFromRel(`${prefix}${name}`),
                    name,
                    kind: "dir",
                    size: 0,
                    source: "rom",
                });
                continue;
            }
            if (filtering && this.romWhiteouts.has(key)) continue;
            const entry = this.romIndex.get(key);
            if (!entry) continue;
            // `names[i]` is the whole original-case rel path for a file child.
            const fileName = name.slice(name.lastIndexOf("/") + 1);
            dirEntries.set(fileName.toLowerCase(), {
                path: this.romPathFromRel(name),
                name: fileName,
                kind: "file",
                size: entry.uncompressedSize,
                source: "rom",
                ...(entry.modified !== undefined ? { modified: entry.modified } : {}),
            });
        }

        return Array.from(dirEntries.values());
    }

    /** Get-or-create the child list of a ROM directory (mount-time only). */
    private romDirNode(dir: string): RomDirNode {
        let node = this.romChildren.get(dir);
        if (!node) {
            node = { names: [], keys: [], isDir: [], selfEntry: false };
            this.romChildren.set(dir, node);
        }
        return node;
    }

    /**
     * Record one ROM index key as a child of each directory along its path. Called
     * from the mount loop that already walks every entry, so the index is free.
     */
    private indexRomChildren(lowerKey: string, entry: ZipEntry): void {
        const segs = lowerKey.split("/");
        const originalRel = this.romEntryOriginalRel(entry, lowerKey);
        // Reuse the key's own string when the case matches, so the common all-lowercase
        // archive pays no extra memory for the original-case index.
        const original = (originalRel === lowerKey ? lowerKey : originalRel).split("/");
        const originalFull = originalRel === lowerKey ? lowerKey : originalRel;
        let parent = "";
        for (let i = 0; i < segs.length; i++) {
            const seg = segs[i];
            const last = i === segs.length - 1;
            if (!seg) {
                // Trailing "/" names `parent` itself; an interior empty segment is a
                // malformed key whose tail no enumeration prefix can reach.
                if (last) this.romDirNode(parent).selfEntry = true;
                break;
            }
            const child = parent ? `${parent}/${seg}` : seg;
            const node = this.romDirNode(parent);
            if (last) {
                // Files carry the whole original-case rel path: it is the entry's `path`.
                node.names.push(originalFull);
                node.keys.push(lowerKey);
                node.isDir.push(false);
            } else if (!this.romChildren.has(child)) {
                node.names.push(original[i] ?? seg);
                node.keys.push(child);
                node.isDir.push(true);
                this.romDirNode(child);
            }
            parent = child;
        }
    }

    /**
     * True while any non-whited-out entry still lives under `dirKey`. Only consulted
     * when whiteouts exist, and short-circuits on the first survivor.
     */
    private romDirHasVisibleEntry(dirKey: string): boolean {
        const node = this.romChildren.get(dirKey);
        if (!node) return false;
        if (node.selfEntry) return true;
        for (let i = 0; i < node.keys.length; i++) {
            if (node.isDir[i]) {
                if (this.romDirHasVisibleEntry(node.keys[i])) return true;
            } else if (!this.romWhiteouts.has(node.keys[i])) {
                return true;
            }
        }
        return false;
    }

    /**
     * Original-case ROM-relative path of an index entry (entry.name minus romPrefix).
     * Falls back to the spelling of the index if the entry has another name in the archive.
     */
    private romEntryOriginalRel(entry: ZipEntry, lowerRel: string): string {
        let p = entry.name.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+/g, "/");
        if (this.romPrefix && p.toLowerCase().startsWith(`${this.romPrefix.toLowerCase()}/`)) {
            p = p.slice(this.romPrefix.length + 1);
        }
        p = canonicalRomRel(p);
        return p.toLowerCase() === lowerRel ? p : this.romSpelling.get(lowerRel) ?? lowerRel;
    }

    private relRomPath(fullPath: string): string {
        const normalized = normalizePath(fullPath);
        if (!normalized.startsWith("C:\\")) return "";
        
        const relInVfs = normalized.slice(3); // remove "C:\"
        const rel = relInVfs.replace(/\\/g, "/");
            
        return rel.replace(/\/+/g, "/").replace(/^\/+/, "");
    }

    private romWhiteoutKey(path: string): string {
        return this.relRomPath(this.resolvePath(path)).toLowerCase();
    }

    private isRomWhiteout(path: string): boolean {
        const key = this.romWhiteoutKey(path);
        return key !== "" && this.romWhiteouts.has(key);
    }

    /** A new file gets the name of a deleted one that the bundle has shipped, and shows nothing of it. */
    private clearRomWhiteout(path: string): void {
        const key = this.romWhiteoutKey(path);
        if (key && this.romWhiteouts.delete(key)) this.overlay?.markShadowed(path);
    }

    private romPathFromRel(rel: string): string {
        return normalizePath(`C:\\${rel.replace(/\//g, "\\")}`);
    }

    private async readRom(path: string, offset: number, length: number): Promise<Uint8Array> {
        const rel = this.relRomPath(path).toLowerCase();
        if (!rel || this.romWhiteouts.has(rel) || !this.romArchive) return new Uint8Array();
        const entry = this.romIndex.get(rel);
        if (!entry) return new Uint8Array();

        const cached = this.romCache.get(rel);
        let data = cached;
        if (!data) {
            // For uncompressed (STORED) large entries we read only requested range.
            // This avoids loading huge assets (e.g. videos) fully into memory.
            if (isRangeReadableEntry(entry) && (entry.uncompressedSize > this.MAX_CACHE_ENTRY_SIZE || entry.audio)) {
                return this.romArchive.readEntryRange(entry, offset, length);
            }

            const generation = this.mountVersion;
            const pending = this.romLoadPromises.get(rel);
            if (pending?.generation === generation) {
                data = await pending.promise;
            } else {
                const loadPromise = this.romArchive.readEntry(entry)
                    .finally(() => {
                        const current = this.romLoadPromises.get(rel);
                        if (current?.generation === generation && current.promise === loadPromise) {
                            this.romLoadPromises.delete(rel);
                        }
                    });
                this.romLoadPromises.set(rel, { generation, promise: loadPromise });
                data = await loadPromise;
            }

            if (generation === this.mountVersion) this.addRomCache(rel, data);
        }

        const end = Math.min(data.byteLength, offset + length);
        if (offset >= data.byteLength) return new Uint8Array();
        return data.subarray(offset, end);
    }

    private addRomCache(rel: string, data: Uint8Array): void {
        if (data.byteLength === 0) return;
        if (data.byteLength > this.MAX_CACHE_ENTRY_SIZE) return;
        if (data.byteLength > this.ROM_CACHE_MAX_BYTES / 2) return;
        this.romCache.set(rel, data);
    }

    // -------------------------------------------------------------------------
    // Smart prefetch API (Phase 1 + Phase 2)
    // -------------------------------------------------------------------------

    /** Returns true if the ROM file is already in the in-memory cache. */
    isRomCached(rel: string): boolean {
        return this.romCache.has(rel.toLowerCase());
    }

    /**
     * Prefetch a single ROM entry into romCache with deduplication via romLoadPromises.
     * Skips files > MAX_CACHE_ENTRY_SIZE (served via range reads on demand).
     */
    private async _prefetchEntry(rel: string, entry: ZipEntry, generation = this.mountVersion, signal?: AbortSignal): Promise<void> {
        const key = rel.toLowerCase();
        if (signal?.aborted || generation !== this.mountVersion) return;
        if (this.romCache.has(key)) return;
        if (!this.romArchive) return;

        const existing = this.romLoadPromises.get(key);
        if (existing && existing.generation === generation) {
            await existing.promise;
            return;
        }

        const loadPromise = this.romArchive.readEntry(entry)
            .then(data => {
                if (!signal?.aborted && generation === this.mountVersion) {
                    this.addRomCache(key, data);
                }
                return data;
            })
            .finally(() => {
                const current = this.romLoadPromises.get(key);
                if (current?.generation === generation && current.promise === loadPromise) {
                    this.romLoadPromises.delete(key);
                }
            });

        this.romLoadPromises.set(key, { generation, promise: loadPromise });
        await loadPromise;
    }

    /**
     * Phase 1 — parallel prefetch of a specific set of files with bounded concurrency.
     * Returns the number of files successfully prefetched (not counting already-cached ones).
     *
     * `onProgress(processed, total)` fires after every item is handled (fetched OR skipped),
     * so the bar advances to `total` smoothly even when many files are already cached. The
     * callback is best-effort — throttle/snapshot on the receiving side as needed.
     */
    async prefetchRomFiles(
        rels: string[],
        concurrency = 8,
        onProgress?: (processed: number, total: number) => void,
        signal?: AbortSignal,
    ): Promise<number> {
        let prefetched = 0;
        let processed = 0;
        const total = rels.length;
        const queue = [...rels];
        const generation = this.mountVersion;
        const workers = Array.from({ length: Math.min(concurrency, queue.length || 1) }, async () => {
            while (queue.length > 0) {
                if (signal?.aborted || generation !== this.mountVersion) break;
                const rel = queue.shift()!;
                const key = rel.toLowerCase();
                const entry = this.romIndex.get(key);
                if (entry && !entry.isDirectory && entry.uncompressedSize <= this.MAX_CACHE_ENTRY_SIZE && !this.romCache.has(key)) {
                    try {
                        await this._prefetchEntry(rel, entry, generation, signal);
                        if (!signal?.aborted && generation === this.mountVersion && this.romCache.has(key)) prefetched++;
                    } catch (_) { /* best-effort — range request issues are non-fatal */ }
                }
                onProgress?.(++processed, total);
            }
        });
        await Promise.all(workers);
        return prefetched;
    }

    /**
     * Load (async) and pin a set of ROM files into `romPinned` so later reads are
     * sync-serveable. Per-file and total size are capped; oversize/missing entries
     * are skipped. Returns the number of files newly pinned. See romPinned.
     */
    async pinRomFiles(rels: string[], concurrency = 8): Promise<number> {
        if (!this.romArchive) return 0;
        const generation = this.mountVersion;
        let pinned = 0;
        const queue = [...rels];
        const tryPin = (key: string, data: Uint8Array): boolean => {
            if (this.romPinned.has(key)) return false;
            if (data.byteLength === 0 || data.byteLength > this.PIN_FILE_MAX) return false;
            if (this.romPinnedBytes + data.byteLength > this.PIN_TOTAL_MAX) return false;
            this.romPinned.set(key, data);
            this.romPinnedBytes += data.byteLength;
            return true;
        };
        const workers = Array.from({ length: Math.min(concurrency, queue.length || 1) }, async () => {
            while (queue.length > 0 && generation === this.mountVersion) {
                if (this.romPinnedBytes >= this.PIN_TOTAL_MAX) { queue.length = 0; break; }
                const rel = queue.shift()!;
                const key = rel.toLowerCase();
                if (this.romPinned.has(key)) continue;
                const entry = this.romIndex.get(key);
                if (!entry || entry.isDirectory || entry.uncompressedSize > this.PIN_FILE_MAX) continue;
                try {
                    const cached = this.romCache.get(key);
                    const data = cached ?? await this.romArchive!.readEntry(entry);
                    if (generation === this.mountVersion && tryPin(key, data)) pinned++;
                } catch (_) { /* best-effort — a missing/short read just stays unpinned */ }
            }
        });
        await Promise.all(workers);
        if (pinned > 0) {
            Logger.log(LogCategory.SYSTEM, `VFS: pinned ${pinned} small ROM files for sync reads (${(this.romPinnedBytes / 1024) | 0} KB)`);
        }
        return pinned;
    }

    /**
     * Phase 2 — background progressive prefetch of the ROM files romCache is the ONLY
     * way to read synchronously.
     *
     * What it must not become is a download of the whole game. romCache exists so a
     * caller that cannot await (GetPrivateProfileString, msvcrt fgetc) still gets
     * bytes; an entry the archive can already range-read synchronously has that
     * property WITHOUT being cached, so pulling its body in buys no capability and
     * costs the transport the entire file. On a streamed bundle that is the whole
     * point of streaming, undone: reaching Far Cry's main menu moved 2.6 GB to serve
     * 37 MB of guest reads, and the guest paid for it directly because a STORED
     * readEntry takes the BLOCKING sync range path.
     *
     * So: only entries that are not sync-range-readable, and only as many bytes as
     * romCache can actually hold — prefetching past its budget evicts what was already
     * fetched, which is work done twice and kept never.
     */
    startProgressivePrefetch(signal?: AbortSignal): void {
        this._runProgressivePrefetch(signal).catch(() => { /* best-effort */ });
    }

    private async _runProgressivePrefetch(signal?: AbortSignal): Promise<void> {
        const generation = this.mountVersion;
        const archive = this.romArchive;
        if (!archive) return;
        // Sort by size ascending so small files fill cache quickly
        const all = Array.from(this.romIndex.entries())
            .filter(([, e]) => !e.isDirectory && !e.audio && e.uncompressedSize <= this.MAX_CACHE_ENTRY_SIZE);
        // `__legacyRomPrefetch2` restores the pull-everything policy this replaced, so a
        // title that changes behaviour can be A/B'd against it without a rebuild.
        const legacy = (globalThis as { __legacyRomPrefetch2?: unknown }).__legacyRomPrefetch2 === true;
        const entries = all
            .filter(([, e]) => legacy || !archive.canRangeReadSync(e))
            .sort(([, a], [, b]) => a.uncompressedSize - b.uncompressedSize);

        if (entries.length === 0) {
            Logger.log(
                LogCategory.SYSTEM,
                `VFS: progressive prefetch skipped — all ${all.length} candidates are sync-range-readable already`,
            );
            return;
        }
        Logger.log(
            LogCategory.SYSTEM,
            `VFS: starting progressive prefetch of ${entries.length} files (${all.length - entries.length} skipped: sync-range-readable)`,
        );

        // The budget is what romCache can still HOLD, so it is read from the cache itself:
        // entries phase-1 pinning already fetched, and demand reads landing while this loop
        // yields, occupy it. A budget that only charged its own fetches would over-commit
        // and evict exactly what phase 1 established.
        const remaining = (): number =>
            legacy ? Number.POSITIVE_INFINITY : this.ROM_CACHE_MAX_BYTES - this.romCache.byteSize;
        for (const [rel, entry] of entries) {
            if (signal?.aborted || generation !== this.mountVersion) return;
            if (this.romCache.has(rel)) continue;
            if (entry.uncompressedSize > remaining()) break;   // ascending sizes: nothing after fits either
            try {
                await this._prefetchEntry(rel, entry, generation, signal);
            } catch (_) { /* best-effort */ }
            // Yield event loop so game I/O gets priority
            await new Promise<void>(r => setTimeout(r, 0));
        }

        Logger.log(LogCategory.SYSTEM, `VFS: progressive prefetch complete`);
    }

    private invalidateReadWindow(handle: VfsFileHandle): void {
        handle.buffer = undefined;
        handle.bufferOffset = undefined;
        handle.bufferEpoch = undefined;
        handle.prefetchPromise = null;
        handle.prefetchOffset = undefined;
        handle.prefetchEpoch = undefined;
    }

    /** The epoch cell for a handle's path, resolved on first use and then held. */
    private epochOf(handle: VfsFileHandle): number {
        let ref = handle.epochRef;
        if (!ref) {
            ref = this.epochRefFor(handle.path);
            handle.epochRef = ref;
        }
        return ref.e;
    }

    /**
     * This path's epoch cell, created on demand. NORMALIZED, because the callers do not
     * agree on a spelling — openSync holds an un-normalized `full`, truncate normalizes —
     * and two spellings of one file would be two epochs, so a bump on one would not
     * invalidate a window taken under the other.
     */
    private epochRefFor(full: string): { e: number } {
        const key = normalizePath(full).toLowerCase();
        let ref = this.windowEpochs.get(key);
        if (!ref) {
            ref = { e: 0 };
            this.windowEpochs.set(key, ref);
        }
        return ref;
    }

    /** A truncate/delete/re-create invalidates every window on THAT path taken before now. */
    private bumpWindowEpoch(full: string): void {
        const ref = this.epochRefFor(full);
        ref.e = (ref.e + 1) | 0;
    }

    /** As bumpWindowEpoch, for a write through `handle`: other handles of the file may have a window on the old bytes. */
    private bumpEpochOf(handle: VfsFileHandle): void {
        const ref = handle.epochRef ??= this.epochRefFor(handle.path);
        ref.e = (ref.e + 1) | 0;
    }

    /**
     * Where the bytes of an open file are. The first write to a shipped file moves it into the overlay, also
     * for the handles that others have of it. An epoch of 0 says that nobody has changed the file.
     */
    private sourceOf(handle: VfsFileHandle): VfsFileHandle["source"] {
        if (handle.source === "rom" && this.epochOf(handle) !== 0 && this.overlay?.hasFile(handle.path)) handle.source = "overlay";
        return handle.source;
    }

    /**
     * Publish `data` as the handle's read window. `epoch` is the epoch the bytes were
     * READ under: a truncate that landed while the read was in flight makes them stale,
     * so they are dropped rather than installed.
     */
    private installWindow(handle: VfsFileHandle, data: Uint8Array, offset: number, epoch: number): boolean {
        if (epoch !== this.epochOf(handle)) return false;
        handle.buffer = data;
        handle.bufferOffset = offset;
        handle.bufferEpoch = epoch;
        return true;
    }

    private readFromHandleBuffer(handle: VfsFileHandle, length: number): Uint8Array | null {
        const buffer = handle.buffer;
        const bufferOffset = handle.bufferOffset;
        if (!buffer || bufferOffset === undefined) {
            return null;
        }
        if (handle.bufferEpoch !== this.epochOf(handle)) {
            this.invalidateReadWindow(handle);
            return null;
        }
        const relPos = handle.position - bufferOffset;
        if (relPos < 0 || relPos + length > buffer.byteLength) {
            return null;
        }
        const out = buffer.subarray(relPos, relPos + length);
        this.advanceCursor(handle, out.length);
        return out;
    }

    private maybeSchedulePrefetch(handle: VfsFileHandle): void {
        const buffer = handle.buffer;
        const bufferOffset = handle.bufferOffset;
        if (!buffer || bufferOffset === undefined) return;
        if (handle.prefetchPromise) return;

        const relPos = handle.position - bufferOffset;
        if (relPos < 0 || relPos > buffer.byteLength) return;
        const remaining = buffer.byteLength - relPos;
        if (remaining > VirtualFileSystem.PREFETCH_TRIGGER_REMAINING) return;

        const nextOffset = bufferOffset + buffer.byteLength;
        const fileSize = this.getFileSize(handle.path);
        if (nextOffset >= fileSize) return;

        handle.prefetchOffset = nextOffset;
        handle.prefetchEpoch = this.epochOf(handle);
        handle.prefetchPromise = this.fetchRange(handle, nextOffset, VirtualFileSystem.PREFETCH_CHUNK_SIZE)
            .catch(() => new Uint8Array(0));
    }

    private async fetchRange(handle: VfsFileHandle, offset: number, length: number): Promise<Uint8Array> {
        if (length <= 0) {
            return new Uint8Array();
        }

        const fileSize = this.getFileSize(handle.path);
        if (offset >= fileSize) {
            return new Uint8Array();
        }

        const requestedEnd = Math.min(fileSize, offset + length);
        const alignedStart = this.alignDown(offset, VirtualFileSystem.IO_ALIGN);
        const alignedEnd = this.alignUp(requestedEnd, VirtualFileSystem.IO_ALIGN);
        const alignedLength = Math.max(0, alignedEnd - alignedStart);
        if (alignedLength <= 0) {
            return new Uint8Array();
        }

        const raw = (this.sourceOf(handle) === "overlay" && this.overlay)
            ? (this.overlayHasRomUnderlay(handle.path)
                ? await this.readOverlayRomUnderlayAsync(handle.path, alignedStart, alignedLength)
                : await this.overlay.readFile(handle.path, alignedStart, alignedLength))
            : await this.readRom(handle.path, alignedStart, alignedLength);

        const begin = offset - alignedStart;
        if (begin >= raw.byteLength) {
            return new Uint8Array();
        }
        const end = Math.min(raw.byteLength, begin + (requestedEnd - offset));
        return raw.subarray(begin, end);
    }

    // Arithmetic, not bitwise: `&` coerces to int32, so any offset at or past 2 GiB
    // (reachable inside a single >2 GB ROM entry) would come back negative or wrapped.
    private alignDown(value: number, align: number): number {
        return Math.floor(value / align) * align;
    }

    private alignUp(value: number, align: number): number {
        return Math.ceil(value / align) * align;
    }
}

interface WriterCacheEntry {
    writer: FileSystemWritableFileStream | null;
    path: string;
    lastUsed: number;
    queue: Promise<void>;
    /** A retired stream must commit before this stream copies its persisted contents. */
    predecessor?: Promise<void>;
    /** Open the next writable stream as a replacement/truncate, not as keep-existing-data. */
    replaceExisting?: boolean;
    replacesFile?: boolean;
    lostBytes?: boolean;
    superseded?: boolean;
    // Memory buffer for sequential writes
    memoryBuffer: Uint8Array;
    bufferOffset: number;       // File offset where buffer starts
    flushTimer: number | null;  // Scheduled flush timer
    flushInFlight: Promise<void> | null;
    /** The range to commit of a file that contentCache holds whole; such a file never enters memoryBuffer or a stream. */
    dirty?: { from: number; to: number };
    openedAt: number;
    /** The file on disk still has the spelling of the one that was deleted under this name. */
    renamed?: boolean;
}

type DirectoryNameIndexes = Map<string, Map<string, string | null>>;

interface FileCreateBatch {
    names: DirectoryNameIndexes;
    pending: number;
}

interface HeldFile {
    path: string;
    reopened: boolean;
    bytes: number;
}

interface JournaledFile {
    committed: boolean;
    stale: boolean;
}

class OpfsOverlay implements WrittenFiles {
    private root: FileSystemDirectoryHandle | null = null;
    /** Container dir (parent of overlay/) — where the shadow-index sidecar lives. */
    private container: FileSystemDirectoryHandle | null = null;
    private entries: Map<string, { size: number; kind: VfsEntryKind; path: string }> = new Map();
    /**
     * CoW tombstone set (keys via toKey). A path is "shadowed" once it has been
     * TRUNCATED or CREATED-FRESH over a ROM underlay (CREATE_ALWAYS / TRUNCATE_EXISTING /
     * SetEndOfFile). While shadowed, the overlay file is the AUTHORITATIVE, complete file:
     * reads past the overlay EOF return EOF (never fall through to stale ROM bytes) and the
     * reported size is the overlay size, not the ROM size. This is what makes truncation
     * faithful — Windows has no "ROM underlay", so an emptied file must read empty.
     *
     * Contrast: a file merely opened OPEN_EXISTING and PARTIALLY overwritten (WriteFile /
     * mmap write-back) is NOT shadowed, so reads of its untouched tail still fall through to
     * ROM (the CoW sparse-overlay optimization). The distinction is exactly truncate-vs-patch.
     *
     * Persisted to a container sidecar so a relaunch re-opens the truncated state, not ROM.
     */
    private shadowed = new Set<string>();
    /** Times that the program gave its files by writing to them or with SetFileTime. OPFS keeps none that we could set. */
    private readonly times = new Map<string, Readonly<FileTimes>>();
    /** `shadowed` or `times` differs from the sidecar that keeps both. */
    private indexDirty = false;
    private writerCache: Map<string, WriterCacheEntry> = new Map();
    private writerCleanupTimer: number | null = null;
    private readonly writerIdleCloseMs = 1000;
    private readonly WRITE_BUFFER_THRESHOLD = 256 * 1024;  // 256KB
    private readonly WRITE_BUFFER_FLUSH_MS = 50;           // 50ms
    /** Cached FileSystemSyncAccessHandle instances for fast synchronous reads */
    private syncHandleCache = new Map<string, any /* FileSystemSyncAccessHandle */>();
    private syncHandleLru: string[] = [];
    /** In-flight createSyncAccessHandle per path; see ensureSyncHandle. `create` is carried
     *  because a joiner may only inherit a REFUSAL from an open at least as permissive. */
    private syncHandleOpens = new Map<string, { create: boolean; promise: Promise<any> }>();
    /** Per-path close counter, so an open in flight can see it was revoked mid-await. */
    private syncHandleRevocations = new Map<string, number>();
    private readonly MAX_SYNC_HANDLES = 32;
    /**
     * In-flight commit promises keyed by file. CloseHandle drives flushFile() as a
     * fire-and-forget task; a guest that immediately reopens + reads the same file
     * (UE1 launcher rewriting then re-reading HP.ini) must observe the committed bytes,
     * not the pre-write content. Reads await any pending flush for the path so the
     * write→close→read ordering holds despite the async commit.
     */
    private pendingFlushes = new Map<string, Promise<void>>();
    writeProgress = 0;
    private failedCommits = new Map<string, string>();
    private readonly held = new Map<string, HeldFile>();
    private heldBytes = 0;
    private heldSince = 0;
    private lastHeld = 0;
    private widestGap = 0;
    private heldTimer: number | null = null;
    /**
     * Files the guest deleted that are still on disk, by key. A game replaces a save by renaming
     * the old one and writing a new one; each step is a separate change on disk, and a tab closed
     * between two of them would leave neither. The deletion is therefore committed with the burst.
     */
    private readonly removals = new Map<string, string>();
    /** Files that did not fit on the disk; only the journal may bring them there. */
    private readonly unsaved = new Map<string, string>();
    /** Files that exist on disk, as opposed to those known only to this session. */
    private readonly onDisk = new Set<string>();
    private readonly LONE_FILE_MS = 40;
    private readonly QUIET_MS = 250;
    private readonly HIDDEN_QUIET_MS = 100;
    private readonly MAX_QUIET_MS = 500;
    private readonly MAX_HOLD_MS = 15_000;
    private readonly REPLACE_QUIET_MS = 750;
    private readonly REWRITE_ACTIVE_MS = 1_000;
    private readonly MAX_REWRITE_MS = 60_000;
    private readonly RETRY_MS = 5_000;
    /** Closed files are committed early once a burst grows beyond this, unless they replace older ones. */
    private readonly BURST_BYTES = 16 * 1024 * 1024;
    private readonly REPEAT_MS = 5_000;
    /** How often a file was closed since `since`, see holdFlushUnlessRepeated. */
    private readonly closes = new Map<string, { since: number; count: number }>();
    private readonly JOURNAL_COMMIT_MS = 30_000;
    private readonly journal = new OverlayJournal();
    private readonly journaled = new Map<string, JournaledFile>();
    private commitQueue: Promise<void> = Promise.resolve();
    private queuedCommits = 0;
    private hidden = false;
    /**
     * Paths whose pendingFlushes commit is currently ON THE STACK. That commit awaits the
     * entry's flushInFlight, which reaches ensureWriter — whose lock-conflict recovery
     * awaits pendingFlushes for the same path. Awaiting it there closes a cycle onto the
     * caller, and the path's whole commit chain (and with it flushAll, the teardown
     * barrier every child-process and guest exit runs through) never settles again.
     */
    private committingPaths = new Set<string>();
    /**
     * In-memory authoritative content for overlay files written this session. OPFS
     * exposes WritableFileStream and FileSystemSyncAccessHandle as mutually-exclusive,
     * and a guest's write→close→reopen→read happens far faster than the async OPFS
     * commit settles — so reads served off OPFS handles can race the commit and return
     * stale/zero bytes. Serving reads from this cache makes read-after-write exact and
     * decouples correctness from OPFS handle lifecycle; OPFS writes remain a best-effort
     * persistence backing store. Bounded per file — larger files fall back to OPFS.
     */
    private contentCache = new Map<string, Uint8Array>();
    private readonly CONTENT_CACHE_MAX_FILE = 32 * 1024 * 1024;
    /** A larger file leaves the cache with its commit; until then it has to be whole. */
    private readonly CONTENT_CACHE_KEEP_FILE = 8 * 1024 * 1024;

    /**
     * Persist/ephemeral policy. Ephemeral files (logs/temp/cache by global default or per-game
     * manifest globs) are kept ONLY in `ephemeralFiles` (in-memory, session-scoped) and NEVER written
     * to OPFS — they are still readable/listable this session, then gone on next launch. Default is
     * persist-by-default (DEFAULT_PATH_POLICY); loadBundle installs the manifest's policy.
     */
    private policy: PathPolicy = DEFAULT_PATH_POLICY;
    private ephemeralFiles = new Map<string, Uint8Array>();

    async describeEntries(): Promise<string[]> {
        const rows: string[] = [];
        for (const key of [...this.entries.keys()].sort()) {
            const e = this.entries.get(key)!;
            let modified = 0;
            if (e.kind === 'file') {
                try { modified = (await (await this.getFileHandle(e.path, false)).getFile()).lastModified; } catch { modified = -1; }
            }
            rows.push(`${key}\t${e.kind}\t${e.size}\t${modified}`);
        }
        for (const key of [...this.shadowed].sort()) rows.push(`${key}\tshadowed`);
        return rows;
    }

    /** Overlay paths with writes buffered or still being committed to OPFS. */
    pendingWriteCount(): number {
        return new Set([...this.writerCache.keys(), ...this.pendingFlushes.keys(), ...this.removals.keys()]).size;
    }

    unsavedFiles(): string[] {
        return [...new Set([...this.writerCache.keys(), ...this.pendingFlushes.keys(), ...this.failedCommits.keys()])]
            .map(key => this.entries.get(key)?.path ?? this.failedCommits.get(key) ?? key);
    }

    setPolicy(policy: PathPolicy): void { this.policy = policy; }

    private ephemeralWrite(key: string, path: string, offset: number, data: Uint8Array): number {
        let buf = this.ephemeralFiles.get(key) ?? new Uint8Array(0);
        const end = offset + data.length;
        if (buf.length < end) buf = growByteView(buf, end);
        buf.set(data, offset);
        this.ephemeralFiles.set(key, buf);
        const existing = this.entries.get(key);
        this.entries.set(key, { size: Math.max(existing?.size ?? 0, end), kind: "file", path: normalizePath(path) });
        return data.length;
    }

    private ephemeralRead(key: string, offset: number, length: number): Uint8Array {
        const buf = this.ephemeralFiles.get(key);
        if (!buf || offset >= buf.length) return new Uint8Array(0);
        return buf.slice(offset, Math.min(buf.length, offset + length));
    }

    /** Start an authoritative in-memory content buffer for a file created/truncated this session. */
    private cacheReset(key: string): void {
        this.contentCache.set(key, new Uint8Array(0));
    }

    /**
     * Patch a write into the content cache. Only files with an existing cache entry
     * (created/truncated this session via cacheReset) are authoritative; partial writes
     * to pre-existing files are skipped so reads of their untouched regions fall to OPFS.
     */
    private cacheWrite(key: string, offset: number, data: Uint8Array): void {
        let buf = this.contentCache.get(key);
        if (!buf) return;  // not authoritative
        const end = offset + data.length;
        if (end > this.CONTENT_CACHE_MAX_FILE) {
            this.contentCache.delete(key);  // too large to keep — fall back to OPFS
            return;
        }
        if (buf.length < end) {
            buf = growByteView(buf, end, this.CONTENT_CACHE_MAX_FILE);
            this.contentCache.set(key, buf);
        }
        buf.set(data, offset);
    }

    /** Serve a read from the content cache if the file is authoritative there. */
    private cacheRead(key: string, offset: number, length: number): Uint8Array | null {
        const buf = this.contentCache.get(key);
        if (!buf) return null;
        if (offset >= buf.length) return new Uint8Array(0);
        return buf.slice(offset, Math.min(buf.length, offset + length));
    }

    /** Root this overlay at the game's container: bottleship/games/<containerDir>/overlay/. */
    async initialize(gameId: string): Promise<void> {
        const container = await getContainerDir(gameId, true);
        if (!container) throw new Error("OPFS unavailable: cannot open game container");
        this.container = container;
        this.root = await container.getDirectoryHandle("overlay", { create: true });
        await this.loadShadowIndex();
        await OverlayJournal.recover(container, records => this.replayJournal(records));
    }

    /** True when the overlay file fully masks its ROM underlay (truncated / created-fresh). */
    isShadowed(path: string): boolean {
        return this.shadowed.has(toKey(path));
    }

    /** Record that `path` now fully masks any ROM underlay (truncate / create-fresh). */
    markShadowed(path: string): void {
        const key = toKey(path);
        if (!this.shadowed.has(key)) {
            this.shadowed.add(key);
            this.indexDirty = true;
        }
    }

    timesOf(path: string): Readonly<FileTimes> | undefined {
        return this.times.size === 0 ? undefined : this.times.get(toKey(path));
    }

    setTimes(path: string, times: Readonly<FileTimes>): void {
        this.times.set(toKey(path), times);
        this.indexDirty = true;
    }

    /** The file or directory is gone. */
    private forget(key: string): void {
        const shadowed = this.shadowed.delete(key), timed = this.times.delete(key);
        if (shadowed || timed) this.indexDirty = true;
    }

    /** Load the persisted shadow (tombstone) set and the times of files from the container sidecar. */
    private async loadShadowIndex(): Promise<void> {
        this.shadowed.clear();
        this.times.clear();
        this.indexDirty = false;
        if (!this.container) return;
        try {
            const fh = await this.container.getFileHandle(SHADOW_INDEX_FILE, { create: false });
            const file = await fh.getFile();
            const parsed = JSON.parse(await file.text()) as { shadowed?: string[]; times?: Record<string, [string, string, string]> };
            if (Array.isArray(parsed.shadowed)) {
                for (const k of parsed.shadowed) this.shadowed.add(toKey(k));
            }
            for (const [key, [creation, access, write]] of Object.entries(parsed.times ?? {})) {
                this.times.set(key, { creation: BigInt(creation), access: BigInt(access), write: BigInt(write) });
            }
        } catch (e: any) {
            if (e?.name !== "NotFoundError") {
                Logger.warn(LogCategory.SYSTEM, `OPFS: loadShadowIndex failed: ${e}`);
            }
        }
    }

    /**
     * Persist the shadow set and the times to the container sidecar (sibling of overlay/, so it is
     * never visible to the guest through C:\). Prunes tombstones whose overlay file is gone.
     */
    private async saveShadowIndex(): Promise<void> {
        if (!this.container || !this.indexDirty) return;
        try {
            for (const k of Array.from(this.shadowed)) {
                const e = this.entries.get(k);
                if (!e || e.kind !== "file") this.shadowed.delete(k);
            }
            await this.persistShadowIndex();
        } catch (e) {
            this.indexDirty = true;
            Logger.warn(LogCategory.SYSTEM, `OPFS: saveShadowIndex failed: ${e}`);
        }
    }

    private async persistShadowIndex(): Promise<void> {
        this.indexDirty = false;
        const fh = await this.container!.getFileHandle(SHADOW_INDEX_FILE, { create: true });
        const writable = await fh.createWritable();
        const times: Record<string, string[]> = {};
        for (const [key, { creation, access, write }] of this.times) {
            if (!this.ephemeralFiles.has(key)) times[key] = [`${creation}`, `${access}`, `${write}`];
        }
        await writable.write(JSON.stringify({ shadowed: Array.from(this.shadowed), times }));
        await writable.close();
    }

    /**
     * Tear the overlay down on a game switch: close cached sync handles + writers, drop caches.
     * Best-effort — a failed close must not block the switch.
     */
    async close(): Promise<void> {
        // Durably commit everything written this session BEFORE dropping the in-memory
        // caches. The old path closed open writers but never flushed lazy memoryBuffer
        // entries (the common write path) and never awaited pendingFlushes, so a game
        // switch / relaunch silently discarded recent writes. flushAll() now drains both.
        try { await this.flushAll(); } catch (e) {
            Logger.warn(LogCategory.SYSTEM, `OPFS: close() flushAll failed: ${e}`);
        }
        if (this.heldTimer !== null) {
            clearTimeout(this.heldTimer);
            this.heldTimer = null;
        }
        await this.journal.close();
        if (this.writerCleanupTimer !== null) {
            clearTimeout(this.writerCleanupTimer);
            this.writerCleanupTimer = null;
        }
        this.namespaceClosed = true;
        await this.namespaceQueue;
        this.writerCache.clear();
        for (const sah of this.syncHandleCache.values()) {
            try { sah.close(); } catch { /* ignore */ }
        }
        this.syncHandleCache.clear();
        this.syncHandleLru = [];
        this.contentCache.clear();
        this.ephemeralFiles.clear();
        this.entries.clear();
        this.directoryNameIndexes.clear();
        this.pendingFlushes.clear();
        this.shadowed.clear();
        this.times.clear();
        this.indexDirty = false;
        this.removals.clear();
        this.unsaved.clear();
        this.onDisk.clear();
        this.root = null;
        this.container = null;
    }

    async loadIndex(): Promise<void> {
        await this.inNamespace(async () => {
            this.directoryNameIndexes.clear();
            if (!this.root) return;
            this.entries.clear();
            await this.scanDirectory(this.root, []);
        });
    }

    /** Files and directories whose path `read` reads differently move to that path, unless it is taken. */
    async restoreNames(read: StoredTextReader): Promise<void> {
        const moves: { key: string; path: string; kind: "file" | "dir"; target: string }[] = [];
        const taken = new Map([...this.entries].map(([key, { kind }]) => [key, kind]));
        for (const [key, { path, kind }] of this.entries) {
            const target = normalizePath(read(path)), newKey = toKey(target), there = taken.get(newKey);
            // Folders of one name become one folder. A file that is there keeps its name and all that the sidecar says about it.
            if (target === path || (there && (there === "file" || kind === "file"))) continue;
            taken.set(newKey, kind);
            moves.push({ key, path, kind, target });
            const times = this.times.get(key);
            if (this.shadowed.has(key)) this.shadowed.add(newKey);
            if (times && !there) this.times.set(newKey, times);
        }
        if (moves.length === 0) return;
        // The sidecar first: a moved file that it does not know would show the shipped file behind its end.
        if (this.container) await this.persistShadowIndex();
        const directories = moves.filter(({ kind }) => kind === "dir");
        for (const { target } of directories) await this.ensureDirectory(target);
        for (const { key, path, target, kind } of moves) {
            if (kind !== "file") continue;
            try {
                await this.inNamespace(async () => {
                    this.invalidateNameLookups(path);
                    this.invalidateNameLookups(target);
                    const from = await this.getDirectoryHandle(path, false), to = await this.getDirectoryHandle(target, true);
                    await this.moveFile(from.dirHandle, from.name, to.dirHandle, to.name);
                });
                this.forget(key);
            } catch (error) {
                this.forget(toKey(target));
                Logger.warn(LogCategory.SYSTEM, `OPFS: "${path}" keeps its name instead of "${target}": ${error}`);
            }
        }
        for (const { key, path } of directories.sort((a, b) => b.path.length - a.path.length)) {
            // One that still has files stays.
            await this.removePhysicalEntry(path, "directory").then(() => this.forget(key), () => {});
        }
        if (this.container) await this.persistShadowIndex();
        Logger.log(LogCategory.SYSTEM, `OPFS: ${moves.length} stored names restored`);
        await this.loadIndex();
    }

    hasFile(path: string): boolean {
        const entry = this.entries.get(toKey(path));
        return entry?.kind === "file";
    }

    async settleFiles(own: ReadonlyMap<string, string>, now: (key: string) => string): Promise<string[]> {
        if (!this.container) return [];
        // A start that was interrupted between a move and the index has left the mark of a file that is gone.
        for (const key of this.shadowed) if (!this.hasFile(key)) this.shadowed.delete(key);
        return settleWrittenFiles(this.container, this, own, now);
    }

    private async moveFile(from: FileSystemDirectoryHandle, name: string, to: FileSystemDirectoryHandle, newName: string): Promise<FileSystemFileHandle> {
        const file = await from.getFileHandle(name) as FileSystemFileHandle & { move?(to: FileSystemDirectoryHandle, name: string): Promise<void> };
        if (file.move) {
            await file.move(to, newName);
            return file;
        }
        const copy = await to.getFileHandle(newName, { create: true });
        try {
            const writer = await copy.createWritable();
            await writer.write(await file.getFile());
            await writer.close();
        } catch (error) {
            await to.removeEntry(newName).catch(() => {});
            throw error;
        }
        await from.removeEntry(name);
        return copy;
    }

    describeFile(key: string): Omit<SetAsideFile, "below"> {
        const times = this.times.get(key);
        return {
            path: this.entries.get(key)!.path, shadowed: this.shadowed.has(key),
            ...(times && { times: [`${times.creation}`, `${times.access}`, `${times.write}`] as const }),
        };
    }

    async moveOut(key: string, to: FileSystemDirectoryHandle, newName: string): Promise<void> {
        const { path } = this.entries.get(key)!;
        await this.inNamespace(async () => {
            this.invalidateNameLookups(path);
            const { dirHandle, name } = await this.getDirectoryHandle(path, false);
            await this.moveFile(dirHandle, name, to, newName);
        });
        this.entries.delete(key);
        this.forget(key);
        await this.persistShadowIndex();
    }

    async moveIn({ path, shadowed, times }: SetAsideFile, from: FileSystemDirectoryHandle, oldName: string): Promise<void> {
        const key = toKey(path);
        if (shadowed) this.shadowed.add(key);
        if (times) this.times.set(key, { creation: BigInt(times[0]), access: BigInt(times[1]), write: BigInt(times[2]) });
        await this.persistShadowIndex();
        await this.inNamespace(async () => {
            this.invalidateNameLookups(path);
            const { dirHandle, name } = await this.getDirectoryHandle(path, true);
            const { size } = await (await this.moveFile(from, oldName, dirHandle, name)).getFile();
            this.entries.set(key, { size, kind: "file", path });
        });
    }

    /** Register a new directory synchronously in the overlay index (CreateDirectory). */
    registerDirectorySync(path: string): void {
        const normalized = normalizePath(path);
        this.entries.set(toKey(normalized), { size: 0, kind: "dir", path: normalized });
    }

    private newWriterEntry(key: string, path: string, offset: number, replace: boolean): WriterCacheEntry {
        const now = performance.now();
        const entry: WriterCacheEntry = {
            writer: null,
            path,
            lastUsed: now,
            openedAt: now,
            queue: Promise.resolve(),
            predecessor: this.pendingFlushes.get(key),
            replaceExisting: replace,
            replacesFile: replace,
            memoryBuffer: new Uint8Array(0),
            bufferOffset: offset,
            flushTimer: null,
            flushInFlight: null,
            dirty: this.contentCache.has(key) ? { from: offset, to: offset } : undefined,
        };
        this.writerCache.set(key, entry);
        return entry;
    }

    /** Register a new/truncated overlay file synchronously; persistence is serialized through writerCache. */
    prepareCreateSync(path: string): void {
        const key = toKey(path);
        if (this.policy.isEphemeral(path)) {
            this.ephemeralFiles.set(key, new Uint8Array(0));
            this.entries.set(key, { size: 0, kind: "file", path: normalizePath(path) });
            return;
        }
        this.closeSyncHandle(path);
        const staleWriter = this.writerCache.get(key);
        if (staleWriter) {
            staleWriter.superseded = true;
            this.writerCache.delete(key);
            if (staleWriter.flushTimer !== null) {
                clearTimeout(staleWriter.flushTimer);
                staleWriter.flushTimer = null;
            }
            if (staleWriter.writer) {
                this.beforeCommit(key);
                // close() is async and holds OPFS's exclusive lock until it settles, so
                // it is registered as a pending commit rather than dropped: the next
                // writer for this path awaits it instead of failing to open (ensureWriter).
                const closing = staleWriter.writer.close().catch((e) => {
                    Logger.warn(LogCategory.SYSTEM, `OPFS: closing stale writer for "${path}" failed: ${e}`);
                });
                this.pendingFlushes.set(key, closing);
                const done = () => { if (this.pendingFlushes.get(key) === closing) this.pendingFlushes.delete(key); };
                closing.then(done, done);
            }
        }
        this.markWritten(key);
        const removed = this.removals.get(key);
        this.removals.delete(key);
        this.entries.set(key, { size: 0, kind: "file", path: normalizePath(path) });
        this.cacheReset(key);  // authoritative empty content for read-after-write
        const entry = this.newWriterEntry(key, path, 0, true);
        entry.renamed = removed !== undefined && removed !== normalizePath(path);
        this.scheduleWriterCleanup();
    }

    private bufferingEntry(key: string, path: string, offset: number): WriterCacheEntry {
        const known = this.writerCache.get(key);
        if (known) return known;
        if (!this.pendingFlushes.has(key)) this.closeSyncHandle(path);
        return this.newWriterEntry(key, path, offset, false);
    }

    /**
     * Writes to a file whose whole content is in memory stay there until it is committed, in one
     * piece: a save of a few bytes per call would otherwise be thousands of stream writes, and
     * the file on disk would be empty until the last of them. False once the file has outgrown
     * the cache; its bytes then go through the ordinary buffer.
     */
    private writeCached(key: string, path: string, entry: WriterCacheEntry, offset: number, data: Uint8Array): boolean {
        const before = this.contentCache.get(key);
        this.cacheWrite(key, offset, data);
        const { dirty } = entry;
        if (!before || !dirty) return false;
        if (!this.contentCache.has(key)) {
            entry.dirty = undefined;
            entry.bufferOffset = dirty.from;
            entry.memoryBuffer = before.slice(dirty.from, dirty.to);
            return false;
        }
        const from = Math.min(offset, before.length), end = offset + data.length;
        entry.dirty = dirty.from === dirty.to && !entry.replaceExisting ? { from, to: end }
            : { from: Math.min(dirty.from, from), to: Math.max(dirty.to, end) };
        entry.lastUsed = performance.now();
        const size = Math.max(this.entries.get(key)?.size ?? 0, end);
        this.entries.set(key, { size, kind: "file", path: normalizePath(path) });
        if (this.writerCleanupTimer === null) this.scheduleWriterCleanup();
        return true;
    }

    /**
     * Synchronous buffered write for CRT paths. Updates overlay index immediately;
     * OPFS persistence is scheduled via the same memory buffer as async writeFile.
     */
    writeFileSync(path: string, offset: number, data: Uint8Array): number {
        const key = toKey(path);
        if (this.policy.isEphemeral(path)) return this.ephemeralWrite(key, path, offset, data);
        if (this.removals.has(key)) this.prepareCreateSync(path);
        this.markWritten(key);
        const cacheEntry = this.bufferingEntry(key, path, offset);
        if (this.writeCached(key, path, cacheEntry, offset, data)) return data.length;

        const isSequential = offset === cacheEntry.bufferOffset + cacheEntry.memoryBuffer.length;
        if (isSequential && cacheEntry.memoryBuffer.length + data.length < this.WRITE_BUFFER_THRESHOLD) {
            const oldLength = cacheEntry.memoryBuffer.length;
            cacheEntry.memoryBuffer = growByteView(
                cacheEntry.memoryBuffer,
                oldLength + data.length,
                this.WRITE_BUFFER_THRESHOLD,
            );
            cacheEntry.memoryBuffer.set(data, oldLength);
            cacheEntry.lastUsed = performance.now();
            this.scheduleBufferFlush(cacheEntry, key);

            const existing = this.entries.get(key);
            const size = Math.max(existing?.size ?? 0, offset + data.length);
            this.entries.set(key, { size, kind: "file", path: normalizePath(path) });
            return data.length;
        }

        // Non-sequential write: the buffered run belongs to a different region and must be
        // committed before this one replaces the buffer. flushWriteBuffer takes it in this
        // same turn, so the overwrite below cannot race the commit.
        if (cacheEntry.memoryBuffer.length > 0) {
            void this.flushWriteBuffer(cacheEntry).catch((e) => {
                Logger.error(LogCategory.SYSTEM, `OPFS: writeFileSync("${path}") pre-flush failed: ${e}`);
            });
        }

        const buffered = new Uint8Array(data.length);
        buffered.set(data);
        cacheEntry.bufferOffset = offset;
        cacheEntry.memoryBuffer = buffered;
        cacheEntry.lastUsed = performance.now();
        this.scheduleBufferFlush(cacheEntry, key);

        const existing = this.entries.get(key);
        const size = Math.max(existing?.size ?? 0, offset + data.length);
        this.entries.set(key, { size, kind: "file", path: normalizePath(path) });
        return data.length;
    }

    resolveExistingPath(path: string): string | null {
        const entry = this.entries.get(toKey(path));
        return entry ? entry.path : null;
    }

    hasDirectory(path: string): boolean {
        const key = toKey(path);
        const entry = this.entries.get(key);
        if (entry?.kind === "dir") return true;
        for (const existing of this.entries.keys()) {
            if (existing.startsWith(`${key}\\`)) return true;
        }
        return false;
    }

    getSize(path: string): number | undefined {
        return this.entries.get(toKey(path))?.size;
    }

    /** Exact-path stat: the stored overlay entry (original-case path), if any. */
    getEntry(path: string): { kind: VfsEntryKind; size: number; path: string } | undefined {
        return this.entries.get(toKey(path));
    }

    listDirectory(path: string): VfsEntry[] {
        const normalizedPrefix = normalizePath(path);
        // The drive root normalizes to "C:\" — a trailing separator no other path has, so
        // both the prefix test and the depth test have to be built from segments rather
        // than from the raw string (`"C:\" + "\"` matches nothing, and split() yields a
        // phantom empty segment that makes every root child look too shallow). Getting
        // this wrong hides every guest-created file in the root from FindFirstFile while
        // statEntry still finds it.
        const prefixKey = toKey(normalizedPrefix);
        const prefix = prefixKey.endsWith("\\") ? prefixKey.slice(0, -1) : prefixKey;
        const prefixDepth = normalizedPrefix.split("\\").filter(Boolean).length;
        const out: VfsEntry[] = [];
        const seen = new Set<string>();

        for (const [key, entry] of this.entries.entries()) {
            if (!(key.startsWith(`${prefix}\\`))) continue;
            const entryParts = entry.path.split("\\").filter(Boolean);
            if (entryParts.length <= prefixDepth) continue;
            const name = entryParts[prefixDepth];
            const nameKey = name?.toLowerCase();
            if (!name || !nameKey || seen.has(nameKey)) continue;
            seen.add(nameKey);
            const isDir = entryParts.length > prefixDepth + 1 || entry.kind === "dir";
            out.push({
                path: normalizePath(`${normalizedPrefix}\\${name}`),
                name,
                kind: isDir ? "dir" : "file",
                size: isDir ? 0 : entry.size,
                source: "overlay",
            });
        }

        return out;
    }

    async ensureDirectory(path: string): Promise<void> {
        await this.settleRemovals(toKey(path));
        await this.inNamespace(async () => {
            this.invalidateNameLookups(path);
            if (!this.root) throw new Error("OPFS not initialized");
            let dir = this.root;
            for (const segment of toOpfsSegments(path)) {
                dir = (await this.physicalDirectory(dir, segment, true)).dir;
            }
        });
    }

    keepsWhole(size: number): boolean { return size <= this.CONTENT_CACHE_MAX_FILE; }

    replaceFileWithBurst(path: string, bytes: Uint8Array): void {
        this.prepareCreateSync(path);
        if (bytes.length > 0) this.writeFileSync(path, 0, bytes);
        this.holdFlush(path);
    }

    async replaceFile(path: string, bytes: Uint8Array, overwrite: boolean): Promise<boolean> {
        const key = toKey(path);
        await this.flushFile(path);
        return this.inNamespace(async () => {
            if (!overwrite && this.entries.has(key)) return false;
            if (this.policy.isEphemeral(path)) {
                this.ephemeralFiles.set(key, bytes.slice());
                this.entries.set(key, { size: bytes.length, kind: "file", path: normalizePath(path) });
                return true;
            }

            this.forgetJournaled(key);
            this.invalidateNameLookups(path);
            const { dirHandle, name, path: physicalPath } = await this.getDirectoryHandle(path, true);
            let handle: FileSystemFileHandle;
            let created = false;
            let writer: FileSystemWritableFileStream | undefined;
            try {
                try {
                    handle = await dirHandle.getFileHandle(name);
                    if (!overwrite) return false;
                } catch (error) {
                    if ((error as { name?: string })?.name !== "NotFoundError") throw error;
                    handle = await dirHandle.getFileHandle(name, { create: true });
                    created = true;
                }
                this.closeSyncHandle(path);
                writer = await handle.createWritable({ keepExistingData: false });
                await writer.write(bytes.slice());
                await writer.close();
            } catch (error) {
                try { await writer?.abort(); } catch {}
                if (created) {
                    try { await dirHandle.removeEntry(name); } catch {}
                }
                throw error;
            }
            this.entries.set(key, { size: bytes.length, kind: "file", path: physicalPath });
            this.onDisk.add(key);
            this.removals.delete(key);
            this.failedCommits.delete(key);
            this.cacheReset(key);
            this.cacheWrite(key, 0, bytes);
            return true;
        });
    }

    async truncateFile(path: string): Promise<void> {
        this.prepareCreateSync(path);
    }

    /**
     * Truncate a file to a specific size (not necessarily 0).
     * Used by SetEndOfFile.
     */
    async truncateFileAt(path: string, size: number): Promise<void> {
        Logger.verbose(LogCategory.SYSTEM, `VFS: truncateFileAt("${path}", ${size}) starting`);
        if (size === 0) {
            return this.truncateFile(path);
        }
        if (this.policy.isEphemeral(path)) {
            const key = toKey(path);
            const cur = this.ephemeralFiles.get(key) ?? new Uint8Array(0);
            const next = new Uint8Array(size);
            next.set(cur.subarray(0, Math.min(cur.length, size)), 0);
            this.ephemeralFiles.set(key, next);
            this.entries.set(key, { size, kind: "file", path: normalizePath(path) });
            return;
        }
        const cached = this.contentCache.get(toKey(path));
        if (cached && size <= this.CONTENT_CACHE_MAX_FILE) {
            const key = toKey(path), resized = new Uint8Array(size);
            resized.set(cached.subarray(0, Math.min(cached.length, size)), 0);
            this.markWritten(key);
            this.contentCache.set(key, resized);
            const entry = this.bufferingEntry(key, path, 0);
            if (entry.dirty) {
                entry.dirty = { from: 0, to: size };
                entry.replaceExisting = true;
                entry.replacesFile = true;
                entry.lastUsed = performance.now();
                this.entries.set(key, { size, kind: "file", path: normalizePath(path) });
                if (this.writerCleanupTimer === null) this.scheduleWriterCleanup();
                return;
            }
        }
        try {
            const key = toKey(path);
            this.forgetJournaled(key);
            const staleWriter = this.writerCache.get(key);
            if (staleWriter) {
                this.writerCache.delete(key);
                if (staleWriter.flushTimer !== null) {
                    clearTimeout(staleWriter.flushTimer);
                    staleWriter.flushTimer = null;
                }
                // Bytes below the new EOF may still exist only in the write buffer.
                await this.flushWriteBuffer(staleWriter);
                await staleWriter.queue;
                try { await staleWriter.writer?.close(); } catch (e) { this.recordLoss(staleWriter); throw e; }
            }
            this.closeSyncHandle(path);
            const handle = await this.getFileHandle(path, true);
            // SetEndOfFile keeps everything below the new end; createWritable defaults to an
            // EMPTY stage, so without this the truncate would commit `size` zero bytes.
            const writer = await handle.createWritable({ keepExistingData: true });
            await writer.truncate(size);
            await writer.close();
            this.entries.set(toKey(path), { size, kind: "file", path: normalizePath(path) });
            // Keep the in-memory content cache consistent with the new size.
            const buf = this.contentCache.get(key);
            if (buf) {
                if (size <= this.CONTENT_CACHE_MAX_FILE) {
                    const resized = new Uint8Array(size);
                    resized.set(buf.subarray(0, Math.min(buf.length, size)), 0);
                    this.contentCache.set(key, resized);
                } else {
                    this.contentCache.delete(key);
                }
            }
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `VFS: truncateFileAt("${path}", ${size}) failed: ${e}`);
            throw e;
        }
    }

    /**
     * Synchronous read using a cached FileSystemSyncAccessHandle.
     * Returns null if no sync handle is cached for this path.
     */
    readFileSyncVia(path: string, offset: number, length: number): Uint8Array | null {
        const key = toKey(path);

        if (this.policy.isEphemeral(path)) return this.ephemeralRead(key, offset, length);
        this.assertKnownIdentity(path);

        // Authoritative in-memory content (files written/truncated this session) — exact
        // read-after-write without touching OPFS handles.
        const cached = this.cacheRead(key, offset, length);
        if (cached !== null) return cached;

        // Check writer memory buffer first — sync handles can't see uncommitted writes
        const writerEntry = this.writerCache.get(key);
        if (writerEntry) {
            const bufStart = writerEntry.bufferOffset;
            const bufEnd = bufStart + writerEntry.memoryBuffer.length;
            if (writerEntry.memoryBuffer.length > 0 && offset >= bufStart && offset + length <= bufEnd) {
                const relOffset = offset - bufStart;
                return writerEntry.memoryBuffer.slice(relOffset, relOffset + length);
            }
            // Active writer but the buffer can't serve this range synchronously. Reading a
            // cached sync handle here would race the writer's uncommitted data, so defer to
            // the async path (readFile) which commits the writer before reading.
            return null;
        }

        // A commit (flushFile) is in flight for this file — its bytes aren't durable yet.
        // Force the async read path so the caller awaits the pending flush first.
        if (this.pendingFlushes.has(key)) return null;

        const handle = this.syncHandleCache.get(key);
        if (!handle) return null;

        // Touch LRU
        const idx = this.syncHandleLru.indexOf(key);
        if (idx >= 0) this.syncHandleLru.splice(idx, 1);
        this.syncHandleLru.push(key);

        const buffer = new Uint8Array(length);
        const bytesRead = readSyncAccessHandle(handle, buffer, offset);
        return buffer.subarray(0, bytesRead);
    }

    /**
     * Open or return a cached FileSystemSyncAccessHandle for the given path.
     * Returns null if a writer is active (exclusive lock conflict) or the file is absent
     * (when create=false). A sync access handle is exclusive, so callers must ensure no
     * WritableFileStream is open for the same file first (writerCache empty / writer closed).
     */
    private async ensureSyncHandle(path: string, create = false, speculative = false, retiredCommit = false): Promise<any /* FileSystemSyncAccessHandle */ | null> {
        const key = toKey(path);

        // At most one extra pass: joining a less permissive open can leave this caller
        // without the handle it was entitled to, and it then opens its own.
        for (let attempt = 0; attempt < 2; attempt++) {
            const existing = this.syncHandleCache.get(key);
            if (existing) return existing;

            // Don't open if writer is active — a WritableFileStream and a sync access handle
            // can't coexist on the same OPFS file (createSyncAccessHandle would throw).
            if (!retiredCommit && this.writerCache.has(key)) return null;

            // The handle is an EXCLUSIVE lock, so a second open of the same path while the
            // first is still in flight does not race — it fails. Speculative warms make that
            // overlap the normal case (open, then read before the warm lands), and a demand
            // read that opened its own would then take the failure AND still park. One
            // in-flight open per path, shared by whoever asks next.
            const inFlight = this.syncHandleOpens.get(key);
            if (inFlight) {
                const joined = await inFlight.promise;
                // A handle is a handle whatever opened it. A null, though, may be nothing
                // more than "create=false and the file did not exist" — a caller entitled to
                // CREATE must not inherit that refusal, so it retries with its own open.
                if (joined || inFlight.create || !create) return joined;
                continue;
            }

            // A sync access handle is an exclusive lock on the file, so MAX_SYNC_HANDLES is a
            // lock footprint, not a cache size. A SPECULATIVE warm may only fill spare
            // capacity: letting it evict would let a title that opens hundreds of overlay
            // files (shader cache, saves) throw away handles that demand reads established
            // and are still being read through — trading one park for many.
            if (speculative && this.syncHandleCache.size >= this.MAX_SYNC_HANDLES) return null;

            const open = this.openSyncHandle(path, key, create);
            this.syncHandleOpens.set(key, { create, promise: open });
            try {
                return await open;
            } finally {
                this.syncHandleOpens.delete(key);
            }
        }
        return this.syncHandleCache.get(key) ?? null;
    }

    private async openSyncHandle(path: string, key: string, create: boolean): Promise<any | null> {
        const revokedAt = this.syncHandleRevocations.get(key) ?? 0;
        try {
            // Evict LRU if at capacity
            while (this.syncHandleCache.size >= this.MAX_SYNC_HANDLES && this.syncHandleLru.length > 0) {
                const evictKey = this.syncHandleLru.shift()!;
                const evictHandle = this.syncHandleCache.get(evictKey);
                if (evictHandle) {
                    evictHandle.close();
                    this.syncHandleCache.delete(evictKey);
                }
            }

            const fileHandle = await this.getFileHandle(path, create);
            const syncHandle = await (fileHandle as any).createSyncAccessHandle();
            // A writer/delete/truncate path may have revoked this file's handle while the
            // two awaits above ran. Publishing now would hand back a lock nobody asked to
            // keep and block the writer that revoked it.
            if ((this.syncHandleRevocations.get(key) ?? 0) !== revokedAt) {
                try { syncHandle.close(); } catch { /* already gone */ }
                return null;
            }
            this.syncHandleCache.set(key, syncHandle);
            this.syncHandleLru.push(key);
            // The counter has done its job for this path: nothing else can be mid-await on
            // it (one open in flight per key), so drop it rather than keep a per-path entry
            // for the session. A later revoke restarts it from 0, which still differs from
            // the 0 a subsequent open captures only if it happened — which is the test.
            this.syncHandleRevocations.delete(key);
            return syncHandle;
        } catch (e) {
            Logger.warn(LogCategory.SYSTEM, `OPFS: ensureSyncHandle("${path}") failed: ${e}`);
            return null;
        }
    }

    /**
     * Start opening the read-side sync access handle for a file the guest has just
     * opened, so the first read does not have to park waiting for it. Fire-and-forget by
     * construction: ensureSyncHandle swallows its own failures, and losing the race just
     * leaves that first read on the async path it takes today. Skipped where a sync
     * handle would answer nothing (RAM-served content) or would take a lock away from a
     * writer.
     */
    prewarmSyncHandle(path: string): void {
        // A/B kill-switch: globalThis.__noOverlayWarm restores warm-at-first-read.
        if ((globalThis as { __noOverlayWarm?: boolean }).__noOverlayWarm) return;
        const key = toKey(path);
        if (this.syncHandleCache.has(key)) { vfsIoCensus.warmSkippedHandle++; return; }
        if (this.policy.isEphemeral(path)) { vfsIoCensus.warmSkippedEphemeral++; return; }
        if (this.contentCache.has(key)) { vfsIoCensus.warmSkippedCached++; return; }
        if (this.writerCache.has(key)) { vfsIoCensus.warmSkippedWriter++; return; }
        if (!this.hasFile(path)) { vfsIoCensus.warmSkippedNoFile++; return; }
        if (this.syncHandleCache.size >= this.MAX_SYNC_HANDLES) { vfsIoCensus.warmSkippedCapacity++; return; }
        vfsIoCensus.warmAttempted++;
        void this.ensureSyncHandle(path, false, true).then((h) => { if (h) vfsIoCensus.warmLanded++; });
    }

    /** Close a cached sync handle (e.g. before opening a writer for the same file). */
    private closeSyncHandle(path: string): void {
        const key = toKey(path);
        this.syncHandleRevocations.set(key, (this.syncHandleRevocations.get(key) ?? 0) + 1);
        const handle = this.syncHandleCache.get(key);
        if (handle) {
            handle.close();
            this.syncHandleCache.delete(key);
            const idx = this.syncHandleLru.indexOf(key);
            if (idx >= 0) this.syncHandleLru.splice(idx, 1);
        }
    }

    async readFile(path: string, offset: number, length: number): Promise<Uint8Array> {
        Logger.verbose(LogCategory.SYSTEM, `OPFS: readFile("${path}", offset=${offset}, length=${length}) starting`);

        const key = toKey(path);

        if (this.policy.isEphemeral(path)) return this.ephemeralRead(key, offset, length);
        this.assertKnownIdentity(path);

        // Authoritative in-memory content (files written/truncated this session).
        const cached = this.cacheRead(key, offset, length);
        if (cached !== null) return cached;

        // Wait out any in-flight commit (CloseHandle → flushFile runs fire-and-forget) so a
        // write→close→reopen→read sequence observes the committed bytes, not stale content.
        const inFlight = this.pendingFlushes.get(key);
        if (inFlight) { try { await inFlight; } catch { /* commit error already logged */ } }

        // If there's an active writer with uncommitted data, handle it before reading.
        // WritableFileStream changes aren't visible to readers until writer.close().
        const writerEntry = this.writerCache.get(key);
        if (writerEntry) {
            const buf = writerEntry.memoryBuffer;
            const bufStart = writerEntry.bufferOffset;
            // If memory buffer fully covers the requested range, serve directly
            if (buf.length > 0 && offset >= bufStart && offset + length <= bufStart + buf.length) {
                const relOffset = offset - bufStart;
                Logger.verbose(LogCategory.SYSTEM, `OPFS: readFile("${path}") served from writer memoryBuffer, ${length} bytes`);
                return buf.slice(relOffset, relOffset + length);
            }
            // Otherwise flush and close writer so OPFS has committed data
            this.writerCache.delete(key);
            if (writerEntry.flushTimer !== null) {
                clearTimeout(writerEntry.flushTimer);
                writerEntry.flushTimer = null;
            }
            this.beforeCommit(key);
            await this.flushWriteBuffer(writerEntry);
            await writerEntry.queue;
            try { await writerEntry.writer?.close(); } catch { this.recordLoss(writerEntry); }
            Logger.verbose(LogCategory.SYSTEM, `OPFS: readFile("${path}") flushed and closed active writer before read`);
        }

        // Try sync handle first (already cached)
        const syncResult = this.readFileSyncVia(path, offset, length);
        if (syncResult !== null) {
            Logger.verbose(LogCategory.SYSTEM, `OPFS: readFile("${path}") served from sync handle, ${syncResult.length} bytes`);
            return syncResult;
        }

        // Try to open a sync handle for future reads
        const syncHandle = await this.ensureSyncHandle(path);
        if (syncHandle) {
            const buffer = new Uint8Array(length);
            const bytesRead = readSyncAccessHandle(syncHandle, buffer, offset);
            Logger.verbose(LogCategory.SYSTEM, `OPFS: readFile("${path}") opened sync handle, read ${bytesRead} bytes`);
            return buffer.subarray(0, bytesRead);
        }

        // Fall back to File API (sync handle unavailable)
        try {
            const handle = await this.getFileHandle(path, false);
            const file = await handle.getFile();
            const slice = file.slice(offset, offset + length);
            const buf = await slice.arrayBuffer();
            return new Uint8Array(buf);
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `OPFS: readFile("${path}", offset=${offset}, length=${length}) failed: ${e}`);
            throw e;
        }
    }

    async writeFile(path: string, offset: number, data: Uint8Array): Promise<number> {
        try {
            const key = toKey(path);
            if (this.policy.isEphemeral(path)) return this.ephemeralWrite(key, path, offset, data);
            if (this.removals.has(key)) this.prepareCreateSync(path);
            this.markWritten(key);
            const cacheEntry = this.bufferingEntry(key, path, offset);
            if (this.writeCached(key, path, cacheEntry, offset, data)) return data.length;

            const isSequential = offset === cacheEntry.bufferOffset + cacheEntry.memoryBuffer.length;

            if (isSequential && cacheEntry.memoryBuffer.length + data.length < this.WRITE_BUFFER_THRESHOLD) {
                const oldLength = cacheEntry.memoryBuffer.length;
                cacheEntry.memoryBuffer = growByteView(
                    cacheEntry.memoryBuffer,
                    oldLength + data.length,
                    this.WRITE_BUFFER_THRESHOLD,
                );
                cacheEntry.memoryBuffer.set(data, oldLength);
                cacheEntry.lastUsed = performance.now();
                this.scheduleBufferFlush(cacheEntry, key);

                const existing = this.entries.get(key);
                const size = Math.max(existing?.size ?? 0, offset + data.length);
                this.entries.set(key, { size, kind: "file", path: normalizePath(path) });
                return data.length;
            }

            // Take the buffered run and re-anchor BEFORE yielding. flushWriteBuffer has
            // already emptied memoryBuffer synchronously; anything appended during the
            // awaits below belongs to a later run and must survive them, so this is the
            // only point at which the anchor may be moved.
            const flush = this.flushWriteBuffer(cacheEntry);
            cacheEntry.bufferOffset = offset + data.length;
            const run = (async () => {
                await flush;
                await this.ensureWriter(cacheEntry);
                const buffer = new Uint8Array(data).buffer;
                const doWrite = async () => {
                    await cacheEntry!.writer!.seek(offset);
                    await cacheEntry!.writer!.write(buffer);
                    cacheEntry!.lastUsed = performance.now();
                };
                cacheEntry.queue = cacheEntry.queue.then(doWrite, doWrite);
                await cacheEntry.queue;
            })();

            // Close/idle cleanup must drain admission as well as the queued stream write.
            cacheEntry.flushInFlight = run;
            try {
                await run;
            } finally {
                if (cacheEntry.flushInFlight === run) cacheEntry.flushInFlight = null;
            }

            this.scheduleWriterCleanup();

            const existing = this.entries.get(key);
            const size = Math.max(existing?.size ?? 0, offset + data.length);
            this.entries.set(key, { size, kind: "file", path: normalizePath(path) });
            return data.length;
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `OPFS: writeFile("${path}", offset=${offset}, size=${data.length}) failed: ${e}`);
            throw e;
        }
    }

    /** Siloed OPFS streams copy committed bytes at open; copying before an older close loses writes. */
    private async ensureWriter(entry: WriterCacheEntry): Promise<void> {
        if (entry.writer) return;
        if (entry.predecessor) {
            try { await entry.predecessor; } catch { /* its owner logs the commit failure */ }
            entry.predecessor = undefined;
        }
        this.closeSyncHandle(entry.path);
        const keepExistingData = !entry.replaceExisting;
        const open = async (): Promise<FileSystemWritableFileStream> => {
            const handle = await this.getFileHandle(entry.path, true);
            return handle.createWritable({ keepExistingData });
        };
        try {
            entry.writer = await open();
        } catch (e) {
            if ((e as { name?: string })?.name !== "NoModificationAllowedError") throw e;
            const key = toKey(entry.path);
            // Only a commit we are NOT part of can still settle; the one that is awaiting
            // this call cannot, and awaiting it wedges the path's chain permanently.
            const pending = this.committingPaths.has(key) ? undefined : this.pendingFlushes.get(key);
            if (pending) { try { await pending; } catch { /* its owner logs it */ } }
            // A sync-handle open still in flight holds the same exclusive lock and is
            // invisible to closeSyncHandle (which only bumps the revocation counter for
            // it). Let it land first, then revoke it, or the retry hits the same conflict
            // and the exception escapes with the guest's bytes unwritten.
            const opening = this.syncHandleOpens.get(key);
            if (opening) { try { await opening.promise; } catch { /* openSyncHandle logs it */ } }
            this.closeSyncHandle(entry.path);
            Logger.warn(LogCategory.SYSTEM,
                `OPFS: ensureWriter("${entry.path}") lock conflict — retrying after in-flight commit`);
            entry.writer = await open();
        }
        entry.replaceExisting = false;
    }

    /**
     * Last-resort commit for a buffered run whose WritableFileStream cannot be opened:
     * a sync access handle takes the same lock through a different door. Only usable
     * once the entry is out of writerCache (ensureSyncHandle refuses otherwise), which
     * is exactly the drain/cleanup case. Returns false if it could not commit.
     */
    private async commitBufferViaSyncHandle(path: string, offset: number, buf: Uint8Array): Promise<boolean> {
        const sh = await this.ensureSyncHandle(path, true);
        if (!sh) return false;
        this.forgetJournaled(toKey(path));
        try {
            sh.write(buf, { at: offset });
            sh.flush();
            return true;
        } catch (e) {
            Logger.error(LogCategory.SYSTEM,
                `OPFS: sync-handle fallback for "${path}" (offset=${offset}, ${buf.length} bytes) failed: ${e}`);
            return false;
        }
    }

    /**
     * Commit the entry's buffered run.
     *
     * The take-and-swap happens in THIS JS turn, before any await, and a flush already
     * in flight is CHAINED onto rather than awaited-and-returned. Both matter: callers
     * (writeFileSync's pre-flush, writeFile, readFile, drainWriters) assume that once
     * this has been *called* the buffered bytes are spoken for, and then overwrite
     * memoryBuffer/bufferOffset. An early return that left the buffer in place — which
     * is exactly what the flushInFlight branch did — dropped that run silently.
     */
    private async flushWriteBuffer(entry: WriterCacheEntry): Promise<void> {
        const bufferToWrite = entry.memoryBuffer;
        const offsetToWrite = entry.bufferOffset;
        if (bufferToWrite.length > 0) {
            entry.bufferOffset = offsetToWrite + bufferToWrite.length;
            entry.memoryBuffer = new Uint8Array(0);
        }
        if (entry.flushTimer !== null) {
            clearTimeout(entry.flushTimer);
            entry.flushTimer = null;
        }

        const prior = entry.flushInFlight;
        const run = (async () => {
            if (prior) {
                try { await prior; } catch { /* the flush that owns it logs it */ }
            }
            if (bufferToWrite.length === 0) {
                if (entry.replaceExisting) {
                    await this.ensureWriter(entry);
                }
                return;
            }

            try {
                await this.ensureWriter(entry);
            } catch (e) {
                // The buffer has already been taken out of the entry, so giving up here
                // DROPS guest bytes. Try the other door before losing them, and if that
                // fails too, say so at error level — this is data loss, not a hiccup.
                Logger.warn(LogCategory.SYSTEM,
                    `OPFS: writer unavailable for "${entry.path}" (offset=${offsetToWrite}, ${bufferToWrite.length} bytes): ${e}`);
                if (await this.commitBufferViaSyncHandle(entry.path, offsetToWrite, bufferToWrite)) return;
                throw e;
            }
            const doFlush = async () => {
                await entry.writer!.seek(offsetToWrite);
                // growByteView hands back a subarray, so the buffer is the RIGHT one only when
                // the view spans it exactly — byteOffset included, or a shifted view persists
                // the wrong bytes at the wrong length.
                const exact = bufferToWrite.byteOffset === 0 && bufferToWrite.length === bufferToWrite.buffer.byteLength
                    ? bufferToWrite.buffer
                    : new Uint8Array(bufferToWrite).buffer;
                await entry.writer!.write(asArrayBuffer(exact));
                entry.lastUsed = performance.now();
            };
            entry.queue = entry.queue.then(doFlush, doFlush);
            await entry.queue;
            this.writeProgress++;
        })();

        entry.flushInFlight = run;
        try {
            await run;
        } catch (e) {
            if (bufferToWrite.length > 0) {
                Logger.error(LogCategory.SYSTEM,
                    `OPFS: LOST ${bufferToWrite.length} buffered bytes at offset ${offsetToWrite} of "${entry.path}": ${e}`);
                this.recordLoss(entry);
            }
            throw e;
        } finally {
            if (entry.flushInFlight === run) {
                entry.flushInFlight = null;
            }
        }
    }

    private recordLoss(entry: WriterCacheEntry): void {
        if (entry.superseded) return;
        entry.lostBytes = true;
        this.failedCommits.set(toKey(entry.path), entry.path);
    }

    private scheduleBufferFlush(entry: WriterCacheEntry, key: string): void {
        if (entry.flushTimer !== null) return; // Already scheduled

        entry.flushTimer = setTimeout(async () => {
            entry.flushTimer = null;
            const current = this.writerCache.get(key);
            if (current === entry) {
                try { await this.flushWriteBuffer(entry); } catch {}
                this.scheduleWriterCleanup();
            }
        }, this.WRITE_BUFFER_FLUSH_MS) as unknown as number;
    }

    async flushFile(path: string): Promise<void> {
        const key = toKey(path);
        if (this.ephemeralFiles.has(key)) return;  // ephemeral — nothing to persist
        this.dropHeld(key);
        const cacheEntry = this.writerCache.get(key);
        if (!cacheEntry) {
            // Nothing buffered, but a previous flush may still be committing — let readers
            // that already awaited it proceed (no-op).
            return this.pendingFlushes.get(key);
        }

        // flushFile is driven by CloseHandle — the guest is done writing this handle.
        // The buffered bytes MUST be committed so the very next open()+read() observes
        // them (UE1 launcher rewrites then immediately re-reads HP.ini). OPFS forbids a
        // WritableFileStream and a FileSystemSyncAccessHandle on the same file at once, so
        // we commit through the sync-handle path (which also stays cached to serve the
        // imminent read) and only fall back to the writable when one is already open.
        const prev = this.pendingFlushes.get(key);
        const run = (async () => {
            if (prev) { try { await prev; } catch { /* ignore */ } }
            if (this.writerCache.get(key) !== cacheEntry) return; // superseded by a newer writer

            this.committingPaths.add(key);
            let failed = false;
            let wholeFile = false;
            try {
                if (cacheEntry.flushTimer !== null) {
                    clearTimeout(cacheEntry.flushTimer);
                    cacheEntry.flushTimer = null;
                }
                // Drop the entry up front: ensureSyncHandle() refuses while a writer entry
                // exists, and removing it lets the post-commit reader open a fresh sync
                // handle. It also gives the drain below an END: the write paths attach a
                // buffered run to whatever writerCache holds for this key.
                this.writerCache.delete(key);

                // Draining once is not enough. A flush that starts while we are awaiting the
                // previous one installs its own flushInFlight, and it has ALREADY taken its
                // bytes out of memoryBuffer — so those bytes are in neither place we look,
                // and its write lands in the stream closed below. Drain until quiescent.
                while (cacheEntry.flushInFlight) {
                    try {
                        await cacheEntry.flushInFlight;
                    } catch (e) {
                        failed = true;
                        Logger.warn(LogCategory.SYSTEM, `OPFS: flushFile("${path}") in-flight buffer flush failed: ${e}`);
                    }
                }

                const whole = cacheEntry.dirty ? this.contentCache.get(key) : undefined;
                const replace = cacheEntry.replaceExisting;
                const pendingOffset = !whole ? cacheEntry.bufferOffset : replace ? 0 : cacheEntry.dirty!.from;
                // A copy, as the guest may write on while the file is being opened.
                const pending = whole ? whole.slice(pendingOffset, replace ? whole.length : cacheEntry.dirty!.to) : cacheEntry.memoryBuffer;
                wholeFile = (!!cacheEntry.replacesFile && !cacheEntry.lostBytes) || (pendingOffset === 0 && pending.length > 0
                    && pending.length >= (this.entries.get(key)?.size ?? Infinity));

                try {
                    this.beforeCommit(key, cacheEntry);
                    if (cacheEntry.renamed && this.onDisk.has(key)) await this.removeFromDisk(key, path);
                    if (cacheEntry.writer) {
                        // A WritableFileStream was already opened for this file — finish through
                        // it and close so the file is committed.
                        if (pending.length > 0) {
                            await cacheEntry.writer.seek(pendingOffset);
                            // SAB-backed: cast at DOM boundary
                            const exact = pending.byteOffset === 0 && pending.length === pending.buffer.byteLength
                                ? pending.buffer
                                : new Uint8Array(pending);
                            await cacheEntry.writer.write(exact as unknown as FileSystemWriteChunkType);
                        }
                        await cacheEntry.queue;
                        await cacheEntry.writer.close();
                    } else if (pending.length > 0 || replace) {
                        // Lazy case (the common one): commit synchronously via a sync access
                        // handle. createSyncAccessHandle requires the file to exist, so create it.
                        // Reads are served from contentCache regardless, so a failure here only
                        // costs cross-session persistence, not in-session read-after-write.
                        // The successor waits for this commit; its queued entry holds no physical lock.
                        // Without a journal record only a stream replaces a file in one step.
                        const inPlace = !replace || !this.onDisk.has(key) || this.journaled.has(key);
                        const sh = inPlace ? await this.ensureSyncHandle(path, true, false, true) : null;
                        if (sh) {
                            if (replace) sh.truncate(pendingOffset + pending.length);
                            const written = sh.write(pending, { at: pendingOffset });
                            if (written !== pending.length) throw new Error('Incomplete OPFS write');
                            sh.flush();
                        } else {
                            await this.ensureWriter(cacheEntry);
                            if (pending.length > 0) {
                                await cacheEntry.writer!.seek(pendingOffset);
                                await cacheEntry.writer!.write(new Uint8Array(pending));
                            }
                            await cacheEntry.writer!.close();
                        }
                    }
                } catch (e) {
                    failed = true;
                    Logger.warn(LogCategory.SYSTEM, `OPFS: flushFile("${path}") commit failed: ${e}`);
                }
            } finally {
                if (failed) {
                    this.failedCommits.set(key, path);
                    if (cacheEntry.dirty && !cacheEntry.superseded) this.retryCommit(key, path);
                } else {
                    if (wholeFile) this.failedCommits.delete(key);
                    const journaled = this.journaled.get(key);
                    if (journaled && !cacheEntry.lostBytes) journaled.committed = true;
                    if ((this.contentCache.get(key)?.length ?? 0) > this.CONTENT_CACHE_KEEP_FILE
                        && !this.writerCache.has(key)) this.contentCache.delete(key);
                }
                this.writeProgress++;
                this.committingPaths.delete(key);
            }
        })();

        this.pendingFlushes.set(key, run);
        const cleanup = () => { if (this.pendingFlushes.get(key) === run) this.pendingFlushes.delete(key); };
        run.then(cleanup, cleanup);
        await run;
    }

    /**
     * Durably commit every overlay write to OPFS, then settle in-flight commits.
     * This is the teardown barrier: once it resolves, a fresh boot's loadIndex() /
     * scanDirectory() observes every file written this session.
     *
     * Crucially it CLOSES each writer — an OPFS WritableFileStream only persists its
     * changes on close(). The previous implementation merely flushed buffers into the
     * still-open streams, so nothing it "flushed" was actually durable; files created
     * late in a session were lost on relaunch and the guest had to re-create them on
     * the next run (the "create -> not found -> crash, relaunch, repeat" symptom).
     */
    async flushAll(): Promise<void> {
        await this.releaseHeld(true);
        await this.commitQueue;
        await this.drain();
        this.clearJournalWhenCommitted();
    }

    private async drain(): Promise<void> {
        // Settle in-flight CloseHandle commits FIRST: flushFile holds a sync access
        // handle, and OPFS refuses a WritableFileStream on a file one is open on — so
        // draining first makes the drain fail on exactly the files a commit just touched.
        await this.settlePendingFlushes();
        await this.drainWriters();
        // ...and again for anything the drain kicked off.
        await this.settlePendingFlushes();
        // Persist CoW tombstones so a relaunch re-opens the truncated state, not stale ROM.
        await this.saveShadowIndex();
    }

    holdFlush(path: string): void {
        const key = toKey(path);
        const entry = this.writerCache.get(key);
        if (!entry || this.ephemeralFiles.has(key)) return;
        if (entry.flushTimer !== null) {
            clearTimeout(entry.flushTimer);
            entry.flushTimer = null;
        }
        this.hold(key, path, (this.contentCache.get(key) ?? entry.memoryBuffer).length);
    }

    private hold(key: string, path: string, bytes: number): void {
        const known = this.held.get(key);
        if (known) {
            known.reopened = false;
        } else {
            const now = performance.now();
            if (this.held.size === 0) {
                this.heldSince = now;
                this.widestGap = 0;
            } else {
                this.widestGap = Math.max(this.widestGap, now - this.lastHeld);
            }
            this.lastHeld = now;
            this.held.set(key, { path, reopened: false, bytes: 0 });
            if (this.container) void this.journal.prepare(this.container);
        }
        this.countHeld(this.held.get(key)!, bytes);
        // The journal does not take a burst above its limit, so waiting would only pile up memory.
        if (this.heldBytes > OverlayJournal.MAX_BYTES
            || this.heldBytes > this.BURST_BYTES && ![...this.held.keys()].some(k => this.onDisk.has(k))) void this.releaseHeld(false);
        else this.scheduleRelease();
    }

    /**
     * The guest is replacing a file right now. Until it is done, the disk keeps the old one, and
     * whatever else belongs to the save waits with it. Other files wait only for a rewrite that
     * began a moment ago: a log that is written all the time is no save.
     */
    private rewriting(): boolean {
        const now = performance.now();
        for (const [key, entry] of this.writerCache) {
            if (!entry.replacesFile || !entry.dirty || !this.replacesOnDisk(key)) continue;
            const held = this.held.get(key);
            if (held && !held.reopened || now - entry.lastUsed >= this.REWRITE_ACTIVE_MS) continue;
            if (now - entry.openedAt < (held ? this.MAX_REWRITE_MS : this.MAX_HOLD_MS)) return true;
        }
        return false;
    }

    replaces(path: string): boolean {
        const key = toKey(path), entry = this.writerCache.get(key);
        return !!entry?.dirty && !!entry.replacesFile && this.replacesOnDisk(key);
    }

    private replacesOnDisk(key: string): boolean {
        return this.onDisk.has(key) || this.held.has(key);
    }

    /**
     * A log that is opened, written and closed with every line is no save, and each commit copies
     * the whole file. Until its writes stop it is committed at most twice per REPEAT_MS this way.
     */
    holdFlushUnlessRepeated(path: string): void {
        const key = toKey(path), now = performance.now();
        const seen = this.closes.get(key);
        if (!seen || now - seen.since > this.REPEAT_MS) {
            if (this.closes.size >= 1024) this.closes.clear();
            this.closes.set(key, { since: now, count: 1 });
        } else if (++seen.count > 2 && !this.held.has(key)) {
            return;
        }
        this.holdFlush(path);
    }

    private countHeld(file: HeldFile, bytes: number): void {
        this.heldBytes += bytes - file.bytes;
        file.bytes = bytes;
    }

    private dropHeld(key: string): void {
        const file = this.held.get(key);
        if (!file) return;
        this.countHeld(file, 0);
        this.held.delete(key);
    }

    setHidden(hidden: boolean): void {
        this.hidden = hidden;
        if (this.held.size > 0) this.scheduleRelease();
    }

    private quietPeriod(): number {
        // A deleted file is mostly about to be written anew.
        if (!this.hidden && this.removals.size > 0 && [...this.held.keys()].some(key => this.removals.has(key))) return this.REPLACE_QUIET_MS;
        // A new file is not safe before it is on disk. One that replaces another may be the first
        // of several, and until the others follow the old ones are still whole.
        if (this.held.size === 1) return this.hidden ? 0 : this.onDisk.has([...this.held.keys()][0]!) ? this.REPLACE_QUIET_MS : this.LONE_FILE_MS;
        const least = this.hidden ? this.HIDDEN_QUIET_MS : this.QUIET_MS;
        return Math.min(this.MAX_QUIET_MS, Math.max(least, this.widestGap * 3));
    }

    private scheduleRelease(after = 0): void {
        if (this.heldTimer !== null) clearTimeout(this.heldTimer);
        const due = Math.max(performance.now() + after, Math.min(this.lastHeld + this.quietPeriod(), this.heldSince + this.MAX_HOLD_MS));
        this.heldTimer = setTimeout(() => {
            this.heldTimer = null;
            void this.releaseHeld(false);
        }, Math.max(0, due - performance.now())) as unknown as number;
    }

    private async releaseHeld(everything: boolean): Promise<void> {
        if (this.heldTimer !== null) {
            clearTimeout(this.heldTimer);
            this.heldTimer = null;
        }
        if (this.held.size > 0 && this.container && !this.journal.ready) {
            await this.journal.prepare(this.container);
        }
        if (!everything && this.held.size > 0 && this.heldBytes <= OverlayJournal.MAX_BYTES && this.rewriting()) {
            this.scheduleRelease(100);
            return;
        }
        const released: Array<[string, HeldFile]> = [];
        for (const [key, file] of this.held) {
            if (file.reopened && !everything) continue;
            this.dropHeld(key);
            if (this.writerCache.has(key) || this.removals.has(key)) released.push([key, file]);
        }
        if (this.held.size > 0) this.heldSince = performance.now();
        if (released.length === 0) return;
        const burst = this.journalBurst(released.map(([key]) => key));
        if (!burst) {
            this.keepUnsaved(released);
            return;
        }
        if (this.unsaved.size > 0) for (const key of burst) this.unsaved.delete(key);
        this.queuedCommits += burst.length;
        this.commitQueue = this.commitQueue.then(() => this.commitBurst(burst));
    }

    /**
     * The disk has no room for the burst. Writing it in place would destroy the old files and then
     * fail, so they stay; the guest goes on with the new ones in memory, and the commit is repeated.
     */
    private keepUnsaved(released: Array<[string, HeldFile]>): void {
        const paths = released.map(([, file]) => file.path);
        if (released.some(([key]) => !this.unsaved.has(key))) {
            Logger.error(LogCategory.SYSTEM, `OPFS: no room to save ${paths.join(", ")} — the files on disk stay as they are`);
        }
        for (const [key, { path }] of released) {
            this.unsaved.set(key, path);
            this.failedCommits.set(key, path);
            this.hold(key, path, (this.contentCache.get(key) ?? this.writerCache.get(key)?.memoryBuffer)?.length ?? 0);
        }
        this.scheduleRelease(this.RETRY_MS);
    }

    /**
     * Returns the commit order: files the journal cannot hold go first, so that only they are
     * unprotected, and deletions last, so that nothing goes before what replaces it is there.
     * Null if there is no room for the burst.
     */
    private journalBurst(burst: string[]): string[] | null {
        const files: JournalFile[] = [];
        const keys: string[] = [];
        const unprotected: string[] = [];
        const removed: string[] = [];
        let total = 0, growth = 0;
        for (const key of burst) {
            const entry = this.writerCache.get(key);
            if (!entry) {
                removed.push(key);
                continue;
            }
            const whole = this.contentCache.get(key);
            if (!whole && (entry.writer || entry.flushInFlight)) {
                unprotected.push(key);
                continue;
            }
            const file = this.journalFile(key, entry, whole), { bytes } = file;
            files.push(file);
            keys.push(key);
            total += bytes.length;
            growth += bytes.length;
        }
        const order = [...unprotected, ...keys, ...removed];
        if (files.length + removed.length === 0 || !this.journal.fits(total)) return order;
        const remove = removed.length > 0 ? removed.map(key => this.removals.get(key)!) : undefined;
        const appended = this.journal.append({ time: Date.now(), files, remove }, growth);
        if (appended === "full") return null;
        if (appended !== "ok") return order;
        for (const key of [...keys, ...removed]) this.journaled.set(key, { committed: false, stale: false });
        return order;
    }

    private journalFile(key: string, entry: WriterCacheEntry, whole: Uint8Array | undefined): JournalFile {
        // Only the changed part, once the rest of the file is on disk.
        const part = whole && entry.dirty && !entry.replaceExisting && this.onDisk.has(key) ? entry.dirty : undefined;
        return {
            path: this.entries.get(key)?.path ?? entry.path,
            replace: whole ? !part : entry.replaceExisting === true,
            shadowed: this.shadowed.has(key),
            offset: part ? part.from : whole ? 0 : entry.bufferOffset,
            bytes: part ? whole!.subarray(part.from, part.to) : whole ?? entry.memoryBuffer,
            ...(entry.renamed ? { renamed: true } : {}),
        };
    }

    private async commitBurst(burst: string[]): Promise<void> {
        const batch = this.fileCreateBatch ??= { names: new Map(), pending: 0 };
        batch.pending++;
        let complete = true;
        try {
            for (const key of burst) {
                const entry = this.writerCache.get(key);
                if (!this.held.has(key) && !this.journaled.get(key)?.stale) {
                    try {
                        if (!entry && this.removals.has(key)) {
                            if (complete) await this.commitRemoval(key);
                        } else {
                            await (entry ? this.flushFile(entry.path) : this.pendingFlushes.get(key));
                            complete &&= !this.failedCommits.has(key);
                        }
                    } catch (e) {
                        complete = false;
                        Logger.warn(LogCategory.SYSTEM, `OPFS: commit after close failed for "${key}": ${e}`);
                    }
                }
                this.queuedCommits--;
            }
        } finally {
            if (--batch.pending === 0 && this.fileCreateBatch === batch) this.fileCreateBatch = undefined;
        }
        await this.saveShadowIndex();
        this.clearJournalWhenCommitted();
    }

    private async commitRemoval(key: string): Promise<void> {
        const path = this.removals.get(key)!;
        await this.removeFromDisk(key, path);
        if (this.removals.get(key) === path) this.removals.delete(key);
        const journaled = this.journaled.get(key);
        if (journaled) journaled.committed = true;
        this.writeProgress++;
    }

    private async removeFromDisk(key: string, path: string): Promise<void> {
        this.closeSyncHandle(path);
        try { await this.removePhysicalEntry(path, "file"); }
        catch (e) { if ((e as { name?: string }).name !== "NotFoundError") throw e; }
        this.onDisk.delete(key);
    }

    private clearJournalWhenCommitted(): void {
        if (this.queuedCommits > 0 || this.held.size > 1) return;
        for (const file of this.journaled.values()) if (!file.committed) return;
        this.journal.clear();
        this.journaled.clear();
    }

    private markWritten(key: string): void {
        const held = this.held.get(key);
        if (held) {
            held.reopened = true;
            this.countHeld(held, 0);
        }
        const journaled = this.journaled.get(key);
        if (journaled) journaled.stale = true;
    }

    /** Newer content is about to reach OPFS; a replay must not put the journaled one over it. */
    private beforeCommit(key: string, entry?: WriterCacheEntry): void {
        const journaled = this.journaled.get(key);
        if (!journaled?.stale) return;
        const whole = entry?.dirty ? this.contentCache.get(key) : undefined;
        if (whole && this.journal.fits(whole.length)
            && this.journal.append({ time: Date.now(), files: [this.journalFile(key, entry!, whole)] }, whole.length) === "ok") {
            journaled.stale = false;
            journaled.committed = false;
        } else {
            this.forgetJournaled(key);
        }
    }

    /** The file on disk may be partly written now: the next commit has to bring all of it. */
    private retryCommit(key: string, path: string): void {
        const whole = this.contentCache.get(key), writing = this.writerCache.has(key);
        if (!whole || this.entries.get(key)?.kind !== "file") return;
        const entry = this.bufferingEntry(key, path, 0);
        if (!entry.dirty) return;
        entry.dirty = { from: 0, to: whole.length };
        entry.replaceExisting = true;
        if (writing) return;
        this.hold(key, path, whole.length);
        this.scheduleRelease(this.RETRY_MS);
    }

    private forgetJournaled(key: string): void {
        if (!this.journaled.delete(key)) return;
        const path = this.entries.get(key)?.path ?? key;
        if (this.journal.append({ time: Date.now(), files: [], forget: [path] }) === "ok") return;
        this.journal.clear();
        this.journaled.clear();
    }

    private async replayJournal(records: JournalRecord[]): Promise<void> {
        const pending = new Map<string, Array<{ time: number; file: JournalFile }>>();
        const removals = new Map<string, { time: number; path: string }>();
        for (const record of records) {
            for (const path of record.forget ?? []) {
                pending.delete(toKey(path));
                removals.delete(toKey(path));
            }
            for (const path of record.remove ?? []) {
                pending.delete(toKey(path));
                removals.set(toKey(path), { time: record.time, path });
            }
            for (const file of record.files) {
                const key = toKey(file.path);
                removals.delete(key);
                if (file.replace) pending.set(key, []);
                const operations = pending.get(key) ?? [];
                operations.push({ time: record.time, file });
                pending.set(key, operations);
            }
        }
        for (const [key, operations] of pending) if (await this.changedSince(operations)) {
            Logger.warn(LogCategory.SYSTEM, `OPFS: save journal is older than "${key}" — discarded`);
            return;
        }
        for (const { time, path } of removals.values()) if (await this.savedAfter(path, time)) {
            Logger.warn(LogCategory.SYSTEM, `OPFS: save journal is older than "${path}" — discarded`);
            return;
        }
        for (const [key, operations] of pending) {
            const write = fileTimeOfUnix(0n) + BigInt(operations[operations.length - 1]!.time) * 10_000n;
            this.times.set(key, { creation: write, access: write, ...this.times.get(key), write });
            this.indexDirty = true;
            for (const { file } of operations) {
                if (file.renamed) await this.removeFromDisk(key, file.path);
                const handle = await this.getFileHandle(file.path, true);
                const writer = await handle.createWritable({ keepExistingData: !file.replace });
                await writer.seek(file.offset);
                await writer.write(file.bytes.slice());
                await writer.close();
                if (file.shadowed) this.shadowed.add(key);
            }
        }
        for (const [key, { path }] of removals) {
            await this.removeFromDisk(key, path);
            this.forget(key);
        }
        if (this.indexDirty) await this.persistShadowIndex();
        Logger.log(LogCategory.SYSTEM, `OPFS: finished an interrupted save of ${pending.size + removals.size} file(s)`);
    }

    private async savedAfter(path: string, time: number): Promise<boolean> {
        try {
            const stored = await (await this.getFileHandle(path, false)).getFile();
            return stored.lastModified > time + this.JOURNAL_COMMIT_MS;
        } catch (e) {
            if ((e as { name?: string }).name === "NotFoundError") return false;
            throw e;
        }
    }

    private async changedSince(operations: Array<{ time: number; file: JournalFile }>): Promise<boolean> {
        const last = operations[operations.length - 1]!;
        try {
            const stored = await (await this.getFileHandle(last.file.path, false)).getFile();
            if (stored.lastModified <= last.time + this.JOURNAL_COMMIT_MS) return false;
            const bytes = new Uint8Array(await stored.arrayBuffer());
            const end = Math.max(...operations.map(({ file }) => file.offset + file.bytes.length));
            const replayed = new Uint8Array(operations[0]!.file.replace ? end : Math.max(end, bytes.length));
            if (!operations[0]!.file.replace) replayed.set(bytes);
            for (const { file } of operations) replayed.set(file.bytes, file.offset);
            return replayed.length !== bytes.length || replayed.some((value, i) => value !== bytes[i]);
        } catch (e) {
            if ((e as { name?: string }).name === "NotFoundError") return false;
            throw e;
        }
    }

    private async settlePendingFlushes(): Promise<void> {
        for (const p of Array.from(this.pendingFlushes.values())) {
            try { await p; } catch { /* commit error already logged in flushFile */ }
        }
    }

    /** Flush each cached writer's buffer and CLOSE it so its bytes commit to OPFS. */
    private async drainWriters(): Promise<void> {
        if (this.writerCleanupTimer !== null) {
            clearTimeout(this.writerCleanupTimer);
            this.writerCleanupTimer = null;
        }
        const entries = Array.from(this.writerCache.entries());
        for (const [key, entry] of entries) {
            try {
                if (this.unsaved.has(key)) throw new Error("no room on the disk");
                if (this.writerCache.get(key) === entry) await this.flushFile(entry.path);
            } catch (e) {
                // Loud: the teardown barrier failing means the guest's last writes to
                // this file did not reach OPFS (see flushWriteBuffer's fallback).
                Logger.error(LogCategory.SYSTEM, `OPFS: drainWriters FAILED for "${key}" — writes may be lost: ${e}`);
            }
        }
    }

    /** Wait out an in-flight commit for one path (the read path does the same at
     *  `pendingFlushes.get(key)`). A caller that is about to remove the file must not race the
     *  commit that is still writing it. */
    async settlePendingFlush(path: string): Promise<void> {
        const inFlight = this.pendingFlushes.get(toKey(path));
        if (inFlight) { try { await inFlight; } catch { /* commit error already logged */ } }
    }

    /** Resolve identity without holding the lock while waiting for file commits. */
    private async deletionTarget(path: string): Promise<{ path: string }> {
        return this.inNamespace(() => this.getDirectoryHandle(path, false));
    }

    private async removePhysicalEntry(path: string, kind: "file" | "directory"): Promise<void> {
        await this.inNamespace(async () => {
            this.invalidateNameLookups(path);
            const { dirHandle, name } = await this.getDirectoryHandle(path, false);
            // An index entry may be stale; never remove a different physical type.
            if (kind === "file") await dirHandle.getFileHandle(name);
            else await dirHandle.getDirectoryHandle(name);
            await dirHandle.removeEntry(name);
            this.onDisk.delete(toKey(path));
        });
    }

    /** Drain admitted work before removal; a promise in this map is not cancellable. */
    private async settleWritesBeforeDelete(path: string): Promise<void> {
        const key = toKey(path);
        for (;;) {
            const pending = this.pendingFlushes.get(key);
            if (pending) await pending; // propagate refusal; never erase it as cancellation
            const writer = this.writerCache.get(key);
            if (writer) {
                let physicalPath = writer.path;
                try {
                    physicalPath = (await this.deletionTarget(writer.path)).path;
                } catch (error) {
                    // A newly created path may not be on disk yet. Its ordinary writer
                    // creates the missing parents; collisions and I/O failures must escape.
                    if ((error as { name?: string }).name !== "NotFoundError") throw error;
                }
                writer.path = physicalPath;
                await this.flushFile(physicalPath);
                continue; // a successor admitted during the await must also settle
            }
            const current = this.pendingFlushes.get(key);
            if (!current || current === pending) return;
        }
    }

    /** The guest's DeleteFile: gone for the guest now, and on disk together with the burst it belongs to. */
    async deleteWithBurst(path: string): Promise<boolean> {
        const key = toKey(path), existing = this.entries.get(key);
        if (this.ephemeralFiles.has(key) || existing?.kind !== "file") return this.deleteFile(path);
        this.assertKnownIdentity(path);
        while (this.pendingFlushes.has(key)) { try { await this.pendingFlushes.get(key); } catch { /* its owner logs it */ } }
        const writer = this.writerCache.get(key);
        if (writer) {
            writer.superseded = true;
            this.writerCache.delete(key);
            if (!writer.dirty) {
                await this.discardWrites(writer);
                return this.deleteWithBurst(path);
            }
        }
        this.markWritten(key);
        this.closeSyncHandle(path);
        this.failedCommits.delete(key);
        this.unsaved.delete(key);
        this.contentCache.delete(key);
        this.forget(key);
        this.entries.delete(key);
        if (this.onDisk.has(key)) {
            this.removals.set(key, existing.path);
            this.hold(key, existing.path, 0);
        } else {
            this.dropHeld(key);
        }
        return true;
    }

    /** Writes to a file that is deleted: on disk the old one stays whole until the deletion is committed. */
    private async discardWrites(entry: WriterCacheEntry): Promise<void> {
        if (entry.flushTimer !== null) {
            clearTimeout(entry.flushTimer);
            entry.flushTimer = null;
        }
        entry.memoryBuffer = new Uint8Array(0);
        while (entry.flushInFlight) { try { await entry.flushInFlight; } catch { /* its owner logs it */ } }
        try { await entry.writer?.abort(); } catch (e) {
            Logger.warn(LogCategory.SYSTEM, `OPFS: discarding the writes to "${entry.path}" failed: ${e}`);
        }
    }

    async deleteFile(path: string): Promise<boolean> {
        const ephKey = toKey(path);
        if (this.ephemeralFiles.has(ephKey)) {
            this.ephemeralFiles.delete(ephKey);
            this.entries.delete(ephKey);
            this.forget(ephKey);
            return true;
        }
        const key = toKey(path);
        const existing = this.entries.get(key);
        if (!existing || existing.kind !== "file") {
            this.forget(key); // a shipped file can have times without having been written to
            return false;
        }
        await this.settleWritesBeforeDelete(path);
        this.forgetJournaled(key);
        this.failedCommits.delete(key);
        this.closeSyncHandle(path);
        try {
            await this.removePhysicalEntry(path, "file");
            this.contentCache.delete(key);
            this.forget(key);
            this.entries.delete(key);
            return true;
        } catch (e: any) {
            if (e?.name === "NotFoundError") {
                // The index HAD the entry (checked above) but OPFS never got it
                // persisted (created-then-deleted before any flush). Removing it
                // from the index makes it invisible — that IS a successful delete;
                // returning false here made DeleteFile/remove() fail on files the
                // guest just created (Max Payne re-saving over a fresh slot).
                this.contentCache.delete(key);
                this.forget(key);
                this.entries.delete(key);
                return true;
            }
            throw e;
        }
    }

    /** A deleted file still on disk is in the way of a directory of that name, and of removing its parent. */
    private async settleRemovals(directory: string): Promise<void> {
        if (![...this.removals.keys()].some(key => directory.startsWith(key) || key.startsWith(`${directory}\\`))) return;
        await this.releaseHeld(true);
        await this.commitQueue;
    }

    /** Delete an empty overlay directory (index + OPFS). Caller is responsible
     *  for the emptiness/existence checks (VFS.removeDirectory). */
    async deleteDirectory(path: string): Promise<boolean> {
        const key = toKey(path);
        const existing = this.entries.get(key);
        if (!existing || existing.kind !== "dir") {
            return false;
        }
        await this.settleRemovals(key);
        try {
            await this.removePhysicalEntry(path, "directory");
        } catch (e: any) {
            if (e?.name !== "NotFoundError") throw e; // never persisted → index-only dir
        }
        this.entries.delete(key);
        this.forget(key);
        return true;
    }

    private scheduleWriterCleanup(): void {
        if (this.writerCleanupTimer !== null) {
            clearTimeout(this.writerCleanupTimer);
        }
        this.writerCleanupTimer = setTimeout(() => {
            this.writerCleanupTimer = null;
            void this.cleanupWriters();
        }, this.writerIdleCloseMs) as unknown as number;
    }

    private async cleanupWriters(): Promise<void> {
        const now = performance.now();
        const entries = Array.from(this.writerCache.entries());
        for (const [key, entry] of entries) {
            const replacing = !!entry.dirty && !!entry.replacesFile && this.replacesOnDisk(key);
            const old = now - entry.openedAt >= this.MAX_HOLD_MS;
            // Idle files are committed as they are, and a new one that is written all the time now and then.
            // A file that replaces another one is not complete before the guest closes it.
            if (now - entry.lastUsed < this.writerIdleCloseMs ? !entry.dirty || replacing || !old : replacing && !old) continue;
            if (this.held.get(key)?.reopened === false) continue;
            if (replacing) {
                this.hold(key, entry.path, this.contentCache.get(key)?.length ?? 0);
                continue;
            }

            try {
                if (this.writerCache.get(key) === entry) await this.flushFile(entry.path);
            } catch (e) {
                Logger.warn(LogCategory.SYSTEM, `OPFS: Error closing idle writer for key "${key}": ${e}`);
            }
        }
        this.clearJournalWhenCommitted();
        if (this.writerCache.size > 0) {
            this.scheduleWriterCleanup();
        }
    }

    private async getFileHandle(path: string, create: boolean): Promise<FileSystemFileHandle> {
        if (create) return this.createFileHandle(path);
        return this.inNamespace(async () => {
            try {
                const { dirHandle, name } = await this.getDirectoryHandle(path, false, this.directoryNameIndexes);
                return await dirHandle.getFileHandle(name);
            } catch (error) {
                if ((error as { name?: string }).name !== "NotFoundError") throw error;
                // An out-of-band deletion/rename can invalidate a read snapshot.
                // Retry identity once from disk.
                this.invalidateNameLookups(path);
                const { dirHandle, name } = await this.getDirectoryHandle(path, false);
                return dirHandle.getFileHandle(name);
            }
        });
    }

    private async createFileHandle(path: string): Promise<FileSystemFileHandle> {
        // CloseHandle can queue hundreds of sibling commits before the guest reads
        // again. Share a fresh directory enumeration across consecutive queued
        // creates and fold successful additions into it in namespace order.
        const batch = this.fileCreateBatch ??= { names: new Map(), pending: 0 };
        batch.pending++;
        try {
            return await this.inNamespace(async () => {
                this.invalidateNameLookups(path);
                try {
                    const { dirHandle, name, parentKey } = await this.getDirectoryHandle(path, true, batch.names);
                    const handle = await dirHandle.getFileHandle(name, { create: true });
                    this.onDisk.add(toKey(path));
                    batch.names.get(parentKey)?.set(name.toLowerCase(), name);
                    return handle;
                } catch (error) {
                    batch.names.clear();
                    throw error;
                }
            }, true);
        } finally {
            if (--batch.pending === 0 && this.fileCreateBatch === batch) this.fileCreateBatch = undefined;
        }
    }

    // @transient(derived complete directory-name snapshots; namespace owner invalidates mutations)
    private directoryNameIndexes: DirectoryNameIndexes = new Map();

    /** Drop read-side snapshots affected by a namespace mutation or stale lookup. */
    private invalidateNameLookups(path: string): void {
        let key = "";
        this.directoryNameIndexes.delete(key);
        for (const segment of toOpfsSegments(path)) {
            key = key ? key + "/" + segment.toLowerCase() : segment.toLowerCase();
            this.directoryNameIndexes.delete(key);
        }
        for (const existing of this.directoryNameIndexes.keys()) {
            if (existing.startsWith(key + "/")) this.directoryNameIndexes.delete(existing);
        }
    }

    /** Known snapshot collisions must not be bypassed by content or sync-handle caches. */
    private assertKnownIdentity(path: string): void {
        let parent = "";
        for (const segment of toOpfsSegments(path)) {
            const folded = segment.toLowerCase();
            if (this.directoryNameIndexes.get(parent)?.get(folded) === null) {
                throw new Error(`OPFS case collision for "${segment}"`);
            }
            parent = parent ? parent + "/" + folded : folded;
        }
    }

    // @transient(runtime infrastructure) Serializes metadata identity, not file I/O.
    private namespaceQueue: Promise<void> = Promise.resolve();
    // @transient(runtime infrastructure)
    private namespaceClosed = false;
    // @transient(runtime infrastructure) Complete snapshots for consecutive pending file creates.
    private fileCreateBatch?: FileCreateBatch;

    private async inNamespace<T>(work: () => Promise<T>, createsFile = false): Promise<T> {
        if (this.namespaceClosed) throw new Error("OPFS overlay is closed");
        if (!createsFile) this.fileCreateBatch = undefined;
        const previous = this.namespaceQueue;
        let release!: () => void;
        this.namespaceQueue = new Promise<void>(resolve => { release = resolve; });
        await previous;
        try { return await work(); }
        finally { release(); }
    }

    /** Win32 has one name per case-insensitive component; OPFS itself does not. */
    private async physicalName(dir: FileSystemDirectoryHandle, requested: string, parentKey: string,
        indexes?: DirectoryNameIndexes): Promise<string> {
        let names = indexes?.get(parentKey);
        if (!names) {
            names = new Map<string, string | null>();
            const children = dir as unknown as { entries(): AsyncIterableIterator<[string, FileSystemHandle]> };
            for await (const [name] of children.entries()) {
                const folded = name.toLowerCase();
                names.set(folded, names.has(folded) ? null : name);
            }
            // Publish only a COMPLETE enumeration. Null retains every ambiguous spelling.
            indexes?.set(parentKey, names);
        }
        const name = names.get(requested.toLowerCase());
        if (name === null) throw new Error(`OPFS case collision for "${requested}"`);
        return name ?? requested;
    }

    /** Called with the namespace held; lookup and creation are one atomic admission. */
    private async physicalDirectory(dir: FileSystemDirectoryHandle, requested: string, create: boolean,
        parentKey = "", indexes?: DirectoryNameIndexes): Promise<{ dir: FileSystemDirectoryHandle; name: string }> {
        const name = await this.physicalName(dir, requested, parentKey, indexes);
        // A file is not an absent directory. Preserve it and propagate TypeMismatch.
        const handle = await dir.getDirectoryHandle(name, { create });
        if (create) indexes?.get(parentKey)?.set(name.toLowerCase(), name);
        return { dir: handle, name };
    }

    /** Caller holds namespace until its final getFileHandle/removeEntry also completes. */
    private async getDirectoryHandle(path: string, create: boolean, indexes?: DirectoryNameIndexes): Promise<{
        dirHandle: FileSystemDirectoryHandle; name: string; path: string; parentKey: string;
    }> {
        if (!this.root) throw new Error("OPFS not initialized");
        const segments = toOpfsSegments(path);
        if (!segments.length) throw new Error("Invalid path");
        let dir = this.root;
        const actual: string[] = [];
        let parentKey = "";
        for (const segment of segments.slice(0, -1)) {
            const resolved = await this.physicalDirectory(dir, segment, create, parentKey, indexes);
            dir = resolved.dir;
            actual.push(resolved.name);
            parentKey = parentKey ? parentKey + "/" + resolved.name.toLowerCase() : resolved.name.toLowerCase();
        }
        const name = await this.physicalName(dir, segments.at(-1)!, parentKey, indexes);
        actual.push(name);
        return { dirHandle: dir, name, path: `${actual[0]}:\\${actual.slice(1).join("\\")}`, parentKey };
    }

    private async scanDirectory(dir: FileSystemDirectoryHandle, prefix: string[]): Promise<void> {
        // FileSystemDirectoryHandle.entries() exists but TypeScript types may not include it
        // Use type assertion to access the async iterator
        const dirEntries = (dir as any as { entries(): AsyncIterableIterator<[string, FileSystemHandle]> }).entries();
        const names = new Map<string, string | null>();
        const files: { path: string; handle: FileSystemFileHandle }[] = [];
        const indexFiles = async () => {
            if (files.length === 0) return;
            const snapshots = await Promise.all(files.map(({ handle }) => handle.getFile()));
            for (const [i, { path }] of files.entries()) {
                const { size } = snapshots[i];
                this.onDisk.add(toKey(path));
                if (this.removals.has(toKey(path))) continue;
                this.entries.set(toKey(path), { size, kind: "file", path: normalizePath(path) });
            }
            files.length = 0;
        };
        for await (const [name, handle] of dirEntries) {
            const folded = name.toLowerCase();
            names.set(folded, names.has(folded) ? null : name);
            const nextPrefix = prefix.concat(name);
            const vfsPath = fromOpfsSegments(nextPrefix);
            if (handle.kind === "file") {
                // Metadata requests cross into the browser's OPFS service. Read a bounded
                // batch together, then index it in enumeration order for case-folded names.
                files.push({ path: vfsPath, handle: handle as FileSystemFileHandle });
                if (files.length >= 16) await indexFiles();
            } else {
                await indexFiles();
                this.entries.set(toKey(vfsPath), { size: 0, kind: "dir", path: normalizePath(vfsPath) });
                await this.scanDirectory(handle as FileSystemDirectoryHandle, nextPrefix);
            }
        }
        await indexFiles();
        this.directoryNameIndexes.set(prefix.map(part => part.toLowerCase()).join("/"), names);
    }
}

/**
 * FileSystemSyncAccessHandle.read() is permitted to return fewer bytes than the buffer
 * holds without being at EOF. A single un-looped call therefore reports a short read as
 * an EOF, and every layer above turns that into a truncated file. Loop until filled or
 * the handle genuinely stops producing (mirrors SyncAccessHandleSource.readRangeSync).
 */
function readSyncAccessHandle(
    handle: { read(buffer: Uint8Array, opts: { at: number }): number },
    buffer: Uint8Array,
    at: number,
): number {
    let got = 0;
    while (got < buffer.length) {
        const n = handle.read(buffer.subarray(got), { at: at + got });
        if (n <= 0) break;
        got += n;
    }
    return got;
}

// @transient(pure path normalization memo)
const normalizedPathMemo = new Map<string, string>();

export function normalizePath(path: string): string {
    if ((globalThis as { __vfsPathMemo?: boolean }).__vfsPathMemo === false) return normalizePathUncached(path);
    let n = normalizedPathMemo.get(path);
    if (n === undefined) {
        n = normalizePathUncached(path);
        if (normalizedPathMemo.size >= 4096) normalizedPathMemo.clear();
        normalizedPathMemo.set(path, n);
    }
    return n;
}

function normalizePathUncached(path: string): string {
    const cleaned = path.replace(/\//g, "\\");
    const driveMatch = cleaned.match(/^([A-Za-z]):/);
    const drive = driveMatch ? driveMatch[1].toUpperCase() : "C";
    const rest = cleaned.replace(/^[A-Za-z]:\\?/, "");
    const parts = rest.split("\\").filter(Boolean);
    const stack: string[] = [];
    for (const part of parts) {
        if (part === ".") continue;
        if (part === "..") {
            stack.pop();
            continue;
        }
        stack.push(trimComponent(part));
    }
    return `${drive}:\\${stack.join("\\")}`;
}

/** Win32 drops trailing dots and spaces from each component: "Saves." is "Saves". */
function trimComponent(part: string): string {
    return part.replace(/[. ]+$/, "") || part;
}

/**
 * A ROM entry's relative path with each component trimmed as Win32 trims it, so the
 * ROM index holds the same names that path lookups normalize to.
 */
function canonicalRomRel(rel: string): string {
    return rel.split("/").map((seg) => (seg ? trimComponent(seg) : seg)).join("/");
}

function toKey(path: string): string {
    return normalizePath(path).toLowerCase();
}

function toOpfsSegments(path: string): string[] {
    const normalized = normalizePath(path);
    const drive = normalized[0].toUpperCase();
    const rest = normalized.slice(3);
    return [drive].concat(rest ? rest.split("\\") : []).filter(Boolean);
}

function fromOpfsSegments(segments: string[]): string {
    if (segments.length === 0) return "C:\\";
    const drive = segments[0].toUpperCase();
    const rest = segments.slice(1).join("\\");
    return normalizePath(`${drive}:\\${rest}`);
}
