/** AIL_decompress_ASI and AIL_decompress_ADPCM: an encoded image becomes a .WAV image in a block of Miles. */
import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { probeAudio } from "@bottleship/formats/audio";
import { BufferSource } from "@bottleship/formats/unpack/source";
import { loadedMp3Decoder } from "../../src/worker/core/audio/mp3-decoder";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import type { ThunkResult } from "../../src/worker/core/thunking/thunk-dispatcher";
import { createMSSContext } from "../../src/worker/modules/mss32/context";
import { createCoreExports } from "../../src/worker/modules/mss32/core";
import { createFileIOExports } from "../../src/worker/modules/mss32/file-io";
import { createWavInfoExports } from "../../src/worker/modules/mss32/wav-info";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const file = (path: string): Uint8Array => new Uint8Array(readFileSync(new URL(path, import.meta.url)));
const wave = file("../fixtures/mss-wave-mp3/own-tone.wav"), { dataStart, dataEnd } = probeAudio(new BufferSource(wave))!;
const MP3 = wave.slice(dataStart, dataEnd), OGG = file("../fixtures/mss-wave-mp3/own-tone.ogg");
const IMAGE = 0x20000, SUFFIX = 0x800, WAV_OUT = 0x900, SIZE_OUT = 0x904, INFO = 0xA00, CALLBACK = 0x5000;
const NAME = "_AIL_decompress_ASI@24";

function setup() {
    const memory = new Uint8Array(0x200000), view = new DataView(memory.buffer), blocks = new Map<number, number>();
    Mem.bind(() => memory);
    let next = 0x100000;
    /** What the program's callback was called with, and the call that waits for its answer. */
    const told: number[][] = [];
    let waiting: ((eax: number) => number | null) | null = null;
    const ctx = createMSSContext({
        getCurrentMemory: () => memory,
        memory: {
            alloc: (bytes: number) => { const at = next; next += (bytes + 15) & ~15; blocks.set(at, bytes); return at; },
            free: (at: number) => { blocks.delete(at); },
        },
        dispatcher: { callbackManager: {
            saveSuspendedThunkContext: () => 1,
            invokeCallback: (fn: number, args: number[], _: number, resume: (eax: number) => number | null) => {
                expect(fn).toBe(CALLBACK);
                told.push(args);
                waiting = resume;
                return { callbackId: told.length };
            },
        } },
    } as never);
    const exports = { ...createWavInfoExports(ctx), ...createFileIOExports(ctx), ...createCoreExports(ctx) };
    const call = (name: string, ...args: number[]) => exports[name]!({ esp: 0x700 } as never, memory, args);
    const text = (at: number): string => new TextDecoder().decode(memory.subarray(at, memory.indexOf(0, at)));
    /** Calls the function and lets the program answer its callbacks. */
    const decompress = (image: Uint8Array, suffix: string, { wavOut = WAV_OUT, sizeOut = SIZE_OUT, answer }: {
        wavOut?: number; sizeOut?: number; answer?: (state: number, user: number) => number;
    } = {}): number => {
        memory.set(image, IMAGE);
        memory.set(new TextEncoder().encode(`${suffix}\0`), SUFFIX);
        let result = call(NAME, IMAGE, image.length, SUFFIX, wavOut, sizeOut, answer ? CALLBACK : 0) as number | null | ThunkResult;
        while (waiting) {
            const resume = waiting as (eax: number) => number | null, [state, user] = told.at(-1)! as [number, number];
            waiting = null;
            result = resume(answer!(state, user));
        }
        return result as number;
    };
    const wav = () => {
        const at = view.getUint32(WAV_OUT, true), size = 8 + view.getUint32(at + 4, true), image = memory.slice(at, at + size);
        const probe = probeAudio(new BufferSource(image))!;
        return { at, size, probe, samples: new Int16Array(image.slice(probe.dataStart, probe.dataEnd).buffer) };
    };
    return { memory, view, blocks, told, call, decompress, wav, lastError: () => text(call("_AIL_last_error@0") as number) };
}

/** Rising zero crossings per second in the middle of the sound. */
function pitch(samples: Int16Array, sampleRate: number): number {
    const part = samples.subarray(samples.length >> 2, samples.length * 3 >> 2);
    let crossings = 0;
    for (let i = 1; i < part.length; i++) if (part[i - 1]! < 0 && part[i]! >= 0) crossings++;
    return crossings * sampleRate / part.length;
}

beforeAll(async () => {
    const codec = readFileSync(new URL("../../public/mp3-decoder.wasm", import.meta.url));
    const fetchCodec = spyOn(globalThis, "fetch").mockImplementation((async () => new Response(codec)) as never);
    try {
        const { memory, call } = setup();
        memory.set(MP3, IMAGE);
        memory.set(new TextEncoder().encode(".mp3\0"), SUFFIX);
        const first = call(NAME, IMAGE, MP3.length, SUFFIX, WAV_OUT, SIZE_OUT, 0);
        if (!loadedMp3Decoder()) expect(await first).toEqual({ value: 0, reissue: true } as never);
    } finally {
        fetchCodec.mockRestore();
    }
});

describe("AIL_decompress_ASI", () => {
    test("gives an MP3 as a .WAV image and says how long it is", () => {
        const { decompress, wav, view, blocks, call } = setup();
        expect(decompress(MP3, ".mp3")).toBe(1);
        const { at, size, probe, samples } = wav();
        expect(view.getUint32(SIZE_OUT, true)).toBe(size);
        expect(blocks.get(at)).toBe(size);
        expect(probe).toMatchObject({ format: "wav", formatTag: 1, channels: 1, sampleRate: 22050, bitsPerSample: 16 });
        // MPEG 2 has 576 samples in a frame.
        expect(samples.length % 576).toBe(0);
        expect(pitch(samples, 22050)).toBeCloseTo(660, -1);
        call("_AIL_mem_free_lock@4", at);
        expect(blocks.has(at)).toBe(false);
    });

    test("gives an Ogg Vorbis file that ends where its last page says", () => {
        const { decompress, wav } = setup();
        expect(decompress(OGG, "Music\\Theme.OGG")).toBe(1);
        const { probe, samples } = wav();
        expect(probe).toMatchObject({ format: "wav", channels: 1, sampleRate: 22050 });
        expect(samples.length).toBe(Math.round(22050 * 0.3));
        expect(pitch(samples, 22050)).toBeCloseTo(440, -1);
    });

    test("does not need a place for the size, nor one for the block", () => {
        const { decompress, wav, view, blocks } = setup();
        expect(decompress(MP3, ".mp3", { sizeOut: 0 })).toBe(1);
        expect(wav().samples.length).toBeGreaterThan(0);
        blocks.clear();
        expect(decompress(MP3, ".mp3", { wavOut: 0 })).toBe(1);
        expect(view.getUint32(SIZE_OUT, true)).toBe(wav().size);
        expect(blocks.size).toBe(0);
    });

    test("fails for a type without a codec and for a file of another type, and writes nothing", () => {
        const { decompress, view, lastError } = setup();
        expect(lastError()).toBe("No error");
        expect(decompress(MP3, ".v12")).toBe(0);
        expect(lastError()).toBe("No codec found for requested input type.");
        expect(decompress(OGG, ".mp3")).toBe(0);
        expect(decompress(MP3, ".ogg")).toBe(0);
        expect([view.getUint32(WAV_OUT, true), view.getUint32(SIZE_OUT, true)]).toEqual([0, 0]);
    });

    test("tells the program's callback how far it is", () => {
        const { decompress, told, wav } = setup(), long = new Uint8Array(MP3.length * 12);
        for (let i = 0; i < 12; i++) long.set(MP3, i * MP3.length);
        expect(decompress(long, ".mp3", { answer: () => 1 })).toBe(1);
        expect(told[0]).toEqual([0, 0]);
        expect(told.at(-1)).toEqual([3, 0]);
        const progress = told.slice(1, -1);
        expect(progress.length).toBeGreaterThan(1);
        expect(progress.every(([state]) => state === 2)).toBe(true);
        expect(progress.map(([, percent]) => percent!)).toEqual(progress.map(([, percent]) => percent!).sort((a, b) => a - b));
        expect(progress.at(-1)![1]).toBe(100);
        expect(wav().samples.length).toBeGreaterThan(12 * 5000);
    });

    test("stops when the callback says so", () => {
        const { decompress, told, wav, view, lastError } = setup(), long = new Uint8Array(MP3.length * 12);
        for (let i = 0; i < 12; i++) long.set(MP3, i * MP3.length);
        expect(decompress(long, ".mp3", { answer: () => 0 })).toBe(0);
        expect(told).toEqual([[0, 0]]);
        expect(view.getUint32(WAV_OUT, true)).toBe(0);
        expect(lastError()).toBe("Decompression cancelled.");

        told.length = 0;
        expect(decompress(long, ".mp3", { answer: state => state === 2 ? 0 : 1 })).toBe(0);
        expect(told.map(([state]) => state)).toEqual([0, 2, 3]);
        expect(wav().samples.length).toBe(32 * 576);
    });
});

describe("blocks of Miles", () => {
    test("AIL_decompress_ADPCM does not need a place for the size", () => {
        const { memory, view, call, wav } = setup();
        // One block of IMA ADPCM, mono: a header of 4 bytes, then 64 samples in 32 bytes.
        [17, IMAGE, 36, 22050, 4, 1, 65, 36, IMAGE].forEach((value, i) => view.setUint32(INFO + i * 4, value, true));
        memory.fill(0x11, IMAGE + 4, IMAGE + 36);
        expect(call("_AIL_decompress_ADPCM@12", INFO, WAV_OUT, 0)).toBe(1);
        expect(wav().probe).toMatchObject({ format: "wav", formatTag: 1, channels: 1, sampleRate: 22050 });
    });

    test("AIL_mem_free_lock takes back what AIL_mem_alloc_lock gave", () => {
        const { call, blocks } = setup(), block = call("_AIL_mem_alloc_lock@4", 100) as number;
        expect(blocks.get(block)).toBe(100);
        call("_AIL_mem_free_lock@4", block);
        expect(blocks.has(block)).toBe(false);
    });
});
