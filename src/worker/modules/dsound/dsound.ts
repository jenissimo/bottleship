import { IModule } from "../../core/module";
import { StalledOutput } from "../../core/audio/stalled-output";
import { Process } from "../../core/process";
import { ThunkImplementation, ThunkResult, X86Context } from "../../core/thunking/thunk-dispatcher";
import { Logger, LogCategory } from "../../core/logger";
import { createVTablesFromDescriptor, VTableInfo } from "../../api/adapters/module-adapter";
import { dsoundModule } from "../../api/dsound.api";
import { System } from "../../core/system";
import { allocateComObject, freeComObject } from "../../core/com/com-memory";
import { TimerKind } from "../../core/scheduler/types";
import { TimeService } from "../../runtime/time";
import { hostStall } from "../../runtime/host-stall";
import { pickDefined, savestateParticipants, savestatesEnabled, stateKeys, type FieldPolicy } from "../../savestate/participant";
import { CaptureRefusal } from "../../savestate/object-codecs";
import type { SaveValue } from "../../savestate/value-codec";
import {
    createAudioRingBuffer,
    writeRingData,
    setCtrl,
    getCtrl,
    ctrlView,
    CTRL_PLAY_CURSOR,
    CTRL_WRITE_CURSOR,
    CTRL_SAMPLE_RATE,
    CTRL_BLOCK_ALIGN,
    CTRL_STATE,
    CTRL_LOOP_MODE,
    CTRL_VOLUME,
    CTRL_PAN,
    CTRL_FREQUENCY,
    CTRL_DATA_LENGTH,
    CTRL_STOP_REQUESTED,
    CTRL_FLAGS,
    CTRL_RESERVED,
    CTRL_BLOCK_BYTES,
    FLAG_CIRCULAR,
    FLAG_STREAMING,
    FLAG_HOST_HOLD,
    MIX_HISTORY_FRAMES,
    STATE_STOPPED,
    STATE_PLAYING,
    STATE_PAUSED,
    CTRL_3D_POS_X,
    CTRL_3D_POS_Y,
    CTRL_3D_POS_Z,
    CTRL_3D_VEL_X,
    CTRL_3D_VEL_Y,
    CTRL_3D_VEL_Z,
    CTRL_3D_MIN_DIST,
    CTRL_3D_MAX_DIST,
    CTRL_3D_MODE,
    CTRL_3D_CONE_INNER,
    CTRL_3D_CONE_OUTER,
    CTRL_3D_CONE_ORI_X,
    CTRL_3D_CONE_ORI_Y,
    CTRL_3D_CONE_ORI_Z,
    CTRL_3D_CONE_OUTVOL,
    CTRL_3D_FLAGS,
    floatToI32,
    i32ToFloat,
    setCtrlFloat,
    createListenerSab,
    LCTRL_POS_X,
    LCTRL_POS_Y,
    LCTRL_POS_Z,
    LCTRL_VEL_X,
    LCTRL_VEL_Y,
    LCTRL_VEL_Z,
    LCTRL_FRONT_X,
    LCTRL_FRONT_Y,
    LCTRL_FRONT_Z,
    LCTRL_TOP_X,
    LCTRL_TOP_Y,
    LCTRL_TOP_Z,
    LCTRL_DIST_FACTOR,
    LCTRL_ROLLOFF_FACTOR,
    LCTRL_DOPPLER_FACTOR,
} from "../../../audio/audio-ring-buffer";
import { ensureAudioStatsSab } from "../audio-stats-sab";
import { Mem } from "../../core/memory/mem-accessor";
import { isValidAddress } from "../../core/memory/address-guard";
import { registerHostRing, reportSoundFailure, setHostRingOrigin, type SoundOrigin } from "../../core/audio/host-audio";

const DSOUND_ORIGIN: SoundOrigin = { api: "DirectSound" };

const DS_OK = 0;
const DSERR_INVALIDPARAM = 0x88780007;
const DSBPLAY_LOOPING = 0x00000001;
const DSBSTATUS_PLAYING = 0x00000001;
const DSBSTATUS_BUFFERLOST = 0x00000002;
const DSBSTATUS_LOOPING = 0x00000004;
const E_POINTER = 0x80004003;
const E_NOINTERFACE = 0x80004002;
const DSOUND_AUDIO_ID_BASE = 0x40000000;
const DSBLOCK_FROMWRITECURSOR = 0x1;
const DSBLOCK_ENTIREBUFFER = 0x2;
const DSBPN_OFFSETSTOP = 0xFFFFFFFF;
const DSSCL_WRITEPRIMARY = 4;
const DSBCAPS_PRIMARYBUFFER = 0x00000001;
const DSBCAPS_LOCHARDWARE = 0x00000004;
const DSBCAPS_LOCDEFER = 0x00040000;
const DSBCAPS_LOCSOFTWARE = 0x00000008;
const DSBCAPS_CTRL3D = 0x00000010;
const DSBCAPS_CTRLFREQUENCY = 0x00000020;
const DSBCAPS_CTRLPAN = 0x00000040;
const DSBCAPS_CTRLVOLUME = 0x00000080;
const DSBCAPS_CTRLPOSITIONNOTIFY = 0x00000100;
const DSERR_UNSUPPORTED = 0x80004001;
const DSERR_INVALIDCALL = 0x88780032;
const DSERR_CONTROLUNAVAIL = 0x8878001e;
/** DSFXR_* (dsound.h): PRESENT=0 … UNKNOWN=5. Zero is the SUCCESS value here. */
const DSFXR_UNKNOWN = 5;
const DSERR_BADFORMAT = 0x88780064;
const DSERR_NODRIVER = 0x88780078;
const DSERR_BUFFERLOST_HR = 0x88780096;
const DSERR_ALREADYINITIALIZED = 0x88780082;
const DSERR_OBJECTNOTFOUND = 0x88781161;
/** CLASS_E_NOAGGREGATION. */
const DSERR_NOAGGREGATION = 0x80040110;
const E_INVALIDARG = 0x80070057;
/** Data1 of the IIDs IDirectSoundFullDuplex::QueryInterface answers for. */
const IID_IUNKNOWN_D1 = 0x00000000;
const IID_IDIRECTSOUNDFULLDUPLEX_D1 = 0xEDCB4C7A;
const IID_IDIRECTSOUND_D1 = 0x279AFA83;
const IID_IDIRECTSOUND8_D1 = 0xC50A7E93;
const IID_IDIRECTSOUNDCAPTURE_D1 = 0xB0210781;
const DSBVOLUME_MIN = -10000;
const DSBVOLUME_MAX = 0;
const WAVE_FORMAT_PCM = 0x0001;
const WAVE_FORMAT_IEEE_FLOAT = 0x0003;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
const DSCCAPS_SIZE = 16;
const DSCCAPS_CERTIFIED = 0x00000040;
const DSCBCAPS_SIZE = 20;
const DSCBSTATUS_CAPTURING = 0x00000001;
const DSCBSTATUS_LOOPING = 0x00000002;
const DSCBSTART_LOOPING = 0x00000001;
const GUID_DEFAULT_PLAYBACK = [0xDEF00000, 0x9C6D, 0x47ED, 0xAA, 0xF1, 0x4D, 0xDA, 0x8F, 0x2B, 0x5C, 0x03] as const;
const GUID_DEFAULT_CAPTURE = [0xDEF00001, 0x9C6D, 0x47ED, 0xAA, 0xF1, 0x4D, 0xDA, 0x8F, 0x2B, 0x5C, 0x03] as const;
const GUID_DEFAULT_VOICE_PLAYBACK = [0xDEF00002, 0x9C6D, 0x47ED, 0xAA, 0xF1, 0x4D, 0xDA, 0x8F, 0x2B, 0x5C, 0x03] as const;
const GUID_DEFAULT_VOICE_CAPTURE = [0xDEF00003, 0x9C6D, 0x47ED, 0xAA, 0xF1, 0x4D, 0xDA, 0x8F, 0x2B, 0x5C, 0x03] as const;
const DSBFREQUENCY_MIN = 100;
const DSBFREQUENCY_MAX = 200000;
const DSBSTATUS_LOCSOFTWARE = 0x00000010;
const DSSPEAKER_STEREO = 4;
const DSSPEAKER_GEOMETRY_WIDE = 0x14;
const DEFAULT_SPEAKER_CONFIG = DSSPEAKER_STEREO | (DSSPEAKER_GEOMETRY_WIDE << 16);
const DSCAPS_SIZE = 96;
const DS3D_IMMEDIATE = 0x00000000;
const DS3D_DEFERRED = 0x00000001;
const DS3DMODE_NORMAL = 0x00000000;
const DS3DMODE_HEAD_RELATIVE = 0x00000001;
const DS3DMODE_DISABLE = 0x00000002;

// DSCAPS flags
const DSCAPS_PRIMARYMONO = 0x00000001;
const DSCAPS_PRIMARYSTEREO = 0x00000002;
const DSCAPS_PRIMARY8BIT = 0x00000004;
const DSCAPS_PRIMARY16BIT = 0x00000008;
const DSCAPS_CONTINUOUSRATE = 0x00000010;
const DSCAPS_CERTIFIED = 0x00000040;
const DSCAPS_SECONDARYMONO = 0x00000100;
const DSCAPS_SECONDARYSTEREO = 0x00000200;
const DSCAPS_SECONDARY8BIT = 0x00000400;
const DSCAPS_SECONDARY16BIT = 0x00000800;

type DSoundObjectType =
    | "IDirectSound8"
    | "IDirectSoundBuffer8"
    | "IDirectSoundNotify"
    | "IDirectSoundCapture"
    | "IDirectSoundCaptureBuffer8"
    | "IDirectSound3DListener"
    | "IDirectSound3DBuffer"
    | "IDirectSoundFullDuplex";

type SoundFormat = {
    channels: number;
    sampleRate: number;
    bitsPerSample: number;
    blockAlign: number;
    avgBytesPerSec: number;
};

type Ds3dState = {
    posX: number; posY: number; posZ: number;
    velX: number; velY: number; velZ: number;
    minDist: number; maxDist: number;
    mode: number;
    coneInner: number; coneOuter: number;
    coneOriX: number; coneOriY: number; coneOriZ: number;
    coneOutVol: number;
};

function defaultDs3dState(): Ds3dState {
    return {
        posX: 0, posY: 0, posZ: 0,
        velX: 0, velY: 0, velZ: 0,
        minDist: 1.0, maxDist: 1e9,
        mode: DS3DMODE_NORMAL,
        coneInner: 360, coneOuter: 360,
        coneOriX: 0, coneOriY: 0, coneOriZ: 1.0,
        coneOutVol: 0,
    };
}

// Software-mixer premix depth: BottleShip's model of the write-cursor lead on a
// LOCSOFTWARE buffer. The DirectSound docs (IDirectSoundBuffer::GetCurrentPosition) say
// only that data between the play and write cursors is already committed and must not be
// changed; how far the write cursor leads is not documented. We model the lead as a
// premixed region that restarts short after a remix and grows on every refresh toward a
// ceiling (45 ms rising to 200 ms with an increment that grows by 2 ms per step), with
// refreshes spaced at half the premixed region, bounded by the next notification.
// These parameters are a model, not a published Windows constant; re-validate them
// against a cursor capture on real Windows before relying on exact values.
const PREMIX_MIN_MS = 45;
const PREMIX_MAX_MS = 200;
/** Ramp increment growth per refresh: step starts here and grows by the same amount. */
const PREMIX_STEP_MS = 2;
/** Play-cursor ramp speed relative to the nominal byte rate (see smoothedPlayCursor). */
const SMOOTH_RAMP_SPEEDUP = 1.1;
/** Extra ramp speed while draining a lag larger than half the write-cursor lead. */
const SMOOTH_CATCHUP_SPEEDUP = 2;
/** The most lag one query wins back. */
const SMOOTH_CATCHUP_MAX_MS = 20;
/** Queries closer than this are one poll, not a cadence (see capCursorStep). */
const CURSOR_QUERY_BURST_MS = 0.2;
/** How many typical query gaps the reported cursor may advance in one step. */
const CURSOR_STEP_TYPICAL_GAPS = 3;
/** Query gaps the typical gap is the median of. */
const CURSOR_GAP_WINDOW = 16;
/** Lock sizes the app's write granularity is the median of. */
const CURSOR_LOCK_WINDOW = 8;
/** Output latency behind the reported play cursor on a looping buffer (see hostLatencyBytes). */
const HOST_LATENCY_MS = 120;
/** How long after a host stall a held stream waits for the app's next write (see onHostStall). */
const HOST_HOLD_RELEASE_MS = 100;
/** Buffers up to this size get a multi-lap host ring (see ringBytesFor). */
const RING_LAPS_MAX_BYTES = 1 << 20;

/**
 * Host ring size for a buffer: whole laps of it, enough to queue the host latency on top of
 * the one lap the app may write ahead. A multiple of the buffer, so a ring position modulo
 * the buffer size is the buffer position. A large buffer keeps one lap: its premix lead
 * already outlasts a host pause.
 */
function ringBytesFor(bytes: number, format: SoundFormat): number {
    if (bytes <= 0 || bytes > RING_LAPS_MAX_BYTES) return bytes;
    const latency = Math.round((format.sampleRate * HOST_LATENCY_MS) / 1000) * Math.max(1, format.blockAlign);
    return (Math.floor((bytes + latency) / bytes) + 1) * bytes;
}

/** Median of the first `n` values of `values`, sorted in `scratch` (no allocation). */
function medianOf(values: Float64Array, n: number, scratch: Float64Array): number {
    for (let i = 0; i < n; i++) {
        const v = values[i];
        let j = i - 1;
        while (j >= 0 && scratch[j] > v) { scratch[j + 1] = scratch[j]; j--; }
        scratch[j + 1] = v;
    }
    return scratch[n >> 1];
}

type ApiCursorCache = {
    sab: SharedArrayBuffer;
    ctrl: Int32Array;
    now: number;
    raw: number;
    ctrlFlags: number;
    frequency: number;
    isLooping: boolean;
    streamed: boolean | undefined;
    ring: number;
    bytes: number;
    format: SoundFormat;
    premixAdvancedAtMs: number | undefined;
    reportedLeadBytes: number | undefined;
    smoothRawCursor: number | undefined;
    stepLastCursor: number | undefined;
    trailRaw: number | undefined;
    debugFlags: number;
    playCursor: number;
    writeCursor: number;
};

// @transient(progress of the host's sound output, observed again after a load)
const stalledOutput = new StalledOutput();

// @transient(the last GetCurrentPosition answer per live buffer, answered again from the ring after a load)
const apiCursorCaches = new WeakMap<object, ApiCursorCache>();

// @transient(writeSpanToLaps: the run of spans an app wrote back to back since its last cursor query -- its start, bytes so far, end, and that query's time; a load starts a new run)
const spanChains = new WeakMap<object, { start: number; bytes: number; end: number; queryAt: number | undefined }>();
// @transient(DirectMusic sinks re-register on start and restore)
const mixerFedBuffers = new WeakSet<SoundBuffer>();

function apiDebugFlags(): number {
    const g = globalThis as {
        __noHostLatency?: boolean; __noCursorSmoothing?: boolean;
        __noCursorCatchup?: boolean; __noCursorStepCap?: boolean; __detAudio?: unknown;
    };
    return (g.__noHostLatency ? 2 : 0) | (g.__noCursorSmoothing ? 4 : 0)
        | (g.__noCursorCatchup ? 8 : 0) | (g.__noCursorStepCap ? 16 : 0) | (g.__detAudio === true ? 32 : 0);
}

type SoundLock = {
    offset: number;
    firstSize: number;
    secondSize: number;
    flags: number;
    requestedBytes: number;
};

type SoundBuffer = {
    id: number;
    bytes: number;
    format: SoundFormat;
    flags: number; // DSBCAPS creation flags
    ptr: number;
    currentPosition: number;
    volume: number; // linear 0..1
    volumeDb: number; // dB value (-10000..0)
    pan: number; // -10000..10000
    frequency: number;
    playbackRate: number;
    isPlaying: boolean;
    isLooping: boolean;
    // Deterministic-audio diagnostic (§B#5): virtual-time anchor + byte position at the
    // moment playback (re)started, so the play cursor can advance by instruction-anchored
    // virtual time instead of the AudioContext wall-clock. Unused in normal operation.
    playAnchorVirtualMs?: number;
    playAnchorByte?: number;
    locks?: SoundLock[];
    /** End cursor of the last guest Unlock write = the KMixer consumption frontier
     *  (how far the app has committed PCM into the ring). */
    lastUnlockCursor?: number;
    /** Cumulative bytes the guest has Unlocked into this buffer over its lifetime.
     *  Used to classify a continuously-refilled STREAM (crosses the buffer size many
     *  times) apart from a write-once static loop (engine/ambience SFX). */
    cumulativeWritten?: number;
    /** Classified as an actively-refilled looping buffer rather than a write-once static
     *  loop. Diagnostics only — see updateStreamFrontier. */
    streamed?: boolean;
    /** Host time of the app's last write to a buffer whose frontier is tracked. */
    streamWroteAtMs?: number;
    /** Software-mixer premix depth in ms; the reported write cursor leads play by it.
     *  Ramped on a timer and reset by a remix — see dsoundLeadBytes. */
    premixMs?: number;
    /** Current ramp increment (grows by PREMIX_STEP_MS per refresh). */
    premixStepMs?: number;
    /** Host time (performance.now) the ramp last advanced. */
    premixAdvancedAtMs?: number;
    /** Lead actually REPORTED as the write cursor, floored so the cursor cannot retract
     *  when the ramp resets — see monotonicLeadBytes. Cleared while not playing. */
    reportedLeadBytes?: number;
    /** Play cursor at the last reported-lead update; its advance is the floor's decay. */
    lastReportedPlayCursor?: number;
    /** Play-cursor smoothing (see smoothedPlayCursor): the last raw worklet cursor seen,
     *  when it was first seen, and the reported cursor the ramp toward it started from. */
    smoothRawCursor?: number;
    smoothRawAtMs?: number;
    smoothFromCursor?: number;
    /** capCursorStep: when and where the cursor was last reported, and the caller's
     *  typical gap between queries. */
    stepLastQueryAt?: number;
    stepLastCursor?: number;
    stepTypicalGapMs?: number;
    /** Recent query gaps (a small ring) the typical gap is the median of. */
    stepGaps?: Float64Array;
    stepGapCount?: number;
    /** Recent Lock sizes: the app's write granularity. */
    stepLockSizes?: Float64Array;
    stepLockCount?: number;
    /** Host ring size: whole laps of the buffer (see ringBytesFor). Absent means one lap. */
    ringBytes?: number;
    /** Ring position the worklet had reached at the last trailRing. */
    trailRaw?: number;
    // Ring buffer (SAB)
    sab: SharedArrayBuffer | null;
    registered: boolean;
    // Notification support (IDirectSoundNotify)
    notifications?: Array<{ offset: number; eventHandle: number }>;
    lastNotifyCursor?: number;
    bufferRefCount: number;
    bufferLost: boolean;
    // 3D audio
    has3D: boolean;
    ds3d: Ds3dState;
    deferredDs3d: Ds3dState | null;
};

export const SOUND_BUFFER_FIELDS = {
    id: 'save', bytes: 'save', format: 'save', flags: 'save', ptr: 'save', currentPosition: 'save', volume: 'save',
    volumeDb: 'save', pan: 'save', frequency: 'save', playbackRate: 'save', isPlaying: 'save', isLooping: 'save',
    playAnchorVirtualMs: 'derive', playAnchorByte: 'derive', locks: 'save', lastUnlockCursor: 'save',
    cumulativeWritten: 'save', streamed: 'save', streamWroteAtMs: 'host', premixMs: 'host', premixStepMs: 'host', premixAdvancedAtMs: 'host',
    reportedLeadBytes: 'host', lastReportedPlayCursor: 'host', smoothRawCursor: 'host', smoothRawAtMs: 'host',
    smoothFromCursor: 'host', stepLastQueryAt: 'host', stepLastCursor: 'host', stepTypicalGapMs: 'host', stepGaps: 'host',
    stepGapCount: 'host', stepLockSizes: 'host', stepLockCount: 'host', ringBytes: 'save', trailRaw: 'host', sab: 'host',
    registered: 'host', notifications: 'save', lastNotifyCursor: 'save', bufferRefCount: 'save', bufferLost: 'save',
    has3D: 'save', ds3d: 'save', deferredDs3d: 'save',
} as const satisfies Record<keyof SoundBuffer, FieldPolicy>;

type SavedSoundBuffer = ReturnType<typeof pickSoundBuffer>;

function pickSoundBuffer(b: SoundBuffer) {
    return pickDefined(b, SOUND_BUFFER_FIELDS);
}

type LockedRingState = {
    pcm: Uint8Array;
    playCursor: number;
    writeCursor: number;
    streaming: boolean;
    shownCursor?: number;
    trailCursor?: number;
};

export interface DSoundState {
    objects: Array<{ ptr: number; type: string; refCount: number; isDs8: boolean; duplex: { ds: number; dsc: number } | null; buffer: SavedSoundBuffer | null; ring: boolean; lockedRing?: LockedRingState; device?: number }>;
    nextBufferId: number;
    notifyTimerId: number | null;
    primaryByDevice: Array<[number, number]>;
    speakerConfig: number;
    listener: Record<string, number>;
    deferredListener: Record<string, number> | null;
}

export const DSOUND_FIELDS = {
    name: 'transient', exports: 'host', process: 'host', objects: 'save', vtables: 'derive', nextBufferId: 'save',
    notifyTimerId: 'save', primaryByDevice: 'save', speakerConfig: 'save', dbgAudioCalls: 'transient', bufferLifeRing: 'transient',
    hostHoldTimer: 'transient', dbgLockTrace: 'transient', listenerState: 'save', listenerSab: 'host', deferredListenerState: 'save', stepGapScratch: 'transient',
} as const satisfies Record<string, FieldPolicy>;

export const DSOUND_SCHEMA = {
    module: DSOUND_FIELDS,
    primaryRow: ['deviceObject', 'primaryBuffer'],
    object: stateKeys<DSoundState['objects'][number]>({ ptr: true, type: true, refCount: true, isDs8: true, duplex: true, buffer: true, ring: true, lockedRing: true, device: true }),
    lock: stateKeys<SoundLock>({ offset: true, firstSize: true, secondSize: true, flags: true, requestedBytes: true }),
    lockedRing: stateKeys<LockedRingState>({
        pcm: true, playCursor: true, writeCursor: true, streaming: true, shownCursor: true, trailCursor: true,
    }),
    listener: stateKeys<DSound['listenerState']>({
        posX: true, posY: true, posZ: true, velX: true, velY: true, velZ: true, frontX: true, frontY: true, frontZ: true,
        topX: true, topY: true, topZ: true, distanceFactor: true, rolloffFactor: true, dopplerFactor: true,
    }),
    state: stateKeys<DSoundState>({
        objects: true, nextBufferId: true, notifyTimerId: true, primaryByDevice: true, speakerConfig: true,
        listener: true, deferredListener: true,
    }),
    buffer: SOUND_BUFFER_FIELDS,
} as const;

type CaptureBuffer = {
    bytes: number;
    format: SoundFormat;
    flags: number;
    ptr: number;
    capturePosition: number;
    isCapturing: boolean;
    isLooping: boolean;
};

type DSoundObject = {
    type: DSoundObjectType;
    refCount: number;
    buffer?: SoundBuffer;
    capture?: CaptureBuffer;
    /** For an IDirectSound device object: was it obtained through the IDirectSound8
     *  interface (DirectSoundCreate8 / CoCreateInstance IID_IDirectSound8)? The DX8-only
     *  CreateSoundBuffer validation (3D buffers must be mono; CTRL3D+CTRLPAN forbidden)
     *  applies ONLY to the DS8 interface — the legacy IDirectSound path skips it. */
    isDs8?: boolean;
    /** IDirectSoundFullDuplex: the render and capture devices it owns once initialized. */
    duplex?: { ds: number; dsc: number };
    /** For an IDirectSoundBuffer8 interface: the IDirectSound device object that created
     *  it. The device's last Release destroys every buffer it created (releaseDevice). */
    device?: number;
};

export class DSound implements IModule {
    name = "dsound";
    exports: Record<string, ThunkImplementation> = {};

    private process!: Process;
    private objects: Map<number, DSoundObject> = new Map();
    private vtables: Record<string, VTableInfo> = {};
    private nextBufferId = DSOUND_AUDIO_ID_BASE;
    private notifyTimerId: number | null = null;

    /** Primary buffer COM pointer per DirectSound device object (CreateSoundBuffer
     *  PRIMARYBUFFER). Each device object owns its own primary buffer, created with the
     *  DSBCAPS controls THAT caller asked for; a second request on the same device object
     *  returns the existing one. A process-wide singleton handed a second device object
     *  the first creator's caps — Star Wars Episode I Racer's Smush.dll creates its own
     *  device beside a3dapi.dll's, asks for a CTRLVOLUME primary, and abandons all
     *  cutscene audio when GetVolume on a primary created without it fails. */
    private primaryByDevice = new Map<number, number>();
    private speakerConfig = DEFAULT_SPEAKER_CONFIG;
    /** IDirectSoundBuffer method call counters (dbg.audio()). */
    public dbgAudioCalls = {
        getCurPos: 0,
        getStatus: 0,
        lock: 0,
        unlock: 0,
        play: 0,
        stop: 0,
        entireLock: 0,
        zeroLock: 0,
        fullUnlock: 0,
        overlapUnlock: 0,
        bytesUnlocked: 0,
        lastPlay: -1,
        lastWrite: -1,
    };
    /** Buffer-lifecycle event ring (dbg.audio() / harness audioBuffers). Captures the
     *  rare control-plane calls — Create/Play/Stop/Release/destroy/SetCurrentPosition —
     *  per buffer id + timestamp, so a "stuck looping sample" repro (race→menu) shows
     *  exactly what the guest did (or failed to do) to the droning voice. Not hot-path. */
    private bufferLifeRing: { t: number; ev: string; id: number; loop?: boolean; detail?: string }[] = [];
    private recordLife(ev: string, id: number, loop?: boolean, detail?: string): void {
        this.bufferLifeRing.push({ t: Math.round(performance.now()), ev, id, loop, detail });
        if (this.bufferLifeRing.length > 256) this.bufferLifeRing.shift();
    }
    /** Recent Unlock writes on large buffers (dbg.audio()). */
    private dbgLockTrace: {
        t: number;
        off: number;
        n: number;
        play: number;
        apiWrite: number;
        lastUnlock: number;
        flags: number;
        requestedBytes: number;
        isPlaying: boolean;
        overlapPlay: boolean;
    }[] = [];

    // 3D listener state
    private listenerState = {
        posX: 0, posY: 0, posZ: 0,
        velX: 0, velY: 0, velZ: 0,
        frontX: 0, frontY: 0, frontZ: 1,
        topX: 0, topY: 1, topZ: 0,
        distanceFactor: 1.0, rolloffFactor: 1.0, dopplerFactor: 1.0,
    };
    private listenerSab: SharedArrayBuffer | null = null;
    /** Ends the hold on streams the app has not written to since a host stall. */
    private hostHoldTimer: ReturnType<typeof setTimeout> | undefined;
    private deferredListenerState: typeof DSound.prototype.listenerState | null = null;

    registerSavestate(): () => void {
        return savestateParticipants.add({
            id: 'dsound', version: 5, order: 61, covers: ['dsound'], schema: DSOUND_SCHEMA as unknown as SaveValue,
            migrations: {
                3: {
                    schemaHash: 'd59d33450645191b',
                    migrate: (value) => {
                        const state = value as unknown as DSoundState;
                        return {
                            ...state,
                            objects: state.objects.map(object => object.buffer
                                ? { ...object, buffer: { ...object.buffer, locks: [] } }
                                : object),
                        } as unknown as SaveValue;
                    },
                },
                4: { schemaHash: '377e49a82789f81a', migrate: saved => saved },
            },
            capture: () => {
                try {
                    return this.captureSavestate() as unknown as SaveValue;
                } catch (e) {
                    throw e instanceof CaptureRefusal ? e : new CaptureRefusal(e instanceof Error ? e.message : String(e));
                }
            },
            restore: (saved) => this.restoreSavestate(saved as unknown as DSoundState),
        });
    }

    initialize(process: Process): void {
        this.process = process;
        this.vtables = createVTablesFromDescriptor(this.process, dsoundModule);
        if (savestatesEnabled()) this.registerSavestate();
        hostStall.listen("dsound", (stalled) => this.onHostStall(stalled));

        // Log vtable addresses for debugging
        for (const [name, info] of Object.entries(this.vtables)) {
            Logger.verbose(LogCategory.SYSTEM, `DirectSound: Created vtable ${name} at 0x${info.address.toString(16)} (${info.size} methods)`);
        }

        // Create listener SAB and share with audio worklet
        this.listenerSab = createListenerSab();
        self.postMessage({ type: "audio_listener_sab", payload: { sab: this.listenerSab } });
        ensureAudioStatsSab();
        Logger.log(LogCategory.SYSTEM, `DirectSound: Created 3D listener SAB`);

        // DirectSoundCreate (legacy) and DirectSoundCreate8 share one object shape (the
        // IDirectSound8 vtable is a superset). The ONLY difference we must preserve is the
        // interface generation: DX8-only CreateSoundBuffer validation is gated on it (see
        // CreateSoundBuffer / the `isDs8` field). CoCreateInstance(CLSID_DirectSound) also
        // routes here and passes isDs8 by the requested IID (IID_IDirectSound → false).
        const createDsDevice = (mem: Uint8Array, ppOut: number, isDs8: boolean): number => {
            const vtableAddr = this.vtables.IDirectSound8.address;
            const dsPtr = this.createObject("IDirectSound8", vtableAddr, undefined, undefined, isDs8);
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            if (ppOut) view.setUint32(ppOut, dsPtr, true);
            Logger.verbose(LogCategory.SYSTEM, `DirectSoundCreate${isDs8 ? "8" : ""} -> 0x${dsPtr.toString(16)} (vtable=0x${vtableAddr.toString(16)})`);
            const vtableCheck = view.getUint32(dsPtr, true);
            if (vtableCheck !== vtableAddr) {
                Logger.error(LogCategory.SYSTEM, `DirectSound: VTable mismatch! Expected 0x${vtableAddr.toString(16)}, got 0x${vtableCheck.toString(16)}`);
            }
            return DS_OK;
        };
        // pGuid=args[0], ppDS=args[1], pUnkOuter=args[2].
        this.exports["directsoundcreate8"] = (_ctx, mem, args) => createDsDevice(mem, args[1], true);
        this.exports["directsoundcreate"] = (_ctx, mem, args) => createDsDevice(mem, args[1], false);
        // Exposed so ole32's CoCreateInstance(CLSID_DirectSound) can pick the interface
        // generation from the requested IID instead of always minting a DS8 object.
        (this as unknown as { createDsDevice?: typeof createDsDevice }).createDsDevice = createDsDevice;
        this.exports["ord_1"] = this.exports["directsoundcreate"];
        this.exports["ord_11"] = this.exports["directsoundcreate8"];

        // DirectSoundCaptureCreate[8](pcGuidDevice, ppDSC, pUnkOuter). IDirectSoundCapture8 IS
        // IDirectSoundCapture (dsound.h #define), so both mint the same object; they differ
        // only in whether refusing aggregation clears *ppDSC.
        const createCaptureDevice = (args: number[], clearOnAggregation: boolean): number => {
            const ppDSC = args[1] >>> 0;
            if (!ppDSC || !isValidAddress(ppDSC, 4, "rw")) return DSERR_INVALIDPARAM;
            if (args[2] >>> 0) {
                if (clearOnAggregation) Mem.writeUint32(ppDSC, 0);
                return DSERR_NOAGGREGATION;
            }
            const hr = this.checkCaptureDevice(args[0] >>> 0);
            if (hr !== DS_OK) {
                Mem.writeUint32(ppDSC, 0);
                return hr;
            }
            const dscPtr = this.createObject("IDirectSoundCapture", this.vtables.IDirectSoundCapture.address);
            Mem.writeUint32(ppDSC, dscPtr);
            Logger.log(
                LogCategory.SYSTEM,
                `DirectSoundCaptureCreate -> 0x${dscPtr.toString(16)} (vtable=0x${this.vtables.IDirectSoundCapture.address.toString(16)})`
            );
            return DS_OK;
        };
        this.exports["directsoundcapturecreate"] = (_ctx, _mem, args) => createCaptureDevice(args, false);
        this.exports["directsoundcapturecreate8"] = (_ctx, _mem, args) => createCaptureDevice(args, true);
        this.exports["ord_6"] = this.exports["directsoundcapturecreate"];
        this.exports["ord_12"] = this.exports["directsoundcapturecreate8"];

        // DirectSoundFullDuplexCreate(pcGuidCaptureDevice, pcGuidRenderDevice, pcDSCBufferDesc,
        //   pcDSBufferDesc, hWnd, dwLevel, ppDSFD, ppDSCBuffer8, ppDSBuffer8, pUnkOuter)
        this.exports["directsoundfullduplexcreate"] = (ctx, mem, args) => {
            const ppDSFD = args[6] >>> 0;
            if (!ppDSFD || !isValidAddress(ppDSFD, 4, "rw")) return DSERR_INVALIDPARAM;
            if (args[9] >>> 0) {
                Mem.writeUint32(ppDSFD, 0);
                return DSERR_NOAGGREGATION;
            }
            const dsfd = this.createObject("IDirectSoundFullDuplex", this.vtables.IDirectSoundFullDuplex.address);
            const hr = this.initializeFullDuplex(ctx, mem, [dsfd, ...args.slice(0, 6), args[7] >>> 0, args[8] >>> 0]);
            if (hr !== DS_OK) {
                this.releaseFullDuplex(ctx, mem, dsfd);
                Mem.writeUint32(ppDSFD, 0);
                return hr;
            }
            Mem.writeUint32(ppDSFD, dsfd);
            return DS_OK;
        };
        this.exports["ord_10"] = this.exports["directsoundfullduplexcreate"];

        // IDirectSoundFullDuplex. The one object answers IUnknown and IDirectSoundFullDuplex
        // itself, and hands IDirectSound[8]/IDirectSoundCapture queries to the devices it owns.
        this.exports["IDirectSoundFullDuplex_QueryInterface"] = (ctx, mem, args) => {
            const thisPtr = args[0] >>> 0;
            const riid = args[1] >>> 0;
            const ppv = args[2] >>> 0;
            if (!ppv || !isValidAddress(ppv, 4, "rw")) return E_INVALIDARG;
            const obj = this.objects.get(thisPtr);
            const iid = riid && isValidAddress(riid, 16, "r") ? (Mem.readUint32(riid) ?? 0) : 0;
            if (obj && (iid === IID_IUNKNOWN_D1 || iid === IID_IDIRECTSOUNDFULLDUPLEX_D1)) {
                obj.refCount += 1;
                Mem.writeUint32(ppv, thisPtr);
                return DS_OK;
            }
            if (obj?.duplex && (iid === IID_IDIRECTSOUND_D1 || iid === IID_IDIRECTSOUND8_D1)) {
                return this.exports["IDirectSound8_QueryInterface"]!(ctx, mem, [obj.duplex.ds, riid, ppv]) as number;
            }
            if (obj?.duplex && iid === IID_IDIRECTSOUNDCAPTURE_D1) {
                return this.exports["IDirectSoundCapture_QueryInterface"]!(ctx, mem, [obj.duplex.dsc, riid, ppv]) as number;
            }
            Mem.writeUint32(ppv, 0);
            return E_NOINTERFACE;
        };
        this.exports["IDirectSoundFullDuplex_AddRef"] = (_ctx, _mem, args) => {
            const obj = this.objects.get(args[0] >>> 0);
            if (!obj) return 0;
            obj.refCount += 1;
            return obj.refCount;
        };
        this.exports["IDirectSoundFullDuplex_Release"] = (ctx, mem, args) =>
            this.releaseFullDuplex(ctx, mem, args[0] >>> 0);
        this.exports["IDirectSoundFullDuplex_Initialize"] = (ctx, mem, args) =>
            this.initializeFullDuplex(ctx, mem, args);

        // DirectSoundEnumerateA/W — enumerate audio playback devices.
        //
        // Real DirectSoundEnumerate reports the primary driver (lpGuid=NULL) FIRST, then
        // every actual playback device with its own non-null GUID. A game that selects a
        // device BY GUID needs at least one real, non-null-GUID entry: Max Payne's
        // S_Device enumeration (sndmfc.dll) walks the reported list and picks the first
        // entry whose GUID differs from its internal "Null Audio Device". With ONLY the
        // NULL primary entry it falls back to that null device, so FUN_10001950 returns
        // "success, no card" WITHOUT ever calling CoCreateInstance(CLSID_DirectSound) —
        // the whole sound system stays silent. That in turn freezes the graphic-novel /
        // cutscene fade, whose timeline is gated on the narration audio clock (a stuck
        // clock leaves the fade overlay at full-opaque black over the panel).
        //
        // So we report the primary driver + one concrete device, presenting a real,
        // period-appropriate sound card (mirrors the GeForce GPU adapter approach). The
        // device GUID is DSDEVID_DefaultPlayback so Get/SetDeviceID stay self-consistent;
        // our IDirectSound::Initialize accepts any GUID and maps it to the default output.
        const registerPlaybackEnumerate = (wide: boolean) =>
            (ctx: unknown, _mem: Uint8Array, args: number[]): number | ThunkResult => {
            const lpDSEnumCallback = args[0];
            const lpContext = args[1];
            Logger.log(LogCategory.SYSTEM, `DirectSoundEnumerate${wide ? "W" : "A"}: callback=0x${lpDSEnumCallback.toString(16)}`);
            if (lpDSEnumCallback === 0) return DS_OK;

            const system = System.getInstance();
            if (!system.process || system.isExiting) return DS_OK;
            if (system.process.dispatcher.hasActiveAsyncThunkForThread(system.scheduler?.getCurrentThreadId?.() ?? null)) return DS_OK;
            const callbackManager = system.process.dispatcher.callbackManager;
            if (!callbackManager) return DS_OK;

            // guid=null → the primary-driver entry (lpGuid=NULL); a non-null guid → a real device.
            const devices: Array<{ guid: typeof GUID_DEFAULT_PLAYBACK | null; desc: string }> = [
                { guid: null, desc: "Primary Sound Driver" },
                { guid: GUID_DEFAULT_PLAYBACK, desc: "Sound Blaster Audigy" },
            ];
            const moduleStr = "dsound.dll";
            const allocated: number[] = [];
            const freeAll = (): void => { for (const a of allocated) this.process.memory.free(a); allocated.length = 0; };

            const STACK_CLEANUP = 8; // stdcall (callback, context) = 8 bytes
            callbackManager.saveSuspendedThunkContext(ctx as any, STACK_CLEANUP);

            let idx = 0;
            let firstCallbackId: number | null = null;

            const processNext = (): void => {
                if (idx >= devices.length) return;
                const dev = devices[idx++];

                // Allocate everything FIRST, then take one fresh memory view — alloc can
                // reallocate the backing buffer, so a view taken earlier would be stale.
                const guidPtr = dev.guid ? this.process.memory.alloc(16) : 0;
                if (guidPtr) allocated.push(guidPtr);
                const descPtr = this.process.memory.alloc(wide ? (dev.desc.length + 1) * 2 : dev.desc.length + 1);
                allocated.push(descPtr);
                const modulePtr = this.process.memory.alloc(wide ? (moduleStr.length + 1) * 2 : moduleStr.length + 1);
                allocated.push(modulePtr);

                const m = this.getMemory();
                const v = new DataView(m.buffer, m.byteOffset, m.byteLength);
                if (guidPtr && dev.guid) this.writeGuid(v, guidPtr, dev.guid);
                if (wide) {
                    for (let i = 0; i < dev.desc.length; i++) v.setUint16(descPtr + i * 2, dev.desc.charCodeAt(i), true);
                    v.setUint16(descPtr + dev.desc.length * 2, 0, true);
                    for (let i = 0; i < moduleStr.length; i++) v.setUint16(modulePtr + i * 2, moduleStr.charCodeAt(i), true);
                    v.setUint16(modulePtr + moduleStr.length * 2, 0, true);
                } else {
                    for (let i = 0; i < dev.desc.length; i++) m[descPtr + i] = dev.desc.charCodeAt(i);
                    m[descPtr + dev.desc.length] = 0;
                    for (let i = 0; i < moduleStr.length; i++) m[modulePtr + i] = moduleStr.charCodeAt(i);
                    m[modulePtr + moduleStr.length] = 0;
                }

                // DSEnumCallback(lpGuid, lpcstrDescription, lpcstrModule, lpContext) — stdcall,
                // 4 args = 16 bytes callee cleanup. Returns BOOL: FALSE(0)=stop, TRUE=continue.
                const { callbackId } = callbackManager.invokeCallback(
                    lpDSEnumCallback,
                    [guidPtr, descPtr, modulePtr, lpContext],
                    16,
                    (retVal) => {
                        if ((retVal >>> 0) === 0 || idx >= devices.length) { freeAll(); return DS_OK; }
                        return null; // chain the next device (thunk stays suspended)
                    }
                );
                if (firstCallbackId === null) firstCallbackId = callbackId;

                const invocation = callbackManager.getPendingCallback(callbackId);
                if (invocation) {
                    invocation.enumerationState = {
                        continueEnumeration: processNext,
                        finishEnumeration: () => freeAll(),
                    };
                    // Later callbacks in the chain complete the SAME suspended thunk frame.
                    if (callbackId !== firstCallbackId && firstCallbackId !== null) {
                        const firstInv = callbackManager.getPendingCallback(firstCallbackId);
                        if (firstInv?.thunkContext) invocation.thunkContext = firstInv.thunkContext;
                    }
                }
            };

            processNext();

            return { value: DS_OK, suspendedForCallback: true, callbackId: firstCallbackId ?? 0, stackCleanup: STACK_CLEANUP };
        };
        this.exports["directsoundenumeratea"] = registerPlaybackEnumerate(false);
        this.exports["directsoundenumeratew"] = registerPlaybackEnumerate(true);
        this.exports["ord_2"] = this.exports["directsoundenumeratea"];
        this.exports["ord_3"] = this.exports["directsoundenumeratew"];

        this.exports["getdeviceid"] = (ctx, mem, args) => {
            const guidSrcPtr = args[0] >>> 0;
            const guidDestPtr = args[1] >>> 0;
            if (!guidSrcPtr || !guidDestPtr) return DSERR_INVALIDPARAM;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            if (this.guidEquals(view, guidSrcPtr, GUID_DEFAULT_VOICE_PLAYBACK) ||
                this.guidEquals(view, guidSrcPtr, GUID_DEFAULT_PLAYBACK)) {
                this.writeGuid(view, guidDestPtr, GUID_DEFAULT_PLAYBACK);
                return DS_OK;
            }
            if (this.guidEquals(view, guidSrcPtr, GUID_DEFAULT_VOICE_CAPTURE) ||
                this.guidEquals(view, guidSrcPtr, GUID_DEFAULT_CAPTURE)) {
                this.writeGuid(view, guidDestPtr, GUID_DEFAULT_CAPTURE);
                return DS_OK;
            }
            this.copyGuid(view, guidSrcPtr, guidDestPtr);
            return DS_OK;
        };
        this.exports["ord_9"] = this.exports["getdeviceid"];

        const registerCaptureEnumerate = (wide: boolean) => (ctx: unknown, mem: Uint8Array, args: number[]): number | ThunkResult => {
            const lpCallback = args[0];
            const lpContext = args[1];
            if (!lpCallback) return DSERR_INVALIDPARAM;

            const system = System.getInstance();
            if (!system.process || system.isExiting) return DS_OK;
            if (system.process.dispatcher.hasActiveAsyncThunkForThread(system.scheduler?.getCurrentThreadId?.() ?? null)) return DS_OK;
            const callbackManager = system.process.dispatcher.callbackManager;
            if (!callbackManager) return DS_OK;

            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const descStr = wide ? "Primary Sound Capture Driver" : "Primary Sound Capture Driver\0";
            const moduleStr = wide ? "dsound.dll" : "dsound.dll\0";
            let descPtr: number;
            let modulePtr: number;
            if (wide) {
                descPtr = this.process.memory.alloc((descStr.length + 1) * 2);
                for (let i = 0; i < descStr.length; i++) {
                    view.setUint16(descPtr + i * 2, descStr.charCodeAt(i), true);
                }
                view.setUint16(descPtr + descStr.length * 2, 0, true);
                modulePtr = this.process.memory.alloc((moduleStr.length + 1) * 2);
                for (let i = 0; i < moduleStr.length; i++) {
                    view.setUint16(modulePtr + i * 2, moduleStr.charCodeAt(i), true);
                }
                view.setUint16(modulePtr + moduleStr.length * 2, 0, true);
            } else {
                descPtr = this.process.memory.alloc(descStr.length);
                for (let i = 0; i < descStr.length; i++) mem[descPtr + i] = descStr.charCodeAt(i);
                modulePtr = this.process.memory.alloc(moduleStr.length);
                for (let i = 0; i < moduleStr.length; i++) mem[modulePtr + i] = moduleStr.charCodeAt(i);
            }

            const STACK_CLEANUP = 8;
            callbackManager.saveSuspendedThunkContext(ctx as any, STACK_CLEANUP);
            const { callbackId } = callbackManager.invokeCallback(
                lpCallback,
                [0, descPtr, modulePtr, lpContext],
                16,
                () => {
                    this.process.memory.free(descPtr);
                    this.process.memory.free(modulePtr);
                    return DS_OK;
                }
            );
            return { value: DS_OK, suspendedForCallback: true, callbackId, stackCleanup: STACK_CLEANUP };
        };
        this.exports["directsoundcaptureenumeratea"] = registerCaptureEnumerate(false);
        this.exports["directsoundcaptureenumeratew"] = registerCaptureEnumerate(true);
        this.exports["ord_7"] = this.exports["directsoundcaptureenumeratea"];
        this.exports["ord_8"] = this.exports["directsoundcaptureenumeratew"];

        // IDirectSound8 IUnknown methods (explicit for validator)
        this.exports["IDirectSound8_QueryInterface"] = (ctx, mem, args) => {
            const thisPtr = args[0];
            const ppvObject = args[2];
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            // Guard against a corrupted caller passing ppvObject pointing into a loaded module's
            // non-writable image (observed writing thisPtr into python15.dll .text, where ppvObject
            // was actually a return address). Refuse rather than corrupt guest code.
            if (ppvObject) {
                const mreg = System.getInstance().process?.moduleRegistry;
                const ppvMod = mreg?.getModuleContainingAddress?.(ppvObject >>> 0);
                const ppvWritable = mreg?.isSafeQueryInterfaceOutput?.(ppvObject >>> 0) ?? true;
                if (ppvMod && !ppvWritable) {
                    Logger.error(LogCategory.SYSTEM,
                        `IDirectSound8_QueryInterface: refusing write to 0x${(ppvObject >>> 0).toString(16)} ` +
                        `— inside module image ${ppvMod.name} (non-writable section)`);
                    return E_POINTER;
                }
            }
            if (ppvObject) {
                view.setUint32(ppvObject, thisPtr, true);
            }
            const obj = this.objects.get(thisPtr);
            if (obj) obj.refCount += 1;
            return DS_OK;
        };
        this.exports["IDirectSound8_AddRef"] = (ctx, mem, args) => {
            const obj = this.objects.get(args[0]);
            if (obj) obj.refCount += 1;
            return obj ? obj.refCount : 0;
        };
        this.exports["IDirectSound8_Release"] = (ctx, mem, args) => {
            const ptr = args[0];
            const obj = this.objects.get(ptr);
            if (!obj) return 0;
            obj.refCount -= 1;
            if (obj.refCount <= 0) {
                if (obj.buffer) {
                    this.destroySoundBuffer(obj.buffer);
                }
                this.releaseDeviceBuffers(ptr >>> 0);
                this.objects.delete(ptr);
                freeComObject(this.process.memory, ptr);
            }
            return Math.max(0, obj.refCount);
        };

        // IDirectSoundBuffer8 IUnknown methods (explicit for validator)
        this.exports["IDirectSoundBuffer8_QueryInterface"] = (ctx, mem, args) => {
            const thisPtr = args[0];
            const riidPtr = args[1];
            const ppvObject = args[2];
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

            // Read first DWORD of IID to identify the interface
            const iidData1 = riidPtr ? view.getUint32(riidPtr, true) : 0;

            // IDirectSoundNotify = {B0210783-...}
            if (iidData1 === 0xB0210783) {
                const obj = this.objects.get(thisPtr);
                if (!obj || !obj.buffer || !(obj.buffer.flags & DSBCAPS_CTRLPOSITIONNOTIFY)) {
                    if (ppvObject) view.setUint32(ppvObject, 0, true);
                    return E_NOINTERFACE;
                }
                // Create tear-off notify interface sharing the same buffer
                const notifyPtr = this.createObject("IDirectSoundNotify", this.vtables.IDirectSoundNotify.address, obj.buffer);
                obj.buffer.bufferRefCount++;
                if (ppvObject) view.setUint32(ppvObject, notifyPtr, true);
                Logger.log(LogCategory.SYSTEM, `IDirectSoundBuffer8::QI -> IDirectSoundNotify @0x${notifyPtr.toString(16)}`);
                return DS_OK;
            }

            // IDirectSound3DListener = {279AFA84-...}
            if (iidData1 === 0x279AFA84) {
                const obj = this.objects.get(thisPtr);
                if (!obj || !obj.buffer || !(obj.buffer.flags & 0x10)) { // DSBCAPS_CTRL3D
                    if (ppvObject) view.setUint32(ppvObject, 0, true);
                    return E_NOINTERFACE;
                }
                const listenerPtr = this.createObject("IDirectSound3DListener", this.vtables.IDirectSound3DListener.address, obj.buffer);
                obj.buffer.bufferRefCount++;
                if (ppvObject) view.setUint32(ppvObject, listenerPtr, true);
                Logger.log(LogCategory.SYSTEM, `IDirectSoundBuffer8::QI -> IDirectSound3DListener @0x${listenerPtr.toString(16)}`);
                return DS_OK;
            }

            // IDirectSound3DBuffer = {279AFA86-...}
            if (iidData1 === 0x279AFA86) {
                const obj = this.objects.get(thisPtr);
                if (!obj || !obj.buffer) {
                    if (ppvObject) view.setUint32(ppvObject, 0, true);
                    return E_NOINTERFACE;
                }
                const buf3dPtr = this.createObject("IDirectSound3DBuffer", this.vtables.IDirectSound3DBuffer.address, obj.buffer);
                obj.buffer.bufferRefCount++;
                if (ppvObject) view.setUint32(ppvObject, buf3dPtr, true);
                Logger.log(LogCategory.SYSTEM, `IDirectSoundBuffer8::QI -> IDirectSound3DBuffer @0x${buf3dPtr.toString(16)}`);
                return DS_OK;
            }

            // Accept IUnknown (0x00000000), IDirectSoundBuffer (0x279AFA85), IDirectSoundBuffer8 (0x6825A449)
            const knownIIDs = [0x00000000, 0x279AFA85, 0x6825A449];
            if (!knownIIDs.includes(iidData1)) {
                if (ppvObject) view.setUint32(ppvObject, 0, true);
                Logger.log(LogCategory.SYSTEM, `IDirectSoundBuffer8::QI rejected IID {${iidData1.toString(16)}...}`);
                return E_NOINTERFACE;
            }

            if (ppvObject) {
                view.setUint32(ppvObject, thisPtr, true);
            }
            const obj = this.objects.get(thisPtr);
            if (obj) obj.refCount += 1;
            return DS_OK;
        };
        this.exports["IDirectSoundBuffer8_AddRef"] = (ctx, mem, args) => {
            const obj = this.objects.get(args[0]);
            if (obj) obj.refCount += 1;
            return obj ? obj.refCount : 0;
        };
        this.exports["IDirectSoundBuffer8_Release"] = (ctx, mem, args) => {
            const ptr = args[0];
            const obj = this.objects.get(ptr);
            if (!obj) return 0;
            obj.refCount -= 1;
            if (obj.buffer) {
                this.recordLife("release", obj.buffer.id, undefined,
                    `obj=${obj.refCount} buf=${obj.buffer.bufferRefCount} ptr=0x${(ptr >>> 0).toString(16)}`);
            }
            if (obj.refCount <= 0) {
                for (const [device, primary] of this.primaryByDevice) {
                    if (primary === ptr) this.primaryByDevice.delete(device);
                }
                if (obj.buffer) {
                    obj.buffer.bufferRefCount--;
                    if (obj.buffer.bufferRefCount <= 0) {
                        this.destroySoundBuffer(obj.buffer);
                    }
                }
                this.objects.delete(ptr);
                freeComObject(this.process.memory, ptr);
            }
            return Math.max(0, obj.refCount);
        };

        // IDirectSoundCapture IUnknown methods
        this.exports["IDirectSoundCapture_QueryInterface"] = (ctx, mem, args) => {
            const thisPtr = args[0];
            const ppvObject = args[2];
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            if (ppvObject) {
                view.setUint32(ppvObject, thisPtr, true);
            }
            const obj = this.objects.get(thisPtr);
            if (obj) obj.refCount += 1;
            return DS_OK;
        };
        this.exports["IDirectSoundCapture_AddRef"] = (ctx, mem, args) => {
            const obj = this.objects.get(args[0]);
            if (obj) obj.refCount += 1;
            return obj ? obj.refCount : 0;
        };
        this.exports["IDirectSoundCapture_Release"] = (ctx, mem, args) => {
            const ptr = args[0];
            const obj = this.objects.get(ptr);
            if (!obj) return 0;
            obj.refCount -= 1;
            if (obj.refCount <= 0) {
                this.objects.delete(ptr);
                freeComObject(this.process.memory, ptr);
            }
            return Math.max(0, obj.refCount);
        };

        // IDirectSoundNotify methods
        this.exports["IDirectSoundNotify_QueryInterface"] = (ctx, mem, args) => {
            const thisPtr = args[0];
            const riidPtr = args[1];
            const ppvObject = args[2];
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const iidData1 = riidPtr ? view.getUint32(riidPtr, true) : 0;

            // Accept IUnknown, IDirectSoundBuffer, IDirectSoundBuffer8, IDirectSoundNotify
            const knownIIDs = [0x00000000, 0x279AFA85, 0x6825A449, 0xB0210783];
            if (!knownIIDs.includes(iidData1)) {
                if (ppvObject) view.setUint32(ppvObject, 0, true);
                return E_NOINTERFACE;
            }
            if (ppvObject) view.setUint32(ppvObject, thisPtr, true);
            const obj = this.objects.get(thisPtr);
            if (obj) obj.refCount += 1;
            return DS_OK;
        };
        this.exports["IDirectSoundNotify_AddRef"] = (ctx, mem, args) => {
            const obj = this.objects.get(args[0]);
            if (obj) obj.refCount += 1;
            return obj ? obj.refCount : 0;
        };
        this.exports["IDirectSoundNotify_Release"] = (ctx, mem, args) => {
            const ptr = args[0];
            const obj = this.objects.get(ptr);
            if (!obj) return 0;
            obj.refCount -= 1;
            if (obj.refCount <= 0) {
                if (obj.buffer) {
                    obj.buffer.bufferRefCount--;
                    if (obj.buffer.bufferRefCount <= 0) {
                        this.destroySoundBuffer(obj.buffer);
                    }
                }
                this.objects.delete(ptr);
                freeComObject(this.process.memory, ptr);
            }
            return Math.max(0, obj.refCount);
        };
        this.exports["idirectsoundnotify_setnotificationpositions"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const count = args[1] >>> 0;
            const posPtr = args[2] >>> 0;
            if (!posPtr && count > 0) return DSERR_INVALIDPARAM;

            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const notifications: Array<{ offset: number; eventHandle: number }> = [];
            for (let i = 0; i < count; i++) {
                const offset = view.getUint32(posPtr + i * 8, true);
                const handle = view.getUint32(posPtr + i * 8 + 4, true);
                notifications.push({ offset, eventHandle: handle });
            }
            buffer.notifications = notifications;
            buffer.lastNotifyCursor = undefined;
            Logger.log(LogCategory.SYSTEM, `IDirectSoundNotify::SetNotificationPositions count=${count} offsets=[${notifications.map(n => n.offset === DSBPN_OFFSETSTOP ? "STOP" : n.offset).join(",")}]`);
            return DS_OK;
        };

        // IDirectSound3DListener methods (stubs — no spatialization)
        this.exports["IDirectSound3DListener_QueryInterface"] = (ctx, mem, args) => {
            const thisPtr = args[0];
            const riidPtr = args[1];
            const ppvObject = args[2];
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const iidData1 = riidPtr ? view.getUint32(riidPtr, true) : 0;
            const knownIIDs3DL = [0x00000000, 0x279AFA84];
            if (!knownIIDs3DL.includes(iidData1)) {
                if (ppvObject) view.setUint32(ppvObject, 0, true);
                return E_NOINTERFACE;
            }
            if (ppvObject) view.setUint32(ppvObject, thisPtr, true);
            const obj = this.objects.get(thisPtr);
            if (obj) obj.refCount += 1;
            return DS_OK;
        };
        this.exports["IDirectSound3DListener_AddRef"] = (ctx, mem, args) => {
            const obj = this.objects.get(args[0]);
            if (obj) obj.refCount += 1;
            return obj ? obj.refCount : 0;
        };
        this.exports["IDirectSound3DListener_Release"] = (ctx, mem, args) => {
            const ptr = args[0];
            const obj = this.objects.get(ptr);
            if (!obj) return 0;
            obj.refCount -= 1;
            if (obj.refCount <= 0) {
                if (obj.buffer) {
                    obj.buffer.bufferRefCount--;
                    if (obj.buffer.bufferRefCount <= 0) {
                        this.destroySoundBuffer(obj.buffer);
                    }
                }
                this.objects.delete(ptr);
                freeComObject(this.process.memory, ptr);
            }
            return Math.max(0, obj.refCount);
        };
        this.exports["idirectsound3dlistener_getallparameters"] = (ctx, mem, args) => {
            const outPtr = args[1];
            if (!outPtr) return DSERR_INVALIDPARAM;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const ls = this.listenerState;
            view.setUint32(outPtr, 64, true);
            view.setFloat32(outPtr + 4, ls.posX, true);
            view.setFloat32(outPtr + 8, ls.posY, true);
            view.setFloat32(outPtr + 12, ls.posZ, true);
            view.setFloat32(outPtr + 16, ls.velX, true);
            view.setFloat32(outPtr + 20, ls.velY, true);
            view.setFloat32(outPtr + 24, ls.velZ, true);
            view.setFloat32(outPtr + 28, ls.frontX, true);
            view.setFloat32(outPtr + 32, ls.frontY, true);
            view.setFloat32(outPtr + 36, ls.frontZ, true);
            view.setFloat32(outPtr + 40, ls.topX, true);
            view.setFloat32(outPtr + 44, ls.topY, true);
            view.setFloat32(outPtr + 48, ls.topZ, true);
            view.setFloat32(outPtr + 52, ls.distanceFactor, true);
            view.setFloat32(outPtr + 56, ls.rolloffFactor, true);
            view.setFloat32(outPtr + 60, ls.dopplerFactor, true);
            return DS_OK;
        };
        this.exports["idirectsound3dlistener_getdistancefactor"] = (ctx, mem, args) => {
            const outPtr = args[1];
            if (outPtr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setFloat32(outPtr, this.listenerState.distanceFactor, true);
            }
            return DS_OK;
        };
        this.exports["idirectsound3dlistener_getdopplerfactor"] = (ctx, mem, args) => {
            const outPtr = args[1];
            if (outPtr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setFloat32(outPtr, this.listenerState.dopplerFactor, true);
            }
            return DS_OK;
        };
        this.exports["idirectsound3dlistener_getorientation"] = (ctx, mem, args) => {
            // Two independent D3DVECTOR out-pointers, not one 6-float block.
            const frontPtr = args[1];
            const topPtr = args[2];
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const ls = this.listenerState;
            if (frontPtr) {
                view.setFloat32(frontPtr, ls.frontX, true);
                view.setFloat32(frontPtr + 4, ls.frontY, true);
                view.setFloat32(frontPtr + 8, ls.frontZ, true);
            }
            if (topPtr) {
                view.setFloat32(topPtr, ls.topX, true);
                view.setFloat32(topPtr + 4, ls.topY, true);
                view.setFloat32(topPtr + 8, ls.topZ, true);
            }
            return DS_OK;
        };
        this.exports["idirectsound3dlistener_getposition"] = (ctx, mem, args) => {
            const outPtr = args[1];
            if (outPtr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                const ls = this.listenerState;
                view.setFloat32(outPtr, ls.posX, true);
                view.setFloat32(outPtr + 4, ls.posY, true);
                view.setFloat32(outPtr + 8, ls.posZ, true);
            }
            return DS_OK;
        };
        this.exports["idirectsound3dlistener_getrollofffactor"] = (ctx, mem, args) => {
            const outPtr = args[1];
            if (outPtr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setFloat32(outPtr, this.listenerState.rolloffFactor, true);
            }
            return DS_OK;
        };
        this.exports["idirectsound3dlistener_getvelocity"] = (ctx, mem, args) => {
            const outPtr = args[1];
            if (outPtr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                const ls = this.listenerState;
                view.setFloat32(outPtr, ls.velX, true);
                view.setFloat32(outPtr + 4, ls.velY, true);
                view.setFloat32(outPtr + 8, ls.velZ, true);
            }
            return DS_OK;
        };
        this.exports["idirectsound3dlistener_setallparameters"] = (ctx, mem, args) => {
            const inPtr = args[1];
            const dwApply = args[2] >>> 0;
            if (!inPtr) return DSERR_INVALIDPARAM;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const target = (dwApply & DS3D_DEFERRED)
                ? (this.deferredListenerState ??= { ...this.listenerState })
                : this.listenerState;
            target.posX = view.getFloat32(inPtr + 4, true);
            target.posY = view.getFloat32(inPtr + 8, true);
            target.posZ = view.getFloat32(inPtr + 12, true);
            target.velX = view.getFloat32(inPtr + 16, true);
            target.velY = view.getFloat32(inPtr + 20, true);
            target.velZ = view.getFloat32(inPtr + 24, true);
            target.frontX = view.getFloat32(inPtr + 28, true);
            target.frontY = view.getFloat32(inPtr + 32, true);
            target.frontZ = view.getFloat32(inPtr + 36, true);
            target.topX = view.getFloat32(inPtr + 40, true);
            target.topY = view.getFloat32(inPtr + 44, true);
            target.topZ = view.getFloat32(inPtr + 48, true);
            target.distanceFactor = view.getFloat32(inPtr + 52, true);
            target.rolloffFactor = view.getFloat32(inPtr + 56, true);
            target.dopplerFactor = view.getFloat32(inPtr + 60, true);
            if (!(dwApply & DS3D_DEFERRED)) this.flushListenerToSab();
            return DS_OK;
        };
        this.exports["idirectsound3dlistener_setdistancefactor"] = (ctx, mem, args) => {
            const val = i32ToFloat(args[1]);
            const dwApply = args[2] >>> 0;
            const target = (dwApply & DS3D_DEFERRED)
                ? (this.deferredListenerState ??= { ...this.listenerState })
                : this.listenerState;
            target.distanceFactor = val;
            if (!(dwApply & DS3D_DEFERRED)) this.flushListenerToSab();
            return DS_OK;
        };
        this.exports["idirectsound3dlistener_setdopplerfactor"] = (ctx, mem, args) => {
            const val = i32ToFloat(args[1]);
            const dwApply = args[2] >>> 0;
            const target = (dwApply & DS3D_DEFERRED)
                ? (this.deferredListenerState ??= { ...this.listenerState })
                : this.listenerState;
            target.dopplerFactor = val;
            if (!(dwApply & DS3D_DEFERRED)) this.flushListenerToSab();
            return DS_OK;
        };
        this.exports["idirectsound3dlistener_setorientation"] = (ctx, mem, args) => {
            // stdcall: this, frontX, frontY, frontZ, topX, topY, topZ, dwApply
            // Floats passed as 32-bit IEEE bit patterns on x86 stack
            const frontX = i32ToFloat(args[1]);
            const frontY = i32ToFloat(args[2]);
            const frontZ = i32ToFloat(args[3]);
            const topX = i32ToFloat(args[4]);
            const topY = i32ToFloat(args[5]);
            const topZ = i32ToFloat(args[6]);
            const dwApply = args[7] >>> 0;
            const target = (dwApply & DS3D_DEFERRED)
                ? (this.deferredListenerState ??= { ...this.listenerState })
                : this.listenerState;
            target.frontX = frontX; target.frontY = frontY; target.frontZ = frontZ;
            target.topX = topX; target.topY = topY; target.topZ = topZ;
            if (!(dwApply & DS3D_DEFERRED)) this.flushListenerToSab();
            return DS_OK;
        };
        this.exports["idirectsound3dlistener_setposition"] = (ctx, mem, args) => {
            const x = i32ToFloat(args[1]);
            const y = i32ToFloat(args[2]);
            const z = i32ToFloat(args[3]);
            const dwApply = args[4] >>> 0;
            const target = (dwApply & DS3D_DEFERRED)
                ? (this.deferredListenerState ??= { ...this.listenerState })
                : this.listenerState;
            target.posX = x; target.posY = y; target.posZ = z;
            if (!(dwApply & DS3D_DEFERRED)) this.flushListenerToSab();
            return DS_OK;
        };
        this.exports["idirectsound3dlistener_setrollofffactor"] = (ctx, mem, args) => {
            const val = i32ToFloat(args[1]);
            const dwApply = args[2] >>> 0;
            const target = (dwApply & DS3D_DEFERRED)
                ? (this.deferredListenerState ??= { ...this.listenerState })
                : this.listenerState;
            target.rolloffFactor = val;
            if (!(dwApply & DS3D_DEFERRED)) this.flushListenerToSab();
            return DS_OK;
        };
        this.exports["idirectsound3dlistener_setvelocity"] = (ctx, mem, args) => {
            const x = i32ToFloat(args[1]);
            const y = i32ToFloat(args[2]);
            const z = i32ToFloat(args[3]);
            const dwApply = args[4] >>> 0;
            const target = (dwApply & DS3D_DEFERRED)
                ? (this.deferredListenerState ??= { ...this.listenerState })
                : this.listenerState;
            target.velX = x; target.velY = y; target.velZ = z;
            if (!(dwApply & DS3D_DEFERRED)) this.flushListenerToSab();
            return DS_OK;
        };
        this.exports["idirectsound3dlistener_commitdeferredsettings"] = (ctx, mem, args) => {
            // Flush deferred listener state
            if (this.deferredListenerState) {
                Object.assign(this.listenerState, this.deferredListenerState);
                this.deferredListenerState = null;
                this.flushListenerToSab();
            }
            // Flush all deferred buffer 3D states
            for (const obj of this.objects.values()) {
                if (obj.buffer && obj.buffer.deferredDs3d) {
                    Object.assign(obj.buffer.ds3d, obj.buffer.deferredDs3d);
                    obj.buffer.deferredDs3d = null;
                    this.flushBuffer3dToSab(obj.buffer);
                }
            }
            return DS_OK;
        };

        // IDirectSound3DBuffer methods (stubs — no spatialization)
        this.exports["IDirectSound3DBuffer_QueryInterface"] = (ctx, mem, args) => {
            const thisPtr = args[0];
            const riidPtr = args[1];
            const ppvObject = args[2];
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const iidData1 = riidPtr ? view.getUint32(riidPtr, true) : 0;
            const knownIIDs3DB = [0x00000000, 0x279AFA86];
            if (!knownIIDs3DB.includes(iidData1)) {
                if (ppvObject) view.setUint32(ppvObject, 0, true);
                return E_NOINTERFACE;
            }
            if (ppvObject) view.setUint32(ppvObject, thisPtr, true);
            const obj = this.objects.get(thisPtr);
            if (obj) obj.refCount += 1;
            return DS_OK;
        };
        this.exports["IDirectSound3DBuffer_AddRef"] = (ctx, mem, args) => {
            const obj = this.objects.get(args[0]);
            if (obj) obj.refCount += 1;
            return obj ? obj.refCount : 0;
        };
        this.exports["IDirectSound3DBuffer_Release"] = (ctx, mem, args) => {
            const ptr = args[0];
            const obj = this.objects.get(ptr);
            if (!obj) return 0;
            obj.refCount -= 1;
            if (obj.refCount <= 0) {
                if (obj.buffer) {
                    obj.buffer.bufferRefCount--;
                    if (obj.buffer.bufferRefCount <= 0) {
                        this.destroySoundBuffer(obj.buffer);
                    }
                }
                this.objects.delete(ptr);
                freeComObject(this.process.memory, ptr);
            }
            return Math.max(0, obj.refCount);
        };
        this.exports["idirectsound3dbuffer_getallparameters"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            const outPtr = args[1];
            if (!outPtr || !buffer) return DSERR_INVALIDPARAM;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const d = buffer.ds3d;
            view.setUint32(outPtr, 64, true);
            view.setFloat32(outPtr + 4, d.posX, true);
            view.setFloat32(outPtr + 8, d.posY, true);
            view.setFloat32(outPtr + 12, d.posZ, true);
            view.setFloat32(outPtr + 16, d.velX, true);
            view.setFloat32(outPtr + 20, d.velY, true);
            view.setFloat32(outPtr + 24, d.velZ, true);
            view.setUint32(outPtr + 28, d.coneInner, true);
            view.setUint32(outPtr + 32, d.coneOuter, true);
            view.setFloat32(outPtr + 36, d.coneOriX, true);
            view.setFloat32(outPtr + 40, d.coneOriY, true);
            view.setFloat32(outPtr + 44, d.coneOriZ, true);
            view.setInt32(outPtr + 48, d.coneOutVol, true);
            view.setFloat32(outPtr + 52, d.minDist, true);
            view.setFloat32(outPtr + 56, d.maxDist, true);
            view.setUint32(outPtr + 60, d.mode, true);
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_getconeangles"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const insidePtr = args[1];
            const outsidePtr = args[2];
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            if (insidePtr) view.setUint32(insidePtr, buffer.ds3d.coneInner, true);
            if (outsidePtr) view.setUint32(outsidePtr, buffer.ds3d.coneOuter, true);
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_getconeorientation"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const outPtr = args[1];
            if (outPtr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setFloat32(outPtr, buffer.ds3d.coneOriX, true);
                view.setFloat32(outPtr + 4, buffer.ds3d.coneOriY, true);
                view.setFloat32(outPtr + 8, buffer.ds3d.coneOriZ, true);
            }
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_getconeoutsidevolume"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const outPtr = args[1];
            if (outPtr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setInt32(outPtr, buffer.ds3d.coneOutVol, true);
            }
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_getmaxdistance"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const outPtr = args[1];
            if (outPtr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setFloat32(outPtr, buffer.ds3d.maxDist, true);
            }
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_getmindistance"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const outPtr = args[1];
            if (outPtr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setFloat32(outPtr, buffer.ds3d.minDist, true);
            }
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_getmode"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const outPtr = args[1];
            if (outPtr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setUint32(outPtr, buffer.ds3d.mode, true);
            }
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_getposition"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const outPtr = args[1];
            if (outPtr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setFloat32(outPtr, buffer.ds3d.posX, true);
                view.setFloat32(outPtr + 4, buffer.ds3d.posY, true);
                view.setFloat32(outPtr + 8, buffer.ds3d.posZ, true);
            }
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_getvelocity"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const outPtr = args[1];
            if (outPtr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setFloat32(outPtr, buffer.ds3d.velX, true);
                view.setFloat32(outPtr + 4, buffer.ds3d.velY, true);
                view.setFloat32(outPtr + 8, buffer.ds3d.velZ, true);
            }
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_setallparameters"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const inPtr = args[1];
            const dwApply = args[2] >>> 0;
            if (!inPtr) return DSERR_INVALIDPARAM;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const target = (dwApply & DS3D_DEFERRED)
                ? (buffer.deferredDs3d ??= { ...buffer.ds3d })
                : buffer.ds3d;
            target.posX = view.getFloat32(inPtr + 4, true);
            target.posY = view.getFloat32(inPtr + 8, true);
            target.posZ = view.getFloat32(inPtr + 12, true);
            target.velX = view.getFloat32(inPtr + 16, true);
            target.velY = view.getFloat32(inPtr + 20, true);
            target.velZ = view.getFloat32(inPtr + 24, true);
            target.coneInner = view.getUint32(inPtr + 28, true);
            target.coneOuter = view.getUint32(inPtr + 32, true);
            target.coneOriX = view.getFloat32(inPtr + 36, true);
            target.coneOriY = view.getFloat32(inPtr + 40, true);
            target.coneOriZ = view.getFloat32(inPtr + 44, true);
            target.coneOutVol = view.getInt32(inPtr + 48, true);
            target.minDist = view.getFloat32(inPtr + 52, true);
            target.maxDist = view.getFloat32(inPtr + 56, true);
            target.mode = view.getUint32(inPtr + 60, true);
            if (!(dwApply & DS3D_DEFERRED)) this.flushBuffer3dToSab(buffer);
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_setconeangles"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const inner = args[1] >>> 0;
            const outer = args[2] >>> 0;
            const dwApply = args[3] >>> 0;
            const target = (dwApply & DS3D_DEFERRED)
                ? (buffer.deferredDs3d ??= { ...buffer.ds3d })
                : buffer.ds3d;
            target.coneInner = inner;
            target.coneOuter = outer;
            if (!(dwApply & DS3D_DEFERRED)) this.flushBuffer3dToSab(buffer);
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_setconeorientation"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const x = i32ToFloat(args[1]);
            const y = i32ToFloat(args[2]);
            const z = i32ToFloat(args[3]);
            const dwApply = args[4] >>> 0;
            const target = (dwApply & DS3D_DEFERRED)
                ? (buffer.deferredDs3d ??= { ...buffer.ds3d })
                : buffer.ds3d;
            target.coneOriX = x; target.coneOriY = y; target.coneOriZ = z;
            if (!(dwApply & DS3D_DEFERRED)) this.flushBuffer3dToSab(buffer);
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_setconeoutsidevolume"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const vol = args[1] | 0;
            const dwApply = args[2] >>> 0;
            const target = (dwApply & DS3D_DEFERRED)
                ? (buffer.deferredDs3d ??= { ...buffer.ds3d })
                : buffer.ds3d;
            target.coneOutVol = vol;
            if (!(dwApply & DS3D_DEFERRED)) this.flushBuffer3dToSab(buffer);
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_setmaxdistance"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const val = i32ToFloat(args[1]);
            const dwApply = args[2] >>> 0;
            const target = (dwApply & DS3D_DEFERRED)
                ? (buffer.deferredDs3d ??= { ...buffer.ds3d })
                : buffer.ds3d;
            target.maxDist = val;
            if (!(dwApply & DS3D_DEFERRED)) this.flushBuffer3dToSab(buffer);
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_setmindistance"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const val = i32ToFloat(args[1]);
            const dwApply = args[2] >>> 0;
            const target = (dwApply & DS3D_DEFERRED)
                ? (buffer.deferredDs3d ??= { ...buffer.ds3d })
                : buffer.ds3d;
            target.minDist = val;
            if (!(dwApply & DS3D_DEFERRED)) this.flushBuffer3dToSab(buffer);
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_setmode"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const mode = args[1] >>> 0;
            const dwApply = args[2] >>> 0;
            const target = (dwApply & DS3D_DEFERRED)
                ? (buffer.deferredDs3d ??= { ...buffer.ds3d })
                : buffer.ds3d;
            target.mode = mode;
            if (!(dwApply & DS3D_DEFERRED)) this.flushBuffer3dToSab(buffer);
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_setposition"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const x = i32ToFloat(args[1]);
            const y = i32ToFloat(args[2]);
            const z = i32ToFloat(args[3]);
            const dwApply = args[4] >>> 0;
            const target = (dwApply & DS3D_DEFERRED)
                ? (buffer.deferredDs3d ??= { ...buffer.ds3d })
                : buffer.ds3d;
            target.posX = x; target.posY = y; target.posZ = z;
            if (!(dwApply & DS3D_DEFERRED)) this.flushBuffer3dToSab(buffer);
            return DS_OK;
        };
        this.exports["idirectsound3dbuffer_setvelocity"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const x = i32ToFloat(args[1]);
            const y = i32ToFloat(args[2]);
            const z = i32ToFloat(args[3]);
            const dwApply = args[4] >>> 0;
            const target = (dwApply & DS3D_DEFERRED)
                ? (buffer.deferredDs3d ??= { ...buffer.ds3d })
                : buffer.ds3d;
            target.velX = x; target.velY = y; target.velZ = z;
            if (!(dwApply & DS3D_DEFERRED)) this.flushBuffer3dToSab(buffer);
            return DS_OK;
        };

        // Log registered methods for debugging
        const methodNames = Object.keys(this.exports).filter(name => name.toLowerCase().startsWith("idirectsound8_"));
        Logger.verbose(LogCategory.SYSTEM, `DirectSound: Registered ${methodNames.length} IDirectSound8 methods: ${methodNames.join(", ")}`);

        this.exports["idirectsound8_createsoundbuffer"] = (ctx, mem, args) => {
            const perfStart = performance.now();
            const descPtr = args[1];
            const ppBuffer = args[2];
            // The DX8-only 3D validation below is gated on how the device was obtained.
            // A legacy IDirectSound (CoCreateInstance IID_IDirectSound / DirectSoundCreate)
            // does NOT enforce it — Max Payne's sndmfc creates 3D buffers with
            // CTRL3D|CTRLPAN via the legacy interface and never checks the HRESULT, so a
            // spurious DSERR_INVALIDPARAM leaves *ppBuffer uninitialised and the guest
            // dereferences garbage (→ #GP). Mirrors dsound's `from8` gate.
            const isDs8Device = this.objects.get(args[0] >>> 0)?.isDs8 === true;
            const desc = this.readBufferDesc(descPtr);
            if (!desc) {
                return DSERR_INVALIDPARAM;
            }
            if (desc.dwSize !== 20 && desc.dwSize !== 36) {
                return DSERR_INVALIDPARAM;
            }

            const isPrimary = (desc.flags & DSBCAPS_PRIMARYBUFFER) !== 0;

            if (isPrimary) {
                if (desc.format) {
                    return DSERR_INVALIDPARAM;
                }
                const existingPtr = this.primaryByDevice.get(args[0] >>> 0);
                const existing = existingPtr !== undefined ? this.objects.get(existingPtr) : undefined;
                if (existingPtr !== undefined && existing) {
                    existing.refCount += 1;
                    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                    if (ppBuffer) view.setUint32(ppBuffer, existingPtr, true);
                    return DS_OK;
                }
            } else {
                if (!desc.format) {
                    return DSERR_INVALIDPARAM;
                }
                if (desc.flags & DSBCAPS_LOCHARDWARE) {
                    return DSERR_UNSUPPORTED;
                }
                // DX8-only: a 3D buffer must be mono, and CTRL3D can't combine with CTRLPAN.
                // The legacy IDirectSound interface silently accepts both (3D pan is driven
                // by position, the manual pan control is simply ignored).
                if (isDs8Device && desc.flags & DSBCAPS_CTRL3D && desc.format.channels !== 1) {
                    return DSERR_INVALIDPARAM;
                }
                if (isDs8Device && desc.flags & DSBCAPS_CTRL3D && (desc.flags & DSBCAPS_CTRLPAN)) {
                    return DSERR_INVALIDPARAM;
                }
                const fmtCheck = this.parseWaveFormat(desc.formatPtr ?? 0, true);
                if (fmtCheck.hr !== DS_OK || !fmtCheck.format) {
                    reportSoundFailure(DSOUND_ORIGIN, "CreateSoundBuffer refused the wave format");
                    return fmtCheck.hr;
                }
                desc.format = fmtCheck.format;
            }

            const normalizedFlags = (desc.flags & ~(DSBCAPS_LOCHARDWARE | DSBCAPS_LOCSOFTWARE)) | DSBCAPS_LOCSOFTWARE;

            // Default format for primary buffers (set later via SetFormat)
            const defaultFormat: SoundFormat = {
                channels: 2, sampleRate: 22050, bitsPerSample: 16,
                blockAlign: 4, avgBytesPerSec: 88200,
            };
            const format = desc.format ?? defaultFormat;

            // Primary buffers have bufferBytes=0; align secondary sizes to block boundary
            let bufferBytes = isPrimary ? 0 : desc.bufferBytes;
            if (!isPrimary && format.blockAlign > 0 && bufferBytes % format.blockAlign !== 0) {
                bufferBytes += format.blockAlign - (bufferBytes % format.blockAlign);
            }
            const allocStart = performance.now();
            const ptr = bufferBytes > 0 ? this.process.memory.alloc(bufferBytes) : 0;
            // Zero-fill: on real Windows dsound buffers start silent. Our memory.alloc
            // returns dirty memory, so a Lock that doesn't cover the full buffer leaves
            // garbage behind — audible as a crackle/noise burst before the game's first
            // Unlock copies real PCM into the SAB.
            if (ptr > 0 && bufferBytes > 0) {
                mem.fill(0, ptr, ptr + bufferBytes);
            }
            const allocTime = performance.now() - allocStart;

            // Create SAB ring buffer for secondary buffers
            let sab: SharedArrayBuffer | null = null;
            const ringBytes = ringBytesFor(bufferBytes, format);
            if (!isPrimary && bufferBytes > 0) {
                sab = createAudioRingBuffer(ringBytes, {
                    channels: format.channels,
                    sampleRate: format.sampleRate,
                    bitsPerSample: format.bitsPerSample,
                }, true /* circular for dsound */);
                // Set frequency to match source sample rate initially
                setCtrl(sab, CTRL_FREQUENCY, format.sampleRate);
            }

            const has3D = (normalizedFlags & DSBCAPS_CTRL3D) !== 0;
            const buffer: SoundBuffer = {
                id: this.nextBufferId++,
                bytes: bufferBytes,
                ringBytes,
                format,
                flags: normalizedFlags,
                ptr,
                currentPosition: 0,
                volume: 1.0,
                volumeDb: 0,
                pan: 0,
                frequency: format.sampleRate,
                playbackRate: 1.0,
                isPlaying: false,
                isLooping: false,
                sab,
                registered: false,
                bufferRefCount: 1,
                bufferLost: false,
                has3D,
                ds3d: defaultDs3dState(),
                deferredDs3d: null,
            };

            // Write 3D CTRL slots to SAB
            if (sab && has3D) {
                this.flushBuffer3dToSab(buffer);
            }

            const objStart = performance.now();
            const bufPtr = this.createObject("IDirectSoundBuffer8", this.vtables.IDirectSoundBuffer8.address, buffer);
            this.objects.get(bufPtr)!.device = args[0] >>> 0;
            const objTime = performance.now() - objStart;

            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            if (ppBuffer) {
                view.setUint32(ppBuffer, bufPtr, true);
            }
            if (isPrimary) {
                this.primaryByDevice.set(args[0] >>> 0, bufPtr);
            }

            // Register SAB with audio engine (lazy — on first Play, or now if created)
            if (sab) {
                registerHostRing(buffer.id, sab, DSOUND_ORIGIN);
                buffer.registered = true;
            }

            const totalTime = performance.now() - perfStart;
            if (totalTime > 5 || allocTime > 5) {
                Logger.warn(LogCategory.SYSTEM, `Slow CreateSoundBuffer: total=${totalTime.toFixed(2)}ms, alloc=${allocTime.toFixed(2)}ms, obj=${objTime.toFixed(2)}ms, size=${buffer.bytes}`);
            }

            this.recordLife("create", buffer.id, undefined, `${isPrimary ? "PRIMARY" : `${buffer.bytes}b`} flags=0x${normalizedFlags.toString(16)}`);
            // Geometry belongs in this line: a buffer whose size, rate or alignment is
            // wrong is heard as crackle rather than reported as an error.
            const f = buffer.format;
            Logger.log(LogCategory.SYSTEM,
                `DirectSound: CreateSoundBuffer ${isPrimary ? "PRIMARY" : `${buffer.bytes}b`} ` +
                // Both flag sets: we force LOCSOFTWARE, so printing only ours misreads as
                // "the caller asked for a software buffer" when it asked for nothing of the kind.
                `flags=0x${(desc.flags >>> 0).toString(16)}->0x${normalizedFlags.toString(16)} @0x${bufPtr.toString(16)} ` +
                `pcm=0x${(buffer.ptr >>> 0).toString(16)} ` +
                `${f.channels}ch ${f.sampleRate}Hz ${f.bitsPerSample}bit align=${f.blockAlign}`);
            return DS_OK;
        };

        this.exports["idirectsound8_setcooperativelevel"] = (ctx, mem, args) => {
            Logger.log(LogCategory.SYSTEM, `IDirectSound8::SetCooperativeLevel(hwnd=0x${args[1].toString(16)}, level=${args[2]})`);
            if (args[2] === DSSCL_WRITEPRIMARY) return DSERR_UNSUPPORTED;
            return DS_OK;
        };
        this.exports["idirectsound8_compact"] = () => DS_OK;

        this.exports["idirectsound8_getcaps"] = (ctx, mem, args) => {
            const capsPtr = args[1];
            if (!capsPtr) return DSERR_INVALIDPARAM;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const capsSize = view.getUint32(capsPtr, true);
            if (capsSize < DSCAPS_SIZE) return DSERR_INVALIDPARAM;

            // Match Wine/real HW: advertise a certified software mixer, NOT EMULDRIVER.
            // DSCAPS_EMULDRIVER makes apps print the classic "emulated through waveform-audio"
            // warning and often fall back to waveOut / degrade mixing paths.
            const dwFlags = DSCAPS_PRIMARYMONO | DSCAPS_PRIMARYSTEREO |
                            DSCAPS_PRIMARY8BIT | DSCAPS_PRIMARY16BIT |
                            DSCAPS_CONTINUOUSRATE | DSCAPS_CERTIFIED |
                            DSCAPS_SECONDARYMONO | DSCAPS_SECONDARYSTEREO |
                            DSCAPS_SECONDARY8BIT | DSCAPS_SECONDARY16BIT;

            view.setUint32(capsPtr + 0, DSCAPS_SIZE, true);
            view.setUint32(capsPtr + 4, dwFlags, true);
            view.setUint32(capsPtr + 8, DSBFREQUENCY_MIN, true);
            view.setUint32(capsPtr + 12, DSBFREQUENCY_MAX, true);
            view.setUint32(capsPtr + 16, 1, true);   // dwPrimaryBuffers — exactly one primary mix

            // dwMaxHwMixing{All,Static,Streaming} @20/24/28, dwFreeHwMixing* @32/36/40,
            // dwMaxHw3D* @44/48/52, dwFreeHw3D* @56/60/64 — all zero. We mix natively, but not
            // as a DSound HAL: CreateSoundBuffer refuses DSBCAPS_LOCHARDWARE, so a non-zero max
            // over a zero free count advertises a voice that can never be taken and steers a
            // caller's caps branch straight into the request we have to fail.
            // The tail (hw memory @68/72/76, unlock transfer rate @80, sw CPU overhead @84,
            // reserved @88/92) is likewise zero for a software mixer.
            view.setUint32(capsPtr + 20, 0, true);
            view.setUint32(capsPtr + 24, 0, true);
            view.setUint32(capsPtr + 28, 0, true);
            view.setUint32(capsPtr + 32, 0, true);
            view.setUint32(capsPtr + 36, 0, true);
            view.setUint32(capsPtr + 40, 0, true);
            view.setUint32(capsPtr + 44, 0, true);
            view.setUint32(capsPtr + 48, 0, true);
            view.setUint32(capsPtr + 52, 0, true);
            view.setUint32(capsPtr + 56, 0, true);
            view.setUint32(capsPtr + 60, 0, true);
            view.setUint32(capsPtr + 64, 0, true);
            view.setUint32(capsPtr + 68, 0, true);
            view.setUint32(capsPtr + 72, 0, true);
            view.setUint32(capsPtr + 76, 0, true);
            view.setUint32(capsPtr + 80, 0, true);
            view.setUint32(capsPtr + 84, 0, true);
            view.setUint32(capsPtr + 88, 0, true);
            view.setUint32(capsPtr + 92, 0, true);

            Logger.log(LogCategory.SYSTEM, `IDirectSound8::GetCaps -> flags=0x${dwFlags.toString(16)}`);
            return DS_OK;
        };

        this.exports["idirectsound8_duplicatesoundbuffer"] = (ctx, mem, args) => {
            const srcBufPtr = args[1];
            const ppBuffer = args[2];
            if (this.isPrimaryBuffer(srcBufPtr)) {
                if (ppBuffer) {
                    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                    view.setUint32(ppBuffer, 0, true);
                }
                return DSERR_INVALIDCALL;
            }
            const srcBuffer = this.getBuffer(srcBufPtr);
            if (!srcBuffer || !ppBuffer) return DSERR_INVALIDPARAM;
            if (srcBuffer.bytes === 0) {
                Logger.warn(LogCategory.SYSTEM,
                    `IDirectSound8::DuplicateSoundBuffer: source buffer 0x${srcBufPtr.toString(16)} has 0 bytes (WAV not loaded) — returning DSERR_INVALIDPARAM`);
                return DSERR_INVALIDPARAM;
            }

            const ptr = this.process.memory.alloc(srcBuffer.bytes);
            // A duplicate plays the source's samples; the ring is rebuilt from these bytes.
            if (ptr && srcBuffer.ptr) mem.copyWithin(ptr, srcBuffer.ptr, srcBuffer.ptr + srcBuffer.bytes);

            // Create new SAB for duplicate
            let sab: SharedArrayBuffer | null = null;
            const dupRingBytes = ringBytesFor(srcBuffer.bytes, srcBuffer.format);
            if (srcBuffer.bytes > 0) {
                sab = createAudioRingBuffer(dupRingBytes, {
                    channels: srcBuffer.format.channels,
                    sampleRate: srcBuffer.format.sampleRate,
                    bitsPerSample: srcBuffer.format.bitsPerSample,
                }, true);
                setCtrl(sab, CTRL_FREQUENCY, srcBuffer.frequency);

                // Copy audio data from source SAB if it exists
                if (srcBuffer.sab && srcBuffer.sab.byteLength === sab.byteLength) {
                    const srcData = new Uint8Array(srcBuffer.sab, CTRL_BLOCK_BYTES);
                    const dstData = new Uint8Array(sab, CTRL_BLOCK_BYTES);
                    dstData.set(srcData);
                }
            }

            const newBuffer: SoundBuffer = {
                id: this.nextBufferId++,
                bytes: srcBuffer.bytes,
                ringBytes: dupRingBytes,
                format: { ...srcBuffer.format },
                flags: (srcBuffer.flags & ~DSBCAPS_LOCHARDWARE) | DSBCAPS_LOCSOFTWARE,
                ptr: ptr,
                currentPosition: 0,
                volume: srcBuffer.volume,
                volumeDb: srcBuffer.volumeDb,
                pan: srcBuffer.pan,
                frequency: srcBuffer.frequency,
                playbackRate: srcBuffer.playbackRate,
                isPlaying: false,
                isLooping: false,
                sab,
                registered: false,
                bufferRefCount: 1,
                bufferLost: false,
                has3D: srcBuffer.has3D,
                ds3d: { ...srcBuffer.ds3d },
                deferredDs3d: null,
            };

            if (sab && newBuffer.has3D) {
                this.flushBuffer3dToSab(newBuffer);
            }

            const bufPtr = this.createObject("IDirectSoundBuffer8", this.vtables.IDirectSoundBuffer8.address, newBuffer);
            this.objects.get(bufPtr)!.device = args[0] >>> 0;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            view.setUint32(ppBuffer, bufPtr, true);

            // Register SAB
            if (sab) {
                registerHostRing(newBuffer.id, sab, DSOUND_ORIGIN);
                newBuffer.registered = true;
            }

            Logger.log(LogCategory.SYSTEM, `IDirectSound8::DuplicateSoundBuffer src=0x${srcBufPtr.toString(16)} -> 0x${bufPtr.toString(16)}`);
            return DS_OK;
        };
        this.exports["idirectsound8_getspeakerconfig"] = (ctx, mem, args) => {
            const ptr = args[1];
            if (ptr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setUint32(ptr, this.speakerConfig, true);
            }
            return DS_OK;
        };
        this.exports["idirectsound8_setspeakerconfig"] = (ctx, mem, args) => {
            this.speakerConfig = args[1] >>> 0;
            Logger.log(LogCategory.SYSTEM, `IDirectSound8::SetSpeakerConfig(config=0x${this.speakerConfig.toString(16)})`);
            return DS_OK;
        };
        this.exports["idirectsound8_initialize"] = (ctx, mem, args) => {
            Logger.log(LogCategory.SYSTEM, `IDirectSound8::Initialize(guid=0x${args[1].toString(16)})`);
            return DS_OK;
        };
        this.exports["idirectsound8_verifycertification"] = () => DS_OK;

        this.exports["idirectsoundbuffer8_lock"] = (ctx, mem, args) => {
            this.dbgAudioCalls.lock++;
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;

            let offset = args[1] >>> 0;
            let bytesRequested = args[2] >>> 0;
            const ppAudio1 = args[3];
            const pBytes1 = args[4];
            const ppAudio2 = args[5];
            const pBytes2 = args[6];
            const flags = args[7] >>> 0;
            const originalBytesRequested = bytesRequested;

            if (flags & DSBLOCK_FROMWRITECURSOR) {
                // Lock from the DirectSound API write cursor position. Do not use
                // the worklet's internal CTRL_WRITE_CURSOR here: that cursor is a
                // host-mixer boundary, not the guest-visible DSound write cursor.
                if (buffer.sab) {
                    offset = this.getApiCursors(buffer).writeCursor;
                }
            }
            if (flags & DSBLOCK_ENTIREBUFFER) {
                // DSBLOCK_ENTIREBUFFER ignores the caller's offset/byte count and
                // returns the whole buffer, starting at byte 0. Treating it as a
                // buffer-sized circular span from the current write cursor corrupts
                // active streaming buffers by overwriting unread PCM.
                offset = 0;
                bytesRequested = buffer.bytes;
                this.dbgAudioCalls.entireLock++;
            }
            if (bytesRequested === 0) {
                this.dbgAudioCalls.zeroLock++;
            }

            // Defensive guard: if buffer backing storage is gone/corrupted, never hand a stale pointer
            // to guest code. Returning DSERR_INVALIDPARAM is safer than allowing memory corruption.
            if (buffer.bytes > 0) {
                const allocSize = buffer.ptr ? this.process.memory.getSize(buffer.ptr) : undefined;
                if (!buffer.ptr || allocSize === undefined || allocSize < buffer.bytes) {
                    Logger.warn(LogCategory.SYSTEM,
                        `IDirectSoundBuffer8::Lock invalid backing buffer id=${buffer.id} ptr=0x${(buffer.ptr >>> 0).toString(16)} alloc=${allocSize ?? -1} bytes=${buffer.bytes}`);
                    return DSERR_INVALIDPARAM;
                }
            }

            const start = Math.min(offset, buffer.bytes);
            const targetBytes = Math.min(bytesRequested, buffer.bytes);
            const firstChunk = Math.min(targetBytes, buffer.bytes - start);
            const secondChunk = targetBytes - firstChunk;

            if (targetBytes > 0 && (flags & DSBLOCK_ENTIREBUFFER) === 0) {
                const ring = buffer.stepLockSizes ?? (buffer.stepLockSizes = new Float64Array(CURSOR_LOCK_WINDOW));
                const count = buffer.stepLockCount ?? 0;
                ring[count % CURSOR_LOCK_WINDOW] = targetBytes;
                buffer.stepLockCount = count + 1;
            }

            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            if (ppAudio1) view.setUint32(ppAudio1, buffer.ptr + start, true);
            if (pBytes1) view.setUint32(pBytes1, firstChunk, true);
            if (ppAudio2) {
                view.setUint32(ppAudio2, secondChunk > 0 ? buffer.ptr : 0, true);
            }
            if (pBytes2) view.setUint32(pBytes2, secondChunk, true);

            (buffer.locks ??= []).push({
                offset: start, firstSize: firstChunk, secondSize: secondChunk, flags, requestedBytes: originalBytesRequested,
            });
            return DS_OK;
        };

        this.exports["idirectsoundbuffer8_unlock"] = (ctx, mem, args) => {
            this.dbgAudioCalls.unlock++;
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;

            const audioPtr1 = args[1];
            const bytes1 = args[2] >>> 0;
            const audioPtr2 = args[3];
            const bytes2 = args[4] >>> 0;

            const locks = buffer.locks;
            const matchesPointers = (lock: SoundLock) =>
                (audioPtr1 === buffer.ptr + lock.offset || (!audioPtr1 && bytes1 === 0))
                && (!audioPtr2 || (audioPtr2 === buffer.ptr && lock.secondSize > 0));
            let lockIndex = locks?.findIndex(lock => lock.firstSize === bytes1 && lock.secondSize === bytes2
                && matchesPointers(lock)) ?? -1;
            if (lockIndex < 0) {
                lockIndex = locks?.findIndex(lock => bytes1 <= lock.firstSize && bytes2 <= lock.secondSize
                    && matchesPointers(lock)) ?? -1;
            }
            const lock = locks?.[lockIndex];
            let offset: number;
            let firstSize: number;
            let secondSize: number;
            if (lock) {
                ({ offset, firstSize, secondSize } = lock);
            } else if (audioPtr1 >= buffer.ptr && audioPtr1 < buffer.ptr + buffer.bytes) {
                offset = audioPtr1 - buffer.ptr;
                firstSize = Math.min(bytes1, buffer.bytes - offset);
                // Lock's second region starts at zero, not offset + firstSize;
                // the two spans together never cover more than the buffer.
                secondSize = Math.min(bytes2, buffer.bytes - firstSize);
            } else {
                offset = 0;
                firstSize = 0;
                secondSize = 0;
            }
            const lockFlags = lock?.flags ?? 0;
            const requestedBytes = lock?.requestedBytes ?? 0;

            const copyBytes1 = Math.min(bytes1, firstSize);
            const copyBytes2 = Math.min(bytes2, secondSize);

            // Lock handed out buffer.ptr + offset and buffer.ptr: the bytes are the buffer's own.
            if (buffer.sab && buffer.ptr) {
                this.trailRing(buffer);
                this.writeSpanToLaps(buffer, mem, offset,
                    audioPtr1 ? copyBytes1 : 0, audioPtr2 ? copyBytes2 : 0);
            }

            if (lockIndex >= 0) {
                locks!.splice(lockIndex, 1);
                if (locks!.length === 0) buffer.locks = undefined;
            }

            const totalWritten = copyBytes1 + copyBytes2;
            if (totalWritten > 0) {
                this.dbgAudioCalls.bytesUnlocked += totalWritten;
                if (buffer.bytes > 0) {
                    buffer.lastUnlockCursor = (offset + totalWritten) % buffer.bytes;
                    this.updateStreamFrontier(buffer, totalWritten);
                }
            }

            if (buffer.sab && buffer.bytes >= 4096 && totalWritten > 0) {
                const { playCursor: play, writeCursor: apiWrite } = this.peekApiCursors(buffer);
                const overlapPlay = buffer.isPlaying && this.cursorInRange(offset, totalWritten, play, buffer.bytes);
                if (totalWritten >= buffer.bytes) this.dbgAudioCalls.fullUnlock++;
                if (overlapPlay) this.dbgAudioCalls.overlapUnlock++;
                this.dbgLockTrace.push({
                    t: Math.round(performance.now()),
                    off: offset,
                    n: totalWritten,
                    play,
                    apiWrite,
                    lastUnlock: buffer.lastUnlockCursor ?? -1,
                    flags: lockFlags,
                    requestedBytes,
                    isPlaying: buffer.isPlaying,
                    overlapPlay,
                });
                if (this.dbgLockTrace.length > 64) this.dbgLockTrace.splice(0, this.dbgLockTrace.length - 64);
            }

            return DS_OK;
        };

        this.exports["idirectsoundbuffer8_setcurrentposition"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const pos = Math.max(0, Math.min(args[1], buffer.bytes));
            this.resyncRing(buffer);
            buffer.currentPosition = pos;
            buffer.lastUnlockCursor = pos;
            this.recordLife("setpos", buffer.id, undefined, `pos=${pos}`);
            // §B#5: re-anchor the deterministic cursor to the seek target.
            buffer.playAnchorVirtualMs = TimeService.getInstance().nowMs();
            buffer.playAnchorByte = pos;
            if (buffer.sab) {
                // Seek the worklet's fractional read head — writing PLAY_CURSOR alone is
                // overwritten on the next audio block; CTRL_RESERVED triggers rb.position sync.
                setCtrl(buffer.sab, CTRL_PLAY_CURSOR, pos);
                setCtrl(buffer.sab, CTRL_RESERVED, 1);
                this.syncFrontierHold(buffer);
            }
            buffer.smoothRawCursor = undefined;
            buffer.stepLastCursor = undefined;
            return DS_OK;
        };

        this.exports["idirectsoundbuffer8_play"] = (ctx, mem, args) => {
            this.dbgAudioCalls.play++;
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const flags = args[3] >>> 0;
            const isLooping = (flags & DSBPLAY_LOOPING) !== 0;

            const wasStopped = !buffer.isPlaying;
            if (wasStopped) this.resyncRing(buffer);
            buffer.isPlaying = true;
            buffer.isLooping = isLooping;
            // A starting source premixes from MIXER_MINPREMIX like any remix does; a Play on
            // an already-running buffer changes nothing about the premixed region.
            if (wasStopped) this.signalRemix(buffer);
            this.recordLife("play", buffer.id, isLooping, `wasStopped=${wasStopped} bytes=${buffer.bytes}`);

            // §B#5 deterministic-audio anchor: pin the virtual-time baseline from which the
            // play cursor advances. Faithful DirectSound Play resumes from the buffer's current
            // position (SetCurrentPosition target, or where a prior Stop left it — 0 only for a
            // fresh buffer), NOT from byte 0. When already running, re-anchor to the live cursor
            // so there is no discontinuity.
            buffer.playAnchorVirtualMs = TimeService.getInstance().nowMs();
            buffer.playAnchorByte = wasStopped
                ? (buffer.currentPosition ?? 0)
                : (this.isDeterministicAudio() ? this.deterministicPlayCursor(buffer) : (buffer.currentPosition ?? 0));

            if (buffer.sab) {
                // Cancel any pending stop request from a previous Stop() call.
                // Without this, a Stop()->Play() sequence races: the worklet can see
                // CTRL_STOP_REQUESTED=1 after we already wrote STATE_PLAYING, force-stop
                // the buffer, and leave it silenced forever.
                setCtrl(buffer.sab, CTRL_STOP_REQUESTED, 0);
                // Reset position on replay from stopped state (matches guest SetCurrentPosition(0)).
                if (wasStopped) {
                    buffer.currentPosition = 0;
                    setCtrl(buffer.sab, CTRL_PLAY_CURSOR, 0);
                    setCtrl(buffer.sab, CTRL_RESERVED, 1);
                }
                // A restarted buffer's cursor is a new stream, not the continuation of the one
                // the smoothing ramp was following; a Play on a running buffer changes nothing.
                if (wasStopped) {
                    buffer.smoothRawCursor = undefined;
                    buffer.stepLastCursor = undefined;
                }
                // Set loop mode: -1 for infinite loop, 1 for play once
                setCtrl(buffer.sab, CTRL_LOOP_MODE, isLooping ? -1 : 1);
                // Set volume/pan/frequency from current state
                setCtrl(buffer.sab, CTRL_VOLUME, buffer.volumeDb);
                setCtrl(buffer.sab, CTRL_PAN, buffer.pan);
                setCtrl(buffer.sab, CTRL_FREQUENCY, buffer.frequency);
                // A loop cycles through every lap of the host ring; a one-shot plays lap 0.
                setCtrl(buffer.sab, CTRL_DATA_LENGTH, isLooping ? this.ringSize(buffer) : buffer.bytes);
                // Start playback
                setCtrl(buffer.sab, CTRL_STATE, STATE_PLAYING);
                this.syncFrontierHold(buffer);
            }
            // Reset lastNotifyCursor for notification tracking
            if (buffer.notifications) {
                buffer.lastNotifyCursor = undefined;
            }
            return DS_OK;
        };

        this.exports["idirectsoundbuffer8_stop"] = (ctx, mem, args) => {
            this.dbgAudioCalls.stop++;
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            buffer.isPlaying = false;
            buffer.isLooping = false;
            this.recordLife("stop", buffer.id, undefined, `bytes=${buffer.bytes}`);

            if (buffer.sab) {
                // Snapshot the live play cursor so stopped GetCurrentPosition is faithful.
                // §B#5: snapshot the deterministic cursor when that mode is active.
                buffer.currentPosition = (this.isDeterministicAudio()
                    ? this.deterministicPlayCursor(buffer)
                    : getCtrl(buffer.sab, CTRL_PLAY_CURSOR)) % buffer.bytes;
                setCtrl(buffer.sab, CTRL_STOP_REQUESTED, 1);
            }
            return DS_OK;
        };

        this.exports["idirectsoundbuffer8_setvolume"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            if (!(buffer.flags & DSBCAPS_CTRLVOLUME)) return DSERR_CONTROLUNAVAIL;
            const vol = args[1] | 0;
            if (vol > DSBVOLUME_MAX || vol < DSBVOLUME_MIN) return DSERR_INVALIDPARAM;
            // A set to the value already in effect changes nothing audible, so the model
            // raises no remix for it. Without that, a title
            // re-asserting its volume every frame pins the premix ramp at its minimum.
            const volumeChanged = buffer.volumeDb !== Math.max(-10000, Math.min(0, vol));
            buffer.volumeDb = Math.max(-10000, Math.min(0, vol));
            if (vol <= -10000) {
                buffer.volume = 0;
            } else if (vol >= 0) {
                buffer.volume = 1;
            } else {
                buffer.volume = Math.pow(10, vol / 2000);
            }
            // Instant update via Atomics
            if (buffer.sab) {
                setCtrl(buffer.sab, CTRL_VOLUME, buffer.volumeDb);
            }
            if (volumeChanged && !mixerFedBuffers.has(buffer)) this.signalRemix(buffer);
            return DS_OK;
        };

        this.exports["idirectsoundbuffer8_setfrequency"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            if (!(buffer.flags & DSBCAPS_CTRLFREQUENCY)) return DSERR_CONTROLUNAVAIL;
            // DSBFREQUENCY_ORIGINAL (0) is the rate of the buffer's own format; anything
            // else outside DSBFREQUENCY_MIN..MAX is refused and leaves the rate alone.
            const requested = args[1] >>> 0;
            if (requested !== 0 && (requested < DSBFREQUENCY_MIN || requested > DSBFREQUENCY_MAX)) return DSERR_INVALIDPARAM;
            const freq = requested === 0 ? buffer.format.sampleRate : requested;
            const freqChanged = buffer.frequency !== freq;
            buffer.frequency = freq;
            buffer.playbackRate = freq / buffer.format.sampleRate;
            // Instant update via Atomics
            if (buffer.sab) {
                setCtrl(buffer.sab, CTRL_FREQUENCY, freq);
            }
            if (freqChanged) this.signalRemix(buffer);
            return DS_OK;
        };

        this.exports["idirectsoundbuffer8_getstatus"] = (ctx, mem, args) => {
            this.dbgAudioCalls.getStatus++;
            const buffer = this.getBuffer(args[0]);
            const statusPtr = args[1];
            if (statusPtr) {
                // Sync playing state with worklet
                if (buffer && buffer.isPlaying && buffer.sab) {
                    const sabState = getCtrl(buffer.sab, CTRL_STATE);
                    if (sabState === STATE_STOPPED) {
                        buffer.isPlaying = false;
                        buffer.isLooping = false;
                    }
                }
                let status = 0;
                if (buffer) {
                    if (buffer.bufferLost) status |= DSBSTATUS_BUFFERLOST;
                    if (buffer.isPlaying) status |= DSBSTATUS_PLAYING;
                    if (buffer.isLooping) status |= DSBSTATUS_LOOPING;
                    if ((buffer.flags & DSBCAPS_LOCDEFER) && !(buffer.flags & DSBCAPS_LOCHARDWARE)) {
                        status |= DSBSTATUS_LOCSOFTWARE;
                    }
                }
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setUint32(statusPtr, status, true);
            }
            return DS_OK;
        };

        this.exports["idirectsoundbuffer8_getcurrentposition"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const playPtr = args[1];
            const writePtr = args[2];
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

            const { playCursor, writeCursor } = this.getApiCursors(buffer);

            if (playPtr) view.setUint32(playPtr, playCursor, true);
            if (writePtr) view.setUint32(writePtr, writeCursor, true);
            this.dbgAudioCalls.getCurPos++;
            this.dbgAudioCalls.lastPlay = playCursor;
            this.dbgAudioCalls.lastWrite = writeCursor;
            return DS_OK;
        };

        // FastPath the audio-pump poll pair — NFSU's DSound pump polls GetStatus +
        // GetCurrentPosition ~2K/s each through the full slow-path ladder (top-6 in
        // slowPathReport, the rank-1 hot-EIP cluster 0x654b2f). Both are pure-sync
        // reads (SAB cursor / play flags) → same result, no scheduler boundary cost.
        // They MUST stay traps (guest consumes the out-params immediately after RET).
        {
            const dispatcher = this.process.dispatcher as unknown as {
                registerFastPath?: (dll: string, fn: string, impl: unknown, opts?: { trivial?: boolean }) => void;
            };
            if (dispatcher?.registerFastPath) {
                dispatcher.registerFastPath('dsound', 'idirectsoundbuffer8_getstatus',
                    (esp: number, view: DataView): number => {
                        const buffer = this.getBuffer(view.getUint32(esp + 4, true));
                        const statusPtr = view.getUint32(esp + 8, true);
                        this.dbgAudioCalls.getStatus++;
                        if (statusPtr) {
                            if (buffer && buffer.isPlaying && buffer.sab) {
                                if (getCtrl(buffer.sab, CTRL_STATE) === STATE_STOPPED) {
                                    buffer.isPlaying = false;
                                    buffer.isLooping = false;
                                }
                            }
                            let status = 0;
                            if (buffer) {
                                if (buffer.bufferLost) status |= DSBSTATUS_BUFFERLOST;
                                if (buffer.isPlaying) status |= DSBSTATUS_PLAYING;
                                if (buffer.isLooping) status |= DSBSTATUS_LOOPING;
                                if ((buffer.flags & DSBCAPS_LOCDEFER) && !(buffer.flags & DSBCAPS_LOCHARDWARE)) {
                                    status |= DSBSTATUS_LOCSOFTWARE;
                                }
                            }
                            view.setUint32(statusPtr, status, true);
                        }
                        return DS_OK;
                    }, { trivial: true });

                dispatcher.registerFastPath('dsound', 'idirectsoundbuffer8_getcurrentposition',
                    (esp: number, view: DataView): number => {
                        const buffer = this.getBuffer(view.getUint32(esp + 4, true));
                        if (!buffer) return DSERR_INVALIDPARAM;
                        const playPtr = view.getUint32(esp + 8, true);
                        const writePtr = view.getUint32(esp + 12, true);
                        const { playCursor, writeCursor } = this.getApiCursors(buffer);
                        if (playPtr) view.setUint32(playPtr, playCursor, true);
                        if (writePtr) view.setUint32(writePtr, writeCursor, true);
                        this.dbgAudioCalls.getCurPos++;
                        this.dbgAudioCalls.lastPlay = playCursor;
                        this.dbgAudioCalls.lastWrite = writeCursor;
                        return DS_OK;
                    }, { trivial: true });
            }
        }

        this.exports["idirectsoundbuffer8_getformat"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const fmtPtr = args[1];
            if (fmtPtr) {
                this.writeWaveFormat(mem, fmtPtr, buffer.format);
            }
            const bytesWrittenPtr = args[3];
            if (bytesWrittenPtr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setUint32(bytesWrittenPtr, 18, true);
            }
            return DS_OK;
        };

        this.exports["idirectsoundbuffer8_getcaps"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            const capsPtr = args[1];
            if (!capsPtr) return DSERR_INVALIDPARAM;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            // DSBCAPS structure (20 bytes)
            view.setUint32(capsPtr + 0, 20, true);              // dwSize
            view.setUint32(capsPtr + 4, (buffer.flags | DSBCAPS_LOCSOFTWARE) & ~DSBCAPS_LOCHARDWARE, true);
            view.setUint32(capsPtr + 8, buffer.bytes, true);     // dwBufferBytes
            view.setUint32(capsPtr + 12, 0, true);               // dwUnlockTransferRate
            view.setUint32(capsPtr + 16, 0, true);               // dwPlayCpuOverhead
            return DS_OK;
        };
        this.exports["idirectsoundbuffer8_getvolume"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            if (!(buffer.flags & DSBCAPS_CTRLVOLUME)) return DSERR_CONTROLUNAVAIL;
            const ptr = args[1];
            if (ptr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setInt32(ptr, buffer.volumeDb, true);
            }
            return DS_OK;
        };
        this.exports["idirectsoundbuffer8_getpan"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            if (!(buffer.flags & DSBCAPS_CTRLPAN) || (buffer.flags & DSBCAPS_CTRL3D)) return DSERR_CONTROLUNAVAIL;
            const ptr = args[1];
            if (ptr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setInt32(ptr, buffer.pan, true);
            }
            return DS_OK;
        };
        this.exports["idirectsoundbuffer8_getfrequency"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            if (!(buffer.flags & DSBCAPS_CTRLFREQUENCY)) return DSERR_CONTROLUNAVAIL;
            const ptr = args[1];
            if (ptr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setUint32(ptr, buffer.frequency, true);
            }
            return DS_OK;
        };
        this.exports["idirectsoundbuffer8_initialize"] = () => DS_OK;
        this.exports["idirectsoundbuffer8_setformat"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            const fmtPtr = args[1];
            if (!buffer || !fmtPtr) return DSERR_INVALIDPARAM;
            const parsed = this.parseWaveFormat(fmtPtr, true);
            if (parsed.hr !== DS_OK || !parsed.format) {
                // Only the SUCCESS path used to log, so a rejected format left no trace at
                // all — while engines routinely treat a failed primary SetFormat as fatal to
                // the whole sound system and go permanently, silently mute. Name the format
                // we refused, or the next reader has a mute game and an empty log.
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                Logger.warn(LogCategory.SYSTEM,
                    `IDirectSoundBuffer8::SetFormat REJECTED hr=0x${(parsed.hr >>> 0).toString(16)} — ` +
                    `tag=${view.getUint16(fmtPtr, true)} ch=${view.getUint16(fmtPtr + 2, true)} ` +
                    `rate=${view.getUint32(fmtPtr + 4, true)} bits=${view.getUint16(fmtPtr + 14, true)} ` +
                    `align=${view.getUint16(fmtPtr + 12, true)}`);
                return parsed.hr;
            }
            buffer.format = parsed.format;
            buffer.frequency = buffer.format.sampleRate;
            buffer.playbackRate = 1.0;
            Logger.log(LogCategory.SYSTEM, `IDirectSoundBuffer8::SetFormat(${buffer.format.channels}ch ${buffer.format.sampleRate}Hz ${buffer.format.bitsPerSample}bit)`);
            return DS_OK;
        };
        this.exports["idirectsoundbuffer8_setpan"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            if (!(buffer.flags & DSBCAPS_CTRLPAN) || (buffer.flags & DSBCAPS_CTRL3D)) return DSERR_CONTROLUNAVAIL;
            const pan = Math.max(-10000, Math.min(10000, args[1] | 0));
            const panChanged = buffer.pan !== pan;
            buffer.pan = pan;
            // Instant update via Atomics
            if (buffer.sab) {
                setCtrl(buffer.sab, CTRL_PAN, buffer.pan);
            }
            if (panChanged && !mixerFedBuffers.has(buffer)) this.signalRemix(buffer);
            return DS_OK;
        };
        this.exports["idirectsoundbuffer8_restore"] = (ctx, mem, args) => {
            const buffer = this.getBuffer(args[0]);
            if (!buffer) return DSERR_INVALIDPARAM;
            buffer.bufferLost = false;
            return DS_OK;
        };
        // The DMO effects chain (DSBCAPS_CTRLFX) is not implemented: CreateSoundBuffer
        // never honours the flag, so no buffer here has an effects chain to configure.
        // DS_OK would tell the app its reverb/echo is running and leave the per-effect
        // result codes — which it reads to find out WHICH effect failed — untouched.
        this.exports["idirectsoundbuffer8_setfx"] = (ctx, mem, args) => {
            const dwEffectsCount = args[1] >>> 0;
            const pdwResultCodes = args[3] >>> 0;
            if (pdwResultCodes && dwEffectsCount && dwEffectsCount < 0x1000
                && isValidAddress(mem, pdwResultCodes, dwEffectsCount * 4, "rw")) {
                // DSFXR_UNKNOWN (5) — no effect was located, one entry per requested effect.
                // NOT 0: that is DSFXR_PRESENT, which would tell a caller inspecting the array
                // to find WHICH effect failed that all of them are in place.
                for (let i = 0; i < dwEffectsCount; i++) Mem.writeUint32(pdwResultCodes + i * 4, DSFXR_UNKNOWN);
            }
            Logger.warn(LogCategory.SYSTEM, "dsound: SetFX -> DSERR_CONTROLUNAVAIL (no DMO effects chain)");
            return DSERR_CONTROLUNAVAIL;
        };
        // AcquireResources carries the same per-effect out-array as SetFX and must fill it
        // for the same reason.
        this.exports["idirectsoundbuffer8_acquireresources"] = (ctx, mem, args) => {
            const dwEffectsCount = args[2] >>> 0;
            const pdwResultCodes = args[3] >>> 0;
            if (pdwResultCodes && dwEffectsCount && dwEffectsCount < 0x1000
                && isValidAddress(mem, pdwResultCodes, dwEffectsCount * 4, "rw")) {
                for (let i = 0; i < dwEffectsCount; i++) Mem.writeUint32(pdwResultCodes + i * 4, DSFXR_UNKNOWN);
            }
            return DSERR_CONTROLUNAVAIL;
        };
        // GetObjectInPath hands back an effect/renderer interface pointer. There is no
        // object in any path here, and the capture buffer's twin already says so.
        this.exports["idirectsoundbuffer8_getobjectinpath"] = (ctx, mem, args) => {
            const ppObject = args[4] >>> 0;
            if (ppObject && isValidAddress(mem, ppObject, 4, "rw")) Mem.writeUint32(ppObject, 0);
            return DSERR_OBJECTNOTFOUND;
        };

        this.exports["idirectsoundcapture_createcapturebuffer"] = (ctx, mem, args) => {
            const descPtr = args[1] >>> 0;
            const ppBuffer = args[2] >>> 0;
            if (!descPtr || !ppBuffer) return DSERR_INVALIDPARAM;

            const desc = this.readBufferDesc(descPtr);
            if (!desc || (desc.dwSize !== 20 && desc.dwSize !== 36)) return DSERR_INVALIDPARAM;
            if (!desc.formatPtr) return DSERR_INVALIDPARAM;

            const fmtCheck = this.parseWaveFormat(desc.formatPtr, true);
            if (fmtCheck.hr !== DS_OK || !fmtCheck.format) return fmtCheck.hr;

            let bufferBytes = desc.bufferBytes;
            const blockAlign = Math.max(1, fmtCheck.format.blockAlign);
            if (bufferBytes % blockAlign !== 0) {
                bufferBytes += blockAlign - (bufferBytes % blockAlign);
            }
            if (bufferBytes === 0) return DSERR_INVALIDPARAM;

            const ptr = this.process.memory.alloc(bufferBytes);
            mem.fill(0, ptr, ptr + bufferBytes);

            const capture: CaptureBuffer = {
                bytes: bufferBytes,
                format: fmtCheck.format,
                flags: desc.flags,
                ptr,
                capturePosition: 0,
                isCapturing: false,
                isLooping: false,
            };

            const bufPtr = this.createObject("IDirectSoundCaptureBuffer8", this.vtables.IDirectSoundCaptureBuffer8.address, undefined, capture);
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            view.setUint32(ppBuffer, bufPtr, true);
            Logger.log(LogCategory.SYSTEM, `DirectSoundCapture: CreateCaptureBuffer ${bufferBytes}b @0x${bufPtr.toString(16)}`);
            return DS_OK;
        };
        this.exports["idirectsoundcapture_getcaps"] = (ctx, mem, args) => {
            const capsPtr = args[1] >>> 0;
            if (!capsPtr) return DSERR_INVALIDPARAM;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const capsSize = view.getUint32(capsPtr, true);
            if (capsSize < DSCCAPS_SIZE) return DSERR_INVALIDPARAM;
            view.setUint32(capsPtr + 0, DSCCAPS_SIZE, true);
            view.setUint32(capsPtr + 4, DSCCAPS_CERTIFIED, true);
            view.setUint32(capsPtr + 8, 0x000000ff, true);
            view.setUint32(capsPtr + 12, 2, true);
            return DS_OK;
        };
        this.exports["idirectsoundcapture_initialize"] = () => DS_OK;

        this.exports["IDirectSoundCaptureBuffer8_QueryInterface"] = (ctx, mem, args) => {
            const thisPtr = args[0];
            const riidPtr = args[1];
            const ppvObject = args[2];
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const iidData1 = riidPtr ? view.getUint32(riidPtr, true) : 0;
            const known = [0x00000000, 0xB0210782, 0x00990DF4];
            if (!known.includes(iidData1)) {
                if (ppvObject) view.setUint32(ppvObject, 0, true);
                return E_NOINTERFACE;
            }
            if (ppvObject) view.setUint32(ppvObject, thisPtr, true);
            const obj = this.objects.get(thisPtr);
            if (obj) obj.refCount += 1;
            return DS_OK;
        };
        this.exports["IDirectSoundCaptureBuffer8_AddRef"] = (ctx, mem, args) => {
            const obj = this.objects.get(args[0]);
            if (obj) obj.refCount += 1;
            return obj ? obj.refCount : 0;
        };
        this.exports["IDirectSoundCaptureBuffer8_Release"] = (ctx, mem, args) => {
            const ptr = args[0];
            const obj = this.objects.get(ptr);
            if (!obj) return 0;
            obj.refCount -= 1;
            if (obj.refCount <= 0) {
                if (obj.capture?.ptr) {
                    this.process.memory.free(obj.capture.ptr);
                }
                this.objects.delete(ptr);
                freeComObject(this.process.memory, ptr);
            }
            return Math.max(0, obj.refCount);
        };
        this.exports["idirectsoundcapturebuffer8_getcaps"] = (ctx, mem, args) => {
            const capture = this.getCaptureBuffer(args[0]);
            if (!capture) return DSERR_INVALIDPARAM;
            const capsPtr = args[1] >>> 0;
            if (!capsPtr) return DSERR_INVALIDPARAM;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            if (view.getUint32(capsPtr, true) < DSCBCAPS_SIZE) return DSERR_INVALIDPARAM;
            view.setUint32(capsPtr + 0, DSCBCAPS_SIZE, true);
            view.setUint32(capsPtr + 4, capture.flags | DSBCAPS_LOCSOFTWARE, true);
            view.setUint32(capsPtr + 8, capture.bytes, true);
            view.setUint32(capsPtr + 12, 0, true);
            view.setUint32(capsPtr + 16, 0, true);
            return DS_OK;
        };
        this.exports["idirectsoundcapturebuffer8_getcurrentposition"] = (ctx, mem, args) => {
            const capture = this.getCaptureBuffer(args[0]);
            if (!capture) return DSERR_INVALIDPARAM;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            if (args[1]) view.setUint32(args[1], capture.capturePosition, true);
            if (args[2]) view.setUint32(args[2], capture.capturePosition, true);
            return DS_OK;
        };
        this.exports["idirectsoundcapturebuffer8_getformat"] = (ctx, mem, args) => {
            const capture = this.getCaptureBuffer(args[0]);
            if (!capture) return DSERR_INVALIDPARAM;
            const fmtPtr = args[1] >>> 0;
            if (fmtPtr) this.writeWaveFormat(mem, fmtPtr, capture.format);
            const bytesWrittenPtr = args[3] >>> 0;
            if (bytesWrittenPtr) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setUint32(bytesWrittenPtr, 18, true);
            }
            return DS_OK;
        };
        this.exports["idirectsoundcapturebuffer8_getstatus"] = (ctx, mem, args) => {
            const capture = this.getCaptureBuffer(args[0]);
            const statusPtr = args[1] >>> 0;
            if (!statusPtr) return DSERR_INVALIDPARAM;
            let status = 0;
            if (capture) {
                if (capture.isCapturing) status |= DSCBSTATUS_CAPTURING;
                if (capture.isLooping) status |= DSCBSTATUS_LOOPING;
            }
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            view.setUint32(statusPtr, status, true);
            return DS_OK;
        };
        this.exports["idirectsoundcapturebuffer8_initialize"] = () => DSERR_ALREADYINITIALIZED;
        this.exports["idirectsoundcapturebuffer8_lock"] = (ctx, mem, args) => {
            const capture = this.getCaptureBuffer(args[0]);
            if (!capture) return DSERR_INVALIDPARAM;
            const offset = Math.min(args[1] >>> 0, capture.bytes);
            const bytesRequested = args[2] >>> 0;
            const firstChunk = Math.min(bytesRequested, capture.bytes - offset);
            const secondChunk = Math.max(0, Math.min(bytesRequested - firstChunk, capture.bytes));
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            if (args[3]) view.setUint32(args[3], capture.ptr + offset, true);
            if (args[4]) view.setUint32(args[4], firstChunk, true);
            if (args[5]) view.setUint32(args[5], secondChunk > 0 ? capture.ptr : 0, true);
            if (args[6]) view.setUint32(args[6], secondChunk, true);
            return DS_OK;
        };
        this.exports["idirectsoundcapturebuffer8_unlock"] = (ctx, mem, args) => {
            const capture = this.getCaptureBuffer(args[0]);
            if (!capture) return DSERR_INVALIDPARAM;
            const bytes1 = args[2] >>> 0;
            const bytes2 = args[4] >>> 0;
            capture.capturePosition = (capture.capturePosition + bytes1 + bytes2) % Math.max(1, capture.bytes);
            return DS_OK;
        };
        this.exports["idirectsoundcapturebuffer8_start"] = (ctx, mem, args) => {
            const capture = this.getCaptureBuffer(args[0]);
            if (!capture) return DSERR_INVALIDPARAM;
            const flags = args[1] >>> 0;
            capture.isCapturing = true;
            capture.isLooping = (flags & DSCBSTART_LOOPING) !== 0;
            return DS_OK;
        };
        this.exports["idirectsoundcapturebuffer8_stop"] = (ctx, mem, args) => {
            const capture = this.getCaptureBuffer(args[0]);
            if (!capture) return DSERR_INVALIDPARAM;
            capture.isCapturing = false;
            capture.isLooping = false;
            return DS_OK;
        };
        this.exports["idirectsoundcapturebuffer8_getobjectinpath"] = () => DSERR_OBJECTNOTFOUND;
        this.exports["idirectsoundcapturebuffer8_getfxstatus"] = () => DS_OK;

        this.startNotificationPump();
    }

    /** A host-fed stream applies gain and pan in the worklet. Resetting its
     * synthetic premix depth would freeze the write cursor that drives refills. */
    setMixerFedBuffer(ptr: number, active: boolean, origin: SoundOrigin): void {
        const buffer = this.getBuffer(ptr);
        if (!buffer) return;
        if (active) mixerFedBuffers.add(buffer);
        else mixerFedBuffers.delete(buffer);
        if (active) setHostRingOrigin(buffer.id, origin);
    }

    /** Snapshot every sound buffer's playback + notification state (dbg.audio()). */
    getAudioDebugState(): any {
        const buffers: any[] = [];
        for (const [ptr, obj] of this.objects.entries()) {
            if (!obj.buffer) continue;
            const b = obj.buffer;
            let sabState = -1, sabPlay = -1, sabWrite = -1;
            let apiPlay = -1, apiWrite = -1;
            if (b.sab) {
                try {
                    sabState = getCtrl(b.sab, CTRL_STATE);
                    sabPlay = getCtrl(b.sab, CTRL_PLAY_CURSOR);
                    sabWrite = getCtrl(b.sab, CTRL_WRITE_CURSOR);
                    const apiCursors = this.peekApiCursors(b);
                    apiPlay = apiCursors.playCursor;
                    apiWrite = apiCursors.writeCursor;
                } catch { /* ignore */ }
            }
            let sampleRate = 0, blockAlign = 0;
            if (b.sab) {
                try {
                    sampleRate = getCtrl(b.sab, CTRL_SAMPLE_RATE);
                    blockAlign = getCtrl(b.sab, CTRL_BLOCK_ALIGN);
                } catch { /* ignore */ }
            }
            buffers.push({
                ptr: `0x${(ptr >>> 0).toString(16)}`,
                id: b.id,
                type: obj.type,
                isPlaying: b.isPlaying,
                isLooping: b.isLooping,
                bytes: b.bytes,
                sampleRate,
                blockAlign,
                currentPosition: b.currentPosition,
                freq: b.frequency,
                rate: b.playbackRate,
                hasSab: !!b.sab,
                sabState, sabPlay, sabWrite,
                apiPlayCursor: apiPlay,
                apiWriteCursor: apiWrite,
                // Lifetime bookkeeping: an orphan surviving a guest Release shows up here
                // as a live objRefCount/bufferRefCount pair with no matching lifeRing entry.
                objRefCount: obj.refCount,
                bufferRefCount: b.bufferRefCount,
                streamed: !!b.streamed,
                lastUnlockCursor: b.lastUnlockCursor ?? null,
                notifyCount: b.notifications?.length ?? 0,
                lastNotifyCursor: b.lastNotifyCursor ?? null,
                notifyOffsets: b.notifications?.map(n => n.offset === 0xffffffff ? 'STOP' : n.offset) ?? [],
                notifyEvents: b.notifications?.map(n => `0x${(n.eventHandle >>> 0).toString(16)}`) ?? [],
            });
        }
        return { objectCount: this.objects.size, notifyIntervalActive: this.notifyTimerId !== null, calls: this.dbgAudioCalls, lockTrace: this.dbgLockTrace.slice(-32), lifeRing: this.bufferLifeRing.slice(-96), buffers };
    }

    private startNotificationPump(): void {
        const scheduler = System.getInstance().scheduler;
        scheduler?.timerWheel.bind(TimerKind.DSOUND_NOTIFY, () => this.checkNotifications());
        if (this.notifyTimerId !== null) return;
        if (!scheduler) {
            // One-shot start (not re-entered per call like winmm), so a missing
            // scheduler here means notifications are permanently dead — make it
            // loud instead of a silent no-op.
            Logger.warn(LogCategory.SYSTEM, "DirectSound: scheduler unavailable at startNotificationPump — IDirectSoundNotify events disabled");
            return;
        }

        // Guest-visible IDirectSoundNotify events must be driven by scheduler
        // virtual time, not host setInterval. A busy-spinning guest thread can
        // starve host macrotasks, but timerWheel is polled in-band at scheduler
        // boundaries and during idle pumps.
        this.notifyTimerId = scheduler.timerWheel.add(
            10,
            true,
            TimerKind.DSOUND_NOTIFY,
            0,
            TimeService.getInstance().nowMs(),
        );
    }

    private stopNotificationPump(): void {
        if (this.notifyTimerId === null) return;
        const scheduler = System.getInstance().scheduler;
        scheduler?.timerWheel.cancel(this.notifyTimerId);
        this.notifyTimerId = null;
    }

    private advanceStalledOutput(): void {
        const elapsed = stalledOutput.elapsed(ensureAudioStatsSab(), performance.now());
        if (elapsed === 0) return;
        const advanced = new Set<SoundBuffer>();
        for (const { type, buffer } of this.objects.values()) {
            if (type !== "IDirectSoundBuffer8" || !buffer || advanced.has(buffer)) continue;
            advanced.add(buffer);
            stalledOutput.advance(buffer, elapsed);
        }
    }

    private checkNotifications(): void {
        const system = System.getInstance();
        if (!system.process || system.isExiting) return;
        const scheduler = system.scheduler;
        if (!scheduler) return;

        this.advanceStalledOutput();
        for (const obj of this.objects.values()) {
            if (obj.type !== "IDirectSoundBuffer8" || !obj.buffer) continue;
            const buffer = obj.buffer;
            // Laps the worklet vacates must be refreshed even if the app stops asking.
            if (buffer.isPlaying && buffer.sab) this.trailRing(buffer);
            if (!buffer.notifications || buffer.notifications.length === 0) continue;
            if (!buffer.sab || buffer.bytes <= 0) continue;

            const sabState = getCtrl(buffer.sab, CTRL_STATE);
            const currentCursor = ((getCtrl(buffer.sab, CTRL_PLAY_CURSOR) % this.ringSize(buffer))
                + this.hostLatencyBytes(buffer)) % buffer.bytes;

            // Check OFFSETSTOP: worklet transitioned to stopped
            if (sabState === STATE_STOPPED && buffer.isPlaying) {
                buffer.isPlaying = false;
                buffer.isLooping = false;
                for (const notif of buffer.notifications) {
                    if (notif.offset === DSBPN_OFFSETSTOP) {
                        scheduler.setEvent(notif.eventHandle);
                    }
                }
            }

            // Check position-based notifications (only while playing)
            if (sabState === STATE_PLAYING && buffer.lastNotifyCursor !== undefined) {
                const lastCursor = buffer.lastNotifyCursor;
                for (const notif of buffer.notifications) {
                    if (notif.offset === DSBPN_OFFSETSTOP) continue;
                    if (this.cursorCrossed(lastCursor, currentCursor, notif.offset, buffer.bytes)) {
                        scheduler.setEvent(notif.eventHandle);
                    }
                }
            }

            buffer.lastNotifyCursor = currentCursor;
        }
    }

    /** Check if cursor crossed a notification offset (handles circular wrap) */
    private cursorCrossed(lastCursor: number, currentCursor: number, offset: number, bufferSize: number): boolean {
        if (bufferSize === 0) return false;
        if (lastCursor === currentCursor) return false;
        if (lastCursor < currentCursor) {
            // No wrap: offset in (lastCursor, currentCursor]
            return offset > lastCursor && offset <= currentCursor;
        } else {
            // Wrapped: offset in (lastCursor, bufferSize) or [0, currentCursor]
            return offset > lastCursor || offset <= currentCursor;
        }
    }

    private cursorInRange(start: number, length: number, cursor: number, bufferSize: number): boolean {
        if (bufferSize <= 0 || length <= 0) return false;
        if (length >= bufferSize) return true;
        const normalizedStart = start % bufferSize;
        const normalizedCursor = cursor % bufferSize;
        const end = (normalizedStart + length) % bufferSize;
        if (normalizedStart < end) {
            return normalizedCursor >= normalizedStart && normalizedCursor < end;
        }
        return normalizedCursor >= normalizedStart || normalizedCursor < end;
    }

    /** Classify a LOCSOFTWARE looping buffer the guest has refilled past twice its own
     *  size as a genuine stream (a write-once static loop never gets there). The real
     *  mixer treats both the same; only the host-stall hold (holdsAtFrontier) tells them
     *  apart, because only a stream has a frontier the output can overtake. */
    private updateStreamFrontier(buffer: SoundBuffer, justWritten: number): void {
        if (!buffer.sab || buffer.bytes < 4096) return;
        buffer.cumulativeWritten = (buffer.cumulativeWritten ?? 0) + justWritten;
        if (!buffer.streamed && buffer.cumulativeWritten >= buffer.bytes * 2) {
            buffer.streamed = true;
            Logger.log(LogCategory.SYSTEM, `dsound: buffer id=${buffer.id} classified LOOP_STREAM`);
            this.syncFrontierHold(buffer);
        }
    }

    /**
     * A host pause stops the app while the output keeps playing; one longer than the host
     * latency lets the output reach ring space the app has not refilled for this lap, and the
     * stale lap is heard again. While such a pause lasts (onHostStall) a stream's output
     * therefore holds at the furthest span the app has written for its lap (the worklet fades
     * out, waits, fades in), and the reported cursor holds with it, so the app sees no more
     * time pass than was played. The pause is ours, not the app's, so concealing it here is
     * not a behavior the app can observe beyond a cursor that pauses — which is exactly what
     * a stalled mixer is. An app that stops writing by itself gets no hold: DirectSound plays
     * its ring on, and a pump that waits for the cursor to move depends on that.
     */
    private holdsAtFrontier(buffer: SoundBuffer): boolean {
        return !!buffer.streamed && buffer.isLooping && this.ringSize(buffer) > buffer.bytes;
    }

    captureSavestate(): DSoundState {
        const objects: DSoundState['objects'] = [];
        const savedRings = new Set<SoundBuffer>();
        for (const [ptr, o] of this.objects) {
            if (o.capture) throw new Error('dsound: capture buffers are not part of a v1 savestate');
            const b = o.buffer;
            let lockedRing: DSoundState['objects'][number]['lockedRing'];
            if (b?.locks?.length && b.bytes > 0
                && (!b.ptr || (this.process.memory.getSize(b.ptr) ?? 0) < b.bytes || b.ptr + b.bytes > this.getMemory().length)) {
                throw new CaptureRefusal(`dsound: locked playback buffer ${b.id} has no guest backing storage`);
            }
            if (b?.sab && b.locks?.length && !savedRings.has(b)) {
                lockedRing = {
                    pcm: new Uint8Array(b.sab, CTRL_BLOCK_BYTES).slice(),
                    playCursor: getCtrl(b.sab, CTRL_PLAY_CURSOR),
                    writeCursor: getCtrl(b.sab, CTRL_WRITE_CURSOR),
                    streaming: !!(getCtrl(b.sab, CTRL_FLAGS) & FLAG_STREAMING),
                    ...(b.stepLastCursor !== undefined ? { shownCursor: b.stepLastCursor } : {}),
                    ...(b.trailRaw !== undefined ? { trailCursor: b.trailRaw } : {}),
                };
                savedRings.add(b);
            }
            let buffer: SavedSoundBuffer | null = null;
            if (b) {
                const picked = pickSoundBuffer(b);
                const finished = !!b.sab && b.isPlaying && getCtrl(b.sab, CTRL_STATE) === STATE_STOPPED;
                const playing = b.isPlaying && !finished;
                buffer = {
                    ...picked,
                    ...(b.locks?.length ? { locks: b.locks.map(lock => ({ ...lock })) } : {}),
                    ...(finished ? { isPlaying: false, isLooping: false } : {}),
                    format: { ...b.format },
                    currentPosition: b.sab && playing ? (lockedRing?.playCursor ?? getCtrl(b.sab, CTRL_PLAY_CURSOR)) % Math.max(1, b.bytes) : b.currentPosition,
                    ds3d: { ...b.ds3d },
                    deferredDs3d: b.deferredDs3d ? { ...b.deferredDs3d } : null,
                    ...(b.notifications ? { notifications: b.notifications.map(n => ({ ...n })) } : {}),
                };
            }
            objects.push({
                ptr, type: o.type, refCount: o.refCount, isDs8: o.isDs8 ?? false, duplex: o.duplex ? { ...o.duplex } : null, buffer, ring: !!b?.sab,
                ...(o.device !== undefined ? { device: o.device } : {}),
                ...(lockedRing ? { lockedRing } : {}),
            });
        }
        return {
            objects, nextBufferId: this.nextBufferId, notifyTimerId: this.notifyTimerId, primaryByDevice: [...this.primaryByDevice],
            speakerConfig: this.speakerConfig, listener: { ...this.listenerState },
            deferredListener: this.deferredListenerState ? { ...this.deferredListenerState } : null,
        };
    }

    restoreSavestate(s: DSoundState): void {
        this.objects.clear();
        const mem = this.getMemory();
        const rebuilt = new Map<number, SoundBuffer>();
        for (const o of s.objects) {
            let buffer: SoundBuffer | undefined = o.buffer ? rebuilt.get(o.buffer.id) : undefined;
            if (o.buffer && !buffer) {
                const b = o.buffer;
                const ringBytes = b.ringBytes ?? b.bytes;
                buffer = {
                    ...(b as Partial<SoundBuffer>),
                    format: { ...b.format }, ds3d: { ...b.ds3d }, deferredDs3d: b.deferredDs3d ? { ...b.deferredDs3d } : null,
                    locks: b.locks?.length ? b.locks.map(lock => ({ ...lock })) : undefined,
                    notifications: b.notifications?.map(n => ({ ...n })),
                    isPlaying: false, sab: null, registered: false,
                } as SoundBuffer;
                if (o.ring) {
                    const sab = createAudioRingBuffer(ringBytes, {
                        channels: b.format.channels, sampleRate: b.format.sampleRate, bitsPerSample: b.format.bitsPerSample,
                    }, true);
                    setCtrl(sab, CTRL_FREQUENCY, b.frequency);
                    if (o.lockedRing) {
                        new Uint8Array(sab, CTRL_BLOCK_BYTES).set(o.lockedRing.pcm);
                        setCtrl(sab, CTRL_PLAY_CURSOR, o.lockedRing.playCursor);
                        setCtrl(sab, CTRL_WRITE_CURSOR, o.lockedRing.writeCursor);
                        if (o.lockedRing.streaming) setCtrl(sab, CTRL_FLAGS, getCtrl(sab, CTRL_FLAGS) | FLAG_STREAMING);
                        buffer.stepLastCursor = o.lockedRing.shownCursor;
                        buffer.trailRaw = o.lockedRing.trailCursor;
                    } else {
                        const src = mem.subarray(b.ptr, b.ptr + b.bytes);
                        for (let at = 0; at < ringBytes; at += b.bytes) writeRingData(sab, at, src, Math.min(b.bytes, ringBytes - at));
                    }
                    buffer.sab = sab;
                    if (b.has3D) this.flushBuffer3dToSab(buffer);
                    if (b.isPlaying) {
                        buffer.isPlaying = true;
                        buffer.playAnchorVirtualMs = TimeService.getInstance().nowMs();
                        buffer.playAnchorByte = b.currentPosition;
                        setCtrl(sab, CTRL_STOP_REQUESTED, 0);
                        setCtrl(sab, CTRL_PLAY_CURSOR, o.lockedRing?.playCursor ?? b.currentPosition);
                        setCtrl(sab, CTRL_LOOP_MODE, b.isLooping ? -1 : 1);
                        setCtrl(sab, CTRL_VOLUME, b.volumeDb);
                        setCtrl(sab, CTRL_PAN, b.pan);
                        setCtrl(sab, CTRL_DATA_LENGTH, b.isLooping ? this.ringSize(buffer) : b.bytes);
                        setCtrl(sab, CTRL_STATE, STATE_PLAYING);
                        if (o.lockedRing) setCtrl(sab, CTRL_RESERVED, 1);
                        this.syncFrontierHold(buffer);
                    }
                    registerHostRing(buffer.id, sab, DSOUND_ORIGIN);
                    buffer.registered = true;
                }
                rebuilt.set(b.id, buffer);
            }
            this.objects.set(o.ptr, {
                type: o.type as DSoundObjectType, refCount: o.refCount, buffer, isDs8: o.isDs8 || undefined, duplex: o.duplex ?? undefined,
                device: o.device,
            });
        }
        this.nextBufferId = s.nextBufferId;
        this.notifyTimerId = s.notifyTimerId;
        this.primaryByDevice = new Map(s.primaryByDevice);
        this.speakerConfig = s.speakerConfig;
        Object.assign(this.listenerState, s.listener);
        this.deferredListenerState = s.deferredListener ? { ...this.listenerState, ...s.deferredListener } : null;
        this.flushListenerToSab();
    }

    /** The app runs again when a stall ends, but its next write is still to come: a held stream
     *  is let go by that write (writeToLaps), or by the timer if the app has nothing to write. */
    private onHostStall(stalled: boolean): void {
        clearTimeout(this.hostHoldTimer);
        if (stalled) this.setHostHold((globalThis as { __noFrontierHold?: boolean }).__noFrontierHold !== true);
        else this.hostHoldTimer = setTimeout(() => this.setHostHold(false), HOST_HOLD_RELEASE_MS);
    }

    /** Holds only what the app was still feeding: a stream it has left alone for a whole lap
     *  (a loop filled in pieces, then left to repeat) has no write to wait for. */
    private setHostHold(held: boolean): void {
        const now = performance.now();
        for (const { buffer } of this.objects.values()) {
            if (!buffer?.sab) continue;
            const flags = getCtrl(buffer.sab, CTRL_FLAGS);
            const lapMs = buffer.bytes * 1000 / Math.max(1, buffer.frequency * buffer.format.blockAlign);
            const fed = (flags & FLAG_STREAMING) !== 0 && now - (buffer.streamWroteAtMs ?? -Infinity) < lapMs;
            const next = held && fed ? flags | FLAG_HOST_HOLD : flags & ~FLAG_HOST_HOLD;
            if (next !== flags) setCtrl(buffer.sab, CTRL_FLAGS, next);
        }
    }

    /** Track the app's frontier in the worklet's ring, or stop, to match holdsAtFrontier.
     *  Starting marks the whole ring written: every lap was filled from the buffer when
     *  playback (re)started. */
    private syncFrontierHold(buffer: SoundBuffer): void {
        const sab = buffer.sab;
        if (!sab) return;
        const flags = getCtrl(sab, CTRL_FLAGS);
        if (this.holdsAtFrontier(buffer)) {
            const ring = this.ringSize(buffer);
            const blockAlign = Math.max(1, buffer.format.blockAlign);
            const raw = getCtrl(sab, CTRL_PLAY_CURSOR) % ring;
            if ((flags & FLAG_STREAMING) === 0) {
                setCtrl(sab, CTRL_WRITE_CURSOR, (raw + ring - blockAlign) % ring);
                setCtrl(sab, CTRL_FLAGS, flags | FLAG_STREAMING);
            }
        } else if (flags & FLAG_STREAMING) {
            setCtrl(sab, CTRL_FLAGS, flags & ~FLAG_STREAMING);
        }
    }

    /**
     * Advance the premix ramp to `now`. Time-driven, exactly like the mixer thread:
     * the depth grows on its own refresh schedule whether or not the guest is late.
     * (An earlier model only deepened when a write was caught overlapping play, so the
     * lead could only grow AFTER the pump had already been starved once — the real mixer
     * has no starvation feedback at all, it just ramps.) Advanced lazily from
     * dsoundLeadBytes rather than on a timer: every cursor read is a refresh point, and
     * a buffer nobody queries needs no depth.
     */
    private advancePremix(buffer: SoundBuffer, now: number): number {
        let premix = buffer.premixMs ?? PREMIX_MIN_MS;
        let step = buffer.premixStepMs ?? PREMIX_STEP_MS;
        const last = buffer.premixAdvancedAtMs;
        if (last === undefined) {
            buffer.premixMs = premix;
            buffer.premixStepMs = step;
            buffer.premixAdvancedAtMs = now;
            return premix;
        }
        // Refresh interval = min(premixed/2, nextNotify) clamped to [MIN/2, MAX/2]. We
        // have no notify deadline to shorten it, so the premixed half-life is the term.
        let elapsed = now - last;
        let advancedAt = last;
        while (premix < PREMIX_MAX_MS) {
            const interval = Math.min(PREMIX_MAX_MS / 2, Math.max(PREMIX_MIN_MS / 2, premix / 2));
            if (elapsed < interval) break;
            elapsed -= interval;
            advancedAt += interval;
            premix = Math.min(PREMIX_MAX_MS, premix + step);
            step += PREMIX_STEP_MS;
        }
        buffer.premixMs = premix;
        buffer.premixStepMs = step;
        // At the ceiling the schedule no longer matters; keep the clock current so a
        // later reset restarts from now instead of replaying the whole idle gap.
        buffer.premixAdvancedAtMs = premix >= PREMIX_MAX_MS ? now : advancedAt;
        return premix;
    }

    /**
     * A remix (model, see PREMIX_MIN_MS) rewinds the next-mix position back to the write
     * cursor and rebuilds the premixed region from PREMIX_MIN_MS, so the reported write
     * cursor dips back toward play and re-ramps. Raised when a parameter that changes the
     * mixed output (volume/pan/frequency) changes on a PLAYING, unmuted buffer.
     */
    private signalRemix(buffer: SoundBuffer): void {
        if (!buffer.isPlaying) return;
        buffer.premixMs = PREMIX_MIN_MS;
        buffer.premixStepMs = PREMIX_STEP_MS;
        // Clearing the anchor rather than stamping it here keeps one clock owner: the next
        // advancePremix re-seeds from whatever `now` it is given, so the ramp cannot see a
        // reset stamped on a different time base than the one it measures against.
        buffer.premixAdvancedAtMs = undefined;
    }

    private dsoundLeadBytes(buffer: SoundBuffer, now: number = performance.now()): number {
        // All our buffers report DSBSTATUS_LOCSOFTWARE, so the write cursor is the software
        // mixer's premix frontier, NOT the ~15 ms figure of the hardware-buffer path we
        // never take. Streaming pumps are calibrated against that frontier: at a 12 ms lead
        // a 50 ms-period pump leaves the play cursor in already-consumed data ~40% of the
        // time (audible ~19 Hz crackle), and a pump slower than the ceiling crackles no
        // matter what it does — which is why the ceiling has to be the real 200 ms.
        const blockAlign = Math.max(1, buffer.format.blockAlign);
        const premixMs = this.advancePremix(buffer, now);
        const leadFrames = Math.max(64, Math.round((buffer.format.sampleRate * premixMs) / 1000));
        // A ring too short for the premix cannot hold it: the frontier takes at most half the
        // ring and leaves the other half to the app. More starves the app's own half — a
        // chunked pump then writes the chunk the mixer is reading. That lead is also the
        // runway a write-cursor pump has when a host pause stalls it (see capCursorStep).
        const half = Math.floor(buffer.bytes / 2);
        return Math.min(leadFrames * blockAlign, half - (half % blockAlign));
    }

    private ringSize(buffer: SoundBuffer): number {
        return buffer.ringBytes ?? buffer.bytes;
    }

    /**
     * The play cursor an app reads is the mixer's, not the speaker's: on Windows the kernel
     * mixer and the device queue sit behind it. Our output runs on another thread that keeps
     * playing while a host pause (a V8 GC, a GPU-client stall) stops every guest thread, so
     * the time the app has to refill before the output reaches unwritten data is all the
     * slack there is. Reporting the play cursor this far ahead of the worklet adds the same
     * kind of queue, held in the extra laps of the host ring (writeToLaps). Only a looping
     * buffer has one; a one-shot's cursor must end with its data.
     */
    private hostLatencyBytes(buffer: SoundBuffer): number {
        const ring = this.ringSize(buffer);
        if (!buffer.isLooping || ring <= buffer.bytes
            || (globalThis as { __noHostLatency?: boolean }).__noHostLatency) return 0;
        const blockAlign = Math.max(1, buffer.format.blockAlign);
        const hz = buffer.frequency > 0 ? buffer.frequency : buffer.format.sampleRate;
        const latency = Math.round((hz * HOST_LATENCY_MS) / 1000) * blockAlign;
        // The app may write a whole lap past the reported cursor; that lap must fit too.
        return Math.min(latency, ring - buffer.bytes);
    }

    /**
     * One Unlocked span -- both parts, if its Lock wrapped the buffer end -- into the host ring.
     *
     * A refill that starts behind the shown play cursor and runs on past it is one piece of
     * the app's stream, written for the next lap: its head is behind the cursor, and the
     * bytes after the head come later in the stream, not sooner. Its bytes just past the
     * cursor fall in [play, write), the region DirectSound documents as committed to the
     * mixer: a write there is not heard until the cursor comes round again. Split at the play
     * cursor instead, they play now, a lap of stream early, and the lap after hears them
     * again. Need for Speed: Porsche Unleashed refills [lastEnd, play + ~10 ms) every 50 ms in
     * its main menu, and that splice of the future into every refill was a 20 Hz crackle on
     * its music. Bytes past the write cursor are the app's to place and keep the split
     * (writeToLaps); so does a span covering the whole buffer (Quake II rewrites it all every
     * frame, and what it just mixed after the cursor is due now).
     *
     * The piece of stream is the app's, not one Lock's: NFS5 Locks the two sides of the
     * buffer end separately when its refill wraps. Spans written back to back with no cursor
     * query between them chain into one.
     */
    private writeSpanToLaps(buffer: SoundBuffer, mem: Uint8Array, pos: number, len1: number, len2: number): void {
        const size = buffer.bytes;
        if (len1 === 0) { pos = 0; len1 = len2; len2 = 0; }
        const total = len1 + len2;
        const contiguous = len2 === 0 || pos + len1 === size;
        const queryAt = buffer.stepLastQueryAt;
        let chain = spanChains.get(buffer);
        const chained = contiguous && queryAt !== undefined && chain !== undefined
            && chain.queryAt === queryAt && chain.end === pos;
        // The chain's start and how much of it came before this span.
        const start = chained ? chain!.start : pos;
        const before = chained ? chain!.bytes : 0;
        if (chain === undefined) spanChains.set(buffer, chain = { start, bytes: 0, end: 0, queryAt });
        chain.start = start;
        chain.bytes = before + total;
        chain.end = (pos + total) % size;
        chain.queryAt = queryAt;
        const shown = buffer.isPlaying && buffer.stepLastCursor !== undefined
            ? this.shownCursor(buffer, buffer.stepLastCursor) % size : -1;
        // Bytes of the chain before the shown cursor; 0 when it does not cover the cursor.
        const head = shown < 0 ? 0 : (shown - start + size) % size;
        const lead = Math.max(0, Math.floor(buffer.reportedLeadBytes ?? 0));
        const nextLapEnd = Math.min(before + total, head + lead);
        if (this.ringSize(buffer) === size || !contiguous || before + total >= size
            || head === 0 || head >= before + total || nextLapEnd <= before
            || (globalThis as { __noCommittedSplit?: boolean }).__noCommittedSplit) {
            if (len1 > 0) this.writeToLaps(buffer, mem, pos, len1);
            if (len2 > 0) this.writeToLaps(buffer, mem, 0, len2);
            return;
        }
        // Chain offset j sits at buffer offset (start + j) % size; a piece never crosses the end.
        const piece = (a: number, b: number, nextLap: boolean) => {
            const wrapAt = size - start;
            for (const [lo, hi] of [[a, Math.min(b, wrapAt)], [Math.max(a, wrapAt), b]]) {
                if (hi <= lo) continue;
                const at = (start + lo) % size;
                if (nextLap) this.writeToLaps(buffer, mem, at, hi - lo, size + lo - head);
                else this.writeToLaps(buffer, mem, at, hi - lo);
            }
        };
        piece(before, nextLapEnd, true);
        piece(nextLapEnd, before + total, false);
    }

    /**
     * Copy an Unlocked span into the lap of the host ring it is meant for and every later
     * lap already queued. The app places it relative to the play cursor it was shown, which
     * leads the worklet by the host latency, so the span's own lap is where that cursor's
     * lap puts it, not the worklet's. Later laps get it too: until the app writes them, a
     * lap's best content is the newest the app has written (what a one-lap ring would hold).
     *
     * A span that covers the shown cursor is two spans: its bytes from the cursor on belong to
     * the cursor's lap, the bytes before it (behind the cursor in the buffer) to the next one.
     * Placed whole from its start, everything the app just wrote ahead of the cursor lands a
     * lap late. Quake II locks and rewrites its entire buffer every frame, and with the span
     * kept whole every sound it mixed played a 64 KB lap (~1.5 s) after it was due.
     *
     * `fromShown`, when given, is how far past the shown cursor (in stream order, so a lap
     * on is `size` more) the span's first byte belongs; writeSpanToLaps decides it for a
     * refill that runs across the cursor.
     */
    private writeToLaps(buffer: SoundBuffer, mem: Uint8Array, pos: number, len: number, fromShown?: number): void {
        const sab = buffer.sab!;
        const size = buffer.bytes;
        const ring = this.ringSize(buffer);
        if (ring === size) {
            writeRingData(sab, pos, mem.subarray(buffer.ptr + pos, buffer.ptr + pos + len), len);
            return;
        }
        // Split exactly where the placement below measures from, or the head of the first part
        // reads as a whole lap away.
        const split = buffer.isPlaying && buffer.stepLastCursor !== undefined
            ? this.shownCursor(buffer, buffer.stepLastCursor) % size : -1;
        if (fromShown === undefined && split > pos && split < pos + len) {
            this.writeToLaps(buffer, mem, split, pos + len - split);
            this.writeToLaps(buffer, mem, pos, split - pos);
            return;
        }
        const raw = getCtrl(sab, CTRL_PLAY_CURSOR) % ring;
        // Distance from the worklet to where the span belongs.
        let start: number;
        if (buffer.isPlaying && buffer.stepLastCursor !== undefined) {
            const shown = this.shownCursor(buffer, buffer.stepLastCursor);
            // The shown cursor never leads the worklet by more than the host latency (it
            // ramps toward raw + latency, never past it), so a larger lead is a lag.
            let ahead = (shown - raw + ring) % ring;
            if (ahead > this.hostLatencyBytes(buffer)) ahead -= ring;
            start = ahead + (fromShown ?? ((pos - (shown % size) + size) % size));
        } else {
            start = (pos - (raw % size) + size) % size;
        }
        const flags = getCtrl(sab, CTRL_FLAGS);
        if (buffer.isPlaying && (flags & FLAG_STREAMING)) {
            buffer.streamWroteAtMs = performance.now();
            // The span's own lap moves the frontier; the later laps are placeholders.
            const blockAlign = Math.max(1, buffer.format.blockAlign);
            const end = Math.min(start + len, ring - blockAlign);
            const cur = (getCtrl(sab, CTRL_WRITE_CURSOR) - raw + ring) % ring;
            if (end > cur) {
                setCtrl(sab, CTRL_WRITE_CURSOR, (raw + end) % ring);
                if ((flags & FLAG_HOST_HOLD) && !hostStall.active) setCtrl(sab, CTRL_FLAGS, flags & ~FLAG_HOST_HOLD);
            }
        }
        // The farthest lap ends just behind the worklet's head, in the frames its interpolator
        // still reads (see trailRing): those are filled once the head has passed them.
        const limit = buffer.isPlaying ? ring - this.trailKeepBytes(buffer) : ring;
        for (let o = start; o < ring; o += size) {
            const a = Math.max(0, o), b = Math.min(limit, o + len);
            if (b <= a) continue;
            const src = buffer.ptr + pos + (a - o);
            writeRingData(sab, (raw + a) % ring, mem.subarray(src, src + (b - a)), b - a);
        }
    }

    /** Bytes behind the worklet's head a producer leaves alone (MIX_HISTORY_FRAMES, doubled
     *  for the head's own block granularity). */
    private trailKeepBytes(buffer: SoundBuffer): number {
        return (globalThis as { __noTrailKeep?: boolean }).__noTrailKeep
            ? 0 : 2 * MIX_HISTORY_FRAMES * Math.max(1, buffer.format.blockAlign);
    }

    /**
     * The span the worklet has just played becomes the ring's farthest lap. Refill it with
     * the buffer's current bytes, so a lap the app never rewrites still plays what the app
     * last wrote there, not what it held a ring's length ago.
     */
    private trailRing(buffer: SoundBuffer, rawAt?: number): void {
        const size = buffer.bytes;
        const ring = this.ringSize(buffer);
        if (ring === size || !buffer.isPlaying || !buffer.sab || !buffer.ptr) {
            buffer.trailRaw = undefined;
            return;
        }
        // Stop short of the head: the mixer's interpolator still reads the frames just behind
        // it, and this lap's bytes there are not the ones the app has since written for the
        // next. Refilled under it, every render quantum blended a few frames of the stream a
        // lap on into its first output samples -- a click per ~10 ms burst whenever the app
        // writes next-lap data right behind the cursor (NFS5's menu music).
        const raw = ((rawAt ?? getCtrl(buffer.sab, CTRL_PLAY_CURSOR) % ring) - this.trailKeepBytes(buffer) + ring) % ring;
        const prev = buffer.trailRaw;
        buffer.trailRaw = raw;
        if (prev === undefined) return;
        let left = (raw - prev + ring) % ring;
        if (left === 0) return;
        const mem = this.getMemory();
        let at = prev;
        while (left > 0) {
            const g = at % size;
            const n = Math.min(left, size - g, ring - at);
            writeRingData(buffer.sab, at, mem.subarray(buffer.ptr + g, buffer.ptr + g + n), n);
            at = (at + n) % ring;
            left -= n;
        }
    }

    /** A (re)started or seeked buffer begins a new lap sequence: every lap is the buffer. */
    private resyncRing(buffer: SoundBuffer): void {
        buffer.trailRaw = undefined;
        const ring = this.ringSize(buffer);
        if (!buffer.sab || !buffer.ptr || ring === buffer.bytes) return;
        const mem = this.getMemory();
        const src = mem.subarray(buffer.ptr, buffer.ptr + buffer.bytes);
        for (let at = 0; at < ring; at += buffer.bytes) writeRingData(buffer.sab, at, src, buffer.bytes);
        // Every lap is now written: re-arm the hold from a full ring.
        setCtrl(buffer.sab, CTRL_FLAGS, getCtrl(buffer.sab, CTRL_FLAGS) & ~FLAG_STREAMING);
    }

    /**
     * The REPORTED write cursor never moves backward. A remix rewinds the mixer's
     * next-mix position, not the app-visible cursor; a streaming pump sizing its refill
     * from `(write - lastWrite + size) % size` reads a retraction as a nearly-full buffer
     * and rewrites the region being mixed. The play cursor only advances, so flooring the
     * LEAD by how far play moved since the last report is exactly a monotonic write
     * cursor — and the lead still decays back onto the ramp's own value as play catches up.
     */
    private monotonicLeadBytes(buffer: SoundBuffer, playCursor: number, leadBytes: number): number {
        const prevLead = buffer.reportedLeadBytes;
        const prevPlay = buffer.lastReportedPlayCursor;
        let lead = leadBytes;
        if (prevLead !== undefined && prevPlay !== undefined) {
            const advanced = (playCursor - prevPlay + buffer.bytes) % buffer.bytes;
            lead = Math.max(leadBytes, prevLead - advanced);
        }
        buffer.reportedLeadBytes = lead;
        buffer.lastReportedPlayCursor = playCursor;
        return lead;
    }

    /**
     * The worklet renders in bursts — Chrome on Windows runs 3-4 render quanta back to back
     * every ~10 ms — so the raw SAB cursor jumps by several KB at a time. DirectSound on
     * Vista+ reads IAudioClock, which advances smoothly, and chunked pumps depend on that: a
     * 10 ms jump carries the write cursor over two 5 ms chunks and SDL fills only one. Report
     * a ramp toward the raw cursor at the nominal byte rate instead. It trails the raw
     * cursor, never leads it, so an app writing up to the play cursor cannot overwrite data
     * not yet consumed; the lag is capped at the write-cursor lead so the write cursor never
     * falls behind what was consumed.
     */
    private smoothedPlayCursor(buffer: SoundBuffer, raw: number, leadBytes: number, latencyBytes: number,
        now: number = performance.now()): number {
        // Works in host-ring coordinates; the caller reduces the result to the buffer.
        if ((globalThis as { __noCursorSmoothing?: boolean }).__noCursorSmoothing) {
            buffer.smoothRawCursor = undefined;
            buffer.stepLastCursor = raw;
            return raw;
        }
        const size = this.ringSize(buffer);
        const blockAlign = Math.max(1, buffer.format.blockAlign);
        const hz = buffer.frequency > 0 ? buffer.frequency : buffer.format.sampleRate;
        // A touch faster than nominal so the lag cannot random-walk up to the snap bound;
        // the ramp still never passes the raw cursor.
        const bytesPerMs = (hz * blockAlign * SMOOTH_RAMP_SPEEDUP) / 1000;
        let cursor: number;
        if (buffer.smoothRawCursor === undefined || bytesPerMs <= 0) {
            // A starting stream opens its output latency by ramping, not by a jump.
            buffer.smoothFromCursor = (raw - latencyBytes + size) % size;
            buffer.smoothRawCursor = raw;
            buffer.smoothRawAtMs = now;
            cursor = buffer.smoothFromCursor;
        } else if (raw !== buffer.smoothRawCursor) {
            let from = this.rampCursor(buffer, now, size, leadBytes, bytesPerMs);
            // The raw cursor only moves forward (a seek or a restart resets this state), so
            // the modular distance is always a lag, however large; never read it as a seek.
            // Past lead + latency the write cursor is behind the worklet: data is lost anyway.
            const lag = (raw - from + size) % size;
            const maxLag = leadBytes + latencyBytes;
            if (lag > maxLag) from = (raw - maxLag + size) % size;
            buffer.smoothFromCursor = from;
            buffer.smoothRawCursor = raw;
            buffer.smoothRawAtMs = now;
            cursor = from;
        } else {
            cursor = this.rampCursor(buffer, now, size, leadBytes, bytesPerMs);
        }
        const slack = Math.max(0, latencyBytes - (raw - cursor + size) % size);
        cursor = this.capCursorStep(buffer, cursor, now, (hz * blockAlign) / 1000, slack);
        return this.shownCursor(buffer, cursor);
    }

    /** A cursor as the app reads it: whole blocks. Its writes are placed against this value; a
     *  finer one would put a write that starts at the cursor behind it, a lap away. */
    private shownCursor(buffer: SoundBuffer, cursor: number): number {
        return cursor - (cursor % Math.max(1, buffer.format.blockAlign));
    }

    private rampCursor(buffer: SoundBuffer, now: number, size: number, leadBytes: number, bytesPerMs: number): number {
        const from = buffer.smoothFromCursor!;
        const gap = (buffer.smoothRawCursor! - from + size) % size;
        // Lag left behind by a held-back step (capCursorStep) drains at twice the rate,
        // so a second host pause does not stack on the first. capCursorStep still bounds
        // each query's advance, so draining faster cannot become a jump. After a long gap the
        // time alone is most of what an app that mixes ahead once per frame has written; the
        // drain adds little to it, or the cursor passes the app's data.
        const due = (now - buffer.smoothRawAtMs!) * bytesPerMs;
        const drain = gap > leadBytes / 2
            && !(globalThis as { __noCursorCatchup?: boolean }).__noCursorCatchup
            ? Math.min(due * (SMOOTH_CATCHUP_SPEEDUP - 1), SMOOTH_CATCHUP_MAX_MS * bytesPerMs) : 0;
        const moved = Math.min(gap, due + drain);
        return (from + moved) % size;
    }

    /**
     * A caller polling every millisecond never sees the cursor leap ten on real hardware,
     * because nothing stops it for ten: its thread is not descheduled that long. Here a host
     * pause (a V8 GC, a GPU-client stall) stops every guest thread at once, and a pump that
     * writes one chunk per wake then finds the cursor two chunks on and never writes the one
     * between. So the advance a buffer shows between two queries is bounded by a few of its
     * caller's typical query gaps. Holding the cursor back only spends the write-cursor lead
     * (see dsoundLeadBytes) — it can never report bytes the mixer has not consumed — and it
     * re-anchors the ramp so the lag drains over the next queries. The typical gap ignores
     * back-to-back queries (<0.2ms), so a caller that polls in bursts is judged by its real
     * period and is left alone.
     *
     * `slack` is how far back the cursor may be held before it is behind the worklet. A pump
     * that sizes its Locks from the cursor is never held further: it makes up for any step by
     * itself, and what it writes past a cursor behind the output is a lap late (Half-Life 2,
     * when its frames turn from 10 ms to 60).
     */
    private readonly stepGapScratch = new Float64Array(CURSOR_GAP_WINDOW);

    private capCursorStep(buffer: SoundBuffer, cursor: number, now: number, nominalBytesPerMs: number,
        slack = Infinity): number {
        const lastAt = buffer.stepLastQueryAt;
        const last = buffer.stepLastCursor;
        buffer.stepLastQueryAt = now;
        if (lastAt === undefined || last === undefined
            || (globalThis as { __noCursorStepCap?: boolean }).__noCursorStepCap) {
            buffer.stepLastCursor = cursor;
            return cursor;
        }
        const gap = now - lastAt;
        if (gap >= CURSOR_QUERY_BURST_MS) {
            // The median, not a mean: the gaps that matter here are exactly the outliers (a
            // host pause), and a mean they pull up would loosen the bound they must be held to.
            const ring = buffer.stepGaps ?? (buffer.stepGaps = new Float64Array(CURSOR_GAP_WINDOW));
            const count = buffer.stepGapCount ?? 0;
            ring[count % CURSOR_GAP_WINDOW] = gap;
            buffer.stepGapCount = count + 1;
            buffer.stepTypicalGapMs = medianOf(ring, Math.min(count + 1, CURSOR_GAP_WINDOW), this.stepGapScratch);
        }
        const typical = buffer.stepTypicalGapMs;
        if (typical !== undefined) {
            const size = this.ringSize(buffer);
            const advance = (cursor - last + size) % size;
            // An app that writes one Lock's worth per wake loses a whole block when the cursor
            // moves a Lock's worth or more between two of its queries, so that is the bound;
            // the query cadence only bounds apps whose Lock size is not yet known.
            // Floored at one typical gap of playback at the ramp's catch-up speed: below that
            // the bound caps the RATE, not a pause's jump. A pump that sizes each Lock from the
            // cursor delta feeds its shrinking Locks back into the bound until it streams a
            // fraction of real time; and a floor of exactly one gap at the nominal rate still
            // caps it, because every gap longer than the typical one (a timer callback a host
            // frame late) loses ground no later query may win back. The reported cursor then
            // drifts behind the worklet for good, never opens the host latency, and a pump
            // writing a fixed lead past it lands its writes a lap late (UE1 Galaxy: Harry
            // Potter 1 music and voice turn robotic, then drop out). The headroom is the
            // drain speed the ramp itself allows, so the bound never holds tighter than it.
            // Only a pump whose Lock sizes vary gets it: a delta pump's Locks follow the
            // cursor, a chunked pump Locks the same chunk every time. For the latter the
            // headroom only loosens the bound past its chunk whenever its query gaps stretch
            // (SDL2 polls back to back while it catches up after a pause): Chains of Satinav
            // then skips chunks and crackles. Its Lock size never depends on the cursor, so
            // the bound there cannot ratchet the rate and needs no catch-up speed.
            const lockCount = buffer.stepLockCount ?? 0;
            let limit: number;
            if (lockCount > 0) {
                const n = Math.min(lockCount, CURSOR_LOCK_WINDOW);
                const locks = buffer.stepLockSizes!;
                let fixedLock = true;
                for (let i = 1; i < n && fixedLock; i++) fixedLock = locks[i] === locks[0];
                limit = Math.max(typical * nominalBytesPerMs * (fixedLock ? 1 : SMOOTH_CATCHUP_SPEEDUP),
                    medianOf(locks, n, this.stepGapScratch) - Math.max(1, buffer.format.blockAlign),
                    fixedLock ? 0 : advance - slack);
            } else {
                limit = Math.max(1, typical * CURSOR_STEP_TYPICAL_GAPS) * nominalBytesPerMs;
            }
            if (advance > limit) {
                cursor = (last + Math.floor(limit)) % size;
                buffer.smoothFromCursor = cursor;
                buffer.smoothRawAtMs = now;
            }
        }
        buffer.stepLastCursor = cursor;
        return cursor;
    }

    private dsoundStoppedWriteCursor(buffer: SoundBuffer, playCursor: number): number {
        const blockAlign = Math.max(1, buffer.format.blockAlign);
        const marginFrames = Math.max(128, Math.ceil(buffer.format.sampleRate * 0.015));
        const marginBytes = Math.min(marginFrames * blockAlign, Math.floor(buffer.bytes / 2));
        return (playCursor + buffer.bytes - marginBytes) % buffer.bytes;
    }

    /**
     * Deterministic-audio diagnostic toggle (§B#5). When on, the DSound play cursor is derived
     * from instruction-anchored VIRTUAL time instead of the AudioContext-driven SAB cursor.
     *
     * Why: the SAB play cursor (CTRL_PLAY_CURSOR) is advanced by the audio worklet on the real
     * render thread — i.e. by wall-clock playback rate — so GetCurrentPosition returns a value
     * that varies run-to-run. Games gate their streaming pump on it (Lock size = play-cursor
     * delta), so this is the last wall-clock non-determinism steering guest interleaving after
     * the scheduler switch-gates were instruction-anchored (§A). Removing it turns a flaky,
     * moving-fault-site race into a reproducible one — catchable in a single trace.
     *
     * Enable from the host console with `dbgFlag('__detAudio', true)` — persisted in
     * localStorage and replayed to the worker BEFORE any game loads (same channel as
     * `__noHeapSlab`), so it is set before the first buffer plays. Flippable live too.
     */
    private isDeterministicAudio(): boolean {
        // INVARIANT: diagnostic-only, MUST stay off by default. Deriving the play cursor from
        // virtual time decouples it from the worklet's real sample consumption — if virtual and
        // wall clocks diverge (slow host), the guest under/over-fills the ring → underrun/overrun.
        // The faithful default is the SAB cursor (real DAC playback). Never flip this default on;
        // it exists to make a flaky race reproducible in a trace, not to ship.
        return (globalThis as any).__detAudio === true;
    }

    /** Play cursor advanced by virtual time since the play anchor, frame-aligned to blockAlign
     *  (matching hardware cursor granularity). Deterministic replacement for the SAB cursor. */
    private deterministicPlayCursor(buffer: SoundBuffer): number {
        const blockAlign = buffer.format.blockAlign || 1;
        // Effective byte rate honours a guest-set frequency (SetFrequency); falls back to the
        // format's native rate. rate(bytes/s) = frame size × sample rate.
        const hz = buffer.frequency > 0 ? buffer.frequency : buffer.format.sampleRate;
        const rate = hz * blockAlign;
        if (rate <= 0 || buffer.bytes <= 0) return 0;
        const nowMs = TimeService.getInstance().nowMs();
        const elapsedMs = Math.max(0, nowMs - (buffer.playAnchorVirtualMs ?? nowMs));
        const advanced = Math.floor((elapsedMs * rate) / 1000);
        let cursor = ((buffer.playAnchorByte ?? 0) + advanced) % buffer.bytes;
        cursor -= cursor % blockAlign;
        return cursor;
    }

    /** The cursors last reported to the app, for diagnostics: a query advances the reported
     *  cursor's state (capCursorStep counts every query as one of the app's steps). */
    private peekApiCursors(buffer: SoundBuffer): { playCursor: number; writeCursor: number } {
        if (!buffer.sab || buffer.bytes <= 0) return { playCursor: 0, writeCursor: 0 };
        if (!buffer.isPlaying || buffer.stepLastCursor === undefined) {
            const playCursor = (buffer.currentPosition ?? 0) % buffer.bytes;
            return { playCursor, writeCursor: this.dsoundStoppedWriteCursor(buffer, playCursor) };
        }
        const playCursor = this.shownCursor(buffer, buffer.stepLastCursor) % buffer.bytes;
        return { playCursor, writeCursor: (playCursor + (buffer.reportedLeadBytes ?? 0)) % buffer.bytes };
    }

    private getApiCursors(buffer: SoundBuffer): { playCursor: number; writeCursor: number } {
        const sab = buffer.sab;
        if (!sab || buffer.bytes <= 0) {
            return { playCursor: 0, writeCursor: 0 };
        }

        if (buffer.isPlaying) {
            const now = performance.now();
            const ring = this.ringSize(buffer);
            let cache = apiCursorCaches.get(buffer);
            if (cache === undefined || cache.sab !== sab) {
                cache = {
                    sab, ctrl: ctrlView(sab), now: NaN, raw: 0, ctrlFlags: 0, frequency: 0, isLooping: false,
                    streamed: undefined, ring: 0, bytes: 0, format: buffer.format, premixAdvancedAtMs: undefined,
                    reportedLeadBytes: undefined, smoothRawCursor: undefined, stepLastCursor: undefined,
                    trailRaw: undefined, debugFlags: 0, playCursor: 0, writeCursor: 0,
                };
                apiCursorCaches.set(buffer, cache);
            }
            const ctrl = cache.ctrl;
            const raw = Atomics.load(ctrl, CTRL_PLAY_CURSOR) % ring;
            const debugFlags = apiDebugFlags();
            if (now === cache.now && raw === cache.raw && debugFlags === cache.debugFlags
                && ring === cache.ring && buffer.bytes === cache.bytes && buffer.frequency === cache.frequency
                && buffer.isLooping === cache.isLooping && buffer.streamed === cache.streamed
                && buffer.format === cache.format && buffer.premixAdvancedAtMs === cache.premixAdvancedAtMs
                && buffer.reportedLeadBytes === cache.reportedLeadBytes
                && buffer.smoothRawCursor === cache.smoothRawCursor && buffer.stepLastCursor === cache.stepLastCursor
                && buffer.trailRaw === cache.trailRaw
                && Atomics.load(ctrl, CTRL_FLAGS) === cache.ctrlFlags) {
                return { playCursor: cache.playCursor, writeCursor: cache.writeCursor };
            }
            const leadTarget = this.dsoundLeadBytes(buffer, now);
            const latency = this.hostLatencyBytes(buffer);
            this.trailRing(buffer, raw);
            this.syncFrontierHold(buffer);
            const playCursor = (debugFlags & 32) !== 0
                ? this.deterministicPlayCursor(buffer) % buffer.bytes
                : this.smoothedPlayCursor(buffer, (raw + latency) % ring, leadTarget, latency, now) % buffer.bytes;
            // Faithful DSound: the write cursor LEADS the play cursor by the software
            // mixer's premixed region (45 ms ramping to 200 ms; see dsoundLeadBytes).
            // The span [play, write) is committed to the mixer and unsafe to
            // overwrite; a streaming app writes AHEAD of
            // `write`. Write-cursor-driven mixers (UE1/Galaxy) splice at
            // [myPos, write + latency) — placing write BEHIND play collapses their
            // lead to ~0 and produces 20 ms-periodic crackle (see worklet note in
            // bottleship-audio-worklet.ts). Natalie Brooks ignores the write cursor
            // entirely: its refill pump (NatalieBrooksSTH.exe sub_4aecd0) sizes the
            // Lock from the PLAY-cursor delta (`edi = play - lastPlayPos`) — the
            // write out-param of GetCurrentPosition is fetched and discarded — so
            // this lead choice is a no-op for that title and exists for correctness
            // toward the clients that DO read it.
            const leadBytes = this.monotonicLeadBytes(buffer, playCursor, leadTarget);
            const writeCursor = (playCursor + leadBytes) % buffer.bytes;
            cache.now = (debugFlags & 32) !== 0 ? NaN : now;
            cache.raw = raw;
            cache.ctrlFlags = Atomics.load(ctrl, CTRL_FLAGS);
            cache.frequency = buffer.frequency;
            cache.isLooping = buffer.isLooping;
            cache.streamed = buffer.streamed;
            cache.ring = ring;
            cache.bytes = buffer.bytes;
            cache.format = buffer.format;
            cache.premixAdvancedAtMs = buffer.premixAdvancedAtMs;
            cache.reportedLeadBytes = buffer.reportedLeadBytes;
            cache.smoothRawCursor = buffer.smoothRawCursor;
            cache.stepLastCursor = buffer.stepLastCursor;
            cache.trailRaw = buffer.trailRaw;
            cache.debugFlags = debugFlags;
            cache.playCursor = playCursor;
            cache.writeCursor = writeCursor;
            return { playCursor, writeCursor };
        }

        buffer.reportedLeadBytes = undefined;
        buffer.lastReportedPlayCursor = undefined;
        buffer.smoothRawCursor = undefined;
        buffer.stepLastCursor = undefined;
        const playCursor = (buffer.currentPosition ?? 0) % buffer.bytes;
        return { playCursor, writeCursor: this.dsoundStoppedWriteCursor(buffer, playCursor) };
    }

    private destroySoundBuffer(buffer: SoundBuffer): void {
        this.recordLife("destroy", buffer.id, undefined, `wasPlaying=${buffer.isPlaying} bytes=${buffer.bytes}`);
        // A destroyed buffer is not playing: drop the state before the ring goes away so
        // nothing (notification pump, debug snapshot) can read it back as live.
        buffer.isPlaying = false;
        buffer.isLooping = false;
        if (buffer.registered) {
            self.postMessage({ type: "audio_unregister", payload: { id: buffer.id } });
            buffer.registered = false;
        }
        if (buffer.ptr) {
            this.process.memory.free(buffer.ptr);
            buffer.ptr = 0;
        }
        buffer.sab = null;
        buffer.bytes = 0;
    }

    private createObject(type: DSoundObjectType, vtablePtr: number, buffer?: SoundBuffer, capture?: CaptureBuffer, isDs8?: boolean): number {
        const mem = this.getMemory();
        const objPtr = allocateComObject(this.process.memory, mem, vtablePtr);
        this.objects.set(objPtr, { type, refCount: 1, buffer, capture, isDs8 });
        return objPtr;
    }

    /**
     * A DirectSound device object owns the buffers it created: when its last reference goes,
     * they go with it, Released by the app or not (Wine's DirectSoundDevice_Release destroys
     * every secondary buffer still on the device, then the primary). Games lean on this to
     * switch tracks: Need for Speed: Underground restarts its sound system on each mode
     * change by Releasing only its IDirectSound object, then creates and plays a new
     * looping mix buffer; the old one, never Stopped or Released, kept looping its last
     * half second here — the drone after a race.
     *
     * The buffer interfaces stay allocated as dead objects rather than being freed: an app
     * that Releases its device before its buffers (a common shutdown order) then gets a
     * harmless Release and a failing call, and the guest address is never handed to a new
     * object that a late call would then hit.
     */
    private releaseDeviceBuffers(device: number): void {
        this.primaryByDevice.delete(device);
        const dead = new Set<SoundBuffer>();
        for (const obj of this.objects.values()) {
            if (obj.device !== device) continue;
            obj.device = undefined;
            if (obj.buffer) dead.add(obj.buffer);
        }
        if (dead.size === 0) return;
        for (const obj of this.objects.values()) {
            if (obj.buffer && dead.has(obj.buffer)) obj.buffer = undefined;
        }
        for (const buffer of dead) {
            if (buffer.sab || buffer.ptr || buffer.registered) this.destroySoundBuffer(buffer);
        }
    }

    private isPrimaryBuffer(ptr: number): boolean {
        for (const primary of this.primaryByDevice.values()) {
            if (primary === (ptr >>> 0)) return true;
        }
        return false;
    }

    private getBuffer(ptr: number): SoundBuffer | null {
        const obj = this.objects.get(ptr);
        if (!obj || !obj.buffer) return null;
        const validTypes: DSoundObjectType[] = ["IDirectSoundBuffer8", "IDirectSoundNotify", "IDirectSound3DListener", "IDirectSound3DBuffer"];
        if (!validTypes.includes(obj.type)) return null;
        return obj.buffer;
    }

    private getCaptureBuffer(ptr: number): CaptureBuffer | null {
        const obj = this.objects.get(ptr);
        if (!obj || obj.type !== "IDirectSoundCaptureBuffer8" || !obj.capture) return null;
        return obj.capture;
    }

    /**
     * The capture half of DirectSoundCaptureDevice_Initialize: NULL/GUID_NULL and the two
     * default-capture aliases name the one capture device DirectSoundCaptureEnumerate
     * reports; a playback alias is DSERR_NODRIVER and any other GUID is unknown.
     */
    private checkCaptureDevice(guidPtr: number): number {
        if (!guidPtr) return DS_OK;
        if (!isValidAddress(guidPtr, 16, "r")) return DSERR_INVALIDPARAM;
        const mem = this.getMemory();
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        let isNull = true;
        for (let i = 0; i < 16; i += 4) if (view.getUint32(guidPtr + i, true) !== 0) isNull = false;
        if (isNull) return DS_OK;
        if (this.guidEquals(view, guidPtr, GUID_DEFAULT_CAPTURE) ||
            this.guidEquals(view, guidPtr, GUID_DEFAULT_VOICE_CAPTURE)) return DS_OK;
        if (this.guidEquals(view, guidPtr, GUID_DEFAULT_PLAYBACK) ||
            this.guidEquals(view, guidPtr, GUID_DEFAULT_VOICE_PLAYBACK)) return DSERR_NODRIVER;
        return DSERR_INVALIDPARAM;
    }

    /**
     * IDirectSoundFullDuplex::Initialize (this, pCaptureGuid, pRendGuid, lpDscBufferDesc,
     * lpDsBufferDesc, hWnd, dwLevel, lplpDscBuffer8, lplpDsBuffer8), as Wine duplex.c: a DS8
     * render device and its buffer first, then the capture device and its buffer, and on any
     * failure nothing survives.
     */
    private initializeFullDuplex(ctx: X86Context, mem: Uint8Array, args: number[]): number {
        const obj = this.objects.get(args[0] >>> 0);
        if (!obj || obj.type !== "IDirectSoundFullDuplex") return DSERR_INVALIDPARAM;
        const ppDscb8 = args[7] >>> 0;
        const ppDsb8 = args[8] >>> 0;
        if (!ppDscb8 || !ppDsb8 || !isValidAddress(ppDscb8, 4, "rw") || !isValidAddress(ppDsb8, 4, "rw")) {
            return E_INVALIDARG;
        }
        Mem.writeUint32(ppDscb8, 0);
        Mem.writeUint32(ppDsb8, 0);
        if (obj.duplex) return DSERR_ALREADYINITIALIZED;

        const call = (name: string, callArgs: number[]): number => {
            const ret = this.exports[name]!(ctx, mem, callArgs);
            return typeof ret === "number" ? ret >>> 0 : DSERR_INVALIDPARAM;
        };
        const ds = this.createObject("IDirectSound8", this.vtables.IDirectSound8.address, undefined, undefined, true);
        let dsc = 0;
        let hr = call("idirectsound8_initialize", [ds, args[2] >>> 0]);
        if (hr === DS_OK) {
            call("idirectsound8_setcooperativelevel", [ds, args[5] >>> 0, args[6] >>> 0]);
            hr = call("idirectsound8_createsoundbuffer", [ds, args[4] >>> 0, ppDsb8, 0]);
        }
        if (hr === DS_OK) hr = this.checkCaptureDevice(args[1] >>> 0);
        if (hr === DS_OK) {
            dsc = this.createObject("IDirectSoundCapture", this.vtables.IDirectSoundCapture.address);
            hr = call("idirectsoundcapture_createcapturebuffer", [dsc, args[3] >>> 0, ppDscb8, 0]);
        }
        if (hr !== DS_OK) {
            const dsb = Mem.readUint32(ppDsb8) ?? 0;
            if (dsb) call("IDirectSoundBuffer8_Release", [dsb]);
            const dscb = Mem.readUint32(ppDscb8) ?? 0;
            if (dscb) call("IDirectSoundCaptureBuffer8_Release", [dscb]);
            Mem.writeUint32(ppDsb8, 0);
            Mem.writeUint32(ppDscb8, 0);
            if (dsc) call("IDirectSoundCapture_Release", [dsc]);
            call("IDirectSound8_Release", [ds]);
            return hr;
        }
        obj.duplex = { ds, dsc };
        return DS_OK;
    }

    /** The last reference takes the owned render and capture devices with it. */
    private releaseFullDuplex(ctx: X86Context, mem: Uint8Array, ptr: number): number {
        const obj = this.objects.get(ptr);
        if (!obj || obj.type !== "IDirectSoundFullDuplex") return 0;
        obj.refCount -= 1;
        if (obj.refCount <= 0) {
            if (obj.duplex) {
                this.exports["IDirectSound8_Release"]!(ctx, mem, [obj.duplex.ds]);
                this.exports["IDirectSoundCapture_Release"]!(ctx, mem, [obj.duplex.dsc]);
            }
            this.objects.delete(ptr);
            freeComObject(this.process.memory, ptr);
        }
        return Math.max(0, obj.refCount);
    }

    private readBufferDesc(descPtr: number): {
        dwSize: number;
        bufferBytes: number;
        flags: number;
        formatPtr: number;
        format: SoundFormat | null;
    } | null {
        if (!descPtr) return null;
        const mem = this.getMemory();
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const dwSize = view.getUint32(descPtr, true);
        const flags = view.getUint32(descPtr + 4, true);
        const bufferBytes = view.getUint32(descPtr + 8, true);
        const formatPtr = dwSize >= 20 ? view.getUint32(descPtr + 16, true) : 0;
        const format = formatPtr ? this.parseWaveFormat(formatPtr, false).format ?? null : null;
        return { dwSize, bufferBytes, flags, formatPtr, format };
    }

    private parseWaveFormat(formatPtr: number, strict: boolean): { hr: number; format?: SoundFormat } {
        if (!formatPtr) {
            return { hr: strict ? DSERR_INVALIDPARAM : DS_OK };
        }
        const mem = this.getMemory();
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const formatTag = view.getUint16(formatPtr, true);
        const channels = view.getUint16(formatPtr + 2, true);
        const sampleRate = view.getUint32(formatPtr + 4, true);
        const avgBytesPerSec = view.getUint32(formatPtr + 8, true);
        const blockAlign = view.getUint16(formatPtr + 12, true);
        const bitsPerSample = view.getUint16(formatPtr + 14, true);
        const cbSize = view.getUint16(formatPtr + 16, true);

        if (formatTag !== WAVE_FORMAT_PCM &&
            formatTag !== WAVE_FORMAT_IEEE_FLOAT &&
            formatTag !== WAVE_FORMAT_EXTENSIBLE) {
            return { hr: DSERR_BADFORMAT };
        }
        if (bitsPerSample < 8 || (bitsPerSample % 8) !== 0 ||
            channels === 0 || sampleRate === 0 || avgBytesPerSec === 0) {
            return { hr: DSERR_INVALIDPARAM };
        }
        const expectedAlign = channels * bitsPerSample / 8;
        if (blockAlign !== expectedAlign) {
            return { hr: DSERR_INVALIDPARAM };
        }
        if (channels > 2 && formatTag !== WAVE_FORMAT_EXTENSIBLE) {
            return { hr: DSERR_INVALIDPARAM };
        }
        if (formatTag === WAVE_FORMAT_EXTENSIBLE) {
            if (cbSize < 22) return { hr: DSERR_INVALIDPARAM };
            const subFormatTag = view.getUint32(formatPtr + 24, true);
            if (subFormatTag !== WAVE_FORMAT_PCM && subFormatTag !== WAVE_FORMAT_IEEE_FLOAT) {
                return { hr: DSERR_BADFORMAT };
            }
        }
        return {
            hr: DS_OK,
            format: { channels, sampleRate, avgBytesPerSec, blockAlign, bitsPerSample },
        };
    }

    private writeGuid(view: DataView, ptr: number, parts: readonly [number, number, number, ...number[]]): void {
        view.setUint32(ptr, parts[0], true);
        view.setUint16(ptr + 4, parts[1], true);
        view.setUint16(ptr + 6, parts[2], true);
        for (let i = 0; i < 8; i++) {
            view.setUint8(ptr + 8 + i, parts[3 + i]);
        }
    }

    private copyGuid(view: DataView, srcPtr: number, destPtr: number): void {
        for (let i = 0; i < 16; i++) {
            view.setUint8(destPtr + i, view.getUint8(srcPtr + i));
        }
    }

    private guidEquals(view: DataView, ptr: number, parts: readonly [number, number, number, ...number[]]): boolean {
        if (view.getUint32(ptr, true) !== parts[0]) return false;
        if (view.getUint16(ptr + 4, true) !== parts[1]) return false;
        if (view.getUint16(ptr + 6, true) !== parts[2]) return false;
        for (let i = 0; i < 8; i++) {
            if (view.getUint8(ptr + 8 + i) !== parts[3 + i]) return false;
        }
        return true;
    }

    private readWaveFormat(formatPtr: number): SoundFormat {
        const parsed = this.parseWaveFormat(formatPtr, false);
        if (parsed.format) return parsed.format;
        const mem = this.getMemory();
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        return {
            channels: view.getUint16(formatPtr + 2, true),
            sampleRate: view.getUint32(formatPtr + 4, true),
            avgBytesPerSec: view.getUint32(formatPtr + 8, true),
            blockAlign: view.getUint16(formatPtr + 12, true),
            bitsPerSample: view.getUint16(formatPtr + 14, true),
        };
    }

    private writeWaveFormat(mem: Uint8Array, formatPtr: number, format: SoundFormat): void {
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        view.setUint16(formatPtr, 1, true);
        view.setUint16(formatPtr + 2, format.channels, true);
        view.setUint32(formatPtr + 4, format.sampleRate, true);
        view.setUint32(formatPtr + 8, format.avgBytesPerSec, true);
        view.setUint16(formatPtr + 12, format.blockAlign, true);
        view.setUint16(formatPtr + 14, format.bitsPerSample, true);
        view.setUint16(formatPtr + 16, 0, true);
    }

    private flushListenerToSab(): void {
        const sab = this.listenerSab;
        if (!sab) return;
        const ctrl = new Int32Array(sab, 0, 16);
        const ls = this.listenerState;
        Atomics.store(ctrl, LCTRL_POS_X, floatToI32(ls.posX));
        Atomics.store(ctrl, LCTRL_POS_Y, floatToI32(ls.posY));
        Atomics.store(ctrl, LCTRL_POS_Z, floatToI32(ls.posZ));
        Atomics.store(ctrl, LCTRL_VEL_X, floatToI32(ls.velX));
        Atomics.store(ctrl, LCTRL_VEL_Y, floatToI32(ls.velY));
        Atomics.store(ctrl, LCTRL_VEL_Z, floatToI32(ls.velZ));
        Atomics.store(ctrl, LCTRL_FRONT_X, floatToI32(ls.frontX));
        Atomics.store(ctrl, LCTRL_FRONT_Y, floatToI32(ls.frontY));
        Atomics.store(ctrl, LCTRL_FRONT_Z, floatToI32(ls.frontZ));
        Atomics.store(ctrl, LCTRL_TOP_X, floatToI32(ls.topX));
        Atomics.store(ctrl, LCTRL_TOP_Y, floatToI32(ls.topY));
        Atomics.store(ctrl, LCTRL_TOP_Z, floatToI32(ls.topZ));
        Atomics.store(ctrl, LCTRL_DIST_FACTOR, floatToI32(ls.distanceFactor));
        Atomics.store(ctrl, LCTRL_ROLLOFF_FACTOR, floatToI32(ls.rolloffFactor));
        Atomics.store(ctrl, LCTRL_DOPPLER_FACTOR, floatToI32(ls.dopplerFactor));
    }

    private flushBuffer3dToSab(buffer: SoundBuffer): void {
        const sab = buffer.sab;
        if (!sab) return;
        const d = buffer.ds3d;
        setCtrlFloat(sab, CTRL_3D_POS_X, d.posX);
        setCtrlFloat(sab, CTRL_3D_POS_Y, d.posY);
        setCtrlFloat(sab, CTRL_3D_POS_Z, d.posZ);
        setCtrlFloat(sab, CTRL_3D_VEL_X, d.velX);
        setCtrlFloat(sab, CTRL_3D_VEL_Y, d.velY);
        setCtrlFloat(sab, CTRL_3D_VEL_Z, d.velZ);
        setCtrlFloat(sab, CTRL_3D_MIN_DIST, d.minDist);
        setCtrlFloat(sab, CTRL_3D_MAX_DIST, d.maxDist);
        setCtrl(sab, CTRL_3D_MODE, d.mode);
        setCtrl(sab, CTRL_3D_CONE_INNER, d.coneInner);
        setCtrl(sab, CTRL_3D_CONE_OUTER, d.coneOuter);
        setCtrlFloat(sab, CTRL_3D_CONE_ORI_X, d.coneOriX);
        setCtrlFloat(sab, CTRL_3D_CONE_ORI_Y, d.coneOriY);
        setCtrlFloat(sab, CTRL_3D_CONE_ORI_Z, d.coneOriZ);
        setCtrl(sab, CTRL_3D_CONE_OUTVOL, d.coneOutVol);
        setCtrl(sab, CTRL_3D_FLAGS, buffer.has3D ? 1 : 0);
    }

    private getMemory(): Uint8Array {
        return this.process.getCurrentMemory();
    }

    reset(): void {
        this.stopNotificationPump();
        const destroyedBuffers = new Set<SoundBuffer>();
        for (const [ptr, obj] of this.objects) {
            if (obj.buffer && !destroyedBuffers.has(obj.buffer)) {
                destroyedBuffers.add(obj.buffer);
                this.destroySoundBuffer(obj.buffer);
            }
            if (obj.capture?.ptr) {
                this.process.memory.free(obj.capture.ptr);
                obj.capture.ptr = 0;
            }
            freeComObject(this.process.memory, ptr);
        }
        this.objects.clear();
        this.primaryByDevice.clear();
        this.speakerConfig = DEFAULT_SPEAKER_CONFIG;
        this.nextBufferId = DSOUND_AUDIO_ID_BASE;
        this.listenerState = {
            posX: 0, posY: 0, posZ: 0,
            velX: 0, velY: 0, velZ: 0,
            frontX: 0, frontY: 0, frontZ: 1,
            topX: 0, topY: 1, topZ: 0,
            distanceFactor: 1.0, rolloffFactor: 1.0, dopplerFactor: 1.0,
        };
        this.deferredListenerState = null;
        this.flushListenerToSab();
    }

    recreateVTables(): void {
        if (this.process) {
            this.vtables = createVTablesFromDescriptor(this.process, dsoundModule);
            Logger.verbose(LogCategory.SYSTEM, `DirectSound: Recreated vtables after reset`);

            for (const [name, info] of Object.entries(this.vtables)) {
                Logger.verbose(LogCategory.SYSTEM, `DirectSound: Recreated vtable ${name} at 0x${info.address.toString(16)} (${info.size} methods)`);
            }

            this.startNotificationPump();
        }
    }
}
