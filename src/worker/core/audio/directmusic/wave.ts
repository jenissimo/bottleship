import {
    adpcmHeaderBytes, decodeAdpcm, MS_ADPCM_COEFFICIENTS, WAVE_FORMAT_IMA_ADPCM, WAVE_FORMAT_MS_ADPCM as WAVE_FORMAT_ADPCM,
} from "@bottleship/formats/audio/adpcm";
import { Gsm610Decoder, GSM610_WAV49_BLOCK_BYTES, GSM610_WAV49_SAMPLES_PER_BLOCK } from './gsm610';
export interface WaveData {
    left: Float32Array;
    right: Float32Array;
    rate: number;
    frames: number;
}

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
const WAVE_FORMAT_GSM610 = 0x31;

interface Format {
    tag: number;
    channels: number;
    rate: number;
    blockAlign: number;
    bits: number;
}

export function isRiffWave(bytes: Uint8Array): boolean {
    return bytes.length >= 12
        && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
        && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45;
}

export function decodeWave(bytes: Uint8Array): WaveData | null {
    if (!isRiffWave(bytes)) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let fmt: Uint8Array | null = null;
    let data: Uint8Array | null = null;
    for (let p = 12; p + 8 <= bytes.length;) {
        const id = String.fromCharCode(bytes[p]!, bytes[p + 1]!, bytes[p + 2]!, bytes[p + 3]!);
        const size = view.getUint32(p + 4, true);
        const body = p + 8;
        const end = Math.min(bytes.length, body + size);
        if (id === "fmt " && end - body >= 16) {
            fmt = bytes.subarray(body, end);
        } else if (id === "data") {
            data = bytes.subarray(body, end);
        }
        p = body + size + (size & 1);
    }
    return fmt && data ? decodeWaveChunks(fmt, data) : null;
}

/** DLS LIST wave and standalone RIFF WAVE share the same fmt and data chunk bodies. */
export function decodeWaveChunks(fmt: Uint8Array, data: Uint8Array): WaveData | null {
    if (fmt.length < 16) return null;
    const view = new DataView(fmt.buffer, fmt.byteOffset, fmt.byteLength);
    const code = view.getUint16(0, true);
    const tag = code === WAVE_FORMAT_EXTENSIBLE && fmt.length >= 40 ? view.getUint16(24, true) : code;
    const format: Format = {
        tag, channels: view.getUint16(2, true), rate: view.getUint32(4, true),
        blockAlign: view.getUint16(12, true), bits: view.getUint16(14, true),
    };
    if (format.channels < 1 || format.channels > 2 || format.rate <= 0) return null;
    const ch = format.channels;
    if (tag === WAVE_FORMAT_EXTENSIBLE) return null;
    let capacity: number;
    let pcm: Int16Array | null = null;
    if (tag === WAVE_FORMAT_ADPCM || tag === WAVE_FORMAT_IMA_ADPCM) {
        if (format.blockAlign <= adpcmHeaderBytes(tag, ch)) return null;
        const count = code === WAVE_FORMAT_ADPCM && fmt.length >= 22 ? view.getUint16(20, true) : 0;
        const own = count > 0 && 22 + count * 4 <= fmt.length;
        pcm = decodeAdpcm(tag, data, ch, format.blockAlign,
            own ? Int16Array.from({ length: count * 2 }, (_, i) => view.getInt16(22 + i * 2, true)) : MS_ADPCM_COEFFICIENTS);
        capacity = pcm.length / ch;
    } else if (tag === WAVE_FORMAT_GSM610) {
        if (ch !== 1 || format.blockAlign !== GSM610_WAV49_BLOCK_BYTES) return null;
        capacity = Math.floor(data.length / GSM610_WAV49_BLOCK_BYTES) * GSM610_WAV49_SAMPLES_PER_BLOCK;
    } else if ((tag === WAVE_FORMAT_PCM && (format.bits === 8 || format.bits === 16 || format.bits === 24 || format.bits === 32))
        || (tag === WAVE_FORMAT_IEEE_FLOAT && format.bits === 32)) {
        capacity = Math.floor(data.length / ((format.bits >> 3) * ch));
    } else {
        return null;
    }
    const channels = Array.from({ length: ch }, () => new Float32Array(capacity));
    if (pcm) {
        for (let i = 0; i < pcm.length; i++) channels[i % ch]![Math.floor(i / ch)] = pcm[i]! / 32768;
    } else if (tag === WAVE_FORMAT_GSM610) {
        const decoder = new Gsm610Decoder();
        for (let b = 0; b * GSM610_WAV49_SAMPLES_PER_BLOCK < capacity; b++) {
            decoder.decodeWav49Block(data, b * GSM610_WAV49_BLOCK_BYTES, channels[0]!, b * GSM610_WAV49_SAMPLES_PER_BLOCK);
        }
    }
    else {
        const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
        for (let f = 0; f < capacity; f++) {
            for (let c = 0; c < ch; c++) {
                const i = f * ch + c;
                channels[c]![f] = format.bits === 8 ? (data[i]! - 128) / 128
                    : format.bits === 16 ? dv.getInt16(i * 2, true) / 32768
                    : format.bits === 24 ? (((data[i * 3 + 2]! << 24) | (data[i * 3 + 1]! << 16) | (data[i * 3]! << 8)) >> 8) / 8388608
                    : tag === WAVE_FORMAT_PCM ? dv.getInt32(i * 4, true) / 2147483648 : dv.getFloat32(i * 4, true);
            }
        }
    }
    const left = channels[0]!;
    return { left, right: ch > 1 ? channels[1]! : left, rate: format.rate, frames: capacity };
}
