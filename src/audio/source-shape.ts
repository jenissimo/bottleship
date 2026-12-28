/**
 * What a ring source can ask for on top of its volume and pan: a gain for every pair of source channel and speaker
 * (FLAG_MATRIX), and one filter (FLAG_FILTER).
 *
 * The mixer resamples such a source into buffers of its own, one for each source channel, and mixSource() brings them to
 * the speakers. Imported by the AudioWorklet: no allocation after the state is made, and no DOM or worker API.
 */

import {
    CTRL_FILTER_DAMPING, CTRL_FILTER_FREQUENCY, CTRL_FILTER_RATE, CTRL_FILTER_TYPE, CTRL_MATRIX, FILTER_BAND_PASS, FILTER_HIGH_PASS, FILTER_LOW_PASS,
    FLAG_FILTER, FLAG_MATRIX, MATRIX_CHANNELS, i32ToFloat,
} from "./audio-ring-buffer";

const SPEAKERS = 2, GAINS = MATRIX_CHANNELS * SPEAKERS;

export interface SourceShape {
    /** The gains at the end of the last block, [channel * 2 + speaker]. */
    gains: Float64Array;
    next: Float64Array;
    /** The filter's memory, by channel. */
    low: Float64Array;
    band: Float64Array;
    /** False until the first block of a start, which begins with its gains instead of moving there. */
    playing: boolean;
}

export function makeSourceShape(): SourceShape {
    return {
        gains: new Float64Array(GAINS), next: new Float64Array(GAINS),
        low: new Float64Array(MATRIX_CHANNELS), band: new Float64Array(MATRIX_CHANNELS), playing: false,
    };
}

const within = (value: number, most: number): number => Math.min(most, Math.max(0, value));

/**
 * The digital state variable filter of XAudio2, which there as here comes after the resampler: frequency is
 * 2 sin(pi * cutoff / rate), damping is 1 / Q. Outside of their documented ranges it would swing without end.
 */
function filter(ctrl: Int32Array, shape: SourceShape, input: readonly Float32Array[], channels: number, frames: number, mixRate: number): void {
    const type = Atomics.load(ctrl, CTRL_FILTER_TYPE), rate = Atomics.load(ctrl, CTRL_FILTER_RATE);
    let frequency = within(i32ToFloat(Atomics.load(ctrl, CTRL_FILTER_FREQUENCY)), 1);
    if (rate !== mixRate) frequency = within(2 * Math.sin(Math.asin(frequency / 2) * rate / mixRate), 1);
    const damping = within(i32ToFloat(Atomics.load(ctrl, CTRL_FILTER_DAMPING)), 1.5);
    for (let c = 0; c < channels; c++) {
        const samples = input[c]!;
        let low = shape.low[c]!, band = shape.band[c]!;
        for (let i = 0; i < frames; i++) {
            low += frequency * band;
            const high = samples[i]! - low - damping * band;
            band += frequency * high;
            samples[i] = type === FILTER_LOW_PASS ? low : type === FILTER_BAND_PASS ? band : type === FILTER_HIGH_PASS ? high : high + low;
        }
        // A tail that fades for ever ends in denormal numbers, which are slow.
        shape.low[c] = Math.abs(low) < 1e-15 ? 0 : low;
        shape.band[c] = Math.abs(band) < 1e-15 ? 0 : band;
    }
}

/**
 * Adds `frames` frames of `input` to the output and returns the peak of what was added. A gain moves to its new value
 * over the block, so that a program can change it while the source plays without a click.
 */
export function mixSource(
    ctrl: Int32Array, flags: number, shape: SourceShape, input: readonly Float32Array[], channels: number,
    left: number, right: number, output: readonly Float32Array[], frames: number, mixRate: number,
): number {
    if (flags & FLAG_FILTER) filter(ctrl, shape, input, channels, frames, mixRate);

    const { gains, next } = shape;
    for (let c = 0; c < channels; c++) {
        const l = c * SPEAKERS, r = l + 1;
        if (flags & FLAG_MATRIX) {
            next[l] = i32ToFloat(Atomics.load(ctrl, CTRL_MATRIX + l)) * left;
            next[r] = i32ToFloat(Atomics.load(ctrl, CTRL_MATRIX + r)) * right;
        } else {
            next[l] = c === 0 ? left : 0;
            next[r] = c === 1 || channels === 1 ? right : 0;
        }
        if (output.length === 1) next[l] = (next[l]! + next[r]!) / 2;
    }
    if (!shape.playing) gains.set(next);
    shape.playing = true;

    let peak = 0;
    for (let speaker = 0; speaker < Math.min(SPEAKERS, output.length); speaker++) {
        const out = output[speaker]!;
        for (let i = 0; i < frames; i++) {
            const t = (i + 1) / frames;
            let sum = 0;
            for (let c = 0, g = speaker; c < channels; c++, g += SPEAKERS) sum += input[c]![i]! * (gains[g]! + (next[g]! - gains[g]!) * t);
            out[i]! += sum;
            const level = sum < 0 ? -sum : sum;
            if (level > peak) peak = level;
        }
    }
    gains.set(next);
    return peak;
}