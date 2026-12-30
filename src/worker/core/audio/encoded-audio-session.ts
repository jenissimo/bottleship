/**
 * One encoded audio file (MP3, Ogg, WAV, FLAC) played by the host AudioEngine.
 *
 * The session owns what every guest-facing player needs and none of them should copy: the
 * host messages, the transport clock between two host position reports, and which host source
 * a late event belongs to. What an end or a failure MEANS (EC_COMPLETE, MM_MCINOTIFY) stays
 * with the owner, which forwards the host's audio_* events and acts on a `true` answer.
 */
import { BufferSource } from "@bottleship/formats/unpack/source";
import { AUDIO_MIME_TYPES, buildPcmWavImage, probeAudio } from "@bottleship/formats/audio";
import { decodeWave } from "./directmusic/wave";
import { playHostEncoded, type SoundOrigin } from "./host-audio";

const DEFAULT_SAMPLE_RATE = 44100;

/**
 * A host report that is this close to our own clock changes nothing: it waited for the worker's
 * turn, and following it would move the position back.
 */
const POSITION_TOLERANCE_SEC = 0.5;

const WAVE_FORMAT_ADPCM = 0x0002;
const WAVE_FORMAT_IMA_ADPCM = 0x0011;
const WAVE_FORMAT_GSM610 = 0x0031;

export interface EncodedAudioInfo {
    mimeType: string;
    sampleRate: number;
    /** Seconds; 0 when the container states no length. */
    duration: number;
}

/**
 * What the bytes are, by content. Null means the host cannot be given them as audio: not an
 * audio container, or a RIFF whose header states no rate.
 */
export function describeEncodedAudio(bytes: Uint8Array): EncodedAudioInfo | null {
    const probe = probeAudio(new BufferSource(bytes));
    if (!probe || (probe.format === "wav" && probe.sampleRate <= 0)) return null;
    return {
        mimeType: AUDIO_MIME_TYPES[probe.format],
        sampleRate: probe.sampleRate,
        duration: probe.durationMs / 1000,
    };
}

/** Windows decodes these WAVE codecs through ACM and no browser does; other bytes pass through. */
export function expandCompressedWave(bytes: Uint8Array): Uint8Array {
    const tag = probeAudio(new BufferSource(bytes))?.formatTag;
    if (tag !== WAVE_FORMAT_ADPCM && tag !== WAVE_FORMAT_IMA_ADPCM && tag !== WAVE_FORMAT_GSM610) return bytes;
    const wave = decodeWave(bytes);
    if (!wave) return bytes;
    const channels = wave.right === wave.left ? 1 : 2;
    const pcm = new Int16Array(wave.frames * channels);
    for (let f = 0; f < wave.frames; f++) {
        pcm[f * channels] = Math.max(-32768, Math.min(32767, Math.round(wave.left[f]! * 32768)));
        if (channels === 2) pcm[f * 2 + 1] = Math.max(-32768, Math.min(32767, Math.round(wave.right[f]! * 32768)));
    }
    return buildPcmWavImage(new Uint8Array(pcm.buffer), channels, wave.rate);
}

export interface EncodedPlayOptions {
    /** Use the host's streaming element, which also takes the start offset with the request. */
    stream?: boolean;
    /** Stop here, in seconds, instead of at the end of the file. */
    end?: number;
    /** Repeat until stopped, restarting at this position in seconds. */
    loopFrom?: number;
    /** The host gets the bytes instead of a copy, so this file cannot be played a second time. */
    handOver?: boolean;
}

/** What a savestate keeps of a session. The host source is not in it: play() asks for a new one. */
export interface EncodedAudioState extends EncodedAudioInfo {
    bytes: Uint8Array | null;
    /** Seconds. */
    position: number;
    rate: number;
    /** Linear gain 0..1. */
    volume: number;
    /** -1..1. */
    pan: number;
}

export class EncodedAudioSession {
    // @transient(id allocator: never reused, so a late event of an earlier session matches nothing)
    private static nextSourceId = 0x51000000;

    bytes: Uint8Array | null = null;
    sampleRate = DEFAULT_SAMPLE_RATE;
    /** Seconds; 0 when unknown. */
    duration = 0;
    rate = 1;
    private mimeType = "";
    private volume = 1;
    private pan = 0;
    private origin: SoundOrigin = { api: "unknown" };

    /** Host source of the current play request, 0 when the host holds none. Every request gets a
     *  new id, so an event still in flight for the previous one cannot end this one. */
    private sourceId = 0;
    private running = false;
    private positionSec = 0;
    /** performance.now() at which positionSec was exact. */
    private anchorMs = 0;
    private seekOnStart = false;
    /** The host has said where this request really began. */
    private placed = false;
    private options: EncodedPlayOptions = {};

    open(bytes: Uint8Array, info: EncodedAudioInfo, origin: SoundOrigin): void {
        this.stop(true);
        this.origin = origin;
        this.bytes = bytes;
        this.mimeType = info.mimeType;
        this.sampleRate = info.sampleRate > 0 ? info.sampleRate : DEFAULT_SAMPLE_RATE;
        this.duration = info.duration > 0 ? info.duration : 0;
    }

    /** Drops the file. Rate, volume and pan belong to the player and survive. */
    close(): void {
        this.stop(true);
        this.bytes = null;
        this.mimeType = "";
        this.sampleRate = DEFAULT_SAMPLE_RATE;
        this.duration = 0;
    }

    capture(): EncodedAudioState & { name?: string } {
        const { bytes, mimeType, sampleRate, duration, position, rate, volume, pan, origin: { name } } = this;
        return { bytes, mimeType, sampleRate, duration, position, rate, volume, pan, ...(name !== undefined && { name }) };
    }

    /** Leaves the session stopped at the saved position; the owner calls play() if it was running. */
    restore(saved: EncodedAudioState, origin: SoundOrigin): void {
        if (saved.bytes) this.open(saved.bytes, saved, origin);
        else {
            this.close();
            this.origin = origin;
            this.mimeType = saved.mimeType;
            this.sampleRate = saved.sampleRate;
            this.duration = saved.duration;
        }
        this.rate = saved.rate;
        this.volume = saved.volume;
        this.pan = saved.pan;
        this.positionSec = this.clamp(saved.position);
    }

    /** Seconds. */
    get position(): number {
        if (this.running) {
            const now = performance.now();
            const elapsed = Math.max(0, (now - this.anchorMs) / 1000) * this.rate;
            this.positionSec = this.clamp(this.positionSec + elapsed);
            this.anchorMs = now;
        }
        return this.clamp(this.positionSec);
    }

    /** Starts at the current position, or resumes what pause() holds. */
    play(options: EncodedPlayOptions = {}): void {
        if (this.sourceId) {
            if (this.running) return;
            this.running = true;
            this.anchorMs = performance.now();
            this.post("audio_resume", { id: this.sourceId });
            return;
        }
        if (!this.bytes) return;
        this.options = options;
        this.start();
    }

    /** False when nothing was playing. */
    pause(): boolean {
        if (!this.sourceId || !this.running) return false;
        this.positionSec = this.position;
        this.running = false;
        this.post("audio_pause", { id: this.sourceId });
        return true;
    }

    stop(rewind: boolean): void {
        this.positionSec = rewind ? 0 : this.position;
        if (this.sourceId) this.post("audio_stop", { id: this.sourceId });
        this.sourceId = 0;
        this.running = false;
        this.seekOnStart = false;
    }

    /** Moves the play head, in seconds, without changing whether it runs. */
    seek(seconds: number): void {
        this.positionSec = this.clamp(Number.isFinite(seconds) ? seconds : 0);
        this.anchorMs = performance.now();
        this.placed = false;
        if (!this.sourceId) return;
        this.postSeek();
    }

    /** volume is a linear gain 0..1, pan is -1..1. */
    update(change: { volume?: number; pan?: number; rate?: number }): void {
        if (change.rate !== undefined) {
            this.positionSec = this.position;
            this.rate = change.rate;
        }
        if (change.volume !== undefined) this.volume = change.volume;
        if (change.pan !== undefined) this.pan = change.pan;
        if (!this.sourceId) return;
        this.post("audio_update", { id: this.sourceId, volume: this.volume, pan: this.pan, playbackRate: this.rate });
    }

    handleStarted(id: number): boolean {
        if (!this.owns(id)) return false;
        this.anchorMs = performance.now();
        if (this.seekOnStart) this.postSeek();
        return true;
    }

    /** True when the request is over; a loop the host cannot run by itself restarts here instead. */
    handleEnded(id: number): boolean {
        if (!this.owns(id)) return false;
        const { loopFrom } = this.options;
        if (loopFrom !== undefined) {
            this.positionSec = loopFrom;
            this.start();
            return false;
        }
        this.positionSec = this.limit || this.position;
        this.sourceId = 0;
        this.running = false;
        return true;
    }

    handleError(id: number): boolean {
        if (!this.owns(id)) return false;
        this.sourceId = 0;
        this.running = false;
        return true;
    }

    /** The first report counts in any case: the host may not have reached the place it was to start at. */
    handlePosition(id: number, frames: number): boolean {
        if (!this.owns(id)) return false;
        const reported = this.clamp(frames / this.sampleRate);
        if (!this.placed || Math.abs(reported - this.position) > POSITION_TOLERANCE_SEC) {
            this.positionSec = reported;
            this.anchorMs = performance.now();
        }
        this.placed = true;
        return true;
    }

    private owns(id: number): boolean {
        return this.sourceId !== 0 && id === this.sourceId;
    }

    /** Where the running request ends, in seconds; 0 when unknown. */
    private get limit(): number {
        return this.options.end || this.duration;
    }

    private clamp(seconds: number): number {
        if (!Number.isFinite(seconds) || seconds < 0) return 0;
        const { loopFrom } = this.options;
        const limit = this.sourceId ? this.limit : this.duration;
        if (limit <= 0 || seconds <= limit) return seconds;
        if (!this.sourceId || loopFrom === undefined || loopFrom >= limit) return limit;
        return loopFrom + ((seconds - loopFrom) % (limit - loopFrom));
    }

    private start(): void {
        const { stream = false, end, loopFrom, handOver } = this.options;
        // The guest can play the same file again, so the buffer that gets transferred is a copy.
        const data = handOver ? this.bytes! : this.bytes!.slice();
        if (handOver) this.bytes = null;
        // The host's own endless loop always restarts at 0 and ignores an end offset.
        const hostLoops = loopFrom === 0 && !end;
        this.sourceId = EncodedAudioSession.nextSourceId++;
        this.running = true;
        this.placed = false;
        this.anchorMs = performance.now();
        this.seekOnStart = !stream && this.positionSec > 0;
        playHostEncoded({
            id: this.sourceId,
            data,
            mimeType: this.mimeType || "application/octet-stream",
            playbackRate: this.rate,
            stream,
            startOffsetMs: stream ? this.positionSec * 1000 : undefined,
            endOffsetMs: end ? end * 1000 : undefined,
            // handlePosition divides by sampleRate, so the host must count in that rate;
            // undeclared it counts in the device's instead.
            positionRateHz: this.sampleRate,
            volume: this.volume,
            pan: this.pan,
            loopCount: hostLoops ? 0 : 1,
            origin: this.origin,
        });
    }

    private postSeek(): void {
        this.seekOnStart = false;
        this.post("audio_seek", { id: this.sourceId, timeMs: Math.floor(this.positionSec * 1000) });
    }

    private post(type: string, payload: Record<string, unknown>): void {
        self.postMessage({ type, payload });
    }
}
