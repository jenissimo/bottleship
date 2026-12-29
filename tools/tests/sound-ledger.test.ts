/**
 * The sound ledger counts what reached the mix. Every test drives the real worklet
 * processors: a Play call alone, a ring of zeros or a muted voice must not look like sound.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
    createAudioRingBuffer, setCtrl, writeRingData,
    CTRL_DATA_LENGTH, CTRL_LOOP_MODE, CTRL_PLAY_CURSOR, CTRL_RESERVED as CTRL_RESET_POSITION, CTRL_STATE, CTRL_VOLUME,
    STATE_PLAYING, STATE_STOPPED,
} from "../../src/audio/audio-ring-buffer";
import { SoundLedger, type SoundApi } from "../../src/audio/sound-ledger";

const OUT = 48000;
const BLOCK = 128;
const processors: Record<string, any> = {};
const saved = new Map<string, PropertyDescriptor | undefined>();
let now = 0;

function installGlobal(key: string, descriptor: PropertyDescriptor): void {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, ...descriptor });
}

beforeAll(async () => {
    installGlobal("AudioWorkletProcessor", { value: class { port = { postMessage() {}, onmessage: null as any }; } });
    installGlobal("registerProcessor", { value: (name: string, ctor: unknown) => { processors[name] = ctor; } });
    installGlobal("sampleRate", { value: OUT });
    installGlobal("currentTime", { get: () => now });
    await import("../../src/audio/bottleship-audio-worklet.ts?sound-ledger");
});

afterAll(() => {
    for (const [key, d] of saved) {
        if (d) Object.defineProperty(globalThis, key, d);
        else Reflect.deleteProperty(globalThis, key);
    }
});

let ledger: SoundLedger, mixer: any, master: any, nextId: number;

beforeEach(() => {
    ledger = new SoundLedger();
    mixer = new processors["bottleship-audio"]();
    master = new processors["bottleship-audio-master"]();
    for (const node of [mixer, master]) node.port.onmessage({ data: { type: "sound_ledger", sab: ledger.sab } });
    nextId = 1;
    now = 0;
});

const read = () => ledger.read({ sampleRate: OUT, state: "running" }, 1, false);
const api = (name: SoundApi) => read().apis.find(row => row.api === name)!;
const blockPair = () => [new Float32Array(BLOCK), new Float32Array(BLOCK)];
const seconds = (s: number) => Math.round(s * OUT / BLOCK);

/** Runs the graph: ring mixer, plus whatever `elements` deliver, into the master stage. */
function render(blocks: number, element?: { tap: any; signal: () => number }): void {
    for (let n = 0; n < blocks; n++) {
        now += BLOCK / OUT;
        const mix = blockPair();
        mixer.process([], [mix], {});
        if (element) {
            const input = blockPair();
            for (const channel of input) for (let i = 0; i < BLOCK; i++) channel[i] = element.signal();
            element.tap.process([input], [[new Float32Array(BLOCK)]]);
            for (let ch = 0; ch < 2; ch++) for (let i = 0; i < BLOCK; i++) mix[ch]![i]! += input[ch]![i]!;
        }
        master.process([mix], [blockPair()]);
    }
}

/** A registered 16-bit stereo ring holding a 440 Hz tone of `amplitude` for `length` seconds. */
function ring(origin: { api: SoundApi; name?: string }, amplitude: number, length = 0.5) {
    const frames = Math.round(length * OUT);
    const pcm = new Int16Array(frames * 2);
    for (let i = 0; i < frames; i++) pcm[2 * i] = pcm[2 * i + 1] = Math.round(amplitude * 32767 * Math.sin(2 * Math.PI * 440 * i / OUT));
    return register(origin, new Uint8Array(pcm.buffer), { channels: 2, sampleRate: OUT, bitsPerSample: 16 });
}

function register(origin: { api: SoundApi; name?: string }, bytes: Uint8Array, format: { channels: number; sampleRate: number; bitsPerSample: number }) {
    const sab = createAudioRingBuffer(bytes.length, format, false);
    writeRingData(sab, 0, bytes, bytes.length);
    setCtrl(sab, CTRL_DATA_LENGTH, bytes.length);
    setCtrl(sab, CTRL_LOOP_MODE, 1);
    const id = nextId++;
    mixer.port.onmessage({ data: { type: "register", id, sab, row: ledger.addSource(origin) } });
    return {
        id, sab,
        play() {
            setCtrl(sab, CTRL_PLAY_CURSOR, 0);
            setCtrl(sab, CTRL_RESET_POSITION, 1);
            setCtrl(sab, CTRL_STATE, STATE_PLAYING);
        },
    };
}

describe("ring sources", () => {
    test("a played tone is heard, timed and measured", () => {
        const tone = ring({ api: "DirectSound" }, 0.5);
        tone.play();
        render(seconds(1));
        const row = api("DirectSound");
        expect(row).toMatchObject({ sources: 1, starts: 1, heard: 1 });
        expect(row.heardMs).toBeGreaterThan(490);
        expect(row.heardMs).toBeLessThan(510);
        expect(row.peakMilli).toBeGreaterThan(495);
        expect(row.peakMilli).toBeLessThanOrEqual(501);
        expect(row.rmsMilli).toBeGreaterThan(345);
        expect(row.rmsMilli).toBeLessThan(360);
        expect(read().output).toEqual({ heardMs: row.heardMs, peakMilli: row.peakMilli, rmsMilli: row.rmsMilli });
        expect(read().measuredMs).toBe(1000);
    });

    test("a ring nobody played is a source and not a start", () => {
        ring({ api: "OpenAL" }, 0.5);
        render(10);
        expect(api("OpenAL")).toMatchObject({ sources: 1, starts: 0, heard: 0, heardMs: 0 });
    });

    test("a muted voice, zeros and a constant level start but are not heard", () => {
        const muted = ring({ api: "DirectSound", name: "muted" }, 0.5);
        setCtrl(muted.sab, CTRL_VOLUME, -10000);
        const zeros = ring({ api: "DirectSound", name: "zeros" }, 0);
        // An 8-bit wave is centred on 128, so a zero-filled buffer is full-scale negative.
        const constant = register({ api: "DirectSound", name: "constant" }, new Uint8Array(24000), { channels: 1, sampleRate: 24000, bitsPerSample: 8 });
        for (const voice of [muted, zeros, constant]) voice.play();
        render(seconds(0.2));
        expect(read().sounds.map(row => [row.name, row.starts, row.heard, row.heardMs, row.peakMilli])).toEqual([
            ["muted", 1, 0, 0, 0], ["zeros", 1, 0, 0, 0], ["constant", 1, 0, 0, 0],
        ]);
    });

    test("every replay is a start of its own, and stopping between them is not", () => {
        const tone = ring({ api: "Miles sample" }, 0.5, 0.05);
        for (let i = 0; i < 3; i++) {
            tone.play();
            render(seconds(0.1));
        }
        tone.play();
        render(1);
        tone.play(); // rewound while it still plays
        render(1);
        setCtrl(tone.sab, CTRL_STATE, STATE_STOPPED);
        render(5);
        expect(api("Miles sample")).toMatchObject({ starts: 5, heard: 5 });
    });

    test("overlapping sounds of one row share their time, and each API keeps its own level", () => {
        const loud = [ring({ api: "DirectSound" }, 0.4), ring({ api: "DirectSound" }, 0.4)];
        const quiet = ring({ api: "waveOut" }, 0.1);
        for (const voice of [...loud, quiet]) voice.play();
        render(seconds(1));
        expect(api("DirectSound").heardMs).toBeLessThan(510);
        expect(api("DirectSound")).toMatchObject({ starts: 2, heard: 2 });
        expect(Math.abs(api("DirectSound").peakMilli - 400)).toBeLessThan(3);
        expect(Math.abs(api("waveOut").peakMilli - 100)).toBeLessThan(3);
        expect(read().output.peakMilli).toBeGreaterThan(890);
    });

    test("a ring that is given to another API is counted there from then on", () => {
        const tone = ring({ api: "DirectSound" }, 0.5);
        mixer.port.onmessage({ data: { type: "ledger_row", id: tone.id, row: ledger.addSource({ api: "DirectMusic" }) } });
        tone.play();
        render(seconds(0.1));
        expect(api("DirectMusic")).toMatchObject({ starts: 1, heard: 1 });
        expect(api("DirectSound")).toMatchObject({ starts: 0, heard: 0 });
    });

    test("the numbers survive the source and stop_all", () => {
        ring({ api: "Galaxy" }, 0.5).play();
        render(seconds(0.1));
        mixer.port.onmessage({ data: { type: "stop_all" } });
        render(seconds(0.1));
        expect(api("Galaxy")).toMatchObject({ starts: 1, heard: 1 });
        expect(api("Galaxy").heardMs).toBeGreaterThan(95);
        expect(api("Galaxy").heardMs).toBeLessThan(105);
    });

    test("an armed ledger does not change one sample of the mix", () => {
        const plain = new processors["bottleship-audio"]();
        const tone = ring({ api: "DirectSound" }, 0.7);
        plain.port.onmessage({ data: { type: "register", id: tone.id, sab: tone.sab } });
        // Both mixers write the same cursors, so each gets its own turn from the start.
        const run = (node: any) => {
            tone.play();
            const out: number[] = [];
            for (let n = 0; n < 200; n++) {
                const mix = blockPair();
                node.process([], [mix], {});
                out.push(...mix[0]!, ...mix[1]!);
            }
            return out;
        };
        expect(run(mixer)).toEqual(run(plain));
    });
});

describe("decoded and streamed files", () => {
    test("a decoded file is one start however often it loops", () => {
        const data = new Float32Array(OUT / 10).map((_, i) => 0.5 * Math.sin(2 * Math.PI * 440 * i / OUT));
        mixer.port.onmessage({ data: { type: "play", id: 9, data, channels: 1, sampleRate: OUT, volume: 1, loopCount: 3, row: ledger.addSource({ api: "Miles sample", name: "sfx/jump.wav" }) } });
        render(seconds(1));
        const [row] = read().sounds;
        expect(row).toMatchObject({ api: "Miles sample", name: "sfx\\jump.wav", starts: 1, heard: 1 });
        expect(row!.heardMs).toBeGreaterThan(290);
        expect(row!.heardMs).toBeLessThan(310);
    });

    test("a media element is measured by its tap, and reaches the output row through the mix", () => {
        const origin = { api: "MCI" as const, name: "C:\\GAME\\Track01.mp3" };
        const row = ledger.addSource(origin);
        ledger.elementStarted(origin);
        const tap = new processors["bottleship-audio-tap"]({ processorOptions: { sab: ledger.sab, row } });
        let level = 0, t = 0;
        const element = { tap, signal: () => level * Math.sin(2 * Math.PI * 440 * t++ / OUT) };
        render(seconds(0.5), element); // started, still silent
        expect(api("MCI")).toMatchObject({ sources: 1, starts: 1, heard: 0, heardMs: 0 });
        level = 0.3;
        render(seconds(0.5), element);
        expect(api("MCI")).toMatchObject({ starts: 1, heard: 1 });
        expect(Math.abs(api("MCI").heardMs - 500)).toBeLessThan(4);
        expect(Math.abs(read().output.peakMilli - 300)).toBeLessThan(3);
        expect(tap.process([], [[new Float32Array(BLOCK)]])).toBe(true);
        tap.port.onmessage({ data: "close" });
        expect(tap.process([], [[new Float32Array(BLOCK)]])).toBe(false);
    });
});

describe("the page's record", () => {
    test("failures are counted per API, file and reason", () => {
        const music = { api: "MCI" as const, name: "music/01.mp3" };
        ledger.addFailure(music, "no such file");
        ledger.addFailure({ api: "MCI", name: "MUSIC\\01.MP3" }, "no such file");
        ledger.addFailure(music, "decode error");
        ledger.addFailure({ api: "ACM" }, "no such codec");
        expect(read().failures).toEqual([
            { api: "MCI", name: "music\\01.mp3", reason: "no such file", count: 2 },
            { api: "MCI", name: "music\\01.mp3", reason: "decode error", count: 1 },
            { api: "ACM", name: "", reason: "no such codec", count: 1 },
        ]);
    });

    test("a graph that never ran measured nothing", () => {
        expect(ledger.read(null, 1, false)).toMatchObject({ measuredMs: 0, contextState: "never created" });
    });

    test("names beyond the table share their API's unnamed row", () => {
        const small = new SoundLedger(3);
        const rows = ["a", "b", "c", "d", "a"].map(name => small.addSource({ api: "Miles sample", name }));
        expect(rows).toEqual([1, 2, 3, 3, 1]);
        const record = small.read(null, 1, false);
        expect(record.unlisted).toBe(2);
        expect(record.sounds.map(row => row.name)).toEqual(["a", "b"]);
        expect(record.apis).toMatchObject([{ api: "Miles sample", sources: 5 }]);
    });
});
