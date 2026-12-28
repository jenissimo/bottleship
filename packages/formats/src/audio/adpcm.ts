/**
 * Block decoders for the two ADPCM codecs of Windows, Microsoft (format tag 2) and IMA/DVI (tag 0x11), with the results
 * of msadp32.acm and imaadp32.acm. Every block starts from its own header, so blocks can be decoded in any order.
 */

export const WAVE_FORMAT_MS_ADPCM = 2;
export const WAVE_FORMAT_IMA_ADPCM = 0x11;
export type AdpcmTag = typeof WAVE_FORMAT_MS_ADPCM | typeof WAVE_FORMAT_IMA_ADPCM;

const MAX_CHANNELS = 8;

/** The seven coefficient pairs every Microsoft encoder writes; a format may carry its own list. */
export const MS_ADPCM_COEFFICIENTS: Readonly<Int16Array> = Int16Array.of(256, 0, 512, -256, 0, 0, 192, 64, 240, 0, 460, -208, 392, -232);
const MS_ADAPT = Int32Array.of(230, 230, 230, 230, 307, 409, 512, 614, 768, 614, 512, 409, 307, 230, 230, 230);

const IMA_INDEX = Int32Array.of(-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8);
const IMA_STEP = Int32Array.of(
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97,
    107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
    876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428,
    4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350,
    22385, 24623, 27086, 29794, 32767,
);

const clamp16 = (v: number): number => (v < -32768 ? -32768 : v > 32767 ? 32767 : v);
const s16 = (src: Uint8Array, at: number): number => ((src[at]! | (src[at + 1]! << 8)) << 16) >> 16;

// Per-channel state of the block at work. A game decodes on its audio deadline, so blocks make no garbage.
// @transient(scratch: each block loads it from its header)
const first = new Int32Array(MAX_CHANNELS), second = new Int32Array(MAX_CHANNELS);
// @transient(scratch: each block loads it from its header)
const delta = new Int32Array(MAX_CHANNELS), index = new Int32Array(MAX_CHANNELS);

/** Bytes of the block header: per channel a coefficient index, a step and two samples, or a sample and a step index. */
export const adpcmHeaderBytes = (tag: AdpcmTag, channels: number): number => (tag === WAVE_FORMAT_MS_ADPCM ? 7 : 4) * channels;

/** Frames in the first `bytes` bytes of a block: those of the header, and two samples in every byte after it. */
export function adpcmFramesIn(tag: AdpcmTag, bytes: number, channels: number): number {
    const data = bytes - adpcmHeaderBytes(tag, channels);
    if (data < 0) return 0;
    if (tag === WAVE_FORMAT_MS_ADPCM) return Math.floor((data * 2) / channels) + 2;
    // Four bytes of each channel in turn: a frame is there when the byte of its last channel is.
    const group = 4 * channels;
    return Math.floor(data / group) * 8 + Math.max(0, data % group - group + 4) * 2 + 1;
}

/** Frames in a run of blocks. A short last block counts as far as its data goes. */
export function adpcmFrames(tag: AdpcmTag, bytes: number, channels: number, blockAlign: number): number {
    if (!(blockAlign > 0) || !(bytes > 0)) return 0;
    return Math.floor(bytes / blockAlign) * adpcmFramesIn(tag, blockAlign, channels) + adpcmFramesIn(tag, bytes % blockAlign, channels);
}

/**
 * Decodes one Microsoft block to interleaved samples and returns the number of frames, at most `maxFrames`.
 * 0 means a damaged block: the codec refuses it, and the caller must not take it for silence.
 */
export function decodeMsAdpcmBlock(
    src: Uint8Array, at: number, blockSize: number, channels: number,
    coefficients: Readonly<Int16Array>, maxFrames: number, out: Int16Array, outAt: number,
): number {
    if (channels < 1 || channels > MAX_CHANNELS || blockSize < 7 * channels || maxFrames < 2) return 0;
    for (let c = 0; c < channels; c++) {
        index[c] = src[at + c]! * 2;
        if (index[c]! + 1 >= coefficients.length) return 0;
        delta[c] = s16(src, at + channels + c * 2);
        first[c] = s16(src, at + channels * 3 + c * 2);
        second[c] = s16(src, at + channels * 5 + c * 2);
        out[outAt + c] = second[c]!;
        out[outAt + channels + c] = first[c]!;
    }
    const frames = Math.min(maxFrames, adpcmFramesIn(WAVE_FORMAT_MS_ADPCM, blockSize, channels));
    const samples = (frames - 2) * channels, from = at + 7 * channels;
    let o = outAt + 2 * channels, c = 0;
    for (let n = 0; n < samples; n++) {
        const byte = src[from + (n >> 1)]!, code = n & 1 ? byte & 15 : byte >> 4;
        const step = delta[c]!, pair = index[c]!;
        // The shift rounds down, as the codec does. A division that rounds to zero drifts away from it.
        const predicted = (first[c]! * coefficients[pair]! + second[c]! * coefficients[pair + 1]!) >> 8;
        const value = clamp16(predicted + (code & 8 ? code - 16 : code) * step);
        second[c] = first[c]!;
        first[c] = value;
        const next = (MS_ADAPT[code]! * step) >> 8;
        delta[c] = next < 16 ? 16 : next;
        out[o++] = value;
        if (++c === channels) c = 0;
    }
    return frames;
}

/** Decodes one IMA block; the contract is that of decodeMsAdpcmBlock. */
export function decodeImaAdpcmBlock(
    src: Uint8Array, at: number, blockSize: number, channels: number, maxFrames: number, out: Int16Array, outAt: number,
): number {
    if (channels < 1 || channels > MAX_CHANNELS || blockSize < 4 * channels || maxFrames < 1) return 0;
    for (let c = 0; c < channels; c++) {
        first[c] = s16(src, at + c * 4);
        index[c] = src[at + c * 4 + 2]!;
        if (index[c]! >= IMA_STEP.length) return 0;
        out[outAt + c] = first[c]!;
    }
    const frames = Math.min(maxFrames, adpcmFramesIn(WAVE_FORMAT_IMA_ADPCM, blockSize, channels));
    const group = 4 * channels, from = at + group;
    let o = outAt + channels;
    for (let n = 0; n < frames - 1; n++) {
        const byteAt = from + (n >> 3) * group + ((n & 7) >> 1);
        for (let c = 0; c < channels; c++) {
            const byte = src[byteAt + c * 4]!, code = n & 1 ? byte >> 4 : byte & 15;
            const step = IMA_STEP[index[c]!]!;
            let diff = step >> 3;
            if (code & 1) diff += step >> 2;
            if (code & 2) diff += step >> 1;
            if (code & 4) diff += step;
            first[c] = clamp16(first[c]! + (code & 8 ? -diff : diff));
            const next = index[c]! + IMA_INDEX[code]!;
            index[c] = next < 0 ? 0 : next > 88 ? 88 : next;
            out[o++] = first[c]!;
        }
    }
    return frames;
}

/** Decodes a run of blocks to interleaved samples, up to the first damaged one. */
export function decodeAdpcm(
    tag: AdpcmTag, data: Uint8Array, channels: number, blockAlign: number, coefficients: Readonly<Int16Array> = MS_ADPCM_COEFFICIENTS,
): Int16Array {
    if (!(channels >= 1 && channels <= MAX_CHANNELS) || !Number.isInteger(blockAlign) || blockAlign < adpcmHeaderBytes(tag, channels)) return new Int16Array(0);
    const ms = tag === WAVE_FORMAT_MS_ADPCM, perBlock = adpcmFramesIn(tag, blockAlign, channels);
    const out = new Int16Array(adpcmFrames(tag, data.length, channels, blockAlign) * channels);
    let done = 0;
    for (let at = 0; done < out.length; at += blockAlign) {
        const size = Math.min(blockAlign, data.length - at);
        const frames = ms ? decodeMsAdpcmBlock(data, at, size, channels, coefficients, perBlock, out, done)
            : decodeImaAdpcmBlock(data, at, size, channels, perBlock, out, done);
        if (!frames) return out.slice(0, done);
        done += frames * channels;
    }
    return out;
}