/**
 * VideoEngine — video decoding behind one handle-based, sync/pull API, over two backends:
 *
 *   1. WASM ffmpeg (the default) — Bink (.bik), Smacker (.smk), AVI, MPEG-1/2 PS. Built from
 *      tools/build-ffmpeg-decoder/decoder_api.c with a minimal FFmpeg.
 *   2. WebCodecs (`webcodecs-backend.ts`) — the browser's own decoders, for content the WASM
 *      build has no demuxer/decoder for (VP8/VP9/H.264) and for the packet-fed path an
 *      ffmpeg-DLL HLE needs, where the guest's own avformat did the demuxing.
 *
 * Backend selection is PER STREAM and never changes an existing caller's behavior: `open()`
 * sniffs the EBML magic and only then takes the WebCodecs route; every other container goes to
 * the WASM decoder exactly as before.
 *
 * Usage (in the emulator worker):
 *   const engine = videoEngine;
 *   await engine.ensureLoaded();
 *   const handle = await engine.open(fileBytes);
 *   const info   = engine.getInfo(handle);
 *   if (engine.doFrame(handle) === 0) {
 *       const bgra = engine.getFrameBgra(handle);   // BGRA view into WASM memory
 *       const pcm  = engine.drainAudio(handle);      // Int16Array or null
 *   }
 *   engine.nextFrame(handle);
 *   engine.close(handle);
 */

import { Logger, LogCategory } from "../worker/core/logger";
import {
    createAudioRingBuffer,
    writeRingData,
    setCtrl,
    getCtrl,
    STATE_PAUSED,
    STATE_PLAYING,
    CTRL_STATE,
    CTRL_DATA_LENGTH,
    CTRL_PLAY_CURSOR,
    CTRL_WRITE_CURSOR,
    CTRL_STOP_REQUESTED,
    CTRL_FLAGS,
    CTRL_LOOP_MODE,
    FLAG_CIRCULAR,
    FLAG_STREAMING,
} from "../audio/audio-ring-buffer";
import {
    WebCodecsVideoSession, webCodecsAvailable,
    type EncodedStreamConfig, type I420Frame, type WebCodecsStats,
} from "./webcodecs-backend";
import { WebmVideoSource, looksLikeWebm } from "./webm-source";
import type { QualityConfig } from "../worker/core/quality-config";
import { registerHostRing, reportSoundFailure, unregisterHostRing, type SoundOrigin } from "../worker/core/audio/host-audio";

export type { I420Frame, WebCodecsStats, EncodedStreamConfig };

/** C ABI exported by tools/build-ffmpeg-decoder/decoder_api.c */
interface DecoderWasmExports {
    memory: WebAssembly.Memory;
    decoder_alloc: (size: number) => number;
    decoder_free: (ptr: number) => void;
    decoder_open: (data: number, size: number) => number;
    decoder_close: (handle: number) => void;
    decoder_do_frame: (handle: number) => number;
    decoder_next_frame: (handle: number) => void;
    decoder_goto_frame: (handle: number, frame: number) => void;
    decoder_get_width: (handle: number) => number;
    decoder_get_height: (handle: number) => number;
    decoder_get_frame_count: (handle: number) => number;
    decoder_get_current_frame: (handle: number) => number;
    decoder_get_fps: (handle: number) => number;
    decoder_select_audio: (handle: number, numbers: number, count: number) => number;
    decoder_get_audio_sample_rate: (handle: number, track: number) => number;
    decoder_get_audio_channels: (handle: number, track: number) => number;
    decoder_get_frame_rgba_ptr: (handle: number) => number;
    decoder_get_audio_available: (handle: number, track: number) => number;
    decoder_get_audio_frame: (handle: number, out: number, outSize: number, track: number) => number;
    decoder_has_pal8?: (handle: number) => number;
    decoder_get_frame_pal8_ptr?: (handle: number) => number;
    decoder_get_frame_palette_ptr?: (handle: number) => number;
    decoder_get_frame_rgb565_ptr?: (handle: number) => number;
    decoder_get_video_codec_id?: (handle: number) => number;
    decoder_get_video_fourcc?: (handle: number) => number;
    decoder_get_video_pix_fmt?: (handle: number) => number;
    decoder_get_video_codec_name?: (handle: number) => number;
    decoder_set_enhance?: (handle: number, flags: number) => void;
    decoder_get_enhance?: (handle: number) => number;
    decoder_get_frame_interlaced?: (handle: number) => number;
    decoder_get_interlaced_frames?: (handle: number) => number;
    decoder_get_video_color_range?: (handle: number) => number;
    decoder_get_video_colorspace?: (handle: number) => number;
}

/** Max codec name length when scanning WASM memory for a null terminator. */
const MAX_CODEC_NAME_BYTES = 256;

/** decoder_api.c ENH_* bits — the opt-in enhancements; 0 is the period-faithful conversion. */
export const ENH_CHROMA_SMOOTH = 1;
export const ENH_DITHER_16 = 2;
export const ENH_DEINTERLACE = 4;
export const ENH_DEINTERLACE_FORCE = 8;

/** The QualityConfig video knobs as the decoder's flag word. */
export function videoEnhancementFlags(q: Pick<QualityConfig, "videoChroma" | "videoDither" | "videoDeinterlace">): number {
    let f = 0;
    if (q.videoChroma === "smooth") f |= ENH_CHROMA_SMOOTH;
    if (q.videoDither) f |= ENH_DITHER_16;
    if (q.videoDeinterlace === "auto") f |= ENH_DEINTERLACE;
    if (q.videoDeinterlace === "always") f |= ENH_DEINTERLACE | ENH_DEINTERLACE_FORCE;
    return f;
}

/** AVCOL_RANGE_* / AVCOL_SPC_* as the decoder reports them, named for logs and the harness. */
const COLOR_RANGE_NAMES: Record<number, string> = { 0: "unspecified", 1: "limited", 2: "full" };
const COLOR_SPACE_NAMES: Record<number, string> = {
    0: "rgb", 1: "bt709", 2: "unspecified", 4: "fcc", 5: "bt470bg", 6: "smpte170m",
    7: "smpte240m", 8: "ycgco", 9: "bt2020ncl",
};
const nameOf = (table: Record<number, string>, v: number): string => table[v] ?? (v < 0 ? "n/a" : String(v));

/** Metadata returned by getInfo(). */
export interface VideoInfo {
    width:        number;
    height:       number;
    frameCount:   number;
    currentFrame: number;
    fps:          number;
    hasAudio:     boolean;
    sampleRate:   number;
    channels:     number;
    hasPal8:      boolean;
    codecName:    string;
    codecId:      number;
    fourCC:       string;
    pixFmt:       number;
    /** Range/matrix the decoder tagged the frames with — what the YUV→BGRA conversion honours. */
    colorRange:   string;
    colorSpace:   string;
    /** Frames so far the decoder flagged interlaced (what videoDeinterlace:"auto" acts on). */
    interlacedFrames: number;
    /** decoder_api.c ENH_* bits in effect for this stream. */
    enhanceFlags: number;
}

/** PAL8 frame data: 8-bit palette indices + 256-entry BGRA palette. */
export interface Pal8Frame {
    indices:  Uint8Array;  // width * height bytes
    palette:  Uint8Array;  // 256 * 4 = 1024 bytes (BGRA per entry)
}

/** PCM bytes to buffer before starting the worklet (waveOut-style preroll). */
const AUDIO_PREROLL_MS = 250;
/** Extra runway: at least this many seconds of interleaved audio before PLAYING. */
const AUDIO_PREROLL_RUNWAY_SEC = 1.0;

/** One audio track of a movie on its way to the mixer, which adds up any number of rings. */
interface AudioTrack {
    /** The decoder's number for it. */
    track:        number;
    sampleRate:   number;
    channels:     number;
    /** Null once a caller takes the PCM itself (disableBuiltinAudio). */
    sab:          SharedArrayBuffer | null;
    sabWriteCursor: number;
    audioId:      number;
    /** Bytes required before STATE_PLAYING. */
    prerollBytes: number;
}

/** Internal session tracking */
interface DecoderSession {
    wasmHandle:   number;
    width:        number;
    height:       number;
    fps:          number;
    frameCount:   number;
    hasPal8:      boolean;
    /** The tracks that play and have a decoder. They start together, and the first one is the clock. */
    audio:        AudioTrack[];
    audioPlaybackStarted: boolean;
    /** ENH_* word last pushed to the decoder — compared per frame so a settings change lands. */
    enhFlags:     number;
}

/**
 * WASI / Emscripten import stub for the STANDALONE_WASM decoder.
 *
 * The decoder uses custom in-memory IO (avio_alloc_context) and never touches the real
 * filesystem, clock, or argv — so every WASI/syscall import can be a no-op returning 0.
 * The exact import SET grows whenever the FFmpeg build pulls in more codecs/demuxers
 * (e.g. the all-decoders build added __main_argc_argv, _tzset_js, __secs_to_zone, and
 * several fs syscalls). To stay robust across rebuilds we wrap both namespaces in a
 * Proxy that defaults any unknown import to `() => 0`, and only override the few that
 * need real behavior (proc_exit must throw; memory-growth is handled via refreshMemView).
 */
const noopImport = () => 0;
const importNamespace = (overrides: Record<string, (...a: any[]) => unknown>) =>
    new Proxy(overrides, { get: (t, p: string) => (p in t ? t[p] : noopImport) });

const WASI_IMPORTS = {
    wasi_snapshot_preview1: importNamespace({
        proc_exit: (code: number) => { throw new Error(`WASM proc_exit(${code})`); },
    }),
    env: importNamespace({
        // Called when WASM linear memory grows — handled via refreshMemView() on each access.
        emscripten_notify_memory_growth: () => { /* no-op */ },
    }),
};

/** A WebCodecs-backed stream: the decoder session plus, for the container path, its feeder. */
interface WebCodecsEntry {
    session: WebCodecsVideoSession;
    /** null for a packet-fed stream (openEncoded) — there is no container to pump. */
    source: WebmVideoSource | null;
    codecName: string;
}

/** How long open() waits for the first decoded frame before handing out the handle. */
const WEBCODECS_PRIME_TIMEOUT_MS = 3000;

/** Unique counter for audio stream IDs */
let audioIdCounter = 1;
/** Audio SAB size: ~4 seconds of 44100 Hz stereo S16 */
const AUDIO_SAB_BYTES = 44100 * 2 * 2 * 4;

export class VideoEngine {
    private instance: WebAssembly.Instance | null = null;
    private memView: Uint8Array | null = null;
    private loadPromise: Promise<void> | null = null;

    /** Map from JS-side unique handle → session state */
    private sessions: Map<number, DecoderSession> = new Map();
    /** WebCodecs-backed sessions. Disjoint from `sessions` — one handle space, two backends. */
    private wcSessions: Map<number, WebCodecsEntry> = new Map();
    private nextJsHandle = 1;
    /** Where the video knobs come from (the worker's EmulatorConfig); null = faithful defaults. */
    private qualitySource: (() => Pick<QualityConfig, "videoChroma" | "videoDither" | "videoDeinterlace">) | null = null;

    /** Decoder sessions currently open (video playback in progress). */
    activeSessionCount(): number {
        return this.sessions.size + this.wcSessions.size;
    }

    /**
     * Inject the quality source. Read per frame rather than pushed, so a manifest layer
     * applied at load or a set_quality mid-movie both land without a second wiring point.
     */
    setQualitySource(fn: (() => Pick<QualityConfig, "videoChroma" | "videoDither" | "videoDeinterlace">) | null): void {
        this.qualitySource = fn;
    }

    private currentEnhanceFlags(): number {
        return this.qualitySource ? videoEnhancementFlags(this.qualitySource()) : 0;
    }

    /** Push the current flag word to a session's decoder when it changed. */
    private syncEnhance(s: DecoderSession): void {
        const flags = this.currentEnhanceFlags();
        if (flags === s.enhFlags) return;
        s.enhFlags = flags;
        this.exp().decoder_set_enhance?.(s.wasmHandle, flags);
    }

    /**
     * What the video knobs are actually touching — the harness answer to "did this setting
     * reach any frame": every open WASM session with its tags and the flags it decodes under.
     */
    getEnhancementState(): {
        flags: number;
        sessions: Array<{ handle: number; codec: string; width: number; height: number;
            colorRange: string; colorSpace: string; interlacedFrames: number; enhanceFlags: number }>;
    } {
        const sessions: ReturnType<VideoEngine["getEnhancementState"]>["sessions"] = [];
        for (const [handle, s] of this.sessions) {
            const info = this.getInfo(handle);
            if (!info) continue;
            sessions.push({
                handle, codec: info.codecName, width: s.width, height: s.height,
                colorRange: info.colorRange, colorSpace: info.colorSpace,
                interlacedFrames: info.interlacedFrames, enhanceFlags: info.enhanceFlags,
            });
        }
        return { flags: this.currentEnhanceFlags(), sessions };
    }

    // ── Loader ───────────────────────────────────────────────────────────────

    async ensureLoaded(): Promise<void> {
        if (this.instance) return;
        if (this.loadPromise) return this.loadPromise;
        this.loadPromise = this._load();
        return this.loadPromise;
    }

    private async _load(): Promise<void> {
        try {
            const url = "/video-decoder.wasm";
            Logger.log(LogCategory.SYSTEM, `[VideoEngine] Fetching ${url} …`);
            const resp = await fetch(url);
            if (!resp.ok) throw new Error(`fetch ${url} → ${resp.status}`);
            // Streaming form so V8's implicit wasm code cache engages (keyed by URL, only fires
            // for *Streaming, ~128 KB threshold — this module is ~3 MB). Falls back to the
            // buffered compile when streaming is unavailable, e.g. a host serving the wrong
            // MIME type: this is a startup-latency optimization, never a correctness dependency.
            let result: WebAssembly.WebAssemblyInstantiatedSource;
            try {
                result = await WebAssembly.instantiateStreaming(resp, WASI_IMPORTS as WebAssembly.Imports);
            } catch (streamErr) {
                Logger.warn(
                    LogCategory.SYSTEM,
                    `[VideoEngine] streaming instantiate failed (${streamErr instanceof Error ? streamErr.message : String(streamErr)}); ` +
                    `falling back to buffered compile — wasm code cache will not engage`,
                );
                const bytes = await (await fetch(url)).arrayBuffer();
                result = await WebAssembly.instantiate(bytes, WASI_IMPORTS as WebAssembly.Imports);
            }
            this.instance = result.instance;
            this.memView  = new Uint8Array((this.instance.exports.memory as WebAssembly.Memory).buffer);
            Logger.log(LogCategory.SYSTEM, "[VideoEngine] WASM loaded successfully");
        } catch (e) {
            this.loadPromise = null;
            throw e;
        }
    }

    /** Refresh the Uint8Array view (memory may have grown). */
    private refreshMemView(): Uint8Array {
        const mem = (this.instance!.exports.memory as WebAssembly.Memory).buffer;
        if (!this.memView || this.memView.buffer !== mem) {
            this.memView = new Uint8Array(mem);
        }
        return this.memView;
    }

    private exp(): DecoderWasmExports {
        return this.instance!.exports as unknown as DecoderWasmExports;
    }

    // ── Public API ────────────────────────────────────────────────────────────

    /**
     * Open a video file.  `fileBytes` must be a Uint8Array with the complete
     * file contents.  Returns a JS handle (> 0) or throws.
     *
     * `audioStreams` names the audio streams to play, all at once, by their number in file
     * order among the audio streams; an empty list plays the movie without sound. Left out, the
     * decoder takes the one stream that a player would.
     */
    async open(fileBytes: Uint8Array, origin: SoundOrigin, audioStreams?: readonly number[]): Promise<number> {
        // Matroska/WebM: the WASM build has no matroska demuxer and no VP8/VP9/H.264 decoder, so
        // this is not a preference between backends — it is the only backend that can serve it.
        if (looksLikeWebm(fileBytes) && webCodecsAvailable()) {
            const handle = await this._openWebm(fileBytes);
            if (handle > 0) return handle;
            Logger.warn(LogCategory.SYSTEM,
                "[VideoEngine] WebM/WebCodecs open failed — falling through to the WASM decoder, which has no matroska demuxer");
        }
        await this.ensureLoaded();
        return this.openLoaded(fileBytes, origin, audioStreams);
    }

    /**
     * open() for a caller that already holds a loaded decoder and cannot yield — a sync
     * thunk reopening a clip it has played before. WebM needs the async WebCodecs route,
     * so it is refused here.
     */
    openLoaded(fileBytes: Uint8Array, origin: SoundOrigin, audioStreams?: readonly number[]): number {
        try {
            return this._openLoaded(fileBytes, origin, audioStreams);
        } catch (error) {
            reportSoundFailure(origin, error);
            throw error;
        }
    }

    private _openLoaded(fileBytes: Uint8Array, origin: SoundOrigin, audioStreams?: readonly number[]): number {
        if (!this.instance) throw new Error("[VideoEngine] openLoaded before ensureLoaded");
        if (looksLikeWebm(fileBytes)) throw new Error("[VideoEngine] openLoaded cannot open WebM");
        const exp  = this.exp();
        const size = fileBytes.byteLength;

        /* Copy file into WASM heap */
        const wptr = exp.decoder_alloc(size);
        if (!wptr) throw new Error("[VideoEngine] decoder_alloc failed");
        const mem = this.refreshMemView();
        mem.set(fileBytes, wptr);

        /* Open decoder (takes ownership of wptr) */
        const wHandle = exp.decoder_open(wptr, size);
        if (wHandle < 0) {
            exp.decoder_free(wptr);
            const sig = String.fromCharCode(fileBytes[0], fileBytes[1], fileBytes[2], fileBytes[3]);
            throw new Error(`[VideoEngine] decoder_open failed (rc=${wHandle}) — unsupported format "${sig}"?`);
        }

        const width        = exp.decoder_get_width(wHandle);
        const height       = exp.decoder_get_height(wHandle);
        const frameCount   = exp.decoder_get_frame_count(wHandle);
        const fps          = exp.decoder_get_fps(wHandle);
        const hasPal8      = !!(exp.decoder_has_pal8?.(wHandle));

        let audio: AudioTrack[];
        try {
            if (audioStreams) this._selectAudio(wHandle, audioStreams);
            audio = this._openAudioTracks(wHandle, audioStreams?.length ?? 1, fps, origin);
        } catch (e) {
            exp.decoder_close(wHandle);
            throw e;
        }

        const jsHandle = this.nextJsHandle++;
        this.sessions.set(jsHandle, {
            wasmHandle: wHandle,
            width, height, fps, frameCount, hasPal8, audio,
            audioPlaybackStarted: false,
            enhFlags: 0,
        });
        // Before the first frame, so the first conversion already runs under the user's knobs.
        this.syncEnhance(this.sessions.get(jsHandle)!);

        const codecName = this._readCodecName(wHandle);
        const codecId = exp.decoder_get_video_codec_id?.(wHandle) ?? 0;
        const fourCCRaw = exp.decoder_get_video_fourcc?.(wHandle) ?? 0;
        const pixFmt = exp.decoder_get_video_pix_fmt?.(wHandle) ?? -1;
        const fourCC = fourCCRaw > 0 ? String.fromCharCode(
            fourCCRaw & 0xFF, (fourCCRaw >> 8) & 0xFF,
            (fourCCRaw >> 16) & 0xFF, (fourCCRaw >> 24) & 0xFF
        ) : "";
        const colorRange = nameOf(COLOR_RANGE_NAMES, exp.decoder_get_video_color_range?.(wHandle) ?? -1);
        const colorSpace = nameOf(COLOR_SPACE_NAMES, exp.decoder_get_video_colorspace?.(wHandle) ?? -1);

        Logger.log(LogCategory.SYSTEM,
            `[VideoEngine] open → jsHandle=${jsHandle} wHandle=${wHandle} ` +
            `${width}×${height} fps=${fps.toFixed(2)} frames=${frameCount} ` +
            `codec="${codecName}" fourCC="${fourCC}" codecId=${codecId} pixFmt=${pixFmt} ` +
            `range=${colorRange} matrix=${colorSpace} enhance=${this.currentEnhanceFlags()} ` +
            `audio=${audio.map(t => `${t.sampleRate}Hz×${t.channels}ch`).join(" + ") || "none"}`);

        return jsHandle;
    }

    private _selectAudio(wHandle: number, audioStreams: readonly number[]): void {
        const exp = this.exp(), count = audioStreams.length;
        const list = count > 0 ? exp.decoder_alloc(count * 4) : 0;
        if (count > 0) {
            if (!list) throw new Error("[VideoEngine] decoder_alloc failed");
            new Int32Array(exp.memory.buffer, list, count).set(audioStreams);
        }
        const failed = exp.decoder_select_audio(wHandle, list, count) !== 0;
        if (list) exp.decoder_free(list);
        if (failed) throw new Error(`[VideoEngine] the file has no audio streams ${audioStreams.join(", ")}`);
    }

    /** A ring for every track of the decoder that can be decoded. */
    private _openAudioTracks(wHandle: number, count: number, fps: number, origin: SoundOrigin): AudioTrack[] {
        const exp = this.exp(), audio: AudioTrack[] = [];
        for (let track = 0; track < count; track++) {
            const sampleRate = exp.decoder_get_audio_sample_rate(wHandle, track);
            const channels = exp.decoder_get_audio_channels(wHandle, track);
            if (sampleRate <= 0 || channels <= 0) continue;
            let sab: SharedArrayBuffer;
            try {
                sab = createAudioRingBuffer(AUDIO_SAB_BYTES, {
                    channels,
                    sampleRate,
                    bitsPerSample: 16,
                }, true /* circular */);
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                throw new Error(
                    `[VideoEngine] SharedArrayBuffer unavailable (${msg}). ` +
                    `Ensure COOP/COEP headers are set (Cross-Origin-Opener-Policy: same-origin, ` +
                    `Cross-Origin-Embedder-Policy: require-corp).`,
                );
            }
            setCtrl(sab, CTRL_FLAGS, FLAG_CIRCULAR | FLAG_STREAMING);
            setCtrl(sab, CTRL_LOOP_MODE, 1); // play once — streaming mode outputs silence when caught up
            // Fixed ring size — streaming uses WRITE_CURSOR for boundary, not DATA_LENGTH
            setCtrl(sab, CTRL_DATA_LENGTH, AUDIO_SAB_BYTES);

            const blockAlign = channels * 2;
            const prerollBytes = Math.max(
                blockAlign,
                Math.ceil(sampleRate * blockAlign * (AUDIO_PREROLL_MS / 1000)),
                fps > 0
                    ? Math.ceil((sampleRate * blockAlign / fps) * Math.ceil(fps * AUDIO_PREROLL_RUNWAY_SEC))
                    : 0,
            );
            audio.push({ track, sampleRate, channels, sab, sabWriteCursor: 0, audioId: audioIdCounter++, prerollBytes });
        }
        /* Register with AudioWorklet (same protocol as DSound) */
        for (const t of audio) registerHostRing(t.audioId, t.sab!, origin);
        return audio;
    }

    /**
     * Decode the next video frame.
     * Returns true on success, false on EOF/error.
     * Also pumps audio PCM into the SAB ring buffer.
     */
    doFrame(jsHandle: number): boolean {
        const wc = this.wcSessions.get(jsHandle);
        if (wc) {
            // Keep the decoder fed before asking, so a starve means the decoder is genuinely
            // behind rather than that nobody handed it work.
            wc.source?.pump();
            if (wc.session.doFrame()) return true;
            // Every caller reads false as END OF STREAM (avifil32/lgvid/binkw32/MCI all stop
            // the movie on it), but a browser decoder also answers false while it is merely
            // behind — its output callback cannot run inside one guest slice. So a starve
            // reports the CURRENT frame as still current and only real EOF returns false;
            // the movie repeats a frame instead of ending after one.
            return !wc.session.isEndOfStream();
        }
        const s = this.sessions.get(jsHandle);
        if (!s) return false;
        const exp = this.exp();
        this.syncEnhance(s);
        const ret = exp.decoder_do_frame(s.wasmHandle);
        if (ret < 0) return false;

        this._pumpAudio(s);
        return true;
    }

    /**
     * Get a WASM-memory-backed Uint8Array view of the current BGRA frame.
     * The decoder outputs BGRA byte order (native Windows 32-bit pixel format).
     * Valid only until the next WASM operation.  Copy if needed.
     */
    getFrameBgra(jsHandle: number): Uint8Array | null {
        const wc = this.wcSessions.get(jsHandle);
        if (wc) return wc.session.getBgra();
        const s = this.sessions.get(jsHandle);
        if (!s) return null;
        const exp = this.exp();
        const ptr = exp.decoder_get_frame_rgba_ptr(s.wasmHandle);
        if (!ptr) return null;
        const mem = this.refreshMemView();
        return mem.subarray(ptr, ptr + s.width * s.height * 4);
    }

    /**
     * Get pre-converted RGB565 frame data from the WASM decoder.
     * Returns a Uint8Array view of width*height*2 bytes (RGB565 LE), or null
     * if the WASM module doesn't export decoder_get_frame_rgb565_ptr (pre-rebuild).
     * The conversion is done in C/WASM — JS side just does memcpy per row.
     */
    getFrameRgb565(jsHandle: number): Uint8Array | null {
        // No RGB565 route on the WebCodecs backend; callers already fall back to BGRA.
        if (this.wcSessions.has(jsHandle)) return null;
        const s = this.sessions.get(jsHandle);
        if (!s) return null;
        const exp = this.exp();
        if (!exp.decoder_get_frame_rgb565_ptr) return null;
        // The packer runs lazily on this call, so a dither toggle must be pushed before it.
        this.syncEnhance(s);
        const ptr = exp.decoder_get_frame_rgb565_ptr!(s.wasmHandle);
        if (!ptr) return null;
        const mem = this.refreshMemView();
        return mem.subarray(ptr, ptr + s.width * s.height * 2);
    }

    /**
     * Get PAL8 frame data: 8-bit palette indices + 256-entry BGRA palette.
     * Returns null if the codec doesn't output PAL8, or if the WASM module
     * doesn't have PAL8 exports (pre-rebuild).
     * The returned arrays are views into WASM memory — copy if needed.
     */
    getFramePal8(jsHandle: number): Pal8Frame | null {
        // A browser decoder never outputs PAL8.
        if (this.wcSessions.has(jsHandle)) return null;
        const s = this.sessions.get(jsHandle);
        if (!s) return null;
        const exp = this.exp();
        if (!exp.decoder_get_frame_pal8_ptr || !exp.decoder_has_pal8) return null;

        // has_pal8 is set in WASM after first doFrame (convert_frame_to_bgra),
        // not at open time — so check it lazily each call.
        if (!s.hasPal8) {
            s.hasPal8 = !!exp.decoder_has_pal8!(s.wasmHandle);
            if (!s.hasPal8) return null;
        }

        const idxPtr = exp.decoder_get_frame_pal8_ptr!(s.wasmHandle);
        if (!idxPtr) return null;
        const palPtr = exp.decoder_get_frame_palette_ptr!(s.wasmHandle);
        if (!palPtr) return null;

        const mem = this.refreshMemView();
        return {
            indices: mem.subarray(idxPtr, idxPtr + s.width * s.height),
            palette: mem.subarray(palPtr, palPtr + 1024),
        };
    }

    /**
     * Drain the first track's available audio PCM as Int16Array, or null if none / no audio.
     * Audio is also automatically drained into SAB in doFrame(); only call
     * this if you need the raw PCM (e.g., standalone test page).
     */
    drainAudio(jsHandle: number): Int16Array | null {
        if (this.wcSessions.has(jsHandle)) return null;
        const s = this.sessions.get(jsHandle), t = s?.audio[0];
        if (!s || !t) return null;
        const exp = this.exp();
        const avail = exp.decoder_get_audio_available(s.wasmHandle, t.track);
        if (avail <= 0) return null;

        /* Allocate output buffer in WASM heap */
        const outPtr = exp.decoder_alloc(avail);
        if (!outPtr) return null;
        exp.decoder_get_audio_frame(s.wasmHandle, outPtr, avail, t.track);
        const mem = this.refreshMemView();
        /* Copy out before potential WASM growth invalidates the view */
        const bytes = mem.slice(outPtr, outPtr + avail);
        exp.decoder_free(outPtr);
        return new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
    }

    nextFrame(jsHandle: number): void {
        // On the WebCodecs backend doFrame() both decodes and advances (frames arrive in
        // presentation order and are consumed from the head of the ring), so advancing again
        // here would skip one. The usual consumer sequence doFrame → read pixels → nextFrame is
        // unaffected; two doFrame() calls with no read between them differ from the WASM
        // backend, where the second would re-decode the same frame.
        if (this.wcSessions.has(jsHandle)) return;
        const s = this.sessions.get(jsHandle);
        if (!s) return;
        this.exp().decoder_next_frame(s.wasmHandle);
    }

    gotoFrame(jsHandle: number, frame: number): void {
        const wc = this.wcSessions.get(jsHandle);
        if (wc) {
            if (wc.source) wc.source.seekToFrame(frame);
            else wc.session.setDiscardTarget(frame); // packet-fed: only the feeder can rewind
            return;
        }
        const s = this.sessions.get(jsHandle);
        if (!s) return;
        this.exp().decoder_goto_frame(s.wasmHandle, frame);
    }

    getInfo(jsHandle: number): VideoInfo | null {
        const wc = this.wcSessions.get(jsHandle);
        if (wc) return this._webCodecsInfo(wc);
        const s = this.sessions.get(jsHandle);
        if (!s) return null;
        const exp          = this.exp();
        const currentFrame = exp.decoder_get_current_frame(s.wasmHandle);
        const codecName = this._readCodecName(s.wasmHandle);
        const codecId = exp.decoder_get_video_codec_id?.(s.wasmHandle) ?? 0;
        const fourCCRaw = exp.decoder_get_video_fourcc?.(s.wasmHandle) ?? 0;
        const pixFmt = exp.decoder_get_video_pix_fmt?.(s.wasmHandle) ?? -1;
        const fourCC = fourCCRaw > 0 ? String.fromCharCode(
            fourCCRaw & 0xFF, (fourCCRaw >> 8) & 0xFF,
            (fourCCRaw >> 16) & 0xFF, (fourCCRaw >> 24) & 0xFF
        ) : "";
        return {
            width:        s.width,
            height:       s.height,
            frameCount:   s.frameCount,
            currentFrame,
            fps:          s.fps,
            hasAudio:     s.audio.length > 0,
            hasPal8:      s.hasPal8,
            sampleRate:   s.audio[0]?.sampleRate ?? 0,
            channels:     s.audio[0]?.channels ?? 0,
            codecName,
            codecId,
            fourCC,
            pixFmt,
            colorRange:   nameOf(COLOR_RANGE_NAMES, exp.decoder_get_video_color_range?.(s.wasmHandle) ?? -1),
            colorSpace:   nameOf(COLOR_SPACE_NAMES, exp.decoder_get_video_colorspace?.(s.wasmHandle) ?? -1),
            interlacedFrames: exp.decoder_get_interlaced_frames?.(s.wasmHandle) ?? 0,
            enhanceFlags: exp.decoder_get_enhance?.(s.wasmHandle) ?? 0,
        };
    }

    /** Close every open decoder session (game switch teardown). */
    closeAll(): void {
        for (const handle of Array.from(this.sessions.keys())) {
            this.close(handle);
        }
        for (const handle of Array.from(this.wcSessions.keys())) {
            this.close(handle);
        }
    }

    close(jsHandle: number): void {
        const wc = this.wcSessions.get(jsHandle);
        if (wc) {
            // Deterministic release: the source closes the session, which closes the decoder and
            // drops every pooled frame buffer. No VideoFrame outlives its arrival callback.
            if (wc.source) wc.source.close();
            else wc.session.close();
            this.wcSessions.delete(jsHandle);
            Logger.log(LogCategory.SYSTEM, `[VideoEngine] close jsHandle=${jsHandle} (webcodecs)`);
            return;
        }
        const s = this.sessions.get(jsHandle);
        if (!s) return;

        /* Stop audio immediately, then unregister */
        for (const t of s.audio) {
            if (!t.sab) continue;
            setCtrl(t.sab, CTRL_STOP_REQUESTED, 1);
            unregisterHostRing(t.audioId);
        }

        this.exp().decoder_close(s.wasmHandle);
        this.sessions.delete(jsHandle);
        Logger.log(LogCategory.SYSTEM, `[VideoEngine] close jsHandle=${jsHandle}`);
    }

    /**
     * The ring that a track plays from, for its volume and pan. `track` is the position in the
     * list that open() got. Null when there is no such track, or no decoder for it.
     */
    getAudioSab(jsHandle: number, track = 0): SharedArrayBuffer | null {
        return this.sessions.get(jsHandle)?.audio.find(t => t.track === track)?.sab ?? null;
    }

    /** Hold every track where it is, or let them go on. Nothing to do before the first one plays. */
    setAudioPaused(jsHandle: number, paused: boolean): void {
        const s = this.sessions.get(jsHandle);
        if (!s?.audioPlaybackStarted) return;
        for (const t of s.audio) if (t.sab) setCtrl(t.sab, CTRL_STATE, paused ? STATE_PAUSED : STATE_PLAYING);
    }

    /** Whether this handle is served by the WebCodecs backend. */
    isWebCodecsSession(jsHandle: number): boolean {
        return this.wcSessions.has(jsHandle);
    }

    /** Unwrapped PCM bytes written to the SAB (not yet consumed by the worklet). */
    getBufferedAudioBytes(jsHandle: number): number {
        const t = this.sessions.get(jsHandle)?.audio[0];
        return t ? this._ringPendingBytes(t) : 0;
    }

    /** Preroll threshold for this session (waveOut-style lead time). */
    getAudioPrerollBytes(jsHandle: number): number {
        return this.sessions.get(jsHandle)?.audio[0]?.prerollBytes ?? 0;
    }

    /**
     * Audio reference-clock position in seconds = total PCM bytes the worklet has
     * consumed / (sampleRate * blockAlign). Total played = bytes written minus bytes
     * still buffered ahead of the play cursor (handles the circular ring's wrap since
     * both quantities are computed consistently). Returns -1 if the session has no
     * audio (caller should fall back to a frame/virtual-time clock). This is the
     * DirectShow "reference clock" the video renderer must sync frame presentation to.
     */
    getAudioClockSeconds(jsHandle: number): number {
        const s = this.sessions.get(jsHandle), t = s?.audio[0];
        if (!s || !t?.sab) return -1;
        if (!s.audioPlaybackStarted) return 0;
        const played = Math.max(0, t.sabWriteCursor - this._ringPendingBytes(t));
        return played / (t.sampleRate * t.channels * 2);
    }

    hasAudioPlaybackStarted(jsHandle: number): boolean {
        return this.sessions.get(jsHandle)?.audioPlaybackStarted ?? false;
    }

    /**
     * Start SAB playback once enough PCM is buffered (or immediately if data exists
     * and preroll is disabled). Idempotent.
     */
    beginAudioPlayback(jsHandle: number): void {
        const s = this.sessions.get(jsHandle);
        if (s?.audio.some(t => t.sabWriteCursor > 0)) this._startAudioPlayback(s);
    }

    /**
     * Pump decoded PCM into the SAB without decoding a video frame.
     * Used when the WASM audio ring still holds samples after doFrame().
     */
    pumpAudio(jsHandle: number): void {
        const s = this.sessions.get(jsHandle);
        if (s) this._pumpAudio(s);
    }

    /**
     * Disable the built-in audio SAB for a session so that doFrame() skips
     * _pumpAudio(), leaving decoded PCM available for drainAudio().
     * Called by SmackW32/BinkW32 when audio is routed through MSS32 instead.
     */
    disableBuiltinAudio(jsHandle: number): void {
        const s = this.sessions.get(jsHandle);
        if (!s) return;
        for (const t of s.audio) {
            if (t.sab) unregisterHostRing(t.audioId);
            t.sab = null; // _pumpAudio leaves the track alone
        }
    }

    isLoaded(): boolean {
        return this.instance !== null;
    }

    // ── WebCodecs backend ─────────────────────────────────────────────────────

    /** Whether the WebCodecs backend can be used in this scope at all. */
    static webCodecsAvailable(): boolean {
        return webCodecsAvailable();
    }

    /**
     * Open a stream whose packets the CALLER demuxes — the entry point for an ffmpeg-DLL HLE,
     * where the guest's own avformat already produced elementary-stream packets.
     *
     * Feed it with `pushPacket()`, then pull with the normal `doFrame()`/`getFrameBgra()` /
     * `getFrameI420()`. There is no container, so `gotoFrame()` cannot rewind and `frameCount`
     * is whatever the caller declared.
     */
    openEncoded(cfg: EncodedStreamConfig): number {
        if (!webCodecsAvailable()) throw new Error("[VideoEngine] WebCodecs is not available in this scope");
        const session = new WebCodecsVideoSession(cfg);
        const jsHandle = this.nextJsHandle++;
        this.wcSessions.set(jsHandle, { session, source: null, codecName: cfg.codec });
        Logger.log(LogCategory.SYSTEM,
            `[VideoEngine] openEncoded → jsHandle=${jsHandle} ${cfg.width}x${cfg.height} codec="${cfg.codec}"`);
        return jsHandle;
    }

    /**
     * Hand one compressed packet to a stream opened with `openEncoded`.
     * Returns false when the pipeline is full — the caller must retry the SAME packet later.
     */
    pushPacket(jsHandle: number, data: Uint8Array, ptsUs: number, isKeyframe: boolean, durationUs = 0): boolean {
        const wc = this.wcSessions.get(jsHandle);
        if (!wc) return false;
        return wc.session.pushPacket(data, ptsUs, isKeyframe, durationUs);
    }

    /** Declare that no further packets are coming, so `isEndOfStream()` can become true. */
    signalEndOfInput(jsHandle: number): void {
        this.wcSessions.get(jsHandle)?.session.signalEndOfInput();
    }

    /** Drain the decoder so every accepted packet has produced its frame. */
    async flushDecoder(jsHandle: number): Promise<void> {
        await this.wcSessions.get(jsHandle)?.session.flush();
    }

    /**
     * Is a frame available RIGHT NOW? `doFrame()` returning false merges "still decoding" with
     * "end of stream"; this plus `isEndOfStream()` separates them.
     */
    frameReady(jsHandle: number): boolean {
        const wc = this.wcSessions.get(jsHandle);
        if (wc) {
            wc.source?.pump();
            return wc.session.frameReady();
        }
        // The WASM backend decodes synchronously, so a frame is always "ready" to attempt.
        return this.sessions.has(jsHandle);
    }

    /** Input finished AND every decoded frame consumed. False on the WASM backend, which has no
     *  such notion — its doFrame() already returns false only at real EOF. */
    isEndOfStream(jsHandle: number): boolean {
        return this.wcSessions.get(jsHandle)?.session.isEndOfStream() ?? false;
    }

    /**
     * Planar YUV 4:2:0 of the current frame — what an ffmpeg-ABI consumer wants
     * (AV_PIX_FMT_YUV420P). Null on the WASM backend and when the browser handed back a
     * non-I420 layout (in which case `getFrameBgra` still works).
     */
    getFrameI420(jsHandle: number): I420Frame | null {
        return this.wcSessions.get(jsHandle)?.session.getI420() ?? null;
    }

    /** Presentation timestamp of the current WebCodecs frame, in microseconds. */
    getFrameTimestampUs(jsHandle: number): number {
        return this.wcSessions.get(jsHandle)?.session.currentTimestampUs() ?? 0;
    }

    /** Ring/backpressure/drop counters — the instrument for "is the bridge starving or leaking". */
    getWebCodecsStats(jsHandle: number): WebCodecsStats | null {
        return this.wcSessions.get(jsHandle)?.session.stats() ?? null;
    }

    /** Bytes held by a WebCodecs session's frame ring and buffer pool. */
    getWebCodecsHeldBytes(jsHandle: number): number {
        return this.wcSessions.get(jsHandle)?.session.heldBytes() ?? 0;
    }

    /** Open a WebM container on the WebCodecs backend. Returns 0 when it cannot be served. */
    private async _openWebm(fileBytes: Uint8Array): Promise<number> {
        let source: WebmVideoSource;
        try {
            source = new WebmVideoSource(fileBytes);
        } catch (e) {
            Logger.warn(LogCategory.SYSTEM,
                `[VideoEngine] WebM open refused: ${e instanceof Error ? e.message : String(e)}`);
            return 0;
        }
        const entry: WebCodecsEntry = {
            session: source.session,
            source,
            codecName: source.track.codecId,
        };
        source.pump();
        // Prime the ring before handing out the handle: consumers read doFrame()===false as EOF,
        // and at open time there is nothing decoded yet, so an unprimed handle would look like an
        // empty video.
        const deadline = Date.now() + WEBCODECS_PRIME_TIMEOUT_MS;
        while (!source.session.frameReady() && Date.now() < deadline) {
            const stats = source.session.stats();
            if (stats.error) break;
            await new Promise<void>((r) => setTimeout(r, 1));
            source.pump();
        }
        const stats = source.session.stats();
        if (!source.session.frameReady()) {
            Logger.warn(LogCategory.SYSTEM,
                `[VideoEngine] WebM decode produced no frame in ${WEBCODECS_PRIME_TIMEOUT_MS}ms ` +
                `(packets=${stats.packetsPushed} error=${stats.error ?? "none"})`);
            source.close();
            return 0;
        }
        const jsHandle = this.nextJsHandle++;
        this.wcSessions.set(jsHandle, entry);
        Logger.log(LogCategory.SYSTEM,
            `[VideoEngine] open(webm) → jsHandle=${jsHandle} ${source.track.width}x${source.track.height} ` +
            `fps=${source.fps.toFixed(2)} frames≈${source.frameCount} codec="${source.track.codecId}" ` +
            `format=${stats.nativeFormat} ringCap=${stats.ringCapacity} ` +
            `audio=${source.audioTrack ? `${source.audioTrack.codecId} (NOT decoded on this backend)` : "none"}`);
        return jsHandle;
    }

    private _webCodecsInfo(wc: WebCodecsEntry): VideoInfo {
        const s = wc.session;
        return {
            width: s.width,
            height: s.height,
            frameCount: s.frameCount,
            currentFrame: s.currentFrameIndex(),
            fps: s.fps,
            // Audio is not decoded on this backend; reporting none is what keeps a consumer on
            // its frame/virtual-time clock instead of waiting on a reference clock that will
            // never tick.
            hasAudio: false,
            hasPal8: false,
            sampleRate: 0,
            channels: 0,
            codecName: wc.codecName,
            codecId: 0,
            fourCC: "",
            pixFmt: -1,
            // The browser decoder's own conversion (webcodecs-backend.ts) reads the VideoFrame's
            // colorSpace; the WASM knobs do not reach it.
            colorRange: "browser",
            colorSpace: "browser",
            interlacedFrames: 0,
            enhanceFlags: 0,
        };
    }

    // ── Private helpers ───────────────────────────────────────────────────────

    /** Read null-terminated codec name string from WASM memory. */
    private _readCodecName(wasmHandle: number): string {
        const exp = this.exp();
        if (!exp.decoder_get_video_codec_name) return "(unknown)";
        const ptr = exp.decoder_get_video_codec_name!(wasmHandle);
        if (!ptr) return "(null)";
        const mem = this.refreshMemView();
        let end = ptr;
        const limit = Math.min(ptr + MAX_CODEC_NAME_BYTES, mem.length);
        while (end < limit && mem[end] !== 0) end++;
        return new TextDecoder().decode(mem.subarray(ptr, end)) || "(empty)";
    }

    /** Bytes of the track that the mixer has not played yet. */
    private _ringPendingBytes(t: AudioTrack): number {
        if (!t.sab) return 0;
        const playPos = getCtrl(t.sab, CTRL_PLAY_CURSOR);
        return (t.sabWriteCursor % AUDIO_SAB_BYTES - playPos + AUDIO_SAB_BYTES) % AUDIO_SAB_BYTES;
    }

    private _startAudioPlayback(s: DecoderSession): void {
        if (s.audioPlaybackStarted) return;
        s.audioPlaybackStarted = true;
        for (const t of s.audio) {
            if (!t.sab) continue;
            setCtrl(t.sab, CTRL_WRITE_CURSOR, t.sabWriteCursor % AUDIO_SAB_BYTES);
            setCtrl(t.sab, CTRL_STATE, STATE_PLAYING);
        }
        Logger.log(LogCategory.SYSTEM, `[VideoEngine] audio playback started: ` +
            s.audio.map(t => `${t.sabWriteCursor}B buffered, preroll=${t.prerollBytes}B rate=${t.sampleRate} ch=${t.channels}`).join("; "));
    }

    /** Move what the decoder has of every track into its ring, and start them once one has its lead. */
    private _pumpAudio(s: DecoderSession): void {
        for (const t of s.audio) this._pumpTrack(s.wasmHandle, t);
        if (!s.audioPlaybackStarted && s.audio.some(t => t.sab && t.sabWriteCursor >= t.prerollBytes)) {
            this._startAudioPlayback(s);
        }
    }

    /** Drain WASM audio ring → SAB ring buffer (loops until empty or backpressure). */
    private _pumpTrack(wasmHandle: number, t: AudioTrack): void {
        if (!t.sab) return;
        const exp = this.exp();

        for (;;) {
            const avail = exp.decoder_get_audio_available(wasmHandle, t.track);
            if (avail <= 0) {
                if (t.sabWriteCursor === 0) {
                    Logger.verbose(LogCategory.SYSTEM,
                        `[VideoEngine] _pumpAudio: no PCM yet (interleaved AVI — audio may follow first video packet)`);
                }
                break;
            }

            // One frame of headroom, so that the producer never catches the play head.
            const freeBytes = AUDIO_SAB_BYTES - this._ringPendingBytes(t) - t.channels * 2;
            if (freeBytes <= 0) break;

            const toWrite = Math.min(avail, freeBytes);
            const outPtr = exp.decoder_alloc(toWrite);
            if (!outPtr) break;
            exp.decoder_get_audio_frame(wasmHandle, outPtr, toWrite, t.track);
            const mem = this.refreshMemView();
            const bytes = mem.subarray(outPtr, outPtr + toWrite);
            writeRingData(t.sab, t.sabWriteCursor, bytes, toWrite);
            if (t.sabWriteCursor === 0) {
                const sampleView = new DataView(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 32));
                const samples: number[] = [];
                for (let i = 0; i < Math.min(8, bytes.byteLength >> 1); i++) {
                    samples.push(sampleView.getInt16(i * 2, true));
                }
                Logger.log(LogCategory.SYSTEM,
                    `[VideoEngine] _pumpAudio: first chunk of track ${t.track}, ${toWrite}B, sampleRate=${t.sampleRate} ch=${t.channels} ` +
                    `firstSamples=[${samples.join(',')}]`);
            }
            t.sabWriteCursor += toWrite;
            setCtrl(t.sab, CTRL_WRITE_CURSOR, t.sabWriteCursor % AUDIO_SAB_BYTES);
            exp.decoder_free(outPtr);
        }
    }
}

/** Singleton used by binkw32.ts and smackw32.ts */
export const videoEngine = new VideoEngine();
