/**
 * MCI devices that show a movie: `avivideo`, and `mpegvideo` (DirectShow behind MCI), which also
 * takes files with sound only. The movie is decoded by the video engine, paced by its sound, and
 * drawn into the window the program named, where PUT places it.
 */
import { Logger, LogCategory } from "../core/logger";
import { System } from "../core/system";
import { EmulatorConfig } from "../core/emulator-config-manager";
import { describeEncodedAudio } from "../core/audio/encoded-audio-session";
import { TimeService } from "../runtime/time";
import { videoEngine } from "../../video/video-engine";
import { getAbsoluteWindowPosition, windows } from "./user32/shared-state";
import { getCtrl, setCtrl, CTRL_BUFFER_BYTES, CTRL_PAN, CTRL_PLAY_CURSOR, CTRL_VOLUME } from "../../audio/audio-ring-buffer";
import { MciMpegSound, MciVolume } from "./winmm-mci-audio";
import {
    MCI_CUE, MCI_DEVTYPE_DIGITAL_VIDEO, MCI_DGV_INFO_TEXT, MCI_DGV_PLAY_FULLSCREEN, MCI_DGV_PLAY_REPEAT, MCI_DGV_PLAY_REVERSE,
    MCI_DGV_PUT_CLIENT, MCI_DGV_PUT_DESTINATION, MCI_DGV_PUT_FRAME, MCI_DGV_PUT_SOURCE, MCI_DGV_PUT_VIDEO, MCI_DGV_PUT_WINDOW,
    MCI_DGV_RECT, MCI_DGV_SET_SEEK_EXACTLY, MCI_DGV_SET_SPEED, MCI_DGV_STATUS_AUDIO, MCI_DGV_STATUS_HWND, MCI_DGV_STATUS_SPEED,
    MCI_DGV_STATUS_VIDEO, MCI_DGV_STATUS_VOLUME, MCI_DGV_STEP_FRAMES, MCI_DGV_STEP_REVERSE, MCI_DGV_WINDOW_HWND,
    MCI_DGV_WINDOW_STATE, MCI_DGV_WINDOW_TEXT, MCI_FORMAT_FRAMES, MCI_FORMAT_MILLISECONDS, MCI_GETDEVCAPS_CAN_PLAY,
    MCI_GETDEVCAPS_COMPOUND_DEVICE, MCI_GETDEVCAPS_HAS_AUDIO, MCI_GETDEVCAPS_HAS_VIDEO, MCI_GETDEVCAPS_USES_FILES, MCI_INFO,
    MCI_INFO_FILE, MCI_INFO_PRODUCT, MCI_INFO_VERSION, MCI_NOTIFY_SUCCESSFUL, MCI_PAUSE, MCI_PLAY, MCI_PUT, MCI_REALIZE, MCI_RESUME,
    MCI_SEEK, MCI_SET, MCI_SETAUDIO, MCI_SET_AUDIO, MCI_SET_DOOR_CLOSED, MCI_SET_DOOR_OPEN, MCI_SET_OFF, MCI_SET_TIME_FORMAT,
    MCI_SET_VIDEO, MCI_STATUS, MCI_STEP, MCI_STOP, MCI_TEST, MCI_TO, MCI_UPDATE, MCI_WHERE, MCI_WINDOW,
    MCIERR_FLAGS_NOT_COMPATIBLE, MCIERR_INTERNAL, MCIERR_INVALID_FILE, MCIERR_MISSING_PARAMETER, MCIERR_OUTOFRANGE,
    MCIERR_UNSUPPORTED_FUNCTION, MciError, MciFileDriver, MciPending, capabilityOf, onOff, yes,
    type MciBlock, type MciDriver, type MciFile, type MciHost, type MciOpenWindow, type MciReply, type MciType,
} from "./winmm-mci-device";

const WS_CHILD = 0x40000000;
const SW_HIDE = 0;

const STATUS_PALETTE = 0x4004;
const STATUS_FRAME_RATE = 0x400e;
const STATUS_SEEK_EXACTLY = 0x4011;
const STATUS_BITS_PER_PIXEL = 0x402b;
const STATUS_FORWARD = 0x402c;
const STATUS_AUDIO_STREAM = 0x402d;
const STATUS_VIDEO_STREAM = 0x402e;
const STATUS_FRAMES_SKIPPED = 0x8001;
const STATUS_PLAY_SPEED = 0x8002;
const STATUS_AUDIO_BREAKS = 0x8003;
const CAPS_CAN_STRETCH = 0x4001;
const CAPS_CAN_FREEZE = 0x4002;
const CAPS_CAN_REVERSE = 0x4004;
const CAPS_USES_PALETTES = 0x4006;
const CAPS_CAN_TEST = 0x4009;

const DEFAULT_FRAME_MS = 66;
/** Most frames to decode at full speed while the sound buffer fills. */
const MAX_PREROLL_FRAMES = 120;
/** Below this much buffered sound the next frame is decoded early. */
const AUDIO_LOW_WATER_MS = 400;

interface Rect { x: number; y: number; w: number; h: number }

export interface Movie {
    width: number;
    height: number;
    /** 0 when the header does not say. */
    frames: number;
    frameMs: number;
    bits: number;
    sound: boolean;
}

/** The headers of an AVI file. */
export function parseAvi(bytes: Uint8Array): Movie | null {
    const tag = (o: number): string => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
    if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "AVI ") return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const end = Math.min(8 + view.getUint32(4, true), bytes.length);
    const movie: Movie = { width: 0, height: 0, frames: 0, frameMs: 0, bits: 0, sound: false };
    let stream = "";
    const walk = (from: number, to: number): boolean => {
        for (let o = from; o + 8 <= to;) {
            const size = view.getUint32(o + 4, true), data = o + 8;
            if (data + size > to) return false;
            const id = tag(o);
            if (id === "LIST" && size >= 4) {
                const list = tag(data);
                if (list === "hdrl" || list === "strl") {
                    if (!walk(data + 4, data + size)) return false;
                    if (list === "hdrl") return true;
                }
            } else if (id === "avih" && size >= 40) {
                movie.frameMs = view.getUint32(data, true) / 1000;
                movie.frames = view.getUint32(data + 16, true);
                movie.width = view.getUint32(data + 32, true);
                movie.height = view.getUint32(data + 36, true);
            } else if (id === "strh" && size >= 36) {
                stream = tag(data);
                const scale = view.getUint32(data + 20, true), rate = view.getUint32(data + 24, true), length = view.getUint32(data + 32, true);
                if (stream === "vids" && scale && rate) movie.frameMs = (1000 * scale) / rate;
                if (stream === "vids" && length) movie.frames = length;
                if (stream === "auds") movie.sound = true;
            } else if (id === "strf" && stream === "vids" && size >= 16) {
                movie.bits = view.getUint16(data + 14, true);
            }
            o = data + size + (size & 1);
        }
        return true;
    };
    return walk(12, end) && movie.width && movie.height ? movie : null;
}

function rectOf(block: MciBlock): Rect {
    return { x: block.read(0) | 0, y: block.read(1) | 0, w: block.read(2) | 0, h: block.read(3) | 0 };
}

const rectReply = ({ x, y, w, h }: Rect): MciReply => ({ rect: [x, y, w, h] });

function intersect(a: Rect, b: Rect): Rect {
    const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
    return { x, y, w: Math.min(a.x + a.w, b.x + b.w) - x, h: Math.min(a.y + a.h, b.y + b.h) - y };
}

class MovieDriver extends MciFileDriver {
    private movie: Movie;
    /** Frame at which the decoder was started, or the position while there is none. */
    private base = 0;
    /** Frames decoded since then. */
    private presented = 0;
    private to: number | null = null;
    /** Frame at which a repeating play starts again. */
    private loopFrom: number | null = null;

    private handle = 0;
    private frameTimer: ReturnType<typeof setTimeout> | undefined;
    /** The play whose decoder is opening or running; a later PLAY can replace it meanwhile. */
    private play: { opening: Promise<void> | null } | null = null;
    private frameMs = DEFAULT_FRAME_MS;
    private hasSound = false;
    private sampleRate = 0;
    private channels = 0;
    private prerolled = true;
    /** performance.now() at which frame `syncPresented` was due. */
    private startedAt = 0;
    private syncPresented = 0;
    private pausedAt = 0;
    private lastPlayCursor: number | undefined;
    private playedBytes = 0;

    private readonly volume = new MciVolume();
    private speed = 1000;
    private picture = true;
    /** Window of the program that shows the movie, 0 for the device's own. */
    private window = 0;
    private windowText = "";
    private hidden = false;
    private fullscreen = false;
    /** The device's own window: a child of `parent`, or at a place on the screen. */
    private readonly parent: number;
    private place: Rect | null = null;
    private source: Rect | null = null;
    private destination: Rect | null = null;
    private cropped = new Uint8Array(0);

    constructor(host: MciHost, file: MciFile, movie: Movie | null, window: MciOpenWindow, private readonly texts: { product: string; path: string }) {
        super(host, file, MCI_FORMAT_FRAMES);
        this.movie = movie ?? { width: 0, height: 0, frames: 0, frameMs: 0, bits: 24, sound: false };
        this.parent = window.style & WS_CHILD ? window.parent : 0;
    }

    command(message: number, flags: number, block: MciBlock): MciReply | void | Promise<void> {
        if (flags & MCI_TEST) return;
        switch (message) {
            case MCI_PLAY: return this.startPlay(flags, block);
            case MCI_SEEK: return this.moveTo(this.toFrame(this.seekTarget(flags, block)));
            case MCI_STOP: return this.stop();
            case MCI_PAUSE: return this.pause();
            case MCI_RESUME: return this.mode === "stopped" ? this.begin(this.frame) : this.resume();
            case MCI_STEP: return this.step(flags, block);
            case MCI_CUE: {
                const to = flags & MCI_TO ? this.toFrame(block.read(0)) : this.frame;
                if (this.movie.frames && to > this.movie.frames) throw new MciError(MCIERR_OUTOFRANGE);
                return this.moveTo(to);
            }
            case MCI_STATUS: return this.status(flags, block);
            case MCI_INFO: return this.info(flags);
            case MCI_SET: return this.set(flags, block);
            case MCI_SETAUDIO:
                if (!this.movie.sound) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
                this.volume.change(message, flags, block);
                return this.applyVolume();
            case MCI_PUT: return this.put(flags, block);
            case MCI_WHERE: return this.where(flags);
            case MCI_WINDOW: return this.setWindow(flags, block);
            case MCI_UPDATE:
            case MCI_REALIZE: return;
            default: throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        }
    }

    close(): void {
        this.mode = "stopped";
        this.closeDecoder();
    }

    // ---- time ----

    private get frame(): number {
        const frame = this.base + this.presented;
        return this.movie.frames ? Math.min(frame, this.movie.frames) : frame;
    }

    private fromFrame(frame: number): number {
        return this.format === MCI_FORMAT_FRAMES ? frame : Math.round(frame * this.movie.frameMs);
    }

    private toFrame(time: number): number {
        return this.format === MCI_FORMAT_FRAMES ? time : this.movie.frameMs ? Math.floor(time / this.movie.frameMs + 1e-6) : 0;
    }

    protected length(): number {
        return this.fromFrame(this.movie.frames);
    }

    protected position(): number {
        return this.fromFrame(this.frame);
    }

    // ---- transport ----

    private startPlay(flags: number, block: MciBlock): void | Promise<void> {
        const range = this.range(flags, block);
        const from = range.from === null ? null : this.toFrame(range.from), to = range.to === null ? null : this.toFrame(range.to);
        const repeat = (flags & MCI_DGV_PLAY_REPEAT) !== 0;
        const end = to ?? (this.movie.frames || Infinity);
        let start = from ?? this.frame;
        if (repeat && start >= end) start = 0;
        this.fullscreen = (flags & MCI_DGV_PLAY_FULLSCREEN) !== 0;
        // The decoder only goes forward: a play backwards arrives at once.
        const backwards = (flags & MCI_DGV_PLAY_REVERSE) !== 0 || (to !== null && to < start);
        if (backwards || start >= end) {
            this.moveTo(backwards ? to ?? 0 : start);
            this.host.ended(MCI_NOTIFY_SUCCESSFUL);
            return;
        }
        this.to = to;
        this.loopFrom = repeat ? from ?? 0 : null;
        if (from === null && this.play && this.hasPlay) {
            if (this.mode === "paused") this.resume();
            return this.play.opening ?? undefined;
        }
        return this.begin(start);
    }

    private moveTo(frame: number): void {
        this.stop();
        this.base = frame;
    }

    private stop(): void {
        this.mode = "stopped";
        this.closeDecoder();
    }

    private step(flags: number, block: MciBlock): void {
        const frames = flags & MCI_DGV_STEP_FRAMES ? block.read(0) : 1;
        const to = this.frame + (flags & MCI_DGV_STEP_REVERSE ? -frames : frames);
        if (to < 0 || (this.movie.frames && to > this.movie.frames)) throw new MciError(MCIERR_OUTOFRANGE);
        this.moveTo(to);
    }

    private pause(): void {
        if (this.mode !== "playing") return;
        this.mode = "paused";
        this.pausedAt = performance.now();
        clearTimeout(this.frameTimer);
        if (this.handle) videoEngine.setAudioPaused(this.handle, true);
    }

    private resume(): void {
        if (this.mode !== "paused") return;
        this.mode = "playing";
        this.startedAt += performance.now() - this.pausedAt;
        if (!this.handle) return;
        videoEngine.setAudioPaused(this.handle, false);
        this.scheduleFrame();
    }

    private begin(frame: number): Promise<void> {
        this.moveTo(frame);
        this.mode = "playing";
        const play: { opening: Promise<void> | null } = { opening: null };
        this.play = play;
        play.opening = this.openDecoder(play).catch((e) => {
            if (this.play !== play) return;
            Logger.error(LogCategory.SYSTEM, `MCI video "${this.texts.path}" failed: ${e}`);
            this.finish("error");
        }).finally(() => { play.opening = null; });
        return play.opening;
    }

    private async openDecoder(play: object): Promise<void> {
        if (EmulatorConfig.getInstance().skipVideo) {
            this.loopFrom = null;
            this.base = this.to ?? this.movie.frames;
            return this.finish("skipVideo");
        }
        const handle = await videoEngine.open(this.file!.bytes, { api: "MCI video", name: this.texts.path });
        if (this.play !== play) {
            videoEngine.close(handle);
            return;
        }
        const info = videoEngine.getInfo(handle);
        if (!info) {
            videoEngine.close(handle);
            return this.finish("open failed");
        }
        this.handle = handle;
        const { movie } = this;
        this.movie = {
            ...movie, width: info.width, height: info.height, frames: movie.frames || info.frameCount,
            frameMs: movie.frameMs || (info.fps > 0 ? 1000 / info.fps : DEFAULT_FRAME_MS), sound: movie.sound || info.hasAudio,
        };
        this.frameMs = info.fps > 0 ? 1000 / info.fps : DEFAULT_FRAME_MS;
        if (this.base > 0) videoEngine.gotoFrame(handle, this.base);
        this.hasSound = info.hasAudio;
        this.sampleRate = info.hasAudio ? info.sampleRate : 0;
        this.channels = info.hasAudio ? info.channels : 0;
        if (!info.hasAudio) this.frameMs = (this.frameMs * 1000) / this.speed;
        this.presented = this.syncPresented = this.playedBytes = 0;
        this.lastPlayCursor = undefined;
        this.prerolled = !info.hasAudio;
        this.startedAt = this.pausedAt = performance.now();
        this.applyVolume();
        // The router answers where the frames of a movie went. MCI draws them itself, so it
        // never wants the plane, but it must not be missing from that answer.
        System.getInstance().videoRouting.openSession({
            codec: "mci", guestHandle: this.sessionId, width: info.width, height: info.height, fps: info.fps,
        });
        Logger.log(LogCategory.SYSTEM,
            `MCI video "${this.texts.path}": ${info.width}x${info.height} fps=${info.fps.toFixed(1)} codec="${info.codecName}" from frame ${this.base}`);
        this.decodeFrame();
    }

    // @transient(id allocator: names the device's session in the video router)
    private static nextSessionId = 1;
    private readonly sessionId = MovieDriver.nextSessionId++;

    private closeDecoder(): void {
        clearTimeout(this.frameTimer);
        this.play = null;
        this.base = this.frame;
        this.presented = 0;
        if (!this.handle) return;
        System.getInstance().videoRouting.closeSession("mci", this.sessionId);
        videoEngine.close(this.handle);
        this.handle = 0;
    }

    private finish(reason: string): void {
        const loop = this.loopFrom, played = this.presented > 0;
        this.stop();
        if (loop !== null && played && reason === "end") {
            void this.begin(loop);
            return;
        }
        Logger.log(LogCategory.SYSTEM, `MCI video "${this.texts.path}" is over: ${reason}`);
        this.host.ended(MCI_NOTIFY_SUCCESSFUL);
    }

    // ---- pacing ----

    /** Time in the movie since the sound began: the sound card's clock when there is sound. */
    private elapsedMs(): number {
        if (!this.prerolled) return 0;
        if (this.hasSound && videoEngine.hasAudioPlaybackStarted(this.handle)) {
            const sab = videoEngine.getAudioSab(this.handle);
            const bufferBytes = sab ? getCtrl(sab, CTRL_BUFFER_BYTES) : 0;
            if (sab && this.sampleRate > 0 && this.channels > 0 && bufferBytes > 0) {
                const cursor = getCtrl(sab, CTRL_PLAY_CURSOR);
                if (this.lastPlayCursor === undefined) {
                    this.playedBytes = cursor;
                } else {
                    const moved = (cursor - this.lastPlayCursor + bufferBytes) % bufferBytes;
                    // Further than half the ring is a cursor that was set back, not a play.
                    if (moved <= bufferBytes / 2) this.playedBytes += moved;
                }
                this.lastPlayCursor = cursor;
                return (this.playedBytes / (this.channels * 2) / this.sampleRate) * 1000;
            }
        }
        return performance.now() - this.startedAt;
    }

    /** The last of the frames since the start that should be on the screen now. */
    private dueFrame(): number {
        return this.syncPresented + Math.floor(this.elapsedMs() / this.frameMs);
    }

    private scheduleFrame(): void {
        if (this.mode !== "playing" || !this.handle) return;
        let delay = 0;
        if (this.prerolled && this.presented > this.dueFrame()) {
            const due = this.startedAt + (this.presented - this.syncPresented + 1) * this.frameMs;
            delay = Math.max(1, due - performance.now());
            const lowWater = Math.ceil((this.sampleRate * this.channels * 2 * AUDIO_LOW_WATER_MS) / 1000);
            if (this.hasSound && videoEngine.getBufferedAudioBytes(this.handle) < lowWater) delay = Math.min(delay, 10);
        }
        clearTimeout(this.frameTimer);
        this.frameTimer = setTimeout(() => this.decodeFrame(), delay);
    }

    private finishPreroll(): void {
        if (this.prerolled) return;
        const buffered = videoEngine.getBufferedAudioBytes(this.handle);
        if (buffered < videoEngine.getAudioPrerollBytes(this.handle) && this.presented < MAX_PREROLL_FRAMES
            && !videoEngine.hasAudioPlaybackStarted(this.handle)) return;
        videoEngine.beginAudioPlayback(this.handle);
        this.applyVolume();
        this.prerolled = true;
        this.startedAt = performance.now();
        this.syncPresented = this.presented;
    }

    private decodeFrame(): void {
        if (this.mode !== "playing" || !this.handle) return;
        if (this.to !== null && this.base + this.presented >= this.to) return this.finish("end");
        try {
            const time = TimeService.getInstance();
            const began = performance.now();
            const decoded = videoEngine.doFrame(this.handle);
            const decodeMs = performance.now() - began;
            if (!decoded) {
                if (decodeMs > 1) time.advanceVirtualTime(decodeMs);
                this.presented = Math.max(this.presented, this.movie.frames - this.base);
                return this.finish("end");
            }
            if (!this.prerolled || this.presented <= this.dueFrame()) this.show();
            this.presented++;
            this.finishPreroll();

            // A waiting caller gets wall-clock time from its wait. Everybody else gets the time
            // of the movie, and while the sound buffer fills only what decoding took.
            if (this.prerolled && !this.host.awaited) time.advanceVirtualTime(Math.max(this.frameMs, decodeMs));
            else if (!this.prerolled && decodeMs > 1) time.advanceVirtualTime(decodeMs);
            videoEngine.nextFrame(this.handle);
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `MCI video decode error: ${e}`);
            this.loopFrom = null;
            return this.finish("error");
        }
        this.scheduleFrame();
    }

    // ---- picture ----

    /** The window's area on the screen. */
    private area(): Rect {
        const size = { w: this.movie.width, h: this.movie.height };
        const program = this.window ? windows.get(this.window) : undefined;
        if (program) return { ...getAbsoluteWindowPosition(program), w: program.width, h: program.height };
        const parent = this.parent ? windows.get(this.parent) : undefined;
        const origin = parent ? getAbsoluteWindowPosition(parent) : { x: 0, y: 0 };
        const { x, y, w, h } = this.place ?? { x: 0, y: 0, ...size };
        return { x: origin.x + x, y: origin.y + y, w, h };
    }

    private show(): void {
        if (!this.picture || (this.hidden && !this.window)) return;
        const bgra = videoEngine.getFrameBgra(this.handle);
        const { width, height } = this.movie;
        if (!bgra || !width || !height) return;
        const system = System.getInstance();
        const area = this.area();
        const inside = this.destination ?? { x: 0, y: 0, w: width, h: height };
        let target: Rect = { ...inside, x: area.x + inside.x, y: area.y + inside.y };
        let visible = intersect(target, area);
        const screen = system.emulatedDisplayMode;
        if (this.fullscreen && screen) {
            const scale = Math.min(screen.width / width, screen.height / height);
            const w = Math.round(width * scale), h = Math.round(height * scale);
            visible = target = { x: (screen.width - w) >> 1, y: (screen.height - h) >> 1, w, h };
        }
        if (visible.w <= 0 || visible.h <= 0) return;
        const from = this.visibleSource(target, visible);
        const pixels = this.crop(bgra, from);
        system.gdiContext.drawBgraToOverlayRect(visible.x, visible.y, visible.w, visible.h, pixels, from.w, from.h);
        // `destRect` is where the program put the movie on the screen; the plane draws there
        // instead of filling the screen if it ever has to rescue this session.
        system.videoRouting.onFrameDecoded({
            codec: "mci",
            guestHandle: this.sessionId,
            frame: {
                width: from.w, height: from.h, frameIndex: this.presented, frameDurationMs: this.frameMs,
                decodedAtMs: performance.now(), bgra: pixels,
            },
            hasAppManagedSink: true,
            playerOwnsPresentation: true,
            targetHint: { kind: "app_buffer", valid: true, destRect: visible, note: "mci_put" },
        });
    }

    /** The part of the picture that `visible`, a part of `target`, shows. */
    private visibleSource(target: Rect, visible: Rect): Rect {
        const { width, height } = this.movie;
        const all = { x: 0, y: 0, w: width, h: height };
        const source = this.source ? intersect(this.source, all) : all;
        if (source.w <= 0 || source.h <= 0) return all;
        const sx = source.w / target.w, sy = source.h / target.h;
        const x = source.x + Math.floor((visible.x - target.x) * sx), y = source.y + Math.floor((visible.y - target.y) * sy);
        return {
            x, y,
            w: Math.max(1, Math.min(source.x + source.w - x, Math.round(visible.w * sx))),
            h: Math.max(1, Math.min(source.y + source.h - y, Math.round(visible.h * sy))),
        };
    }

    private crop(bgra: Uint8Array, { x, y, w, h }: Rect): Uint8Array {
        const { width, height } = this.movie;
        if (w === width && h === height) return bgra;
        if (this.cropped.length !== w * h * 4) this.cropped = new Uint8Array(w * h * 4);
        for (let row = 0; row < h; row++) {
            const at = ((y + row) * width + x) * 4;
            this.cropped.set(bgra.subarray(at, at + w * 4), row * w * 4);
        }
        return this.cropped;
    }

    private put(flags: number, block: MciBlock): void {
        const place = this.placeOf(flags, MCI_DGV_PUT_CLIENT);
        const at = flags & MCI_DGV_RECT ? rectOf(block) : null;
        switch (place) {
            case MCI_DGV_PUT_SOURCE:
                this.source = at;
                return;
            case MCI_DGV_PUT_DESTINATION: {
                const { w, h } = this.area();
                if (!at && (w <= 0 || h <= 0)) throw new MciError(MCIERR_OUTOFRANGE);
                this.destination = at ?? { x: 0, y: 0, w, h };
                return;
            }
            case MCI_DGV_PUT_WINDOW:
                // Only the device's own window is ours to move.
                if (!at || this.window) return;
                this.place = at;
                this.destination = { x: 0, y: 0, w: at.w, h: at.h };
                return;
            default: throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        }
    }

    private where(flags: number): MciReply {
        const all = { x: 0, y: 0, w: this.movie.width, h: this.movie.height };
        switch (this.placeOf(flags, 0)) {
            case MCI_DGV_PUT_SOURCE: return rectReply(this.source ?? all);
            case MCI_DGV_PUT_DESTINATION: return rectReply(this.destination ?? all);
            case MCI_DGV_PUT_WINDOW: return rectReply(this.area());
            default: throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        }
    }

    /** The one place that PUT or WHERE is about. */
    private placeOf(flags: number, missing: number): number {
        const places = flags & (MCI_DGV_PUT_SOURCE | MCI_DGV_PUT_DESTINATION | MCI_DGV_PUT_FRAME | MCI_DGV_PUT_VIDEO | MCI_DGV_PUT_WINDOW | missing);
        if (!places || places === MCI_DGV_PUT_CLIENT) throw new MciError(MCIERR_MISSING_PARAMETER);
        if (places & (places - 1)) throw new MciError(MCIERR_FLAGS_NOT_COMPATIBLE);
        return places;
    }

    private setWindow(flags: number, block: MciBlock): void {
        if (!(flags & (MCI_DGV_WINDOW_HWND | MCI_DGV_WINDOW_STATE | MCI_DGV_WINDOW_TEXT))) throw new MciError(MCIERR_MISSING_PARAMETER);
        if (flags & MCI_DGV_WINDOW_HWND) this.window = block.read(0);
        if (flags & MCI_DGV_WINDOW_STATE) this.hidden = block.read(1) === SW_HIDE;
        if (flags & MCI_DGV_WINDOW_TEXT) this.windowText = block.text(2);
    }

    // ---- settings ----

    private set(flags: number, block: MciBlock): void {
        const known = MCI_SET_TIME_FORMAT | MCI_SET_AUDIO | MCI_SET_VIDEO | MCI_DGV_SET_SEEK_EXACTLY | MCI_DGV_SET_SPEED;
        if (!(flags & known) || flags & (MCI_SET_DOOR_OPEN | MCI_SET_DOOR_CLOSED)) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
        if (flags & MCI_SET_TIME_FORMAT) {
            const format = block.read(0);
            if (format !== MCI_FORMAT_FRAMES && format !== MCI_FORMAT_MILLISECONDS) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
            this.format = format;
        }
        if (flags & MCI_SET_AUDIO) {
            this.volume.change(MCI_SET, flags, block);
            this.applyVolume();
        }
        if (flags & MCI_SET_VIDEO) this.picture = !(flags & MCI_SET_OFF);
        const speed = flags & MCI_DGV_SET_SPEED ? block.read(3) : 0;
        if (speed > 0) this.speed = speed;
    }

    private applyVolume(): void {
        const sab = this.handle ? videoEngine.getAudioSab(this.handle) : null;
        if (!sab) return;
        const { volume, pan } = this.volume.centibels;
        setCtrl(sab, CTRL_VOLUME, volume);
        setCtrl(sab, CTRL_PAN, pan);
    }

    private info(flags: number): MciReply {
        const texts: Readonly<Record<number, string>> = {
            [MCI_INFO_PRODUCT]: this.texts.product, [MCI_INFO_FILE]: this.texts.path, [MCI_INFO_VERSION]: "1.1",
            [MCI_DGV_INFO_TEXT]: this.window ? windows.get(this.window)?.title ?? "" : this.windowText,
        };
        const asked = Object.keys(texts).map(Number).filter(bit => flags & bit);
        if (asked.length === 0) throw new MciError(MCIERR_MISSING_PARAMETER);
        if (asked.length > 1) throw new MciError(MCIERR_FLAGS_NOT_COMPATIBLE);
        return { text: texts[asked[0]] };
    }

    protected statusItem(item: number, flags: number): MciReply | null {
        switch (item) {
            case MCI_DGV_STATUS_HWND: return { value: this.window };
            case MCI_DGV_STATUS_SPEED:
            case STATUS_PLAY_SPEED: return { value: this.speed };
            case MCI_DGV_STATUS_VOLUME: return { value: this.volume.level(flags) };
            case MCI_DGV_STATUS_AUDIO: return onOff(this.movie.sound && this.volume.on);
            case MCI_DGV_STATUS_VIDEO: return onOff(this.picture);
            case STATUS_FRAME_RATE: return { value: this.movie.frameMs ? Math.round(1_000_000 / this.movie.frameMs) : 0 };
            case STATUS_SEEK_EXACTLY: return onOff(true);
            case STATUS_BITS_PER_PIXEL: return { value: this.movie.bits };
            case STATUS_FORWARD: return yes(true);
            case STATUS_PALETTE:
            case STATUS_AUDIO_STREAM:
            case STATUS_VIDEO_STREAM:
            case STATUS_FRAMES_SKIPPED:
            case STATUS_AUDIO_BREAKS: return { value: 0 };
            default: return null;
        }
    }
}

/** What the decoder says about a movie that is not an AVI file, null when it is not loaded for it. */
function decodedMovie(file: MciFile, mayWait: boolean): Movie | null {
    if (EmulatorConfig.getInstance().skipVideo) return null;
    if (!videoEngine.isLoaded()) {
        if (mayWait) throw new MciPending(videoEngine.ensureLoaded());
        return null;
    }
    let handle = 0;
    try {
        handle = videoEngine.openLoaded(file.bytes, { api: "MCI video", name: file.name });
    } catch (e) {
        Logger.log(LogCategory.SYSTEM, `MCI video "${file.path}": the decoder cannot open it: ${e}`);
        throw new MciError(MCIERR_INTERNAL);
    }
    const info = videoEngine.getInfo(handle);
    videoEngine.close(handle);
    if (!info) throw new MciError(MCIERR_INTERNAL);
    return {
        width: info.width, height: info.height, frames: info.frameCount, bits: 24, sound: info.hasAudio,
        frameMs: info.fps > 0 ? 1000 / info.fps : DEFAULT_FRAME_MS,
    };
}

function digitalVideoCapability(item: number): MciReply | null {
    switch (item) {
        case CAPS_CAN_STRETCH:
        case CAPS_USES_PALETTES:
        case CAPS_CAN_REVERSE:
        case CAPS_CAN_TEST: return yes(true);
        case CAPS_CAN_FREEZE: return yes(false);
        default: return capabilityOf({ id: MCI_DEVTYPE_DIGITAL_VIDEO, typeName: "digitalvideo" }, {
            [MCI_GETDEVCAPS_HAS_AUDIO]: true, [MCI_GETDEVCAPS_HAS_VIDEO]: true, [MCI_GETDEVCAPS_USES_FILES]: true,
            [MCI_GETDEVCAPS_COMPOUND_DEVICE]: true, [MCI_GETDEVCAPS_CAN_PLAY]: true,
        }, item);
    }
}

/** Both types take what the other one does: the content says how a file is played. */
function openMovie(file: MciFile | null, host: MciHost, window: MciOpenWindow, mayWait: boolean, avi: boolean): MciDriver {
    if (!file) throw new MciError(MCIERR_UNSUPPORTED_FUNCTION);
    const movie = parseAvi(file.bytes);
    if (movie) return new MovieDriver(host, file, movie, window, { product: AVI_VIDEO_TYPE.product, path: file.path });
    if (describeEncodedAudio(file.bytes)) return new MciMpegSound(host, file);
    try {
        return new MovieDriver(host, file, decodedMovie(file, mayWait), window, { product: MPEG_VIDEO_TYPE.product, path: file.name });
    } catch (e) {
        throw avi && e instanceof MciError ? new MciError(MCIERR_INVALID_FILE) : e;
    }
}

export const AVI_VIDEO_TYPE: MciType = {
    name: "AVIVideo",
    id: MCI_DEVTYPE_DIGITAL_VIDEO,
    product: "Video for Windows",
    shareable: false,
    capability: digitalVideoCapability,
    open: (file, host, window, mayWait) => openMovie(file, host, window, mayWait, true),
};

export const MPEG_VIDEO_TYPE: MciType = {
    name: "MPEGVideo",
    id: MCI_DEVTYPE_DIGITAL_VIDEO,
    product: "DirectShow",
    shareable: true,
    capability: digitalVideoCapability,
    open: (file, host, window, mayWait) => openMovie(file, host, window, mayWait, false),
};
