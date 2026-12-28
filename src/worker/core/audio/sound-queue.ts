/**
 * A queue of sounds that play one after another, without a gap, through one ring of the shared mixer.
 *
 * It writes ahead of the mixer's play position, and reports by that position where a sound starts, where it jumps back in
 * a loop and where it ends. The owner calls pump() while something plays. What is written but not heard can be taken
 * back, so flush() and exitLoop() do not wait until the mixer has played it.
 */

import {
    createAudioRingBuffer, getCtrl, setCtrl, CTRL_BITS_PER_SAMPLE, CTRL_BLOCK_BYTES, CTRL_DATA_LENGTH, CTRL_FLAGS, CTRL_FREQUENCY, CTRL_PLAY_CURSOR,
    CTRL_STATE, CTRL_WRITE_CURSOR, FLAG_CIRCULAR, FLAG_STREAMING, MIX_HISTORY_FRAMES, STATE_PAUSED, STATE_PLAYING,
    type AudioRingFormat,
} from "../../../audio/audio-ring-buffer";
import { registerHostRing, unregisterHostRing, type SoundOrigin } from "./host-audio";

export interface QueuedSound {
    /** The source frames that play: [begin, end). */
    readonly begin: number;
    readonly end: number;
    /** How often [loopBegin, loopEnd) is repeated after its first pass; Infinity goes on until exitLoop(). */
    readonly loops: number;
    readonly loopBegin: number;
    readonly loopEnd: number;
    /** Writes the frames [frame, frame + frames) in the format of the ring. */
    read(frame: number, frames: number, out: Uint8Array): void;
}

/** Called from inside the queue's methods; a handler must not call the queue. */
export interface SoundQueueEvents<S> {
    started?(sound: S): void;
    looped?(sound: S): void;
    ended?(sound: S): void;
}

interface Entry<S> { sound: S; loops: number }

/** An unbroken run through a sound: the ring frames [from, to) hold its frames from `frame` on. */
interface Run<S> {
    /** null: silence in the place of a sound that was taken back. */
    entry: Entry<S> | null;
    from: number;
    to: number;
    frame: number;
    /** Repeats that are left after this run. */
    loops: number;
}

/** What the mixer may take before it sees a change: a device can ask for several blocks at once, a stopped ring gives one more. */
const RUNNING_MARGIN_SECONDS = 0.03, STOPPED_MARGIN_SECONDS = 128 / 44100;
/** Part of the lead that may play before it is written again: a few larger copies instead of one in every pump. */
const REFILL_BELOW = 0.75;

const lengthOf = <S extends QueuedSound>(run: Run<S>): number =>
    run.entry ? (run.loops > 0 ? run.entry.sound.loopEnd : run.entry.sound.end) - run.frame : run.to - run.from;
const isWhole = <S extends QueuedSound>(run: Run<S>): boolean => run.to - run.from >= lengthOf(run);

export class SoundQueue<S extends QueuedSound> {
    readonly ring: SharedArrayBuffer;
    private readonly data: Uint8Array;
    private readonly frameBytes: number;
    private readonly capacity: number;
    private readonly ahead: number;
    private readonly entries: Entry<S>[] = [];
    /** How many of the entries have a run. */
    private begun = 0;
    private readonly runs: Run<S>[] = [];
    /** Ring frames written so far. The ring place of frame n is n modulo the capacity. */
    private written = 0;
    private silence = 0;
    private running = false;
    private announced = false;

    constructor(readonly id: number, format: AudioRingFormat, origin: SoundOrigin, private readonly events: SoundQueueEvents<S> = {}, aheadMs = 400) {
        this.frameBytes = format.channels * (format.bitsPerSample >> 3);
        this.ahead = Math.max(1024, Math.ceil(format.sampleRate * aheadMs / 1000));
        // One frame stays free: equal cursors mean that everything is played, not that the ring is full.
        this.capacity = this.ahead + MIX_HISTORY_FRAMES + 1;
        this.ring = createAudioRingBuffer(this.capacity * this.frameBytes, format, true);
        this.data = new Uint8Array(this.ring, CTRL_BLOCK_BYTES);
        setCtrl(this.ring, CTRL_FLAGS, FLAG_CIRCULAR | FLAG_STREAMING);
        setCtrl(this.ring, CTRL_DATA_LENGTH, this.capacity * this.frameBytes);
        setCtrl(this.ring, CTRL_STATE, STATE_PAUSED);
        registerHostRing(id, this.ring, origin);
    }

    /** Sounds that have not ended. */
    get length(): number { return this.entries.length; }
    get first(): S | undefined { return this.entries[0]?.sound; }

    /** Source frames the mixer has played since the queue was made. */
    get framesPlayed(): number {
        const position = this.position();
        return position - this.silence - this.silenceIn(0, position);
    }

    submit(sound: S): void {
        this.entries.push({ sound, loops: sound.loopEnd > sound.loopBegin ? sound.loops : 0 });
        this.pump();
    }

    start(): void {
        this.running = true;
        this.pump();
    }

    /** Keeps the position: start() goes on from there. */
    stop(): void {
        this.running = false;
        this.pump();
    }

    /** Reports what was played and writes what comes next. While there is nothing to play, the mixer passes the ring over. */
    pump(): void {
        this.report();
        if (this.written - this.position() <= this.ahead * REFILL_BELOW) this.fill();
        this.announce();
        setCtrl(this.ring, CTRL_STATE, this.running && this.written > this.position() ? STATE_PLAYING : STATE_PAUSED);
    }

    /** Ends all sounds, or all but the first. */
    flush(keepFirst: boolean): void {
        this.report();
        const dropped = this.entries.splice(keepFirst ? 1 : 0), first = this.entries[0];
        let keep = 0;
        if (first) while (keep < this.runs.length && (this.runs[keep]!.entry === first || !this.runs[keep]!.entry)) keep++;
        else this.announced = false;
        this.takeBack(keep);
        for (const entry of dropped) this.events.ended?.(entry.sound);
        this.pump();
    }

    /** The first sound does not repeat again: after the pass that is heard now it goes on to its end. */
    exitLoop(): void {
        this.report();
        const entry = this.entries[0];
        if (!entry) return;
        entry.loops = 0;
        const safe = this.position() + this.margin();
        let last = -1;
        for (let i = 0; i < this.runs.length; i++) {
            if (this.runs[i]!.entry !== entry) continue;
            last = i;
            if (this.runs[i]!.to >= safe) break;
        }
        if (last >= 0 && this.runs[last]!.loops > 0) {
            this.takeBack(last + 1);
            this.runs[last]!.loops = 0;
        }
        this.pump();
    }

    dispose(): void {
        this.running = false;
        setCtrl(this.ring, CTRL_STATE, STATE_PAUSED);
        unregisterHostRing(this.id);
    }

    private position(): number {
        const play = Math.floor(getCtrl(this.ring, CTRL_PLAY_CURSOR) / this.frameBytes);
        return this.written - (this.written % this.capacity - play + this.capacity) % this.capacity;
    }

    /** Frames of silence before `position` in the runs from index `first` on. */
    private silenceIn(first: number, position: number): number {
        let frames = 0;
        for (let i = first; i < this.runs.length && this.runs[i]!.from < position; i++) {
            const run = this.runs[i]!;
            if (!run.entry) frames += Math.min(position, run.to) - run.from;
        }
        return frames;
    }

    private margin(): number {
        return Math.ceil(getCtrl(this.ring, CTRL_FREQUENCY) * (this.running ? RUNNING_MARGIN_SECONDS : STOPPED_MARGIN_SECONDS));
    }

    private announce(): void {
        const head = this.runs[0];
        if (this.announced || !head?.entry || !(this.running || this.position() > head.from)) return;
        this.announced = true;
        this.events.started?.(head.entry.sound);
    }

    private report(): void {
        const position = this.position();
        for (let run = this.runs[0]; run; run = this.runs[0]) {
            this.announce();
            // A run that jumps back stays until the next one is there, which takes the count of repeats from it.
            if (position < run.to || !isWhole(run) || (run.loops > 0 && this.runs.length === 1)) return;
            this.runs.shift();
            if (!run.entry) this.silence += run.to - run.from;
            else if (run.loops > 0) this.events.looped?.(run.entry.sound);
            else {
                this.entries.shift();
                this.begun--;
                this.announced = false;
                this.events.ended?.(run.entry.sound);
            }
        }
    }

    /** The run to write to: the last one, its repeat, or the first run of the next sound. */
    private openRun(): Run<S> | null {
        const last = this.runs[this.runs.length - 1];
        if (last && !isWhole(last)) return last;
        const again = last?.entry && last.loops > 0 ? last : null, entry = again ? again.entry : this.entries[this.begun];
        if (!entry) return null;
        if (!again) this.begun++;
        const run: Run<S> = {
            entry, from: this.written, to: this.written,
            frame: again ? entry.sound.loopBegin : entry.sound.begin, loops: again ? again.loops - 1 : entry.loops,
        };
        this.runs.push(run);
        return run;
    }

    private fill(): void {
        const limit = this.position() + this.ahead;
        while (this.written < limit) {
            const run = this.openRun();
            if (!run) break;
            const at = this.written % this.capacity, done = run.to - run.from;
            const frames = Math.min(lengthOf(run) - done, limit - this.written, this.capacity - at);
            if (frames <= 0) continue;
            run.entry!.sound.read(run.frame + done, frames, this.data.subarray(at * this.frameBytes, (at + frames) * this.frameBytes));
            this.written += frames;
            run.to = this.written;
        }
        this.publish();
    }

    /** Drops all runs but the first `keep`. What the mixer may be reading by now becomes silence instead. */
    private takeBack(keep: number): void {
        const position = this.position();
        this.silence += this.silenceIn(keep, position);
        this.runs.length = keep;
        this.begun = Math.min(this.begun, new Set(this.runs.map(run => run.entry).filter(entry => entry)).size);
        const end = keep ? this.runs[keep - 1]!.to : position;
        const safe = Math.min(this.written, position + this.margin());
        if (end < safe) {
            const quiet = getCtrl(this.ring, CTRL_BITS_PER_SAMPLE) === 8 ? 0x80 : 0;
            for (let frame = end; frame < safe; frame++) {
                const at = frame % this.capacity * this.frameBytes;
                this.data.fill(quiet, at, at + this.frameBytes);
            }
            this.runs.push({ entry: null, from: end, to: safe, frame: 0, loops: 0 });
        }
        this.written = Math.max(end, safe);
        this.publish();
    }

    private publish(): void {
        setCtrl(this.ring, CTRL_WRITE_CURSOR, this.written % this.capacity * this.frameBytes);
    }
}