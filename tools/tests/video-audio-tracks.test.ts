/**
 * Several audio streams of one movie at once: the shipped video-decoder.wasm behind VideoEngine,
 * on an AVI with a raw picture and PCM streams that each hold one value, so that every sample
 * says which stream it came from.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import {
    CTRL_BLOCK_BYTES, CTRL_CHANNELS, CTRL_SAMPLE_RATE, CTRL_STATE, CTRL_STOP_REQUESTED, CTRL_WRITE_CURSOR,
    STATE_PAUSED, STATE_PLAYING, STATE_STOPPED, getCtrl,
} from "../../src/audio/audio-ring-buffer";
import { VideoEngine } from "../../src/video/video-engine";

const FPS = 10, SIZE = 8;
interface Pcm { value: number; rate: number; channels: number }
const STREAMS: Pcm[] = [
    { value: 1000, rate: 8000, channels: 1 },
    { value: 2000, rate: 8000, channels: 2 },
    { value: 3000, rate: 11025, channels: 1 },
];

/** A chunk, or with `kind` a list of them. */
function riff(id: string, body: Uint8Array | Uint8Array[], kind = ""): Uint8Array {
    const parts = Array.isArray(body) ? body : [body], length = kind.length + parts.reduce((n, part) => n + part.length, 0);
    const out = new Uint8Array(8 + length + (length & 1));
    out.set(new TextEncoder().encode(id));
    new DataView(out.buffer).setUint32(4, length, true);
    out.set(new TextEncoder().encode(kind), 8);
    let at = 8 + kind.length;
    for (const part of parts) { out.set(part, at); at += part.length; }
    return out;
}
function dwords(...values: number[]): Uint8Array { return new Uint8Array(Uint32Array.from(values).buffer); }
const four = (text: string): number => new DataView(new TextEncoder().encode(text).buffer).getUint32(0, true);

function movie(frames: number): Uint8Array {
    const picture = new Uint8Array(SIZE * SIZE * 3);
    const header = (type: string, codec: number, scale: number, rate: number, length: number, sample: number): Uint8Array =>
        riff("strh", dwords(four(type), codec, 0, 0, 0, scale, rate, 0, length, 65536, 0xffffffff, sample, 0, 0));
    const lists = [riff("LIST", [
        header("vids", 0, 1, FPS, frames, 0),
        riff("strf", dwords(40, SIZE, SIZE, 1 | 24 << 16, 0, picture.length, 0, 0, 0, 0)),
    ], "strl")];
    for (const { rate, channels } of STREAMS) {
        const align = channels * 2;
        lists.push(riff("LIST", [
            header("auds", 1, align, rate * align, frames * Math.ceil(rate / FPS), align),
            riff("strf", dwords(1 | channels << 16, rate, rate * align, align | 16 << 16)),
        ], "strl"));
    }
    const chunks: Uint8Array[] = [];
    for (let frame = 0; frame < frames; frame++) {
        STREAMS.forEach(({ value, rate, channels }, i) => chunks.push(
            riff(`0${i + 1}wb`, new Uint8Array(new Int16Array(Math.ceil(rate / FPS) * channels).fill(value).buffer))));
        chunks.push(riff("00db", picture));
    }
    return riff("RIFF", [
        riff("LIST", [riff("avih", dwords(1e6 / FPS, 0, 0, 0, frames, 0, 1 + STREAMS.length, 0, SIZE, SIZE, 0, 0, 0, 0)), ...lists], "hdrl"),
        riff("LIST", chunks, "movi"),
    ], "AVI ");
}

const ORIGIN = { api: "test", name: "movie.avi" };
let engine: VideoEngine, posted: { type: string; payload: { id: number; sab: SharedArrayBuffer } }[], restore: () => void;

beforeEach(async () => {
    posted = [];
    const wasm = await Bun.file(resolve(import.meta.dir, "../../public/video-decoder.wasm")).arrayBuffer();
    const load = spyOn(globalThis, "fetch").mockImplementation((async () => new Response(wasm, { headers: { "content-type": "application/wasm" } })) as never);
    const host = self as unknown as { postMessage: unknown }, before = host.postMessage;
    host.postMessage = (message: typeof posted[number]) => { posted.push(message); };
    restore = () => { load.mockRestore(); host.postMessage = before; };
    engine = new VideoEngine();
});
afterEach(() => { engine.closeAll(); restore(); });

/** Decodes frames until the sound starts, and gives how many that took. */
function start(handle: number): number {
    for (let n = 1; ; n++) {
        if (!engine.doFrame(handle)) throw new Error("the movie ended before its sound began");
        if (engine.hasAudioPlaybackStarted(handle)) return n;
    }
}
/** The samples of a ring that were written, as the values that occur in them, and how many there are for a second of sound. */
function content(sab: SharedArrayBuffer | null): { values: number[]; seconds: number } | null {
    if (!sab) return null;
    const samples = new Int16Array(sab, CTRL_BLOCK_BYTES, getCtrl(sab, CTRL_WRITE_CURSOR) / 2);
    return { values: [...new Set(samples)], seconds: samples.length / getCtrl(sab, CTRL_CHANNELS) / getCtrl(sab, CTRL_SAMPLE_RATE) };
}

describe("the audio streams of a movie", () => {
    test("play all at once, each from its own ring and in the order asked for", async () => {
        const handle = await engine.open(movie(30), ORIGIN, [2, 0]);
        const rings = posted.filter(m => m.type === "audio_register").map(m => m.payload.sab);
        expect(rings).toEqual([engine.getAudioSab(handle, 0)!, engine.getAudioSab(handle, 1)!]);
        expect(engine.getAudioSab(handle, 2)).toBeNull();
        expect(rings.map(ring => getCtrl(ring, CTRL_SAMPLE_RATE))).toEqual([11025, 8000]);

        const frames = start(handle);
        for (const [ring, value] of [[rings[0]!, 3000], [rings[1]!, 1000]] as const) {
            const { values, seconds } = content(ring)!;
            expect(values).toEqual([value]);
            // The streams keep step with the picture, and so with each other.
            expect(seconds).toBeCloseTo(frames / FPS, 2);
            expect(getCtrl(ring, CTRL_STATE)).toBe(STATE_PLAYING);
        }
        expect(engine.getInfo(handle)).toMatchObject({ hasAudio: true, sampleRate: 11025, channels: 1 });
    });

    test("stand still and go on together, and end together", async () => {
        const handle = await engine.open(movie(30), ORIGIN, [0, 1, 2]);
        const rings = [0, 1, 2].map(track => engine.getAudioSab(handle, track)!), states = (): number[] => rings.map(ring => getCtrl(ring, CTRL_STATE));
        engine.setAudioPaused(handle, false);
        expect(states()).toEqual([STATE_STOPPED, STATE_STOPPED, STATE_STOPPED]);
        start(handle);
        engine.setAudioPaused(handle, true);
        expect(states()).toEqual([STATE_PAUSED, STATE_PAUSED, STATE_PAUSED]);
        engine.setAudioPaused(handle, false);
        expect(states()).toEqual([STATE_PLAYING, STATE_PLAYING, STATE_PLAYING]);
        engine.close(handle);
        expect(rings.map(ring => getCtrl(ring, CTRL_STOP_REQUESTED))).toEqual([1, 1, 1]);
        const ids = (type: string): number[] => posted.filter(m => m.type === type).map(m => m.payload.id);
        expect(ids("audio_unregister")).toEqual(ids("audio_register"));
    });

    test("begin again after a jump to the start", async () => {
        const handle = await engine.open(movie(30), ORIGIN, [1, 2]);
        start(handle);
        const before = content(engine.getAudioSab(handle, 1))!.seconds;
        engine.gotoFrame(handle, 0);
        for (let n = 0; n < 5; n++) engine.doFrame(handle);
        const after = content(engine.getAudioSab(handle, 1))!;
        expect(after.values).toEqual([3000]);
        expect(after.seconds - before).toBeCloseTo(5 / FPS, 2);
    });

    test("are none when none is asked for, one when nothing is said, and cannot be ones that the file lacks", async () => {
        const silent = await engine.open(movie(5), ORIGIN, []);
        expect(engine.getInfo(silent)!.hasAudio).toBe(false);
        expect(engine.doFrame(silent)).toBe(true);
        expect([engine.getAudioSab(silent), engine.drainAudio(silent), engine.getAudioClockSeconds(silent)]).toEqual([null, null, -1]);
        expect(posted).toEqual([]);

        const usual = await engine.open(movie(5), ORIGIN);
        expect(posted.map(m => m.type)).toEqual(["audio_register"]);
        engine.disableBuiltinAudio(usual);
        engine.doFrame(usual);
        expect(new Set(engine.drainAudio(usual)!).size).toBe(1);

        const sessions = engine.activeSessionCount();
        await expect(engine.open(movie(5), ORIGIN, [0, 3])).rejects.toThrow("no audio streams 0, 3");
        expect(engine.activeSessionCount()).toBe(sessions);
    });
});
