import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { CTRL_PAN, CTRL_VOLUME, createAudioRingBuffer, getCtrl } from "../../src/audio/audio-ring-buffer";
import { videoEngine } from "../../src/video/video-engine";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { BOO, BINK_HEADER_BYTES, BINK_OPEN_FILE_OFFSET, BINK_OPEN_NO_FRAME_BUFFERS, BINK_OPEN_SOUND_TRACK, readBinkOpenOptions } from "../../src/worker/modules/bink-header";
import { binkPanCentibels, binkVolumeCentibels } from "../../src/worker/modules/bink-sound";
import { BFB, BinkPlane, planeOffset } from "../../src/worker/modules/bink-frame-buffers";
import { BINK_LAYOUT_V1, BINK_LAYOUT_V19 } from "../../src/worker/modules/bink-struct";
import { BinkW32 } from "../../src/worker/modules/binkw32";

const NAME = 0x20, OPTIONS = 0x80, TRACKS = 0xc0, BINK = 0x1000, ERROR = 0x3000, OWN = 0x4000, REGISTERED = 0x3800, FILE_HANDLE = 0x44;
const FRAME_RATE = 0x1000, IO_SIZE = 0x01000000, IO_PROCESSOR = 0x02000000, FROM_HANDLE = 0x00800000;
const undo: (() => void)[] = [];
afterEach(() => { for (const u of undo.splice(0)) u(); });

/** 12 frames of 64x48 at 30 per second, with `body` bytes behind the header; the audio tracks begin them, each with its number in what it says. */
function stream(body: number, trackIds: number[] = []): Uint8Array {
    const bytes = new Uint8Array(BINK_HEADER_BYTES + body).fill(0xee, BINK_HEADER_BYTES), view = new DataView(bytes.buffer);
    bytes.set([0x42, 0x49, 0x4b, 0x69]);
    for (const [at, value] of [[4, bytes.length - 8], [8, 12], [20, 64], [24, 48], [28, 30], [32, 1], [36, 0], [40, trackIds.length]] as const) view.setUint32(at, value, true);
    trackIds.forEach((id, i) => [1000 + i, 0x70000000 + i, id].forEach((value, field) => view.setUint32(BINK_HEADER_BYTES + (field * trackIds.length + i) * 4, value, true)));
    return bytes;
}

function setup(file: Uint8Array) {
    const mem = new Uint8Array(0x8000), view = new DataView(mem.buffer), module = new BinkW32();
    mem.set(new TextEncoder().encode("movies.pak\0"), NAME);
    const blocks: Record<number, number> = { 256: ERROR, 2048: BINK }, freed: number[] = [], routed: { hasAppManagedSink: boolean }[] = [];
    module.initialize({ memory: { alloc: (size: number) => blocks[size] ?? OWN, free(at: number) { freed.push(at); } } } as never);
    Object.assign(module, { getMemory: () => mem, ensureLayout: async () => {}, layout: BINK_LAYOUT_V19, validateWritableSpan: (at: number, size: number) => at > 0 && at + size <= mem.length });
    const opened: Uint8Array[] = [], guest = { path: "movies.pak", position: 7 };
    /** For the last movie: the audio streams that the decoder was asked for, and a ring for each. */
    let streams: readonly number[] | undefined, rings: SharedArrayBuffer[] = [];
    const held: boolean[] = [];
    let decoded = 0;
    const spies = [
        spyOn(Mem, "readUint32").mockImplementation(at => view.getUint32(at, true)),
        spyOn(Mem, "writeUint32").mockReturnValue(false),
        spyOn(Mem, "writeBytes").mockImplementation((at, bytes) => { mem.set(bytes, at); return bytes.length; }),
        spyOn(System, "getInstance").mockReturnValue({
            fileSystem: {
                getFileSize: () => file.length,
                open: async () => ({ position: 0 }),
                duplicateHandle: (_: unknown, position: number) => ({ position }),
                setPosition: (handle: { position: number }, at: number) => { handle.position = at; },
                read: async (handle: { position: number }, count: number) => file.slice(handle.position, handle.position += count),
            },
            resourceProvider: {
                getComObjectsBySurfacePtr: () => [],
                getFileHandle: (handle: number) => handle === FILE_HANDLE ? { vfsHandle: guest, get position() { return guest.position; }, seek(at: number) { guest.position = at; } } : null,
            },
            services: { render: { getActive: () => ({ suppressGdiOverlay: true }) } },
            videoRouting: { openSession() {}, closeSession() {}, onFrameDecoded(frame: { hasAppManagedSink: boolean }) { routed.push(frame); } },
        } as never),
        spyOn(videoEngine, "open").mockImplementation(async (bytes, _origin, asked) => {
            opened.push(bytes);
            streams = asked;
            rings = (asked ?? [0]).map(() => createAudioRingBuffer(4096, { channels: 2, sampleRate: 44100, bitsPerSample: 16 } as never, false));
            return 1;
        }),
        spyOn(videoEngine, "getInfo").mockReturnValue({ width: 64, height: 48, frameCount: 12, currentFrame: 1, fps: 30 } as never),
        spyOn(videoEngine, "getAudioSab").mockImplementation((_handle, track = 0) => rings[track] ?? null),
        spyOn(videoEngine, "setAudioPaused").mockImplementation((_handle, paused) => { held.push(paused); }),
        spyOn(videoEngine, "doFrame").mockImplementation(() => { decoded++; return true; }),
        spyOn(videoEngine, "close").mockImplementation(() => {}),
        // White, so that a converted frame differs from the black one the buffers begin with.
        spyOn(videoEngine, "getFrameBgra").mockImplementation(() => new Uint8Array(64 * 48 * 4).fill(255)),
    ];
    undo.push(() => { for (const spy of spies) spy.mockRestore(); });
    const call = (name: string, ...args: number[]): unknown => module.exports[name]!({} as never, mem, args);
    const u32 = (at: number): number => view.getUint32(at, true);
    return {
        module, mem, view, call, u32, opened, guest, freed, routed, blocks,
        decoded: () => decoded, held,
        streams: () => streams,
        /** What the mixer hears of each track that plays. */
        heard: () => rings.map(ring => [getCtrl(ring, CTRL_VOLUME), getCtrl(ring, CTRL_PAN)]),
        tracks: (...ids: number[]): number => { ids.forEach((id, i) => view.setUint32(TRACKS + i * 4, id, true)); return TRACKS; },
        options: (values: Partial<Record<keyof typeof BOO, number>>): number => {
            mem.fill(0xff, OPTIONS, OPTIONS + 36);
            for (const [name, value] of Object.entries(values)) view.setUint32(OPTIONS + BOO[name as keyof typeof BOO], value, true);
            if (values.FileOffset !== undefined) view.setUint32(OPTIONS + 4, 0, true);
            return OPTIONS;
        },
        error: (): string => {
            const at = call("_BinkGetError@0") as number;
            return new TextDecoder().decode(mem.subarray(at, mem.indexOf(0, at)));
        },
    };
}

describe("BinkOpenWithOptions", () => {
    test("reads a field of the options only when its flag is set", () => {
        const asked: number[] = [], read = (offset: number): number => { asked.push(offset); return offset + 1; };
        const list = (address: number, count: number): number[] => [address, count], nothing = { fileOffset: null, frameRate: null, ioSize: 0, ownIo: false, tracks: null };
        expect(readBinkOpenOptions(0x2000, read, list)).toEqual(nothing);
        expect(asked).toEqual([]);
        expect(readBinkOpenOptions(BINK_OPEN_FILE_OFFSET | FRAME_RATE | IO_SIZE | IO_PROCESSOR | BINK_OPEN_SOUND_TRACK, read, list))
            .toEqual({ fileOffset: 1 + 5 * 2 ** 32, frameRate: { rate: 9, div: 13 }, ioSize: 17, ownIo: true, tracks: [29, 25] });
        // -1 is what the library's own defaults say.
        expect(readBinkOpenOptions(FRAME_RATE | IO_SIZE, () => 0xffffffff, list)).toEqual(nothing);
    });

    test("opens a file as BinkOpen does, and says why it cannot", async () => {
        const { call, u32, opened, options, error } = setup(stream(100));
        expect(await call("_BinkOpenWithOptions@12", NAME, options({ IOBufferSize: 0x40000 }), IO_SIZE)).toBe(BINK);
        expect(opened[0]).toEqual(stream(100));
        const { width, height, frames, frameRate, frameRateDiv, openFlags } = BINK_LAYOUT_V19;
        expect([width, height, frames, frameRate, frameRateDiv, openFlags].map(at => u32(BINK + at))).toEqual([64, 48, 12, 30, 1, IO_SIZE]);
        expect(error()).toBe("");
        expect(await call("_BinkOpenWithOptions@12", 0, 0, 0)).toBe(0);
        expect(error()).toBe("Error opening file.");
    });

    test("finds a stream inside a file, by name and by handle", async () => {
        const file = new Uint8Array(1000).fill(0x11), movie = stream(60);
        file.set(movie, 300);
        const { call, opened, options, guest } = setup(file), at = options({ FileOffset: 300 });
        expect(await call("_BinkOpenWithOptions@12", NAME, at, BINK_OPEN_FILE_OFFSET)).toBe(BINK);
        expect(guest.position).toBe(7);
        expect(await call("_BinkOpenWithOptions@12", FILE_HANDLE, at, BINK_OPEN_FILE_OFFSET | FROM_HANDLE)).toBe(BINK);
        expect(guest.position).toBe(300 + movie.length);
        expect(opened).toEqual([movie, movie]);
        // Without the flag the handle is read from where it stands.
        expect(await call("_BinkOpenWithOptions@12", FILE_HANDLE, at, FROM_HANDLE)).toBe(0);
        guest.position = 300;
        expect(await call("_BinkOpen@8", FILE_HANDLE, FROM_HANDLE)).toBe(BINK);
        expect(opened[2]).toEqual(movie);
    });

    test("finds it for a skipped movie too", async () => {
        const file = new Uint8Array(1000), config = EmulatorConfig.getInstance(), before = config.skipVideo;
        file.set(stream(60), 300);
        const { call, u32, options } = setup(file), at = options({ FileOffset: 300 });
        config.skipVideo = true;
        undo.push(() => { config.skipVideo = before; });
        expect(await call("_BinkOpenWithOptions@12", NAME, at, BINK_OPEN_FILE_OFFSET)).toBe(BINK);
        expect(u32(BINK)).toBe(64);
        expect(await call("_BinkOpenWithOptions@12", FILE_HANDLE, at, BINK_OPEN_FILE_OFFSET | FROM_HANDLE)).toBe(BINK);
        expect(await call("_BinkOpenWithOptions@12", NAME, at, 0)).toBe(0);
    });

    test("plays at the rate that the program asks for", async () => {
        const { module, call, u32, options } = setup(stream(10));
        await call("_BinkOpenWithOptions@12", NAME, options({ FrameRate: 25, FrameRateDiv: 2 }), FRAME_RATE);
        expect([u32(BINK + BINK_LAYOUT_V19.frameRate), u32(BINK + BINK_LAYOUT_V19.frameRateDiv)]).toEqual([25, 2]);
        expect((module as unknown as { sessions: Map<number, { fps: number }> }).sessions.get(BINK)!.fps).toBe(12.5);
    });
});

describe("Bink's decode threads", () => {
    test("are 0 to 7, start once, and stop when they are asked to and waited for", () => {
        const { call } = setup(stream(0));
        for (let thread = 0; thread < 8; thread++) expect(call("_BinkStartAsyncThread@8", thread, 0)).toBe(1);
        expect([0, 7, 8, 32, 0xffffffff].map(thread => call("_BinkStartAsyncThread@8", thread, 0))).toEqual([0, 0, 0, 0, 0]);
        expect(call("_BinkWaitStopAsyncThread@4", 3)).toBe(0);
        expect([call("_BinkRequestStopAsyncThread@4", 3), call("_BinkRequestStopAsyncThread@4", 3)]).toEqual([1, 0]);
        expect([call("_BinkWaitStopAsyncThread@4", 3), call("_BinkWaitStopAsyncThread@4", 3)]).toEqual([1, 0]);
        expect(call("_BinkRequestStopAsyncThread@4", 36)).toBe(0);
        expect(call("_BinkStartAsyncThread@8", 3, 0)).toBe(1);
    });

    test("decode one frame for each call, which is then done", async () => {
        const { call, decoded, error } = setup(stream(10));
        await call("_BinkOpen@8", NAME, 0);
        expect(call("_BinkDoFrameAsync@12", BINK, 0, 1)).toBe(0);
        expect([decoded(), error()]).toEqual([0, "Invalid thread number."]);
        call("_BinkStartAsyncThread@8", 1, 0);
        expect(call("_BinkDoFrameAsync@12", BINK, 0, 1)).toBe(1);
        call("_BinkStartAsyncThread@8", 0, 0);
        expect(call("_BinkDoFrameAsync@12", BINK, 0, 1)).toBe(1);
        expect(decoded()).toBe(2);
        for (const microseconds of [0, 1000, 0xffffffff]) expect(call("_BinkDoFrameAsyncWait@8", BINK, microseconds)).toBe(1);
        expect(call("_BinkDoFrameAsync@12", 0, 0, 1)).toBe(0);
    });
});

describe("the sound of a Bink movie", () => {
    const SILENT = [-10000, 0], FULL = [0, 0];

    test("has the volumes and pans that the library gives DirectSound", () => {
        expect([0, 258, 259, 0x4000, 0x7fff, 0x8000, 0x10000, -1].map(binkVolumeCentibels)).toEqual([-10000, -10000, -4208, -609, 0, 0, 0, -10000]);
        expect([-1, 0, 0x4000, 0x7e00, 0x8000, 0x8200, 0xc000, 0x10000, 0x20000].map(binkPanCentibels)).toEqual([-10000, -10000, -595, 0, 0, 0, 595, 10000, 10000]);
    });

    test("takes volume and pan with a track from 1.5 on, and without one before", async () => {
        const { call, heard } = setup(stream(100, [7]));
        await call("_BinkOpen@8", NAME, 0);
        expect(heard()).toEqual([FULL]);
        call("_BinkSetVolume@12", BINK, 7, 0x4000);
        call("_BinkSetPan@12", BINK, 7, 0x4000);
        expect(heard()).toEqual([[-609, -595]]);
        call("_BinkSetVolume@12", BINK, 0, 0);
        call("_BinkSetPan@12", BINK, 0, 0);
        expect(heard()).toEqual([[-609, -595]]);
        call("_BinkSetVolume@8", BINK, 0x7fff);
        call("_BinkSetPan@8", BINK, 0xc000);
        expect(heard()).toEqual([[0, 595]]);
        expect(call("_BinkSetVolume@8", 0, 0)).toBe(0);
    });

    test("is every track that the program chose, each with its own volume and pan", async () => {
        const { call, heard, streams, tracks, u32 } = setup(stream(200, [0, 1, 2, 4, 5]));
        // A track that is named twice is heard once.
        call("_BinkSetSoundTrack@8", 5, tracks(4, 0, 2, 0, 9));
        await call("_BinkOpen@8", NAME, BINK_OPEN_SOUND_TRACK);
        expect(streams()).toEqual([3, 0, 2]);
        expect(u32(BINK + BINK_LAYOUT_V19.numTracks!)).toBe(5);
        call("_BinkSetVolume@12", BINK, 0, 0x4000);
        call("_BinkSetPan@12", BINK, 2, 0);
        call("_BinkSetVolume@12", BINK, 1, 0);
        expect(heard()).toEqual([FULL, [-609, 0], [0, -10000]]);
        expect(call("_BinkSetSoundOnOff@8", BINK, 0)).toBe(0);
        expect(heard()).toEqual([SILENT, SILENT, [-10000, -10000]]);
        expect(call("_BinkSetSoundOnOff@8", BINK, 1)).toBe(1);
        call("_BinkSetVolume@8", BINK, 0x4000);
        expect(heard()).toEqual([[-609, 0], [-609, 0], [-609, -10000]]);
    });

    test("can be asked for by the number of a track in the file", async () => {
        const { call } = setup(stream(100, [7, 3]));
        await call("_BinkOpen@8", NAME, 0);
        const ask = (name: string): unknown[] => [0, 1, 2, 0xffffffff].map(index => call(name, BINK, index));
        expect(ask("_BinkGetTrackID@8")).toEqual([7, 3, 0, 0]);
        expect(ask("_BinkGetTrackType@8")).toEqual([0x70000000, 0x70000001, 0, 0]);
        expect(ask("_BinkGetTrackMaxSize@8")).toEqual([1000, 1001, 0, 0]);
        expect(call("_BinkGetTrackID@8", 0, 0)).toBe(0);
    });

    test("stands still while the movie is paused", async () => {
        const { call, held } = setup(stream(100, [0]));
        await call("_BinkOpen@8", NAME, 0);
        expect([1, 1, 0, 0, 1].map(pause => call("_BinkPause@8", BINK, pause))).toEqual([1, 1, 0, 0, 1]);
        expect(held).toEqual([true, false, true]);
        expect(call("_BinkPause@8", 0, 1)).toBe(0);
    });

    test("is for a track under the old name of BinkSetVolume too, where the shipped library has it so", async () => {
        const { module, call, heard } = setup(stream(100, [7]));
        await call("_BinkOpen@8", NAME, 0);
        Object.assign(module, { soundAbi: { volumeTakesTrack: true, defaultTracks: [0] } });
        call("_BinkSetVolume@8", BINK, 0, 0);
        expect(heard()).toEqual([FULL]);
        call("_BinkSetVolume@8", BINK, 7, 0);
        expect(heard()).toEqual([SILENT]);
    });

    test("goes off and on without losing its volume", async () => {
        const { call, heard } = setup(stream(100, [0]));
        await call("_BinkOpen@8", NAME, 0);
        call("_BinkSetVolume@8", BINK, 0x4000);
        expect(call("_BinkSetSoundOnOff@8", BINK, 0)).toBe(0);
        expect(heard()).toEqual([SILENT]);
        expect(call("_BinkSetSoundOnOff@8", BINK, 1)).toBe(1);
        expect(heard()).toEqual([[-609, 0]]);
        expect(call("_BinkSetSoundOnOff@8", BINK, 2)).toBe(1);
        expect(call("_BinkSetSoundOnOff@8", 0, 1)).toBe(0);
    });

    test("comes from the tracks that BinkSetSoundTrack named, for one movie and when the flag asks for them", async () => {
        const { module, call, streams, tracks, options } = setup(stream(100, [0, 3]));
        const open = async (flags: number): Promise<unknown> => { await call("_BinkOpen@8", NAME, flags); return streams(); };
        expect(await open(BINK_OPEN_SOUND_TRACK)).toEqual([0]);
        call("_BinkSetSoundTrack@8", 0, 0);
        expect(await open(BINK_OPEN_SOUND_TRACK)).toEqual([]);
        expect(call("_BinkSetSoundOnOff@8", BINK, 1)).toBe(0);
        expect(await open(BINK_OPEN_SOUND_TRACK)).toEqual([0]);
        call("_BinkSetSoundTrack@8", 2, tracks(5, 3));
        expect(await open(BINK_OPEN_SOUND_TRACK)).toEqual([1]);
        call("_BinkSetSoundTrack@4", 5);
        expect(await open(BINK_OPEN_SOUND_TRACK)).toEqual([]);
        call("_BinkSetSoundTrack@4", 5);
        expect(await open(0)).toEqual([0]);
        await call("_BinkOpenWithOptions@12", NAME, options({ TotTracks: 1, TrackNums: tracks(3) }), BINK_OPEN_SOUND_TRACK);
        expect(streams()).toEqual([1]);
        // The release that takes one track begins with none.
        Object.assign(module, { soundAbi: { volumeTakesTrack: false, defaultTracks: [] } });
        expect(await open(BINK_OPEN_SOUND_TRACK)).toEqual([]);
    });

    test("does not exist in a movie without tracks", async () => {
        const { call, streams } = setup(stream(100));
        await call("_BinkOpen@8", NAME, 0);
        expect(call("_BinkSetSoundOnOff@8", BINK, 1)).toBe(0);
        expect(streams()).toEqual([]);
    });
});

describe("Bink's own frame buffers", () => {
    const AT = BINK + BINK_LAYOUT_V19.frameBuffers!, OWN_AT = BINK + BINK_LAYOUT_V19.ownFrameBuffers!, WHITE = 235, BLACK = 16;
    /** FrameNum of a set, and the first luma pixel of both its pictures. */
    const look = (t: ReturnType<typeof setup>, set = OWN): number[] =>
        [t.u32(set + BFB.FrameNum), ...[0, 1].map(n => t.mem[t.u32(set + planeOffset(n, BinkPlane.Y) + 4)]!)];

    test("are where HBINK says, and take one picture after the other", async () => {
        const t = setup(stream(10));
        await t.call("_BinkOpen@8", NAME, 0);
        expect([t.u32(AT), t.u32(OWN_AT), t.u32(OWN), t.u32(OWN + BFB.YABufferWidth), t.u32(OWN + BFB.YABufferHeight)]).toEqual([OWN, OWN, 2, 64, 48]);
        expect(look(t)).toEqual([0, BLACK, BLACK]);
        t.call("_BinkDoFrame@4", BINK);
        expect(look(t)).toEqual([1, BLACK, WHITE]);
        t.call("_BinkDoFrame@4", BINK);
        expect(look(t)).toEqual([0, WHITE, WHITE]);
        expect(t.routed.map(r => r.hasAppManagedSink)).toEqual([true, true]);
        t.call("_BinkClose@4", BINK);
        expect(t.freed).toEqual([BINK, OWN]);
    });

    test("cost nothing for a program that copies its frames, and FrameNum turns all the same", async () => {
        const t = setup(stream(10));
        await t.call("_BinkOpen@8", NAME, 0);
        t.call("_BinkDoFrame@4", BINK);
        t.call("_BinkCopyToBuffer@28", BINK, 0x7000, 256, 1, 0, 0, 3);
        for (let i = 0; i < 30; i++) t.call("_BinkDoFrame@4", BINK);
        expect(look(t)).toEqual([1, BLACK, WHITE]);
        expect(t.routed.slice(1).some(r => r.hasAppManagedSink)).toBe(false);
        t.call("_BinkDoFrame@4", BINK);
        expect(look(t)).toEqual([0, WHITE, WHITE]);
    });

    test("give way to the set that the program registers", async () => {
        const t = setup(stream(10));
        await t.call("_BinkOpen@8", NAME, 0);
        t.view.setUint32(REGISTERED + planeOffset(0, BinkPlane.Y) + 4, 0x6800, true);
        t.view.setUint32(REGISTERED + planeOffset(0, BinkPlane.Y) + 8, 64, true);
        t.call("_BinkRegisterFrameBuffers@8", BINK, 0);
        expect(t.u32(AT)).toBe(OWN);
        t.call("_BinkRegisterFrameBuffers@8", BINK, REGISTERED);
        expect([t.u32(AT), t.u32(OWN_AT)]).toEqual([REGISTERED, OWN]);
        t.call("_BinkDoFrame@4", BINK);
        expect([t.mem[0x6800], look(t)]).toEqual([WHITE, [0, BLACK, BLACK]]);
        t.call("_BinkClose@4", BINK);
        expect(t.freed).toEqual([BINK, OWN]);
    });

    test("do not exist when the program wants none, nor before Bink 1.8", async () => {
        const t = setup(stream(10));
        await t.call("_BinkOpen@8", NAME, BINK_OPEN_NO_FRAME_BUFFERS);
        expect([t.u32(AT), t.u32(OWN_AT)]).toEqual([0, 0]);
        t.call("_BinkClose@4", BINK);
        expect(t.freed).toEqual([BINK]);
        Object.assign(t.module, { layout: BINK_LAYOUT_V1 });
        await t.call("_BinkOpen@8", NAME, 0);
        expect(t.u32(OWN)).toBe(0);
    });

    test("exist for a skipped movie: one black picture", async () => {
        const config = EmulatorConfig.getInstance(), before = config.skipVideo, t = setup(stream(10));
        config.skipVideo = true;
        undo.push(() => { config.skipVideo = before; });
        await t.call("_BinkOpen@8", NAME, 0);
        expect([t.u32(AT), t.u32(OWN), t.mem[t.u32(OWN + planeOffset(0, BinkPlane.Y) + 4)]]).toEqual([OWN, 1, BLACK]);
    });

    test("are part of the open: without memory for them there is no movie", async () => {
        const t = setup(stream(10));
        t.blocks[0x80 + 2 * (64 * 48 + 2 * 32 * 24)] = 0;
        expect(await t.call("_BinkOpen@8", NAME, 0)).toBe(0);
        expect(t.freed).toEqual([BINK]);
    });
});

test("BinkSetWillLoop changes its open flag and no other", async () => {
    const { call, u32 } = setup(stream(10));
    await call("_BinkOpen@8", NAME, 0x2000);
    call("_BinkSetWillLoop@8", BINK, 1);
    expect(u32(BINK + BINK_LAYOUT_V19.openFlags)).toBe(0x2080);
    call("_BinkSetWillLoop@8", BINK, 0);
    expect(u32(BINK + BINK_LAYOUT_V19.openFlags)).toBe(0x2000);
    expect(call("_BinkSetWillLoop@8", 0, 1)).toBe(0);
});
