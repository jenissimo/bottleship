/**
 * Ring sources with a gain matrix or a filter (src/audio/source-shape.ts), through the real mixer.
 *
 * They take another way to the speakers than a source with volume and pan alone. The first test gives both ways the same
 * work and compares what they add to the mix, to the signal statistics and to the sound ledger.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
    createAudioRingBuffer, createStatsSab, setCtrl, setRingFilter, setRingMatrix, setCtrlFloat, CTRL_3D_FLAGS, CTRL_3D_POS_X, CTRL_3D_POS_Z,
    CTRL_BLOCK_BYTES, CTRL_DATA_LENGTH, CTRL_FLAGS, CTRL_FREQUENCY, CTRL_LOOP_MODE, CTRL_PAN, CTRL_STATE, CTRL_VOLUME, CTRL_WRITE_CURSOR,
    FILTER_BAND_PASS, FILTER_HIGH_PASS, FILTER_LOW_PASS, FILTER_NOTCH, FLAG3D_HAS_3D, FLAG_CIRCULAR, FLAG_STREAMING, STATE_PAUSED, STATE_PLAYING,
    createListenerSab,
} from "../../src/audio/audio-ring-buffer";

const RATE = 48000, BLOCK = 128;

let Processor: any;
const saved = new Map<string, PropertyDescriptor | undefined>();
function installGlobal(key: string, value: unknown): void {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

beforeAll(async () => {
    installGlobal("AudioWorkletProcessor", class { port = { postMessage(_m: unknown) {}, onmessage: null as any }; });
    installGlobal("registerProcessor", (name: string, ctor: unknown) => { if (name === "bottleship-audio") Processor = ctor; });
    installGlobal("sampleRate", RATE);
    installGlobal("currentTime", 0);
    await import("../../src/audio/bottleship-audio-worklet.ts?source-shape");
});

afterAll(() => {
    for (const [key, d] of saved) {
        if (d) Object.defineProperty(globalThis, key, d);
        else Reflect.deleteProperty(globalThis, key);
    }
});

/** A looping float source; `frame(i)` gives the samples of frame i, one for each channel. */
function source(channels: number, frames: number, frame: (i: number) => number[], rate = RATE): SharedArrayBuffer {
    const sab = createAudioRingBuffer(frames * channels * 4, { channels, sampleRate: rate, bitsPerSample: 32 }, true);
    const data = new Float32Array(sab, CTRL_BLOCK_BYTES);
    for (let i = 0; i < frames; i++) data.set(frame(i), i * channels);
    setCtrl(sab, CTRL_DATA_LENGTH, frames * channels * 4);
    setCtrl(sab, CTRL_LOOP_MODE, -1);
    setCtrl(sab, CTRL_STATE, STATE_PLAYING);
    return sab;
}

function mixer(sabs: SharedArrayBuffer[], channels = 2) {
    const proc = new Processor(), stats = createStatsSab(), ledger = new SharedArrayBuffer(8 * 4096);
    proc.port.onmessage({ data: { type: "register_stats", sab: stats } });
    proc.port.onmessage({ data: { type: "register_listener", sab: createListenerSab() } });
    proc.port.onmessage({ data: { type: "sound_ledger", sab: ledger } });
    sabs.forEach((sab, i) => proc.port.onmessage({ data: { type: "register", id: i + 1, sab, row: i + 1 } }));
    return {
        stats: () => Array.from(new Int32Array(stats)), ledger: () => Array.from(new Float64Array(ledger)),
        render(blocks: number): number[][] {
            const all = Array.from({ length: channels }, () => [] as number[]);
            for (let b = 0; b < blocks; b++) {
                const out = Array.from({ length: channels }, () => new Float32Array(BLOCK));
                proc.process([], [out], {});
                out.forEach((samples, c) => all[c]!.push(...samples));
            }
            return all;
        },
    };
}

const constant = (...samples: number[]) => source(samples.length, 1000, () => samples);
const noise = (seed: number) => { let s = seed; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 - 0.5; }; };

describe("a matrix", () => {
    test("that says the same as volume and pan gives the same mix, statistics and ledger", () => {
        for (const [channels, rate, exact] of [[1, RATE, true], [2, RATE, true], [2, 44100, false], [1, 22050, false], [2, 96000, true]] as const) {
            const make = () => {
                const next = noise(7);
                return source(channels, 5000, () => Array.from({ length: channels }, next), rate);
            };
            const plain = make(), shaped = make();
            // All on the left: gains that a float says exactly.
            setCtrl(plain, CTRL_PAN, -10000);
            setRingMatrix(shaped, channels === 1 ? [1, 0] : [1, 0, 0, 0]);
            const a = mixer([plain]), b = mixer([shaped]);
            const compare = () => {
                const x = a.render(50), y = b.render(50);
                for (let c = 0; c < 2; c++) {
                    if (exact) expect(y[c]).toEqual(x[c]!);
                    else expect(Math.max(...y[c]!.map((v, i) => Math.abs(v - x[c]![i]!)))).toBeLessThan(1e-7);
                }
                if (!exact) return;
                expect(b.stats()).toEqual(a.stats());
                expect(b.ledger()).toEqual(a.ledger());
            };
            compare();
            expect(a.ledger().some(v => v !== 0)).toBe(true);
            // Volume and pan count on top of a matrix in the same way.
            setCtrl(plain, CTRL_PAN, 700);
            for (const sab of [plain, shaped]) setCtrl(sab, CTRL_VOLUME, -900);
            setRingMatrix(shaped, channels === 1 ? [1, 1] : [1, 0, 0, 1]);
            setCtrl(shaped, CTRL_PAN, 700);
            a.render(1);
            b.render(1); // the gains move here
            const x = a.render(50), y = b.render(50);
            for (let c = 0; c < 2; c++) expect(Math.max(...y[c]!.map((v, i) => Math.abs(v - x[c]![i]!)))).toBeLessThan(exact ? 1e-12 : 1e-7);
        }
    });

    test("brings every source channel to every speaker with its own gain", () => {
        const sab = constant(1, 10, 100, 1000);
        setRingMatrix(sab, [0.5, 0.25, 0.125, 0.5, 1, 0, 0, 1]);
        const [left, right] = mixer([sab]).render(2);
        expect(new Set(left)).toEqual(new Set([0.5 + 1.25 + 100]));
        expect(new Set(right)).toEqual(new Set([0.25 + 5 + 1000]));
        const mono = constant(1);
        setRingMatrix(mono, [0.75, 0.125]);
        expect(mixer([mono]).render(1).map(c => c[0]!)).toEqual([0.75, 0.125]);
        // One speaker hears both halves.
        expect(mixer([sab], 1).render(1)[0]![0]).toBe((101.75 + 1005.25) / 2);
    });

    test("moves to new gains over one block, and starts with its own", () => {
        const sab = constant(1, 0);
        setRingMatrix(sab, [0, 0.5]);
        const m = mixer([sab]);
        expect(new Set(m.render(1)[1])).toEqual(new Set([0.5]));
        setRingMatrix(sab, [1, 0.5]);
        const [left, right] = m.render(2);
        expect(left!.slice(0, BLOCK)).toEqual(Array.from({ length: BLOCK }, (_, i) => (i + 1) / BLOCK));
        expect(new Set(left!.slice(BLOCK))).toEqual(new Set([1]));
        expect(new Set(right)).toEqual(new Set([0.5]));
        setCtrl(sab, CTRL_STATE, STATE_PAUSED);
        setRingMatrix(sab, [0.25, 0.25]);
        m.render(1);
        setCtrl(sab, CTRL_STATE, STATE_PLAYING);
        expect(new Set(m.render(1)[0])).toEqual(new Set([0.25]));
        setRingMatrix(sab, null);
        expect(m.render(1).map(c => [...new Set(c)])).toEqual([[1], [0]]);
    });

    test("a place in space counts on top of it", () => {
        const at = (matrix: boolean) => {
            const sab = constant(1);
            setCtrl(sab, CTRL_3D_FLAGS, FLAG3D_HAS_3D);
            setCtrlFloat(sab, CTRL_3D_POS_X, 3);
            setCtrlFloat(sab, CTRL_3D_POS_Z, 1);
            if (matrix) setRingMatrix(sab, [0.5, 0.25]);
            return mixer([sab]).render(1).map(c => c[5]!);
        };
        const [left, right] = at(false);
        expect(left).not.toBe(right);
        expect(at(true)).toEqual([left! / 2, right! / 4]);
    });

    test("a stream that runs dry fades out on every channel", () => {
        const sab = constant(0, 0, 1);
        setCtrl(sab, CTRL_FLAGS, FLAG_CIRCULAR | FLAG_STREAMING);
        setCtrl(sab, CTRL_LOOP_MODE, 1);
        setCtrl(sab, CTRL_WRITE_CURSOR, 30 * 12);
        setRingMatrix(sab, [0, 0, 0, 0, 1, 1]);
        const left = mixer([sab]).render(1)[0]!;
        expect(left.slice(0, 30)).toEqual(Array(30).fill(1));
        expect(left.slice(30, 94)).toEqual(Array.from({ length: 64 }, (_, i) => 1 - (i + 1) / 64));
        expect(left.slice(94).every(v => v === 0)).toBe(true);
    });
});

describe("a filter", () => {
    /** |H| of the state variable filter at `hertz`, from its transfer function: D = 1 + (F^2 + Fd - 2) z^-1 + (1 - Fd) z^-2. */
    function response(type: number, f: number, d: number, hertz: number): number {
        const w = 2 * Math.PI * hertz / RATE;
        const at = (a: number, b: number, c: number) => Math.hypot(a + b * Math.cos(w) + c * Math.cos(2 * w), b * Math.sin(w) + c * Math.sin(2 * w));
        const numerator = type === FILTER_LOW_PASS ? f * f : type === FILTER_BAND_PASS ? at(f, -f, 0) : type === FILTER_HIGH_PASS ? at(1, -2, 1) : at(1, f * f - 2, 1);
        return numerator / at(1, f * f + f * d - 2, 1 - f * d);
    }

    test("lets through what its type says, at the rate of the mixer, whatever the rate of the source", () => {
        const f = 2 * Math.sin(Math.PI * 1500 / RATE), d = 0.8;
        for (const type of [FILTER_LOW_PASS, FILTER_BAND_PASS, FILTER_HIGH_PASS, FILTER_NOTCH]) {
            for (const [hertz, rate] of [[200, 48000], [1500, 48000], [6000, 48000], [1500, 96000]] as const) {
                const frames = rate / 100, sab = source(1, frames, i => [Math.sin(2 * Math.PI * hertz * i / rate) / 4], rate);
                setRingFilter(sab, { type, frequency: f, damping: d, rate: RATE });
                const [left, right] = mixer([sab]).render(150);
                const tail = left!.slice(-4800);
                let re = 0, im = 0;
                tail.forEach((v, i) => { re += v * Math.cos(2 * Math.PI * hertz * i / RATE); im += v * Math.sin(2 * Math.PI * hertz * i / RATE); });
                expect(Math.hypot(re, im) / 2400 * 4).toBeCloseTo(response(type, f, d, hertz), 4);
                expect(right).toEqual(left!);
            }
        }
    });

    test("keeps the channels apart, works before a matrix, and stops when it is taken away", () => {
        const make = () => source(2, 480, i => [Math.sin(2 * Math.PI * 100 * i / RATE), Math.sin(2 * Math.PI * 9000 * i / RATE)].map(v => v / 4));
        const low = { type: FILTER_LOW_PASS, frequency: 2 * Math.sin(Math.PI * 800 / RATE), damping: 1, rate: RATE };
        const sab = make(), m = mixer([sab]);
        setRingFilter(sab, low);
        const loudest = (samples: number[]) => Math.max(...samples.slice(-480).map(Math.abs));
        const [left, right] = m.render(60);
        expect(loudest(left!)).toBeGreaterThan(0.24);
        expect(loudest(right!)).toBeLessThan(0.005);
        setRingMatrix(sab, [0, 1, 1, 0]);
        const [swappedLeft, swappedRight] = m.render(60);
        expect(loudest(swappedLeft!)).toBeLessThan(0.005);
        expect(loudest(swappedRight!)).toBeGreaterThan(0.24);
        setRingFilter(sab, null);
        setRingMatrix(sab, null);
        const plain = mixer([make()]);
        plain.render(120);
        expect(m.render(4)).toEqual(plain.render(4));
    });

    test("keeps its cutoff when it is given for another rate, and stays quiet outside of its ranges", () => {
        const make = () => source(1, 480, i => [Math.sin(2 * Math.PI * 1000 * i / RATE) / 4]);
        const loudest = (filter: Parameters<typeof setRingFilter>[1]) => {
            const sab = make();
            setRingFilter(sab, filter);
            return Math.max(...mixer([sab]).render(150)[0]!.slice(-480));
        };
        const at = (rate: number) => loudest({ type: FILTER_LOW_PASS, frequency: 2 * Math.sin(Math.PI * 700 / rate), damping: 1, rate });
        expect(at(22050)).toBeCloseTo(at(RATE), 5);
        for (const [frequency, damping] of [[2, 1], [0.5, -1], [-1, 1], [0.9, 7]] as const) expect(loudest({ type: FILTER_LOW_PASS, frequency, damping, rate: RATE })).toBeLessThan(5);
        // The widest low pass still turns the phase at 192 kHz, and must not run away.
        expect(loudest({ type: FILTER_LOW_PASS, frequency: 1, damping: 1, rate: 192000 })).toBeLessThan(0.5);
    });

    test("a source at another pitch is filtered after the change of pitch", () => {
        const sab = source(1, 480, i => [Math.sin(2 * Math.PI * 1000 * i / RATE) / 4]);
        setCtrl(sab, CTRL_FREQUENCY, RATE * 4);
        const f = 2 * Math.sin(Math.PI * 1500 / RATE);
        setRingFilter(sab, { type: FILTER_LOW_PASS, frequency: f, damping: 1, rate: RATE });
        const tail = mixer([sab]).render(60)[0]!.slice(-480);
        expect(Math.max(...tail) * 4).toBeCloseTo(response(FILTER_LOW_PASS, f, 1, 4000), 2);
    });
});