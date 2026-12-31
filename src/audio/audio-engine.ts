import { BufferSource } from "@bottleship/formats/unpack/source";
import { AUDIO_MIME_TYPES, probeAudio, sniffAudioContainer } from "@bottleship/formats/audio";
import { SoundLedger, type SoundOrigin, type SoundRecord } from "./sound-ledger";
import { isQuietTab, silenceContext } from "../harness/quiet-tab";

export type AudioPlayPayload = {
  id: number;
  data: Float32Array;
  channels: number;
  sampleRate: number;
  playbackRate: number;
  volume: number;
  pan?: number;
  loopCount?: number;
};

export type AudioPlayEncodedPayload = {
  generation?: number;
  id: number;
  data: Uint8Array;
  mimeType?: string;
  playbackRate?: number;
  playbackRateHz?: number;
  volume: number;
  pan?: number;
  loopCount?: number;
  /** Begin at this offset into the stream (CD "play from"). Loops restart here too. */
  startOffsetMs?: number;
  /** Where a finite loop restarts; defaults to startOffsetMs. */
  loopRestartMs?: number;
  /** End playback here instead of at the stream's end (CD "play to"). */
  endOffsetMs?: number;
  /** Force the streaming path regardless of container — for sources that must not
   *  be decoded into a PCM buffer (a CD track is tens of MB decoded). */
  stream?: boolean;
  /** Unit for the position reports this source emits: element time is multiplied by
   *  it. Defaults to the decoded sample rate (frames); 1000 reports milliseconds, for
   *  callers that never learn the host's sample rate. */
  positionRateHz?: number;
  origin?: SoundOrigin;
};

export type AudioUpdatePayload = {
  generation?: number;
  id: number;
  volume?: number;
  pan?: number;
  playbackRate?: number;
  playbackRateHz?: number;
  loopCount?: number;
};

export type AudioAppendPayload = {
  id: number;
  data: Float32Array;
};

type SampleMeta = {
  sampleRate: number;
};

type DecodedAudio = {
  data: Float32Array;
  channels: number;
  sampleRate: number;
};

const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const STREAMING_THRESHOLD_BYTES = 512 * 1024;

// Must match WORKLET_MODULE_VERSION in bottleship-audio-worklet.ts. Both the
// cache-busting `?v=` query param AND the expected handshake version below are
// derived from this ONE constant, so there is nothing left to drift WITHIN this
// file; the remaining risk (this constant vs. the one baked into the worklet
// source) is what verifyWorkletReady() checks at runtime instead of leaving it
// to be discovered as "the counters are all zero for no visible reason" —
// AudioContext caches a worklet module by exact URL, so an unbumped `v` after
// an edit serves the OLD module (old code, old baked-in version) silently.
const AUDIO_WORKLET_VERSION = 17;
/** How long to wait for a worklet's "ready" handshake before treating a missing
 *  one as a stale-module load worth a loud console.error rather than silence. */
const WORKLET_READY_TIMEOUT_MS = 3000;

type EncodedSource = {
  element: HTMLAudioElement;
  /** A paused first play still owes the guest its single audio_started event. */
  startPending: boolean;
  cancelBlockedWait?: () => void;
  playAttempt?: { cancelledByPause: boolean };
  url: string;
  sourceNode: MediaElementAudioSourceNode;
  gainNode: GainNode;
  panNode: StereoPannerNode;
  loopsRemaining: number;
  generation?: number;
  /** Multiplier applied to element time for position reports (payload.positionRateHz,
   *  else the decoded sample rate — i.e. frames). */
  sampleRate?: number;
  positionHandler?: () => void;
  /** Seek origin in seconds (payload.startOffsetMs). */
  startTime: number;
  /** Where a finite loop restarts, in seconds (payload.loopRestartMs, else startTime). */
  loopTime: number;
  /** No startTime seek is owed any more; element time is meaningful from here on. */
  startApplied: boolean;
  /** Stop here instead of at the stream's end; null = play to the end. */
  endTime: number | null;
  origin: SoundOrigin;
  /** Measures the element while the sound ledger is armed. */
  tap: AudioWorkletNode | null;
};

const UNKNOWN_ORIGIN: SoundOrigin = { api: "unknown" };

class LruCache<K, V> {
  private map = new Map<K, V>();

  constructor(private maxEntries: number) {}

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value !== undefined) {
      this.map.delete(key);
      this.map.set(key, value);
    }
    return value;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    this.map.set(key, value);
    if (this.map.size > this.maxEntries) {
      const first = this.map.keys().next();
      if (!first.done) {
        this.map.delete(first.value);
      }
    }
  }
}

// WebKit reports an OS interruption separately from a suspension. Both
// stop the audio clock, which can also stall a guest waiting for a play cursor.
function needsAudioResume(state: string): boolean {
  return state === "suspended" || state === "interrupted";
}

export class AudioEngine {
  private context: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  /** Master output hub: every source (worklet + decoded/streamed media elements)
   *  connects here, so a single gain controls overall volume / mute. Created lazily
   *  in ensureReady(); volume/mute set before that are stored and applied on creation. */
  private masterGain: GainNode | null = null;
  /** The ONE limiter, downstream of masterGain: every source (DirectSound/waveOut
   *  ring mix from `node`, plus music/CD tracks connected directly to masterGain)
   *  is summed by the audio graph before it reaches this node's single input, so
   *  it is the only place a limiter can see — and therefore bound — the full mix. */
  private masterLimiterNode: AudioWorkletNode | null = null;
  /** Which processors' "ready" handshake (see checkWorkletVersion) has arrived —
   *  the set membership IS the check; armWorkletReadyTimeout reads absence from it. */
  private workletReadyReceived: Set<"ring" | "master"> = new Set();
  private masterVolume = 1;
  private muted = false;
  private ready: Promise<void> | null = null;
  private pausePromise: Promise<void> | null = null;
  private resumePromise: Promise<void> | null = null;
  private restoreGeneration = 0;
  /** True while intentionally paused (UI or harness). Auto-resume
   *  (gesture / statechange) is suppressed while set, so a stray click during a
   *  manual pause never un-mutes the game. */
  private userPaused = false;
  /** Idempotency guard for armAutoResume(). */
  private autoResumeArmed = false;
  /** Requested sounds that have yet to start; the entry's identity tells a restart or a stop
   *  from the request that is still waiting, and changes made meanwhile are applied to it. */
  private pendingDecodes = new Map<number, AudioPlayEncodedPayload>();
  private inflightDecodes: Map<string, Promise<DecodedAudio>> = new Map();
  private decodeCache = new LruCache<string, DecodedAudio>(8);
  private pendingStreams = new Map<number, AudioPlayEncodedPayload>();
  private encodedSources: Map<number, EncodedSource> = new Map();
  /** Streams the host pause (or the autoplay policy) silenced; the next resume starts them. */
  private pausedEncodedSources: Set<number> = new Set();
  /** Ids the guest itself paused. It may do so before the sound has started. */
  private guestPaused: Set<number> = new Set();
  private sampleMeta: Map<number, SampleMeta> = new Map();
  /** Null unless a harness armed it; stopAll() leaves it alone, a game's exit ends no run. */
  private ledger: SoundLedger | null = null;
  /** Where each live id came from. */
  private origins = new Map<number, SoundOrigin>();
  onEnded: ((id: number) => void) | null = null;
  onStatusChange: ((id: number, status: "started" | "error", error?: string) => void) | null = null;
  onPosition: ((id: number, positionFrames: number, remainingPasses?: number, generation?: number) => void) | null = null;

  private ensureContext(): AudioContext {
    if (!this.context) {
      this.context = new AudioContext();
      if (isQuietTab()) silenceContext(this.context);
      // Auto-recover from a browser-initiated suspension (autoplay policy, tab
      // visibility/idle, focus loss). Browsers fire `statechange` on these; if the
      // page has already had a user gesture, resume() succeeds and the AudioWorklet
      // (→ SAB play cursor → any audio-gated game logic) keeps advancing. Before the
      // first gesture the resume is gesture-gated, so we skip it (the gesture
      // listeners in armAutoResume() handle the initial unlock).
      this.context.addEventListener("statechange", () => {
        const ctx = this.context;
        if (!ctx || !needsAudioResume(ctx.state) || this.userPaused) return;
        if (typeof document !== "undefined" && document.hidden) return;
        const ua = (navigator as unknown as { userActivation?: { hasBeenActive: boolean } }).userActivation;
        if (!ua || ua.hasBeenActive) void this.resumeIfNotPaused();
      });
    }
    // Arming is idempotent; do it here too so the first audio use is covered even
    // if the host never called armAutoResume() explicitly.
    this.armAutoResume();
    return this.context;
  }

  /**
   * Resume the AudioContext on the first user gesture anywhere on the page
   * (pointer/key/touch), not just on the emulator canvas. The browser's autoplay
   * policy starts the context SUSPENDED; without a resume the AudioWorklet never
   * runs and the SAB play cursor stays frozen, silently stalling any audio-gated
   * guest logic until the user interacts with the page.
   * Safe to call repeatedly — installs the window listeners only once and
   * does not create the AudioContext (so the autoplay warning is still deferred to
   * first real audio use). Respects userPaused so a manual Space-pause is honored.
   */
  armAutoResume(): void {
    if (this.autoResumeArmed || typeof window === "undefined") return;
    this.autoResumeArmed = true;
    const onGesture = () => {
      if (this.userPaused) return;
      if (this.context && this.context.state === "running" && this.pausedEncodedSources.size === 0) return;
      void this.resumeIfNotPaused();
    };
    // A backgrounded WebKit page can miss the state transition. On return
    // retry an existing context only, respecting an intentional UI pause.
    const onReturn = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (this.context && needsAudioResume(this.context.state)) onGesture();
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("pageshow", onReturn);
    // Capture phase + passive: fire before app handlers, never block the gesture.
    // A touch pointerdown/touchstart is not activation-triggering (HTML user activation);
    // pointerup/touchend are, so the first unlock on a touch screen does not depend on
    // the compatibility mousedown.
    for (const type of ["pointerdown", "pointerup", "keydown", "touchstart", "touchend", "mousedown"] as const) {
      window.addEventListener(type, onGesture, { capture: true, passive: true });
    }
  }

  async ensureReady(): Promise<void> {
    if (this.ready) return this.ready;
    const context = this.ensureContext();
    this.ready = (async () => {
      const moduleUrl = new URL("./bottleship-audio-worklet.js", import.meta.url);
      moduleUrl.searchParams.set("v", String(AUDIO_WORKLET_VERSION));
      await context.audioWorklet.addModule(moduleUrl);

      this.node = new AudioWorkletNode(context, "bottleship-audio", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      this.node.port.onmessage = (event) => {
        if (event.data?.type === "ready") {
          this.checkWorkletVersion("ring", event.data?.version);
          return;
        }
        if (event.data?.type === "ended") {
          const id = Number(event.data?.id ?? 0);
          if (id) {
            // A ring that ended stays registered and may play again.
            if (this.sampleMeta.delete(id)) this.origins.delete(id);
            this.pendingDecodes.delete(id);
          }
          if (id && this.onEnded) {
            this.onEnded(id);
          }
        }
        if (event.data?.type === "position") {
          const id = Number(event.data?.id ?? 0);
          const frames = Number(event.data?.positionFrames ?? event.data?.position ?? 0);
          if (id && Number.isFinite(frames)) {
            this.onPosition?.(id, frames);
          }
        }
      };
      this.armWorkletReadyTimeout("ring");

      // numberOfInputs:1 — this is the target every source sums into (see
      // masterLimiterNode's field comment); it produces nothing of its own.
      this.masterLimiterNode = new AudioWorkletNode(context, "bottleship-audio-master", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      this.masterLimiterNode.port.onmessage = (event) => {
        if (event.data?.type === "ready") {
          this.checkWorkletVersion("master", event.data?.version);
        }
      };
      this.armWorkletReadyTimeout("master");

      this.masterGain = context.createGain();
      this.masterGain.gain.value = this.muted ? 0 : this.masterVolume;
      // sources → masterGain (volume/mute) → masterLimiterNode (the one limiter,
      // over the whole summed mix) → destination. Volume is applied BEFORE the
      // limiter so turning the game down also relieves the limiter, matching how
      // a hardware master fader sits upstream of a brickwall limiter.
      this.node.connect(this.masterGain);
      this.masterGain.connect(this.masterLimiterNode);
      this.masterLimiterNode.connect(context.destination);
      this.shareLedger();
    })();
    return this.ready;
  }

  /** Missing/mismatched "ready" handshake ⇒ the AudioContext served a STALE
   *  cached worklet module (see AUDIO_WORKLET_VERSION above) rather than the one
   *  on disk. Loud by design: the alternative is a worklet silently running old
   *  code while every counter reads zero and nothing else in the app notices. */
  private checkWorkletVersion(proc: "ring" | "master", version: unknown): void {
    this.workletReadyReceived.add(proc);
    if (version !== AUDIO_WORKLET_VERSION) {
      console.error(
        `BottleShip: audio worklet '${proc}' processor reported version ${JSON.stringify(version)}, ` +
        `expected ${AUDIO_WORKLET_VERSION} — the browser is running a STALE cached ` +
        `bottleship-audio-worklet.js. Bump AUDIO_WORKLET_VERSION (audio-engine.ts) and ` +
        `WORKLET_MODULE_VERSION (bottleship-audio-worklet.ts) together and reload.`
      );
    }
  }

  private armWorkletReadyTimeout(proc: "ring" | "master"): void {
    setTimeout(() => {
      if (!this.workletReadyReceived.has(proc)) {
        console.error(
          `BottleShip: audio worklet '${proc}' processor never sent its "ready" handshake ` +
          `within ${WORKLET_READY_TIMEOUT_MS}ms — the module likely failed to load or is ` +
          `running code from before this build. Signal stats from it cannot be trusted.`
        );
      }
    }, WORKLET_READY_TIMEOUT_MS);
  }

  /** Set the master output volume (linear 0..1). Stored even if the audio graph
   *  isn't built yet, so it applies the moment ensureReady() creates the master gain. */
  setMasterVolume(volume: number): void {
    this.masterVolume = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1;
    if (this.masterGain) this.masterGain.gain.value = this.muted ? 0 : this.masterVolume;
  }

  /** Mute / unmute master output without losing the stored volume level. */
  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.masterGain) this.masterGain.gain.value = this.muted ? 0 : this.masterVolume;
  }

  /** Starts a new sound ledger; sounds that already play are counted from here on. */
  startSoundLedger(): void {
    this.ledger = new SoundLedger();
    this.shareLedger();
  }

  stopSoundLedger(): void {
    this.ledger = null;
    this.shareLedger();
  }

  /** Null when no ledger is armed. */
  readSoundLedger(): SoundRecord | null {
    return this.ledger?.read(this.context, this.masterVolume, this.muted) ?? null;
  }

  noteSoundFailure(origin: SoundOrigin, reason: string): void {
    this.ledger?.addFailure(origin, reason);
  }

  /** The source `id` turned out to carry another API's sound than the one that created it. */
  setSoundOrigin(id: number, origin: SoundOrigin): void {
    const known = this.origins.get(id);
    if (!known || (known.api === origin.api && known.name === origin.name)) return;
    this.origins.set(id, origin);
    if (this.ledger) this.postToWorklet({ type: "ledger_row", id, row: this.ledger.addSource(origin) });
  }

  private shareLedger(): void {
    if (!this.node) return;
    const ledger = this.ledger;
    if (ledger) {
      for (const [id, origin] of this.origins) this.node.port.postMessage({ type: "ledger_row", id, row: ledger.addSource(origin) });
    }
    for (const source of this.encodedSources.values()) {
      this.closeTap(source);
      if (ledger) this.openTap(source, ledger.rowOf(source.origin));
    }
    this.node.port.postMessage({ type: "sound_ledger", sab: ledger?.sab ?? null });
    this.masterLimiterNode?.port.postMessage({ type: "sound_ledger", sab: ledger?.sab ?? null });
  }

  private openTap(source: EncodedSource, row: number): void {
    if (!this.context || !this.masterGain || !this.ledger) return;
    source.tap = new AudioWorkletNode(this.context, "bottleship-audio-tap", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      processorOptions: { sab: this.ledger.sab, row },
    });
    source.panNode.connect(source.tap);
    // A node that reaches no destination may never run; what it sends there is silence.
    source.tap.connect(this.masterGain);
  }

  private closeTap(source: EncodedSource): void {
    if (!source.tap) return;
    source.panNode.disconnect(source.tap);
    source.tap.disconnect();
    source.tap.port.postMessage("close");
    source.tap = null;
  }

  private reportError(id: number, origin: SoundOrigin | undefined, error: string): void {
    this.noteSoundFailure(origin ?? UNKNOWN_ORIGIN, error);
    this.origins.delete(id);
    this.onStatusChange?.(id, "error", error);
  }

  /** Reaches the worklet behind the play or register that is still waiting for it. */
  private postToWorklet(message: unknown): void {
    if (this.node) this.node.port.postMessage(message);
    // A failed start is reported by the request that waits for the same promise.
    else if (this.ready) this.ensureReady().then(() => this.node?.port.postMessage(message), () => {});
  }

  async play(payload: AudioPlayPayload): Promise<void> {
    this.guestPaused.delete(payload.id);
    await this.startSamples({ ...payload, origin: undefined });
  }

  private async startSamples(payload: AudioPlayPayload & { origin: SoundOrigin | undefined }): Promise<void> {
    this.sampleMeta.set(payload.id, { sampleRate: payload.sampleRate });
    await this.ensureReady();
    if (!this.node) return;
    // Set again: the end of an earlier play under this id may have cleared it meanwhile.
    const origin = payload.origin ?? UNKNOWN_ORIGIN;
    this.origins.set(payload.id, origin);
    this.node.port.postMessage(
      {
        type: "play",
        id: payload.id,
        data: payload.data,
        channels: payload.channels,
        sampleRate: payload.sampleRate,
        playbackRate: payload.playbackRate,
        volume: payload.volume,
        pan: payload.pan,
        loopCount: payload.loopCount,
        row: this.ledger?.addSource(origin),
      },
      [payload.data.buffer]
    );
    // The worklet starts every sound running, and it did not know this one when the guest paused it.
    if (this.guestPaused.has(payload.id)) this.node.port.postMessage({ type: "pause", id: payload.id });
  }

  async append(payload: AudioAppendPayload): Promise<void> {
    await this.ensureReady();
    if (!this.node) return;
    this.node.port.postMessage(
      {
        type: "append",
        id: payload.id,
        data: payload.data,
      },
      [payload.data.buffer]
    );
  }

  async replace(payload: { id: number; data: Float32Array; channels: number }): Promise<void> {
    await this.ensureReady();
    if (!this.node) return;
    this.node.port.postMessage(
      {
        type: "replace",
        id: payload.id,
        data: payload.data,
        channels: payload.channels,
      },
      [payload.data.buffer]
    );
  }

  async playEncoded(payload: AudioPlayEncodedPayload): Promise<void> {
    const pending = { ...payload };
    const streams = this.shouldStreamEncoded(payload);
    const waiting = streams ? this.pendingStreams : this.pendingDecodes;
    this.guestPaused.delete(payload.id);
    this.pendingStreams.delete(payload.id);
    this.pendingDecodes.delete(payload.id);
    waiting.set(payload.id, pending);
    this.origins.set(payload.id, payload.origin ?? UNKNOWN_ORIGIN);
    let current = false;
    try {
      await this.ensureReady();
      current = waiting.get(payload.id) === pending;
    } finally {
      if ((streams || !current) && waiting.get(payload.id) === pending) waiting.delete(payload.id);
    }
    if (!current) return;
    if (!this.context) {
      const error = "AudioContext not initialized";
      console.error(`BottleShip: ${error}`, { id: payload.id });
      this.reportError(payload.id, payload.origin, error);
      return;
    }
    
    if (streams) {
      console.log("BottleShip: Audio stream requested (MP3)", {
        id: payload.id,
        bytes: payload.data.byteLength,
        mimeType: payload.mimeType ?? "application/octet-stream",
        contextState: this.context.state
      });
      try {
        await this.playEncodedStreaming(pending);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        console.error("BottleShip: Audio stream failed", { id: payload.id, error });
        this.reportError(payload.id, payload.origin, error);
      }
      return;
    }

    console.log("BottleShip: Audio decode started", {
      id: payload.id,
      bytes: payload.data.byteLength,
      mimeType: payload.mimeType ?? "application/octet-stream",
      contextState: this.context.state
    });

    const key = this.buildDecodeKey(payload);
    const cached = this.decodeCache.get(key);
    if (cached) {
      console.log("BottleShip: Audio decode cache hit", {
        id: payload.id,
        channels: cached.channels,
        sampleRate: cached.sampleRate,
        frames: Math.floor(cached.data.length / Math.max(1, cached.channels)),
        contextState: this.context?.state
      });
      if (this.pendingDecodes.get(payload.id) !== pending) {
        console.log("BottleShip: Audio decode cache hit ignored (stale request)", { id: payload.id });
        return;
      }
      this.pendingDecodes.delete(payload.id);
      const playbackRate = this.resolvePlaybackRate(pending, cached.sampleRate);
      try {
        await this.startSamples({
          id: payload.id,
          data: this.applyEncodedOffsets(cached, payload).slice(),
          channels: cached.channels,
          sampleRate: cached.sampleRate,
          playbackRate,
          volume: pending.volume,
          pan: pending.pan,
          loopCount: pending.loopCount,
          origin: pending.origin,
        });
        console.log("BottleShip: Audio decode finished (from cache)", { id: payload.id });
        if (this.onStatusChange) {
          this.onStatusChange(payload.id, "started");
        }
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        console.error("BottleShip: Audio play failed (from cache)", { id: payload.id, error });
        this.reportError(payload.id, payload.origin, error);
      }
      return;
    }

    const arrayBuffer = this.cloneArrayBuffer(payload.data);
    try {
      const decoded = await this.decodeWithCache(key, arrayBuffer);
      console.log("BottleShip: Audio decoded successfully", {
        id: payload.id,
        channels: decoded.channels,
        sampleRate: decoded.sampleRate,
        frames: Math.floor(decoded.data.length / Math.max(1, decoded.channels)),
        contextState: this.context?.state
      });
      if (this.pendingDecodes.get(payload.id) !== pending) {
        console.log("BottleShip: Audio decode result ignored (stale request)", { id: payload.id });
        return;
      }
      this.pendingDecodes.delete(payload.id);
      const playbackRate = this.resolvePlaybackRate(pending, decoded.sampleRate);
      const decodedBytes = decoded.data.byteLength;
      const shaped = this.applyEncodedOffsets(decoded, payload);
      await this.startSamples({
        id: payload.id,
        data: shaped === decoded.data && decodedBytes > MAX_CACHE_BYTES ? decoded.data : shaped.slice(),
        channels: decoded.channels,
        sampleRate: decoded.sampleRate,
        playbackRate,
        volume: pending.volume,
        pan: pending.pan,
        loopCount: pending.loopCount,
        origin: pending.origin,
      });
      console.log("BottleShip: Audio decode finished (from decode)", { id: payload.id });
      if (this.onStatusChange) {
        this.onStatusChange(payload.id, "started");
      }
    } catch (err) {
      if (this.pendingDecodes.get(payload.id) === pending) this.pendingDecodes.delete(payload.id);
      const error = err instanceof Error ? err.message : String(err);
      console.error("BottleShip: Audio decode failed", { id: payload.id, error, err });
      this.reportError(payload.id, payload.origin, error);
    }
  }

  update(payload: AudioUpdatePayload): void {
    const pending = this.pendingStreams.get(payload.id) ?? this.pendingDecodes.get(payload.id);
    if (pending) {
      if (typeof payload.loopCount === "number") {
        pending.loopCount = payload.loopCount;
        pending.generation = payload.generation;
      }
      if (typeof payload.volume === "number") pending.volume = payload.volume;
      if (typeof payload.pan === "number") pending.pan = payload.pan;
      if (typeof payload.playbackRate === "number" || payload.playbackRateHz) {
        pending.playbackRate = payload.playbackRate;
        pending.playbackRateHz = payload.playbackRateHz;
      }
      return;
    }
    const encoded = this.encodedSources.get(payload.id);
    if (encoded) {
      if (typeof payload.volume === "number") {
        encoded.gainNode.gain.value = payload.volume;
      }
      if (typeof payload.pan === "number") {
        encoded.panNode.pan.value = payload.pan;
      }
      if (typeof payload.playbackRate === "number") {
        encoded.element.playbackRate = payload.playbackRate;
      } else if (payload.playbackRateHz && encoded.sampleRate) {
        encoded.element.playbackRate = payload.playbackRateHz / encoded.sampleRate;
      }
      if (typeof payload.loopCount === "number") {
        encoded.generation = payload.generation;
        encoded.loopsRemaining = payload.loopCount <= 0 ? Infinity : Math.max(1, payload.loopCount);
        encoded.element.loop = encoded.loopsRemaining === Infinity;
      }
      return;
    }

    const updated = { ...payload };
    if (payload.playbackRateHz) {
      const meta = this.sampleMeta.get(payload.id);
      if (meta?.sampleRate) {
        updated.playbackRate = payload.playbackRateHz / meta.sampleRate;
      }
    }
    this.postToWorklet({ type: "update", ...updated });
  }

  async registerBuffer(id: number, sab: SharedArrayBuffer, origin: SoundOrigin = UNKNOWN_ORIGIN): Promise<void> {
    this.origins.set(id, origin);
    await this.ensureReady();
    if (!this.node) return;
    this.node.port.postMessage({ type: "register", id, sab, row: this.ledger?.addSource(this.origins.get(id) ?? origin) });
  }

  unregisterBuffer(id: number): void {
    this.origins.delete(id);
    this.postToWorklet({ type: "unregister", id });
  }

  async registerListenerSab(sab: SharedArrayBuffer): Promise<void> {
    await this.ensureReady();
    if (!this.node) return;
    this.node.port.postMessage({ type: "register_listener", sab });
  }

  /** Ring-stage stats (pre-mix; see bottleship-audio-worklet.ts's stats comment). */
  async registerStatsSab(sab: SharedArrayBuffer): Promise<void> {
    await this.ensureReady();
    if (!this.node) return;
    this.node.port.postMessage({ type: "register_stats", sab });
  }

  /** Master-stage stats — the numbers that describe what the user actually hears
   *  (post-mix, post-limiter). See BottleShipMasterProcessor. */
  async registerMasterStatsSab(sab: SharedArrayBuffer): Promise<void> {
    await this.ensureReady();
    if (!this.masterLimiterNode) return;
    this.masterLimiterNode.port.postMessage({ type: "register_master_stats", sab });
  }

  stop(id: number): void {
    this.guestPaused.delete(id);
    this.origins.delete(id);
    this.dropSource(id);
  }

  private dropSource(id: number): void {
    this.pendingStreams.delete(id);
    this.pendingDecodes.delete(id);
    this.sampleMeta.delete(id);
    this.pausedEncodedSources.delete(id);
    this.cleanupEncodedSource(id);
    this.postToWorklet({ type: "stop", id });
  }

  /** Silence and drop EVERY source — for guest process exit/crash. The worker is
   *  gone so it can no longer stop its sources, and the worklet would otherwise
   *  loop a stale ring/encoded buffer forever. The worklet stays alive (renders
   *  silence) so the next loaded game can register fresh sources. */
  stopAll(): void {
    this.pendingStreams.clear();
    this.pendingDecodes.clear();
    this.sampleMeta.clear();
    for (const id of Array.from(this.encodedSources.keys())) this.cleanupEncodedSource(id);
    this.pausedEncodedSources.clear();
    this.guestPaused.clear();
    this.origins.clear();
    this.postToWorklet({ type: "stop_all" });
  }

  pauseSource(id: number): void {
    this.guestPaused.add(id);
    const encoded = this.encodedSources.get(id);
    if (encoded && !encoded.element.paused) {
      if (encoded.playAttempt) encoded.playAttempt.cancelledByPause = true;
      encoded.element.pause();
    }
    this.postToWorklet({ type: "pause", id });
  }

  resumeSource(id: number): void {
    this.guestPaused.delete(id);
    const encoded = this.encodedSources.get(id);
    if (encoded && encoded.element.paused) void this.playStreamElement(id, encoded);
    this.postToWorklet({ type: "resume", id });
  }

  seekSource(id: number, timeMs: number): void {
    const pending = this.pendingStreams.get(id);
    if (pending) {
      // The seek moves this pass only; a loop still restarts where it was going to.
      pending.loopRestartMs ??= pending.startOffsetMs ?? 0;
      pending.startOffsetMs = timeMs;
      return;
    }
    const encoded = this.encodedSources.get(id);
    if (encoded) {
      if (!encoded.startApplied) encoded.startTime = Math.max(0, timeMs / 1000);
      encoded.element.currentTime = timeMs / 1000;
      encoded.positionHandler?.();
    }
  }

  async pause(): Promise<void> {
    // Mark intentional pause BEFORE suspend() so the statechange→suspended event
    // (and any concurrent gesture) does not immediately auto-resume us.
    this.userPaused = true;
    if (this.pausePromise) {
      await this.pausePromise;
      return;
    }

    // A gesture can still be restoring a stream when the UI pauses. The
    // next resume must be able to start before that media task settles.
    ++this.restoreGeneration;
    this.resumePromise = null;
    this.pausePromise = (async () => {
      if (this.context && this.context.state === "running") {
        await this.context.suspend();
        console.log("BottleShip: AudioContext suspended", { state: this.context.state });
      } else if (this.context) {
        console.log("BottleShip: AudioContext not running, current state:", this.context.state);
      }

      // Also pause all encoded sources (HTMLAudioElement) - they won't resume automatically
      // Track which sources were playing so we can resume them later
      let pausedCount = 0;
      for (const [id, source] of this.encodedSources.entries()) {
        if (!source.element.paused) {
          this.pausedEncodedSources.add(id);
          // The media task rejecting play() may run after the next explicit resume.
          if (source.playAttempt) source.playAttempt.cancelledByPause = true;
          source.element.pause();
          pausedCount++;
        }
      }
      if (pausedCount > 0) {
        console.log("BottleShip: Paused encoded sources", { count: pausedCount, ids: Array.from(this.pausedEncodedSources) });
      }
    })();

    try {
      await this.pausePromise;
    } finally {
      this.pausePromise = null;
    }
  }

  /** Automatic registration/gesture unlock must not cancel a UI or harness pause. */
  async resumeIfNotPaused(): Promise<void> {
    if (this.userPaused) return;
    await this.ensureRunning();
  }

  /** Explicit unpause; automatic callers must use resumeIfNotPaused(). */
  async resume(): Promise<void> {
    this.userPaused = false;
    await this.ensureRunning();
  }

  private async ensureRunning(): Promise<void> {
    if (this.userPaused) return;
    // An explicit unpause can arrive before the previous suspend settles.
    // Finish that transition first, then re-check the latest pause intent.
    if (this.pausePromise) await this.pausePromise;
    if (this.userPaused) return;
    const context = this.ensureContext();
    // A pre-gesture resume may stay pending; a later gesture needs a fresh request.
    if (needsAudioResume(context.state)) {
      try {
        await context.resume();
        console.log("BottleShip: AudioContext resumed", { state: context.state });
      } catch (err) {
        console.warn("BottleShip: AudioContext resume blocked", {
          state: context.state,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }
    // A browser resume promise may settle after a later intentional pause.
    // Re-suspend rather than letting that stale automatic request undo it.
    if (this.userPaused) {
      await this.pause();
      return;
    }
    if (context.state !== "running") return;
    if (this.resumePromise) {
      await this.resumePromise;
      return;
    }

    const generation = this.restoreGeneration;
    this.resumePromise = (async () => {
      await this.ensureReady();
      if (this.userPaused || generation !== this.restoreGeneration) return;

      // Resume encoded sources that were playing before pause
      const pausedIds = Array.from(this.pausedEncodedSources);
      if (pausedIds.length === 0) return; // Nothing to resume

      for (const id of pausedIds) {
        if (this.userPaused || generation !== this.restoreGeneration) break;
        const source = this.encodedSources.get(id);
        if (!source) {
          // Source was removed while paused, skip it
          this.pausedEncodedSources.delete(id);
          continue;
        }
        await this.playStreamElement(id, source);
      }
      // AudioContext resume will handle worklet audio automatically
    })();

    try {
      await this.resumePromise;
    } finally {
      if (generation === this.restoreGeneration) this.resumePromise = null;
    }
  }

  /** Trim a decoded buffer to the payload's start/end offsets (the worklet path has
   *  no transport of its own, so the window is baked into the samples it gets). */
  private applyEncodedOffsets(decoded: DecodedAudio, payload: AudioPlayEncodedPayload): Float32Array {
    const startMs = payload.startOffsetMs ?? 0;
    const endMs = payload.endOffsetMs;
    if (startMs <= 0 && endMs == null) return decoded.data;

    const channels = Math.max(1, decoded.channels);
    const totalFrames = Math.floor(decoded.data.length / channels);
    const toFrame = (ms: number): number =>
      Math.max(0, Math.min(totalFrames, Math.round((ms * decoded.sampleRate) / 1000)));

    const from = toFrame(startMs);
    const to = endMs != null && endMs > startMs ? toFrame(endMs) : totalFrames;
    if (to <= from) return new Float32Array(0);
    return decoded.data.subarray(from * channels, to * channels);
  }

  private resolvePlaybackRate(payload: AudioPlayEncodedPayload, sampleRate: number): number {
    if (payload.playbackRateHz && sampleRate > 0) {
      return payload.playbackRateHz / sampleRate;
    }
    return payload.playbackRate ?? 1;
  }

  private cloneArrayBuffer(data: Uint8Array): ArrayBuffer {
    // Convert to ArrayBuffer (may be SharedArrayBuffer from worker)
    const buffer = data.buffer instanceof SharedArrayBuffer 
      ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) 
      : data.buffer;
    
    if (data.byteOffset === 0 && data.byteLength === buffer.byteLength) {
      return buffer.slice(0) as ArrayBuffer;
    }
    return buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  }

  private interleave(buffer: AudioBuffer): Float32Array {
    const channels = buffer.numberOfChannels;
    const frames = buffer.length;
    const out = new Float32Array(frames * channels);
    for (let ch = 0; ch < channels; ch++) {
      const src = buffer.getChannelData(ch);
      for (let i = 0; i < frames; i++) {
        out[i * channels + ch] = src[i];
      }
    }
    return out;
  }

  private shouldStreamEncoded(payload: AudioPlayEncodedPayload): boolean {
    if (payload.stream) return true;
    if (payload.mimeType === AUDIO_MIME_TYPES.mp3 || payload.mimeType === AUDIO_MIME_TYPES.ogg) return true;
    const container = sniffAudioContainer(new BufferSource(payload.data));
    return container === "mp3" || container === "ogg";
  }

  private async playEncodedStreaming(payload: AudioPlayEncodedPayload): Promise<void> {
    if (!this.context) return;
    this.dropSource(payload.id);

    const mimeType = payload.mimeType ?? AUDIO_MIME_TYPES.mp3;
    // Blob takes an ArrayBufferView directly and copies once internally. Only a
    // SharedArrayBuffer-backed view needs a detour — a CD track is tens of MB, and an
    // extra transient copy per track change lands on the main thread exactly where the
    // frame loop can least afford the GC spike.
    const blobSource: BlobPart = payload.data.buffer instanceof SharedArrayBuffer
      ? new Uint8Array(this.cloneArrayBuffer(payload.data))
      : (payload.data as unknown as BlobPart);
    const blob = new Blob([blobSource], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const element = new Audio();
    element.preload = "auto";
    element.src = url;

    const sourceNode = this.context.createMediaElementSource(element);
    const gainNode = this.context.createGain();
    const panNode = this.context.createStereoPanner();
    gainNode.gain.value = payload.volume ?? 1;
    panNode.pan.value = payload.pan ?? 0;
    sourceNode.connect(gainNode).connect(panNode).connect(this.masterGain ?? this.context.destination);

    const loopCount = typeof payload.loopCount === "number" ? payload.loopCount : 1;
    const loopsRemaining = loopCount <= 0 ? Infinity : Math.max(1, loopCount);
    element.loop = loopsRemaining === Infinity;

    const sampleRate = this.encodedSampleRate(payload.data);
    if (payload.playbackRateHz && sampleRate) {
      element.playbackRate = payload.playbackRateHz / sampleRate;
    } else {
      element.playbackRate = payload.playbackRate ?? 1;
    }

    const startTime = Math.max(0, (payload.startOffsetMs ?? 0) / 1000);
    const endTime = typeof payload.endOffsetMs === "number"
      && payload.endOffsetMs > (payload.startOffsetMs ?? 0)
      ? payload.endOffsetMs / 1000
      : null;

    const reportPosition = () => {
      const source = this.encodedSources.get(payload.id);
      if (source?.element !== element) return;
      // Until the start offset has been attempted, element time says nothing about where
      // playback will actually begin — reporting it would tell the caller "0" for a
      // mid-track start that is about to succeed.
      if (!source.startApplied) return;
      const rate = source?.sampleRate ?? this.context?.sampleRate ?? 44100;
      if (this.onPosition && Number.isFinite(element.currentTime)) {
        this.onPosition(payload.id, Math.floor(element.currentTime * rate), source.loopsRemaining === Infinity ? 0 : source.loopsRemaining, source.generation);
      }
      // A "play to" boundary inside the stream is the end of playback as far as
      // the caller is concerned — the element itself would keep going.
      if (source?.endTime != null && element.currentTime >= source.endTime) {
        this.handleEncodedEnded(payload.id);
      }
    };

    const source: EncodedSource = {
      element,
      startPending: true,
      url,
      sourceNode,
      gainNode,
      panNode,
      loopsRemaining,
      generation: payload.generation,
      sampleRate: payload.positionRateHz ?? sampleRate ?? undefined,
      positionHandler: reportPosition,
      startTime,
      startApplied: startTime <= 0,
      loopTime: typeof payload.loopRestartMs === "number" ? Math.max(0, payload.loopRestartMs / 1000) : startTime,
      endTime,
      origin: payload.origin ?? UNKNOWN_ORIGIN,
      tap: null,
    };
    this.encodedSources.set(payload.id, source);
    if (this.ledger) this.openTap(source, this.ledger.addSource(source.origin));

    element.addEventListener("ended", () => {
      if (this.encodedSources.get(payload.id) === source) this.handleEncodedEnded(payload.id);
    });
    element.addEventListener("timeupdate", reportPosition);
    element.addEventListener("seeking", reportPosition);
    element.addEventListener("seeked", reportPosition);
    // A container the browser accepts into a Blob but cannot decode fires `error` and
    // never `ended`, and element.play() does not reject for it — without these the
    // caller waits for a completion that can never arrive.
    element.addEventListener("error", () => {
      const err = element.error;
      this.failEncodedSource(payload.id, err ? `media error ${err.code}: ${err.message}` : "media error");
    });
    // There is no network behind a blob: URL, so a stall with nothing buffered at all is
    // the same dead end rather than a recoverable hiccup.
    element.addEventListener("stalled", () => {
      if (element.readyState === HTMLMediaElement.HAVE_NOTHING) {
        this.failEncodedSource(payload.id, "media stalled with no data");
      }
    });

    if (startTime > 0) {
      const applyStartOffset = () => {
        try {
          element.currentTime = source.startTime;
        } catch {
          // Seek before the browser has a seekable range — the media is played from 0.
        }
        // Either way the offset is now settled: unblock position reporting so the caller
        // learns the offset that was actually ACHIEVED and can retime its own transport.
        source.startApplied = true;
        reportPosition();
      };
      if (element.readyState >= HTMLMediaElement.HAVE_METADATA) applyStartOffset();
      else element.addEventListener("loadedmetadata", applyStartOffset, { once: true });
    }

    // Resume AudioContext if suspended (user likely already clicked to start the game).
    // Without this the browser logs "AudioContext was not allowed to start" and element.play()
    // may also throw NotAllowedError while the context is still suspended.
    if (!this.userPaused && needsAudioResume(this.context.state)) {
      try {
        const resume = this.context.resume();
        if (source.loopsRemaining === Infinity) await resume;
        else if (await Promise.race([resume, this.followBlockedStream(payload.id, source)])) return;
      } catch {
        // Gesture-gated failure — resume will be retried on next user interaction.
      }
    }

    await this.playStreamElement(payload.id, source);
  }

  private followBlockedStream(id: number, source: EncodedSource): Promise<boolean> {
    source.cancelBlockedWait?.();
    if (source.loopsRemaining === Infinity) return Promise.resolve(false);
    return new Promise(resolve => {
      let last = performance.now(), elapsed = 0;
      const timer = setInterval(() => {
        const now = performance.now(), delta = Math.max(0, now - last) / 1000;
        last = now;
        if (this.userPaused || this.guestPaused.has(id)) return;
        const { duration, currentTime, playbackRate } = source.element;
        elapsed += delta * playbackRate;
        const end = source.endTime ?? duration;
        if (!Number.isFinite(end)) {
          if (elapsed >= 5) this.failEncodedSource(id, "No duration for blocked audio stream");
          return;
        }
        const start = source.startApplied ? currentTime : source.startTime;
        if (start + elapsed < end) return;
        source.cancelBlockedWait?.();
        this.handleEncodedEnded(id);
      }, 50);
      source.cancelBlockedWait = () => {
        clearInterval(timer);
        source.cancelBlockedWait = undefined;
        resolve(true);
      };
    });
  }

  private async playStreamElement(id: number, source: EncodedSource): Promise<void> {
    source.cancelBlockedWait?.();
    if (this.guestPaused.has(id)) {
      // Only the guest's own resume may start it now.
      if (this.encodedSources.get(id) === source) this.pausedEncodedSources.delete(id);
      return;
    }
    // Both context.resume() and play() can settle after a pause or a source swap.
    if (!this.userPaused && this.encodedSources.get(id) === source) {
      const attempt = { cancelledByPause: false };
      source.playAttempt = attempt;
      try {
        await source.element.play();
        // A playing task queued before pause can resolve successfully
        // while the following context.resume() is still pending.
        if (source.playAttempt !== attempt || (attempt.cancelledByPause && !this.userPaused)) return;
      } catch (err) {
        if (this.encodedSources.get(id) !== source || source.playAttempt !== attempt) return;
        if ((err as { name?: string } | null)?.name === "NotAllowedError") {
          this.pausedEncodedSources.add(id);
          void this.followBlockedStream(id, source);
          return;
        }
        const aborted = err instanceof DOMException && err.name === "AbortError";
        if (aborted && attempt.cancelledByPause) return;
        if (!aborted || !this.userPaused) {
          const error = err instanceof Error ? err.message : String(err);
          if (source.startPending) return this.failEncodedSource(id, error);
          if (!this.userPaused) this.pausedEncodedSources.delete(id);
          console.error("BottleShip: Failed to resume encoded source", { id, error });
          return;
        }
      } finally {
        if (source.playAttempt === attempt) source.playAttempt = undefined;
      }
    }

    if (this.userPaused) {
      // pause() only records playing elements. Queue a still-paused first play too.
      if (this.encodedSources.get(id) === source) this.pausedEncodedSources.add(id);
      await this.pause();
      return;
    }
    if (this.encodedSources.get(id) !== source) return;
    this.pausedEncodedSources.delete(id);
    if (source.startPending) {
      source.startPending = false;
      this.ledger?.elementStarted(source.origin);
      this.onStatusChange?.(id, "started");
    }
  }

  /** Tear down a failed stream and tell the caller once. */
  private failEncodedSource(id: number, error: string): void {
    const source = this.encodedSources.get(id);
    if (!source) return;
    console.error("BottleShip: Audio stream failed", { id, error });
    this.cleanupEncodedSource(id);
    this.reportError(id, source.origin, error);
  }

  private handleEncodedEnded(id: number): void {
    const source = this.encodedSources.get(id);
    if (!source) return;
    if (source.loopsRemaining === Infinity) return;
    if (source.loopsRemaining > 1) {
      source.loopsRemaining -= 1;
      source.element.currentTime = source.loopTime;
      source.positionHandler?.();
      void this.playStreamElement(id, source);
      return;
    }
    this.cleanupEncodedSource(id);
    this.origins.delete(id);
    if (this.onEnded) {
      this.onEnded(id);
    }
  }

  private cleanupEncodedSource(id: number): void {
    const source = this.encodedSources.get(id);
    if (!source) return;
    source.cancelBlockedWait?.();
    if (source.positionHandler) {
      source.element.removeEventListener("timeupdate", source.positionHandler);
      source.element.removeEventListener("seeking", source.positionHandler);
      source.element.removeEventListener("seeked", source.positionHandler);
    }
    // Drop the map entry before tearing the element down: clearing src can queue an
    // `error` event, and the membership check is what stops it re-entering here.
    this.encodedSources.delete(id);
    this.pausedEncodedSources.delete(id);
    source.element.pause();
    source.element.src = "";
    URL.revokeObjectURL(source.url);
    this.closeTap(source);
    source.sourceNode.disconnect();
    source.gainNode.disconnect();
    source.panNode.disconnect();
  }

  private buildDecodeKey(payload: AudioPlayEncodedPayload): string {
    const mime = payload.mimeType ?? "application/octet-stream";
    const sig = this.hashBytes(payload.data);
    return `${mime}:${payload.data.byteLength}:${sig}`;
  }

  private async decodeWithCache(key: string, data: ArrayBuffer): Promise<DecodedAudio> {
    const cached = this.decodeCache.get(key);
    if (cached) return cached;

    let inflight = this.inflightDecodes.get(key);
    if (!inflight) {
      inflight = (async () => {
        try {
          console.log("BottleShip: Starting decodeAudioData", { key, bytes: data.byteLength });
          const decoded = await this.context!.decodeAudioData(data);
          const interleaved = this.interleave(decoded);
          const value = {
            data: interleaved,
            channels: decoded.numberOfChannels,
            sampleRate: decoded.sampleRate
          };
          console.log("BottleShip: decodeAudioData finished", {
            key,
            channels: value.channels,
            sampleRate: value.sampleRate,
            frames: Math.floor(interleaved.length / Math.max(1, value.channels))
          });
          if (interleaved.byteLength <= MAX_CACHE_BYTES) {
            this.decodeCache.set(key, value);
          } else {
            console.log("BottleShip: Audio decode cache skipped (too large)", {
              bytes: interleaved.byteLength,
              channels: value.channels,
              sampleRate: value.sampleRate
            });
          }
          return value;
        } catch (err) {
          console.error("BottleShip: decodeAudioData failed", { key, bytes: data.byteLength, err });
          throw err;
        }
      })();
      this.inflightDecodes.set(key, inflight);
    }

    try {
      return await inflight;
    } finally {
      this.inflightDecodes.delete(key);
    }
  }

  private hashBytes(data: Uint8Array): string {
    let hash = 2166136261;
    const maxProbe = 4096;
    const len = data.length;
    const headLen = Math.min(len, maxProbe);
    for (let i = 0; i < headLen; i++) {
      hash ^= data[i];
      hash = Math.imul(hash, 16777619);
    }
    if (len > headLen) {
      const tailStart = Math.max(headLen, len - maxProbe);
      for (let i = tailStart; i < len; i++) {
        hash ^= data[i];
        hash = Math.imul(hash, 16777619);
      }
    }
    return (hash >>> 0).toString(16);
  }

  /** Source rate from the stream's own headers — never the device's; a position
   *  reported against the wrong rate drifts by exactly their ratio. */
  private encodedSampleRate(data: Uint8Array): number | null {
    return probeAudio(new BufferSource(data))?.sampleRate || null;
  }
}
