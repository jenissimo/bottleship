import { markRequired } from "@bottleship/formats/wgb/content-layers";
import { isWgbLayerMember, normalizeWgbZipPath as normalizeZipPath } from "@bottleship/formats/wgb/layers";
import {
    BlobSource, BufferSource, SyncHttpRangeSource, WGB_AUDIO_INDEX_ENTRY, WGB_AUDIO_INDEX_VERSION, WGB_AUDIO_METHOD,
    WGB_BLOCK_INDEX_ENTRY, WGB_BLOCK_INDEX_VERSION, ZipArchive, ZipDamagedError, ZipEntry, ZipReadLimitError,
} from "@bottleship/formats/zip";
import type { WgbAudioIndexRef, WgbBlockIndexRef } from "@bottleship/formats/zip";
import type { ZipSource } from "@bottleship/formats/zip";
import {
    MAX_WGB_ENTRYPOINT_BYTES, MAX_WGB_HOT_CODE_BYTES, MAX_WGB_MANIFEST_BYTES, MAX_WGB_REGISTRY_BYTES, MAX_WGB_SHADERS_BYTES,
    WGB_HOT_CODE_ENTRY, WGB_SHADERS_ENTRY, WGB_ZIP_OPTIONS,
} from "@bottleship/formats/wgb/limits";
import type { ExeRegistryRedirect } from "@bottleship/formats/sdb";
import type { BundleLayers } from "./bundle-layers";
import type { StoredTextReader } from "./stored-text";
import { CachedSource, computeAdaptiveMaxBytes } from "./cached-source";
import { SabIoSource } from "./sab-io-source";
import { Logger, LogCategory } from "../../core/logger";
import { WgbCache } from "./wgb-cache";
import { shouldPersistBundleUrl } from "./wgb-cache-policy";

/**
 * Wrap a source in an LRU block-cache where that makes the guest's SYNCHRONOUS
 * read path viable without a per-read cost:
 *  - HttpRangeSource (async-only): cached so warm blocks are sync-readable; cold
 *    blocks still bail to the async-park path.
 *  - BlobSource: has a sync read (FileReaderSync) but it's a per-call syscall on a
 *    slice, so it MUST keep the block cache — otherwise hot streaming (msvcrt
 *    getc) would do one FileReaderSync per byte. CachedSource faults a whole 256
 *    KiB block in synchronously, then serves the rest from RAM.
 *  - BufferSource / SyncAccessHandleSource: already cheap-sync (RAM / OPFS SAH) —
 *    returned untouched; caching would only duplicate already-fast bytes.
 */
/** 256 KiB cache blocks per 1 MiB I/O-worker chunk — the unit the blocking read and
 *  the speculative run below are both expressed in, so they follow the transport's
 *  granularity instead of drifting from it. */
const SAB_BLOCKS_PER_CHUNK = 4;

function withBlockCache(source: ZipSource): ZipSource {
    // Cheap-sync sources (RAM BufferSource, OPFS SyncAccessHandleSource) are returned
    // untouched. BlobSource (FileReaderSync) and SyncHttpRangeSource (a sync-XHR round
    // trip per call) have a *sync* read but an expensive one, so they MUST get the
    // block cache — otherwise hot streaming (msvcrt getc) pays that cost per byte.
    // SabIoSource's readRangeSync is a SAB round-trip to the I/O worker — cheap
    // vs a network XHR, but not free, so it still wants a guest-local block cache
    // for hot reads; only cold misses then cross to the I/O worker.
    const expensiveSync = source instanceof BlobSource || source instanceof SyncHttpRangeSource || source instanceof SabIoSource;
    if (typeof source.readRangeSync === "function" && !expensiveSync) {
        (globalThis as { __wgbBlockCache?: unknown }).__wgbBlockCache = undefined;
        return source;
    }
    const maxBytes = computeAdaptiveMaxBytes(source.size);
    const name = source instanceof BlobSource ? "blob" : source instanceof SyncHttpRangeSource ? "sync-http" : source instanceof SabIoSource ? "sab-io" : "range";
    if (maxBytes > 64 * 1024 * 1024) {
        Logger.log(
            LogCategory.SYSTEM,
            `WGB: block-cache budget ${(maxBytes / 1024 / 1024) | 0} MB for ${name} source (${(source.size / 1024 / 1024).toFixed(1)} MB archive)`,
        );
    }
    // One cold sync miss faults a run of consecutive blocks in ONE inner call
    // (32 × 256 KiB = 8 MiB per sync XHR / FileReaderSync slice): a sequential
    // guest scan (msvcrt getc pre-menu grind) pays per-run, not per-block, while
    // random reads and LRU keep 256 KiB granularity. A self-sustaining prefetch
    // window keeps prefetchDepthRuns × 8 MiB fetched ahead of the read cursor
    // (refilled on hits, chained on completion), so the scan streams off RAM and
    // stops blocking on cold sync faults. Depth 4 = up to 4 concurrent range
    // fetches, leaving connection-pool room for the critical blocking sync read.
    // Over a SabIoSource the two halves of that trade separate, because prefetch now
    // runs on the ASYNC channel (postMessage + transferred response, no Atomics.wait)
    // and is real background work. So the BLOCKING half is sized to the transport's
    // own fetch granularity — one I/O-worker chunk, 1 MiB / SAB_BLOCKS_PER_CHUNK below
    // — because a blocking read that spans more chunks than it needs waits on transfer
    // it will not use, and a seek into a new file (a station switch) is the one read
    // nobody can prefetch. The SPECULATIVE half stays ahead of the cursor on the async
    // channel in runs of twice that, deep enough that one run lands while another is
    // being consumed. This is also the layer that gets the cursor hint, so it is the
    // only one that speculates: the I/O worker below reads ahead only inside the entry
    // the hint names.
    const overSabIo = source instanceof SabIoSource;
    const dev = (globalThis as unknown as { __wgbTune?: { depth?: number; readahead?: number; budgetMB?: number; blockKB?: number } }).__wgbTune;
    const cache = new CachedSource(source, {
        syncAlignmentBytes: overSabIo ? source.chunkBytes : undefined,
        recordProfile: overSabIo,
        maxBytes: dev?.budgetMB ? dev.budgetMB * 1024 * 1024 : maxBytes,
        name,
        blockSize: dev?.blockKB ? dev.blockKB * 1024 : undefined,
        syncReadaheadBlocks: dev?.readahead ?? (overSabIo ? SAB_BLOCKS_PER_CHUNK : 32),
        prefetchAheadBlocks: overSabIo ? SAB_BLOCKS_PER_CHUNK * 2 : 32,
        prefetchDepthRuns: overSabIo ? 2 : (dev?.depth ?? 4),
    });
    // The harness exports ordered first touches from this cache in every build.
    (globalThis as unknown as { __wgbBlockCache?: ZipSource }).__wgbBlockCache = cache;
    return cache;
}
import type { QualityConfig } from "../../core/quality-config";
import type { GraphicsAdapterConfig } from "../../core/graphics-adapter-config";

/** Presentation metadata baseline carried in the bundle (overridable by the editorial catalog / user). */
export interface WgbMeta {
    developer?: string;
    /** Release year. */
    year?: number;
    /** ROM-relative path to a cover image inside the bundle (e.g. "cover.png"). */
    cover?: string;
    genre?: string;
}

export interface WgbManifest {
    /** 1 = legacy (no gameId); 2 = namespaced gameId + meta + persist/ephemeral policy. */
    formatVersion: number;
    /**
     * Stable game identity = the per-game container / save key. Survives re-download / patch / ?v=2 /
     * region. Namespaced "<scheme>:<id>" (PURL/URN pattern): `gog:<productId>`, `steam:<appid>`,
     * `app:<reverse-dns>`, or `sha256:<trunc>` (BYO-unknown fallback). REQUIRED for authored v2 bundles;
     * resolveGameId() derives an `app:`/`sha256:` id when absent (v1 bundles, raw BYO drops).
     * See container-id.ts.
     */
    gameId?: string;
    /** Human display label (was overloaded onto `name`). Falls back to `name`. */
    title?: string;
    name: string;
    /** Presentation baseline; enriched by editorial catalog / user overrides keyed by gameId. */
    meta?: WgbMeta;
    entrypoint: string;
    blockIndex?: WgbBlockIndexRef;
    audioIndex?: WgbAudioIndexRef;
    args?: string;
    rom?: string;
    registry?: string;
    /** The active content layers. applyLayers writes them, so that the manifest identifies what a savestate belongs to. */
    layers?: string[];
    emulator?: {
        /** Per-game Windows x86 execution compatibility mode. */
        wwtMode?: import("../../wwt/mode").WwtMode;
        /** 2: the guest gets a second processor, which runs one of its threads in parallel (Fast mode). Default 1. */
        processors?: number;
        /** Virtual adapter identity used by legacy driver databases. */
        graphicsAdapter?: GraphicsAdapterConfig;
        osVersion?: {
            major: number;
            minor: number;
            build?: number;
            platformId?: number; // VER_PLATFORM_WIN32_WINDOWS (0x1) or VER_PLATFORM_WIN32_NT (0x2)
        };
        screenResolution?: {
            width: number;
            height: number;
            bpp?: number;
            refreshRate?: number;
            refresh?: number;
        };
        /** List of resolutions to report in EnumDisplayModes. If not set, only screenResolution is reported. */
        supportedResolutions?: Array<{
            width: number;
            height: number;
            bpp?: number;
            refreshRate?: number;
            refresh?: number;
        }>;
        /** Show the whole desktop instead of framing the foreground window. */
        showWholeDesktop?: boolean;
        screenBackgroundColor?: {
            r: number;
            g: number;
            b: number;
            a?: number;
        };
        memory?: {
            ram?: number; // in bytes
            vram?: number; // in bytes
        };
        d3dCaps?: {
            // Partial override for D3D caps (only changeable fields)
            dwMaxTextureWidth?: number;
            dwMaxTextureHeight?: number;
            dwMaxAnisotropy?: number;
            dwMaxTextureRepeat?: number;
            dwMaxTextureAspectRatio?: number;
            dwMaxVertexCount?: number;
            wMaxTextureBlendStages?: number;
            wMaxSimultaneousTextures?: number;
        };
        ddrawCaps?: {
            dwCaps?: number;
            dwCaps2?: number;
            dwVidMemTotal?: number;
            dwVidMemFree?: number;
        };
        /** Windows ANSI code page (GetACP). Default 1252. Use 1251 for Cyrillic, 1250 for Central European, etc. */
        codepage?: number;
        /** Windows OEM code page (GetOEMCP). Default 437. Use 866 for Cyrillic OEM. */
        oemCodepage?: number;
        /** Windows locale identifier (LCID). Default 0x0409 (English US). Use 0x0419 for Russian, etc. */
        lcid?: number;
        /** Skip video playback (BinkOpen/SmackOpen return stubs). For debugging video→menu transitions. */
        skipVideo?: boolean;
        /**
         * Boot with strict x87 FPU (relaxed-FPU f64 fast path disabled → full 80-bit precision).
         * For titles precision-sensitive at the default PC=64 control word — e.g. OGG Vorbis / float
         * audio codecs whose MDCT/synthesis diverges under the f64 relaxed path and corrupts decode
         * (NatalieBrooksSTH music jumps). Mirrors real per-process x87 precision policy.
         */
        fpuStrict?: boolean;
        /**
         * Let a 32-bit program find Direct3D 10, 10.1 (Windows 6.0 and later) and 11 (6.1 and later).
         * Without it the DLLs are missing, so that a game which prefers them keeps its Direct3D 9 renderer.
         * A 64-bit program always has them.
         */
        direct3d10?: boolean;
        /** Ignored (logged once): implicit primary presents draw the pixels committed at Unlock/Blt/BltFast. Kept readable for one release. */
        ddrawHoldPresentsUntilFlip?: boolean;
        /**
         * Per-game graphics quality overrides (anisotropy, brightness/contrast/saturation,
         * aspect/integer scaling, post-FX, MSAA/internal-res…). Layered on top of the global
         * user preference at load. See src/worker/core/quality-config.ts (QualityConfig).
         */
        quality?: Partial<QualityConfig>;
        io?: import("@bottleship/formats/wgb/io-profile").WgbIoPolicy;
        /**
         * Redirect the CD-ROM drive (D:\) to a guest path inside the bundle (typically the install
         * dir holding the CD folders). Run-from-CD games scan D:\ for their data; this aliases
         * D:\<rest> → <cdPath>\<rest> so a single C:-mounted bundle serves both install and "CD".
         * Example: "C:\\Discworld Noir" makes D:\CD1 resolve to C:\Discworld Noir\CD1.
         */
        cdPath?: string;
        /**
         * The volume label of the disc in D:\. A retail title checks its disc by label
         * (GetVolumeInformation), so a bundle standing in for one must carry the real label.
         */
        cdLabel?: string;
        /**
         * Case-insensitive LoadLibrary* deny-list for per-game driver toggles.
         * Supports names, paths and wildcard patterns ("opengl3z", "opengl3z.dll", "drivers/opengl3/*").
         */
        disabledDlls?: string[];
        /**
         * DLL names whose copy in the game directory must win over our HLE module, as
         * Windows' search order does (application directory before System32). Needed by
         * games that ship a wrapper/proxy DLL next to the exe — ASI loaders, Glide and
         * ddraw wrappers — which never execute while the HLE answers first.
         * Same rule syntax as disabledDlls ("ddraw", "ddraw.dll", wildcards).
         */
        appDirDlls?: string[];
        /**
         * Which C runtime the whole process binds to when the bundle ships its own msvcrt.dll
         * (or msvcrNN / msvcpNN). "auto" (default): HLE when it covers every module's CRT
         * imports, else the shipped DLL for every module. "hle" / "native" force one side.
         * One CRT per process either way (src/worker/core/crt-binding.ts).
         */
        crt?: "auto" | "hle" | "native";
        /**
         * Registry subtrees a process names under one key but Windows serves from another — the
         * VirtualRegistry ADDREDIRECT shims of a shim database the game's installer registers
         * (make-wgb --sdb reads them). Each rule is bound to an exe: a process gets the rules
         * whose `exe` is its image's file name (case-insensitive), a child process is matched on
         * its own, and a process no rule names sees no redirects.
         * Example: { exe: "Game.exe", from: "HKLM\\SOFTWARE\\Vendor\\Game", to: "HKCU\\Software\\Vendor\\Game" }.
         */
        registryRedirects?: ExeRegistryRedirect[];
        /** Glob patterns for files to eagerly prefetch during startup (e.g. ["*.dll", "data/sprites.vga"]) */
        prefetch?: string[];
        /** VFS paths to delete from CoW overlay on every boot (e.g. crash-sentinel files like Running.ini) */
        deleteOnBoot?: string[];
        /**
         * Files written into the VFS on every boot — a data-driven home for per-game
         * config overrides that used to live as hardcoded compatibility patches.
         * Exactly one content form per entry: `text` (UTF-8), `base64`, or `leDwords`
         * (little-endian uint32 sequence, handy for binary config blobs). When
         * `ifAbsent` is true the file is written only if it does not already exist.
         */
        writeFiles?: Array<{
            path: string;
            text?: string;
            base64?: string;
            leDwords?: number[];
            ifAbsent?: boolean;
        }>;
        /**
         * Directories created (mkdir -p) in the VFS on every boot — recreates the empty
         * directory tree a real installer lays down, which store-only ZIP packing loses
         * (a WGB has no dir entries; VFS derives ROM dirs from file paths). Games gate on
         * these: e.g. Max Payne checks `<install>\data` exists before allowing a save and
         * writes its autosave state under data\database\levels\autosave.
         */
        createDirs?: string[];
        /**
         * Guest cwd at boot, when it is NOT the entrypoint's own folder — an engine module
         * a launcher starts inherits the LAUNCHER's directory, and resolves its data paths
         * against that. Example: "C:\\" for an exe that lives under Data\.
         */
        workingDir?: string;
        /**
         * Persist/ephemeral policy (the ".gitignore" analog). Default is PERSIST: every guest
         * write survives unless its (overlay-relative, case-insensitive) path matches a global default
         * or one of these glob patterns — those are kept ephemeral (scratch / wiped, never written to
         * OPFS). Losing a save is unrecoverable, so persist is the safe default; junk is just evictable.
         * Examples: ["*.log", "Temp/**", "DxCache/**"]. See path-policy.ts.
         */
        ephemeral?: string[];
        /**
         * Opt-in escape hatch: flip to allowlist mode — ONLY paths matching `persist` patterns (plus the
         * global save defaults) are persisted, everything else is ephemeral. For games that write a known
         * small save set amid lots of churn. Off by default.
         */
        persistOnly?: boolean;
        /** Allowlist patterns when `persistOnly` is true. */
        persist?: string[];
        /**
         * Authored on-screen touch controls. `layout` is a preset id from
         * src/input/controls/presets.ts or a full ControlLayout object (validated
         * host-side by validateLayout — kept structural here so the worker carries no
         * UI type). Host-only data: it rides `bundle_meta` and is deliberately NOT
         * routed through EmulatorConfig.applyFromManifest, which the worker would then
         * have to remember to clear in reset() (the cdPath precedent).
         */
        touch?: {
            layout?: string | Record<string, unknown>;
            mode?: "auto" | "direct" | "trackpad";
            /** The keys the movement control presses (src/input/controls/move-keys.ts) —
             *  for a title whose key table nothing at the API boundary reveals, e.g. one
             *  that walks on Numpad 8/2/4/6. */
            moveKeys?: "wasd" | "arrows" | "numpad";
        };
    };
}

export type WgbWriteFileSpec = NonNullable<NonNullable<WgbManifest["emulator"]>["writeFiles"]>[number];

export interface RegistrySeed {
    root: string;
    path: string;
    values: Array<{ name: string; type: string; data: string | number }>;
}

export interface WgbBundle {
    manifest: WgbManifest;
    archive: ZipArchive;
    entrypointBytes: Uint8Array;
    registry?: RegistrySeed | RegistrySeed[];
    /** When the bundle has content layers, and applyLayers has chosen among them. */
    layers?: BundleLayers;
    /** How file names and registry text that earlier versions stored for this bundle are read. applyLayers sets it. */
    readStoredText?: StoredTextReader;
}

export class WgbLoader {
    /** Build a bundle from any ZipSource (sync OPFS handle, in-memory buffer, blob, or HTTP range). */
    static async fromSource(source: ZipSource, onStage?: (label: string) => void): Promise<WgbBundle> {
        onStage?.("Reading index");
        const archive = new ZipArchive(withBlockCache(source), WGB_ZIP_OPTIONS);
        await archive.init();
        return this.loadFromArchive(archive, onStage);
    }

    /** The bundle from its copy in browser storage, or null when it has to be fetched. */
    static async fromCache(url: string): Promise<WgbBundle | null> {
        const source = await WgbCache.openSyncSourceForUrl(url);
        if (!source) return null;
        try { return await this.fromSource(source); }
        catch (error) {
            if (await WgbCache.dropDamagedDownload(url, error)) return null;
            throw error;
        }
    }

    static async fromUrl(url: string, options?: { preload?: boolean; io?: import("@bottleship/formats/wgb/io-profile").WgbIoPolicy }): Promise<WgbBundle> {
        // A dev disk route is already a local file: stream it, never stage it in OPFS.
        if (!shouldPersistBundleUrl(url)) {
            const io = await SabIoSource.create(url);
            (globalThis as { __wgbSabIo?: SabIoSource }).__wgbSabIo = io;
            try { return await this.fromSource(io); }
            catch (error) {
                (globalThis as { __wgbBlockCache?: CachedSource }).__wgbBlockCache?.close();
                await io.closeAsync();
                (globalThis as { __wgbSabIo?: SabIoSource }).__wgbSabIo = undefined;
                (globalThis as { __wgbBlockCache?: unknown }).__wgbBlockCache = undefined;
                throw error;
            }
        }
        // Fastest path: a cached bundle read SYNCHRONOUSLY off disk (no RAM copy).
        const local = await this.fromCache(url);
        if (local) return local;

        // Fallback: cached but no sync-access handle → in-memory buffer.
        const cached = await WgbCache.get(url);
        if (cached) return this.fromSource(new BufferSource(cached));

        const flags = globalThis as { __noSabIo?: boolean; __wgbForceCache?: boolean };
        if (options?.preload || options?.io?.mode === "preload-full" || flags.__noSabIo || flags.__wgbForceCache) {
            const staged = await WgbCache.downloadToSyncSource(url, () => {});
            return staged ? this.fromSource(staged) : this.fromBuffer(await WgbCache.downloadWithProgress(url, () => {}));
        }

        // On a miss, stream validated ranges and persist them in the I/O worker.
        Logger.log(LogCategory.SYSTEM, `WGB: range-loading "${url}" (first run)`);
        try {
            const io = await SabIoSource.create(url);
            (globalThis as { __wgbSabIo?: SabIoSource }).__wgbSabIo = io;
            try { return await this.fromSource(io); }
            catch (error) {
                (globalThis as { __wgbBlockCache?: CachedSource }).__wgbBlockCache?.close();
                await io.closeAsync();
                (globalThis as { __wgbSabIo?: SabIoSource }).__wgbSabIo = undefined;
                (globalThis as { __wgbBlockCache?: unknown }).__wgbBlockCache = undefined;
                throw error;
            }
        } catch (error) {
            if (error instanceof ZipReadLimitError) throw error;
            const staged = await WgbCache.downloadToSyncSource(url, () => {});
            return staged ? this.fromSource(staged) : this.fromBuffer(await WgbCache.downloadWithProgress(url, () => {}));
        }
    }

    static async fromBuffer(data: Uint8Array): Promise<WgbBundle> {
        return this.fromSource(new BufferSource(data));
    }

    static async fromBlob(
        blob: Blob,
        onCacheProgress?: (done: number, total: number) => void,
    ): Promise<WgbBundle> {
        // Staged path (preferred): materialize the File into OPFS wgb-cache once
        // (streamed, progress-reported) and read via FileSystemSyncAccessHandle
        // pread — the SAME steady state as the URL path (downloadToSyncSource), so
        // both ingestion routes converge on one fast sync source. The copy is keyed
        // by filename and reused on later loads (size match), so the multi-GB write
        // happens once per bundle, not per launch. Quota pressure is resolved by
        // WgbCache's LRU eviction of downloads (never saves or imported games).
        try {
            const syncSource = await WgbCache.mountBlobSync(blob, onCacheProgress);
            if (syncSource) return await this.fromSource(syncSource);
        } catch (err) {
            if (err instanceof ZipReadLimitError) {
                WgbCache.releaseMountedSource();
                throw err;
            }
            Logger.warn(LogCategory.SYSTEM, `WGB: OPFS staging failed (${(err as Error).message}) — falling back to no-copy blob`);
        }

        // Fallback (no OPFS/SAH, or quota too tight even after eviction): no-copy
        // CachedSource(BlobSource). FileReaderSync block faults keep every sync
        // consumer (inlined-getc decompressors, GetPrivateProfileString, mmioOpen)
        // correct, but each cold block costs an alloc+copy through FileReader
        // machinery — measured ~25% of worker CPU on a 2.5GB bundle whose working
        // set outgrows the block cache. Correctness fallback, not a fast path.
        Logger.warn(LogCategory.SYSTEM, `WGB: no OPFS sync mount — using no-copy CachedSource(BlobSource) (${blob.size} bytes)`);
        return this.fromSource(new BlobSource(blob));
    }

    private static async loadFromArchive(archive: ZipArchive, onStage?: (label: string) => void): Promise<WgbBundle> {
        const manifestEntry = findEntry(archive, "manifest.json");
        if (!manifestEntry) {
            throw new Error("manifest.json not found");
        }
        const manifestBytes = await archive.readEntry(manifestEntry, MAX_WGB_MANIFEST_BYTES);
        const manifestText = new TextDecoder("utf-8").decode(manifestBytes);
        let manifest: WgbManifest;
        try {
            manifest = JSON.parse(manifestText) as WgbManifest;
        } catch (err) {
            const error = err as Error;
            const preview = manifestText.substring(0, Math.min(200, manifestText.length));
            const lines = manifestText.split('\n');
            const errorLine = error.message.match(/line (\d+)/)?.[1];
            const context = errorLine ? lines[parseInt(errorLine) - 1] : 'N/A';
            throw new Error(
                `Failed to parse manifest.json: ${error.message}\n` +
                `File: manifest.json\n` +
                `Preview (first 200 chars): ${preview}\n` +
                `Error line context: ${context}`
            );
        }

        checkBlockIndex(manifest, archive);
        checkAudioIndex(manifest, archive);
        onStage?.(`Loading ${manifest.entrypoint.split(/[\\/]/).pop() ?? "game"}`);
        const entrypointBytes = await readEntrypointBytes(archive, manifest.entrypoint);

        let registry: RegistrySeed | RegistrySeed[] | undefined;
        if (manifest.registry) {
            const regPath = normalizeZipPath(manifest.registry);
            const regEntry = findEntry(archive, regPath);
            if (regEntry) {
                const regBytes = await archive.readEntry(regEntry, MAX_WGB_REGISTRY_BYTES);
                const regText = new TextDecoder("utf-8").decode(regBytes);
                try {
                    registry = markRequired(JSON.parse(regText), false) as RegistrySeed | RegistrySeed[];
                } catch (err) {
                    const error = err as Error;
                    const preview = regText.substring(0, Math.min(200, regText.length));
                    const lines = regText.split('\n');
                    const errorLine = error.message.match(/line (\d+)/)?.[1];
                    const context = errorLine ? lines[parseInt(errorLine) - 1] : 'N/A';
                    throw new Error(
                        `Failed to parse registry file: ${error.message}\n` +
                        `File: ${regPath}\n` +
                        `Preview (first 200 chars): ${preview}\n` +
                        `Error line context: ${context}`
                    );
                }
            }
        }

        return { manifest, archive, entrypointBytes, registry };
    }
}

/** What makes a game faster that runs without it, too. */
async function readExtra(archive: ZipArchive, name: string, maxBytes: number): Promise<Uint8Array | null> {
    const entry = archive.getEntry(name);
    try {
        return entry ? await archive.readEntry(entry, maxBytes) : null;
    } catch (error) {
        Logger.warn(LogCategory.SYSTEM, `WGB: ${name} is not readable: ${error}`);
        return null;
    }
}

/** The shaders the bundle brings for the pipeline library. */
export const readBundleShaders = (archive: ZipArchive) => readExtra(archive, WGB_SHADERS_ENTRY, MAX_WGB_SHADERS_BYTES);
/** What the bundle's programs spend their time in, as `encodeHotLists` writes it. */
export const readBundleHotCode = (archive: ZipArchive) => readExtra(archive, WGB_HOT_CODE_ENTRY, MAX_WGB_HOT_CODE_BYTES);

/**
 * Resolve and read the entrypoint EXE bytes from the archive for a given entrypoint
 * path. Exported so a UI-authored manifest override (which is merged onto the bundle
 * AFTER the loader already read the original entrypoint) can re-read the EXE when the
 * override changes `manifest.entrypoint`. Throws (listing available entries) if missing.
 */
export async function readEntrypointBytes(archive: ZipArchive, entrypoint: string): Promise<Uint8Array> {
    const entrypointPath = normalizeZipPath(entrypoint);
    const entry = isWgbLayerMember(entrypointPath) ? undefined : findEntry(archive, entrypointPath);
    if (!entry) {
        const available = archive.listEntries().map((e) => e.name).join(", ");
        throw new Error(`entrypoint missing: ${entrypointPath}. entries: ${available}`);
    }
    return archive.readEntry(entry, MAX_WGB_ENTRYPOINT_BYTES);
}

export function checkBlockIndex(manifest: Pick<WgbManifest, "blockIndex">, archive: ZipArchive): void {
    const ref = manifest.blockIndex;
    if (!ref) return;
    if (ref.version !== WGB_BLOCK_INDEX_VERSION) {
        throw new Error(`This bundle needs block-index v${ref.version}; this engine reads v${WGB_BLOCK_INDEX_VERSION}.`);
    }
    if (ref.member !== WGB_BLOCK_INDEX_ENTRY) {
        throw new Error(`This bundle names block-index member "${ref.member}"; this engine reads "${WGB_BLOCK_INDEX_ENTRY}".`);
    }
    if (archive.blockIndexState !== "loaded") {
        const why = archive.blockIndexState === "rejected" ? `damaged (${archive.blockIndexError})` : "missing";
        throw new ZipDamagedError(`This bundle needs block-index v${ref.version}, but ${ref.member} is ${why}.`);
    }
}

export function checkAudioIndex(manifest: Pick<WgbManifest, "audioIndex">, archive: ZipArchive): void {
    const ref = manifest.audioIndex;
    if (!ref) return;
    if (ref.version !== WGB_AUDIO_INDEX_VERSION) {
        throw new Error(`This bundle needs audio-index v${ref.version}; this engine reads v${WGB_AUDIO_INDEX_VERSION}.`);
    }
    if (ref.member !== WGB_AUDIO_INDEX_ENTRY) {
        throw new Error(`This bundle names audio-index member "${ref.member}"; this engine reads "${WGB_AUDIO_INDEX_ENTRY}".`);
    }
    if (archive.audioIndexState !== "loaded") {
        const why = archive.audioIndexState === "rejected" ? `damaged (${archive.audioIndexError})` : "missing";
        throw new ZipDamagedError(`This bundle needs audio-index v${ref.version}, but ${ref.member} is ${why}.`);
    }
    const orphan = archive.listEntries().find(e => e.compression === WGB_AUDIO_METHOD && !e.audio);
    if (orphan) throw new Error(`This bundle's audio member ${orphan.name} has no valid row in ${ref.member}.`);
}

export function buildRomIndex(archive: ZipArchive, romRoot: string): Map<string, ZipEntry> {
    const normalized = normalizeZipPath(romRoot);
    const prefix = normalized.endsWith("/") ? normalized : `${normalized}/`;
    const index = new Map<string, ZipEntry>();

    const allEntries = archive.listEntries().map(e => e.name);
    Logger.log(LogCategory.SYSTEM, `VFS: buildRomIndex scanning ${allEntries.length} entries, prefix="${prefix}"`);
    // Logger.verbose(LogCategory.SYSTEM, `VFS: All ZIP entries: ${allEntries.join(", ")}`);

    for (const entry of archive.listEntries()) {
        const entryName = normalizeZipPath(entry.name);
        if (!entryName.startsWith(prefix) || entry.isDirectory || isWgbLayerMember(entry.name) || entryName === WGB_BLOCK_INDEX_ENTRY || entryName === WGB_AUDIO_INDEX_ENTRY) continue;
        const rel = entryName.slice(prefix.length);
        index.set(rel, entry);
    }
    if (index.size === 0) {
        Logger.warn(LogCategory.SYSTEM,
            `VFS: ROM index is EMPTY for prefix="${prefix}". ` +
            `Check manifest.rom and bundle layout (e.g. rom/...).`
        );
        Logger.verbose(LogCategory.SYSTEM, `VFS: ZIP entries sample: ${allEntries.slice(0, 20).join(", ")}`);
    } else {
        const sample = Array.from(index.keys()).slice(0, 30);
        Logger.log(LogCategory.SYSTEM, `VFS: ROM index sample (${sample.length}/${index.size}): ${sample.join(", ")}`);
    }
    return index;
}

function findEntry(archive: ZipArchive, path: string): ZipEntry | undefined {
    const normalized = normalizeZipPath(path);
    const direct = archive.getEntry(normalized);
    if (direct) return direct;
    const lower = normalized.toLowerCase();
    return archive.listEntries().find(entry => normalizeZipPath(entry.name).toLowerCase() === lower);
}
