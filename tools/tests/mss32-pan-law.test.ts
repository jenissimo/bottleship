import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createMSSContext, type MSSContext } from "../../src/worker/modules/mss32/context";
import type { MSSSample } from "../../src/worker/modules/mss32/types";
import { createSampleExports } from "../../src/worker/modules/mss32/sample";
import { createSampleBufferExports } from "../../src/worker/modules/mss32/sample-buffers";
import { resetMssRingBuffers } from "../../src/worker/modules/mss32/playback-engine";
import { resetRawSampleCache } from "../../src/worker/modules/mss32/raw-sample-cache";

const OUT = 44100;
const HANDLE = 0x400;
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
    await import("../../src/audio/bottleship-audio-worklet.ts?mss32-pan-law");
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
    fill(LONG, 8192, 16000);
});

describe("Miles pan law", () => {
    // Pan, and the share of each speaker in 128ths.
    const table: Array<[number, number, number]> = [
        [0, 128, 0], [16, 128, 32], [48, 128, 96], [64, 128, 128], [80, 94, 128], [96, 62, 128], [112, 30, 128], [127, 0, 128],
    ];
    for (const [pan, l, r] of table) {
        test(`pan ${pan}`, () => {
            load(LONG, 8192);
            api("_AIL_set_sample_pan@8", HANDLE, pan);
            api("_AIL_start_sample@4", HANDLE);
            render(8);
            const out = render(4);
            const loud = Math.max(out.left, out.right);
            expect(loud).toBeGreaterThan(0.1);
            expect(Math.abs(out.left / loud - l / 128)).toBeLessThan(0.02);
            expect(Math.abs(out.right / loud - r / 128)).toBeLessThan(0.02);
        });
    }
});
