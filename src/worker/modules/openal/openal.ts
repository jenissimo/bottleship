/**
 * OpenAL (wrap_oal.dll) + ALUT (alut.dll) — HLE modules with real WebAudio playback.
 *
 * FBN Engine games (House of 1000 Doors, etc.) use OpenAL for all audio.
 * FBNSound.dll imports wrap_oal.dll and alut.dll.
 *
 * Audio path: alBufferData stores PCM → alSourcePlay creates SAB ring buffer
 * → posts audio_register to main thread → AudioWorklet plays.
 *
 * A source is STATIC (alSourcei AL_BUFFER) or STREAMING (alSourceQueueBuffers).
 * A streaming source plays its whole queue through ONE circular ring and retires
 * buffers to AL_BUFFERS_PROCESSED as the worklet consumes them — that count is the
 * only signal an app's refill loop runs on, so it must come from the play cursor
 * rather than from an explicit stop.
 *
 * All OpenAL functions use cdecl calling convention.
 */

import { IModule } from "../../core/module";
import { Process } from "../../core/process";
import { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Logger, LogCategory } from "../../core/logger";
import {
    createAudioRingBuffer,
    writeRingData,
    setCtrl,
    getCtrl,
    setCtrlFloat,
    CTRL_STATE,
    CTRL_DATA_LENGTH,
    CTRL_LOOP_MODE,
    CTRL_VOLUME,
    CTRL_FREQUENCY,
    CTRL_STOP_REQUESTED,
    CTRL_FLAGS,
    CTRL_3D_POS_X,
    CTRL_3D_POS_Y,
    CTRL_3D_POS_Z,
    CTRL_3D_FLAGS,
    STATE_PLAYING,
    STATE_PAUSED,
    STATE_STOPPED,
    FLAG_CIRCULAR,
    FLAG_STREAMING,
    CTRL_BLOCK_BYTES,
    CTRL_RESERVED,
    CTRL_PLAY_CURSOR,
    CTRL_WRITE_CURSOR,
    floatToI32,
    i32ToFloat,
} from "../../../audio/audio-ring-buffer";
import { Mem } from "../../core/memory/mem-accessor";
import { savestateParticipants, savestatesEnabled, stateKeys, type FieldPolicy } from "../../savestate/participant";
import type { SaveValue } from "../../savestate/value-codec";
import {
    ALContextSpatial, ALListenerState, ALSourceSpatial,
    createALListenerSab, createContextSpatial, createListenerState, createSourceSpatial,
    gainToCentibels, writeListener, writeSourceMotion, writeSourceSpatial,
    AL_CONE_INNER_ANGLE, AL_CONE_OUTER_ANGLE, AL_CONE_OUTER_GAIN,
    AL_DIRECTION, AL_DISTANCE_MODEL, AL_DOPPLER_FACTOR, AL_MAX_DISTANCE,
    AL_MAX_GAIN, AL_MIN_GAIN, AL_ORIENTATION, AL_POSITION, AL_REFERENCE_DISTANCE,
    AL_ROLLOFF_FACTOR, AL_SOURCE_RELATIVE, AL_SPEED_OF_SOUND, AL_VELOCITY,
} from "./spatial";

// ── OpenAL constants ─────────────────────────────────────────────────────────
const AL_NO_ERROR       = 0;
const AL_FALSE          = 0;
const AL_TRUE           = 1;
const ALC_FALSE         = 0;
const ALC_TRUE          = 1;
const ALC_NO_ERROR      = 0;
const ALUT_ERROR_NO_ERROR = 0;

// AL_SOURCE_STATE values
const AL_INITIAL = 0x1011;
const AL_PLAYING = 0x1012;
const AL_PAUSED  = 0x1013;
const AL_STOPPED = 0x1014;

// Source properties
const AL_PITCH          = 0x1003;
const AL_GAIN           = 0x100A;
const AL_LOOPING        = 0x1007;
const AL_BUFFER         = 0x1009;
const AL_SOURCE_STATE   = 0x1010;
const AL_BUFFERS_QUEUED = 0x1015;
const AL_BUFFERS_PROCESSED = 0x1016;
const AL_SEC_OFFSET     = 0x1024;
const AL_SAMPLE_OFFSET  = 0x1025;
const AL_BYTE_OFFSET    = 0x1026;
const AL_SOURCE_TYPE    = 0x1027;

// Buffer properties
const AL_FREQUENCY      = 0x2001;
const AL_BITS           = 0x2002;
const AL_CHANNELS       = 0x2003;
const AL_SIZE           = 0x2004;

// Format enums
const AL_FORMAT_MONO8    = 0x1100;
const AL_FORMAT_MONO16   = 0x1101;
const AL_FORMAT_STEREO8  = 0x1102;
const AL_FORMAT_STEREO16 = 0x1103;

// ALC string queries
const ALC_DEFAULT_DEVICE_SPECIFIER    = 0x1004;
const ALC_DEVICE_SPECIFIER            = 0x1005;
const ALC_EXTENSIONS                  = 0x1006;
const ALC_ALL_DEVICES_SPECIFIER       = 0x1013;
const ALC_DEFAULT_ALL_DEVICES_SPECIFIER = 0x1012;

// ALC integer queries (ALC 1.1) and the attributes a device reports.
const ALC_MAJOR_VERSION   = 0x1000;
const ALC_MINOR_VERSION   = 0x1001;
const ALC_ATTRIBUTES_SIZE = 0x1002;
const ALC_ALL_ATTRIBUTES  = 0x1003;
const ALC_FREQUENCY       = 0x1007;
const ALC_REFRESH         = 0x1008;
const ALC_SYNC            = 0x1009;
const ALC_MONO_SOURCES    = 0x1010;
const ALC_STEREO_SOURCES  = 0x1011;
const ALC_CAPTURE_SAMPLES = 0x312;
const ALC_INVALID_DEVICE  = 0xA001;
const ALC_INVALID_CONTEXT = 0xA002;
const ALC_INVALID_ENUM    = 0xA003;
const ALC_INVALID_VALUE   = 0xA004;
const ALC_OUT_OF_MEMORY   = 0xA005;

/** What a device advertises: the mixer runs at 44.1 kHz, and sources are only bounded by memory. */
const ALC_DEVICE_ATTRIBUTES: readonly number[] = [
    ALC_FREQUENCY, 44100,
    ALC_REFRESH, 50,
    ALC_SYNC, ALC_FALSE,
    ALC_MONO_SOURCES, 255,
    ALC_STEREO_SOURCES, 1,
];

/** Extensions answered truthfully: device enumeration works through alcGetString(NULL, …). */
const ALC_EXTENSION_LIST: readonly string[] = ["ALC_ENUMERATION_EXT", "ALC_ENUMERATE_ALL_EXT"];

const ALC_ENUMS: Record<string, number> = {
    ALC_MAJOR_VERSION, ALC_MINOR_VERSION, ALC_ATTRIBUTES_SIZE, ALC_ALL_ATTRIBUTES,
    ALC_FREQUENCY, ALC_REFRESH, ALC_SYNC, ALC_MONO_SOURCES, ALC_STEREO_SOURCES,
    ALC_DEFAULT_DEVICE_SPECIFIER, ALC_DEVICE_SPECIFIER, ALC_EXTENSIONS,
    ALC_DEFAULT_ALL_DEVICES_SPECIFIER, ALC_ALL_DEVICES_SPECIFIER,
    ALC_INVALID_DEVICE, ALC_INVALID_CONTEXT, ALC_INVALID_ENUM, ALC_INVALID_VALUE, ALC_OUT_OF_MEMORY, ALC_NO_ERROR,
};

const ALC_DEVICE_NAME = "BottleShip OpenAL";

// AL string queries
const AL_VENDOR     = 0xB001;
const AL_VERSION    = 0xB002;
const AL_RENDERER   = 0xB003;
const AL_EXTENSIONS = 0xB004;

// ── Internal types ───────────────────────────────────────────────────────────

interface ALBuffer {
    id: number;
    format: number;       // AL_FORMAT_*
    sampleRate: number;
    channels: number;     // 1 or 2
    bitsPerSample: number; // 8 or 16
    data: Uint8Array;     // raw PCM copy
}

/** One buffer in a streaming source's queue, tracked against the ring it feeds. */
interface ALQueueEntry {
    bufId: number;
    /** Ring bytes this buffer contributes. */
    bytes: number;
    /** Bytes of it already appended to the ring. */
    appended: number;
    /** `ALStream.written` at which its last byte lands; -1 until fully appended. */
    end: number;
}

/**
 * The ring a streaming (queued) source plays through.
 *
 * One ring for the source's whole life, not one per buffer: an OpenAL queue plays
 * back to back with no gap, and a per-buffer ring would restart the worklet at every
 * boundary. `written` is monotonic, so the worklet's modulo play cursor unwraps
 * exactly (see streamPlayed) and buffer retirement is byte-accurate.
 */
interface ALStream {
    sab: SharedArrayBuffer;
    ringBytes: number;
    frameBytes: number;
    channels: number;
    sampleRate: number;
    bits: number;
    /** Total bytes ever appended — never wrapped. */
    written: number;
}

interface ALSource {
    id: number;
    state: number;        // AL_INITIAL / AL_PLAYING / AL_PAUSED / AL_STOPPED
    bufferId: number;     // bound static buffer (0 = none)
    gain: number;         // 0.0 .. 1.0+
    pitch: number;        // 0.5 .. 2.0
    looping: boolean;
    spatial: ALSourceSpatial;
    // Queue for streaming
    queue: ALQueueEntry[];
    processedBuffers: number[];
    stream: ALStream | null;
    // Audio worklet registration (static buffer playback)
    audioId: number;      // 0 = not registered
    sab: SharedArrayBuffer | null;
    streamAudioId: number;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Fold the worklet's playback state into `src.state` before it is reported.
 *
 * A real OpenAL source that reaches the end of a non-looping buffer transitions to
 * AL_STOPPED on its own; nothing has to call alSourceStop. We only ever WROTE CTRL_STATE,
 * so a source stayed AL_PLAYING for life and every voice looked busy forever — an engine
 * that hunts for a free/finished voice (UE1's ALAudio Update → FindLeastImportantSound)
 * then spins waiting for a state that can never arrive.
 *
 * The worklet stores STATE_STOPPED when it finishes the last loop, so the completion is
 * already published; this reads it back. Looping sources never stop by themselves, and a
 * source with no SAB has no playback to report — both keep their bookkeeping state.
 */
function syncSourceState(src: ALSource): void {
    if (src.state !== AL_PLAYING || !src.sab) return;
    if (getCtrl(src.sab, CTRL_STATE) === STATE_STOPPED) src.state = AL_STOPPED;
}

/** Ring capacity for a streaming source: enough for several of the app's own buffers. */
function streamRingBytes(entryBytes: number, frameBytes: number): number {
    const want = Math.min(Math.max(entryBytes * 4, 96 * 1024), 4 * 1024 * 1024);
    return Math.max(frameBytes * 2, Math.floor(want / frameBytes) * frameBytes);
}

function writeString(process: Process, str: string): number {
    const bytes = new TextEncoder().encode(str + "\0");
    const ptr = process.memory.alloc(bytes.length, "THUNK_DATA", "rw");
    const mem = process.getCurrentMemory();
    mem.set(bytes, ptr);
    return ptr;
}

function readCString(mem: Uint8Array, ptr: number): string {
    if (!ptr) return "";
    let end = ptr;
    while (end < mem.length && mem[end] !== 0 && end - ptr < 256) end++;
    return String.fromCharCode(...mem.subarray(ptr, end));
}

function formatChannels(format: number): number {
    return (format === AL_FORMAT_STEREO8 || format === AL_FORMAT_STEREO16) ? 2 : 1;
}

function formatBits(format: number): number {
    return (format === AL_FORMAT_MONO16 || format === AL_FORMAT_STEREO16) ? 16 : 8;
}

/** Floats a source property carries. Only the three vectors are multi-valued. */
function sourceParamFloats(param: number): number {
    return (param === AL_POSITION || param === AL_VELOCITY || param === AL_DIRECTION) ? 3 : 1;
}

/** Floats a listener property carries. AL_ORIENTATION is the at/up pair, so six. */
function listenerParamFloats(param: number): number {
    if (param === AL_ORIENTATION) return 6;
    return (param === AL_POSITION || param === AL_VELOCITY) ? 3 : 1;
}

let audioIdCounter = 0x0A000001;

export const OPENAL_FIELDS = {
    name: 'transient', exports: 'host', process: 'host', nextDeviceId: 'save', nextContextId: 'save', nextSourceId: 'save',
    nextBufferId: 'save', currentContext: 'save', currentDevice: 'save', buffers: 'save', sources: 'save', stringPtrs: 'save',
    lastPumpAllMs: 'transient', alcError: 'save', listener: 'save', global: 'save', listenerSab: 'host', fv: 'transient',
} as const satisfies Record<string, FieldPolicy>;

export const OPENAL_SOURCE_FIELDS = {
    id: 'save', state: 'save', bufferId: 'save', gain: 'save', pitch: 'save', looping: 'save', spatial: 'save', queue: 'save',
    processedBuffers: 'save', stream: 'derive', audioId: 'host', sab: 'host', streamAudioId: 'host',
} as const satisfies Record<keyof ALSource, FieldPolicy>;

export interface OpenALSourceState {
    id: number;
    state: number;
    bufferId: number;
    gain: number;
    pitch: number;
    looping: boolean;
    spatial: ALSourceSpatial;
    queue: number[];
    processedBuffers: number[];
    playOffset: number;
}

export interface OpenALState {
    counters: [number, number, number, number];
    currentContext: number;
    currentDevice: number;
    alcError: number;
    buffers: ALBuffer[];
    sources: OpenALSourceState[];
    strings: Array<[string, number]>;
    listener: ALListenerState;
    global: ALContextSpatial;
}

export const OPENAL_SCHEMA = {
    module: OPENAL_FIELDS,
    source: OPENAL_SOURCE_FIELDS,
    buffer: ['bitsPerSample', 'channels', 'data', 'format', 'id', 'sampleRate'],
    sourceState: stateKeys<OpenALSourceState>({
        id: true, state: true, bufferId: true, gain: true, pitch: true, looping: true, spatial: true, queue: true, processedBuffers: true,
        playOffset: true,
    }),
    state: stateKeys<OpenALState>({
        counters: true, currentContext: true, currentDevice: true, alcError: true, buffers: true, sources: true, strings: true,
        listener: true, global: true,
    }),
};

// ── OpenAL Module (wrap_oal.dll) ─────────────────────────────────────────────

export class OpenAL implements IModule {
    name = "wrap_oal";
    exports: Record<string, ThunkImplementation> = {};
    private process!: Process;

    // Handle allocators
    private nextDeviceId  = 0xAD000001;
    private nextContextId = 0xAC000001;
    private nextSourceId  = 1;
    private nextBufferId  = 1;

    // State
    private currentContext = 0;
    private currentDevice  = 0;
    private buffers = new Map<number, ALBuffer>();
    private sources = new Map<number, ALSource>();

    // Pre-allocated string pointers
    private stringPtrs = new Map<string, number>();

    private lastPumpAllMs = 0;
    private alcError = ALC_NO_ERROR;

    // 3D state. One listener per context, exactly as in AL.
    private listener: ALListenerState = createListenerState();
    private global: ALContextSpatial = createContextSpatial();
    private listenerSab: SharedArrayBuffer | null = null;
    /** Scratch for every *fv marshal — six floats covers AL_ORIENTATION, the widest. */
    private readonly fv = new Float32Array(6);

    captureSavestate(): OpenALState {
        for (const src of this.sources.values()) syncSourceState(src);
        return {
            counters: [this.nextDeviceId, this.nextContextId, this.nextSourceId, this.nextBufferId],
            currentContext: this.currentContext,
            currentDevice: this.currentDevice,
            alcError: this.alcError,
            buffers: [...this.buffers.values()].map(b => ({ ...b })),
            sources: [...this.sources.values()].map(src => {
                const playOffset = this.playOffsetOf(src);
                return {
                    id: src.id, state: src.state, bufferId: src.bufferId, gain: src.gain, pitch: src.pitch, looping: src.looping,
                    spatial: { ...src.spatial }, queue: src.queue.map(e => e.bufId), processedBuffers: [...src.processedBuffers],
                    playOffset,
                };
            }),
            strings: [...this.stringPtrs],
            listener: { ...this.listener },
            global: { ...this.global },
        };
    }

    private playOffsetOf(src: ALSource): number {
        if (src.state !== AL_PLAYING && src.state !== AL_PAUSED) return 0;
        if (src.sab) {
            return getCtrl(src.sab, CTRL_STATE) === STATE_STOPPED ? 0 : getCtrl(src.sab, CTRL_PLAY_CURSOR);
        }
        if (!src.stream) return 0;
        const st = src.stream;
        const played = this.streamPlayed(st);
        this.retirePlayed(src, played);
        const head = src.queue.find(e => e.bytes > 0);
        if (!head) return 0;
        const start = head.end >= 0 ? head.end - head.bytes : st.written - head.appended;
        const into = Math.min(Math.max(0, played - start), head.bytes);
        return into - into % st.frameBytes;
    }

    restoreSavestate(s: OpenALState): void {
        for (const src of this.sources.values()) {
            this.unregisterAudio(src);
            this.releaseStream(src);
        }
        [this.nextDeviceId, this.nextContextId, this.nextSourceId, this.nextBufferId] = s.counters;
        this.currentContext = s.currentContext;
        this.currentDevice = s.currentDevice;
        this.alcError = s.alcError;
        this.buffers = new Map(s.buffers.map(b => [b.id, { ...b }]));
        this.stringPtrs = new Map(s.strings);
        this.listener = { ...s.listener };
        this.global = { ...s.global };
        this.listenerSab = null;
        this.sources = new Map(s.sources.map(saved => [saved.id, {
            id: saved.id, state: saved.state, bufferId: saved.bufferId, gain: saved.gain, pitch: saved.pitch, looping: saved.looping,
            spatial: { ...saved.spatial },
            queue: saved.queue.map(bufId => ({ bufId, bytes: this.buffers.get(bufId)?.data.byteLength ?? 0, appended: 0, end: -1 })),
            processedBuffers: [...saved.processedBuffers], stream: null, audioId: 0, sab: null, streamAudioId: 0,
        } satisfies ALSource]));
        if (this.currentContext) this.publishListener();
        for (const saved of s.sources) {
            if (saved.state !== AL_PLAYING && saved.state !== AL_PAUSED) continue;
            const src = this.sources.get(saved.id)!;
            const head = src.queue.find(e => e.bytes > 0);
            if (head) head.appended = saved.playOffset;
            this.playSource(src.id, head ? 0 : saved.playOffset);
            if (saved.state === AL_PAUSED) this.pauseSource(src.id);
        }
    }

    registerSavestate(): () => void {
        return savestateParticipants.add({
            id: 'openal', version: 1, order: 80, covers: ['wrap_oal', 'openal32'], schema: OPENAL_SCHEMA as unknown as SaveValue,
            capture: () => this.captureSavestate() as unknown as SaveValue,
            restore: (saved) => this.restoreSavestate(saved as unknown as OpenALState),
        });
    }

    initialize(process: Process): void {
        if (savestatesEnabled()) this.registerSavestate();
        this.process = process;

        // ── ALC (context management) ─────────────────────────────────────

        this.exports["alcOpenDevice"] = (_ctx, _mem, _args) => {
            this.currentDevice = this.nextDeviceId++;
            Logger.log(LogCategory.SYSTEM, `[OpenAL] alcOpenDevice → 0x${this.currentDevice.toString(16)}`);
            return this.currentDevice;
        };

        this.exports["alcCloseDevice"] = () => { return ALC_TRUE; };
        this.exports["alcCreateContext"] = (_ctx, _mem, _args) => {
            this.currentContext = this.nextContextId++;
            // AL's listener exists from context creation, at the origin facing -Z. Publishing
            // it now is what lets a source be spatialized against a listener the app never
            // touches — without it the mixer would have no listener and skip 3D entirely.
            this.publishListener();
            return this.currentContext;
        };
        this.exports["alcDestroyContext"] = () => 0;
        this.exports["alcMakeContextCurrent"] = (_ctx, _mem, args) => {
            this.currentContext = args[0];
            return ALC_TRUE;
        };
        this.exports["alcGetCurrentContext"] = () => this.currentContext;
        this.exports["alcGetContextsDevice"] = () => this.currentDevice;
        this.exports["alcProcessContext"] = () => 0;
        this.exports["alcSuspendContext"] = () => 0;
        this.exports["alcGetError"] = () => {
            const err = this.alcError;
            this.alcError = ALC_NO_ERROR;
            return err;
        };
        this.exports["alcGetString"] = (_ctx, _mem, args) => this.getAlcString(args[0], args[1]);
        this.exports["alcGetIntegerv"] = (_ctx, mem, args) => {
            const [device, param, size, dataPtr] = args;
            const values = this.alcIntegers(device, param);
            if (!values) { this.alcError = ALC_INVALID_ENUM; return 0; }
            if (!dataPtr || size <= 0 || size < values.length) { this.alcError = ALC_INVALID_VALUE; return 0; }
            // One validated write over the whole extent: a pointer near the end of memory
            // fails as a unit instead of leaving a partial result behind.
            const out = new Uint8Array(values.length * 4);
            const outView = new DataView(out.buffer);
            for (let i = 0; i < values.length; i++) outView.setInt32(i * 4, values[i], true);
            if (Mem.writeBytes(dataPtr, out) !== out.length) this.alcError = ALC_INVALID_VALUE;
            return 0;
        };
        this.exports["alcIsExtensionPresent"] = (_ctx, mem, args) => {
            const name = readCString(mem, args[1]).toUpperCase();
            return ALC_EXTENSION_LIST.includes(name) ? ALC_TRUE : ALC_FALSE;
        };
        this.exports["alcGetProcAddress"] = () => 0;
        this.exports["alcGetEnumValue"] = (_ctx, mem, args) => ALC_ENUMS[readCString(mem, args[1])] ?? 0;
        this.exports["alcCaptureOpenDevice"] = () => 0;
        this.exports["alcCaptureCloseDevice"] = () => ALC_TRUE;
        this.exports["alcCaptureStart"] = () => 0;
        this.exports["alcCaptureStop"] = () => 0;
        this.exports["alcCaptureSamples"] = () => 0;

        // ── AL (core state) ──────────────────────────────────────────────

        // Safety net for an app that never polls a streaming source's state: the ring
        // still has to be topped up and its buffers retired. Throttled — alGetError is
        // one of the hottest calls an OpenAL app makes.
        this.exports["alGetError"] = () => {
            const now = performance.now();
            if (now - this.lastPumpAllMs >= 4) {
                this.lastPumpAllMs = now;
                for (const src of this.sources.values()) this.pumpStream(src);
            }
            return AL_NO_ERROR;
        };
        this.exports["alEnable"] = () => 0;
        this.exports["alDisable"] = () => 0;
        this.exports["alIsEnabled"] = () => AL_FALSE;
        this.exports["alGetString"] = (_ctx, _mem, args) => this.getAlString(args[0]);
        this.exports["alGetBoolean"] = () => AL_FALSE;
        this.exports["alGetBooleanv"] = () => 0;
        this.exports["alGetInteger"] = () => 0;
        this.exports["alGetIntegerv"] = () => 0;
        this.exports["alGetFloat"] = () => 0;
        this.exports["alGetFloatv"] = () => 0;
        this.exports["alGetDouble"] = () => 0;
        this.exports["alGetDoublev"] = () => 0;
        this.exports["alGetEnumValue"] = () => 0;
        this.exports["alGetProcAddress"] = () => 0;
        this.exports["alIsExtensionPresent"] = () => AL_FALSE;
        this.exports["alDistanceModel"] = (_ctx, _mem, args) => {
            this.global.distanceModel = args[0];
            this.publishListener();
            return 0;
        };
        this.exports["alDopplerFactor"] = (_ctx, _mem, args) => {
            const v = i32ToFloat(args[0] | 0);
            if (v >= 0) { this.global.dopplerFactor = v; this.publishListener(); }
            return 0;
        };
        // Pre-1.1 spelling of the same quantity: AL_DOPPLER_VELOCITY scaled the speed of
        // sound rather than replacing it. Kept so an app written against 1.0 still shifts.
        this.exports["alDopplerVelocity"] = (_ctx, _mem, args) => {
            const v = i32ToFloat(args[0] | 0);
            if (v > 0) { this.global.speedOfSound = v; this.publishListener(); }
            return 0;
        };
        this.exports["alSpeedOfSound"] = (_ctx, _mem, args) => {
            const v = i32ToFloat(args[0] | 0);
            if (v > 0) { this.global.speedOfSound = v; this.publishListener(); }
            return 0;
        };

        // ── Listener ─────────────────────────────────────────────────────

        this.exports["alListenerf"] = (_ctx, _mem, args) => {
            this.setListenerFloats(args[0], i32ToFloat(args[1] | 0), 0, 0, 1);
            return 0;
        };
        this.exports["alListener3f"] = (_ctx, _mem, args) => {
            this.setListenerFloats(args[0], i32ToFloat(args[1] | 0), i32ToFloat(args[2] | 0),
                                   i32ToFloat(args[3] | 0), 3);
            return 0;
        };
        // AL_ORIENTATION is the six-float at/up pair and has no 3f spelling, so fv is the
        // ONLY way an app can turn the listener — the call UE1 makes every frame.
        this.exports["alListenerfv"] = (_ctx, _mem, args) => {
            const [param, ptr] = args;
            const n = listenerParamFloats(param);
            if (!ptr || !Mem.readFloat32Into(ptr, n, this.fv)) return 0;
            if (param === AL_ORIENTATION) {
                this.setListenerOrientation(this.fv[0]!, this.fv[1]!, this.fv[2]!,
                                            this.fv[3]!, this.fv[4]!, this.fv[5]!);
            } else {
                this.setListenerFloats(param, this.fv[0]!, this.fv[1]!, this.fv[2]!, n);
            }
            return 0;
        };
        this.exports["alListeneri"] = () => 0;
        this.exports["alListener3i"] = () => 0;
        this.exports["alListeneriv"] = () => 0;

        this.exports["alGetListenerf"] = (_ctx, mem, args) => {
            const [param, valuePtr] = args;
            if (valuePtr) {
                const dv = new DataView(mem.buffer, mem.byteOffset);
                dv.setFloat32(valuePtr, param === AL_GAIN ? this.listener.gain : 0, true);
            }
            return 0;
        };
        this.exports["alGetListener3f"] = (_ctx, mem, args) => {
            const [param, p1, p2, p3] = args;
            const n = this.readListenerFloats(param);
            const dv = new DataView(mem.buffer, mem.byteOffset);
            if (n >= 3) {
                if (p1) dv.setFloat32(p1, this.fv[0]!, true);
                if (p2) dv.setFloat32(p2, this.fv[1]!, true);
                if (p3) dv.setFloat32(p3, this.fv[2]!, true);
            }
            return 0;
        };
        this.exports["alGetListenerfv"] = (_ctx, mem, args) => {
            const [param, valuePtr] = args;
            const n = this.readListenerFloats(param);
            if (valuePtr && n > 0) {
                const dv = new DataView(mem.buffer, mem.byteOffset);
                for (let i = 0; i < n; i++) dv.setFloat32(valuePtr + i * 4, this.fv[i]!, true);
            }
            return 0;
        };
        this.exports["alGetListeneri"] = () => 0;
        this.exports["alGetListeneriv"] = () => 0;
        this.exports["alGetListener3i"] = () => 0;

        // ── Sources ──────────────────────────────────────────────────────

        this.exports["alGenSources"] = (_ctx, mem, args) => {
            const [n, sourcesPtr] = args;
            const dv = new DataView(mem.buffer, mem.byteOffset);
            for (let i = 0; i < n; i++) {
                const id = this.nextSourceId++;
                this.sources.set(id, {
                    id, state: AL_INITIAL, bufferId: 0,
                    gain: 1.0, pitch: 1.0, looping: false,
                    spatial: createSourceSpatial(),
                    queue: [], processedBuffers: [], stream: null,
                    audioId: 0, sab: null, streamAudioId: 0,
                });
                dv.setUint32(sourcesPtr + i * 4, id, true);
            }
            return 0;
        };

        this.exports["alDeleteSources"] = (_ctx, mem, args) => {
            const [n, sourcesPtr] = args;
            const dv = new DataView(mem.buffer, mem.byteOffset);
            for (let i = 0; i < n; i++) {
                const id = dv.getUint32(sourcesPtr + i * 4, true);
                this.stopSource(id);
                this.sources.delete(id);
            }
            return 0;
        };

        this.exports["alIsSource"] = (_ctx, _mem, args) => {
            return this.sources.has(args[0]) ? AL_TRUE : AL_FALSE;
        };

        this.exports["alSourcef"] = (_ctx, _mem, args) => {
            this.setSourceFloats(args[0], args[1], i32ToFloat(args[2] | 0), 0, 0, 1);
            return 0;
        };

        this.exports["alSource3f"] = (_ctx, _mem, args) => {
            this.setSourceFloats(args[0], args[1], i32ToFloat(args[2] | 0),
                                 i32ToFloat(args[3] | 0), i32ToFloat(args[4] | 0), 3);
            return 0;
        };

        // The per-frame path: an engine's Update pushes AL_POSITION/AL_VELOCITY for every
        // live voice through this entry point, so it must cost a bounds-checked read and
        // a few stores — never a recomputation.
        this.exports["alSourcefv"] = (_ctx, _mem, args) => {
            const [sourceId, param, ptr] = args;
            const n = sourceParamFloats(param);
            if (!ptr || !Mem.readFloat32Into(ptr, n, this.fv)) return 0;
            this.setSourceFloats(sourceId, param, this.fv[0]!, this.fv[1]!, this.fv[2]!, n);
            return 0;
        };

        this.exports["alSourcei"] = (_ctx, _mem, args) => {
            const [sourceId, param, value] = args;
            const src = this.sources.get(sourceId);
            if (!src) return 0;
            switch (param) {
                case AL_BUFFER:
                    src.bufferId = value;
                    // Spec: attaching a buffer (0 included) clears the source's queue.
                    this.releaseStream(src);
                    src.queue.length = 0;
                    src.processedBuffers.length = 0;
                    break;
                case AL_LOOPING:
                    src.looping = value !== 0;
                    // A streaming source's ring must never stop at its own end — the queue
                    // decides when the source is exhausted, not the ring extent.
                    if (src.sab) setCtrl(src.sab, CTRL_LOOP_MODE, src.looping ? -1 : 1);
                    break;
                case AL_SOURCE_RELATIVE:
                    src.spatial.relative = value !== 0;
                    this.publishSpatial(src);
                    break;
                // Integer spellings of properties AL also exposes as floats: an app may set
                // the same state through either, so they must land in the same place.
                case AL_CONE_INNER_ANGLE:
                case AL_CONE_OUTER_ANGLE:
                case AL_REFERENCE_DISTANCE:
                case AL_MAX_DISTANCE:
                case AL_ROLLOFF_FACTOR:
                    this.setSourceFloats(sourceId, param, value, 0, 0, 1);
                    break;
            }
            return 0;
        };

        this.exports["alSource3i"] = (_ctx, _mem, args) => {
            const [sourceId, param, v1, v2, v3] = args;
            this.setSourceFloats(sourceId, param, v1 | 0, v2 | 0, v3 | 0, 3);
            return 0;
        };
        this.exports["alSourceiv"] = (ctx, mem, args) => {
            const [sourceId, param, ptr] = args;
            if (!ptr) return 0;
            const dv = new DataView(mem.buffer, mem.byteOffset);
            if (sourceParamFloats(param) >= 3) {
                this.setSourceFloats(sourceId, param, dv.getInt32(ptr, true),
                                     dv.getInt32(ptr + 4, true), dv.getInt32(ptr + 8, true), 3);
            } else {
                this.exports["alSourcei"]!(ctx, mem, [sourceId, param, dv.getInt32(ptr, true)]);
            }
            return 0;
        };

        this.exports["alGetSourcef"] = (_ctx, mem, args) => {
            const [sourceId, param, valuePtr] = args;
            const n = this.readSourceFloats(sourceId, param);
            if (valuePtr) {
                const dv = new DataView(mem.buffer, mem.byteOffset);
                dv.setFloat32(valuePtr, n > 0 ? this.fv[0]! : 0, true);
            }
            return 0;
        };

        this.exports["alGetSource3f"] = (_ctx, mem, args) => {
            const [sourceId, param, p1, p2, p3] = args;
            const n = this.readSourceFloats(sourceId, param);
            if (n >= 3) {
                const dv = new DataView(mem.buffer, mem.byteOffset);
                if (p1) dv.setFloat32(p1, this.fv[0]!, true);
                if (p2) dv.setFloat32(p2, this.fv[1]!, true);
                if (p3) dv.setFloat32(p3, this.fv[2]!, true);
            }
            return 0;
        };

        this.exports["alGetSourcefv"] = (_ctx, mem, args) => {
            const [sourceId, param, valuePtr] = args;
            const n = this.readSourceFloats(sourceId, param);
            if (valuePtr && n > 0) {
                const dv = new DataView(mem.buffer, mem.byteOffset);
                for (let i = 0; i < n; i++) dv.setFloat32(valuePtr + i * 4, this.fv[i]!, true);
            }
            return 0;
        };

        this.exports["alGetSourcei"] = (_ctx, mem, args) => {
            const [sourceId, param, valuePtr] = args;
            const src = this.sources.get(sourceId);
            const dv = new DataView(mem.buffer, mem.byteOffset);
            let value = 0;
            if (src) {
                this.pumpStream(src);
                if (param === AL_SOURCE_STATE) syncSourceState(src);
                switch (param) {
                    case AL_SOURCE_STATE: value = src.state; break;
                    // Spec: AL_BUFFERS_QUEUED counts everything still attached to the
                    // queue, processed-but-not-yet-unqueued included.
                    case AL_BUFFERS_QUEUED: value = src.queue.length + src.processedBuffers.length; break;
                    case AL_BUFFERS_PROCESSED: value = src.processedBuffers.length; break;
                    case AL_BUFFER: value = src.bufferId; break;
                    case AL_LOOPING: value = src.looping ? AL_TRUE : AL_FALSE; break;
                    case AL_SOURCE_RELATIVE: value = src.spatial.relative ? AL_TRUE : AL_FALSE; break;
                    case AL_CONE_INNER_ANGLE: value = Math.round(src.spatial.coneInnerAngle); break;
                    case AL_CONE_OUTER_ANGLE: value = Math.round(src.spatial.coneOuterAngle); break;
                }
            }
            if (valuePtr) dv.setInt32(valuePtr, value, true);
            return 0;
        };

        this.exports["alGetSource3i"] = (_ctx, mem, args) => {
            const [sourceId, param, p1, p2, p3] = args;
            const n = this.readSourceFloats(sourceId, param);
            if (n >= 3) {
                const dv = new DataView(mem.buffer, mem.byteOffset);
                if (p1) dv.setInt32(p1, Math.round(this.fv[0]!), true);
                if (p2) dv.setInt32(p2, Math.round(this.fv[1]!), true);
                if (p3) dv.setInt32(p3, Math.round(this.fv[2]!), true);
            }
            return 0;
        };
        // Same contract as alGetSourcei for every single-valued property (which is all of
        // the ones above) — returning a bare 0 would report AL_SOURCE_STATE as "not a state"
        // and re-open the never-finishes hole through the other entry point.
        this.exports["alGetSourceiv"] = this.exports["alGetSourcei"];

        // ── Source playback ──────────────────────────────────────────────

        this.exports["alSourcePlay"] = (_ctx, _mem, args) => {
            this.playSource(args[0]);
            return 0;
        };

        this.exports["alSourceStop"] = (_ctx, _mem, args) => {
            this.stopRequest(args[0]);
            return 0;
        };

        this.exports["alSourcePause"] = (_ctx, _mem, args) => {
            this.pauseSource(args[0]);
            return 0;
        };

        this.exports["alSourceRewind"] = (_ctx, _mem, args) => {
            this.rewindSource(args[0]);
            return 0;
        };

        this.exports["alSourcePlayv"] = (_ctx, mem, args) => {
            const [n, ptr] = args;
            const dv = new DataView(mem.buffer, mem.byteOffset);
            for (let i = 0; i < n; i++) this.playSource(dv.getUint32(ptr + i * 4, true));
            return 0;
        };

        this.exports["alSourceStopv"] = (_ctx, mem, args) => {
            const [n, ptr] = args;
            const dv = new DataView(mem.buffer, mem.byteOffset);
            for (let i = 0; i < n; i++) this.stopRequest(dv.getUint32(ptr + i * 4, true));
            return 0;
        };

        this.exports["alSourcePausev"] = (_ctx, mem, args) => {
            const [n, ptr] = args;
            const dv = new DataView(mem.buffer, mem.byteOffset);
            for (let i = 0; i < n; i++) this.pauseSource(dv.getUint32(ptr + i * 4, true));
            return 0;
        };

        this.exports["alSourceRewindv"] = (_ctx, mem, args) => {
            const [n, ptr] = args;
            const dv = new DataView(mem.buffer, mem.byteOffset);
            for (let i = 0; i < n; i++) this.rewindSource(dv.getUint32(ptr + i * 4, true));
            return 0;
        };

        // ── Streaming (queue/unqueue) ────────────────────────────────────

        this.exports["alSourceQueueBuffers"] = (_ctx, mem, args) => {
            const [sourceId, nb, buffersPtr] = args;
            const src = this.sources.get(sourceId);
            if (!src) return 0;
            const dv = new DataView(mem.buffer, mem.byteOffset);
            for (let i = 0; i < nb; i++) {
                const bufId = dv.getUint32(buffersPtr + i * 4, true);
                const buf = this.buffers.get(bufId);
                src.queue.push({ bufId, bytes: buf?.data.byteLength ?? 0, appended: 0, end: -1 });
            }
            // Queueing onto a source that is already playing extends it without a restart.
            this.pumpStream(src);
            return 0;
        };

        this.exports["alSourceUnqueueBuffers"] = (_ctx, mem, args) => {
            const [sourceId, nb, buffersPtr] = args;
            const src = this.sources.get(sourceId);
            if (src) this.pumpStream(src);
            const dv = new DataView(mem.buffer, mem.byteOffset);
            for (let i = 0; i < nb; i++) {
                const bufId = src?.processedBuffers.shift() ?? 0;
                dv.setUint32(buffersPtr + i * 4, bufId, true);
            }
            return 0;
        };

        // ── Buffers ──────────────────────────────────────────────────────

        this.exports["alGenBuffers"] = (_ctx, mem, args) => {
            const [n, buffersPtr] = args;
            const dv = new DataView(mem.buffer, mem.byteOffset);
            for (let i = 0; i < n; i++) {
                const id = this.nextBufferId++;
                this.buffers.set(id, {
                    id, format: AL_FORMAT_MONO16,
                    sampleRate: 44100, channels: 1, bitsPerSample: 16,
                    data: new Uint8Array(0),
                });
                dv.setUint32(buffersPtr + i * 4, id, true);
            }
            return 0;
        };

        this.exports["alDeleteBuffers"] = (_ctx, mem, args) => {
            const [n, buffersPtr] = args;
            const dv = new DataView(mem.buffer, mem.byteOffset);
            for (let i = 0; i < n; i++) {
                this.buffers.delete(dv.getUint32(buffersPtr + i * 4, true));
            }
            return 0;
        };

        this.exports["alIsBuffer"] = (_ctx, _mem, args) => {
            return this.buffers.has(args[0]) ? AL_TRUE : AL_FALSE;
        };

        this.exports["alBufferData"] = (_ctx, mem, args) => {
            const [bufferId, format, dataPtr, size, freq] = args;
            const buf = this.buffers.get(bufferId);
            if (!buf) return 0;

            buf.format = format;
            buf.sampleRate = freq;
            buf.channels = formatChannels(format);
            buf.bitsPerSample = formatBits(format);
            // Copy PCM data from guest memory
            buf.data = new Uint8Array(size);
            buf.data.set(mem.subarray(dataPtr, dataPtr + size));

            Logger.verbose(LogCategory.SYSTEM,
                `[OpenAL] alBufferData(buf=${bufferId}, fmt=0x${format.toString(16)}, ` +
                `size=${size}, freq=${freq}, ch=${buf.channels}, bits=${buf.bitsPerSample})`);
            return 0;
        };

        this.exports["alBufferf"] = () => 0;
        this.exports["alBuffer3f"] = () => 0;
        this.exports["alBufferfv"] = () => 0;
        this.exports["alBufferi"] = () => 0;
        this.exports["alBuffer3i"] = () => 0;
        this.exports["alBufferiv"] = () => 0;
        this.exports["alGetBufferf"] = () => 0;
        this.exports["alGetBuffer3f"] = () => 0;
        this.exports["alGetBufferfv"] = () => 0;

        this.exports["alGetBufferi"] = (_ctx, mem, args) => {
            const [bufferId, param, valuePtr] = args;
            const buf = this.buffers.get(bufferId);
            const dv = new DataView(mem.buffer, mem.byteOffset);
            let value = 0;
            if (buf) {
                switch (param) {
                    case AL_FREQUENCY: value = buf.sampleRate; break;
                    case AL_BITS:      value = buf.bitsPerSample; break;
                    case AL_CHANNELS:  value = buf.channels; break;
                    case AL_SIZE:      value = buf.data.byteLength; break;
                }
            }
            if (valuePtr) dv.setInt32(valuePtr, value, true);
            return 0;
        };

        this.exports["alGetBuffer3i"] = () => 0;
        this.exports["alGetBuffer3f"] = () => 0;
        this.exports["alGetBufferiv"] = () => 0;

        // ── EAX ──────────────────────────────────────────────────────────

        this.exports["EAXGet"] = () => 0;
        this.exports["EAXSet"] = () => 0;
    }

    // ── 3D state ─────────────────────────────────────────────────────────

    /**
     * A source is spatialized only if its audio is MONO. AL plays a stereo buffer as
     * authored — no attenuation, no panning — and honouring that is what stops music and
     * pre-mixed ambience from being pulled down by a distance curve meant for point sources.
     */
    private sourceIsMono(src: ALSource): boolean {
        if (src.stream) return src.stream.channels === 1;
        const buf = src.bufferId ? this.buffers.get(src.bufferId) : undefined;
        if (buf) return buf.channels === 1;
        const head = src.queue.find(e => e.bytes > 0);
        const queued = head ? this.buffers.get(head.bufId) : undefined;
        return queued ? queued.channels === 1 : true;
    }

    /** Every live ring this source feeds — a static buffer and a queue ring are distinct. */
    private publishSpatial(src: ALSource): void {
        const mono = this.sourceIsMono(src);
        if (src.sab) writeSourceSpatial(src.sab, src.spatial, mono);
        if (src.stream) writeSourceSpatial(src.stream.sab, src.spatial, mono);
    }

    private publishMotion(src: ALSource): void {
        if (src.sab) writeSourceMotion(src.sab, src.spatial);
        if (src.stream) writeSourceMotion(src.stream.sab, src.spatial);
    }

    private publishListener(): void {
        if (!this.listenerSab) this.listenerSab = createALListenerSab();
        writeListener(this.listenerSab, this.listener, this.global);
    }

    /**
     * One landing place for every float-valued source property, whatever spelling the app
     * used (alSourcef / alSource3f / alSourcefv / the integer siblings). `count` is how
     * many of v1..v3 the caller actually supplied, so a 3-vector set through a 1-float
     * entry point is ignored rather than silently zeroing y and z.
     */
    private setSourceFloats(sourceId: number, param: number, v1: number, v2: number, v3: number, count: number): void {
        const src = this.sources.get(sourceId);
        if (!src) return;
        const sp = src.spatial;
        switch (param) {
            case AL_POSITION:
                if (count < 3) return;
                sp.posX = v1; sp.posY = v2; sp.posZ = v3;
                this.publishMotion(src);
                return;
            case AL_VELOCITY:
                if (count < 3) return;
                sp.velX = v1; sp.velY = v2; sp.velZ = v3;
                this.publishMotion(src);
                return;
            case AL_DIRECTION:
                if (count < 3) return;
                sp.dirX = v1; sp.dirY = v2; sp.dirZ = v3;
                break;
            case AL_GAIN: {
                src.gain = v1;
                const cb = gainToCentibels(v1);
                if (src.sab) setCtrl(src.sab, CTRL_VOLUME, cb);
                if (src.stream) setCtrl(src.stream.sab, CTRL_VOLUME, cb);
                return;
            }
            case AL_PITCH:
                src.pitch = v1;
                if (src.sab && src.bufferId) {
                    const buf = this.buffers.get(src.bufferId);
                    if (buf) setCtrl(src.sab, CTRL_FREQUENCY, Math.round(buf.sampleRate * v1));
                }
                if (src.stream) {
                    setCtrl(src.stream.sab, CTRL_FREQUENCY, Math.round(src.stream.sampleRate * v1));
                }
                return;
            case AL_MIN_GAIN:           sp.minGain = v1; break;
            case AL_MAX_GAIN:           sp.maxGain = v1; break;
            case AL_REFERENCE_DISTANCE: sp.referenceDistance = v1; break;
            case AL_MAX_DISTANCE:       sp.maxDistance = v1; break;
            case AL_ROLLOFF_FACTOR:     sp.rolloffFactor = v1; break;
            case AL_CONE_INNER_ANGLE:   sp.coneInnerAngle = v1; break;
            case AL_CONE_OUTER_ANGLE:   sp.coneOuterAngle = v1; break;
            case AL_CONE_OUTER_GAIN:    sp.coneOuterGain = v1; break;
            default: return;
        }
        this.publishSpatial(src);
    }

    /** Fill `this.fv` with a source property and return how many floats it holds. */
    private readSourceFloats(sourceId: number, param: number): number {
        const src = this.sources.get(sourceId);
        if (!src) return 0;
        const sp = src.spatial;
        switch (param) {
            case AL_POSITION:  this.fv[0] = sp.posX; this.fv[1] = sp.posY; this.fv[2] = sp.posZ; return 3;
            case AL_VELOCITY:  this.fv[0] = sp.velX; this.fv[1] = sp.velY; this.fv[2] = sp.velZ; return 3;
            case AL_DIRECTION: this.fv[0] = sp.dirX; this.fv[1] = sp.dirY; this.fv[2] = sp.dirZ; return 3;
            case AL_GAIN:               this.fv[0] = src.gain; return 1;
            case AL_PITCH:              this.fv[0] = src.pitch; return 1;
            case AL_MIN_GAIN:           this.fv[0] = sp.minGain; return 1;
            case AL_MAX_GAIN:           this.fv[0] = sp.maxGain; return 1;
            case AL_REFERENCE_DISTANCE: this.fv[0] = sp.referenceDistance; return 1;
            case AL_MAX_DISTANCE:       this.fv[0] = sp.maxDistance; return 1;
            case AL_ROLLOFF_FACTOR:     this.fv[0] = sp.rolloffFactor; return 1;
            case AL_CONE_INNER_ANGLE:   this.fv[0] = sp.coneInnerAngle; return 1;
            case AL_CONE_OUTER_ANGLE:   this.fv[0] = sp.coneOuterAngle; return 1;
            case AL_CONE_OUTER_GAIN:    this.fv[0] = sp.coneOuterGain; return 1;
            default: return 0;
        }
    }

    private setListenerFloats(param: number, v1: number, v2: number, v3: number, count: number): void {
        switch (param) {
            case AL_POSITION:
                if (count < 3) return;
                this.listener.posX = v1; this.listener.posY = v2; this.listener.posZ = v3;
                break;
            case AL_VELOCITY:
                if (count < 3) return;
                this.listener.velX = v1; this.listener.velY = v2; this.listener.velZ = v3;
                break;
            case AL_GAIN:
                this.listener.gain = v1;
                break;
            default: return;
        }
        this.publishListener();
    }

    /** AL_ORIENTATION: at (first three) then up (last three), both in world space. */
    private setListenerOrientation(atX: number, atY: number, atZ: number,
                                   upX: number, upY: number, upZ: number): void {
        this.listener.atX = atX; this.listener.atY = atY; this.listener.atZ = atZ;
        this.listener.upX = upX; this.listener.upY = upY; this.listener.upZ = upZ;
        this.publishListener();
    }

    private readListenerFloats(param: number): number {
        const l = this.listener;
        switch (param) {
            case AL_POSITION: this.fv[0] = l.posX; this.fv[1] = l.posY; this.fv[2] = l.posZ; return 3;
            case AL_VELOCITY: this.fv[0] = l.velX; this.fv[1] = l.velY; this.fv[2] = l.velZ; return 3;
            case AL_ORIENTATION:
                this.fv[0] = l.atX; this.fv[1] = l.atY; this.fv[2] = l.atZ;
                this.fv[3] = l.upX; this.fv[4] = l.upY; this.fv[5] = l.upZ;
                return 6;
            case AL_GAIN: this.fv[0] = l.gain; return 1;
            default: return 0;
        }
    }

    /** Diagnostic snapshot of the 3D model — the half of an AL source `openalSources` cannot see. */
    openalSpatial(): unknown {
        const sources: unknown[] = [];
        for (const src of this.sources.values()) {
            const sp = src.spatial;
            sources.push({
                id: src.id,
                spatialized: (src.sab || src.stream) ? this.sourceIsMono(src) : false,
                relative: sp.relative,
                pos: [sp.posX, sp.posY, sp.posZ],
                vel: [sp.velX, sp.velY, sp.velZ],
                dir: [sp.dirX, sp.dirY, sp.dirZ],
                gain: src.gain, minGain: sp.minGain, maxGain: sp.maxGain,
                refDistance: sp.referenceDistance, maxDistance: sp.maxDistance,
                rolloff: sp.rolloffFactor,
                cone: [sp.coneInnerAngle, sp.coneOuterAngle, sp.coneOuterGain],
            });
        }
        return {
            listener: { ...this.listener },
            global: { ...this.global },
            listenerPublished: !!this.listenerSab,
            sources,
        };
    }

    // ── Playback engine ──────────────────────────────────────────────────

    private playSource(sourceId: number, startByte = 0): void {
        const src = this.sources.get(sourceId);
        if (!src) return;

        // A queued source plays its whole queue through one ring, not just its head.
        if (!src.bufferId && (src.queue.length > 0 || src.stream)) {
            if (src.stream && src.state === AL_PAUSED) {
                setCtrl(src.stream.sab, CTRL_STATE, STATE_PLAYING);
            }
            src.state = AL_PLAYING;
            this.pumpStream(src);
            return;
        }

        const buf = src.bufferId ? this.buffers.get(src.bufferId) : undefined;

        if (!buf || buf.data.byteLength === 0) {
            // Nothing to play, so nothing is playing. A source parked in AL_PLAYING with no
            // playback behind it never comes back, and an engine that hunts for a finished
            // voice (UE1's ALAudio Update) then sees every voice busy for the rest of the run.
            this.unregisterAudio(src);
            src.state = AL_STOPPED;
            return;
        }

        // If already playing with a SAB, just resume
        if (src.sab && src.state === AL_PAUSED) {
            setCtrl(src.sab, CTRL_STATE, STATE_PLAYING);
            src.state = AL_PLAYING;
            return;
        }

        // Stop previous playback if any
        this.unregisterAudio(src);

        // Create SAB ring buffer
        const sab = createAudioRingBuffer(buf.data.byteLength, {
            channels: buf.channels,
            sampleRate: buf.sampleRate,
            bitsPerSample: buf.bitsPerSample,
        }, false /* not circular — linear one-shot or looping */);

        // Write PCM data
        writeRingData(sab, 0, buf.data, buf.data.byteLength);
        setCtrl(sab, CTRL_DATA_LENGTH, buf.data.byteLength);
        setCtrl(sab, CTRL_LOOP_MODE, src.looping ? -1 : 1);
        setCtrl(sab, CTRL_VOLUME, gainToCentibels(src.gain));
        setCtrl(sab, CTRL_FREQUENCY, Math.round(buf.sampleRate * src.pitch));
        if (src.looping) {
            setCtrl(sab, CTRL_FLAGS, FLAG_CIRCULAR);
        }

        writeSourceSpatial(sab, src.spatial, buf.channels === 1);

        // Register with AudioWorklet
        const audioId = audioIdCounter++;
        (self as any).postMessage({ type: "audio_register", payload: { id: audioId, sab } });

        if (startByte > 0) {
            setCtrl(sab, CTRL_PLAY_CURSOR, startByte);
            setCtrl(sab, CTRL_RESERVED, 1);
        }

        // Start playing
        setCtrl(sab, CTRL_STATE, STATE_PLAYING);

        src.sab = sab;
        src.audioId = audioId;
        src.state = AL_PLAYING;

        Logger.verbose(LogCategory.SYSTEM,
            `[OpenAL] playSource(${sourceId}) buf=${src.bufferId} size=${buf.data.byteLength} ` +
            `freq=${buf.sampleRate} ch=${buf.channels} loop=${src.looping}`);
    }

    private stopSource(sourceId: number): void {
        const src = this.sources.get(sourceId);
        if (!src) return;

        if (src.sab) {
            setCtrl(src.sab, CTRL_STOP_REQUESTED, 1);
        }
        this.unregisterAudio(src);
        this.releaseStream(src);
        src.state = AL_STOPPED;

        // Spec: stopping marks every buffer still in the queue as processed.
        while (src.queue.length > 0) {
            src.processedBuffers.push(src.queue.shift()!.bufId);
        }
    }

    /**
     * alSourceStop as the app sees it. Spec (OpenAL 1.1, 4.3.6): stopping an AL_INITIAL
     * source is a legal NOP — it stays INITIAL and its queue stays pending. Only a source
     * that has actually been played goes to AL_STOPPED with its queue marked processed.
     *
     * UE1-derived ALAudio (HP2's PlaySound) starts every streamed sound with
     * Queue(N pre-filled chunks) → Stop → Rewind → Play. Treating that Stop as a real
     * stop retired all N opening chunks before a sample was heard: Play found an empty
     * queue, the engine's underrun path then refilled those buffers with chunk N+, and
     * every voice-over line began N chunks in.
     */
    private stopRequest(sourceId: number): void {
        const src = this.sources.get(sourceId);
        if (!src || src.state === AL_INITIAL) return;
        this.stopSource(sourceId);
    }

    /**
     * alSourceRewind: back to AL_INITIAL with the WHOLE queue pending again — buffers
     * already processed but not unqueued play once more from the head, as in OpenAL Soft,
     * and AL_BUFFERS_PROCESSED reads 0. Rewinding an AL_INITIAL source is a NOP.
     */
    private rewindSource(sourceId: number): void {
        const src = this.sources.get(sourceId);
        if (!src || src.state === AL_INITIAL) return;
        if (src.sab) setCtrl(src.sab, CTRL_STOP_REQUESTED, 1);
        this.unregisterAudio(src);
        this.releaseStream(src);
        const pending = src.processedBuffers.map((bufId) => ({
            bufId, bytes: this.buffers.get(bufId)?.data.byteLength ?? 0, appended: 0, end: -1,
        }));
        src.queue = pending.concat(src.queue);
        src.processedBuffers.length = 0;
        src.state = AL_INITIAL;
    }

    private pauseSource(sourceId: number): void {
        const src = this.sources.get(sourceId);
        if (!src || src.state !== AL_PLAYING) return;

        if (src.sab) {
            setCtrl(src.sab, CTRL_STATE, STATE_PAUSED);
        }
        if (src.stream) {
            setCtrl(src.stream.sab, CTRL_STATE, STATE_PAUSED);
        }
        src.state = AL_PAUSED;
    }

    private unregisterAudio(src: ALSource): void {
        if (src.audioId) {
            (self as any).postMessage({ type: "audio_unregister", payload: { id: src.audioId } });
            src.audioId = 0;
        }
        src.sab = null;
    }

    // ── Streaming queue engine ───────────────────────────────────────────

    private releaseStream(src: ALSource): void {
        if (src.streamAudioId) {
            (self as any).postMessage({ type: "audio_unregister", payload: { id: src.streamAudioId } });
            src.streamAudioId = 0;
        }
        src.stream = null;
        for (const e of src.queue) { e.appended = 0; e.end = -1; }
    }

    /**
     * Ring bytes the worklet has consumed, unwrapped from its modulo play cursor.
     *
     * Exact because the producer never runs more than one ring-length ahead: the gap
     * between the two modulo cursors IS the unplayed backlog.
     */
    private streamPlayed(st: ALStream): number {
        const play = getCtrl(st.sab, CTRL_PLAY_CURSOR) % st.ringBytes;
        const write = st.written % st.ringBytes;
        const used = (write - play + st.ringBytes) % st.ringBytes;
        return Math.max(0, st.written - used);
    }

    private createStream(src: ALSource, buf: ALBuffer, entryBytes: number): ALStream {
        const frameBytes = Math.max(1, buf.channels * (buf.bitsPerSample >> 3));
        const ringBytes = streamRingBytes(entryBytes, frameBytes);
        const sab = createAudioRingBuffer(ringBytes, {
            channels: buf.channels,
            sampleRate: buf.sampleRate,
            bitsPerSample: buf.bitsPerSample,
        }, true /* circular */);

        setCtrl(sab, CTRL_FLAGS, FLAG_CIRCULAR | FLAG_STREAMING);
        setCtrl(sab, CTRL_DATA_LENGTH, ringBytes);
        setCtrl(sab, CTRL_PLAY_CURSOR, 0);
        setCtrl(sab, CTRL_WRITE_CURSOR, 0);
        setCtrl(sab, CTRL_RESERVED, 1);
        // Play-once on a circular streaming ring: the worklet wraps the ring (FLAG_STREAMING
        // never ends at the ring extent) but HOLDS at the write cursor. -1 (looping) turns
        // the hold off — since 39271b58 that is deliberate for DirectSound loops — and then
        // a late refill lets the head run past the frontier onto the previous lap's PCM
        // (audible repeats), while streamPlayed's modulo unwrap reads that overrun as a
        // nearly full backlog, so buffers stop retiring and the app cannot refill.
        setCtrl(sab, CTRL_LOOP_MODE, 1);
        setCtrl(sab, CTRL_VOLUME, gainToCentibels(src.gain));
        setCtrl(sab, CTRL_FREQUENCY, Math.round(buf.sampleRate * src.pitch));
        writeSourceSpatial(sab, src.spatial, buf.channels === 1);

        const audioId = audioIdCounter++;
        (self as any).postMessage({ type: "audio_register", payload: { id: audioId, sab } });
        setCtrl(sab, CTRL_STATE, STATE_PLAYING);

        src.streamAudioId = audioId;
        return {
            sab, ringBytes, frameBytes,
            channels: buf.channels, sampleRate: buf.sampleRate, bits: buf.bitsPerSample,
            written: 0,
        };
    }

    private retirePlayed(src: ALSource, played: number): void {
        while (src.queue.length > 0 && src.queue[0]!.end >= 0 && src.queue[0]!.end <= played) {
            src.processedBuffers.push(src.queue.shift()!.bufId);
        }
        if (src.state === AL_PLAYING && src.stream && src.queue.length === 0 && played >= src.stream.written) {
            this.releaseStream(src);
            src.state = AL_STOPPED;
        }
    }

    /**
     * Advance a streaming source: top the ring up from the queue, retire what the
     * worklet has played, and stop the source when the queue runs out.
     *
     * Called from the entry points an OpenAL app polls (alGetSourcei / unqueue / queue /
     * play) plus a throttled sweep in alGetError, because nothing else ticks in the worker.
     */
    private pumpStream(src: ALSource): void {
        if (src.bufferId || src.state !== AL_PLAYING) return;
        if (!src.stream && src.queue.length === 0) return;

        if (!src.stream) {
            const head = src.queue.find(e => e.bytes > 0);
            if (!head) return;                       // only empty buffers queued so far
            const buf = this.buffers.get(head.bufId);
            if (!buf) return;
            src.stream = this.createStream(src, buf, head.bytes);
            Logger.verbose(LogCategory.SYSTEM,
                `[OpenAL] stream source=${src.id} ring=${src.stream.ringBytes} ` +
                `freq=${buf.sampleRate} ch=${buf.channels} bits=${buf.bitsPerSample}`);
        }

        const st = src.stream;
        const data = new Uint8Array(st.sab, CTRL_BLOCK_BYTES, st.ringBytes);

        // Append — never closer than one frame to the play cursor, or a full ring would
        // read back as an empty one.
        for (const entry of src.queue) {
            if (entry.end >= 0) continue;
            const buf = this.buffers.get(entry.bufId);
            const bytes = buf ? buf.data.byteLength : 0;
            entry.bytes = bytes;
            if (bytes === 0) { entry.end = st.written; continue; }
            // A ring carries ONE format. Real AL refuses the mismatched queue outright; we
            // let the ring drain and stop, so the next Play rebuilds it for the new format
            // instead of playing the new PCM at the old rate.
            if (buf!.channels !== st.channels || buf!.sampleRate !== st.sampleRate ||
                buf!.bitsPerSample !== st.bits) break;
            while (entry.appended < bytes) {
                const backlog = st.written - this.streamPlayed(st);
                const room = Math.floor((st.ringBytes - backlog - st.frameBytes) / st.frameBytes) * st.frameBytes;
                if (room <= 0) break;
                const n = Math.min(room, bytes - entry.appended);
                const at = st.written % st.ringBytes;
                const first = Math.min(n, st.ringBytes - at);
                data.set(buf!.data.subarray(entry.appended, entry.appended + first), at);
                if (first < n) data.set(buf!.data.subarray(entry.appended + first, entry.appended + n), 0);
                entry.appended += n;
                st.written += n;
            }
            setCtrl(st.sab, CTRL_WRITE_CURSOR, st.written % st.ringBytes);
            if (entry.appended < bytes) break;       // ring full; the rest waits
            entry.end = st.written;
        }

        // Retire everything the worklet has played through.
        this.retirePlayed(src, this.streamPlayed(st));
    }

    reset(): void {
        // Stop all sources
        for (const src of this.sources.values()) {
            this.unregisterAudio(src);
            this.releaseStream(src);
        }
        this.sources.clear();
        this.buffers.clear();
        this.nextSourceId = 1;
        this.nextBufferId = 1;
        this.nextDeviceId = 0xAD000001;
        this.nextContextId = 0xAC000001;
        this.currentContext = 0;
        this.currentDevice = 0;
        this.stringPtrs.clear();
        this.listener = createListenerState();
        this.global = createContextSpatial();
        this.listenerSab = null;
    }

    // ── String helpers ───────────────────────────────────────────────────

    private getOrAllocString(key: string, value: string): number {
        let ptr = this.stringPtrs.get(key);
        if (!ptr) {
            ptr = writeString(this.process, value);
            this.stringPtrs.set(key, ptr);
        }
        return ptr;
    }

    private getAlcString(device: number, param: number): number {
        switch (param) {
            case ALC_DEFAULT_DEVICE_SPECIFIER:
            case ALC_DEFAULT_ALL_DEVICES_SPECIFIER:
                return this.getOrAllocString(`alc:${param}`, ALC_DEVICE_NAME);
            case ALC_DEVICE_SPECIFIER:
            case ALC_ALL_DEVICES_SPECIFIER:
                // Without a device this is the enumeration list: names separated by NUL and
                // closed by a second NUL. With one it is that device's name; the extra NUL is inert.
                return this.getOrAllocString(`alc:${param}`, ALC_DEVICE_NAME + "\0");
            case ALC_EXTENSIONS:
                // The answer depends on `device`, so the cache key must too.
                return device
                    ? this.getOrAllocString(`alc:${param}:device`, ALC_EXTENSION_LIST.join(" "))
                    : this.getOrAllocString(`alc:${param}:null`, "");
            case ALC_NO_ERROR:
                return this.getOrAllocString(`alc:${param}`, "No Error");
            case ALC_INVALID_DEVICE:
                return this.getOrAllocString(`alc:${param}`, "Invalid Device");
            case ALC_INVALID_CONTEXT:
                return this.getOrAllocString(`alc:${param}`, "Invalid Context");
            case ALC_INVALID_ENUM:
                return this.getOrAllocString(`alc:${param}`, "Invalid Enum");
            case ALC_INVALID_VALUE:
                return this.getOrAllocString(`alc:${param}`, "Invalid Value");
            case ALC_OUT_OF_MEMORY:
                return this.getOrAllocString(`alc:${param}`, "Out of Memory");
            default:
                return this.getOrAllocString("alc:unknown", "");
        }
    }

    /** The values alcGetIntegerv writes for `param`, or null for an enum ALC does not define. */
    private alcIntegers(device: number, param: number): readonly number[] | null {
        switch (param) {
            case ALC_MAJOR_VERSION: return [1];
            case ALC_MINOR_VERSION: return [1];
            case ALC_ATTRIBUTES_SIZE: return [ALC_DEVICE_ATTRIBUTES.length + 1];
            case ALC_ALL_ATTRIBUTES: return [...ALC_DEVICE_ATTRIBUTES, 0];
            case ALC_FREQUENCY: return [44100];
            case ALC_REFRESH: return [50];
            case ALC_SYNC: return [ALC_FALSE];
            case ALC_MONO_SOURCES: return [255];
            case ALC_STEREO_SOURCES: return [1];
            case ALC_CAPTURE_SAMPLES: return device ? [0] : null;
            default: return null;
        }
    }

    private getAlString(param: number): number {
        switch (param) {
            case AL_VENDOR:     return this.getOrAllocString(`al:${param}`, "BottleShip");
            case AL_VERSION:    return this.getOrAllocString(`al:${param}`, "1.1");
            case AL_RENDERER:   return this.getOrAllocString(`al:${param}`, "BottleShip WebAudio");
            case AL_EXTENSIONS: return this.getOrAllocString(`al:${param}`, "");
            default:            return this.getOrAllocString("al:unknown", "");
        }
    }
}

// ── ALUT Module (alut.dll) ───────────────────────────────────────────────────

export class ALUT implements IModule {
    name = "alut";

    exports: Record<string, ThunkImplementation> = {};
    private process!: Process;
    private errorStringPtr = 0;

    registerSavestate(): () => void {
        return savestateParticipants.add({
            id: 'alut', version: 1, order: 80, covers: ['alut'], schema: { state: ['errorStringPtr'] } as unknown as SaveValue,
            capture: () => ({ errorStringPtr: this.errorStringPtr }),
            restore: (saved) => { this.errorStringPtr = (saved as { errorStringPtr: number }).errorStringPtr; },
        });
    }

    initialize(process: Process): void {
        if (savestatesEnabled()) this.registerSavestate();
        this.process = process;

        this.exports["alutInit"] = () => {
            Logger.log(LogCategory.SYSTEM, `[ALUT] alutInit`);
            return AL_TRUE;
        };
        this.exports["alutInitWithoutContext"] = () => AL_TRUE;
        this.exports["alutExit"] = () => AL_TRUE;
        this.exports["alutGetError"] = () => ALUT_ERROR_NO_ERROR;
        this.exports["alutGetErrorString"] = () => {
            if (!this.errorStringPtr) {
                this.errorStringPtr = writeString(this.process, "No ALUT error");
            }
            return this.errorStringPtr;
        };
        this.exports["alutCreateBufferFromFile"] = () => 0;
        this.exports["alutCreateBufferFromFileImage"] = () => 0;
        this.exports["alutCreateBufferHelloWorld"] = () => 0;
        this.exports["alutCreateBufferWaveform"] = () => 0;
        this.exports["alutGetMajorVersion"] = () => 1;
        this.exports["alutGetMinorVersion"] = () => 1;
        this.exports["alutGetMIMETypes"] = () => writeString(this.process, "audio/x-wav");
        this.exports["alutLoadWAVFile"] = () => 0;
        this.exports["alutLoadWAVMemory"] = () => 0;
        this.exports["alutUnloadWAV"] = () => 0;
        this.exports["alutLoadMemoryFromFile"] = () => 0;
        this.exports["alutLoadMemoryFromFileImage"] = () => 0;
        this.exports["alutLoadMemoryHelloWorld"] = () => 0;
        this.exports["alutLoadMemoryWaveform"] = () => 0;
        this.exports["alutSleep"] = () => 0;
    }

    reset(): void {
        this.errorStringPtr = 0;
    }
}
