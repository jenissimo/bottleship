import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { CTRL_BLOCK_ALIGN, CTRL_CHANNELS, CTRL_FLAGS, CTRL_SAMPLE_RATE, CTRL_STATE, STATE_STOPPED, getCtrl } from "../../src/audio/audio-ring-buffer";
import { createMSSContext } from "../../src/worker/modules/mss32/context";
import { ensureStreamingRing, playSample, resetMssRingBuffers, stopRingBuffer } from "../../src/worker/modules/mss32/playback-engine";
import type { MSSSample } from "../../src/worker/modules/mss32/types";
import { preserveGlobals, scopedGlobals } from "./helpers/scoped-globals";

let Processor: any, processor: any;
let ring: SharedArrayBuffer;
const events: string[] = [];
const memory = new Uint8Array(4096);
const ctx = createMSSContext({ getCurrentMemory: () => memory } as never);

scopedGlobals({
    AudioWorkletProcessor: class { port = { postMessage() {}, onmessage: null }; },
    registerProcessor(name: string, ctor: unknown) { if (name === "bottleship-audio") Processor = ctor; },
    sampleRate: 48000, currentTime: 0,
});
preserveGlobals("self");
beforeAll(async () => {
    Object.defineProperty(globalThis, "self", { configurable: true, value: {
        postMessage({ type, payload }: { type: string; payload: { id: number; sab?: SharedArrayBuffer } }) {
            if (type !== "audio_register" && type !== "audio_unregister") return;
            if (type === "audio_register") ring = payload.sab!;
            events.push(type);
            processor.port.onmessage({ data: { type: type.slice("audio_".length), ...payload } });
        },
    } });
    await import("../../src/audio/bottleship-audio-worklet.ts?mss32-ring-format");
});
beforeEach(() => {
    processor = new Processor();
    resetMssRingBuffers();
    events.length = 0;
});
afterEach(resetMssRingBuffers);

function voice(frames: number, channels: number, sampleRate = 48000): MSSSample {
    const decodedData = new Float32Array(frames * channels).fill(0.25);
    if (channels === 2) for (let i = 1; i < decodedData.length; i += 2) decodedData[i] = -0.25;
    return {
        id: 1, handle: 0x400, channels, sampleRate, decodedData, bitsPerSample: 16, blockAlign: channels * 2,
        formatTag: 1, fileData: null, fileDataAllocated: false, playbackRate: 1, playbackRateHz: sampleRate,
        loopCount: 1, volume: 127, pan: 64, position: 0, pendingStart: false, isPlaying: false, isStopped: false,
    };
}

function render() {
    const output = [new Float32Array(128), new Float32Array(128)];
    processor.process([], [output], {});
    return output;
}

test("a reused Miles voice plays the full new image with the right channel stride", () => {
    playSample(ctx, voice(256, 1));
    playSample(ctx, voice(90, 2));
    const [left, right] = render();
    expect(left.filter(v => v === 0.25).length).toBe(90);
    expect(right.filter(v => v === -0.25).length).toBe(90);
    expect(getCtrl(ring, CTRL_STATE)).toBe(STATE_STOPPED);
    playSample(ctx, voice(64, 1));
    for (const channel of render()) expect(channel.filter(v => v === 0.25).length).toBe(64);
    expect(getCtrl(ring, CTRL_CHANNELS)).toBe(1);
    expect(getCtrl(ring, CTRL_BLOCK_ALIGN)).toBe(4);
    expect(events).toEqual(["audio_register", "audio_unregister", "audio_register", "audio_unregister", "audio_register"]);
});

test("a rate-only change replaces the ring even if the smaller image fits", () => {
    playSample(ctx, voice(256, 1));
    playSample(ctx, voice(32, 1, 24000));
    expect(getCtrl(ring, CTRL_SAMPLE_RATE)).toBe(24000);
    expect(render()[0].filter(v => v > 0).length).toBe(64);
    expect(events).toEqual(["audio_register", "audio_unregister", "audio_register"]);
});

test("a smaller compatible image reuses storage and starts at its own first frame", () => {
    playSample(ctx, voice(256, 1));
    render();
    const first = ring;
    playSample(ctx, voice(100, 1));
    expect(ring).toBe(first);
    expect(render()[0].filter(v => v === 0.25).length).toBe(100);
    expect(events).toEqual(["audio_register"]);
});

test("a pending stop cannot silence the next compatible sound", () => {
    playSample(ctx, voice(256, 1));
    render();
    stopRingBuffer(1);
    playSample(ctx, voice(100, 1));
    expect(render()[0].filter(v => v === 0.25).length).toBe(100);
    expect(events).toEqual(["audio_register", "audio_unregister", "audio_register"]);
});

test("a linear sample never inherits a circular stream's write-cursor hold", () => {
    const sample = voice(64, 1);
    ensureStreamingRing(sample, 2048);
    playSample(ctx, sample);
    expect(getCtrl(ring, CTRL_FLAGS)).toBe(0);
    expect(render()[0].filter(v => v === 0.25).length).toBe(64);
    expect(events).toEqual(["audio_register", "audio_unregister", "audio_register"]);
});
