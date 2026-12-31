/**
 * Unified Audio Ring Buffer — SharedArrayBuffer protocol for PCM audio.
 *
 * Layout: 64-byte control block (Int32Array-aligned for Atomics) + N bytes of raw PCM data.
 * Worker writes PCM samples and control params; AudioWorklet reads samples and advances cursors.
 *
 * This file is imported by both the worker thread and the AudioWorklet scope,
 * so it MUST NOT import any DOM/Node/worker-specific APIs.
 */

import { noteSharedBuffer } from "../utils/shared-buffer-census";

// ─── Control block field indices (Int32Array element offsets) ─────────────────

/** Byte offset of current playback position (worklet writes) */
export const CTRL_PLAY_CURSOR = 0;
/** Byte offset of write boundary. Non-streaming: worklet writes (look-ahead). Streaming: producer writes (data boundary). */
export const CTRL_WRITE_CURSOR = 1;
/** Total ring buffer data size in bytes */
export const CTRL_BUFFER_BYTES = 2;
/** Number of channels (1 or 2) */
export const CTRL_CHANNELS = 3;
/** Sample rate in Hz (e.g. 22050, 44100) */
export const CTRL_SAMPLE_RATE = 4;
/** Bits per sample: 8 (Uint8), 16 (Int16LE), or 32 (Float32LE) */
export const CTRL_BITS_PER_SAMPLE = 5;
/** Bytes per sample frame: channels * bitsPerSample / 8 */
export const CTRL_BLOCK_ALIGN = 6;
/** Playback state: 0=stopped, 1=playing, 2=paused */
export const CTRL_STATE = 7;
/** Loop mode: 0=once (play 1x), -1=loop forever, N>1=loop N times */
export const CTRL_LOOP_MODE = 8;
/** Volume in DirectSound centibels: -10000..0 (0=full volume) */
export const CTRL_VOLUME = 9;
/** Pan in DirectSound units: -10000..10000 */
export const CTRL_PAN = 10;
/** Playback frequency in Hz (e.g. 22050 for 1x at 22050Hz source) */
export const CTRL_FREQUENCY = 11;
/** Actual data length in bytes (≤ bufferBytes; used for linear/one-shot) */
export const CTRL_DATA_LENGTH = 12;
/** Worker sets 1 → worklet stops + resets cursor */
export const CTRL_STOP_REQUESTED = 13;
/** Bit 0: FLAG_CIRCULAR (dsound/waveOut/video), Bit 1: FLAG_STREAMING, Bit 2: FLAG_HOST_HOLD (dsound), Bit 3: FLAG_MATRIX, Bit 4: FLAG_FILTER */
export const CTRL_FLAGS = 14;
/** Position seek/reset: producer sets PLAY_CURSOR then stores 1 here → worklet syncs rb.position */
export const CTRL_RESERVED = 15;

// ─── 3D per-buffer control fields (slots 16-31) ─────────────────────────────

/** Source position X (float-as-i32 bit pattern) */
export const CTRL_3D_POS_X = 16;
/** Source position Y (float-as-i32 bit pattern) */
export const CTRL_3D_POS_Y = 17;
/** Source position Z (float-as-i32 bit pattern) */
export const CTRL_3D_POS_Z = 18;
/** Source velocity X (float-as-i32 bit pattern) */
export const CTRL_3D_VEL_X = 19;
/** Source velocity Y (float-as-i32 bit pattern) */
export const CTRL_3D_VEL_Y = 20;
/** Source velocity Z (float-as-i32 bit pattern) */
export const CTRL_3D_VEL_Z = 21;
/** Minimum distance (float-as-i32, default 1.0) */
export const CTRL_3D_MIN_DIST = 22;
/** Maximum distance (float-as-i32, default 1e9) */
export const CTRL_3D_MAX_DIST = 23;
/** 3D mode: 0=NORMAL, 1=HEAD_RELATIVE, 2=DISABLE */
export const CTRL_3D_MODE = 24;
/** Inner cone angle in degrees (default 360) */
export const CTRL_3D_CONE_INNER = 25;
/** Outer cone angle in degrees (default 360) */
export const CTRL_3D_CONE_OUTER = 26;
/** Cone orientation X (float-as-i32) */
export const CTRL_3D_CONE_ORI_X = 27;
/** Cone orientation Y (float-as-i32) */
export const CTRL_3D_CONE_ORI_Y = 28;
/** Cone orientation Z (float-as-i32, default 1.0) */
export const CTRL_3D_CONE_ORI_Z = 29;
/** Cone outside volume in centibels (default 0) */
export const CTRL_3D_CONE_OUTVOL = 30;
/** 3D flags: see FLAG3D_* */
export const CTRL_3D_FLAGS = 31;

// ─── OpenAL-shaped per-source fields (slots 32+) ────────────────────────────
// DirectSound3D carries rolloff on the LISTENER and has no per-source gain clamp;
// OpenAL carries both per SOURCE. A producer that never writes these keeps the
// DS3D reading of the same block (see FLAG3D_SOURCE_ROLLOFF).

/** Per-source rolloff factor (float-as-i32); honoured only with FLAG3D_SOURCE_ROLLOFF */
export const CTRL_3D_ROLLOFF = 32;
/** AL_MIN_GAIN — floor on the post-distance, post-cone gain (float-as-i32, default 0) */
export const CTRL_3D_MIN_GAIN = 33;
/** AL_MAX_GAIN — ceiling on the same (float-as-i32, default 1) */
export const CTRL_3D_MAX_GAIN = 34;

/** CTRL_3D_FLAGS bit 0: this source is spatialized at all */
export const FLAG3D_HAS_3D = 1;
/** CTRL_3D_FLAGS bit 1: use CTRL_3D_ROLLOFF instead of the listener's rolloff */
export const FLAG3D_SOURCE_ROLLOFF = 2;
/** Silent beyond the maximum distance, as Miles is. DirectSound3D only stops getting quieter there. */
export const FLAG3D_SILENT_PAST_MAX = 4;

/** Loop region start, in frames of the data (non-circular looping sources only) */
export const CTRL_LOOP_START_FRAME = 35;
/** Loop region end, in frames; 0 = the end of the data */
export const CTRL_LOOP_END_FRAME = 36;

// ─── Gain matrix and filter (slots 37-56), see setRingMatrix and setRingFilter ─

/** Source channels a matrix has gains for; the mixer leaves out the channels after them. */
export const MATRIX_CHANNELS = 8;
/** First of the MATRIX_CHANNELS x 2 gains, [channel * 2 + speaker] (float-as-i32); read with FLAG_MATRIX */
export const CTRL_MATRIX = 37;
/** One of FILTER_*; read with FLAG_FILTER, as the three after it */
export const CTRL_FILTER_TYPE = 53;
/** 2 sin(pi * cutoff / CTRL_FILTER_RATE), 0..1 (float-as-i32) */
export const CTRL_FILTER_FREQUENCY = 54;
/** 1 / Q, 0..1.5 (float-as-i32) */
export const CTRL_FILTER_DAMPING = 55;
/** Rate in Hz that the producer's filter would run at; the mixer has its own */
export const CTRL_FILTER_RATE = 56;

export const FILTER_LOW_PASS = 0;
export const FILTER_BAND_PASS = 1;
export const FILTER_HIGH_PASS = 2;
export const FILTER_NOTCH = 3;

/** Int32 entries in the control block */
export const CTRL_SLOTS = 64;
/** Size of control block in bytes (CTRL_SLOTS × 4) */
export const CTRL_BLOCK_BYTES = 256;

/** State constants */
export const STATE_STOPPED = 0;
export const STATE_PLAYING = 1;
export const STATE_PAUSED = 2;

/** Flags */
export const FLAG_CIRCULAR = 1;
/** The producer keeps CTRL_WRITE_CURSOR at the end of what it wrote. A source that plays a
 *  finite number of times waits there in silence; a looping one plays on (see FLAG_HOST_HOLD). */
export const FLAG_STREAMING = 2;
/** The producer is stopped by the host: a looping FLAG_STREAMING source waits there as well. */
export const FLAG_HOST_HOLD = 4;
/** The source has a gain for every pair of source channel and speaker; volume, pan and 3D still count on top. */
export const FLAG_MATRIX = 8;
export const FLAG_FILTER = 16;

/** Frames BEHIND its read head the ring mixer still reads: its band-limited interpolator's
 *  window (bottleship-audio-worklet.ts) spans this many frames either side of the head. A
 *  producer refilling what the head has passed must leave these alone, or the next render
 *  quantum interpolates across data from another lap. */
export const MIX_HISTORY_FRAMES = 8;

// ─── Listener SAB field indices (Int32Array element offsets) ─────────────────

export const LCTRL_POS_X = 0;
export const LCTRL_POS_Y = 1;
export const LCTRL_POS_Z = 2;
export const LCTRL_VEL_X = 3;
export const LCTRL_VEL_Y = 4;
export const LCTRL_VEL_Z = 5;
export const LCTRL_FRONT_X = 6;
export const LCTRL_FRONT_Y = 7;
export const LCTRL_FRONT_Z = 8;
export const LCTRL_TOP_X = 9;
export const LCTRL_TOP_Y = 10;
export const LCTRL_TOP_Z = 11;
export const LCTRL_DIST_FACTOR = 12;
export const LCTRL_ROLLOFF_FACTOR = 13;
export const LCTRL_DOPPLER_FACTOR = 14;
/** Master listener gain, AL_GAIN on the listener (float-as-i32, default 1) */
export const LCTRL_GAIN = 15;
/** Distance model — one of the DIST_* values in spatializer.ts (default 0) */
export const LCTRL_DISTANCE_MODEL = 16;
/** Speed of sound in m/s for the Doppler shift (float-as-i32, default 340) */
export const LCTRL_SPEED_OF_SOUND = 17;
/** Listener flags: see LFLAG_* */
export const LCTRL_FLAGS = 18;

/**
 * LCTRL_FLAGS bit 0: the orientation basis is LEFT-handed, so the listener's right is
 * cross(up, at) rather than cross(at, up).
 *
 * Clear is right-handed — OpenAL's basis, and the one the mixer has always used. A
 * left-handed producer (DirectSound3D, Miles) mixes as though its basis were
 * right-handed while this bit stays clear, which mirrors its stereo image; the field
 * exists so that is a stated choice rather than an accident of the formula.
 */
export const LFLAG_LEFT_HANDED = 1;

/** Int32 entries in the listener block */
export const LISTENER_SLOTS = 32;
/** Listener SAB size in bytes (LISTENER_SLOTS × 4) */
export const LISTENER_SAB_BYTES = 128;

// ─── Worklet signal-stats SAB field indices (Int32Array element offsets) ──────
// Single writer: the AudioWorklet (accumulates per 128-frame block, one
// Atomics.add/store per field per block). The worker only reads, except
// STATS_RESET which it sets to 1 to request a counter wipe.

/** process() invocations */
export const STATS_PROC = 0;
/** Output frames rendered (frames × process calls, not per channel) */
export const STATS_FRAMES = 1;
/** Gauge: ring-buffer sources in STATE_PLAYING during the last block */
export const STATS_ACTIVE_RING = 2;
/** Samples whose pre-limiter mixed |s| > 1.0 (would hard-clip) */
export const STATS_CLIP = 3;
/** Samples whose pre-limiter mixed |s| > limiter threshold (limiter engaged) */
export const STATS_LIMITED = 4;
/** Max pre-limiter |s| seen, stored as round(peak*1000), monotonic */
export const STATS_PEAK_MILLI = 5;
/** Sample-to-sample discontinuities: |s[n]−s[n−1]| > 0.5 (pre-limiter, per channel, cross-block) */
export const STATS_DISC = 6;
/** Max |s[n]−s[n−1]| seen, stored as round(jump*1000), monotonic */
export const STATS_MAX_JUMP_MILLI = 7;
/** Streaming source ran dry MID-block (started outputting, hit write cursor) */
export const STATS_UNDERRUN_MID = 8;
/** Streaming source starved for an entire block while STATE_PLAYING */
export const STATS_STARVED_BLOCKS = 9;
/** Gauge: legacy chunk-based sources active during the last block */
export const STATS_ACTIVE_LEGACY = 10;
/** Ring-buffer id whose contribution had the highest per-block peak (ring stage only) */
export const STATS_TOP_SOURCE_ID = 11;
/** That source's peak for the block, stored as round(peak*1000), monotonic (ring stage only) */
export const STATS_TOP_SOURCE_MILLI = 12;
/** Sum of every active source's per-block peak, round(sum*1000), monotonic (ring stage only) */
export const STATS_SUM_SOURCE_MILLI = 13;
/** Gauge: most sources audible (peak > 0.01) in any one block (ring stage only) */
export const STATS_MAX_CONCURRENT = 14;
/** Worker sets 1 → worklet zeroes all counters and clears the flag */
export const STATS_RESET = 15;

/** Stats SAB size in bytes (16 Int32 entries × 4 bytes) */
export const STATS_SAB_BYTES = 64;

// ─── Float ↔ Int32 bit-pattern helpers ──────────────────────────────────────

const _f32 = new Float32Array(1);
const _i32 = new Int32Array(_f32.buffer);

export function floatToI32(f: number): number {
    _f32[0] = f;
    return _i32[0];
}

export function i32ToFloat(i: number): number {
    _i32[0] = i;
    return _f32[0];
}

/**
 * Int32 view over a control block, cached per SAB.
 *
 * A fresh `new Int32Array(sab, …)` per field store is an allocation on what is now a
 * per-frame-per-voice path (an engine pushing AL_POSITION for every live source costs six
 * stores each), so the view is derived once and kept for the SAB's life. The map is weak,
 * so a retired ring's view goes with it.
 */
const ctrlViews = new WeakMap<SharedArrayBuffer, Int32Array>();

export function ctrlView(sab: SharedArrayBuffer): Int32Array {
    let v = ctrlViews.get(sab);
    if (!v) { v = new Int32Array(sab, 0, CTRL_SLOTS); ctrlViews.set(sab, v); }
    return v;
}

export function setCtrlFloat(sab: SharedArrayBuffer, field: number, value: number): void {
    _f32[0] = value;
    Atomics.store(ctrlView(sab), field, _i32[0]);
}

// ─── Listener SAB factory ───────────────────────────────────────────────────

export function createListenerSab(): SharedArrayBuffer {
    const sab = new SharedArrayBuffer(LISTENER_SAB_BYTES);
    const ctrl = new Int32Array(sab, 0, LISTENER_SLOTS);
    // Position (0,0,0)
    Atomics.store(ctrl, LCTRL_POS_X, floatToI32(0));
    Atomics.store(ctrl, LCTRL_POS_Y, floatToI32(0));
    Atomics.store(ctrl, LCTRL_POS_Z, floatToI32(0));
    // Velocity (0,0,0)
    Atomics.store(ctrl, LCTRL_VEL_X, floatToI32(0));
    Atomics.store(ctrl, LCTRL_VEL_Y, floatToI32(0));
    Atomics.store(ctrl, LCTRL_VEL_Z, floatToI32(0));
    // Front (0,0,1)
    Atomics.store(ctrl, LCTRL_FRONT_X, floatToI32(0));
    Atomics.store(ctrl, LCTRL_FRONT_Y, floatToI32(0));
    Atomics.store(ctrl, LCTRL_FRONT_Z, floatToI32(1));
    // Top (0,1,0)
    Atomics.store(ctrl, LCTRL_TOP_X, floatToI32(0));
    Atomics.store(ctrl, LCTRL_TOP_Y, floatToI32(1));
    Atomics.store(ctrl, LCTRL_TOP_Z, floatToI32(0));
    // Factors
    Atomics.store(ctrl, LCTRL_DIST_FACTOR, floatToI32(1));
    Atomics.store(ctrl, LCTRL_ROLLOFF_FACTOR, floatToI32(1));
    Atomics.store(ctrl, LCTRL_DOPPLER_FACTOR, floatToI32(1));
    Atomics.store(ctrl, LCTRL_GAIN, floatToI32(1));
    // Defaults are DirectSound3D's, so a producer that writes none of the newer
    // fields mixes exactly as it did before they existed.
    Atomics.store(ctrl, LCTRL_DISTANCE_MODEL, 0);
    Atomics.store(ctrl, LCTRL_SPEED_OF_SOUND, floatToI32(340));
    Atomics.store(ctrl, LCTRL_FLAGS, 0);
    return sab;
}

// ─── Stats SAB factory ──────────────────────────────────────────────────────

export function createStatsSab(): SharedArrayBuffer {
    // All-zero initial state is the correct initial state for every field.
    return new SharedArrayBuffer(STATS_SAB_BYTES);
}

/** The same layout, instantiated a second time for the MASTER stage (post-mix,
 *  where ring + encoded/media audio are actually summed — see the second
 *  processor in bottleship-audio-worklet.ts). Fields that only make sense
 *  per-ring (STATS_ACTIVE_RING, STATS_ACTIVE_LEGACY, STATS_TOP_SOURCE_*,
 *  STATS_UNDERRUN_MID, STATS_STARVED_BLOCKS) stay 0 there — the master
 *  processor has no notion of individual sources, only the final signal. */
export function createMasterStatsSab(): SharedArrayBuffer {
    return createStatsSab();
}

// ─── Audio format descriptor (passed to createAudioRingBuffer) ───────────────

export interface AudioRingFormat {
    channels: number;
    sampleRate: number;
    bitsPerSample: number;
}

// ─── Worker-side helpers ─────────────────────────────────────────────────────

/**
 * Allocate a SharedArrayBuffer and initialize the control block.
 */
export function createAudioRingBuffer(
    bufferBytes: number,
    format: AudioRingFormat,
    circular: boolean,
): SharedArrayBuffer {
    const sab = noteSharedBuffer("audio-ring", new SharedArrayBuffer(CTRL_BLOCK_BYTES + bufferBytes));
    const ctrl = new Int32Array(sab, 0, CTRL_SLOTS);
    const blockAlign = format.channels * (format.bitsPerSample >> 3);

    Atomics.store(ctrl, CTRL_PLAY_CURSOR, 0);
    Atomics.store(ctrl, CTRL_WRITE_CURSOR, 0);
    Atomics.store(ctrl, CTRL_BUFFER_BYTES, bufferBytes);
    Atomics.store(ctrl, CTRL_CHANNELS, format.channels);
    Atomics.store(ctrl, CTRL_SAMPLE_RATE, format.sampleRate);
    Atomics.store(ctrl, CTRL_BITS_PER_SAMPLE, format.bitsPerSample);
    Atomics.store(ctrl, CTRL_BLOCK_ALIGN, blockAlign);
    Atomics.store(ctrl, CTRL_STATE, STATE_STOPPED);
    Atomics.store(ctrl, CTRL_LOOP_MODE, 1); // play once
    Atomics.store(ctrl, CTRL_VOLUME, 0); // full volume (0 dB)
    Atomics.store(ctrl, CTRL_PAN, 0); // center
    Atomics.store(ctrl, CTRL_FREQUENCY, format.sampleRate);
    Atomics.store(ctrl, CTRL_DATA_LENGTH, 0);
    Atomics.store(ctrl, CTRL_STOP_REQUESTED, 0);
    Atomics.store(ctrl, CTRL_FLAGS, circular ? FLAG_CIRCULAR : 0);
    Atomics.store(ctrl, CTRL_RESERVED, 0);

    // 3D defaults (slots 16-31)
    Atomics.store(ctrl, CTRL_3D_POS_X, 0);
    Atomics.store(ctrl, CTRL_3D_POS_Y, 0);
    Atomics.store(ctrl, CTRL_3D_POS_Z, 0);
    Atomics.store(ctrl, CTRL_3D_VEL_X, 0);
    Atomics.store(ctrl, CTRL_3D_VEL_Y, 0);
    Atomics.store(ctrl, CTRL_3D_VEL_Z, 0);
    Atomics.store(ctrl, CTRL_3D_MIN_DIST, floatToI32(1.0));
    Atomics.store(ctrl, CTRL_3D_MAX_DIST, floatToI32(1e9));
    Atomics.store(ctrl, CTRL_3D_MODE, 0); // DS3DMODE_NORMAL
    Atomics.store(ctrl, CTRL_3D_CONE_INNER, 360);
    Atomics.store(ctrl, CTRL_3D_CONE_OUTER, 360);
    Atomics.store(ctrl, CTRL_3D_CONE_ORI_X, 0);
    Atomics.store(ctrl, CTRL_3D_CONE_ORI_Y, 0);
    Atomics.store(ctrl, CTRL_3D_CONE_ORI_Z, floatToI32(1.0));
    Atomics.store(ctrl, CTRL_3D_CONE_OUTVOL, 0);
    Atomics.store(ctrl, CTRL_3D_FLAGS, 0);
    Atomics.store(ctrl, CTRL_3D_ROLLOFF, floatToI32(1.0));
    Atomics.store(ctrl, CTRL_3D_MIN_GAIN, floatToI32(0.0));
    Atomics.store(ctrl, CTRL_3D_MAX_GAIN, floatToI32(1.0));
    Atomics.store(ctrl, CTRL_LOOP_START_FRAME, 0);
    Atomics.store(ctrl, CTRL_LOOP_END_FRAME, 0);

    return sab;
}

/**
 * Write raw bytes into the ring buffer data region, handling circular wrap.
 */
export function writeRingData(
    sab: SharedArrayBuffer,
    offset: number,
    src: Uint8Array,
    length: number,
): void {
    const data = new Uint8Array(sab, CTRL_BLOCK_BYTES);
    const bufferBytes = data.length;
    if (bufferBytes === 0 || length === 0) return;

    const normalizedOffset = offset % bufferBytes;
    const firstChunk = Math.min(length, bufferBytes - normalizedOffset);
    data.set(src.subarray(0, firstChunk), normalizedOffset);

    if (firstChunk < length) {
        // Wrap around
        data.set(src.subarray(firstChunk, length), 0);
    }
}

/**
 * Atomics.store a control field.
 */
export function setCtrl(sab: SharedArrayBuffer, field: number, value: number): void {
    Atomics.store(ctrlView(sab), field, value);
}

/**
 * Atomics.load a control field.
 */
export function getCtrl(sab: SharedArrayBuffer, field: number): number {
    return Atomics.load(ctrlView(sab), field);
}

/** Gains [channel * 2 + speaker] for up to MATRIX_CHANNELS channels; null goes back to channel 0 left, channel 1 right. */
export function setRingMatrix(sab: SharedArrayBuffer, gains: ArrayLike<number> | null): void {
    const ctrl = ctrlView(sab);
    if (!gains) {
        Atomics.and(ctrl, CTRL_FLAGS, ~FLAG_MATRIX);
        return;
    }
    for (let i = 0; i < MATRIX_CHANNELS * 2; i++) Atomics.store(ctrl, CTRL_MATRIX + i, floatToI32(i < gains.length ? gains[i]! : 0));
    Atomics.or(ctrl, CTRL_FLAGS, FLAG_MATRIX);
}

export interface RingFilter {
    /** One of FILTER_*. */
    type: number;
    /** 2 sin(pi * cutoff / rate) */
    frequency: number;
    /** 1 / Q */
    damping: number;
    rate: number;
}

export function setRingFilter(sab: SharedArrayBuffer, filter: RingFilter | null): void {
    const ctrl = ctrlView(sab);
    if (!filter) {
        Atomics.and(ctrl, CTRL_FLAGS, ~FLAG_FILTER);
        return;
    }
    Atomics.store(ctrl, CTRL_FILTER_TYPE, filter.type);
    Atomics.store(ctrl, CTRL_FILTER_FREQUENCY, floatToI32(filter.frequency));
    Atomics.store(ctrl, CTRL_FILTER_DAMPING, floatToI32(filter.damping));
    Atomics.store(ctrl, CTRL_FILTER_RATE, filter.rate);
    Atomics.or(ctrl, CTRL_FLAGS, FLAG_FILTER);
}

// ─── Worklet-side helpers ────────────────────────────────────────────────────

/**
 * Read a single sample from the ring buffer data region and return as float [-1, 1].
 * `byteOffset` is relative to the START of the SAB (i.e. includes CTRL_BLOCK_BYTES).
 */
export function readSampleFloat(
    view: DataView,
    byteOffset: number,
    bitsPerSample: number,
): number {
    if (bitsPerSample === 16) {
        return view.getInt16(byteOffset, true) / 32768;
    }
    if (bitsPerSample === 8) {
        return (view.getUint8(byteOffset) - 128) / 128;
    }
    if (bitsPerSample === 32) {
        return view.getFloat32(byteOffset, true);
    }
    return 0;
}

/**
 * Convert DirectSound centibel volume (-10000..0) to linear gain [0..1].
 */
export function centibelToLinear(centibels: number): number {
    if (centibels <= -10000) return 0;
    if (centibels >= 0) return 1;
    return Math.pow(10, centibels / 2000);
}

/**
 * Convert DirectSound pan (-10000..10000) to left/right gain multipliers.
 * Returns [leftGain, rightGain] each in [0..1].
 */
export function panToGains(pan: number): [number, number] {
    if (pan <= -10000) return [1, 0];
    if (pan >= 10000) return [0, 1];
    if (pan < 0) {
        // Left-biased: right channel attenuated
        const rightAtten = Math.pow(10, pan / 2000);
        return [1, rightAtten];
    }
    if (pan > 0) {
        // Right-biased: left channel attenuated
        const leftAtten = Math.pow(10, -pan / 2000);
        return [leftAtten, 1];
    }
    return [1, 1];
}
