import { describe, expect, test } from "bun:test";
import {
    adpcmFrames, decodeAdpcm, decodeImaAdpcmBlock, decodeMsAdpcmBlock, MS_ADPCM_COEFFICIENTS, WAVE_FORMAT_IMA_ADPCM, WAVE_FORMAT_MS_ADPCM,
} from "../../packages/formats/src/audio/adpcm";
import { decodeWaveChunks } from "../../src/worker/core/audio/directmusic/wave";
import { countWavSampleFrames, decodeAdpcmToS16 } from "../../src/worker/modules/mss32/audio-decode";
import native from "./fixtures/adpcm/blocks.json";
import type { AdpcmBlocks } from "./fixtures/adpcm-native";

const cases = (native as AdpcmBlocks[]).map(c => ({
    ...c, name: `${c.tag === WAVE_FORMAT_MS_ADPCM ? "Microsoft" : "IMA"}, ${c.channels} channel(s)`,
    data: new Uint8Array(Buffer.from(c.data, "base64")), pcm: new Int16Array(new Uint8Array(Buffer.from(c.pcm, "base64")).buffer),
}));

describe("random blocks give the samples of the Windows codec", () => {
    for (const c of cases) test(c.name, () => {
        expect(decodeAdpcm(c.tag, c.data, c.channels, c.blockAlign)).toEqual(c.pcm);
        expect(decodeAdpcmToS16(c.data, c.tag, c.channels, c.blockAlign)).toEqual(c.pcm);
        const format = new Uint8Array(18), v = new DataView(format.buffer);
        v.setUint16(0, c.tag, true); v.setUint16(2, c.channels, true); v.setUint32(4, 22050, true); v.setUint16(12, c.blockAlign, true);
        const wave = decodeWaveChunks(format, c.data)!;
        expect(wave.frames * c.channels).toBe(c.pcm.length);
        expect(Array.from(wave.right, x => x * 32768)).toEqual(Array.from({ length: wave.frames }, (_, i) => c.pcm[(i + 1) * c.channels - 1]!));
    });
});

test("a short last block counts as far as its data goes", () => {
    for (const c of cases) {
        const whole = c.pcm.length / 7, half = c.blockAlign / 2;
        const extra = c.tag === WAVE_FORMAT_MS_ADPCM ? (half - 7 * c.channels) * 2 + 2 * c.channels : (half - 4 * c.channels) * 2 + c.channels;
        const pcm = decodeAdpcm(c.tag, c.data.subarray(0, c.blockAlign * 2 + half), c.channels, c.blockAlign);
        expect(pcm).toEqual(c.pcm.subarray(0, whole * 2 + extra));
        expect(adpcmFrames(c.tag, c.blockAlign * 2 + half, c.channels, c.blockAlign) * c.channels).toBe(pcm.length);
        expect(decodeAdpcm(c.tag, c.data.subarray(0, c.blockAlign * 2 + 3), c.channels, c.blockAlign).length).toBe(whole * 2);
    }
});

test("a stereo IMA frame needs the byte of its right channel", () => {
    const c = cases.find(c => c.tag === WAVE_FORMAT_IMA_ADPCM && c.channels === 2)!;
    for (const [bytes, frames] of [[7, 0], [8, 1], [12, 1], [13, 3], [16, 9], [20, 9], [21, 11]] as const) {
        expect(adpcmFrames(c.tag, bytes, 2, c.blockAlign)).toBe(frames);
        expect(decodeAdpcm(c.tag, c.data.subarray(0, bytes), 2, c.blockAlign)).toEqual(c.pcm.subarray(0, frames * 2));
    }
});

test("a damaged block is refused and ends the run", () => {
    for (const c of cases) {
        const data = c.data.slice(), at = c.blockAlign * 2 + (c.tag === WAVE_FORMAT_MS_ADPCM ? 0 : 2);
        data[at] = c.tag === WAVE_FORMAT_MS_ADPCM ? 7 : 89;
        expect(decodeAdpcm(c.tag, data, c.channels, c.blockAlign)).toEqual(c.pcm.subarray(0, c.pcm.length / 7 * 2));
        const out = new Int16Array(300);
        expect(c.tag === WAVE_FORMAT_MS_ADPCM ? decodeMsAdpcmBlock(data, c.blockAlign * 2, c.blockAlign, c.channels, MS_ADPCM_COEFFICIENTS, 116, out, 0)
            : decodeImaAdpcmBlock(data, c.blockAlign * 2, c.blockAlign, c.channels, 121, out, 0)).toBe(0);
        expect(out.every(x => x === 0)).toBe(true);
    }
    expect(decodeAdpcm(WAVE_FORMAT_IMA_ADPCM, new Uint8Array(64), 9, 64).length).toBe(0);
    expect(decodeAdpcm(WAVE_FORMAT_MS_ADPCM, new Uint8Array(64), 1, 6).length).toBe(0);
});

test("a format's own coefficient list is used", () => {
    const block = Uint8Array.of(1, 16, 0, 30, 0, 20, 0, 0);
    expect([...decodeAdpcm(WAVE_FORMAT_MS_ADPCM, block, 1, 8, Int16Array.of(0, 0, 256, 256))]).toEqual([20, 30, 50, 80]);
});

test("Miles counts the frames that the decoder gives", () => {
    for (const c of cases) {
        const info = { formatTag: c.tag, channels: c.channels, sampleRate: 22050, bitsPerSample: 4, blockAlign: c.blockAlign, dataChunkOffset: 0, dataChunkSize: c.data.length };
        expect(countWavSampleFrames(info) * c.channels).toBe(c.pcm.length);
    }
});