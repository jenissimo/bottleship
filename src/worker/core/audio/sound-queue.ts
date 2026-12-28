/**
 * A queue of sounds that play one after another, without a gap, through one ring of the shared mixer.
 *
 * As an audio device does, it takes sound in a little before it is heard: the head goes ahead of the mixer's position by
 * LEAD_SECONDS, and starts, jumps back in a loop, ends and framesPlayed are those of the head. So a program that answers
 * the end of a sound with the next one is in time, and a stop, a flush or the end of a loop takes effect at the head
 * without touching what the mixer may be reading. What is written after the head can be taken back at any time.
 *
 * The owner calls pump() while something plays. The state of a queue (sounds, runs, positions, the ring) belongs to its
 * owner in a savestate as well: the owner captures it or refuses.
 */

import {
    createAudioRingBuffer, getCtrl, setCtrl, CTRL_BLOCK_BYTES, CTRL_DATA_LENGTH, CTRL_FLAGS, CTRL_FREQUENCY, CTRL_PLAY_CURSOR,
    CTRL_RESERVED, CTRL_STATE, CTRL_WRITE_CURSOR, FLAG_CIRCULAR, FLAG_STREAMING, MIX_HISTORY_FRAMES, STATE_PAUSED, STATE_PLAYING,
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
    /** `framesPlayed` is the count at that moment. A flushed sound ends as well. */
    ended?(sound: S, framesPlayed: number): void;
}

interface Entry<S> { sound: S; loops: number }

/** An unbroken run through a sound: the ring frames [from, to) hold its frames from `frame` on. */
interface Run<S> {
    entry: Entry<S>;
    from: number;
    to: number;
    frame: number;
    /** Repeats that are left after this run. */
    loops: number;
    /** The rest of it follows in the next run, at another place of the ring. */
    cut: boolean;
}

/** How far the head goes ahead of the mixer. A device may ask for several blocks of 128 frames at once. */
export const LEAD_SECONDS = 0.03;
/** Part of what is written ahead that may play before the queue writes again: a few larger copies instead of one in every pump. */
const REFILL_BELOW = 0.75;

/** Frames of the run that are not written yet. */
const missing = <S extends QueuedSound>(run: Run<S>): number =>
    run.cut ? 0 : (run.loops > 0 ? run.entry.sound.loopEnd : run.entry.sound.end) - run.frame - (run.to - run.from);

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
    /** Ring frames written so far, and those of them before the head. The ring place of frame n is n modulo the capacity. */
    private written = 0;
    private head = 0;
    /** Ring frames before the head that belong to no sound. */
    private skipped = 0;
    private running = false;
    private announced = false;
    /** Part of a frame that playUnheard() has left over. */
    private unheard = 0;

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
    get last(): S | undefined { return this.entries[this.entries.length - 1]?.sound; }

    /** Source frames that have played since the queue was made. */
    get framesPlayed(): number { return this.head - this.skipped; }

    /** What plays from here on if nothing else is submitted. */
    get framesToCome(): number {
        const [run] = this.runs, turns = (sound: S, loops: number): number => loops > 0 ? sound.end - sound.loopEnd + loops * (sound.loopEnd - sound.loopBegin) : 0;
        let frames = run ? run.to - this.head + missing(run) + turns(run.entry.sound, run.loops) : 0;
        for (const { sound, loops } of run ? this.entries.slice(1) : this.entries) frames += (loops > 0 ? sound.loopEnd : sound.end) - sound.begin + turns(sound, loops);
        return Math.max(0, frames);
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
        this.advance();
        this.takeBack();
        this.running = false;
        this.pump();
    }

    /** Reports what was played and writes what comes next. While there is nothing to play, the mixer passes the ring over. */
    pump(): void {
        this.advance();
        if (this.running && this.written - this.position() <= this.ahead * REFILL_BELOW) this.fill();
        this.announce();
        setCtrl(this.ring, CTRL_STATE, this.written > this.position() ? STATE_PLAYING : STATE_PAUSED);
    }

    /** While the host's sound output does not run: the mixer's position goes on by `ms` without it. Then call pump(). */
    playUnheard(ms: number): void {
        if (getCtrl(this.ring, CTRL_STATE) !== STATE_PLAYING) return;
        const exact = this.unheard + ms * getCtrl(this.ring, CTRL_FREQUENCY) / 1000, frames = Math.floor(exact);
        this.unheard = exact - frames;
        setCtrl(this.ring, CTRL_PLAY_CURSOR, Math.min(this.written, this.position() + frames) % this.capacity * this.frameBytes);
        setCtrl(this.ring, CTRL_RESERVED, 1);
    }

    /** Ends all sounds, or all but the first. */
    flush(keepFirst: boolean): void {
        this.advance();
        this.takeBack();
        const dropped = this.entries.splice(keepFirst ? 1 : 0);
        if (!keepFirst) {
            this.runs.length = 0;
            this.begun = 0;
            this.announced = false;
        }
        for (const entry of dropped) this.events.ended?.(entry.sound, this.framesPlayed);
        this.pump();
    }

    /** The first sound does not repeat again: it goes on from the pass it is in to its end. */
    exitLoop(): void {
        this.advance();
        this.takeBack();
        for (const run of this.runs) run.loops = 0;
        if (this.entries[0]) this.entries[0].loops = 0;
        this.pump();
    }

    dispose(): void {
        this.running = false;
        setCtrl(this.ring, CTRL_STATE, STATE_PAUSED);
        unregisterHostRing(this.id);
    }

    /** The mixer's place in what is written. `written` is the count that the ring held at the time. */
    private position(written = this.written): number {
        const play = Math.floor(getCtrl(this.ring, CTRL_PLAY_CURSOR) / this.frameBytes);
        return written - (written % this.capacity - play + this.capacity) % this.capacity;
    }

    private announce(): void {
        const run = this.runs[0];
        if (this.announced || !run || !(this.running || this.head > run.from)) return;
        this.announced = true;
        this.events.started?.(run.entry.sound);
    }

    private advance(): void {
        if (this.running) {
            const lead = Math.min(this.ahead >> 1, Math.ceil(getCtrl(this.ring, CTRL_FREQUENCY) * LEAD_SECONDS));
            this.head = Math.max(this.head, Math.min(this.written, this.position() + lead));
        }
        for (let run = this.runs[0]; run; run = this.runs[0]) {
            this.announce();
            // A run that jumps back stays until the next one is there, which takes the count of repeats from it.
            if (this.head < run.to || missing(run) > 0 || (run.loops > 0 && this.runs.length === 1)) return;
            this.runs.shift();
            if (run.cut) continue;
            if (run.loops > 0) this.events.looped?.(run.entry.sound);
            else {
                this.entries.shift();
                this.begun--;
                this.announced = false;
                this.events.ended?.(run.entry.sound, run.to - this.skipped);
            }
        }
    }

    /** The run to write to: the last one, its repeat, or the first run of the next sound. */
    private openRun(): Run<S> | null {
        const last = this.runs[this.runs.length - 1];
        if (last && missing(last) > 0) return last;
        const again = last && last.loops > 0 ? last : null, entry = again ? again.entry : this.entries[this.begun];
        if (!entry) return null;
        if (!again) this.begun++;
        const run: Run<S> = {
            entry, from: this.written, to: this.written,
            frame: again ? entry.sound.loopBegin : entry.sound.begin, loops: again ? again.loops - 1 : entry.loops, cut: false,
        };
        this.runs.push(run);
        return run;
    }

    private fill(): void {
        const limit = this.position() + this.ahead;
        while (this.written < limit) {
            const run = this.openRun();
            if (!run) break;
            const at = this.written % this.capacity, frames = Math.min(missing(run), limit - this.written, this.capacity - at);
            if (frames <= 0) continue;
            run.entry.sound.read(run.frame + run.to - run.from, frames, this.data.subarray(at * this.frameBytes, (at + frames) * this.frameBytes));
            this.written += frames;
            run.to = this.written;
        }
        this.publish();
    }

    /** Forgets everything written after the head. Call after advance(), which leaves the run at the head as the first. */
    private takeBack(): void {
        const before = this.written, run = this.runs[0];
        this.runs.length = this.begun = run ? 1 : 0;
        if (run) run.to = Math.min(run.to, this.head);
        this.written = this.head;
        this.publish();
        // A worker that stood still for longer than the lead: the mixer was past the head by then, and would play the whole
        // ring from there. It goes on from where it is.
        for (let late = this.position(before); late > this.written; late = this.position(before)) {
            this.skipped += late - this.written;
            this.written = this.head = late;
            this.publish();
        }
        if (!run || run.to === this.head) return;
        run.cut = true;
        this.runs.push({ entry: run.entry, from: this.head, to: this.head, frame: run.frame + run.to - run.from, loops: run.loops, cut: false });
    }

    private publish(): void {
        setCtrl(this.ring, CTRL_WRITE_CURSOR, this.written % this.capacity * this.frameBytes);
    }
}