/**
 * VirtualCdAudio — the emulated CD-ROM drive's audio side ("Redbook"), shared by
 * every guest API that can reach it: MCI's `cdaudio` device (command + string),
 * Miles' AIL_redbook_*, and the aux device's CD volume line.
 *
 * A real drive exposes ONE transport and ONE table of contents; modelling that here
 * (rather than once per API module) is what makes the surfaces agree — a game that
 * queries a track length through MCI and seeks through AIL sees the same disc.
 *
 * The disc is backed by ripped track files in the bundle (the `music/TrackNN.ogg`
 * convention and its variants). File number == CD track number, so a game's own
 * track remap table indexes exactly what it would on real hardware.
 */
import { AUDIO_MIME_TYPES, probeAudio, type AudioContainer } from "@bottleship/formats/audio";
import { Logger, LogCategory } from "../logger";
import { System } from "../system";
import { VfsAudioSource } from "./vfs-audio-source";
import { describeEncodedAudio, EncodedAudioSession } from "./encoded-audio-session";
import { reportSoundFailure, type SoundOrigin } from "./host-audio";

const GENERIC_READ = 0x80000000;
const OPEN_EXISTING = 3;

/** CD frames per second — the granularity of MSF/TMSF positions. */
export const CD_FRAMES_PER_SECOND = 75;

/**
 * Length assumed for a track whose container could not be probed. A disc timeline
 * must stay monotonic and track-resolvable for the position/seek arithmetic every
 * adapter does, so an unknown length still has to occupy a plausible slot.
 */
const UNKNOWN_TRACK_LENGTH_MS = 300000;

/** Bytes pulled per turn by readTrackBytes; the loop yields between chunks. JS and the
 *  guest CPU share the worker thread, so a whole 30-60 MB track in one turn stalls the
 *  frame loop and the audio pump and then dumps a virtual-time credit burst. */
const TRACK_READ_CHUNK_BYTES = 4 * 1024 * 1024;

/** Wall-clock budget for the synchronous container probes the initial scan runs.
 *  ensureDisc() is reachable from any MCI status poll, so the first one must not stall
 *  for as long as the disc happens to be big; whatever is left unprobed is picked up by
 *  refineDurations. */
const SYNC_PROBE_BUDGET_MS = 12;

/** Passes refineDurations may make. A container that stays unprobeable must not turn
 *  every status poll into another async re-probe. */
const MAX_REFINE_PASSES = 3;

/** Hand the worker thread back to the guest CPU. A microtask is not enough: microtasks
 *  drain before v86 gets its next slice. */
function yieldToWorkerTurn(): Promise<void> {
    return new Promise<void>((resolve) => { setTimeout(resolve, 0); });
}

/** Directories a ripped disc's tracks conventionally live in (matched case-insensitively). */
const MUSIC_DIR_NAMES = new Set(["music", "audio", "cdaudio", "tracks"]);

/** Containers a track can come in, best first. The extension of the file is the name of its container. */
const TRACK_CONTAINERS: readonly AudioContainer[] = ["ogg", "mp3", "flac", "wav"];

/** `TrackNN` / `track_NN` / `Track NN`, and inside a music directory a bare `NN`. */
const NAMED_TRACK_RE = /^track[ _-]?(\d{1,3})$/i;
const BARE_TRACK_RE = /^(\d{1,3})$/;

export type CdMode = "notReady" | "stopped" | "playing" | "paused";

/** Why a play request ended — maps 1:1 onto the MCI_NOTIFY_* codes. */
export type CdStopReason = "finished" | "aborted" | "superseded";

export interface CdTrack {
    /** CD track number (1-based). */
    number: number;
    /** False for a data track (no ripped file) — MCI reports it as MCI_CDA_TRACK_OTHER. */
    isAudio: boolean;
    /** VFS path of the backing file; empty for a data track. */
    file: string;
    mimeType: string;
    /** Disc-relative start, ms. */
    startMs: number;
    lengthMs: number;
    /** False when the container could not be probed and lengthMs is the fallback. */
    lengthKnown: boolean;
}

export type CdCompletionListener = (token: number, reason: CdStopReason) => void;

interface CdCandidate {
    file: string;
    mimeType: string;
    /** Extension rank; a music-directory hit also outranks a game-root hit. */
    rank: number;
}

export class VirtualCdAudio {
    private static instance: VirtualCdAudio | null = null;

    /** Index 0 == track 1. Empty means no media. */
    private trackTable: CdTrack[] = [];
    private scanned = false;
    /** Whether the unbudgeted probe pass over the TOC has run — see completeToc. */
    private tocCompleted = false;
    private refining = false;
    private refinePasses = 0;

    private mode: CdMode = "stopped";
    /** Master CD line level, 0..1 (the aux device's CD volume). */
    private volume = 1;

    private nextToken = 1;
    private token = 0;
    /** Where the request ends: this far into this track. One past the last track is the end of the disc. */
    private playTo = { track: 0, offsetMs: 0 };
    /** Track under the play head, 0 when there is none. */
    private headTrack = 0;
    /** The play head in it while `file` does not have that track. */
    private headMs = 0;
    /** The track's file on its way to the host, in `fileTrack` once it is read. */
    private readonly file = new EncodedAudioSession();
    private fileTrack: CdTrack | null = null;
    /** The track ended while the drive was paused. */
    private trackOver = false;
    /** Guards against a track that is read after a stop or another play. */
    private loadGeneration = 0;

    private listeners = new Set<CdCompletionListener>();

    static getInstance(): VirtualCdAudio {
        if (!VirtualCdAudio.instance) VirtualCdAudio.instance = new VirtualCdAudio();
        return VirtualCdAudio.instance;
    }

    // ==================== Table of contents ====================

    /**
     * Scan the bundle for track files once; cheap and idempotent afterwards. The scan's
     * synchronous probes are budgeted (SYNC_PROBE_BUDGET_MS), so a track whose duration
     * is still unknown is re-probed asynchronously here — the refine pass is what turns
     * the fallback lengths into real ones, and it must be reachable more than once.
     */
    ensureDisc(): void {
        if (!this.scanned) {
            this.scanned = true;
            this.scan();
        }
        if (this.needsRefine()) void this.refineDurations();
    }

    /** Re-scan on the next query (bundle swap / guest process restart). */
    invalidateDisc(): void {
        this.scanned = false;
        this.tocCompleted = false;
        this.trackTable = [];
        this.refinePasses = 0;
    }

    /**
     * Make the track lengths final before any of them reaches the guest.
     *
     * A real drive reads the whole TOC when the disc is mounted, and every start/length
     * it reports afterwards is fixed. Games rely on that: they read the track spans once
     * (Miles AIL_redbook_track_info, MCI status position/length) and later play those
     * exact millisecond ranges. The initial scan's probes are budgeted, so the tracks it
     * did not reach carry the fallback length. If a guest copies such a span and the
     * async refine pass then shortens the disc, its saved start lies past the real end:
     * play() clamps it to the last millisecond of the disc, the request ends at once,
     * and the game asks again and again without any music (HOMM2 does exactly this).
     *
     * So every query that exposes geometry probes the remaining tracks here, without a
     * budget and with blocking reads allowed. It runs once per disc. Queries that only
     * ask for the mode or the track count do not come here and stay cheap. A track
     * whose bytes cannot be read synchronously keeps the fallback, and refineDurations
     * still handles it later.
     */
    private completeToc(): void {
        this.ensureDisc();
        if (this.tocCompleted) return;
        this.tocCompleted = true;
        let changed = false;
        for (const t of this.trackTable) {
            if (!t.isAudio || t.lengthKnown) continue;
            const probed = this.probeDuration(t.file);
            if (probed <= 0) continue;
            t.lengthMs = probed;
            t.lengthKnown = true;
            changed = true;
        }
        if (!changed) return;
        this.recomputeStarts();
        Logger.log(LogCategory.SYSTEM,
            `VirtualCd: TOC completed — disc length ${this.discLengthMs() | 0}ms`);
    }

    private needsRefine(): boolean {
        if (this.refining || this.refinePasses >= MAX_REFINE_PASSES) return false;
        return this.trackTable.some((t) => t.isAudio && !t.lengthKnown);
    }

    hasMedia(): boolean {
        this.ensureDisc();
        return this.trackTable.length > 0;
    }

    /** Highest track number on the disc — what a drive reports as its track count. */
    numberOfTracks(): number {
        this.ensureDisc();
        return this.trackTable.length;
    }

    /** Ordered audio tracks only (the data track is skipped). */
    audioTracks(): readonly CdTrack[] {
        this.completeToc();
        return this.trackTable.filter((t) => t.isAudio);
    }

    track(number: number): CdTrack | null {
        this.completeToc();
        if (number < 1 || number > this.trackTable.length) return null;
        return this.trackTable[number - 1];
    }

    /** Total playing time of the disc, ms. */
    discLengthMs(): number {
        this.completeToc();
        return this.tocEndMs();
    }

    /** End of the table as it stands, without completing it. */
    private tocEndMs(): number {
        const last = this.trackTable[this.trackTable.length - 1];
        return last ? last.startMs + last.lengthMs : 0;
    }

    /** Track containing a disc-relative position, or null when past the end. */
    trackAt(discMs: number): CdTrack | null {
        this.completeToc();
        for (const t of this.trackTable) {
            if (discMs >= t.startMs && discMs < t.startMs + t.lengthMs) return t;
        }
        return null;
    }

    // ==================== Transport ====================

    getMode(): CdMode {
        this.ensureDisc();
        if (this.trackTable.length === 0) return "notReady";
        return this.mode;
    }

    /** Disc-relative playback position, ms. */
    positionMs(): number {
        const start = this.trackTable[this.headTrack - 1]?.startMs ?? 0;
        return start + (this.fileTrack ? this.file.position * 1000 : this.headMs);
    }

    /** Track number under the play head, 0 when idle. */
    currentTrackNumber(): number {
        return this.headTrack || (this.trackAt(this.positionMs())?.number ?? 0);
    }

    addCompletionListener(listener: CdCompletionListener): void {
        this.listeners.add(listener);
    }

    removeCompletionListener(listener: CdCompletionListener): void {
        this.listeners.delete(listener);
    }

    /**
     * Play a disc-relative range. `toMs` <= `fromMs` means "to the end of the disc",
     * matching MCI_PLAY without MCI_TO. Returns a token identifying the request
     * (0 when it could not start); completion listeners receive that token.
     */
    play(fromMs: number, toMs: number): number {
        this.ensureDisc();
        if (this.trackTable.length === 0) return 0;

        const discEnd = this.discLengthMs();
        const from = Math.max(0, Math.min(fromMs, Math.max(0, discEnd - 1)));
        const to = toMs > from ? Math.min(toMs, discEnd) : discEnd;

        const startTrack = this.trackAt(from);
        if (!startTrack) return 0;
        if (!startTrack.isAudio) {
            Logger.log(LogCategory.SYSTEM, `VirtualCd: play refused — track ${startTrack.number} is a data track`);
            return 0;
        }

        this.finishActive("superseded");

        this.token = this.nextToken++;
        this.playTo = this.placeAt(to) ?? { track: this.trackTable.length + 1, offsetMs: 0 };
        Logger.log(LogCategory.SYSTEM,
            `VirtualCd: play token=${this.token} ${from}..${to}ms (track ${startTrack.number})`);
        this.startTrack(startTrack, from - startTrack.startMs);
        return this.token;
    }

    stop(): void {
        if (this.mode === "stopped" || this.mode === "notReady") {
            this.mode = this.trackTable.length > 0 ? "stopped" : "notReady";
            return;
        }
        this.finishActive("aborted");
    }

    pause(): void {
        if (this.mode !== "playing") return;
        this.mode = "paused";
        this.file.pause();
        Logger.log(LogCategory.SYSTEM, `VirtualCd: paused at ${this.positionMs() | 0}ms`);
    }

    resume(): void {
        if (this.mode !== "paused") return;
        this.mode = "playing";
        Logger.log(LogCategory.SYSTEM, `VirtualCd: resumed at ${this.positionMs() | 0}ms`);
        if (this.trackOver) this.nextTrack();
        else this.playFile();
    }

    /** Move the play head while stopped (MCI_SEEK). */
    seek(discMs: number): void {
        this.stop();
        const clamped = Math.max(0, Math.min(discMs, this.discLengthMs()));
        const place = this.placeAt(clamped);
        this.headTrack = place?.track ?? 0;
        this.headMs = place?.offsetMs ?? clamped;
    }

    getVolume(): number {
        return this.volume;
    }

    setVolume(volume: number): void {
        this.volume = Math.max(0, Math.min(1, volume));
        this.file.update({ volume: this.volume });
    }

    /** The host's events. Each answers whether the sound is the drive's. */
    handleAudioEnded(id: number): boolean {
        if (!this.file.handleEnded(id)) return false;
        if (this.mode === "paused") this.trackOver = true;
        else this.nextTrack();
        return true;
    }

    handleAudioStarted(id: number): boolean {
        return this.file.handleStarted(id);
    }

    handleAudioPosition(id: number, frames: number): boolean {
        return this.file.handlePosition(id, frames);
    }

    handleAudioError(id: number, error = "Unknown error"): boolean {
        if (!this.file.handleError(id)) return false;
        Logger.warn(LogCategory.SYSTEM, `VirtualCd: host playback failed for id=${id}: ${error}`);
        this.finishActive("aborted");
        return true;
    }

    reset(): void {
        this.finishActive("aborted");
        this.listeners.clear();
        this.invalidateDisc();
        this.mode = "stopped";
        this.setVolume(1);
        this.headTrack = 0;
        this.headMs = 0;
    }

    /** Diagnostic snapshot for paint-time guest-state logging. */
    formatDiagnosticSnapshot(): string {
        if (!this.scanned) return "cd=unscanned";
        if (this.trackTable.length === 0) return "cd=no-media";
        return `cd=[tracks=${this.trackTable.length} mode=${this.mode} track=${this.headTrack} ` +
            `pos=${this.positionMs() | 0}ms vol=${this.volume.toFixed(2)}]`;
    }

    // ==================== Private ====================

    private placeAt(discMs: number): { track: number; offsetMs: number } | null {
        const track = this.trackAt(discMs);
        return track && { track: track.number, offsetMs: discMs - track.startMs };
    }

    private startTrack(track: CdTrack, offsetMs: number): void {
        this.headTrack = track.number;
        this.headMs = offsetMs;
        this.fileTrack = null;
        this.trackOver = false;
        this.mode = "playing";
        void this.loadTrack(track, ++this.loadGeneration);
    }

    /** The next audio track, or the end of the request. */
    private nextTrack(): void {
        const next = this.trackTable.find((t) => t.number > this.headTrack && t.isAudio);
        const { track, offsetMs } = this.playTo;
        if (next && (next.number < track || (next.number === track && offsetMs > 0))) this.startTrack(next, 0);
        else this.finishActive("finished");
    }

    private async loadTrack(track: CdTrack, generation: number): Promise<void> {
        const data = await this.readTrackBytes(track, generation);
        if (generation !== this.loadGeneration) return;
        const origin: SoundOrigin = { api: "CD audio", name: track.file };
        if (!data || data.length === 0) {
            Logger.warn(LogCategory.SYSTEM, `VirtualCd: no data for track ${track.number} ("${track.file}")`);
            reportSoundFailure(origin, "no data");
            this.finishActive("aborted");
            return;
        }
        this.file.open(data, describeEncodedAudio(data) ?? { mimeType: track.mimeType, sampleRate: 0, duration: 0 }, origin);
        this.file.seek(this.headMs / 1000);
        this.fileTrack = track;
        if (this.mode === "playing") this.playFile();
    }

    /** Hands the track to the host, or lets it go on after a pause. */
    private playFile(): void {
        const track = this.fileTrack;
        if (!track) return;
        // A track that is played to its end stops where the file does: the length in the table can be
        // a guess, and it is rounded.
        const end = this.playTo.track === track.number ? this.playTo.offsetMs / 1000 : undefined;
        // A track is tens of MB. The host streams it instead of decoding it whole, and gets the bytes themselves.
        this.file.play({ stream: true, end, handOver: true });
        Logger.log(LogCategory.SYSTEM,
            `VirtualCd: track ${track.number} "${track.file}" from ${this.file.position.toFixed(3)}s to ${end?.toFixed(3) ?? "its end"}`);
    }

    /**
     * Reads one track's bytes on demand — a disc's worth would not fit in memory. The
     * read is its OWN handle (never a guest file object) and yields the worker thread
     * between chunks, so a 30-60 MB track does not stall the guest and the audio pump
     * for the whole transfer.
     */
    private async readTrackBytes(track: CdTrack, generation: number): Promise<Uint8Array | null> {
        try {
            const vfs = System.getInstance().fileSystem;
            const size = vfs.getFileSize(track.file);
            if (size <= 0) return null;
            const handle = vfs.openSync(track.file, GENERIC_READ, OPEN_EXISTING)
                ?? await vfs.open(track.file, GENERIC_READ, OPEN_EXISTING);
            if (!handle) return null;

            const out = new Uint8Array(size);
            let filled = 0;
            while (filled < size) {
                const want = Math.min(TRACK_READ_CHUNK_BYTES, size - filled);
                const chunk = vfs.readSync(handle, want, "park-preferred") ?? await vfs.read(handle, want);
                if (!chunk || chunk.length === 0) break;
                out.set(chunk, filled);
                filled += chunk.length;
                if (filled >= size) break;
                await yieldToWorkerTurn();
                if (generation !== this.loadGeneration) return null;
            }
            return filled === size ? out : out.subarray(0, filled);
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `VirtualCd: read "${track.file}" failed: ${e}`);
            return null;
        }
    }

    private finishActive(reason: CdStopReason): void {
        const token = this.token, track = this.trackTable[this.headTrack - 1];
        this.headMs = this.positionMs() - (track?.startMs ?? 0);
        this.fileTrack = null;
        this.trackOver = false;
        this.token = 0;
        this.loadGeneration++;
        this.file.close();
        this.mode = this.trackTable.length > 0 ? "stopped" : "notReady";
        if (!token) return;
        for (const listener of Array.from(this.listeners)) {
            try {
                listener(token, reason);
            } catch (e) {
                Logger.error(LogCategory.SYSTEM, `VirtualCd: completion listener failed: ${e}`);
            }
        }
    }

    // ==================== Track discovery ====================

    private scan(): void {
        for (const root of this.searchRoots()) {
            const candidates = new Map<number, CdCandidate>();
            this.collectDisc(root, candidates);
            if (candidates.size > 0) {
                this.buildToc(candidates);
                return;
            }
        }
        Logger.log(LogCategory.SYSTEM, "VirtualCd: no CD-audio tracks found — drive reports no media");
    }

    /**
     * The install directory, then each ancestor up to the drive root. A game's cwd
     * is often a `bin`/`system` subdirectory while the ripped tracks sit beside the
     * install root, and the disc is not cwd-relative on real hardware either.
     */
    private searchRoots(): string[] {
        const cwd = System.getInstance().fileSystem.currentDir;
        const roots: string[] = [];
        let dir = cwd.replace(/\\+$/, "");
        while (dir.length > 2) {
            roots.push(dir);
            const cut = dir.lastIndexOf("\\");
            if (cut <= 2) break;
            dir = dir.slice(0, cut);
        }
        const drive = `${(cwd[0] ?? "C").toUpperCase()}:\\`;
        if (!roots.includes(drive)) roots.push(drive);
        return roots;
    }

    private collectDisc(root: string, candidates: Map<number, CdCandidate>): void {
        const vfs = System.getInstance().fileSystem;
        let entries: Array<{ name: string; kind: string; path: string }> = [];
        try {
            entries = vfs.listDirectory(root);
        } catch (e) {
            Logger.warn(LogCategory.SYSTEM, `VirtualCd: cannot list "${root}": ${e}`);
            return;
        }

        for (const entry of entries) {
            if (entry.kind === "dir") {
                if (MUSIC_DIR_NAMES.has(entry.name.toLowerCase())) {
                    this.collectFrom(entry.path, true, candidates);
                }
            } else {
                this.considerFile(entry.name, entry.path, false, candidates);
            }
        }
    }

    private buildToc(candidates: Map<number, CdCandidate>): void {
        const numbers = Array.from(candidates.keys()).sort((a, b) => a - b);
        const maxTrack = numbers[numbers.length - 1];
        this.trackTable = [];
        let startMs = 0;
        // Budgeted: this runs inside whatever guest call first asked about the drive.
        const probeDeadline = performance.now() + SYNC_PROBE_BUDGET_MS;
        for (let n = 1; n <= maxTrack; n++) {
            const hit = candidates.get(n);
            const probed = hit && performance.now() < probeDeadline ? this.probeDuration(hit.file) : 0;
            const lengthKnown = probed > 0;
            const lengthMs = hit ? (lengthKnown ? probed : UNKNOWN_TRACK_LENGTH_MS) : 0;
            this.trackTable.push({
                number: n,
                isAudio: !!hit,
                file: hit ? hit.file : "",
                mimeType: hit ? hit.mimeType : "",
                startMs,
                lengthMs,
                lengthKnown,
            });
            startMs += lengthMs;
        }

        const audioCount = this.trackTable.filter((t) => t.isAudio).length;
        // startMs is the running total here; discLengthMs() would complete the TOC.
        Logger.log(LogCategory.SYSTEM,
            `VirtualCd: disc mounted — ${maxTrack} tracks (${audioCount} audio), ${startMs | 0}ms`);
    }

    private collectFrom(dirPath: string, inMusicDir: boolean, out: Map<number, CdCandidate>): void {
        const vfs = System.getInstance().fileSystem;
        let entries: Array<{ name: string; kind: string; path: string }> = [];
        try {
            entries = vfs.listDirectory(dirPath);
        } catch {
            return;
        }
        for (const entry of entries) {
            if (entry.kind === "dir") continue;
            this.considerFile(entry.name, entry.path, inMusicDir, out);
        }
    }

    /**
     * A bare `NN.ogg` only counts inside a music directory — at the game root it
     * would swallow unrelated numbered assets. `TrackNN.*` is unambiguous anywhere.
     */
    private considerFile(name: string, path: string, inMusicDir: boolean, out: Map<number, CdCandidate>): void {
        const dot = name.lastIndexOf(".");
        if (dot <= 0) return;
        const ext = name.slice(dot + 1).toLowerCase();
        const container = TRACK_CONTAINERS.find((name) => name === ext);
        if (!container) return;

        const stem = name.slice(0, dot);
        const named = NAMED_TRACK_RE.exec(stem);
        const bare = inMusicDir ? BARE_TRACK_RE.exec(stem) : null;
        const digits = named?.[1] ?? bare?.[1];
        if (!digits) return;

        const number = parseInt(digits, 10);
        if (!Number.isFinite(number) || number < 1 || number > 99) return;

        const rank = (inMusicDir ? 0 : 100) + TRACK_CONTAINERS.indexOf(container);
        const existing = out.get(number);
        if (existing && existing.rank <= rank) return;
        out.set(number, { file: path, mimeType: AUDIO_MIME_TYPES[container], rank });
    }

    private probeDuration(file: string): number {
        try {
            const size = System.getInstance().fileSystem.getFileSize(file);
            if (size <= 0) return 0;
            const info = probeAudio(new VfsAudioSource(file, size, "may-block"));
            return info && info.durationMs > 0 ? Math.round(info.durationMs) : 0;
        } catch (e) {
            Logger.warn(LogCategory.SYSTEM, `VirtualCd: probe "${file}" failed: ${e}`);
            return 0;
        }
    }

    /**
     * Second pass for tracks whose bytes were not synchronously reachable (compressed
     * ROM entries, cold overlay files): pull the head/tail windows through the async
     * VFS path and re-probe.
     */
    private async refineDurations(): Promise<void> {
        if (this.refining) return;
        this.refining = true;
        this.refinePasses++;
        try {
            let changed = false;
            for (const t of this.trackTable) {
                if (!t.isAudio || t.lengthKnown) continue;
                const size = System.getInstance().fileSystem.getFileSize(t.file);
                if (size <= 0) continue;
                const source = new VfsAudioSource(t.file, size);
                await source.prime();
                const info = probeAudio(source);
                if (!info || info.durationMs <= 0) continue;
                t.lengthMs = Math.round(info.durationMs);
                t.lengthKnown = true;
                changed = true;
            }
            if (!changed) return;
            this.recomputeStarts();
            Logger.log(LogCategory.SYSTEM,
                `VirtualCd: durations refined — disc length ${this.tocEndMs() | 0}ms`);
        } finally {
            this.refining = false;
        }
    }

    /** The transport counts from the start of its track, so new starts move it along. */
    private recomputeStarts(): void {
        let startMs = 0;
        for (const t of this.trackTable) {
            t.startMs = startMs;
            startMs += t.lengthMs;
        }
    }
}

export function virtualCd(): VirtualCdAudio {
    return VirtualCdAudio.getInstance();
}
