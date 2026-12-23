import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createMSSContext, SMP_FREE, type MSSContext } from "../../src/worker/modules/mss32/context";
import { createSampleExports } from "../../src/worker/modules/mss32/sample";
import { createSampleBufferExports } from "../../src/worker/modules/mss32/sample-buffers";
import { decodeAudioFile } from "../../src/worker/modules/mss32/audio-decode";
import { updateEmulatorState, resetMssRingBuffers } from "../../src/worker/modules/mss32/playback-engine";
import type { MSSSample } from "../../src/worker/modules/mss32/types";
import { CTRL_BLOCK_BYTES, CTRL_FREQUENCY, getCtrl } from "../../src/audio/audio-ring-buffer";

const HANDLE = 0x400, INFO = 0x800, DATA = 0x2000, FRAMES = 64;
let memory: Uint8Array, ctx: MSSContext, sample: MSSSample, oldSelf: PropertyDescriptor | undefined;
const rings = new Map<number, SharedArrayBuffer>();
let exports: ReturnType<typeof createSampleExports>;
const call = (name: string, args: number[]) => exports[name]!(null as never, memory, args);

function ringFloats(): Float32Array {
    return new Float32Array(rings.get(1)!, CTRL_BLOCK_BYTES, FRAMES);
}

beforeEach(() => {
    oldSelf = Object.getOwnPropertyDescriptor(globalThis, "self");
    Object.defineProperty(globalThis, "self", { configurable: true, value: {
        postMessage(m: { type: string; payload?: { id: number; sab: SharedArrayBuffer } }) {
            if (m.type === "audio_register") rings.set(m.payload!.id, m.payload!.sab);
            if (m.type === "audio_unregister") rings.delete(m.payload!.id);
        },
    } });
    resetMssRingBuffers();
    rings.clear();
    memory = new Uint8Array(0x10000);
    ctx = createMSSContext({ getCurrentMemory: () => memory } as never);
    ctx.digitalDriverHandle = 0x1000;
    ctx.driverSampleArray = HANDLE;
    ctx.driverMaxSamples = 1;
    exports = { ...createSampleExports(ctx), ...createSampleBufferExports(ctx) };
    const v = new DataView(memory.buffer);
    v.setUint32(ctx.digitalDriverHandle + 0x10, 127, true);
    v.setUint32(HANDLE + 8, SMP_FREE, true);
    expect(call("_AIL_allocate_sample_handle@4", [ctx.digitalDriverHandle])).toBe(HANDLE);
    sample = ctx.samples.get(HANDLE)!;
    for (let i = 0; i < FRAMES; i++) v.setInt16(DATA + i * 2, 1000, true);
    v.setInt32(INFO, 1, true);
    v.setUint32(INFO + 4, DATA, true);
    v.setUint32(INFO + 8, FRAMES * 2, true);
    v.setUint32(INFO + 12, 22050, true);
    v.setInt32(INFO + 16, 16, true);
    v.setInt32(INFO + 20, 1, true);
});
afterEach(() => {
    resetMssRingBuffers();
    if (oldSelf) Object.defineProperty(globalThis, "self", oldSelf);
    else Reflect.deleteProperty(globalThis, "self");
});

function writeWave(rate: number): void {
    const v = new DataView(memory.buffer);
    memory.copyWithin(DATA + 44, DATA, DATA + FRAMES * 2);
    [0x46464952, 36 + FRAMES * 2, 0x45564157, 0x20746d66, 16, 0x10001, rate,
        rate * 2, 0x100002, 0x61746164, FRAMES * 2].forEach((word, i) => v.setUint32(DATA + i * 4, word, true));
}

function expectRate(hz: number): void {
    const v = new DataView(memory.buffer);
    expect(call("_AIL_sample_playback_rate@4", [HANDLE])).toBe(hz);
    expect(v.getUint32(HANDLE + 0x34, true)).toBe(hz);
    expect(v.getUint32(HANDLE + 0x58, true)).toBe(hz);
    expect(getCtrl(rings.get(sample.id)!, CTRL_FREQUENCY)).toBe(hz);
    expect(sample.playbackRate).toBeCloseTo(hz / sample.sampleRate, 6);
}

describe("Miles sample playback rate", () => {
    test("3D WAV binding adopts the header rate on first decode and cache reuse", () => {
        call("_AIL_release_sample_handle@4", [HANDLE]);
        expect(call("_AIL_allocate_3D_sample_handle@4", [1])).toBe(HANDLE);
        sample = ctx.samples.get(HANDLE)!;
        writeWave(44100);
        expect(call("_AIL_set_3D_sample_file@8", [HANDLE, DATA])).toBe(1);
        call("_AIL_start_3D_sample@4", [HANDLE]);
        expectRate(44100);
        const decoded = sample.decodedData;
        call("_AIL_set_3D_sample_playback_rate@8", [HANDLE, 11025]);
        expectRate(11025);
        expect(call("_AIL_set_3D_sample_file@8", [HANDLE, DATA])).toBe(1);
        expect(sample.decodedData).toBe(decoded);
        call("_AIL_start_3D_sample@4", [HANDLE]);
        expectRate(44100);
    });

    test("sample info rebinds a voice, then the application can override its rate", () => {
        const v = new DataView(memory.buffer);
        v.setUint32(INFO + 12, 32000, true);
        expect(call("_AIL_set_sample_info@8", [HANDLE, INFO])).toBe(1);
        call("_AIL_start_sample@4", [HANDLE]);
        expectRate(32000);
        call("_AIL_set_sample_playback_rate@8", [HANDLE, 16000]);
        expectRate(16000);
        v.setUint32(INFO + 12, 11025, true);
        expect(call("_AIL_set_sample_info@8", [HANDLE, INFO])).toBe(1);
        call("_AIL_start_sample@4", [HANDLE]);
        expectRate(11025);
        call("_AIL_init_sample@4", [HANDLE]);
        expect(call("_AIL_sample_playback_rate@4", [HANDLE])).toBe(22050);
    });

    test("raw PCM keeps the declared playback rate across type and address changes", () => {
        call("_AIL_set_sample_playback_rate@8", [HANDLE, 16000]);
        call("_AIL_set_sample_type@12", [HANDLE, 1, 0]);
        expect(call("_AIL_set_sample_address@12", [HANDLE, DATA, FRAMES * 2])).toBe(1);
        call("_AIL_start_sample@4", [HANDLE]);
        expectRate(16000);
    });

    test("an explicit rate survives a pending start when decoding completes", () => {
        writeWave(48000);
        call("_AIL_start_sample@4", [HANDLE]);
        expect(sample.pendingStart).toBe(true);
        call("_AIL_set_sample_playback_rate@8", [HANDLE, 24000]);
        sample.fileData = memory.slice(DATA, DATA + 44 + FRAMES * 2);
        decodeAudioFile(ctx, sample);
        expect(sample.isPlaying).toBe(true);
        expect(sample.sampleRate).toBe(48000);
        expectRate(24000);
    });
});

describe("AIL_set_sample_info voices read the application's buffer", () => {
    test("a looping voice plays what the app writes behind the play cursor, not the first fill", () => {
        expect(call("_AIL_set_sample_info@8", [HANDLE, INFO])).toBe(1);
        call("_AIL_set_sample_loop_count@8", [HANDLE, 0]);
        call("_AIL_start_sample@4", [HANDLE]);
        expect(ringFloats()[10]).toBeCloseTo(1000 / 32768, 6);
        const v = new DataView(memory.buffer);
        for (let i = 8; i < 24; i++) v.setInt16(DATA + i * 2, -2000, true);
        updateEmulatorState(ctx);
        expect(ringFloats()[7]).toBeCloseTo(1000 / 32768, 6);
        expect(ringFloats()[8]).toBeCloseTo(-2000 / 32768, 6);
        expect(ringFloats()[23]).toBeCloseTo(-2000 / 32768, 6);
        expect(ringFloats()[24]).toBeCloseTo(1000 / 32768, 6);
        expect(sample.decodedData![10]).toBeCloseTo(-2000 / 32768, 6);
    });

    test("a raw PCM voice can begin with RIFF bytes", () => {
        memory.set([82, 73, 70, 70], DATA);
        expect(call("_AIL_set_sample_info@8", [HANDLE, INFO])).toBe(1);
        call("_AIL_set_sample_loop_count@8", [HANDLE, 0]);
        call("_AIL_start_sample@4", [HANDLE]);
        expect(ringFloats()[10]).toBeCloseTo(1000 / 32768, 6);
        new DataView(memory.buffer).setInt16(DATA + 20, -2000, true);
        updateEmulatorState(ctx);
        expect(ringFloats()[10]).toBeCloseTo(-2000 / 32768, 6);
    });

    test("a playing WAV file retains the decoded data when its source changes", () => {
        writeWave(22050);
        expect(call("_AIL_set_sample_file@12", [HANDLE, DATA, 0])).toBe(1);
        call("_AIL_set_sample_loop_count@8", [HANDLE, 0]);
        call("_AIL_start_sample@4", [HANDLE]);
        expect(ringFloats()[10]).toBeCloseTo(1000 / 32768, 6);
        memory.fill(0, DATA, DATA + 44 + FRAMES * 2);
        updateEmulatorState(ctx);
        expect(ringFloats()[10]).toBeCloseTo(1000 / 32768, 6);
        expect(sample.fileData![0]).toBe(82);
    });
});
