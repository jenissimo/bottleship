/**
 * A finished picture comes back in a message to the worker that also runs the guest, and that worker
 * reads its messages only between two slices. So the render worker rings: it counts the picture and
 * makes the guest's CPU look up, by the same word a second guest processor uses for a request.
 */

import { DUE } from "../../wwt/processors/protocol";

/** What the render worker needs to ring. `preemptAt` is a byte address in `memory`. */
export interface PictureBellLine {
    finished: SharedArrayBuffer;
    memory: SharedArrayBuffer;
    preemptAt: number;
}

/** What the message with a picture says about it. The numbers go on from one bell to the next. */
export interface FinishedPicture {
    number: number;
    finishedAt: number;
}

/** The guest's side. A picture ends at most one slice early, and none once its message was read. */
export class PictureBell {
    readonly line: PictureBellLine;
    private readonly finished = new Int32Array(new SharedArrayBuffer(4));
    private heard = 0;

    constructor(memory: SharedArrayBuffer, preemptAt: number) {
        this.line = { finished: this.finished.buffer as SharedArrayBuffer, memory, preemptAt };
    }

    get rung(): boolean { return ((Atomics.load(this.finished, 0) - this.heard) | 0) > 0; }

    /** The pictures up to this one end no slice any more. Its message can be read before it rings. */
    hear(picture = Atomics.load(this.finished, 0)): void {
        if (((picture - this.heard) | 0) > 0) this.heard = picture;
    }
}

/** The render worker's side. Rings after the message with the picture is on its way. */
export class PictureBellRope {
    private readonly finished: Int32Array;
    private readonly words: Int32Array;
    private readonly preemptAt: number;

    constructor(line: PictureBellLine) {
        this.finished = new Int32Array(line.finished);
        this.words = new Int32Array(line.memory);
        this.preemptAt = line.preemptAt >>> 2;
    }

    ring(picture: number): void {
        Atomics.store(this.finished, 0, picture);
        Atomics.store(this.words, this.preemptAt, DUE);
    }
}

/** Comparable between workers. */
export const sharedNow = (): number => performance.timeOrigin + performance.now();

const WAITS = 1024;

/** How long the last finished pictures waited until this worker took them. */
export class PictureWaits {
    private readonly waits = new Float32Array(WAITS);
    private count = 0;

    note(finishedAt: number): void { this.waits[this.count++ % WAITS] = sharedNow() - finishedAt; }

    summary(reset: boolean): { count: number; p50: number | null; p90: number | null; max: number | null } {
        const { count } = this, sorted = this.waits.slice(0, Math.min(count, WAITS)).sort();
        const at = (share: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]! : null;
        if (reset) this.count = 0;
        return { count, p50: at(0.5), p90: at(0.9), max: at(1) };
    }
}
