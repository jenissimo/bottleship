import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createMSSContext, SMP_PLAYING, SMP_STOPPED, type MSSContext } from "../../src/worker/modules/mss32/context";
import type { MSSSample, MSSStream } from "../../src/worker/modules/mss32/types";
import { createSampleExports } from "../../src/worker/modules/mss32/sample";
import { createStreamExports } from "../../src/worker/modules/mss32/stream";
import { createSampleBufferExports } from "../../src/worker/modules/mss32/sample-buffers";
import { playStream, resetMssRingBuffers } from "../../src/worker/modules/mss32/playback-engine";
import { resetRawSampleCache } from "../../src/worker/modules/mss32/raw-sample-cache";

const OUT = 44100;
const HANDLE = 0x400;
const SHORT = 0x4000;
const LONG = 0x8000;

let Processor: any;
let proc: any;
let memory: Uint8Array;
let ctx: MSSContext;
let api: (name: string, ...args: number[]) => number;
let voice: MSSSample;
const saved = new Map<string, PropertyDescriptor | undefined>();

function installGlobal(key: string, value: unknown): void {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

beforeAll(async () => {
    installGlobal("AudioWorkletProcessor", class { port = { postMessage(_m: unknown) { return undefined; }, onmessage: null as any }; });
    installGlobal("registerProcessor", (name: string, ctor: unknown) => { if (name === "bottleship-audio") Processor = ctor; });
    installGlobal("sampleRate", OUT);
    installGlobal("currentTime", 0);
    installGlobal("self", {
        postMessage(msg: { type: string; payload?: { id: number; sab?: SharedArrayBuffer } }) {
            if (msg.type === "audio_register") proc.port.onmessage({ data: { type: "register", id: msg.payload!.id, sab: msg.payload!.sab } });
            if (msg.type === "audio_unregister") proc.port.onmessage({ data: { type: "unregister", id: msg.payload!.id } });
        },
    });
    await import("../../src/audio/bottleship-audio-worklet.ts?mss32-stop-resume");
});

afterAll(() => {
    resetMssRingBuffers();
    resetRawSampleCache();
    for (const [key, d] of saved) {
        if (d) Object.defineProperty(globalThis, key, d);
        else Reflect.deleteProperty(globalThis, key);
    }
});

function fill(at: number, frames: number, value: number): void {
    const view = new DataView(memory.buffer);
    for (let i = 0; i < frames; i++) view.setInt16(at + i * 2, value, true);
}

function render(blocks: number): { left: number; right: number } {
    let left = 0;
    let right = 0;
    for (let q = 0; q < blocks; q++) {
        const block = [new Float32Array(128), new Float32Array(128)];
        proc.process([], [block], {});
        for (let i = 0; i < 128; i++) {
            left = Math.max(left, Math.abs(block[0]![i]!));
            right = Math.max(right, Math.abs(block[1]![i]!));
        }
    }
    return { left, right };
}

const status = () => api("_AIL_sample_status@4", HANDLE);

function load(at: number, frames: number, type = 1): void {
    api("_AIL_init_sample@4", HANDLE);
    api("_AIL_set_sample_type@12", HANDLE, type, 1);
    api("_AIL_set_sample_address@12", HANDLE, at, frames * 2);
    api("_AIL_set_sample_playback_rate@8", HANDLE, OUT);
}

beforeEach(() => {
    proc = new Processor();
    resetMssRingBuffers();
    resetRawSampleCache();
    memory = new Uint8Array(0x100000);
    ctx = createMSSContext({ getCurrentMemory: () => memory } as never);
    voice = {
        id: 1, handle: HANDLE, fileData: null, decodedData: null, sampleRate: OUT, channels: 1, bitsPerSample: 16,
        formatTag: 1, blockAlign: 2, volume: 127, pan: 64, playbackRate: 1, playbackRateHz: OUT, loopCount: 1,
        isPlaying: false, isStopped: false, position: 0, pendingStart: false, fileDataAllocated: false,
    };
    ctx.samples.set(HANDLE, voice);
    ctx.samplesById.set(1, voice);
    const table = { ...createSampleExports(ctx), ...createSampleBufferExports(ctx) };
    api = (name, ...args) => table[name]!({} as never, memory, args) as number;
    fill(SHORT, 2048, 8000);
    fill(LONG, 8192, 16000);
});

describe("Miles stop, resume and start", () => {
    for (const verb of ["_AIL_resume_sample@4", "_AIL_start_sample@4"]) {
        test(`${verb} on a voice stopped in the same audio block is audible`, () => {
            load(LONG, 8192);
            api("_AIL_start_sample@4", HANDLE);
            expect(render(4).left).toBeGreaterThan(0.1);
            api("_AIL_stop_sample@4", HANDLE);
            load(SHORT, 2048);
            api(verb, HANDLE);
            expect(status()).toBe(SMP_PLAYING);
            render(1);
            expect(render(4).left).toBeGreaterThan(0.05);
        });
    }

    test("a stopped voice is silent and resumes where it stopped", () => {
        load(LONG, 8192);
        api("_AIL_start_sample@4", HANDLE);
        render(16);
        api("_AIL_stop_sample@4", HANDLE);
        expect(status()).toBe(SMP_STOPPED);
        const at = voice.position;
        expect(at).toBeGreaterThan(1500 * 2);
        render(1);
        expect(render(8).left).toBe(0);
        api("_AIL_resume_sample@4", HANDLE);
        const rest = Math.floor((8192 - at / 2) / 128);
        render(rest - 3);
        expect(render(1).left).toBeGreaterThan(0.1);
        render(8);
        expect(render(4).left).toBe(0);
    });

    test("resuming before the next audio block leaves the voice playing", () => {
        load(LONG, 8192);
        api("_AIL_start_sample@4", HANDLE);
        render(16);
        api("_AIL_stop_sample@4", HANDLE);
        api("_AIL_resume_sample@4", HANDLE);
        render(1);
        expect(render(8).left).toBeGreaterThan(0.1);
    });

    test("start after stop plays from the beginning", () => {
        load(LONG, 8192);
        api("_AIL_start_sample@4", HANDLE);
        render(40);
        api("_AIL_stop_sample@4", HANDLE);
        api("_AIL_start_sample@4", HANDLE);
        render(40);
        expect(render(8).left).toBeGreaterThan(0.1);
    });

    test("a mono voice reused for stereo data plays at the stereo length", () => {
        load(LONG, 8192);
        api("_AIL_start_sample@4", HANDLE);
        render(4);
        api("_AIL_stop_sample@4", HANDLE);
        load(LONG, 8192, 3);
        api("_AIL_start_sample@4", HANDLE);
        render(28);
        expect(render(1).left).toBeGreaterThan(0.1);
        render(8);
        expect(render(4).left).toBe(0);
    });

    test("a paused stream goes on where it was paused", () => {
        const decodedData = new Float32Array(8192).fill(0.25, 0, 4096).fill(0.5, 4096);
        const stream = {
            id: 2, handle: 0x800, fileData: null, decodedData, sampleRate: OUT, channels: 1, bitsPerSample: 16,
            formatTag: 1, blockAlign: 2, volume: 127, pan: 64, playbackRate: 1, playbackRateHz: OUT, loopCount: 1,
            isPlaying: false, isPaused: false, position: 0, pendingStart: false,
        } as unknown as MSSStream;
        ctx.streams.set(0x800, stream);
        const pause = (on: number) => createStreamExports(ctx)["_AIL_pause_stream@8"]!({} as never, memory, [0x800, on]);
        playStream(ctx, stream);
        render(33);
        const loud = render(1).left;
        expect(loud).toBeGreaterThan(0.3);
        pause(1);
        render(1);
        expect(render(8).left).toBe(0);
        pause(0);
        render(1);
        expect(render(1).left).toBeCloseTo(loud, 2);
    });
});
