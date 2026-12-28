import {
    CTRL_DATA_LENGTH, CTRL_FLAGS, CTRL_LOOP_MODE, CTRL_PLAY_CURSOR, CTRL_RESERVED, CTRL_STATE,
    CTRL_STOP_REQUESTED, FLAG_HOST_HOLD, STATE_PLAYING, STATE_STOPPED, STATS_PROC, getCtrl, setCtrl,
} from "../../../audio/audio-ring-buffer";

/** The worklet processes a block every few milliseconds; this long without one means the output is off. */
export const OUTPUT_STALL_MS = 500;

export type StalledBuffer = {
    isPlaying: boolean;
    sab: SharedArrayBuffer | null;
    bytes: number;
    frequency: number;
    format: { sampleRate: number; blockAlign: number };
};

/** Lets play cursors advance while the host's sound output (a suspended AudioContext) runs no worklet. */
export class StalledOutput {
    private blocks = -1;
    private seenAt = 0;
    private movedAt = 0;
    private advancedAt = 0;
    private stalled = false;
    private readonly fraction = new WeakMap<object, number>();

    /** Milliseconds the buffers have to be moved on by, 0 while the output runs. */
    elapsed(stats: SharedArrayBuffer, now: number): number {
        const blocks = Atomics.load(new Int32Array(stats), STATS_PROC);
        // The guest was paused, and the output with it: that time is no evidence of a stall.
        const paused = now - this.seenAt >= OUTPUT_STALL_MS;
        this.seenAt = now;
        if (blocks !== this.blocks || paused) {
            this.blocks = blocks;
            this.movedAt = now;
            this.stalled = false;
            return 0;
        }
        if (!this.stalled) {
            if (now - this.movedAt < OUTPUT_STALL_MS) return 0;
            this.stalled = true;
            this.advancedAt = now;
            return 0;
        }
        const elapsed = Math.max(0, now - this.advancedAt);
        this.advancedAt = now;
        return elapsed;
    }

    advance(buffer: StalledBuffer, elapsed: number): void {
        const sab = buffer.sab;
        if (!buffer.isPlaying || !sab || buffer.bytes <= 0) return;
        if (getCtrl(sab, CTRL_STATE) !== STATE_PLAYING || getCtrl(sab, CTRL_STOP_REQUESTED) !== 0) return;
        if (getCtrl(sab, CTRL_FLAGS) & FLAG_HOST_HOLD) return;
        const align = Math.max(1, buffer.format.blockAlign);
        const total = Math.floor((getCtrl(sab, CTRL_DATA_LENGTH) || buffer.bytes) / align);
        if (total <= 0) return;
        const hz = buffer.frequency > 0 ? buffer.frequency : buffer.format.sampleRate;
        const exact = elapsed * hz / 1000 + (this.fraction.get(buffer) ?? 0);
        const frames = Math.floor(exact);
        this.fraction.set(buffer, exact - frames);
        if (frames === 0) return;
        const next = Math.floor(getCtrl(sab, CTRL_PLAY_CURSOR) / align) + frames;
        if (next >= total && getCtrl(sab, CTRL_LOOP_MODE) !== -1) {
            setCtrl(sab, CTRL_PLAY_CURSOR, 0);
            setCtrl(sab, CTRL_RESERVED, 1);
            setCtrl(sab, CTRL_STATE, STATE_STOPPED);
            return;
        }
        setCtrl(sab, CTRL_PLAY_CURSOR, (next % total) * align);
        setCtrl(sab, CTRL_RESERVED, 1);
    }
}
