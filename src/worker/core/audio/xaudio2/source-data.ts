/** What a source voice plays: the formats of WAVEFORMATEX, and buffers of them in the memory of the program. */

import type { AudioRingFormat } from "../../../../audio/audio-ring-buffer";
import { Mem } from "../../memory/mem-accessor";
import type { QueuedSound } from "../sound-queue";
import { adpcmFrames, adpcmFramesIn, decodeMsAdpcmBlock, MS_ADPCM_COEFFICIENTS, WAVE_FORMAT_MS_ADPCM } from "@bottleship/formats/audio/adpcm";

const WAVE_FORMAT_PCM = 1, WAVE_FORMAT_IEEE_FLOAT = 3, WAVE_FORMAT_EXTENSIBLE = 0xfffe;
export const WAVEFORMATEX_OFFSETS = { wFormatTag: 0, nChannels: 2, nSamplesPerSec: 4, nBlockAlign: 12, wBitsPerSample: 14, cbSize: 16 } as const;
const W = WAVEFORMATEX_OFFSETS;
/** Fields behind the cbSize of WAVEFORMATEXTENSIBLE and ADPCMWAVEFORMAT. */
const SUBFORMAT = 24, SAMPLES_PER_BLOCK = 18, COEFFICIENT_COUNT = 20, COEFFICIENTS = 22;

/** How the frames of a buffer get into the ring: as they are, from 24 or 32-bit integers to floats, or decoded. */
type Layout = "ring" | "int24" | "int32" | "adpcm";

export interface SourceFormat {
    layout: Layout;
    channels: number;
    rate: number;
    blockAlign: number;
    /** 1, or the frames of an ADPCM block. */
    framesPerBlock: number;
    coefficients: Int16Array;
    ring: AudioRingFormat;
}

/** null for a format that a voice cannot play: xWMA, XMA, and everything that XAudio2 does not know either. */
export function readSourceFormat(at: number): SourceFormat | null {
    const u16 = (offset: number): number => Mem.readUint16(at + offset) ?? 0;
    const channels = u16(W.nChannels), rate = Mem.readUint32(at + W.nSamplesPerSec) ?? 0, bits = u16(W.wBitsPerSample), blockAlign = u16(W.nBlockAlign);
    const tag = u16(W.wFormatTag) === WAVE_FORMAT_EXTENSIBLE ? Mem.readUint32(at + SUBFORMAT) : u16(W.wFormatTag);
    if (!channels || !rate || !blockAlign) return null;
    const format = (layout: Layout, ringBits: number): SourceFormat => ({
        layout, channels, rate, blockAlign, framesPerBlock: 1, coefficients: MS_ADPCM_COEFFICIENTS as Int16Array,
        ring: { channels, sampleRate: rate, bitsPerSample: ringBits },
    });
    if (tag === WAVE_FORMAT_MS_ADPCM && channels <= 2) {
        const frames = adpcmFramesIn(WAVE_FORMAT_MS_ADPCM, blockAlign, channels), count = u16(COEFFICIENT_COUNT), given = u16(W.cbSize) >= 4 + count * 4 ? count : 0;
        if (frames <= 0) return null;
        const coefficients = Int16Array.from({ length: given * 2 }, (_, i) => Mem.readInt16(at + COEFFICIENTS + i * 2) ?? 0);
        return { ...format("adpcm", 16), framesPerBlock: Math.min(frames, u16(SAMPLES_PER_BLOCK) || frames), ...(given ? { coefficients } : {}) };
    }
    if (blockAlign !== channels * bits / 8) return null;
    if (tag === WAVE_FORMAT_IEEE_FLOAT) return bits === 32 ? format("ring", 32) : null;
    if (tag !== WAVE_FORMAT_PCM) return null;
    return bits === 8 || bits === 16 ? format("ring", bits) : bits === 24 ? format("int24", 32) : bits === 32 ? format("int32", 32) : null;
}

export function framesIn(format: SourceFormat, bytes: number): number {
    return format.layout === "adpcm" ? adpcmFrames(WAVE_FORMAT_MS_ADPCM, bytes, format.channels, format.blockAlign) : Math.floor(bytes / format.blockAlign);
}

/** One XAUDIO2_BUFFER. Its data is read when the queue writes it into the ring: until then it belongs to the program. */
export class SourceBuffer implements QueuedSound {
    begin = 0;
    end = 0;
    loops = 0;
    loopBegin = 0;
    loopEnd = 0;
    endOfStream = false;
    /** The ADPCM block that was decoded last: a run of reads ends in the middle of one. */
    private block = -1;
    private decoded: Int16Array | null = null;

    constructor(private readonly format: SourceFormat, private readonly address: number, private readonly bytes: number, readonly context: number) {
        this.end = framesIn(format, bytes);
    }

    read(frame: number, frames: number, out: Uint8Array): void {
        const { format, address, bytes } = this, memory = Mem.getView();
        // A play or loop region may go past the data. There is nothing to hear there.
        const there = memory ? Math.min(frames, Math.max(0, framesIn(format, bytes) - frame)) : 0;
        if (there < frames) out.fill(format.ring.bitsPerSample === 8 ? 0x80 : 0);
        if (!memory || there === 0) return;
        const from = address + frame * format.blockAlign;
        if (format.layout === "ring") {
            out.set(memory.subarray(from, from + there * format.blockAlign));
        } else if (format.layout === "adpcm") {
            this.decode(memory, frame, there, new Int16Array(out.buffer, out.byteOffset, out.byteLength >> 1));
        } else {
            const samples = new Float32Array(out.buffer, out.byteOffset, out.byteLength >> 2), size = format.layout === "int24" ? 3 : 4;
            for (let i = 0, at = from; i < there * format.channels; i++, at += size) {
                const high = memory[at + size - 1]! << 24 | memory[at + size - 2]! << 16 | memory[at + size - 3]! << 8;
                samples[i] = (size === 4 ? high | memory[at]! : high) / 0x80000000;
            }
        }
    }

    private decode(memory: Uint8Array, frame: number, frames: number, out: Int16Array): void {
        const { framesPerBlock, channels, blockAlign, coefficients } = this.format;
        const decoded = this.decoded ??= new Int16Array(framesPerBlock * channels);
        for (let done = 0; done < frames;) {
            const block = Math.floor((frame + done) / framesPerBlock), skip = frame + done - block * framesPerBlock;
            if (block !== this.block) {
                this.block = block;
                const at = block * blockAlign, size = Math.min(blockAlign, this.bytes - at);
                decodeMsAdpcmBlock(memory, this.address + at, size, channels, coefficients, framesPerBlock, decoded, 0);
            }
            const count = Math.min(frames - done, framesPerBlock - skip);
            out.set(decoded.subarray(skip * channels, (skip + count) * channels), done * channels);
            done += count;
        }
    }
}