/**
 * Writes the ADPCM references: what the codecs of this Windows (msadp32.acm, imaadp32.acm) make of the WAV files in
 * fixtures/adpcm and of blocks with random contents (blocks.json). Windows only: `bun tools/tests/fixtures/adpcm-native.ts`.
 */

import { dlopen, FFIType as T, ptr } from "bun:ffi";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { adpcmFramesIn, MS_ADPCM_COEFFICIENTS, type AdpcmTag } from "../../../packages/formats/src/audio/adpcm";

export interface AdpcmBlocks { tag: AdpcmTag; channels: number; blockAlign: number; data: string; pcm: string }

const FOLDER = join(import.meta.dir, "adpcm");

function waveFormat(tag: number, channels: number, rate: number, byteRate: number, blockAlign: number, bits: number, extra: number[]): Uint8Array {
    const bytes = new Uint8Array(18 + extra.length * 2), v = new DataView(bytes.buffer);
    [tag, channels].forEach((x, i) => v.setUint16(i * 2, x, true));
    v.setUint32(4, rate, true); v.setUint32(8, byteRate, true);
    [blockAlign, bits, extra.length * 2, ...extra].forEach((x, i) => v.setUint16(12 + i * 2, x, true));
    return bytes;
}

function codec(): (format: Uint8Array, data: Uint8Array) => Uint8Array {
    const acm = dlopen("msacm32.dll", {
        acmStreamOpen: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.ptr, T.u64, T.u64, T.u32], returns: T.u32 },
        acmStreamPrepareHeader: { args: [T.u64, T.ptr, T.u32], returns: T.u32 },
        acmStreamConvert: { args: [T.u64, T.ptr, T.u32], returns: T.u32 },
    }).symbols;
    const check = (what: string, result: number) => { if (result) throw new Error(`${what} answers ${result}`); };
    return (format, data) => {
        const f = new DataView(format.buffer, format.byteOffset), channels = f.getUint16(2, true), rate = f.getUint32(4, true);
        const pcm = waveFormat(1, channels, rate, rate * channels * 2, channels * 2, 16, []);
        const stream = new BigUint64Array(1), out = new Uint8Array(data.length * 8);
        check("acmStreamOpen", acm.acmStreamOpen(ptr(stream), null, ptr(format), ptr(pcm), null, 0n, 0n, 4));
        // ACMSTREAMHEADER of 64-bit Windows.
        const header = new Uint8Array(128), h = new DataView(header.buffer);
        h.setUint32(0, header.length, true);
        h.setBigUint64(16, BigInt(ptr(data)), true); h.setUint32(24, data.length, true);
        h.setBigUint64(40, BigInt(ptr(out)), true); h.setUint32(48, out.length, true);
        check("acmStreamPrepareHeader", acm.acmStreamPrepareHeader(stream[0]!, ptr(header), 0));
        check("acmStreamConvert", acm.acmStreamConvert(stream[0]!, ptr(header), 0));
        return out.slice(0, h.getUint32(52, true));
    };
}

if (import.meta.main) {
    const decode = codec();
    for (const name of ["ms_mono", "ms_st", "ima_mono", "ima_st"]) {
        const wav = new Uint8Array(readFileSync(join(FOLDER, `${name}.wav`))), v = new DataView(wav.buffer);
        const chunks: Record<string, Uint8Array> = {};
        for (let at = 12; at + 8 <= wav.length;) {
            const size = v.getUint32(at + 4, true);
            chunks[String.fromCharCode(...wav.subarray(at, at + 4)).trim()] = wav.slice(at + 8, at + 8 + size);
            at += 8 + size + (size & 1);
        }
        writeFileSync(join(FOLDER, `${name}.ref`), decode(chunks.fmt!, chunks.data!));
    }
    let seed = 1;
    const random = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 12) & 255;
    const blocks: AdpcmBlocks[] = [];
    for (const tag of [2, 0x11] as const) for (const channels of [1, 2]) {
        const blockAlign = 64 * channels, data = Uint8Array.from({ length: blockAlign * 7 }, random);
        // Random steps and samples, with an index the codec accepts: each coefficient pair once.
        for (let block = 0; block < 7; block++) for (let c = 0; c < channels; c++) {
            if (tag === 2) data[block * blockAlign + c] = (block + c) % 7;
            else data.set([(block * 14 + c) % 89, 0], block * blockAlign + c * 4 + 2);
        }
        const frames = adpcmFramesIn(tag, blockAlign, channels);
        const format = waveFormat(tag, channels, 22050, Math.floor(22050 * blockAlign / frames), blockAlign, 4,
            tag === 2 ? [frames, 7, ...MS_ADPCM_COEFFICIENTS].map(x => x & 0xffff) : [frames]);
        const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
        blocks.push({ tag, channels, blockAlign, data: base64(data), pcm: base64(decode(format, data)) });
    }
    writeFileSync(join(FOLDER, "blocks.json"), JSON.stringify(blocks, null, 1) + "\n");
}