import { createMSSContext } from "../../src/worker/modules/mss32/context";
import { createSampleExports } from "../../src/worker/modules/mss32/sample";
import type { MSSSample } from "../../src/worker/modules/mss32/types";
import { describe, expect, test } from "bun:test";
import { createWavInfoExports } from "../../src/worker/modules/mss32/wav-info";
import type { MSSContext } from "../../src/worker/modules/mss32/context";
import { Mem } from "../../src/worker/core/memory/mem-accessor";

const IMAGE = 0x1000, INFO = 0x800;

function wav(formatTag: number, channels: number, rate: number, bits: number, blockAlign: number, data: Uint8Array): Uint8Array {
    const fmtExtra = formatTag === 17 ? 4 : 0;
    const fmtSize = 16 + fmtExtra;
    const out = new Uint8Array(12 + 8 + fmtSize + 8 + data.length);
    const v = new DataView(out.buffer);
    out.set([0x52, 0x49, 0x46, 0x46]); v.setUint32(4, out.length - 8, true); out.set([0x57, 0x41, 0x56, 0x45], 8);
    out.set([0x66, 0x6d, 0x74, 0x20], 12); v.setUint32(16, fmtSize, true);
    v.setUint16(20, formatTag, true); v.setUint16(22, channels, true); v.setUint32(24, rate, true);
    v.setUint32(28, rate * blockAlign, true); v.setUint16(32, blockAlign, true); v.setUint16(34, bits, true);
    if (fmtExtra) { v.setUint16(36, 2, true); v.setUint16(38, (blockAlign - 4 * channels) * 2 + 1, true); }
    const d = 20 + fmtSize;
    out.set([0x64, 0x61, 0x74, 0x61], d); v.setUint32(d + 4, data.length, true); out.set(data, d + 8);
    return out;
}

function setup(image: Uint8Array) {
    const memory = new Uint8Array(0x10000);
    memory.set(image, IMAGE);
    Mem.bind(() => memory);
    let heap = 0x8000;
    const ctx = {
        process: { getCurrentMemory: () => memory, memory: { alloc: (n: number) => { const p = heap; heap += (n + 15) & ~15; return p; }, free: () => {} } },
        memory, wavFormatByDataPtr: new Map(), memAllocatedByMss: new Set(),
    } as unknown as MSSContext;
    const exports = createWavInfoExports(ctx);
    const call = (name: string, args: number[]) => exports[name]!({} as never, memory, args);
    const info = () => { const v = new DataView(memory.buffer); return { format: v.getInt32(INFO, true), bits: v.getInt32(INFO + 16, true), channels: v.getInt32(INFO + 20, true), rate: v.getUint32(INFO + 12, true) }; };
    return { memory, call, info };
}

describe("AIL_WAV_info reports the WAVE format tag", () => {
    test("IMA ADPCM mono reads back WAVE_FORMAT_IMA_ADPCM with 4 bits", () => {
        const { call, info } = setup(wav(17, 1, 22050, 4, 36, new Uint8Array(36)));
        expect(call("_AIL_WAV_info@8", [IMAGE, INFO])).toBe(1);
        expect(info()).toEqual({ format: 17, bits: 4, channels: 1, rate: 22050 });
    });

    test("16-bit stereo PCM reads back WAVE_FORMAT_PCM", () => {
        const { call, info } = setup(wav(1, 2, 44100, 16, 4, new Uint8Array(16)));
        expect(call("_AIL_WAV_info@8", [IMAGE, INFO])).toBe(1);
        expect(info()).toEqual({ format: 1, bits: 16, channels: 2, rate: 44100 });
    });

    test("the IMA ADPCM description feeds AIL_decompress_ADPCM a PCM WAV image", () => {
        const { call, info, memory } = setup(wav(17, 1, 22050, 4, 36, new Uint8Array(36)));
        call("_AIL_WAV_info@8", [IMAGE, INFO]);
        expect(info().format).toBe(17);
        expect(call("_AIL_decompress_ADPCM@12", [INFO, 0x900, 0x904])).toBe(1);
        const v = new DataView(memory.buffer);
        const out = v.getUint32(0x900, true);
        expect(v.getUint32(0x904, true)).toBeGreaterThan(44);
        expect(call("_AIL_WAV_info@8", [out, INFO])).toBe(1);
        expect(info()).toEqual({ format: 1, bits: 16, channels: 1, rate: 22050 });
    });
});

test("AIL_set_sample_info decodes a caller-provided Microsoft ADPCM block without a prior lookup", () => {
    const memory = new Uint8Array(0x10000);
    Mem.bind(() => memory);
    const ctx = createMSSContext({ getCurrentMemory: () => memory } as never);
    const sample = { id: 1, handle: 0x400 } as MSSSample;
    ctx.samples.set(sample.handle, sample);
    ctx.samplesById.set(sample.id, sample);
    memory.set([0, 16, 0, 0, 8, 0, 4, 0], IMAGE);
    const v = new DataView(memory.buffer);
    [2, IMAGE, 8, 22050, 4, 1, 4, 8].forEach((value, i) => v.setUint32(INFO + 4 * i, value, true));
    expect(ctx.wavFormatByDataPtr.size).toBe(0);
    expect(createSampleExports(ctx).AIL_set_sample_info!({} as never, memory, [sample.handle, INFO])).toBe(1);
    expect(sample.formatTag).toBe(2);
    expect(sample.decodedData?.length).toBe(4);
    expect(sample.decodedData![0]).toBe(1024 / 32768);
    expect(sample.decodedData![1]).toBe(2048 / 32768);
});
