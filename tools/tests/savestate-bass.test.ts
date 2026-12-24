import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { buildPcmWavImage } from "@bottleship/formats/audio";
import { decodeValue, encodeValue, type SaveValue } from "../../src/worker/savestate/value-codec";
import { savestateParticipants } from "../../src/worker/savestate/participant";
import { System } from "../../src/worker/core/system";
import { Bass, BASS_FIELDS, detectAudioPayload, type BassState } from "../../src/worker/modules/bass";
import { Tapi32, TAPI32_FIELDS } from "../../src/worker/modules/tapi32";
import { Wtsapi32, WTSAPI32_FIELDS } from "../../src/worker/modules/wtsapi32";
import { Netapi32, NETAPI32_FIELDS } from "../../src/worker/modules/netapi32";
import type { ThunkImplementation } from "../../src/worker/core/thunking/thunk-dispatcher";

const BASS_ACTIVE_STOPPED = 0;
const BASS_ACTIVE_PLAYING = 1;
const BASS_SAMPLE_LOOP = 0x4;
const MEM_IMAGE = 0x4000;
const NAME = 0x100;
const INFO = 0x200;

interface Posted { type: string; payload?: Record<string, unknown> }
const posted: Posted[] = [];
const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
const system = System.getInstance();
const savedSystem = { fileSystem: system.fileSystem };

beforeAll(() => {
    savedGlobals.set("self", Object.getOwnPropertyDescriptor(globalThis, "self"));
    Object.defineProperty(globalThis, "self", {
        configurable: true, writable: true,
        value: { postMessage(msg: Posted) { posted.push(msg); } },
    });
});

afterAll(() => {
    for (const [key, descriptor] of savedGlobals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

beforeEach(() => { posted.length = 0; });
afterEach(() => Object.assign(system, savedSystem));

function wav(seconds: number, rate: number, seed: number): Uint8Array {
    const frames = Math.round(seconds * rate);
    const pcm = new Uint8Array(frames * 4);
    const v = new DataView(pcm.buffer);
    for (let i = 0; i < frames * 2; i++) v.setInt16(i * 2, ((i * seed) % 3000) - 1500, true);
    return buildPcmWavImage(pcm, 2, rate);
}

function fileSystem(files: Record<string, Uint8Array>) {
    const fs = {
        cwd: "",
        resolvePath: (path: string) => (fs.cwd ? `${fs.cwd}/${path}` : path),
        openSync: (path: string) => (path in files ? { kind: "file", path, position: 0, access: 0, source: "rom" } : null),
        open: async (path: string) => fs.openSync(path),
        getFileSize: (path: string) => files[path]?.length ?? 0,
        readSync: (h: { path: string; position: number }, n: number) => files[h.path]!.slice(h.position, h.position + n),
        read: async (h: { path: string; position: number }, n: number) => fs.readSync(h, n),
    };
    Object.assign(system, { fileSystem: fs });
    return fs;
}

class Guest {
    readonly bass = new Bass();
    readonly mem: Uint8Array;

    constructor(mem = new Uint8Array(0x40000)) {
        this.mem = mem;
        this.bass.initialize({ getCurrentMemory: () => this.mem, v86: null } as never);
    }

    async call(name: string, ...args: number[]): Promise<number> {
        return await ((this.bass.exports[name] as ThunkImplementation)({} as never, this.mem, args) as number | Promise<number>);
    }

    name(text: string): number {
        this.mem.set(new TextEncoder().encode(text + "\0"), NAME);
        return NAME;
    }
}

const MUSIC = wav(2, 22050, 37);
const CLICK = wav(0.25, 11025, 11);
const GUEST_IMAGE = wav(0.5, 44100, 5);

test("a file that is not there is reported with its name", async () => {
    fileSystem({});
    const guest = new Guest();
    await guest.call("BASS_Init", 1, 44100, 0, 0, 0);
    posted.length = 0;
    expect(await guest.call("BASS_StreamCreateFile", 0, guest.name("data\\gone.ogg"), 0, 0, 0)).toBe(0);
    expect(await guest.call("BASS_SampleLoad", 0, guest.name("data\\gone.wav"), 0, 0, 3, 0)).toBe(0);
    expect(posted).toEqual([
        { type: "audio_failure", payload: { origin: { api: "BASS", name: "data/gone.ogg" }, reason: "no such file" } },
        { type: "audio_failure", payload: { origin: { api: "BASS", name: "data/gone.wav" }, reason: "no such file" } },
    ] as never);
});

async function played(): Promise<{ guest: Guest; music: number; image: number; click: number; voice: number; once: number }> {
    fileSystem({ "data/music.wav": MUSIC, "data/click.wav": CLICK });
    const guest = new Guest();
    expect(await guest.call("BASS_Init", 1, 44100, 0, 0, 0)).toBe(1);
    guest.mem.set(GUEST_IMAGE, MEM_IMAGE);
    const music = await guest.call("BASS_StreamCreateFile", 0, guest.name("data\\music.wav"), 0, 0, 0);
    const image = await guest.call("BASS_StreamCreateFile", 1, MEM_IMAGE, 0, GUEST_IMAGE.length, 0);
    const click = await guest.call("BASS_SampleLoad", 0, guest.name("data\\click.wav"), 0, 0, 3, 0);
    expect(await guest.call("BASS_ChannelSetAttributes", music, 30000, 80, -20)).toBe(1);
    expect(await guest.call("BASS_StreamPlay", music, 0, BASS_SAMPLE_LOOP)).toBe(1);
    const voice = await guest.call("BASS_SamplePlayEx", click, 0, 22050, 60, 10, 1);
    const once = await guest.call("BASS_SamplePlay", click);
    guest.bass.handleAudioEnded(once);
    return { guest, music, image, click, voice, once };
}

const bytes = (v: unknown) => {
    const e = encodeValue(v as SaveValue);
    return JSON.stringify({ json: e.json, blobs: e.blobs.map(b => [...b]) });
};
const throughCodec = (s: BassState) => decodeValue(encodeValue(s as unknown as SaveValue)) as unknown as BassState;
const withoutClock = (s: BassState) => ({
    ...s,
    streams: s.streams.map(x => ({ ...x, playedMs: x.playedMs > 0 })),
    channels: s.channels.map(x => ({ ...x, playedMs: x.playedMs > 0 })),
});

describe("bass participant", () => {
    test("every instance field has a policy", () => {
        expect(Object.keys(new Bass()).sort()).toEqual(Object.keys(BASS_FIELDS).sort());
    });

    test("an idle module saves its counters only", () => {
        const guest = new Guest();
        const idle = guest.bass.captureSavestate();
        expect(idle).toEqual({ nextId: 0xB0000, defaultFreq: 44100, globalPaused: false, streams: [], samples: [], channels: [] });
    });

    test("file and guest-memory sounds are referenced, not copied", async () => {
        const { guest } = await played();
        const s = guest.bass.captureSavestate();
        expect(s.streams.map(x => [x.fields.source.kind, x.image])).toEqual([["file", null], ["memory", null]]);
        expect(s.samples.map(x => [x.fields.source, x.image])).toEqual([[{ kind: "file", path: "data/click.wav" }, null]]);
        guest.mem.fill(0, MEM_IMAGE, MEM_IMAGE + 64);
        const moved = guest.bass.captureSavestate();
        expect(moved.streams[1]!.image).toEqual(GUEST_IMAGE);
    });

    test("save, load into a fresh module: same state, playing sounds resume where they were, still playable", async () => {
        const { guest, music, image, voice, once } = await played();
        await Bun.sleep(30);
        const first = guest.bass.captureSavestate();
        expect(first.streams[0]!.playedMs).toBeGreaterThan(0);
        expect(first.channels.map(c => [c.fields.audioId, c.fields.isPlaying, c.fields.loop])).toEqual([[voice, true, true], [once, false, false]]);

        const mem = guest.mem.slice();
        fileSystem({ "data/music.wav": MUSIC, "data/click.wav": CLICK });
        const fresh = new Guest(mem);
        posted.length = 0;
        await fresh.bass.restoreSavestate(throughCodec(first));
        expect(bytes(withoutClock(fresh.bass.captureSavestate()))).toBe(bytes(withoutClock(first)));

        const plays = posted.filter(m => m.type === "audio_play_encoded").map(m => m.payload!);
        expect(plays.map(p => p.id)).toEqual([music, voice]);
        const resumed = plays[0]!;
        expect(resumed.loopCount).toBe(0);
        expect(resumed.volume).toBeCloseTo(0.8);
        expect(resumed.pan).toBeCloseTo(-0.2);
        expect(resumed.playbackRateHz).toBe(30000);
        expect(resumed.startOffsetMs as number).toBeGreaterThan(0);
        expect(resumed.loopRestartMs).toBe(0);
        expect(resumed.stream).toBe(true);
        expect((resumed.data as Uint8Array).length).toBe(MUSIC.length);
        expect(plays[1]!.volume).toBeCloseTo(0.6);

        expect(await fresh.call("BASS_ChannelIsActive", music)).toBe(BASS_ACTIVE_PLAYING);
        expect(await fresh.call("BASS_ChannelIsActive", voice)).toBe(BASS_ACTIVE_PLAYING);
        expect(await fresh.call("BASS_ChannelIsActive", once)).toBe(BASS_ACTIVE_STOPPED);
        expect(await fresh.call("BASS_ChannelGetPosition", music)).toBeGreaterThan(0);
        expect(await fresh.call("BASS_ChannelGetInfo", image, INFO)).toBe(1);
        expect(new DataView(fresh.mem.buffer).getUint32(INFO, true)).toBe(44100);

        expect(await fresh.call("BASS_ChannelStop", music)).toBe(1);
        expect(await fresh.call("BASS_ChannelIsActive", music)).toBe(BASS_ACTIVE_STOPPED);
        posted.length = 0;
        expect(await fresh.call("BASS_StreamPlay", image, 0, 0)).toBe(1);
        expect(posted.filter(m => m.type === "audio_play_encoded").map(m => m.payload!.startOffsetMs)).toEqual([undefined]);
        const next = await fresh.call("BASS_SamplePlay", first.samples[0]!.fields.handle);
        expect(next).toBe(first.nextId);
        const again = await fresh.call("BASS_StreamCreateFile", 0, fresh.name("DATA/MUSIC.WAV"), 0, 0, 0);
        expect(again).toBe(first.nextId + 1);
    });

    test("a finished one-shot sound is not restarted, and a load stops what the module was playing", async () => {
        const { guest, music, voice } = await played();
        const saved = guest.bass.captureSavestate();
        saved.streams[0]!.fields.loop = false;
        saved.streams[0]!.playedMs = 60_000;
        posted.length = 0;
        await guest.bass.restoreSavestate(throughCodec(saved));
        expect(posted.filter(m => m.type === "audio_stop").map(m => m.payload!.id)).toEqual([music, voice]);
        expect(posted.filter(m => m.type === "audio_play_encoded").map(m => m.payload!.id)).toEqual([voice]);
        expect(await guest.call("BASS_ChannelIsActive", music)).toBe(BASS_ACTIVE_STOPPED);
    });

    test("a changed or missing sound file fails the load by name", async () => {
        const { guest } = await played();
        const saved = throughCodec(guest.bass.captureSavestate());
        fileSystem({ "data/music.wav": MUSIC.subarray(0, 1000), "data/click.wav": CLICK });
        await expect(new Guest(guest.mem).bass.restoreSavestate(saved)).rejects.toThrow(/stream 0x[0-9a-f]+ decodes to 1000 bytes/);
        fileSystem({ "data/click.wav": CLICK });
        await expect(new Guest(guest.mem).bass.restoreSavestate(saved)).rejects.toThrow('"data/music.wav" cannot be read again');
    });

    test("a sound opened by a relative name survives a change of the current directory", async () => {
        const first = wav(1, 22050, 3);
        const second = wav(1, 22050, 4);
        expect(second.length).toBe(first.length);
        expect(second).not.toEqual(first);
        const fs = fileSystem({ "a/music.wav": first, "b/music.wav": second });
        fs.cwd = "a";
        const guest = new Guest();
        expect(await guest.call("BASS_Init", 1, 44100, 0, 0, 0)).toBe(1);
        const handle = await guest.call("BASS_StreamCreateFile", 0, guest.name("music.wav"), 0, 0, 0);
        expect(handle).not.toBe(0);
        fs.cwd = "b";
        const other = await guest.call("BASS_StreamCreateFile", 0, guest.name("music.wav"), 0, 0, 0);
        const saved = throughCodec(guest.bass.captureSavestate());
        expect(saved.streams.map(x => x.fields.source)).toEqual([{ kind: "file", path: "a/music.wav" }, { kind: "file", path: "b/music.wav" }]);

        const fresh = new Guest(guest.mem);
        await fresh.bass.restoreSavestate(saved);
        const restored = fresh.bass.captureSavestate();
        const byHandle = new Map(restored.streams.map(x => [x.fields.handle, x.fields]));
        expect(byHandle.get(handle)!.source).toEqual({ kind: "file", path: "a/music.wav" });
        expect(byHandle.get(other)!.source).toEqual({ kind: "file", path: "b/music.wav" });
        const stored = (fresh.bass as unknown as { streams: Map<number, { fileData: Uint8Array }> }).streams;
        expect(stored.get(handle)!.fileData).toEqual(detectAudioPayload(first, undefined, 44100).payload);
        expect(stored.get(other)!.fileData).toEqual(detectAudioPayload(second, undefined, 44100).payload);
    });

    test("registers as the participant that covers bass", () => {
        const remove = new Bass().registerSavestate();
        try {
            const p = savestateParticipants.all().find(x => x.id === "bass")!;
            expect(p.covers).toEqual(["bass"]);
            expect(savestateParticipants.coveredModules().has("bass")).toBe(true);
            expect(savestateParticipants.schemas().bass!.version).toBe(1);
        } finally {
            remove();
        }
        expect(savestateParticipants.coveredModules().has("bass")).toBe(false);
    });
});

describe("tapi32, wtsapi32 and netapi32 participants", () => {
    test("every instance field has a policy", () => {
        expect(Object.keys(new Tapi32()).sort()).toEqual(Object.keys(TAPI32_FIELDS).sort());
        expect(Object.keys(new Wtsapi32()).sort()).toEqual(Object.keys(WTSAPI32_FIELDS).sort());
        expect(Object.keys(new Netapi32()).sort()).toEqual(Object.keys(NETAPI32_FIELDS).sort());
    });

    test("capture → codec → restore round-trips and each covers its DLL", () => {
        const cases = [
            [new Tapi32(), new Tapi32(), { lineApp: 0x10001, nextCall: 0x30004 }, "tapi32"],
            [new Wtsapi32(), new Wtsapi32(), { allocations: [0x500010, 0x500100] }, "wtsapi32"],
            [new Netapi32(), new Netapi32(), { allocated: [0x600020] }, "netapi32"],
        ] as const;
        for (const [a, b, state, id] of cases) {
            (a as { restoreSavestate(s: unknown): void }).restoreSavestate(state);
            const saved = (a as { captureSavestate(): unknown }).captureSavestate();
            expect(saved).toEqual(state);
            (b as { restoreSavestate(s: unknown): void }).restoreSavestate(decodeValue(encodeValue(saved as SaveValue)));
            expect((b as { captureSavestate(): unknown }).captureSavestate()).toEqual(state);
            const remove = (b as { registerSavestate(): () => void }).registerSavestate();
            try {
                expect(savestateParticipants.coveredModules().has(id)).toBe(true);
            } finally {
                remove();
            }
        }
    });
});
