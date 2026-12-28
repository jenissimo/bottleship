/**
 * The voices of an XAudio2 engine and what the shared mixer has to do for them.
 *
 * XAudio2 mixes in a graph: sources go into submixes, submixes into others or into the mastering voice, each step with a
 * volume, a gain for every channel and a matrix. All of that is multiplication, so each source voice is one ring of the
 * shared mixer with the product of its ways to the two speakers as its matrix, and no submix is ever made. A filter is
 * linear too and may stand at the source instead; the mixer has one for each ring, so of several on a way the first counts.
 */

import {
    CTRL_BITS_PER_SAMPLE, CTRL_BLOCK_ALIGN, CTRL_BLOCK_BYTES, CTRL_BUFFER_BYTES, CTRL_FREQUENCY, CTRL_PLAY_CURSOR, CTRL_SAMPLE_RATE, CTRL_STATE,
    CTRL_WRITE_CURSOR, FILTER_LOW_PASS, MATRIX_CHANNELS, STATE_PLAYING, getCtrl, readSampleFloat, setCtrl, setRingFilter, setRingMatrix, type RingFilter,
} from "../../../../audio/audio-ring-buffer";
import { Logger, LogCategory } from "../../logger";
import { SoundQueue } from "../sound-queue";
import { defaultMatrix } from "./default-matrices";
import type { SourceBuffer, SourceFormat } from "./source-data";

const SPEAKERS = 2;
export const VOICE_NOPITCH = 0x2, VOICE_NOSRC = 0x4, VOICE_USEFILTER = 0x8;
/** The time between two processing passes of XAudio2. */
export const PASS_MS = 10;
const MIN_RATIO = 1 / 1024;

export type VoiceFilter = Pick<RingFilter, "type" | "frequency" | "damping">;
const openFilter = (): VoiceFilter => ({ type: FILTER_LOW_PASS, frequency: 1, damping: 1 });
/** With these values the filter only delays by one frame: XAudio2 documents them as "no filter". */
const isOpen = (f: VoiceFilter): boolean => f.type === FILTER_LOW_PASS && f.frequency >= 1 && f.damping === 1;

export class Send {
    /** [channel of the destination * channels of the source + channel of the source] */
    readonly matrix: Float32Array;
    /** What GetOutputMatrix answers: the last matrix that was set, also one that still waits for CommitChanges. */
    readonly askedMatrix: Float32Array;
    readonly filter: VoiceFilter | null;
    constructor(from: Voice, readonly to: Voice, usesFilter: boolean) {
        this.matrix = defaultMatrix(from.channels, to.channels);
        this.askedMatrix = this.matrix.slice();
        this.filter = usesFilter ? openFilter() : null;
    }
}

export class Voice {
    volume = 1;
    readonly channelVolumes: Float32Array;
    /** What the getters answer: the last values that were set, also those that still wait for CommitChanges. */
    askedVolume = 1;
    readonly askedChannelVolumes: Float32Array;
    readonly filter: VoiceFilter | null;
    sends: Send[] = [];
    /** What a frame gives to the speakers, [channel * SPEAKERS + speaker]. */
    readonly gains: Float64Array;

    constructor(readonly kind: "source" | "submix" | "master", readonly channels: number, public rate: number, readonly flags: number, readonly stage = 0) {
        this.channelVolumes = new Float32Array(channels).fill(1);
        this.askedChannelVolumes = this.channelVolumes.slice();
        this.gains = new Float64Array(channels * SPEAKERS);
        this.filter = flags & VOICE_USEFILTER ? openFilter() : null;
    }

    /** From the gains of the voices it sends to, which have to be up to date. */
    updateGains(): void {
        const { gains, channels } = this;
        gains.fill(0);
        if (this.kind === "master") {
            const matrix = defaultMatrix(channels, SPEAKERS);
            for (let c = 0; c < channels; c++) for (let s = 0; s < SPEAKERS; s++) gains[c * SPEAKERS + s] = matrix[s * channels + c]!;
        }
        for (const { to, matrix } of this.sends) {
            for (let d = 0; d < to.channels; d++) for (let c = 0; c < channels; c++) {
                const gain = matrix[d * channels + c]!;
                if (gain !== 0) for (let s = 0; s < SPEAKERS; s++) gains[c * SPEAKERS + s]! += gain * to.gains[d * SPEAKERS + s]!;
            }
        }
        for (let i = 0; i < gains.length; i++) {
            const gain = gains[i]! * this.volume * this.channelVolumes[i >> 1]!;
            // One NaN in the mix would silence everything after it.
            gains[i] = Number.isFinite(gain) ? gain : 0;
        }
    }
}

export class SourceVoice extends Voice {
    readonly queue: SoundQueue<SourceBuffer>;
    started = false;
    /** The queue's count of frames when the last stream ended: SamplesPlayed starts again there. */
    streamStart = 0;
    private ratio = 1;

    constructor(
        readonly format: SourceFormat, flags: number, readonly maxRatio: number, ringId: number,
        events: { started(b: SourceBuffer): void; looped(b: SourceBuffer): void; ended(b: SourceBuffer): void },
    ) {
        super("source", format.channels, format.rate, flags);
        this.queue = new SoundQueue<SourceBuffer>(ringId, format.ring, { api: "XAudio2" }, {
            started: events.started, looped: events.looped,
            ended: (buffer, framesPlayed) => {
                if (buffer.endOfStream && !this.flushing) this.streamStart = framesPlayed;
                events.ended(buffer);
            },
        });
        this.setRatio(1);
    }

    flushing = false;
    get samplesPlayed(): number { return this.queue.framesPlayed - this.streamStart; }
    get frequencyRatio(): number { return this.ratio; }

    /** Nothing changes for a voice without pitch or without rate conversion. */
    setRatio(ratio: number): void {
        if (!(this.flags & (VOICE_NOPITCH | VOICE_NOSRC)) && !Number.isNaN(ratio)) this.ratio = Math.min(this.maxRatio, Math.max(MIN_RATIO, ratio));
        setCtrl(this.queue.ring, CTRL_FREQUENCY, Math.max(1, Math.round(this.rate * this.ratio)));
    }

    setRate(rate: number): void {
        this.rate = rate;
        setCtrl(this.queue.ring, CTRL_SAMPLE_RATE, rate);
        this.setRatio(this.ratio);
    }

    flush(keepFirst: boolean): void {
        this.flushing = true;
        this.queue.flush(keepFirst);
        this.flushing = false;
    }

    /** Bytes that a pass takes and the queue does not have. */
    get bytesRequired(): number {
        const pass = Math.ceil(this.rate * this.ratio * PASS_MS / 1000), have = this.queue.framesToCome;
        return Math.ceil(Math.max(0, pass - have) / this.format.framesPerBlock) * this.format.blockAlign;
    }
}

/** What a frame of `from` gives to each channel that goes into `to`, [channel of `from` * channels of `to` + channel of `to`]. */
function gainsInto(from: Voice, to: Voice, depth = 0): Float64Array {
    const gains = new Float64Array(from.channels * to.channels);
    if (from === to) {
        for (let c = 0; c < from.channels; c++) gains[c * to.channels + c] = 1;
        return gains;
    }
    if (depth > 32) return gains;
    for (const send of from.sends) {
        const rest = gainsInto(send.to, to, depth + 1);
        for (let c = 0; c < from.channels; c++) for (let d = 0; d < send.to.channels; d++) {
            const gain = send.matrix[d * from.channels + c]! * from.volume * from.channelVolumes[c]!;
            // The volume of a submix on the way counts, that of `to` stands behind its input.
            for (let o = 0; gain !== 0 && o < to.channels; o++) gains[c * to.channels + o]! += gain * rest[d * to.channels + o]!;
        }
    }
    return gains;
}

export class VoiceGraph {
    readonly voices = new Set<Voice>();
    /** What waits for CommitChanges. */
    private deferred: { voice: Voice; set: number; run: () => void }[] = [];
    private running = true;
    private warned = false;

    get isRunning(): boolean { return this.running; }
    get master(): Voice | null { return this.first("master"); }

    private first(kind: Voice["kind"]): Voice | null {
        for (const voice of this.voices) if (voice.kind === kind) return voice;
        return null;
    }

    *sources(): Generator<SourceVoice> {
        for (const voice of this.voices) if (voice instanceof SourceVoice) yield voice;
    }

    /** `sends` null: to the mastering voice. */
    add(voice: Voice, sends: { to: Voice; usesFilter: boolean }[] | null): void {
        this.voices.add(voice);
        if (voice.kind === "master") this.update(voice);
        else this.connect(voice, sends);
    }

    connect(voice: Voice, sends: { to: Voice; usesFilter: boolean }[] | null): void {
        const to = sends ?? (this.master ? [{ to: this.master, usesFilter: false }] : []);
        voice.sends = to.map(send => new Send(voice, send.to, send.usesFilter));
        this.update(voice);
    }

    remove(voice: Voice): void {
        this.voices.delete(voice);
        this.deferred = this.deferred.filter(change => change.voice !== voice);
        if (voice instanceof SourceVoice) voice.queue.dispose();
        else for (const other of this.voices) if (other.sends.some(send => send.to === voice)) {
            other.sends = other.sends.filter(send => send.to !== voice);
            this.update(other);
        }
    }

    /** A volume, a matrix, a filter or a way of `voice` has changed. */
    update(voice: Voice): void {
        if (voice instanceof SourceVoice) {
            this.updateSource(voice);
            return;
        }
        // Everything may lead through it. A voice sends to later stages only.
        this.master?.updateGains();
        for (const submix of [...this.voices].filter(v => v.kind === "submix").sort((a, b) => b.stage - a.stage)) submix.updateGains();
        for (const source of this.sources()) this.updateSource(source);
    }

    private updateSource(voice: SourceVoice): void {
        voice.updateGains();
        const { ring } = voice.queue;
        setRingMatrix(ring, voice.gains.length > MATRIX_CHANNELS * SPEAKERS ? voice.gains.subarray(0, MATRIX_CHANNELS * SPEAKERS) : voice.gains);
        setRingFilter(ring, this.filterOf(voice));
    }

    private filterOf(source: SourceVoice): RingFilter | null {
        let found: RingFilter | null = null;
        const use = (filter: VoiceFilter | null, rate: number): void => {
            if (!filter || isOpen(filter)) return;
            if (!found) found = { ...filter, rate };
            else if (!this.warned) {
                this.warned = true;
                Logger.warn(LogCategory.SYSTEM, "xaudio2: more than one filter on the way of a sound; only the first is heard");
            }
        };
        // XAudio2 filters what leaves the rate converter, at the rate of the next voice.
        let voice: Voice = source;
        for (let steps = 0; steps < 32 && voice.sends.length > 0; steps++) {
            const [send] = voice.sends;
            use(voice.filter, send!.to.rate);
            if (voice.sends.length > 1) break;
            use(send!.filter, send!.to.rate);
            voice = send!.to;
        }
        if (voice.kind === "master") use(voice.filter, voice.rate);
        return found;
    }

    /** Changes `voice` at once (`set` 0) or with CommitChanges(set). */
    change(voice: Voice, set: number, run: () => void): void {
        if (set) this.deferred.push({ voice, set, run });
        else run();
    }

    /** `set` 0 is all of them. */
    commit(set: number): void {
        const due = this.deferred.filter(change => !set || change.set === set);
        this.deferred = this.deferred.filter(change => set && change.set !== set);
        for (const change of due) change.run();
    }

    start(voice: SourceVoice): void {
        voice.started = true;
        if (this.running) voice.queue.start();
    }

    stop(voice: SourceVoice): void {
        voice.started = false;
        voice.queue.stop();
    }

    setRunning(running: boolean): void {
        if (running === this.running) return;
        this.running = running;
        for (const voice of this.sources()) if (voice.started) running ? voice.queue.start() : voice.queue.stop();
    }

    dispose(): void {
        for (const voice of this.sources()) voice.queue.dispose();
        this.voices.clear();
        this.deferred.length = 0;
    }

    /** Peak and root mean square of what goes into `voice` now, by channel, over one pass at `rate`. */
    levels(voice: Voice, peaks: Float32Array, rms: Float32Array, rate: number): void {
        const frames = Math.round(rate * PASS_MS / 1000), mix = Array.from({ length: voice.channels }, () => new Float64Array(frames));
        for (const source of this.sources()) {
            const { ring } = source.queue;
            if (getCtrl(ring, CTRL_STATE) !== STATE_PLAYING) continue;
            const gains = gainsInto(source, voice), align = getCtrl(ring, CTRL_BLOCK_ALIGN), bits = getCtrl(ring, CTRL_BITS_PER_SAMPLE), size = Math.floor(getCtrl(ring, CTRL_BUFFER_BYTES) / align);
            const at = getCtrl(ring, CTRL_PLAY_CURSOR) / align, have = (getCtrl(ring, CTRL_WRITE_CURSOR) / align - at + size) % size, step = getCtrl(ring, CTRL_FREQUENCY) / rate;
            const data = new DataView(ring);
            for (let i = 0; i < frames && Math.floor(i * step) < have; i++) for (let c = 0; c < source.channels; c++) {
                const sample = readSampleFloat(data, CTRL_BLOCK_BYTES + (at + Math.floor(i * step)) % size * align + c * (bits >> 3), bits);
                for (let d = 0; d < voice.channels; d++) mix[d]![i]! += sample * gains[c * voice.channels + d]!;
            }
        }
        mix.forEach((samples, d) => {
            peaks[d] = samples.reduce((peak, s) => Math.max(peak, Math.abs(s)), 0);
            rms[d] = Math.sqrt(samples.reduce((sum, s) => sum + s * s, 0) / frames);
        });
    }
}