declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
}

declare const sampleRate: number;
declare const currentTime: number;
declare function registerProcessor(name: string, ctor: new (options?: any) => AudioWorkletProcessor): void;

// The build bundles this file (vite.config.ts), so the control-block contract is
// IMPORTED rather than re-declared: the worker writes these fields and this file
// reads them, and a layout that drifted between the two is silent — the mixer just
// misreads a format and drops the source.

import {
    CTRL_PLAY_CURSOR, CTRL_WRITE_CURSOR, CTRL_BUFFER_BYTES, CTRL_CHANNELS,
    CTRL_SAMPLE_RATE, CTRL_BITS_PER_SAMPLE, CTRL_BLOCK_ALIGN, CTRL_STATE,
    CTRL_LOOP_MODE, CTRL_VOLUME, CTRL_PAN, CTRL_FREQUENCY, CTRL_DATA_LENGTH,
    CTRL_STOP_REQUESTED, CTRL_FLAGS, CTRL_RESERVED, CTRL_BLOCK_BYTES, CTRL_SLOTS,
    STATE_PLAYING, FLAG_CIRCULAR, FLAG_STREAMING, FLAG_HOST_HOLD, FLAG_MATRIX, FLAG_FILTER, MATRIX_CHANNELS, MIX_HISTORY_FRAMES,
    CTRL_3D_POS_X, CTRL_3D_POS_Y, CTRL_3D_POS_Z,
    CTRL_3D_VEL_X, CTRL_3D_VEL_Y, CTRL_3D_VEL_Z,
    CTRL_3D_MIN_DIST, CTRL_3D_MAX_DIST, CTRL_3D_MODE,
    CTRL_3D_CONE_INNER, CTRL_3D_CONE_OUTER,
    CTRL_3D_CONE_ORI_X, CTRL_3D_CONE_ORI_Y, CTRL_3D_CONE_ORI_Z,
    CTRL_3D_CONE_OUTVOL, CTRL_3D_FLAGS,
    CTRL_3D_ROLLOFF, CTRL_3D_MIN_GAIN, CTRL_3D_MAX_GAIN,
    CTRL_LOOP_START_FRAME, CTRL_LOOP_END_FRAME,
    FLAG3D_HAS_3D, FLAG3D_SOURCE_ROLLOFF, FLAG3D_SILENT_PAST_MAX,
    LCTRL_POS_X, LCTRL_POS_Y, LCTRL_POS_Z,
    LCTRL_VEL_X, LCTRL_VEL_Y, LCTRL_VEL_Z,
    LCTRL_FRONT_X, LCTRL_FRONT_Y, LCTRL_FRONT_Z,
    LCTRL_TOP_X, LCTRL_TOP_Y, LCTRL_TOP_Z,
    LCTRL_DIST_FACTOR, LCTRL_ROLLOFF_FACTOR, LCTRL_DOPPLER_FACTOR,
    LCTRL_GAIN, LCTRL_DISTANCE_MODEL, LCTRL_SPEED_OF_SOUND, LCTRL_FLAGS,
    LFLAG_LEFT_HANDED, LISTENER_SLOTS,
    i32ToFloat,
} from "./audio-ring-buffer";
import { OUTPUT_ROW, countHeardStart, countRun, countStart, meterBlock } from "./sound-ledger";
import { spatialize, makeSpatialResult, type SpatialParams } from "./spatializer";
import { makeSourceShape, mixSource, type SourceShape } from "./source-shape";

/** CTRL_RESERVED under the name this file uses it for: a producer-set seek request. */
const CTRL_RESET_POSITION = CTRL_RESERVED;

// ─── Signal-stats SAB fields (duplicated from audio-ring-buffer.ts) ─────────

const STATS_PROC = 0;
const STATS_FRAMES = 1;
const STATS_ACTIVE_RING = 2;
const STATS_CLIP = 3;
const STATS_LIMITED = 4;
const STATS_PEAK_MILLI = 5;
const STATS_DISC = 6;
const STATS_MAX_JUMP_MILLI = 7;
const STATS_UNDERRUN_MID = 8;
const STATS_STARVED_BLOCKS = 9;
const STATS_ACTIVE_LEGACY = 10;
// Loudest single source of the window, and how much of the block's level the sources
// account for. The block peak alone cannot say WHO is loud: it is a max over a window
// while a buffer listing is an instantaneous snapshot, so a one-shot that starts and
// ends inside the window is invisible in the listing and unattributable in the peak.
const STATS_TOP_SOURCE_ID = 11;
const STATS_TOP_SOURCE_MILLI = 12;
const STATS_SUM_SOURCE_MILLI = 13;
const STATS_MAX_CONCURRENT = 14;
const STATS_RESET = 15;

// Output limiter: transparent below LIMIT_T, soft knee above. A mixed signal
// from a single int16 source can never exceed 1.0, so the limiter only engages
// when multiple sources genuinely sum past the threshold. Applied ONCE, at the
// MASTER stage (BottleShipMasterProcessor below) — the point where ring audio
// (this processor's output) and encoded/media audio (music, CD tracks; they
// never pass through this processor at all) are actually summed on the way to
// destination. Limiting at the ring stage alone cannot see the music, and
// limiting in both places would double-shape whatever passes through the ring.
const LIMIT_T = 0.95;
const LIMIT_K = 1 - LIMIT_T;

// Bumped whenever this module's audio-rate behavior changes. AudioContext caches
// a worklet module by URL; audio-engine.ts appends this as a `?v=` query param so
// a stale cached module (old code, silently zero counters) cannot be mistaken for
// a loaded new one. Each processor echoes it back over its port on construction —
// audio-engine.ts verifies the echo and logs loudly on a mismatch or timeout,
// because a cache hit that silently skips this whole file is worse than a version
// bump you forgot: the failure otherwise looks identical to "nothing is wrong".
const WORKLET_MODULE_VERSION = 17;

// Discontinuity detector threshold: |s[n]−s[n−1]| above this between adjacent
// output samples counts as a click/splice candidate.
const DISC_THRESHOLD = 0.5;

// Underrun concealment: when a streaming source's play head catches the write
// cursor mid-block, ramp its last contributed sample to zero over this many frames
// instead of stepping straight to silence (which clicks). ~1.3ms at 48kHz.
// Pure consumer-side; does NOT touch the guest-visible cursors. EAR-VERIFY before
// committing — set to 0 to disable.
const CONCEAL_FADE_FRAMES = 64;

// Band-limited interpolation for a source played SLOWER than the output rate (a 16 kHz
// or 22 kHz buffer on a 48 kHz context). Linear interpolation leaves the spectral images
// of the source between its Nyquist and the output's: for a 16 kHz source that is the
// 8-16 kHz band, where the ear is most sensitive, and on full-range content it sits only
// ~31 dB under the music (~21 dB in its worst 85 ms frames) -- a grainy hiss riding on
// every note (Need for Speed: Porsche Unleashed streams its menu music at 16 kHz). A
// Kaiser-windowed sinc, 16 taps, cut off just below the source Nyquist puts the images
// ~68 dB down. Sources at or above the output rate keep linear interpolation: there the
// kernel would have to follow the output's Nyquist instead, and an equal rate (frac 0)
// is already exact.
// Reads frames k-7 .. k+8 around frame k. A producer refilling what the head has passed
// leaves MIX_HISTORY_FRAMES behind it alone (dsound trailRing).
const SINC_HALF = MIX_HISTORY_FRAMES;
const SINC_TAPS = SINC_HALF * 2;
const SINC_PHASES = 256;                // rows; weights are interpolated between rows
const SINC_CUTOFF = 0.85;               // fraction of the source Nyquist
const SINC_BETA = 6;

function besselI0(x: number): number {
  let sum = 1, term = 1;
  for (let k = 1; k < 32; k++) { term *= (x / (2 * k)) ** 2; sum += term; }
  return sum;
}

/** (SINC_PHASES + 1) rows of SINC_TAPS weights; row p is frac = p / SINC_PHASES, tap t
 *  weighs frame k + t - (SINC_HALF - 1). Each row sums to 1 (unity gain at DC). */
function buildSincTable(): Float32Array {
  const table = new Float32Array((SINC_PHASES + 1) * SINC_TAPS);
  const i0Beta = besselI0(SINC_BETA);
  for (let p = 0; p <= SINC_PHASES; p++) {
    const frac = p / SINC_PHASES;
    let sum = 0;
    for (let t = 0; t < SINC_TAPS; t++) {
      const x = t - (SINC_HALF - 1) - frac;
      const r = x / SINC_HALF;
      const window = Math.abs(r) >= 1 ? 0 : besselI0(SINC_BETA * Math.sqrt(1 - r * r)) / i0Beta;
      const arg = Math.PI * SINC_CUTOFF * x;
      const w = (x === 0 ? 1 : Math.sin(arg) / arg) * window;
      table[p * SINC_TAPS + t] = w;
      sum += w;
    }
    for (let t = 0; t < SINC_TAPS; t++) table[p * SINC_TAPS + t] /= sum;
  }
  return table;
}
const SINC_TABLE = buildSincTable();

/** How a sinc window reaches the frames it covers (see the mixer loop). */
const SINC_OFF = 0, SINC_INTERIOR = 1, SINC_WRAP = 2, SINC_ZERO_OUTSIDE = 3;

// DS3D mode constants
const DS3DMODE_NORMAL = 0;
const DS3DMODE_HEAD_RELATIVE = 1;
const DS3DMODE_DISABLE = 2;

// ─── Ring buffer source type ─────────────────────────────────────────────────

type RingBufferSource = {
  id: number;
  ctrl: Int32Array;     // SAB control block view (32 Int32 entries)
  data: DataView;       // SAB data region view (includes ctrl block — use CTRL_BLOCK_BYTES offset)
  // The same SAB through width-typed views. The mixer reads two samples per output
  // sample per channel; through `data` that is two DataView calls, through these it is
  // two loads. Built once at registration (a per-block view would allocate inside the
  // render quantum) and used only when the frame layout is aligned for the width.
  u8: Uint8Array;
  i16: Int16Array;
  f32: Float32Array;
  position: number;     // Fractional frame position (float)
  loopsCompleted: number;
  /** Frames of fade-in left after a starved stretch: data resumes mid-waveform, and a
   *  step from the silence the starve faded to is a click of its own. */
  fadeIn: number;
  shape: SourceShape;
} & MeteredSource;

/** A source's place in the sound ledger; the flags cover the start it is in. */
type MeteredSource = {
  ledgerRow: number;
  mixing: boolean;
  heard: boolean;
};

/** MATRIX_CHANNELS buffers. A literal: V8 gives an array from Array.from() another kind of elements. */
function makeShapeInput(frames: number): readonly Float32Array[] {
  const buffer = () => new Float32Array(frames);
  return Object.freeze([buffer(), buffer(), buffer(), buffer(), buffer(), buffer(), buffer(), buffer()]);
}

class BottleShipAudioProcessor extends AudioWorkletProcessor {
  private static readonly POSITION_REPORT_FRAMES = 1024;
  private static readonly POSITION_REPORT_SECONDS = 0.05;

  // Legacy chunk-based sources (postMessage path — kept for encoded audio fallback)
  private sources: Map<number, {
    id: number;
    chunks: Float32Array[];
    paused: boolean;
    channels: number;
    sampleRate: number;
    playbackRate: number;
    volume: number;
    pan: number;
    loopCount: number;
    loopsRemaining: number;
    position: number;
    totalFrames: number;
    cursorChunkIndex: number;
    cursorFrameBase: number;
    lastReportedFrame: number;
    lastReportedTime: number;
  } & MeteredSource> = new Map();

  // SAB ring buffer sources (zero-copy path)
  private ringBuffers: Map<number, RingBufferSource> = new Map();

  // Listener SAB (global singleton; whichever audio API the guest uses owns it)
  private listenerCtrl: Int32Array | null = null;

  // Spatializer scratch — reused for every source of every block (no allocation
  // inside the render quantum).
  private spatialParams: SpatialParams = {
    lPosX: 0, lPosY: 0, lPosZ: 0, lVelX: 0, lVelY: 0, lVelZ: 0,
    lAtX: 0, lAtY: 0, lAtZ: 1, lUpX: 0, lUpY: 1, lUpZ: 0,
    listenerGain: 1, distanceFactor: 1, dopplerFactor: 1,
    speedOfSound: 340, distanceModel: 0, rightHanded: true,
    sPosX: 0, sPosY: 0, sPosZ: 0, sVelX: 0, sVelY: 0, sVelZ: 0,
    refDistance: 1, maxDistance: 1e9, rolloff: 1,
    coneInner: 360, coneOuter: 360, coneOuterGain: 1,
    dirX: 0, dirY: 0, dirZ: 0,
    sourceGain: 1, minGain: 0, maxGain: 1,
    relative: false,
  };
  private spatialOut = makeSpatialResult();

  // Where a source with a matrix or a filter is resampled to. Frozen, as the browser's list of
  // output channels is, so that the mixer loop sees one kind of array.
  private shapeInput = makeShapeInput(128);

  // Signal-stats SAB (global singleton; worklet is the only counter writer)
  private statsCtrl: Int32Array | null = null;
  // Last output sample per channel, for cross-block discontinuity detection
  private lastOut: number[] = [0, 0];
  // Per-output-frame sinc weights (shared by every channel of the frame).
  private sincWeights = new Float32Array(SINC_TAPS);
  // Diagnostic A/B: `{type:"set_resampler", mode:"linear"}` restores linear
  // interpolation for every source; `mode:"sinc"` returns to the default.
  private linearResampleOnly = false;
  // Sound ledger; null unless a harness armed it. A source's share is the mix after it
  // minus the mix before it, so the mixer loops carry nothing for this.
  private ledger: Float64Array | null = null;
  private mixBefore: Float32Array[] = [];

  constructor() {
    super();
    this.port.postMessage({ type: "ready", proc: "ring", version: WORKLET_MODULE_VERSION });
    this.port.onmessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || !msg.type) return;

      // ─── Listener SAB registration ───
      if (msg.type === "register_listener") {
        this.listenerCtrl = new Int32Array(msg.sab, 0, LISTENER_SLOTS);
        return;
      }

      // ─── Signal-stats SAB registration ───
      if (msg.type === "register_stats") {
        this.statsCtrl = new Int32Array(msg.sab, 0, 16);
        return;
      }

      if (msg.type === "set_resampler") {
        this.linearResampleOnly = msg.mode === "linear";
        return;
      }

      if (msg.type === "sound_ledger") {
        this.ledger = msg.sab ? new Float64Array(msg.sab) : null;
        for (const rb of this.ringBuffers.values()) rb.mixing = false;
        for (const source of this.sources.values()) source.mixing = false;
        return;
      }
      if (msg.type === "ledger_row") {
        const source = this.ringBuffers.get(msg.id) ?? this.sources.get(msg.id);
        if (source) source.ledgerRow = msg.row;
        return;
      }

      // ─── Ring buffer registration ───
      if (msg.type === "register") {
        const sab: SharedArrayBuffer = msg.sab;
        const id: number = msg.id;
        this.ringBuffers.set(id, {
          id,
          ctrl: new Int32Array(sab, 0, CTRL_SLOTS),
          data: new DataView(sab),
          // Explicit lengths: a SAB whose byteLength is not a multiple of the element
          // size would make the 1-argument constructor throw.
          u8: new Uint8Array(sab),
          i16: new Int16Array(sab, 0, sab.byteLength >> 1),
          f32: new Float32Array(sab, 0, sab.byteLength >> 2),
          position: 0,
          loopsCompleted: 0,
          fadeIn: 0,
          shape: makeSourceShape(),
          ledgerRow: msg.row ?? 0,
          mixing: false,
          heard: false,
        });
        return;
      }
      if (msg.type === "unregister") {
        this.ringBuffers.delete(msg.id);
        return;
      }
      // ringDump: the worklet's eye view of every registered ring — its own read head,
      // the last block's contribution peak, starve count, and the sample under the head.
      // This is the only place those live (the SAB cursor block is shared with the
      // producer's synthesized cursors), and "producer writes data, head reads zeros"
      // is otherwise indistinguishable from "the mix is genuinely silent". Answered
      // via port.postMessage; harness facade: harness().ringDump().
      if (msg.type === "ringDump") {
        const dump: any[] = [];
        for (const [id, rb] of this.ringBuffers.entries()) {
          const ctrl = rb.ctrl;
          const d: any = (rb as any).dbg ?? {};
          const state = Atomics.load(ctrl, CTRL_STATE);
          const blockAlign = Math.max(1, Atomics.load(ctrl, CTRL_BLOCK_ALIGN) || 4);
          const totalFrames = Math.max(1, Math.floor((Math.min(Atomics.load(ctrl, CTRL_DATA_LENGTH) > 0 ? Atomics.load(ctrl, CTRL_DATA_LENGTH) : Atomics.load(ctrl, CTRL_BUFFER_BYTES), Atomics.load(ctrl, CTRL_BUFFER_BYTES))) / blockAlign));
          const frame = Math.floor((d.pos ?? 0)) % totalFrames;
          const byteOff = CTRL_BLOCK_BYTES + frame * blockAlign;
          dump.push({
            id,
            state,
            pos: d.pos ?? null,
            srcPeak: d.srcPeak ?? null,
            play: Atomics.load(ctrl, CTRL_PLAY_CURSOR),
            write: Atomics.load(ctrl, CTRL_WRITE_CURSOR),
            bufBytes: Atomics.load(ctrl, CTRL_BUFFER_BYTES),
            dataLen: Atomics.load(ctrl, CTRL_DATA_LENGTH),
            sampleAtHead: rb.i16[byteOff >> 1],
            sampleAtHeadP: rb.i16[(byteOff + 4) >> 1],
            starves: d.starves ?? 0,
            overruns: d.overruns ?? 0,
            blocks: d.blocks ?? 0,
          });
        }
        this.port.postMessage({ type: "ringDump", dump });
        return;
      }

      // ─── Stop everything (guest process exit/crash) ───
      // The worker is gone and can't stop its own sources; without this the
      // worklet keeps looping whatever ring/legacy source was still PLAYING
      // (a circular/looping buffer drones the stale ring forever).
      if (msg.type === "stop_all") {
        this.ringBuffers.clear();
        this.sources.clear();
        this.lastOut[0] = 0;
        this.lastOut[1] = 0;
        return;
      }

      // ─── Legacy chunk-based messages ───
      if (msg.type === "play") {
        const {
          id,
          data,
          channels,
          sampleRate: sourceSampleRate,
          playbackRate,
          volume,
          pan,
          loopCount
        } = msg;
        const safeChannels = Math.max(1, Math.floor(channels ?? 1));
        const initialData: Float32Array = data ?? new Float32Array();
        const initialFrames = Math.floor(initialData.length / safeChannels);
        this.sources.set(id, {
          id,
          chunks: initialData.length > 0 ? [initialData] : [],
          paused: false,
          channels: safeChannels,
          sampleRate: sourceSampleRate || sampleRate,
          playbackRate: playbackRate ?? 1,
          volume: volume ?? 1,
          pan: pan ?? 0,
          loopCount: typeof loopCount === "number" ? loopCount : 1,
          loopsRemaining: (typeof loopCount === "number" && loopCount <= 0) ? Infinity : Math.max(1, typeof loopCount === "number" ? loopCount : 1),
          position: 0,
          totalFrames: initialFrames,
          cursorChunkIndex: 0,
          cursorFrameBase: 0,
          lastReportedFrame: 0,
          lastReportedTime: 0,
          ledgerRow: msg.row ?? 0,
          mixing: false,
          heard: false,
        });
      }
      if (msg.type === "append") {
        const source = this.sources.get(msg.id);
        const chunk: Float32Array = msg.data;
        if (source && chunk && chunk.length > 0) {
          source.chunks.push(chunk);
          const frames = Math.floor(chunk.length / Math.max(1, source.channels));
          source.totalFrames += frames;
        }
      }
      if (msg.type === "stop") {
        this.sources.delete(msg.id);
      }
      if (msg.type === "pause") {
        const source = this.sources.get(msg.id);
        if (source) source.paused = true;
      }
      if (msg.type === "resume") {
        const source = this.sources.get(msg.id);
        if (source) source.paused = false;
      }
      if (msg.type === "replace") {
        const source = this.sources.get(msg.id);
        if (source && msg.data) {
          const newData: Float32Array = msg.data;
          const newFrames = Math.floor(newData.length / Math.max(1, source.channels));
          source.chunks = [newData];
          source.totalFrames = newFrames;
          source.cursorChunkIndex = 0;
          source.cursorFrameBase = 0;
          // position NOT reset — seamless data swap
        }
      }
      if (msg.type === "update") {
        const source = this.sources.get(msg.id);
        if (!source) return;
        if (typeof msg.volume === "number") source.volume = msg.volume;
        if (typeof msg.pan === "number") source.pan = msg.pan;
        if (typeof msg.playbackRate === "number") source.playbackRate = msg.playbackRate;
        if (typeof msg.loopCount === "number") {
          source.loopCount = msg.loopCount;
          source.loopsRemaining = msg.loopCount <= 0 ? Infinity : Math.max(1, msg.loopCount);
        }
      }
    };
  }

  // ─── Legacy chunk helpers (unchanged) ──────────────────────────────────────

  private chunkFrames(chunk: Float32Array, channels: number): number {
    return Math.floor(chunk.length / Math.max(1, channels));
  }

  private locateChunk(source: {
    chunks: Float32Array[];
    channels: number;
    cursorChunkIndex: number;
    cursorFrameBase: number;
  }, frameIndex: number): { chunk: Float32Array; frameBase: number; chunkFrames: number } | null {
    if (frameIndex < 0 || source.chunks.length === 0) return null;

    let chunkIndex = source.cursorChunkIndex;
    let frameBase = source.cursorFrameBase;

    if (frameIndex < frameBase) {
      chunkIndex = 0;
      frameBase = 0;
    }

    let chunk = source.chunks[chunkIndex];
    let framesInChunk = chunk ? this.chunkFrames(chunk, source.channels) : 0;

    while (chunk && frameIndex >= frameBase + framesInChunk) {
      frameBase += framesInChunk;
      chunkIndex += 1;
      chunk = source.chunks[chunkIndex];
      framesInChunk = chunk ? this.chunkFrames(chunk, source.channels) : 0;
    }

    if (!chunk || framesInChunk <= 0) {
      source.cursorChunkIndex = Math.max(0, Math.min(chunkIndex, source.chunks.length));
      source.cursorFrameBase = frameBase;
      return null;
    }

    source.cursorChunkIndex = chunkIndex;
    source.cursorFrameBase = frameBase;
    return { chunk, frameBase, chunkFrames: framesInChunk };
  }

  private sampleAt(source: {
    chunks: Float32Array[];
    channels: number;
    cursorChunkIndex: number;
    cursorFrameBase: number;
  }, frameIndex: number, channel: number): number {
    const located = this.locateChunk(source, frameIndex);
    if (!located) return 0;
    const { chunk, frameBase, chunkFrames } = located;
    const localFrame = frameIndex - frameBase;
    if (localFrame < 0 || localFrame >= chunkFrames) return 0;
    const channels = Math.max(1, source.channels);
    const index = localFrame * channels + channel;
    if (index < 0 || index >= chunk.length) return 0;
    return chunk[index] ?? 0;
  }

  private maybeReportPosition(id: number, source: { position: number; lastReportedFrame: number; lastReportedTime: number }): void {
    const now = currentTime;
    const currentFrame = Math.floor(source.position);
    if (currentFrame === source.lastReportedFrame) return;
    if (
      now - source.lastReportedTime < BottleShipAudioProcessor.POSITION_REPORT_SECONDS &&
      Math.abs(currentFrame - source.lastReportedFrame) < BottleShipAudioProcessor.POSITION_REPORT_FRAMES
    ) {
      return;
    }
    source.lastReportedFrame = currentFrame;
    source.lastReportedTime = now;
    this.port.postMessage({ type: "position", id, positionFrames: currentFrame });
  }

  /** Call right before `source` is mixed into `output`. */
  private beginMeter(ledger: Float64Array, source: MeteredSource, output: Float32Array[]): void {
    if (!source.mixing) {
      source.mixing = true;
      source.heard = false;
      countStart(ledger, source.ledgerRow);
    }
    for (let ch = 0; ch < output.length; ch++) {
      if (this.mixBefore[ch]?.length !== output[ch]!.length) this.mixBefore[ch] = new Float32Array(output[ch]!.length);
      this.mixBefore[ch]!.set(output[ch]!);
    }
  }

  private endMeter(ledger: Float64Array, source: MeteredSource, output: Float32Array[]): void {
    if (!meterBlock(ledger, source.ledgerRow, output, this.mixBefore, currentTime) || source.heard) return;
    source.heard = true;
    countHeardStart(ledger, source.ledgerRow);
  }

  // ─── Ring buffer inline sample reader ──────────────────────────────────────

  private readSampleFloat(view: DataView, byteOffset: number, bitsPerSample: number): number {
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

  // ─── Main process() ────────────────────────────────────────────────────────

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outChannels = output.length;
    const frames = output[0].length;

    for (let ch = 0; ch < outChannels; ch++) {
      output[ch].fill(0);
    }

    // Per-block stats accumulators (flushed to the stats SAB once per block)
    let activeRing = 0;
    let underrunMid = 0;
    let starvedBlocks = 0;

    const ledger = this.ledger;

    // Per-source contribution peaks for this block (see STATS_TOP_SOURCE_ID).
    let blockTopId = 0, blockTopPeak = 0, blockSumPeak = 0, blockAudible = 0;

    // ─── Process SAB ring buffer sources ───
    for (const [id, rb] of this.ringBuffers.entries()) {
      const ctrl = rb.ctrl;

      // Check stop request
      const stopReq = Atomics.load(ctrl, CTRL_STOP_REQUESTED);
      if (stopReq) {
        Atomics.store(ctrl, CTRL_STOP_REQUESTED, 0);
        Atomics.store(ctrl, CTRL_STATE, 0); // stopped
        Atomics.store(ctrl, CTRL_PLAY_CURSOR, 0);
        rb.position = 0;
        rb.loopsCompleted = 0;
        rb.mixing = false;
        continue;
      }

      // Position seek/reset: producer sets CTRL_PLAY_CURSOR then CTRL_RESET_POSITION=1.
      // Play() resets to 0; SetCurrentPosition(pos) seeks rb.position to match the guest.
      const resetReq = Atomics.load(ctrl, CTRL_RESET_POSITION);
      if (resetReq) {
        Atomics.store(ctrl, CTRL_RESET_POSITION, 0);
        const blockAlignSeek = Math.max(1, Atomics.load(ctrl, CTRL_BLOCK_ALIGN) || 4);
        const bufferBytesSeek = Atomics.load(ctrl, CTRL_BUFFER_BYTES) || 0;
        const dataLenSeek = Atomics.load(ctrl, CTRL_DATA_LENGTH);
        const effBytesSeek = bufferBytesSeek > 0
          ? Math.min(dataLenSeek > 0 ? dataLenSeek : bufferBytesSeek, bufferBytesSeek)
          : 0;
        const totalFramesSeek = effBytesSeek > 0
          ? Math.max(1, Math.floor(effBytesSeek / blockAlignSeek))
          : 1;
        const seekBytes = bufferBytesSeek > 0
          ? (Atomics.load(ctrl, CTRL_PLAY_CURSOR) >>> 0) % bufferBytesSeek
          : 0;
        const seekFrame = Math.floor(seekBytes / blockAlignSeek) % totalFramesSeek;
        rb.position = seekFrame;
        rb.loopsCompleted = 0;
        if (seekFrame === 0) rb.mixing = false; // played from the top again
        if (bufferBytesSeek > 0) {
          Atomics.store(ctrl, CTRL_PLAY_CURSOR, (seekFrame * blockAlignSeek) % bufferBytesSeek);
        }
      }

      const state = Atomics.load(ctrl, CTRL_STATE);
      if (state !== STATE_PLAYING) {
        rb.mixing = false;
        rb.shape.playing = false;
        continue;
      }
      activeRing++;
      let srcPeak = 0;

      const bufferBytes = Atomics.load(ctrl, CTRL_BUFFER_BYTES);
      const channels = Atomics.load(ctrl, CTRL_CHANNELS) || 1;
      const sourceSampleRate = Atomics.load(ctrl, CTRL_SAMPLE_RATE) || 44100;
      const bitsPerSample = Atomics.load(ctrl, CTRL_BITS_PER_SAMPLE) || 16;
      const blockAlign = Atomics.load(ctrl, CTRL_BLOCK_ALIGN) || (channels * (bitsPerSample >> 3));
      const frequency = Atomics.load(ctrl, CTRL_FREQUENCY) || sourceSampleRate;
      const loopMode = Atomics.load(ctrl, CTRL_LOOP_MODE);
      const volumeCb = Atomics.load(ctrl, CTRL_VOLUME);
      const panVal = Atomics.load(ctrl, CTRL_PAN);
      const dataLength = Atomics.load(ctrl, CTRL_DATA_LENGTH);
      const flags = Atomics.load(ctrl, CTRL_FLAGS);
      const isCircular = (flags & FLAG_CIRCULAR) !== 0;

      if (blockAlign === 0 || bufferBytes === 0) continue;

      // Effective data size: for circular streaming (e.g. video audio), respect
      // dataLength until the ring buffer is fully populated to avoid reading
      // unwritten zeros as silence.
      // Clamped to what the SAB actually holds: bufferBytes/dataLength come straight out of
      // the ctrl block, and a bad one would send every read past the end. On the DataView
      // path that is a RangeError thrown inside process(), which does not surface as an
      // exception — it permanently disables the processor, i.e. silence for the session.
      const declaredBytes = Math.min(dataLength > 0 ? dataLength : bufferBytes, bufferBytes);
      const effectiveBytes = Math.min(declaredBytes, Math.max(0, rb.u8.length - CTRL_BLOCK_BYTES));
      if (effectiveBytes === 0) continue;
      const totalFrames = Math.floor(effectiveBytes / blockAlign);
      if (totalFrames === 0) continue;

      // Loop block (Miles AIL_set_sample_loop_block): a looping pass wraps from loopEnd
      // back to loopStart; the final pass plays on to the end of the data.
      const loopEndCtrl = isCircular ? 0 : Atomics.load(ctrl, CTRL_LOOP_END_FRAME);
      const loopEnd = loopEndCtrl > 0 && loopEndCtrl < totalFrames ? loopEndCtrl : totalFrames;
      const loopStartCtrl = isCircular ? 0 : Atomics.load(ctrl, CTRL_LOOP_START_FRAME);
      const loopStart = loopStartCtrl > 0 && loopStartCtrl < loopEnd ? loopStartCtrl : 0;
      const loopLen = loopEnd - loopStart;

      // Rate: frequency / sampleRate gives playback speed
      let rate = (frequency / sampleRate);
      if (rate <= 0) continue;

      // Volume: centibels to linear. POSITIVE centibels are honoured as gain above
      // 1.0 — DirectSound can never produce them (DSBVOLUME_MAX is 0), but OpenAL's
      // AL_GAIN has no such ceiling and is carried through this same field.
      const linearVol = volumeCb <= -10000 ? 0 : Math.pow(10, volumeCb / 2000);

      // Pan: centibels to L/R gain (app-level pan)
      let leftGain: number;
      let rightGain: number;
      if (panVal <= -10000) {
        leftGain = 1; rightGain = 0;
      } else if (panVal >= 10000) {
        leftGain = 0; rightGain = 1;
      } else if (panVal < 0) {
        leftGain = 1;
        rightGain = Math.pow(10, panVal / 2000);
      } else if (panVal > 0) {
        leftGain = Math.pow(10, -panVal / 2000);
        rightGain = 1;
      } else {
        leftGain = 1; rightGain = 1;
      }

      // ─── 3D spatialization ───
      // Recomputed once per 128-frame block from whatever the control block currently
      // holds. The setters on the guest side only store — an app that calls
      // alSourcefv(AL_POSITION) thousands of times per second costs one Atomics.store
      // each, and collapses into one evaluation here.
      const flags3d = Atomics.load(ctrl, CTRL_3D_FLAGS);
      const mode3d = Atomics.load(ctrl, CTRL_3D_MODE);

      if ((flags3d & FLAG3D_HAS_3D) !== 0 && this.listenerCtrl && mode3d !== DS3DMODE_DISABLE) {
        const lctrl = this.listenerCtrl;
        const p = this.spatialParams;

        p.lPosX = i32ToFloat(Atomics.load(lctrl, LCTRL_POS_X));
        p.lPosY = i32ToFloat(Atomics.load(lctrl, LCTRL_POS_Y));
        p.lPosZ = i32ToFloat(Atomics.load(lctrl, LCTRL_POS_Z));
        p.lVelX = i32ToFloat(Atomics.load(lctrl, LCTRL_VEL_X));
        p.lVelY = i32ToFloat(Atomics.load(lctrl, LCTRL_VEL_Y));
        p.lVelZ = i32ToFloat(Atomics.load(lctrl, LCTRL_VEL_Z));
        p.lAtX = i32ToFloat(Atomics.load(lctrl, LCTRL_FRONT_X));
        p.lAtY = i32ToFloat(Atomics.load(lctrl, LCTRL_FRONT_Y));
        p.lAtZ = i32ToFloat(Atomics.load(lctrl, LCTRL_FRONT_Z));
        p.lUpX = i32ToFloat(Atomics.load(lctrl, LCTRL_TOP_X));
        p.lUpY = i32ToFloat(Atomics.load(lctrl, LCTRL_TOP_Y));
        p.lUpZ = i32ToFloat(Atomics.load(lctrl, LCTRL_TOP_Z));
        p.listenerGain = i32ToFloat(Atomics.load(lctrl, LCTRL_GAIN));
        p.distanceFactor = i32ToFloat(Atomics.load(lctrl, LCTRL_DIST_FACTOR));
        p.dopplerFactor = i32ToFloat(Atomics.load(lctrl, LCTRL_DOPPLER_FACTOR));
        p.speedOfSound = i32ToFloat(Atomics.load(lctrl, LCTRL_SPEED_OF_SOUND));
        p.distanceModel = Atomics.load(lctrl, LCTRL_DISTANCE_MODEL);
        p.rightHanded = (Atomics.load(lctrl, LCTRL_FLAGS) & LFLAG_LEFT_HANDED) === 0;

        p.sPosX = i32ToFloat(Atomics.load(ctrl, CTRL_3D_POS_X));
        p.sPosY = i32ToFloat(Atomics.load(ctrl, CTRL_3D_POS_Y));
        p.sPosZ = i32ToFloat(Atomics.load(ctrl, CTRL_3D_POS_Z));
        p.sVelX = i32ToFloat(Atomics.load(ctrl, CTRL_3D_VEL_X));
        p.sVelY = i32ToFloat(Atomics.load(ctrl, CTRL_3D_VEL_Y));
        p.sVelZ = i32ToFloat(Atomics.load(ctrl, CTRL_3D_VEL_Z));
        p.refDistance = i32ToFloat(Atomics.load(ctrl, CTRL_3D_MIN_DIST));
        p.maxDistance = i32ToFloat(Atomics.load(ctrl, CTRL_3D_MAX_DIST));
        p.silentPastMax = (flags3d & FLAG3D_SILENT_PAST_MAX) !== 0;
        // Rolloff is a LISTENER property in DS3D and a SOURCE property in OpenAL.
        p.rolloff = (flags3d & FLAG3D_SOURCE_ROLLOFF) !== 0
          ? i32ToFloat(Atomics.load(ctrl, CTRL_3D_ROLLOFF))
          : i32ToFloat(Atomics.load(lctrl, LCTRL_ROLLOFF_FACTOR));
        p.coneInner = Atomics.load(ctrl, CTRL_3D_CONE_INNER);
        p.coneOuter = Atomics.load(ctrl, CTRL_3D_CONE_OUTER);
        const coneOutVolCb = Atomics.load(ctrl, CTRL_3D_CONE_OUTVOL);
        p.coneOuterGain = coneOutVolCb <= -10000 ? 0 : Math.min(1, Math.pow(10, coneOutVolCb / 2000));
        p.dirX = i32ToFloat(Atomics.load(ctrl, CTRL_3D_CONE_ORI_X));
        p.dirY = i32ToFloat(Atomics.load(ctrl, CTRL_3D_CONE_ORI_Y));
        p.dirZ = i32ToFloat(Atomics.load(ctrl, CTRL_3D_CONE_ORI_Z));
        p.sourceGain = linearVol;
        p.minGain = i32ToFloat(Atomics.load(ctrl, CTRL_3D_MIN_GAIN));
        p.maxGain = i32ToFloat(Atomics.load(ctrl, CTRL_3D_MAX_GAIN));
        p.relative = mode3d === DS3DMODE_HEAD_RELATIVE;

        spatialize(p, this.spatialOut);
        // The app-level pan still rides on top: a 3D source may also carry one.
        leftGain *= this.spatialOut.leftGain;
        rightGain *= this.spatialOut.rightGain;
        rate *= this.spatialOut.rateMul;
      } else {
        // Non-3D: apply volume directly
        leftGain *= linearVol;
        rightGain *= linearVol;
      }

      const isStreaming = (flags & FLAG_STREAMING) !== 0;
      // The write-cursor hold below is for one-shot streams (video audio) that must END at
      // the last written byte. A LOOPING buffer does not hold: per the DirectSound streaming
      // buffer docs (IDirectSoundBuffer::Play with DSBPLAY_LOOPING) the play cursor keeps
      // wrapping whether or not the app refilled the ring — an under-written lap replays
      // its last content (also what real Windows does audibly when a pump stalls). Holding a looping stream would let
      // the app's own pump decide whether the play cursor advances, and a pump that sizes
      // each Lock from the cursor delta then deadlocks the moment it goes quiet.
      // FLAG_HOST_HOLD is the exception: the host, not the app, stopped the pump, and the
      // module that set the flag takes it off soon after the app runs again.
      const streamingHold = isStreaming && (loopMode !== -1 || (flags & FLAG_HOST_HOLD) !== 0);
      const dataView = rb.data;
      const bytesPerSample = bitsPerSample >> 3;
      // Which typed view can address this source's samples. CTRL_BLOCK_BYTES is a
      // multiple of 4, so only blockAlign can misalign a frame; a layout that no view
      // can address (or that runs past the SAB) stays on the DataView path, whose
      // out-of-range behaviour is a throw rather than a silent NaN.
      let fastRead = bitsPerSample === 8 ? 1
        : bitsPerSample === 16 && (blockAlign & 1) === 0 ? 2
        : bitsPerSample === 32 && (blockAlign & 3) === 0 ? 3
        : 0;
      if (CTRL_BLOCK_BYTES + (totalFrames - 1) * blockAlign + channels * bytesPerSample > rb.u8.length) {
        fastRead = 0;
      }
      const u8 = rb.u8;
      const i16 = rb.i16;
      const f32 = rb.f32;
      let pos = rb.position;
      let loopsCompleted = rb.loopsCompleted;
      let fadeIn = rb.fadeIn;
      let alive = true;
      // Last per-channel contribution of THIS source, for underrun concealment.
      let concealLast0 = 0, concealLast1 = 0;
      let starvedThisSource = 0;

      // For streaming sources, read write cursor once per process() call
      // writeCursorFrame = boundary up to which data has been written by the app
      const writeCursorBytes = isStreaming ? Atomics.load(ctrl, CTRL_WRITE_CURSOR) : 0;
      const writeCursorFrame = isStreaming ? Math.floor(writeCursorBytes / blockAlign) % totalFrames : 0;
      const lead = (writeCursorFrame - Math.floor(pos) % totalFrames + totalFrames) % totalFrames;
      // This block takes a looping stream past the app's last byte, into the lap before it.
      const overrun = isStreaming && !streamingHold && lead > 0 && lead <= frames * rate;

      // Band-limited interpolation (SINC_TABLE) for a source slower than the output. Where
      // its window crosses the data's edge, a ring that continues there (a looping buffer,
      // a stream) wraps, a one-shot ring is silent outside its data, and any other buffer
      // falls back to linear: its loop seam is not one contiguous run of frames.
      const sinc = rate < 1 && totalFrames > 2 * SINC_TAPS && !this.linearResampleOnly;
      const sincEdge = !isCircular ? SINC_OFF
        : (loopMode === -1 || isStreaming) ? SINC_WRAP : SINC_ZERO_OUTSIDE;
      const sincLimit = isCircular ? totalFrames : loopEnd;
      const sincWeights = this.sincWeights;

      if (ledger) this.beginMeter(ledger, rb, output);

      // A source with a matrix or a filter goes through the loop with a gain of 1 into buffers
      // of its own, and from there to the output. Any other goes straight to the output.
      const shaped = (flags & (FLAG_MATRIX | FLAG_FILTER)) !== 0;
      const shapeLeft = leftGain, shapeRight = rightGain;
      let target: readonly Float32Array[] = output, targetChannels = outChannels;
      if (shaped) {
        if (this.shapeInput[0].length < frames) {
          this.shapeInput = makeShapeInput(frames);
        }
        target = this.shapeInput;
        targetChannels = Math.min(channels, MATRIX_CHANNELS);
        for (let ch = 0; ch < targetChannels; ch++) target[ch].fill(0);
        leftGain = 1;
        rightGain = 1;
      }
      // Looked up once: a lookup for each sample costs a third of the time of a 48 kHz source.
      const first = target[0], second = targetChannels > 1 ? target[1] : first;

      // A looping dsound buffer whose guest stopped refilling it keeps mixing the stale
      // ring — that is the documented looping behavior: DirectSound tracks only the play
      // and write cursors and has no notion of how far the app has written, so there is
      // no drained-queue silence to imitate and no legitimate pump cadence to misjudge.

      for (let i = 0; i < frames; i++) {
        while (loopEnd < totalFrames && pos >= loopEnd
               && (loopMode === -1 || (loopMode > 1 && loopsCompleted + 1 < loopMode))) {
          if (loopMode > 1) loopsCompleted++;
          pos -= loopLen;
        }
        // Handle end-of-data
        while (pos >= totalFrames) {
          if (isCircular && (loopMode === -1 || isStreaming)) {
            // Circular: always wrap
            pos -= totalFrames;
          } else if (loopMode === -1) {
            // Loop forever (only -1 means infinite)
            pos -= loopLen;
          } else if (loopMode > 1) {
            loopsCompleted++;
            if (loopsCompleted < loopMode) {
              pos -= totalFrames - loopStart;
            } else {
              // Done — played loopMode times
              Atomics.store(ctrl, CTRL_STATE, 0);
              Atomics.store(ctrl, CTRL_PLAY_CURSOR, 0);
              pos = 0;
              alive = false;
              this.port.postMessage({ type: "ended", id });
              break;
            }
          } else {
            // Play once (loopMode <= 1: 0 or 1 both mean play once)
            Atomics.store(ctrl, CTRL_STATE, 0);
            Atomics.store(ctrl, CTRL_PLAY_CURSOR, 0);
            pos = 0;
            alive = false;
            this.port.postMessage({ type: "ended", id });
            break;
          }
        }
        if (!alive) break;

        // Streaming: check if play position has caught up to write cursor
        // Output silence (don't advance pos) until app writes more data
        let availableFrames = 0;
        if (streamingHold) {
          availableFrames = writeCursorFrame - Math.floor(pos);
          if (availableFrames < 0) availableFrames += totalFrames;
          if (availableFrames === 0) {
            // Play position caught up to write cursor — no more data this block.
            if (i === 0) starvedBlocks++; else underrunMid++;
            starvedThisSource++; // TEMP PROBE
            fadeIn = CONCEAL_FADE_FRAMES;
            // Concealment: ramp the last contributed sample to zero over a short
            // window instead of a hard step to silence (which clicks). When the
            // block is starved from frame 0, concealLast* is 0 → plain silence.
            if (CONCEAL_FADE_FRAMES > 0 && (concealLast0 !== 0 || concealLast1 !== 0 || targetChannels > 2)) {
              const fade = Math.min(frames - i, CONCEAL_FADE_FRAMES);
              for (let f = 0; f < fade; f++) {
                const g = 1 - (f + 1) / fade;
                target[0][i + f] += concealLast0 * g;
                if (targetChannels > 1) target[1][i + f] += concealLast1 * g;
                for (let ch = 2; ch < targetChannels; ch++) target[ch][i + f] += i > 0 ? target[ch][i - 1] * g : 0;
              }
            }
            break;
          }
        }

        const wrappedFrame = Math.floor(pos); // the loops above have brought it into the data
        const frac = pos - wrappedFrame;

        // The sinc window must not read past a holding stream's frontier.
        let sincMode = SINC_OFF;
        if (sinc && (!streamingHold || availableFrames > SINC_HALF)) {
          sincMode = wrappedFrame >= SINC_HALF - 1 && wrappedFrame + SINC_HALF < sincLimit
            ? SINC_INTERIOR : sincEdge;
          if (sincMode !== SINC_OFF) {
            const phase = frac * SINC_PHASES;
            const p0 = Math.min(SINC_PHASES - 1, Math.floor(phase));
            const pf = phase - p0;
            const r0 = p0 * SINC_TAPS;
            for (let t = 0; t < SINC_TAPS; t++) {
              const a = SINC_TABLE[r0 + t];
              sincWeights[t] = a + (SINC_TABLE[r0 + SINC_TAPS + t] - a) * pf;
            }
          }
        }

        for (let ch = 0; ch < targetChannels; ch++) {
          const srcCh = Math.min(ch, channels - 1);
          let sample: number;
          if (sincMode === SINC_INTERIOR && (fastRead === 2 || fastRead === 3)) {
            // The common case: the whole window inside the data, an aligned 16-bit or float layout.
            const at = CTRL_BLOCK_BYTES + srcCh * bytesPerSample + (wrappedFrame - (SINC_HALF - 1)) * blockAlign;
            let acc = 0;
            if (fastRead === 2) {
              const stride = blockAlign >> 1;
              for (let t = 0, k = at >> 1; t < SINC_TAPS; t++, k += stride) acc += sincWeights[t] * i16[k];
              sample = acc / 32768;
            } else {
              const stride = blockAlign >> 2;
              for (let t = 0, k = at >> 2; t < SINC_TAPS; t++, k += stride) acc += sincWeights[t] * f32[k];
              sample = acc;
            }
          } else if (sincMode !== SINC_OFF) {
            const chOff = CTRL_BLOCK_BYTES + srcCh * bytesPerSample;
            let acc = 0;
            for (let t = 0; t < SINC_TAPS; t++) {
              let f = wrappedFrame + t - (SINC_HALF - 1);
              if (f < 0 || f >= totalFrames) {
                if (sincMode === SINC_ZERO_OUTSIDE) continue;
                f = f < 0 ? f + totalFrames : f - totalFrames;
              }
              const off = chOff + f * blockAlign;
              const s = fastRead === 2 ? i16[off >> 1] / 32768
                : fastRead === 1 ? (u8[off] - 128) / 128
                : fastRead === 3 ? f32[off >> 2]
                : this.readSampleFloat(dataView, off, bitsPerSample);
              acc += sincWeights[t] * s;
            }
            sample = acc;
          } else {
            // Current sample
            const byteOff = CTRL_BLOCK_BYTES + (wrappedFrame * blockAlign) + (srcCh * bytesPerSample);

            // Next sample for interpolation
            let nextFrame = wrappedFrame + 1;
            if (streamingHold && availableFrames === 1) {
              nextFrame = wrappedFrame; // interpolation cannot read beyond the producer's frontier
            } else if (nextFrame === totalFrames) {
              nextFrame = isCircular ? 0 : wrappedFrame;
            }
            const byteOffNext = CTRL_BLOCK_BYTES + (nextFrame * blockAlign) + (srcCh * bytesPerSample);

            let s0: number, s1: number;
            if (fastRead === 2) {
              s0 = i16[byteOff >> 1] / 32768;
              s1 = i16[byteOffNext >> 1] / 32768;
            } else if (fastRead === 1) {
              s0 = (u8[byteOff] - 128) / 128;
              s1 = (u8[byteOffNext] - 128) / 128;
            } else if (fastRead === 3) {
              s0 = f32[byteOff >> 2];
              s1 = f32[byteOffNext >> 2];
            } else {
              s0 = this.readSampleFloat(dataView, byteOff, bitsPerSample);
              s1 = this.readSampleFloat(dataView, byteOffNext, bitsPerSample);
            }

            sample = s0 * (1 - frac) + s1 * frac;
          }
          let gain: number;
          if (targetChannels >= 2) {
            gain = ch === 0 ? leftGain : rightGain;
          } else {
            gain = (leftGain + rightGain) * 0.5;
          }
          const contrib = fadeIn > 0 ? sample * gain * (1 - fadeIn / CONCEAL_FADE_FRAMES) : sample * gain;
          const ca = contrib < 0 ? -contrib : contrib;
          if (ca > srcPeak) srcPeak = ca;
          if (ch === 0) {
            first[i] += contrib;
            concealLast0 = contrib;
          } else if (ch === 1) {
            second[i] += contrib;
            concealLast1 = contrib;
          } else target[ch][i] += contrib;
        }

        if (fadeIn > 0) fadeIn--;
        // A resampling step can cross WRITE_CURSOR without ever landing on it.
        pos += streamingHold ? Math.min(rate, availableFrames - frac) : rate;
      }

      if (shaped) srcPeak = mixSource(ctrl, flags, rb.shape, target, targetChannels, shapeLeft, shapeRight, output, frames, sampleRate);
      else rb.shape.playing = false;

      if (ledger) this.endMeter(ledger, rb, output);
      if (!alive) rb.mixing = false;
      if (srcPeak > 0) {
        blockSumPeak += srcPeak;
        if (srcPeak > 0.01) blockAudible++;
        if (srcPeak > blockTopPeak) { blockTopPeak = srcPeak; blockTopId = id; }
      }

      rb.position = pos;
      rb.loopsCompleted = loopsCompleted;
      rb.fadeIn = fadeIn;
      // TEMP PROBE (ring read diagnosis) — remove after the no-sound regression is closed.
      {
        const d: any = (rb as any).dbg ?? ((rb as any).dbg = {});
        d.pos = pos;
        d.srcPeak = srcPeak;
        d.blocks = (d.blocks ?? 0) + 1;
        if (starvedThisSource) d.starves = (d.starves ?? 0) + starvedThisSource;
        if (overrun) d.overruns = (d.overruns ?? 0) + 1;
      }

      // Write back play cursor (byte offset)
      if (alive) {
        const playCursorBytes = (Math.floor(pos) % totalFrames) * blockAlign;
        Atomics.store(ctrl, CTRL_PLAY_CURSOR, playCursorBytes);

        // Canonical DSound: writeCursor leads playCursor by a SMALL in-flight margin
        // (real hardware: ~15ms AHEAD of play). Mixers use it as the earliest safe
        // splice point: UE1 Galaxy mixes [myPos, write + Latency). A previous version
        // put write at play + (total - margin) ≡ play − margin — BEHIND play — which
        // collapsed Galaxy's lead to exactly 0: every 20ms mix tick landed in the SAB
        // right as the play head swept the region, so ~half the bytes played were one
        // ring-pass stale → constant 20ms-periodic splices / audible crackle
        // (proven by dsound lockTrace: play_at_unlock == lockOff + bytes on every tick).
        if (!isStreaming) {
          // Match dsound GetCurrentPosition's premix lead at its floor (45 ms at the
          // buffer's source rate; see dsound.ts dsoundLeadBytes, which ramps from there).
          // The guest-visible cursor is computed there — this SAB copy is debug-only.
          const leadFrames = Math.min(
            Math.max(64, Math.round(sourceSampleRate * 0.045)),
            Math.max(1, totalFrames - 1),
          );
          const writeCursorFrame2 = (Math.floor(pos) + leadFrames) % totalFrames;
          Atomics.store(ctrl, CTRL_WRITE_CURSOR, writeCursorFrame2 * blockAlign);
        }
      }
    }

    // ─── Process legacy chunk-based sources ───
    for (const [id, source] of this.sources.entries()) {
      const deviceSampleRate = sampleRate;
      const playback = source.playbackRate || 1;
      const ratio = deviceSampleRate > 0 ? source.sampleRate / deviceSampleRate : 1;
      const rate = playback * ratio;
      if (rate <= 0) continue;

      const channels = source.channels || 1;
      const totalFrames = Math.floor(source.totalFrames);
      if (totalFrames <= 0) continue;
      if (source.paused) continue;
      let pos = source.position;
      let loopsRemaining = source.loopsRemaining ?? 1;
      const pan = Math.max(-1, Math.min(1, source.pan ?? 0));
      const leftGain = pan <= 0 ? 1 : 1 - pan;
      const rightGain = pan >= 0 ? 1 : 1 + pan;
      if (ledger) this.beginMeter(ledger, source, output);

      for (let i = 0; i < frames; i++) {
        while (pos >= totalFrames) {
          if (loopsRemaining === Infinity) {
            pos -= totalFrames;
            continue;
          }
          if (loopsRemaining > 1) {
            loopsRemaining -= 1;
            pos -= totalFrames;
            continue;
          }
          this.sources.delete(id);
          this.port.postMessage({ type: "ended", id });
          break;
        }
        if (!this.sources.has(id)) break;

        const frameIndex = Math.floor(pos);
        const frac = pos - frameIndex;

        for (let ch = 0; ch < outChannels; ch++) {
          const srcCh = Math.min(ch, channels - 1);
          const nextFrame = Math.min(frameIndex + 1, totalFrames - 1);
          const sampleBase = this.sampleAt(source, frameIndex, srcCh);
          const sampleNext = this.sampleAt(source, nextFrame, srcCh);
          const sample = sampleBase * (1 - frac) + sampleNext * frac;
          let gain = source.volume ?? 1;
          if (outChannels >= 2) {
            gain *= ch === 0 ? leftGain : rightGain;
          }
          output[ch][i] += sample * gain;
        }

        pos += rate;
      }

      if (ledger) this.endMeter(ledger, source, output);
      source.position = pos;
      source.loopsRemaining = loopsRemaining;
      this.maybeReportPosition(id, source);
    }

    // ─── Signal stats (ring stage, pre-mix) — MEASUREMENT ONLY ───
    // This is the DirectSound/waveOut ring mix alone, before it reaches masterGain
    // and sums with encoded/media audio (music, CD tracks) that never passes
    // through this processor. No limiting happens here any more — the old
    // always-on soft clip `s/(1+|s|)` waveshaped EVERY sample (constant harmonic
    // distortion proportional to level; a 0.9 peak became 0.47), and a per-ring
    // limiter here could never see what the master stage sums it with anyway, so
    // it protected against a clip that hadn't happened yet and missed the one
    // that had. CLIP/LIMITED here name what this ring's own sum would have done
    // to a limiter at ITS threshold — informational, not what the user hears;
    // BottleShipMasterProcessor below is where the real limiter lives.
    const stats = this.statsCtrl;
    if (stats && Atomics.load(stats, STATS_RESET)) {
      for (let f = 0; f <= 14; f++) Atomics.store(stats, f, 0);
      Atomics.store(stats, STATS_RESET, 0);
      this.lastOut[0] = 0;
      this.lastOut[1] = 0;
    }
    let clipCount = 0;
    let limitedCount = 0;
    let discCount = 0;
    let peak = 0;
    let maxJump = 0;
    for (let ch = 0; ch < outChannels; ch++) {
      const channel = output[ch];
      let prev = this.lastOut[ch] ?? 0;
      for (let i = 0; i < channel.length; i++) {
        const s = channel[i];
        const a = Math.abs(s);
        if (a > peak) peak = a;
        const jump = Math.abs(s - prev);
        if (jump > maxJump) maxJump = jump;
        if (jump > DISC_THRESHOLD) discCount++;
        prev = s;
        if (a > LIMIT_T) {
          limitedCount++;
          if (a > 1) clipCount++;
        }
      }
      if (ch < this.lastOut.length) this.lastOut[ch] = prev;
    }
    if (stats) {
      Atomics.add(stats, STATS_PROC, 1);
      Atomics.add(stats, STATS_FRAMES, frames);
      Atomics.store(stats, STATS_ACTIVE_RING, activeRing);
      Atomics.store(stats, STATS_ACTIVE_LEGACY, this.sources.size);
      if (clipCount) Atomics.add(stats, STATS_CLIP, clipCount);
      if (limitedCount) Atomics.add(stats, STATS_LIMITED, limitedCount);
      if (discCount) Atomics.add(stats, STATS_DISC, discCount);
      if (underrunMid) Atomics.add(stats, STATS_UNDERRUN_MID, underrunMid);
      const topMilli = Math.round(blockTopPeak * 1000);
      if (topMilli > Atomics.load(stats, STATS_TOP_SOURCE_MILLI)) {
        Atomics.store(stats, STATS_TOP_SOURCE_MILLI, topMilli);
        Atomics.store(stats, STATS_TOP_SOURCE_ID, blockTopId | 0);
      }
      const sumMilli = Math.round(blockSumPeak * 1000);
      if (sumMilli > Atomics.load(stats, STATS_SUM_SOURCE_MILLI)) {
        Atomics.store(stats, STATS_SUM_SOURCE_MILLI, sumMilli);
      }
      if (blockAudible > Atomics.load(stats, STATS_MAX_CONCURRENT)) {
        Atomics.store(stats, STATS_MAX_CONCURRENT, blockAudible);
      }
      if (starvedBlocks) Atomics.add(stats, STATS_STARVED_BLOCKS, starvedBlocks);
      const peakMilli = Math.round(peak * 1000);
      if (peakMilli > Atomics.load(stats, STATS_PEAK_MILLI)) {
        Atomics.store(stats, STATS_PEAK_MILLI, peakMilli);
      }
      const jumpMilli = Math.round(maxJump * 1000);
      if (jumpMilli > Atomics.load(stats, STATS_MAX_JUMP_MILLI)) {
        Atomics.store(stats, STATS_MAX_JUMP_MILLI, jumpMilli);
      }
    }
    return true;
  }
}

// ─── Master processor: the ONE limiter + the stats that mean "what the user
// actually hears" ────────────────────────────────────────────────────────────
//
// Sits between masterGain and destination (audio-engine.ts). Its single input
// is whatever the audio graph has summed into it — the ring mix from
// BottleShipAudioProcessor above AND every encoded/media source (music, CD
// tracks), which connect straight to masterGain and never pass through the ring
// processor at all. Multiple connections into one AudioNode input sum by the
// Web Audio spec, so no mixing code is needed here: this processor only needs
// to limit and measure the samples it is handed, exactly once, at the one point
// where the whole mix already exists.
class BottleShipMasterProcessor extends AudioWorkletProcessor {
  private statsCtrl: Int32Array | null = null;
  private lastOut: number[] = [0, 0];
  private ledger: Float64Array | null = null;

  constructor() {
    super();
    this.port.postMessage({ type: "ready", proc: "master", version: WORKLET_MODULE_VERSION });
    this.port.onmessage = (event: MessageEvent) => {
      const msg = event.data;
      if (msg?.type === "register_master_stats") {
        this.statsCtrl = new Int32Array(msg.sab, 0, 16);
      }
      if (msg?.type === "sound_ledger") this.ledger = msg.sab ? new Float64Array(msg.sab) : null;
    };
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;

    // No active connection (e.g. the very first block before any source has
    // started) — pass through silence rather than reading past an empty input.
    const hasInput = !!input && input.length > 0 && input[0]!.length > 0;

    const stats = this.statsCtrl;
    if (stats && Atomics.load(stats, STATS_RESET)) {
      for (let f = 0; f <= 14; f++) Atomics.store(stats, f, 0);
      Atomics.store(stats, STATS_RESET, 0);
      this.lastOut[0] = 0;
      this.lastOut[1] = 0;
    }

    let clipCount = 0;
    let limitedCount = 0;
    let discCount = 0;
    let peak = 0;
    let maxJump = 0;
    let frames = 0;

    for (let ch = 0; ch < output.length; ch++) {
      const outCh = output[ch];
      const inCh = hasInput ? (input![Math.min(ch, input!.length - 1)] ?? null) : null;
      frames = outCh.length;
      let prev = this.lastOut[ch] ?? 0;
      for (let i = 0; i < outCh.length; i++) {
        const s = inCh ? inCh[i] ?? 0 : 0;
        const a = Math.abs(s);
        if (a > peak) peak = a;
        const jump = Math.abs(s - prev);
        if (jump > maxJump) maxJump = jump;
        if (jump > DISC_THRESHOLD) discCount++;
        let out = s;
        if (a > LIMIT_T) {
          limitedCount++;
          if (a > 1) clipCount++;
          // Soft knee approaching 1.0 asymptotically — the single point where the
          // whole audible mix (ring + music) is protected from summing past 1.0.
          const t = (a - LIMIT_T) / LIMIT_K;
          out = (s < 0 ? -1 : 1) * (LIMIT_T + LIMIT_K * Math.tanh(t));
        }
        outCh[i] = out;
        prev = out;
      }
      this.lastOut[ch] = prev;
    }

    if (stats) {
      Atomics.add(stats, STATS_PROC, 1);
      Atomics.add(stats, STATS_FRAMES, frames);
      if (clipCount) Atomics.add(stats, STATS_CLIP, clipCount);
      if (limitedCount) Atomics.add(stats, STATS_LIMITED, limitedCount);
      if (discCount) Atomics.add(stats, STATS_DISC, discCount);
      const peakMilli = Math.round(peak * 1000);
      if (peakMilli > Atomics.load(stats, STATS_PEAK_MILLI)) {
        Atomics.store(stats, STATS_PEAK_MILLI, peakMilli);
      }
      const jumpMilli = Math.round(maxJump * 1000);
      if (jumpMilli > Atomics.load(stats, STATS_MAX_JUMP_MILLI)) {
        Atomics.store(stats, STATS_MAX_JUMP_MILLI, jumpMilli);
      }
    }
    if (this.ledger) {
      countRun(this.ledger, OUTPUT_ROW, frames);
      if (hasInput) meterBlock(this.ledger, OUTPUT_ROW, input!, null, currentTime);
    }
    return true;
  }
}

// ─── Ledger tap ──────────────────────────────────────────────────────────────
//
// A streamed file plays in a media element and never passes through the ring processor.
// While the sound ledger is armed one tap per element measures what the element really
// delivers, after its own volume and pan. Its output stays silent.
class BottleShipTapProcessor extends AudioWorkletProcessor {
  private readonly ledger: Float64Array;
  private readonly row: number;
  private heard = false;
  private open = true;

  constructor(options?: { processorOptions: { sab: SharedArrayBuffer; row: number } }) {
    super();
    this.ledger = new Float64Array(options!.processorOptions.sab);
    this.row = options!.processorOptions.row;
    this.port.onmessage = () => { this.open = false; };
  }

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0];
    if (input && input.length > 0 && meterBlock(this.ledger, this.row, input, null, currentTime) && !this.heard) {
      this.heard = true;
      countHeardStart(this.ledger, this.row);
    }
    return this.open;
  }
}

registerProcessor("bottleship-audio", BottleShipAudioProcessor);
registerProcessor("bottleship-audio-tap", BottleShipTapProcessor);
registerProcessor("bottleship-audio-master", BottleShipMasterProcessor);
