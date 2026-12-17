import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createMSSContext, type MSSContext } from "../../src/worker/modules/mss32/context";
import { createSampleExports } from "../../src/worker/modules/mss32/sample";
import { updateEmulatorState, resetMssRingBuffers } from "../../src/worker/modules/mss32/playback-engine";
import type { MSSSample } from "../../src/worker/modules/mss32/types";
import { CTRL_BLOCK_BYTES } from "../../src/audio/audio-ring-buffer";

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
    sample = { id: 1, handle: HANDLE, fileData: null, decodedData: null, sampleRate: 22050,
        channels: 1, bitsPerSample: 16, formatTag: 1, blockAlign: 2, volume: 127, pan: 64,
        playbackRate: 1, loopCount: 1, isPlaying: false, isStopped: false, position: 0,
        pendingStart: false, fileDataAllocated: false } as MSSSample;
    ctx.samples.set(HANDLE, sample);
    ctx.samplesById.set(1, sample);
    exports = createSampleExports(ctx);
    const v = new DataView(memory.buffer);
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
        const v = new DataView(memory.buffer);
        memory.copyWithin(DATA + 44, DATA, DATA + FRAMES * 2);
        [0x46464952, 36 + FRAMES * 2, 0x45564157, 0x20746d66, 16, 0x10001, 22050,
            44100, 0x100002, 0x61746164, FRAMES * 2].forEach((word, i) => v.setUint32(DATA + i * 4, word, true));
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
