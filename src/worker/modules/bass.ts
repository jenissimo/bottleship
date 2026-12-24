/**
 * BASS.dll — BASS 1.x audio library HLE module.
 *
 * Implements the subset of the BASS audio API used by Alawar casual games.
 * Music/SFX are played via audio_play_encoded with runtime format detection.
 */

import { IModule } from "../core/module";
import { Process } from "../core/process";
import { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { Marshaler } from "../core/memory/marshaler";
import { System } from "../core/system";
import { Logger, LogCategory, LogLevel } from "../core/logger";
import { fpuPush } from "../core/fpu-helper";
import { getCPU } from "../core/thunking/thunk-utils";
import { BufferSource } from "@bottleship/formats/unpack/source";
import { probeAudio, sniffAudioContainer } from "@bottleship/formats/audio";
import { toPlainGuestMemory } from "../core/memory/guest-memory";
import { MemoryGuard } from "../core/memory/mem-guard";
import { pickDefined, savestateParticipants, savestatesEnabled, stateKeys, type FieldPolicy } from "../savestate/participant";
import type { SaveValue } from "../savestate/value-codec";
import { playHostEncoded, reportSoundFailure } from "../core/audio/host-audio";

// BASS_ACTIVE constants
const BASS_ACTIVE_STOPPED  = 0;
const BASS_ACTIVE_PLAYING  = 1;
const BASS_ACTIVE_STALLED  = 2;
const BASS_ACTIVE_PAUSED   = 3;
const BASS_SAMPLE_LOOP = 0x4;
const BASS_STREAM_DECODE = 0x200000;

// BASS error codes (unused in thunk returns but documented)
const BASS_OK = 0;

// ---------------------------------------------------------------------------
// Internal state types
// ---------------------------------------------------------------------------
type BASSSource = { kind: "file"; path: string } | { kind: "memory"; at: number; length: number };

interface BASSStream {
    id: number;
    handle: number;
    source: BASSSource;
    fileData: Uint8Array;
    mimeType: string;
    flags: number;
    isPlaying: boolean;
    isPaused: boolean;
    volume: number;     // 0-100
    pan: number;        // -100..100
    frequency: number;  // Hz
    nativeFrequency: number; // source/native Hz
    loop: boolean;
    startTime: number;
    length: number;     // file size in bytes
    decodeCursor: number;
}

interface BASSSample {
    id: number;
    handle: number;
    source: BASSSource;
    fileData: Uint8Array;
    mimeType: string;
    flags: number;
    frequency: number;
    nativeFrequency: number; // source/native Hz
    volume: number;     // 0-100
    pan: number;        // -100..100
    maxPlaybacks: number;
    length: number;     // file size in bytes
}

interface BASSSampleChannel {
    audioId: number;
    sample: number;
    isPlaying: boolean;
    loop: boolean;
    frequency: number;
    volume: number;
    pan: number;
    startTime: number;
}

interface DetectedAudioPayload {
    payload: Uint8Array;
    mimeType: string;
    sampleRate: number;
}

/** What BASS hands the host for a loaded file: the bytes to decode, their MIME type and the rate they play at. */
export function detectAudioPayload(fileData: Uint8Array, sourcePath: string | undefined, defaultFreq: number): DetectedAudioPayload {
    const probe = probeAudio(new BufferSource(fileData));

    // A RIFF wrapper around an encoded payload: BASS plays the inner stream, and the
    // inner stream's own header is the only honest source of its rate. Miles/BASS-era
    // wrappers often carry a stub `fmt ` or none at all, which is why the probe describes
    // a WAVE from its `data` chunk alone rather than refusing it.
    if (probe?.format === "wav") {
        const dataChunk = fileData.subarray(probe.dataStart, probe.dataEnd);
        const innerSource = new BufferSource(dataChunk);
        const innerFormat = sniffAudioContainer(innerSource);
        if (innerFormat === "ogg" || innerFormat === "mp3") {
            return {
                payload: dataChunk.slice(),
                mimeType: innerFormat === "ogg" ? "audio/ogg" : "audio/mpeg",
                sampleRate: probeAudio(innerSource)?.sampleRate || probe.sampleRate || defaultFreq,
            };
        }
        return { payload: fileData, mimeType: "audio/wav", sampleRate: probe.sampleRate || defaultFreq };
    }

    if (probe?.format === "ogg") {
        return { payload: fileData, mimeType: "audio/ogg", sampleRate: probe.sampleRate || defaultFreq };
    }
    if (probe?.format === "mp3") {
        return { payload: fileData, mimeType: "audio/mpeg", sampleRate: probe.sampleRate || defaultFreq };
    }

    // Nothing parsed. Magic bytes outrank the filename deliberately — a container the
    // probe could not measure still names its own decoder, and a name does not — and the
    // extension answers only for bytes with no recognizable magic at all.
    const ext = sniffAudioContainer(new BufferSource(fileData)) ?? sourcePath?.split(".").pop()?.toLowerCase();
    if (ext === "wav") {
        return { payload: fileData, mimeType: "audio/wav", sampleRate: defaultFreq };
    }
    if (ext === "mp3") {
        return { payload: fileData, mimeType: "audio/mpeg", sampleRate: defaultFreq };
    }
    if (ext === "ogg") {
        return { payload: fileData, mimeType: "audio/ogg", sampleRate: defaultFreq };
    }

    return { payload: fileData, mimeType: "application/octet-stream", sampleRate: defaultFreq };
}

// BASS_SAMPLE struct layout (for GetInfo/SetInfo) — 36 bytes
const BSI_FREQ    = 0;   // DWORD freq
const BSI_VOLUME  = 4;   // DWORD volume (0-100)
const BSI_PAN     = 8;   // int pan (-100..100)
const BSI_FLAGS   = 12;  // DWORD flags
const BSI_LENGTH  = 16;  // DWORD length
const BSI_MAX     = 20;  // DWORD max playbacks
const BSI_ORIGRES = 24;  // DWORD original resolution
const BSI_CHANS   = 28;  // DWORD channels
// const BSI_SIZE = 32;

// BASS_CHANNELINFO struct — 32 bytes minimum
const BCI_FREQ    = 0;   // DWORD freq
const BCI_CHANS   = 4;   // DWORD chans
const BCI_FLAGS   = 8;   // DWORD flags
const BCI_CTYPE   = 12;  // DWORD ctype (0x10002 = OGG)

export const BASS_FIELDS = {
    name: 'transient', exports: 'host', process: 'host', nextId: 'save', streams: 'save', samples: 'save',
    sampleChannels: 'save', samplePayloadCache: 'derive', defaultFreq: 'save', globalPaused: 'save',
} as const satisfies Record<string, FieldPolicy>;

export const BASS_STREAM_FIELDS = {
    id: 'save', handle: 'save', source: 'save', fileData: 'derive', mimeType: 'save', flags: 'save', isPlaying: 'save',
    isPaused: 'save', volume: 'save', pan: 'save', frequency: 'save', nativeFrequency: 'save', loop: 'save',
    startTime: 'derive', length: 'save', decodeCursor: 'save',
} as const satisfies Record<keyof BASSStream, FieldPolicy>;

export const BASS_SAMPLE_FIELDS = {
    id: 'save', handle: 'save', source: 'save', fileData: 'derive', mimeType: 'save', flags: 'save', frequency: 'save',
    nativeFrequency: 'save', volume: 'save', pan: 'save', maxPlaybacks: 'save', length: 'save',
} as const satisfies Record<keyof BASSSample, FieldPolicy>;

export const BASS_CHANNEL_FIELDS = {
    audioId: 'save', sample: 'save', isPlaying: 'save', loop: 'save', frequency: 'save', volume: 'save', pan: 'save',
    startTime: 'derive',
} as const satisfies Record<keyof BASSSampleChannel, FieldPolicy>;

type SavedKeys<P> = { [K in keyof P]: P[K] extends 'save' ? K : never }[keyof P];

export interface BassStreamState {
    fields: Pick<BASSStream, SavedKeys<typeof BASS_STREAM_FIELDS>>;
    image: Uint8Array | null;
    playedMs: number;
}

export interface BassSampleState {
    fields: Pick<BASSSample, SavedKeys<typeof BASS_SAMPLE_FIELDS>>;
    image: Uint8Array | null;
}

export interface BassChannelState {
    fields: Pick<BASSSampleChannel, SavedKeys<typeof BASS_CHANNEL_FIELDS>>;
    playedMs: number;
}

export interface BassState {
    nextId: number;
    defaultFreq: number;
    globalPaused: boolean;
    streams: BassStreamState[];
    samples: BassSampleState[];
    channels: BassChannelState[];
}

export const BASS_SCHEMA = {
    module: BASS_FIELDS, stream: BASS_STREAM_FIELDS, sample: BASS_SAMPLE_FIELDS, channel: BASS_CHANNEL_FIELDS,
    source: ['at', 'kind', 'length', 'path'],
    streamState: stateKeys<BassStreamState>({ fields: true, image: true, playedMs: true }),
    sampleState: stateKeys<BassSampleState>({ fields: true, image: true }),
    channelState: stateKeys<BassChannelState>({ fields: true, playedMs: true }),
    state: stateKeys<BassState>({ nextId: true, defaultFreq: true, globalPaused: true, streams: true, samples: true, channels: true }),
};

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

// ===========================================================================
export class Bass implements IModule {
    name = "bass";
    exports: Record<string, ThunkImplementation> = {};
    private process!: Process;

    private nextId = 0xB0000;
    private streams = new Map<number, BASSStream>();
    private samples = new Map<number, BASSSample>();
    /** Active sample-play channels (channelId → audioId + state for stop/query) */
    private sampleChannels = new Map<number, BASSSampleChannel>();
    private samplePayloadCache = new Map<string, DetectedAudioPayload>();
    private defaultFreq = 44100;
    private globalPaused = false;

    private allocId(): number { return this.nextId++; }

    initialize(process: Process): void {
        if (savestatesEnabled()) this.registerSavestate();
        this.process = process;
        const self = this;

        const setQwordReturn = (value: number): number => {
            const low = value >>> 0;
            const high = Math.floor(value / 0x100000000) >>> 0;
            const cpu = getCPU(self.process.v86);
            if (cpu?.reg32) {
                cpu.reg32[2] = high; // EDX high dword
            }
            return low; // EAX low dword
        };

        const bytesPerSecond = (stream: BASSStream): number => {
            return Math.max(1, (stream.frequency | 0) * 2 * 2); // stereo 16-bit
        };

        const createStreamFromPayload = (detected: DetectedAudioPayload, flags: number, source: BASSSource): number => {
            const id = self.allocId();
            const handle = id;
            self.streams.set(handle, {
                id,
                handle,
                source,
                fileData: detected.payload,
                mimeType: detected.mimeType,
                flags: flags >>> 0,
                isPlaying: false,
                isPaused: false,
                volume: 100,
                pan: 0,
                frequency: detected.sampleRate || self.defaultFreq,
                nativeFrequency: detected.sampleRate || self.defaultFreq,
                loop: (flags & BASS_SAMPLE_LOOP) !== 0,
                startTime: 0,
                length: detected.payload.byteLength,
                decodeCursor: 0,
            });
            return handle;
        };

        const createSampleFromPayload = (detected: DetectedAudioPayload, maxPlaybacks: number, flags: number, source: BASSSource): number => {
            const id = self.allocId();
            const handle = id;
            self.samples.set(handle, {
                id,
                handle,
                source,
                fileData: detected.payload,
                mimeType: detected.mimeType,
                flags: flags >>> 0,
                frequency: detected.sampleRate || self.defaultFreq,
                nativeFrequency: detected.sampleRate || self.defaultFreq,
                volume: 100,
                pan: 0,
                maxPlaybacks: maxPlaybacks || 1,
                length: detected.payload.byteLength,
            });
            return handle;
        };

        // ---------------------------------------------------------------
        // BASS_Init / BASS_Free
        // ---------------------------------------------------------------
        this.exports["BASS_Init"] = (_ctx, _mem, args) => {
            const device = args[0];
            const freq   = args[1];
            const flags  = args[2];
            // const win  = args[3];
            // const clsid= args[4];

            self.defaultFreq = freq || 44100;
            Logger.log(LogCategory.SYSTEM, `BASS_Init(device=${device}, freq=${freq}, flags=0x${flags.toString(16)})`);
            return 1; // TRUE
        };

        this.exports["BASS_Free"] = (_ctx, _mem, _args) => {
            Logger.log(LogCategory.SYSTEM, "BASS_Free");
            // Stop all audio
            for (const stream of self.streams.values()) {
                if (stream.isPlaying) {
                    self.postMessage({ type: "audio_stop", payload: { id: stream.id } });
                }
            }
            for (const sch of self.sampleChannels.values()) {
                if (sch.isPlaying) {
                    self.postMessage({ type: "audio_stop", payload: { id: sch.audioId } });
                }
            }
            self.streams.clear();
            self.samples.clear();
            self.sampleChannels.clear();
            self.samplePayloadCache.clear();
            return 1;
        };

        // ---------------------------------------------------------------
        // BASS_StreamCreateFile (async — file I/O)
        // ---------------------------------------------------------------
        this.exports["BASS_StreamCreateFile"] = (_ctx, mem, args) => {
            const isMem    = args[0];
            const fileArg  = args[1]; // string ptr or memory ptr
            const offset   = args[2];
            const length   = args[3];
            const flags    = args[4];

            if (isMem) {
                // Memory-based stream — copy data from guest memory
                const dataLen = length || 0;
                if (!fileArg || dataLen <= 0) return 0;
                const rawData = new Uint8Array(mem.buffer, mem.byteOffset + fileArg + offset, dataLen).slice();
                const detected = self.detectAudioPayload(rawData);
                const handle = createStreamFromPayload(detected, flags, { kind: "memory", at: (fileArg + offset) >>> 0, length: dataLen });
                Logger.log(LogCategory.SYSTEM, `BASS_StreamCreateFile(mem, ${dataLen}b) -> 0x${handle.toString(16)}`);
                return handle;
            }

            // File-based stream
            const filename = Marshaler.readString(mem, fileArg);
            Logger.log(LogCategory.SYSTEM, `BASS_StreamCreateFile("${filename}", offset=${offset}, len=${length}, flags=0x${flags.toString(16)})`);
            const normalized = self.resolveVfsPath(filename);
            const cacheKey = normalized.toLowerCase();
            const cachedPayload = self.samplePayloadCache.get(cacheKey);
            if (cachedPayload) {
                const handle = createStreamFromPayload(cachedPayload, flags, { kind: "file", path: normalized });
                Logger.log(
                    LogCategory.SYSTEM,
                    `BASS_StreamCreateFile -> 0x${handle.toString(16)} (${cachedPayload.payload.byteLength}b, mime=${cachedPayload.mimeType}, freq=${cachedPayload.sampleRate || self.defaultFreq}) [cache]`
                );
                return handle;
            }

            return (async (): Promise<number> => {
                try {
                    const fileData = await self.readFileFromVfs(normalized);
                    if (!fileData) {
                        Logger.warn(LogCategory.SYSTEM, `BASS_StreamCreateFile: not found "${normalized}"`);
                        reportSoundFailure({ api: "BASS", name: normalized }, "no such file");
                        return 0;
                    }
                    const detected = self.detectAudioPayload(fileData, normalized);
                    self.samplePayloadCache.set(cacheKey, detected);
                    const handle = createStreamFromPayload(detected, flags, { kind: "file", path: normalized });

                    Logger.log(
                        LogCategory.SYSTEM,
                        `BASS_StreamCreateFile -> 0x${handle.toString(16)} (${detected.payload.byteLength}b, mime=${detected.mimeType}, freq=${detected.sampleRate || self.defaultFreq})`
                    );
                    return handle;
                } catch (e) {
                    Logger.error(LogCategory.SYSTEM, `BASS_StreamCreateFile failed: ${e}`);
                    reportSoundFailure({ api: "BASS", name: normalized }, e);
                    return 0;
                }
            })();
        };

        // ---------------------------------------------------------------
        // BASS_StreamPlay
        // ---------------------------------------------------------------
        this.exports["BASS_StreamPlay"] = (_ctx, _mem, args) => {
            const handle = args[0];
            const flush  = args[1];
            const flags  = args[2];

            const stream = self.streams.get(handle);
            if (!stream) return 0;

            if ((stream.flags & BASS_STREAM_DECODE) !== 0) {
                // Decode streams are not playable channels.
                return 0;
            }

            stream.loop = (flags & BASS_SAMPLE_LOOP) !== 0;

            self.playEncoded(stream);
            Logger.log(LogCategory.SYSTEM, `BASS_StreamPlay(0x${handle.toString(16)}, flush=${flush}, flags=0x${flags.toString(16)})`);
            return 1;
        };

        // ---------------------------------------------------------------
        // BASS_StreamFree
        // ---------------------------------------------------------------
        this.exports["BASS_StreamFree"] = (_ctx, _mem, args) => {
            const handle = args[0];
            const stream = self.streams.get(handle);
            if (!stream) return 0;

            if (stream.isPlaying) {
                self.postMessage({ type: "audio_stop", payload: { id: stream.id } });
            }
            self.streams.delete(handle);
            return 1;
        };

        // ---------------------------------------------------------------
        // BASS_StreamGetLength
        // ---------------------------------------------------------------
        this.exports["BASS_StreamGetLength"] = (_ctx, _mem, args) => {
            const stream = self.streams.get(args[0]);
            return setQwordReturn(stream ? stream.length : 0);
        };

        // ---------------------------------------------------------------
        // BASS_ChannelSetAttributes
        // ---------------------------------------------------------------
        this.exports["BASS_ChannelSetAttributes"] = (_ctx, _mem, args) => {
            const handle = args[0];
            const freq   = args[1] | 0; // signed, -1 = don't change
            const volume = args[2] | 0; // signed, -1 = don't change
            const pan    = args[3] | 0; // signed, -101 = don't change

            const stream = self.streams.get(handle);
            if (!stream) return 0;

            if (freq !== -1 && freq > 0)    stream.frequency = freq;
            if (volume !== -1 && volume >= 0) stream.volume = Math.min(100, volume);
            if ((pan | 0) !== -101)          stream.pan = Math.max(-100, Math.min(100, pan));

            // Update if currently playing
            if (stream.isPlaying) {
                self.postMessage({
                    type: "audio_update",
                    payload: {
                        id: stream.id,
                        volume: stream.volume / 100,
                        pan: stream.pan / 100,
                        playbackRate: self.computePlaybackRate(stream.frequency, stream.nativeFrequency),
                        playbackRateHz: stream.frequency,
                    }
                });
            }

            return 1;
        };

        // ---------------------------------------------------------------
        // BASS_ChannelStop
        // ---------------------------------------------------------------
        this.exports["BASS_ChannelStop"] = (_ctx, _mem, args) => {
            const handle = args[0];

            // Check sample channels first
            const sch = self.sampleChannels.get(handle);
            if (sch) {
                if (sch.isPlaying) {
                    self.postMessage({ type: "audio_stop", payload: { id: sch.audioId } });
                }
                sch.isPlaying = false;
                return 1;
            }

            const stream = self.streams.get(handle);
            if (!stream) return 1;

            if ((stream.flags & BASS_STREAM_DECODE) !== 0) {
                stream.decodeCursor = stream.length;
                return 1;
            }

            if (stream.isPlaying) {
                self.postMessage({ type: "audio_stop", payload: { id: stream.id } });
            }
            stream.isPlaying = false;
            stream.isPaused = false;
            return 1;
        };

        // ---------------------------------------------------------------
        // BASS_ChannelGetPosition
        // ---------------------------------------------------------------
        this.exports["BASS_ChannelGetPosition"] = (_ctx, _mem, args) => {
            const stream = self.streams.get(args[0]);
            if (!stream) return setQwordReturn(0);

            if ((stream.flags & BASS_STREAM_DECODE) !== 0) {
                return setQwordReturn(stream.decodeCursor >>> 0);
            }

            if (!stream.isPlaying) return setQwordReturn(0);

            // Estimate byte position from elapsed time
            const elapsed = (performance.now() - stream.startTime) / 1000;
            return setQwordReturn(Math.floor(elapsed * bytesPerSecond(stream)) >>> 0);
        };

        // ---------------------------------------------------------------
        // BASS_ChannelGetData
        // ---------------------------------------------------------------
        this.exports["BASS_ChannelGetData"] = (_ctx, mem, args) => {
            const stream = self.streams.get(args[0]);
            const bufferPtr = args[1] >>> 0;
            const requested = args[2] >>> 0;
            if (!stream || bufferPtr === 0 || requested === 0) return 0;

            if ((stream.flags & BASS_STREAM_DECODE) === 0) {
                return 0;
            }

            const available = stream.length - stream.decodeCursor;
            if (available <= 0) return 0;

            const toCopy = Math.min(requested, available);
            if (bufferPtr + toCopy > mem.length) return 0;

            // Minimal decode compatibility: expose deterministic bytes and finish cleanly.
            mem.set(stream.fileData.subarray(stream.decodeCursor, stream.decodeCursor + toCopy), bufferPtr);
            stream.decodeCursor += toCopy;
            return toCopy >>> 0;
        };

        // ---------------------------------------------------------------
        // BASS_ChannelIsActive
        // ---------------------------------------------------------------
        this.exports["BASS_ChannelIsActive"] = (_ctx, _mem, args) => {
            // Check sample channels
            const sch = self.sampleChannels.get(args[0]);
            if (sch) return sch.isPlaying ? BASS_ACTIVE_PLAYING : BASS_ACTIVE_STOPPED;

            const stream = self.streams.get(args[0]);
            if (!stream) return BASS_ACTIVE_STOPPED;
            if ((stream.flags & BASS_STREAM_DECODE) !== 0) {
                return stream.decodeCursor < stream.length ? BASS_ACTIVE_PLAYING : BASS_ACTIVE_STOPPED;
            }
            if (stream.isPaused) return BASS_ACTIVE_PAUSED;
            if (stream.isPlaying) return BASS_ACTIVE_PLAYING;
            return BASS_ACTIVE_STOPPED;
        };

        // ---------------------------------------------------------------
        // BASS_ChannelGetInfo
        // ---------------------------------------------------------------
        this.exports["BASS_ChannelGetInfo"] = (_ctx, mem, args) => {
            const stream = self.streams.get(args[0]);
            const pInfo = args[1];
            if (!stream || !pInfo) return 0;

            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            view.setUint32(pInfo + BCI_FREQ, stream.frequency, true);
            view.setUint32(pInfo + BCI_CHANS, 2, true); // stereo
            const infoFlags = (stream.flags | (stream.loop ? BASS_SAMPLE_LOOP : 0)) >>> 0;
            view.setUint32(pInfo + BCI_FLAGS, infoFlags, true);
            view.setUint32(pInfo + BCI_CTYPE, 0x10002, true); // BASS_CTYPE_STREAM_OGG
            return 1;
        };

        // ---------------------------------------------------------------
        // BASS_ChannelBytes2Seconds
        // ---------------------------------------------------------------
        this.exports["BASS_ChannelBytes2Seconds"] = (_ctx, _mem, args) => {
            const stream = self.streams.get(args[0]);
            const low = args[1] >>> 0;
            const high = (args[2] ?? 0) >>> 0;
            if (!stream) {
                fpuPush(self.process.v86, 0);
                return 0;
            }

            const bytes = (high * 0x100000000) + low;
            const seconds = bytes / bytesPerSecond(stream);

            // x87 float return ABI: value is returned in ST(0).
            fpuPush(self.process.v86, seconds);
            return 0;
        };

        // ---------------------------------------------------------------
        // BASS_Pause / BASS_Start
        // ---------------------------------------------------------------
        this.exports["BASS_Pause"] = (_ctx, _mem, _args) => {
            Logger.log(LogCategory.SYSTEM, "BASS_Pause");
            self.globalPaused = true;
            for (const stream of self.streams.values()) {
                if (stream.isPlaying) {
                    self.postMessage({ type: "audio_stop", payload: { id: stream.id } });
                    stream.isPaused = true;
                    stream.isPlaying = false;
                }
            }
            for (const sch of self.sampleChannels.values()) {
                if (sch.isPlaying) {
                    self.postMessage({ type: "audio_stop", payload: { id: sch.audioId } });
                    sch.isPlaying = false;
                }
            }
            return 1;
        };

        this.exports["BASS_Start"] = (_ctx, _mem, _args) => {
            Logger.log(LogCategory.SYSTEM, "BASS_Start");
            self.globalPaused = false;
            for (const stream of self.streams.values()) {
                if (stream.isPaused) {
                    self.playEncoded(stream);
                    stream.isPaused = false;
                }
            }
            return 1;
        };

        // ---------------------------------------------------------------
        // BASS_SampleLoad (async — file I/O)
        // ---------------------------------------------------------------
        this.exports["BASS_SampleLoad"] = (_ctx, mem, args) => {
            const isMem  = args[0];
            const fileArg = args[1];
            const offset = args[2];
            const length = args[3];
            const max    = args[4];
            const flags  = args[5] ?? 0;

            let detected: DetectedAudioPayload;
            let sourceHint = "";

            if (isMem) {
                const dataLen = length || 0;
                if (!fileArg || dataLen <= 0) return 0;
                const fileData = new Uint8Array(mem.buffer, mem.byteOffset + fileArg + offset, dataLen).slice();
                detected = self.detectAudioPayload(fileData);
                const handle = createSampleFromPayload(detected, max, flags, { kind: "memory", at: (fileArg + offset) >>> 0, length: dataLen });
                Logger.log(
                    LogCategory.SYSTEM,
                    `BASS_SampleLoad -> 0x${handle.toString(16)} (${detected.payload.byteLength}b, mime=${detected.mimeType}, freq=${detected.sampleRate || self.defaultFreq}, flags=0x${(flags >>> 0).toString(16)})`
                );
                return handle;
            } else {
                const filename = Marshaler.readString(mem, fileArg);
                sourceHint = self.resolveVfsPath(filename);
                const cacheKey = sourceHint.toLowerCase();
                const cachedPayload = self.samplePayloadCache.get(cacheKey);
                if (cachedPayload) {
                    detected = cachedPayload;
                    const handle = createSampleFromPayload(detected, max, flags, { kind: "file", path: sourceHint });
                    Logger.log(
                        LogCategory.SYSTEM,
                        `BASS_SampleLoad -> 0x${handle.toString(16)} (${detected.payload.byteLength}b, mime=${detected.mimeType}, freq=${detected.sampleRate || self.defaultFreq}, flags=0x${(flags >>> 0).toString(16)}) [cache]`
                    );
                    return handle;
                } else {
                    if (Logger.isEnabled(LogCategory.SYSTEM, LogLevel.VERBOSE)) {
                        Logger.verbose(LogCategory.SYSTEM, `BASS_SampleLoad("${filename}", max=${max}, flags=0x${(flags >>> 0).toString(16)})`);
                    }
                    return (async (): Promise<number> => {
                        const fileData = await self.readFileFromVfs(sourceHint);
                        if (!fileData) {
                            Logger.warn(LogCategory.SYSTEM, `BASS_SampleLoad: not found "${sourceHint}"`);
                            reportSoundFailure({ api: "BASS", name: sourceHint }, "no such file");
                            return 0;
                        }
                        const loaded = self.detectAudioPayload(fileData, sourceHint);
                        self.samplePayloadCache.set(cacheKey, loaded);
                        const handle = createSampleFromPayload(loaded, max, flags, { kind: "file", path: sourceHint });
                        Logger.log(
                            LogCategory.SYSTEM,
                            `BASS_SampleLoad -> 0x${handle.toString(16)} (${loaded.payload.byteLength}b, mime=${loaded.mimeType}, freq=${loaded.sampleRate || self.defaultFreq}, flags=0x${(flags >>> 0).toString(16)})`
                        );
                        return handle;
                    })();
                }
            }
        };

        // ---------------------------------------------------------------
        // BASS_SamplePlay
        // ---------------------------------------------------------------
        this.exports["BASS_SamplePlay"] = (_ctx, _mem, args) => {
            const handle = args[0];
            const sample = self.samples.get(handle);
            if (!sample) return 0;

            // Create a tracked channel to play the sample using its default flags
            const channelId = self.allocId();
            const loop = (sample.flags & BASS_SAMPLE_LOOP) !== 0;
            self.sampleChannels.set(channelId, {
                audioId: channelId, sample: handle, isPlaying: true, loop,
                frequency: sample.frequency, volume: sample.volume, pan: sample.pan, startTime: performance.now(),
            });
            self.playSampleEncoded(sample, channelId, sample.frequency, sample.volume, sample.pan, loop);
            return channelId;
        };

        // ---------------------------------------------------------------
        // BASS_SamplePlayEx
        // ---------------------------------------------------------------
        this.exports["BASS_SamplePlayEx"] = (_ctx, _mem, args) => {
            const handle = args[0];
            const start  = args[1]; // start position (ignored for encoded)
            const freq   = args[2] | 0; // -1 = default
            const volume = args[3] | 0; // -1 = default (100)
            const pan    = args[4] | 0; // -101 = default (0)
            const loopArg = args[5] | 0; // BOOL; -1 = use sample default

            const sample = self.samples.get(handle);
            if (!sample) return 0;

            const useFreq = (freq === -1 || freq <= 0) ? sample.frequency : freq;
            const useVol  = (volume === -1) ? sample.volume : Math.min(100, Math.max(0, volume));
            const usePan  = ((pan | 0) === -101) ? sample.pan : Math.max(-100, Math.min(100, pan));
            // BASS 1.x: loop=-1 means "use sample's default loop flag"
            const useLoop = loopArg === -1
                ? (sample.flags & BASS_SAMPLE_LOOP) !== 0
                : loopArg !== 0;

            const channelId = self.allocId();
            self.sampleChannels.set(channelId, {
                audioId: channelId, sample: handle, isPlaying: true, loop: useLoop,
                frequency: useFreq, volume: useVol, pan: usePan, startTime: performance.now(),
            });
            self.playSampleEncoded(sample, channelId, useFreq, useVol, usePan, useLoop);
            return channelId;
        };

        // ---------------------------------------------------------------
        // BASS_SampleGetInfo / BASS_SampleSetInfo
        // ---------------------------------------------------------------
        this.exports["BASS_SampleGetInfo"] = (_ctx, mem, args) => {
            const handle = args[0];
            const pInfo  = args[1];
            const sample = self.samples.get(handle);
            if (!sample || !pInfo) return 0;

            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            view.setUint32(pInfo + BSI_FREQ, sample.frequency, true);
            view.setUint32(pInfo + BSI_VOLUME, sample.volume, true);
            view.setInt32(pInfo + BSI_PAN, sample.pan, true);
            view.setUint32(pInfo + BSI_FLAGS, 0, true);
            view.setUint32(pInfo + BSI_LENGTH, sample.length, true);
            view.setUint32(pInfo + BSI_MAX, sample.maxPlaybacks, true);
            view.setUint32(pInfo + BSI_ORIGRES, 16, true); // 16-bit
            view.setUint32(pInfo + BSI_CHANS, 2, true);     // stereo
            return 1;
        };

        this.exports["BASS_SampleSetInfo"] = (_ctx, mem, args) => {
            const handle = args[0];
            const pInfo  = args[1];
            const sample = self.samples.get(handle);
            if (!sample || !pInfo) return 0;

            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            sample.frequency = view.getUint32(pInfo + BSI_FREQ, true);
            sample.volume = view.getUint32(pInfo + BSI_VOLUME, true);
            sample.pan = view.getInt32(pInfo + BSI_PAN, true);
            sample.maxPlaybacks = view.getUint32(pInfo + BSI_MAX, true);
            return 1;
        };
    }

    private resolveVfsPath(path: string): string {
        return System.getInstance().fileSystem.resolvePath(path.replace(/\\/g, "/"));
    }

    private async readFileFromVfs(path: string): Promise<Uint8Array | null> {
        try {
            const system = System.getInstance();
            const vfs = system.fileSystem;
            const normalized = path.replace(/\\/g, "/");
            const access = 0x80000000;
            const disposition = 3; // OPEN_EXISTING

            const syncHandle = vfs.openSync(normalized, access, disposition);
            const handle = syncHandle ?? await vfs.open(normalized, access, disposition);
            if (!handle) return null;

            const fileSize = vfs.getFileSize(handle.path);
            const syncData = vfs.readSync(handle, fileSize);
            if (syncData !== null) return syncData;
            return await vfs.read(handle, fileSize);
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `BASS: readFileFromVfs("${path}") failed: ${e}`);
            return null;
        }
    }

    private computePlaybackRate(freq: number, nativeFreq: number): number {
        if (freq <= 0) return 1;
        const base = nativeFreq > 0 ? nativeFreq : this.defaultFreq;
        const rate = freq / Math.max(1, base);
        return Math.max(0.01, Math.min(16, rate));
    }

    private detectAudioPayload(
        fileData: Uint8Array,
        sourcePath?: string
    ): DetectedAudioPayload {
        return detectAudioPayload(fileData, sourcePath, this.defaultFreq);
    }

    // -----------------------------------------------------------------------
    // Helper: play audio payload via main thread AudioEngine
    // -----------------------------------------------------------------------
    private playEncoded(stream: BASSStream): void {
        this.postEncoded(stream.source, stream.id, stream.fileData, stream.mimeType, stream.frequency, stream.nativeFrequency, stream.volume, stream.pan, stream.loop, null);
        stream.isPlaying = true;
        stream.isPaused = false;
        stream.startTime = performance.now();
    }

    private playSampleEncoded(sample: BASSSample, channelId: number, freq: number, vol: number, pan: number, loop: boolean): void {
        this.postEncoded(sample.source, channelId, sample.fileData, sample.mimeType, freq, sample.nativeFrequency, vol, pan, loop, null);
    }

    private postEncoded(
        source: BASSSource, id: number, data: Uint8Array, mimeType: string, freq: number, nativeFreq: number, vol: number, pan: number, loop: boolean,
        startOffsetMs: number | null,
    ): void {
        playHostEncoded({
            id,
            data: data.slice(),
            mimeType,
            playbackRate: this.computePlaybackRate(freq, nativeFreq),
            playbackRateHz: freq,
            volume: vol / 100,
            pan: pan / 100,
            loopCount: loop ? 0 : 1, // 0 = loop forever in MSS convention
            ...(startOffsetMs !== null && { startOffsetMs, loopRestartMs: 0, ...(loop && { stream: true }) }),
            origin: { api: "BASS", name: source.kind === "file" ? source.path : undefined },
        });
    }

    private resumeOffsetMs(data: Uint8Array, freq: number, nativeFreq: number, loop: boolean, playedMs: number): number | null {
        const mediaMs = playedMs * this.computePlaybackRate(freq, nativeFreq);
        const durationMs = probeAudio(new BufferSource(data))?.durationMs ?? 0;
        if (durationMs <= 0) return mediaMs;
        if (loop) return mediaMs % durationMs;
        return mediaMs < durationMs ? mediaMs : null;
    }

    captureSavestate(): BassState {
        const mem = toPlainGuestMemory(this.process.getCurrentMemory());
        const now = performance.now();
        const image = (source: BASSSource, data: Uint8Array): Uint8Array | null => {
            if (source.kind === "file") return null;
            if (!MemoryGuard.isValidRange(mem, source.at, source.length)) return data;
            const again = detectAudioPayload(mem.subarray(source.at, source.at + source.length), undefined, this.defaultFreq);
            return sameBytes(again.payload, data) ? null : data;
        };
        return {
            nextId: this.nextId,
            defaultFreq: this.defaultFreq,
            globalPaused: this.globalPaused,
            streams: [...this.streams.values()].map(s => ({
                fields: pickDefined(s, BASS_STREAM_FIELDS),
                image: image(s.source, s.fileData),
                playedMs: s.isPlaying ? Math.max(0, now - s.startTime) : 0,
            })),
            samples: [...this.samples.values()].map(s => ({ fields: pickDefined(s, BASS_SAMPLE_FIELDS), image: image(s.source, s.fileData) })),
            channels: [...this.sampleChannels.values()].map(c => ({
                fields: pickDefined(c, BASS_CHANNEL_FIELDS),
                playedMs: c.isPlaying ? Math.max(0, now - c.startTime) : 0,
            })),
        };
    }

    async restoreSavestate(s: BassState): Promise<void> {
        for (const stream of this.streams.values()) {
            if (stream.isPlaying) this.postMessage({ type: "audio_stop", payload: { id: stream.id } });
        }
        for (const sch of this.sampleChannels.values()) {
            if (sch.isPlaying) this.postMessage({ type: "audio_stop", payload: { id: sch.audioId } });
        }
        const mem = toPlainGuestMemory(this.process.getCurrentMemory());
        const files = new Map<string, DetectedAudioPayload>();
        const load = async (what: string, source: BASSSource, image: Uint8Array | null, mimeType: string, length: number): Promise<Uint8Array> => {
            let detected: DetectedAudioPayload | null = null;
            if (image) {
                detected = { payload: image, mimeType, sampleRate: 0 };
            } else if (source.kind === "file") {
                const key = source.path.toLowerCase();
                detected = files.get(key) ?? null;
                if (!detected) {
                    const data = await this.readFileFromVfs(source.path);
                    if (!data) throw new Error(`bass: ${what} file "${source.path}" cannot be read again`);
                    detected = this.detectAudioPayload(data, source.path);
                    files.set(key, detected);
                }
            } else {
                if (!MemoryGuard.isValidRange(mem, source.at, source.length)) {
                    throw new Error(`bass: ${what} memory image at 0x${source.at.toString(16)} is outside guest memory`);
                }
                detected = this.detectAudioPayload(mem.slice(source.at, source.at + source.length));
            }
            if (detected.payload.byteLength !== length || detected.mimeType !== mimeType) {
                throw new Error(`bass: ${what} decodes to ${detected.payload.byteLength} bytes of ${detected.mimeType}, the snapshot expects ${length} bytes of ${mimeType}`);
            }
            return detected.payload;
        };

        const streams = new Map<number, BASSStream>();
        for (const st of s.streams) {
            const f = st.fields;
            const fileData = await load(`stream 0x${f.handle.toString(16)}`, f.source, st.image, f.mimeType, f.length);
            streams.set(f.handle, { ...f, source: { ...f.source }, fileData, startTime: performance.now() - st.playedMs });
        }
        const samples = new Map<number, BASSSample>();
        for (const st of s.samples) {
            const f = st.fields;
            const fileData = await load(`sample 0x${f.handle.toString(16)}`, f.source, st.image, f.mimeType, f.length);
            samples.set(f.handle, { ...f, source: { ...f.source }, fileData });
        }
        const channels = new Map<number, BASSSampleChannel>();
        for (const st of s.channels) channels.set(st.fields.audioId, { ...st.fields, startTime: performance.now() - st.playedMs });

        this.streams = streams;
        this.samples = samples;
        this.sampleChannels = channels;
        this.samplePayloadCache = files;
        this.nextId = s.nextId;
        this.defaultFreq = s.defaultFreq;
        this.globalPaused = s.globalPaused;

        for (const st of s.streams) {
            const stream = streams.get(st.fields.handle)!;
            if (!stream.isPlaying) continue;
            const at = this.resumeOffsetMs(stream.fileData, stream.frequency, stream.nativeFrequency, stream.loop, st.playedMs);
            if (at === null) {
                stream.isPlaying = false;
                continue;
            }
            this.postEncoded(stream.source, stream.id, stream.fileData, stream.mimeType, stream.frequency, stream.nativeFrequency, stream.volume, stream.pan, stream.loop, at);
        }
        for (const st of s.channels) {
            const ch = channels.get(st.fields.audioId)!;
            if (!ch.isPlaying) continue;
            const sample = samples.get(ch.sample);
            const at = sample ? this.resumeOffsetMs(sample.fileData, ch.frequency, sample.nativeFrequency, ch.loop, st.playedMs) : null;
            if (!sample || at === null) {
                ch.isPlaying = false;
                continue;
            }
            this.postEncoded(sample.source, ch.audioId, sample.fileData, sample.mimeType, ch.frequency, sample.nativeFrequency, ch.volume, ch.pan, ch.loop, at);
        }
    }

    registerSavestate(): () => void {
        return savestateParticipants.add({
            id: 'bass', version: 1, order: 79, covers: ['bass'], schema: BASS_SCHEMA as unknown as SaveValue,
            capture: () => this.captureSavestate() as unknown as SaveValue,
            restore: (saved) => this.restoreSavestate(saved as unknown as BassState),
        });
    }

    handleAudioEnded(id: number): void {
        // Update stream state
        for (const stream of this.streams.values()) {
            if (stream.id === id) {
                stream.isPlaying = false;
                stream.isPaused = false;
                return;
            }
        }
        // Update sample channel state
        const sch = this.sampleChannels.get(id);
        if (sch) {
            sch.isPlaying = false;
        }
    }

    private postMessage(msg: any, transfer?: Transferable[]): void {
        if (transfer) {
            self.postMessage(msg, transfer as any);
        } else {
            self.postMessage(msg);
        }
    }

    reset(): void {
        for (const stream of this.streams.values()) {
            if (stream.isPlaying) {
                this.postMessage({ type: "audio_stop", payload: { id: stream.id } });
            }
        }
        for (const sch of this.sampleChannels.values()) {
            if (sch.isPlaying) {
                this.postMessage({ type: "audio_stop", payload: { id: sch.audioId } });
            }
        }
        this.streams.clear();
        this.samples.clear();
        this.sampleChannels.clear();
        this.samplePayloadCache.clear();
        this.nextId = 0xB0000;
        this.defaultFreq = 44100;
        this.globalPaused = false;
    }
}
