import { describe, expect, test } from "bun:test";
import "../../src/worker/core/system";
import { F_INSTRUMENT_DRUMS, type DlsCollection, type DlsInstrument } from "../../packages/formats/src/dmusic/dls";
import type { SmfSong } from "../../src/worker/core/audio/smf-events";
import { FilterGraphObject } from "../../src/worker/modules/quartz/com-objects";
import { renderMidiWave } from "../../src/worker/modules/quartz/midi-wave";
import { Quartz } from "../../src/worker/modules/quartz";
import { videoEngine } from "../../src/video/video-engine";
import { FilterState } from "../../src/worker/modules/quartz/constants";

function sine(): Uint8Array {
    const pcm = new Int16Array(2000);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.sin((2 * Math.PI * i) / 50) * 20000);
    return new Uint8Array(pcm.buffer);
}

function instrument(program: number, bank: number, name: string): DlsInstrument {
    return {
        bank, program, name, articulation: [],
        regions: [{ keyLow: 0, keyHigh: 127, velocityLow: 0, velocityHigh: 127, options: 0, keyGroup: 0, sample: null, waveIndex: 0, articulation: [] }],
    };
}

function gmBank(): DlsCollection {
    return {
        identity: { objectId: "", name: "GM", versionMS: 0, versionLS: 0, hasVersion: false },
        instruments: [instrument(0, 0, "Piano"), instrument(0, F_INSTRUMENT_DRUMS, "Kit")],
        waves: [{ formatTag: 1, channels: 1, sampleRate: 22050, bitsPerSample: 16, data: sine(),
            sample: { unityNote: 60, fineTune: 0, attenuation: 0, options: 0, loop: { type: 0, start: 0, length: 2000 } } }],
    };
}

function sparseSong(lengthMs: number): SmfSong {
    return { events: [{ ms: 0, message: 0x90 | (60 << 8) | (100 << 16), sysex: null }], lengthMs, tracks: 1, ticksPerQuarter: 480, framesPerSecond: 0, tempos: [{ tick: 0, ms: 0, usPerQuarter: 500000 }] };
}

describe("rendering a MIDI file to WAVE for the DirectShow graph", () => {
    test("a sparse track renders to the expected frame count with audible samples", async () => {
        const song = sparseSong(600);
        const wave = await renderMidiWave(song, { bank: gmBank() });
        expect(wave).not.toBeNull();
        const { bytes, sampleRate } = wave!;
        const frames = Math.ceil(song.lengthMs * sampleRate / 1000);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        expect(view.getUint32(40, true)).toBe(frames * 4);
        expect(bytes.length).toBe(44 + frames * 4);
        let peak = 0;
        for (let o = 44; o < bytes.length; o += 2) peak = Math.max(peak, Math.abs(view.getInt16(o, true)));
        expect(peak).toBeGreaterThan(0);
    });

    test("cancelling during the long tail stops rendering instead of finishing the track", async () => {
        const song = sparseSong(5000);
        let checks = 0;
        const fullTurns = Math.ceil(5000 * 32000 / 1000 / 32768);
        const result = await renderMidiWave(song, { bank: gmBank(), cancelled: () => ++checks > 3 });
        expect(result).toBeNull();
        expect(checks).toBeLessThan(fullTurns);
    });

    test("a request cancelled before the bank is used renders nothing", async () => {
        expect(await renderMidiWave(sparseSong(600), { bank: gmBank(), cancelled: () => true })).toBeNull();
    });

    test("the final tail yields to the scheduler between chunks", async () => {
        let turns = 0;
        const timer = setInterval(() => { turns++; }, 0);
        try {
            expect(await renderMidiWave(sparseSong(3000), { bank: gmBank() })).not.toBeNull();
        } finally {
            clearInterval(timer);
        }
        expect(turns).toBeGreaterThan(0);
    });
});

describe("IGraphBuilder::RenderFile completions", () => {
    function setup() {
        const quartz = new Quartz();
        (quartz as unknown as { registerGraphBuilderExports(): void }).registerGraphBuilderExports();
        const fg = new FilterGraphObject(0);
        const internals = quartz as unknown as Record<string, unknown>;
        let release: (bytes: Uint8Array | null) => void = () => undefined;
        internals.getFilterGraph = () => fg;
        internals.readWideString = () => "slow.wav";
        internals.readVfsFile = () => new Promise<Uint8Array | null>(resolve => { release = resolve; });
        return { quartz, fg, release: (bytes: Uint8Array | null) => release(bytes) };
    }

    function wav(): Uint8Array {
        const bytes = new Uint8Array(44 + 8);
        const view = new DataView(bytes.buffer);
        new TextEncoder().encodeInto("RIFF", bytes.subarray(0, 4));
        view.setUint32(4, bytes.length - 8, true);
        new TextEncoder().encodeInto("WAVEfmt ", bytes.subarray(8, 16));
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, 1, true);
        view.setUint32(24, 22050, true);
        view.setUint32(28, 44100, true);
        view.setUint16(32, 2, true);
        view.setUint16(34, 16, true);
        new TextEncoder().encodeInto("data", bytes.subarray(36, 40));
        view.setUint32(40, 8, true);
        return bytes;
    }

    test("a slow read finishing after a newer render does not replace the newer audio or its MIDI flag", async () => {
        const { quartz, fg, release } = setup();
        const pending = quartz.exports["IGraphBuilder_RenderFile"]({} as never, new Uint8Array(64), [0x10, 0x20, 0]) as Promise<number>;
        const newer = fg.resetForRender();
        const midiWave = new Uint8Array(64).fill(7);
        fg.prepareAudio(midiWave, "audio/wav", 32000, 1);
        const source = new Uint8Array([1, 2, 3]);
        fg.midiSource = source;
        expect(fg.stillRendering(newer)).toBe(true);
        release(wav());
        await pending;
        expect(fg.audioBytes).toBe(midiWave);
        expect(fg.midiSource).toBe(source);
        expect(fg.audioSampleRate).toBe(32000);
    });
    test("final release closes a video handle returned after graph destruction", async () => {
        const quartz = new Quartz();
        const api = quartz as any;
        api.registerGraphBuilderExports();
        const fg = new FilterGraphObject(0);
        api.getFilterGraph = () => fg;
        api.readWideString = () => "pending.webm";
        api.readVfsFile = async () => new Uint8Array(32).fill(0x5a);
        const engine = videoEngine as any;
        const { ensureLoaded, open, close, getInfo } = engine;
        const pending = Promise.withResolvers<number>();
        const started = Promise.withResolvers<void>();
        const closed: number[] = [];
        engine.ensureLoaded = async () => {};
        engine.open = () => { started.resolve(); return pending.promise; };
        engine.close = (handle: number) => closed.push(handle);
        engine.getInfo = () => ({ width: 16, height: 16, fps: 30, frameCount: 1 });
        try {
            const render = quartz.exports["IGraphBuilder_RenderFile"]({} as never, new Uint8Array(64), [16, 16, 0]);
            await started.promise;
            expect(fg.release()).toBe(0);
            pending.resolve(42);
            expect(await render).toBe(0x80004005);
            expect(closed).toEqual([42]);
            expect(fg.engineHandle).toBe(0);
        } finally {
            Object.assign(engine, { ensureLoaded, open, close, getInfo });
        }
    });

    test("an older video open rejecting after a newer render succeeded leaves the newer graph untouched", async () => {
        const quartz = new Quartz();
        (quartz as unknown as { registerGraphBuilderExports(): void }).registerGraphBuilderExports();
        const fg = new FilterGraphObject(0);
        const internals = quartz as unknown as Record<string, unknown>;
        const paths = new Map<number, string>([[0x10, "old.webm"], [0x20, "new.wav"]]);
        internals.getFilterGraph = () => fg;
        internals.readWideString = (_mem: Uint8Array, ptr: number) => paths.get(ptr) ?? "";
        internals.readVfsFile = async (path: string) => (path.endsWith(".wav") ? wav() : new Uint8Array(32).fill(0x5a));
        let rejectOpen: (reason: Error) => void = () => undefined;
        const engine = videoEngine as unknown as Record<string, unknown>;
        const savedLoaded = engine.ensureLoaded;
        const savedOpen = engine.open;
        engine.ensureLoaded = async () => undefined;
        engine.open = () => new Promise<number>((_resolve, reject) => { rejectOpen = reject; });
        try {
            const renderFile = quartz.exports["IGraphBuilder_RenderFile"];
            const older = renderFile({} as never, new Uint8Array(64), [0x10, 0x10, 0]) as Promise<number>;
            await new Promise(resolve => setTimeout(resolve, 0));
            const newer = await (renderFile({} as never, new Uint8Array(64), [0x10, 0x20, 0]) as Promise<number>);
            expect(newer).toBe(0);
            const audio = fg.audioBytes;
            expect(audio).not.toBeNull();
            let waiterDone = false;
            const waiter = fg.waitForCompletion(null).then(done => { waiterDone = done; });
            rejectOpen(new Error("webm open failed"));
            expect(await older).toBe(0x80004005);
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(fg.state).not.toBe(FilterState.COMPLETED);
            expect(fg.dequeueEvent()).toBeNull();
            expect(waiterDone).toBe(false);
            expect(fg.audioBytes).toBe(audio);
            fg.markCompleted();
            await waiter;
            expect(waiterDone).toBe(true);
        } finally {
            engine.ensureLoaded = savedLoaded;
            engine.open = savedOpen;
        }
    });
});
