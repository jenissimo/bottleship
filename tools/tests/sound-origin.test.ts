/** Every sound and every failed sound reaches the page with the API and the file it belongs to. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AudioEngine } from "../../src/audio/audio-engine";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { WinMM } from "../../src/worker/modules/winmm";

const root = join(import.meta.dir, "..", "..");
/** host-audio.ts posts them, the page receives them, SessionWorker replays them for a new page. */
const OWNERS = new Set(["src/worker/core/audio/host-audio.ts", "src/app/App.tsx", "src/app/session-worker.ts"]);
const RAW_POST = /["'`]audio_(?:register|play_encoded|play|origin|failure)["'`]/;

function rawPosts(files: Iterable<[string, string]>): string[] {
    const found: string[] = [];
    for (const [file, text] of files) {
        if (OWNERS.has(file)) continue;
        text.split("\n").forEach((line, i) => { if (RAW_POST.test(line)) found.push(`${file}:${i + 1}`); });
    }
    return found;
}

describe("sound posts go through host-audio.ts", () => {
    test("no module posts sound by itself", () => {
        const files = [...new Bun.Glob("src/**/*.{ts,tsx}").scanSync({ cwd: root })].map(f => f.replaceAll("\\", "/"));
        expect(files.length).toBeGreaterThan(300);
        expect(rawPosts(files.map(file => [file, readFileSync(join(root, file), "utf8")]))).toEqual([]);
    }, 60_000); // reads every source file, which can take a while from a cold disk

    test("the scan sees a module that does", () => {
        expect(rawPosts([
            ["src/worker/modules/new-api.ts", 'const a = 1;\nself.postMessage({ type: "audio_register", payload: { id, sab } });'],
            ["src/worker/modules/other.ts", "self.postMessage({ type: 'audio_play_encoded' });\nself.postMessage({ type: 'audio_stop' });"],
        ])).toEqual(["src/worker/modules/new-api.ts:2", "src/worker/modules/other.ts:1"]);
    });
});

describe("the engine keeps the origin of what it plays", () => {
    const music = { api: "MCI" as const, name: "music\\01.mp3" };
    const bytes = (n: number) => new Uint8Array(64).fill(n);
    type Sent = { type: string; id?: number; row?: number };
    let sent: Sent[], engine: AudioEngine, decode: () => Promise<unknown>, elementFails: boolean, taps: { row: number; closed: boolean }[];
    const saved = new Map<string, PropertyDescriptor | undefined>();
    const api = (name: string) => engine.readSoundLedger()!.apis.find(row => row.api === name);

    function install(key: string, value: unknown): void {
        saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
        Object.defineProperty(globalThis, key, { value, configurable: true });
    }

    beforeEach(() => {
        sent = []; taps = []; elementFails = false;
        decode = async () => ({ numberOfChannels: 1, length: 4, sampleRate: 48000, getChannelData: () => new Float32Array(4).fill(0.5) });
        const node = { gain: { value: 0 }, pan: { value: 0 }, connect(next: unknown) { return next; }, disconnect() {} };
        const context = {
            state: "running", sampleRate: 48000, async resume() {}, decodeAudioData: () => decode(),
            createMediaElementSource: () => node, createGain: () => node, createStereoPanner: () => node,
        };
        install("Audio", function () {
            return Object.assign(new EventTarget(), {
                paused: true, pause() { this.paused = true; },
                async play() {
                    if (elementFails) throw new Error("media error 4");
                    this.paused = false;
                },
            });
        });
        install("AudioWorkletNode", function (_: unknown, __: string, options: { processorOptions: { row: number } }) {
            const tap = { row: options.processorOptions.row, closed: false };
            taps.push(tap);
            return { connect() {}, disconnect() {}, port: { postMessage() { tap.closed = true; } } };
        });
        engine = new AudioEngine();
        Object.assign(engine, {
            context, masterGain: node, ensureContext: () => context, ensureReady: async () => {},
            node: { port: { postMessage: (message: Sent) => sent.push(message) } },
        });
    });
    afterEach(() => {
        engine.stopAll();
        for (const [key, d] of saved) {
            if (d) Object.defineProperty(globalThis, key, d);
            else Reflect.deleteProperty(globalThis, key);
        }
        saved.clear();
    });

    test("a decoded file plays into its own row", async () => {
        engine.startSoundLedger();
        await engine.playEncoded({ id: 1, data: bytes(1), volume: 1, mimeType: "audio/wav", origin: music });
        expect(sent.find(message => message.type === "play")!.row).toBeGreaterThan(0);
        expect(api("MCI")).toMatchObject({ sources: 1 });
        expect(api("unknown")).toBeUndefined();
    });

    test("a file that does not decode fails under its name, and is no source", async () => {
        engine.startSoundLedger();
        decode = () => Promise.reject(new Error("Unable to decode audio data"));
        await engine.playEncoded({ id: 1, data: bytes(2), volume: 1, mimeType: "audio/wav", origin: music });
        expect(engine.readSoundLedger()!.failures).toEqual([{ ...music, reason: "Unable to decode audio data", count: 1 }]);
        expect(engine.readSoundLedger()!.apis).toEqual([]);
    });

    test("a streamed file is a start only when its element plays, and its tap goes with it", async () => {
        engine.startSoundLedger();
        elementFails = true;
        await engine.playEncoded({ id: 1, data: bytes(3), volume: 1, stream: true, origin: music });
        expect(engine.readSoundLedger()!.failures).toEqual([{ ...music, reason: "media error 4", count: 1 }]);
        expect(api("MCI")).toMatchObject({ sources: 1, starts: 0 });
        elementFails = false;
        await engine.playEncoded({ id: 2, data: bytes(3), volume: 1, stream: true, origin: music });
        expect(api("MCI")).toMatchObject({ sources: 2, starts: 1 });
        expect(taps.at(-1)!.closed).toBe(false);
        engine.stop(2);
        expect(taps.map(tap => tap.closed)).toEqual([true, true]);
    });

    test("without a ledger nothing is measured; one armed later picks up what already plays", async () => {
        await engine.playEncoded({ id: 1, data: bytes(3), volume: 1, stream: true, origin: music });
        await engine.registerBuffer(2, new SharedArrayBuffer(8), { api: "DirectSound" });
        engine.noteSoundFailure(music, "ignored");
        expect(taps).toEqual([]);
        expect(engine.readSoundLedger()).toBeNull();
        expect(sent.pop()).toMatchObject({ type: "register", id: 2, row: undefined });
        sent.length = 0;
        engine.startSoundLedger();
        expect(taps).toHaveLength(1);
        expect(sent.map(message => message.type)).toEqual(["ledger_row", "ledger_row", "sound_ledger"]);
        engine.stopSoundLedger();
        expect(taps[0]!.closed).toBe(true);
        expect(sent.at(-1)).toMatchObject({ type: "sound_ledger", sab: null });
    });
});

test("PlaySound with a file name plays nothing yet, and says so", () => {
    const scope = globalThis as { postMessage?: unknown }, savedPost = scope.postMessage;
    const sent: unknown[] = [];
    scope.postMessage = (message: unknown) => sent.push(message);
    try {
        const winmm = new WinMM();
        winmm.initialize({} as never);
        const mem = new Uint8Array(0x1000);
        Mem.bind(() => mem);
        mem.set(new TextEncoder().encode("ding.wav\0"), 0x100);
        const SND_FILENAME = 0x20000, SND_ASYNC = 1;
        expect((winmm.exports.PlaySoundA as (c: unknown, m: Uint8Array, a: number[]) => number)({ esp: 0 }, mem, [0x100, 0, SND_FILENAME | SND_ASYNC])).toBe(1);
        expect(sent).toEqual([{ type: "audio_failure", payload: { origin: { api: "PlaySound", name: "ding.wav" }, reason: "playing a file or an alias is not supported" } }]);
    } finally {
        scope.postMessage = savedPost;
    }
});
