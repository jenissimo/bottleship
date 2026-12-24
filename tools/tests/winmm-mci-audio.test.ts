/**
 * Audio files behind MCI: which device a file opens as, what the host is asked to play, and
 * when MM_MCINOTIFY arrives. The host's audio_* events are driven by hand, so a notification
 * that does not wait for the real end of the track shows up at once.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { videoEngine } from "../../src/video/video-engine";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import type { ThunkImplementation, ThunkResult } from "../../src/worker/core/thunking/thunk-dispatcher";
import { WinmmMci } from "../../src/worker/modules/winmm-mci";
import { handleAudioBridgeMessage } from "../../src/worker/worker-handlers/audio-bridge";
import { TimeService } from "../../src/worker/runtime/time";
import { buildPcmWavImage } from "../../packages/formats/src/audio";

const OPEN = 0x803, CLOSE = 0x804, PLAY = 0x806, SEEK = 0x807, STOP = 0x808, PAUSE = 0x809, GETDEVCAPS = 0x80b;
const SET = 0x80d, STATUS = 0x814, RESUME = 0x855, SETAUDIO = 0x873, MM_MCINOTIFY = 0x3b9;
const NOTIFY = 1, WAIT = 2, FROM = 4, TO = 8, ITEM = 0x100, ELEMENT = 0x200, REPEAT = 0x10000;
const SUCCESSFUL = 1, SUPERSEDED = 2, ABORTED = 4, FAILURE = 8;
const LENGTH = 1, POSITION = 2, MODE = 4;
const MODE_STOP = 525, MODE_PLAY = 526, MODE_PAUSE = 529;
const HWND = 0x10077;

/** Constant-bitrate MPEG-1 Layer III, 128 kbit/s at 44.1 kHz: 417 bytes and 1152 samples a frame. */
function mp3(frames: number): Uint8Array {
    const out = new Uint8Array(frames * 417);
    for (let i = 0; i < frames; i++) out.set([0xff, 0xfb, 0x90, 0x00], i * 417);
    return out;
}

function imaWave(): Uint8Array {
    const block = 256, blocks = 4, perBlock = (block - 4) * 2 + 1, rate = 11025;
    const out = new Uint8Array(12 + 8 + 20 + 8 + block * blocks);
    const view = new DataView(out.buffer);
    const tag = (at: number, text: string) => new TextEncoder().encodeInto(text, out.subarray(at));
    tag(0, "RIFF"); view.setUint32(4, out.length - 8, true); tag(8, "WAVEfmt "); view.setUint32(16, 20, true);
    view.setUint16(20, 0x11, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true);
    view.setUint32(28, Math.round(rate * block / perBlock), true); view.setUint16(32, block, true);
    view.setUint16(34, 4, true); view.setUint16(36, 2, true); view.setUint16(38, perBlock, true);
    tag(40, "data"); view.setUint32(44, block * blocks, true);
    return out;
}

const FILES: Record<string, Uint8Array> = {
    "SONG.MP3": mp3(400),
    "NEXT.MP3": mp3(200),
    "BROKEN.MP3": new Uint8Array(4096).fill(0x5a),
    "BEEP.WAV": buildPcmWavImage(new Uint8Array(22050 * 2 * 2), 1, 22050),
    "ADPCM.WAV": imaWave(),
    "BROKEN.WAV": new Uint8Array(4096).fill(0x5a),
    "MUSIC.MPG": mp3(400),
    "MOVIE.MPG": new Uint8Array([0, 0, 1, 0xba, ...new Uint8Array(200)]),
    "INTRO.AVI": new Uint8Array(64),
};
/** Bytes over the constant 128 kbit/s. */
const SONG_MS = 400 * 417 * 8 / 128;

type HostMessage = { type: string; payload: Record<string, unknown> };

describe("MCI audio files", () => {
    let restore: Array<() => void> = [];
    let host: HostMessage[];
    let notes: number[][];
    let now: number;
    let skipVideo: boolean;
    let opened: ReturnType<typeof spyOn>;
    let mci: WinmmMci;
    let api: Record<string, ThunkImplementation>;
    let returned: string;
    let command: string;
    const mem = new Uint8Array(0x2000);
    const view = new DataView(mem.buffer);

    beforeEach(() => {
        host = []; notes = []; now = 1000; skipVideo = false; returned = ""; command = "";
        mem.fill(0);
        mci = new WinmmMci({
            readAnsiString: (ptr) => {
                if (ptr === 1) return command;
                let text = "";
                for (let i = ptr; mem[i]; i++) text += String.fromCharCode(mem[i]!);
                return text;
            },
            readWideString: () => command,
            writeAnsiString: (_ptr, _cch, value) => { returned = value; return true; },
            writeWideString: (_ptr, _cch, value) => { returned = value; return true; },
        });
        api = {};
        mci.registerExports(api);
        const file = (path: string) => FILES[path.split(/[\\/]/).pop()!.toUpperCase()];
        const scope = globalThis as unknown as { postMessage?: unknown };
        const savedPost = scope.postMessage;
        scope.postMessage = (message: HostMessage) => { host.push(message); };
        opened = spyOn(videoEngine, "open").mockRejectedValue(new Error("not a video"));
        const spies = [
            opened,
            spyOn(videoEngine, "close").mockImplementation(() => {}),
            spyOn(performance, "now").mockImplementation(() => now),
            spyOn(Mem, "readUint32").mockImplementation((ptr) => view.getUint32(ptr, true)),
            spyOn(Mem, "writeUint32").mockImplementation((ptr, value) => { view.setUint32(ptr, value, true); return true; }),
            spyOn(TimeService.getInstance(), "advanceVirtualTime").mockImplementation(() => {}),
            spyOn(EmulatorConfig, "getInstance").mockImplementation(() => ({ skipVideo }) as EmulatorConfig),
            spyOn(System, "getInstance").mockReturnValue({
                process: { getModule: (name: string) => (name === "winmm" ? { getMci: () => mci } : undefined) },
                fileSystem: {
                    resolveRomMediaPath: (path: string) => (file(path) ? path : null),
                    resolvePath: (path: string) => path,
                    getFileSize: (path: string) => file(path)?.length ?? -1,
                    openSync: (path: string) => ({ path }),
                    readSync: (handle: { path: string }) => file(handle.path)!.slice(),
                },
                windowManager: { getFocusHwnd: () => 0, postMessage: (...message: number[]) => notes.push(message) },
                scheduler: { wakeMessageWaiters: () => {} },
                inputManager: { readKeyLevelFromSab: () => false, consumeKeyPressedSince: () => false },
                videoRouting: { openSession: () => {}, closeSession: () => {} },
            } as unknown as System),
        ];
        restore = [() => { for (const spy of spies) spy.mockRestore(); }, () => { scope.postMessage = savedPost; }];
    });
    afterEach(() => { mci.reset(); for (const undo of restore) undo(); });

    const text = (line: string): number | Promise<ThunkResult> => {
        command = line;
        returned = "";
        return api.mciSendStringA!({} as never, mem, [1, 0x800, 128, HWND]) as number | Promise<ThunkResult>;
    };
    const ask = (line: string): string => { expect(text(line)).toBe(0); return returned; };
    const send = (device: number, message: number, flags: number, params: number[] = []): number | Promise<ThunkResult> => {
        params.forEach((value, i) => view.setUint32(0x100 + i * 4, value, true));
        return api.mciSendCommandA!({} as never, mem, [device, message, flags, 0x100]) as number | Promise<ThunkResult>;
    };
    const openFile = (name: string): [unknown, number] => {
        new TextEncoder().encodeInto(`C:\\music\\${name}\0`, mem.subarray(0x400));
        const result = send(0, OPEN, ELEMENT | WAIT, [0, 0xdead, 0, 0x400, 0]);
        return [result, view.getUint32(0x104, true)];
    };
    const status = (device: number, item: number): number => {
        expect(send(device, STATUS, ITEM, [0, 0, item])).toBe(0);
        return view.getUint32(0x104, true);
    };
    const take = (): HostMessage[] => host.splice(0);
    /** The one play request the host got since the last look. */
    const played = (): Record<string, unknown> => {
        const plays = take().filter((message) => message.type === "audio_play_encoded");
        expect(plays).toHaveLength(1);
        return plays[0]!.payload;
    };
    const event = (type: string, id: unknown, extra: object = {}) => handleAudioBridgeMessage({ type, id, ...extra });

    test("mciSendCommand plays an MP3 and reports success only when the track ends", () => {
        const [error, id] = openFile("song.mp3");
        expect(error).toBe(0);
        expect(status(id, LENGTH)).toBe(SONG_MS);
        expect(status(id, MODE)).toBe(MODE_STOP);
        expect(send(id, SEEK, ITEM)).toBe(0);
        expect(send(id, PLAY, NOTIFY, [HWND])).toBe(0);
        const play = played();
        expect(play).toMatchObject({ mimeType: "audio/mpeg", stream: true, startOffsetMs: 0, loopCount: 1, volume: 1 });
        expect((play.data as Uint8Array).length).toBe(FILES["SONG.MP3"]!.length);
        event("audio_started", play.id);
        expect(status(id, MODE)).toBe(MODE_PLAY);
        now += 4000;
        expect(status(id, POSITION)).toBe(4000);
        event("audio_position", play.id, { positionFrames: 44100 * 5 });
        now += 250;
        expect(status(id, POSITION)).toBe(5250);
        expect(notes).toEqual([]);

        event("audio_ended", play.id);
        expect(notes).toEqual([[HWND, MM_MCINOTIFY, SUCCESSFUL, id]]);
        expect(status(id, MODE)).toBe(MODE_STOP);
        expect(status(id, POSITION)).toBe(SONG_MS);
        expect(send(id, CLOSE, WAIT)).toBe(0);
        expect(notes).toHaveLength(1);
        expect(send(id, STATUS, ITEM, [0, 0, MODE])).toBe(257);
        expect(opened).not.toHaveBeenCalled();
    });

    test("stop, close and a new play settle the notification of the running play", () => {
        const [, id] = openFile("song.mp3");
        send(id, PLAY, NOTIFY, [HWND]);
        const first = played();
        now += 1500;
        expect(send(id, STOP, 0)).toBe(0);
        expect(take()).toEqual([{ type: "audio_stop", payload: { id: first.id } }]);
        expect(notes.splice(0)).toEqual([[HWND, MM_MCINOTIFY, ABORTED, id]]);
        expect(status(id, POSITION)).toBe(1500);
        event("audio_ended", first.id);
        expect(notes).toEqual([]);

        send(id, PLAY, NOTIFY, [HWND]);
        expect(played()).toMatchObject({ startOffsetMs: 1500 });
        send(id, PLAY, NOTIFY | FROM, [HWND, 0]);
        const third = played();
        expect(third.id).not.toBe(first.id);
        expect(third).toMatchObject({ startOffsetMs: 0 });
        expect(notes.splice(0)).toEqual([[HWND, MM_MCINOTIFY, SUPERSEDED, id]]);
        send(id, PLAY, FROM, [0, 0]);
        expect(notes.splice(0)).toEqual([[HWND, MM_MCINOTIFY, ABORTED, id]]);
        send(id, PLAY, NOTIFY | FROM, [HWND, 0]);
        expect(send(id, CLOSE, 0)).toBe(0);
        expect(notes).toEqual([[HWND, MM_MCINOTIFY, ABORTED, id]]);
        expect(take().at(-1)!.type).toBe("audio_stop");
    });

    test("pause, resume, seek, from and to", () => {
        const [, id] = openFile("song.mp3");
        send(id, PLAY, NOTIFY | FROM | TO, [HWND, 2000, 6000]);
        const play = played();
        expect(play).toMatchObject({ startOffsetMs: 2000, endOffsetMs: 6000 });
        now += 1000;
        expect(send(id, PAUSE, 0)).toBe(0);
        expect(take()).toEqual([{ type: "audio_pause", payload: { id: play.id } }]);
        expect(status(id, MODE)).toBe(MODE_PAUSE);
        // The start report can already be on its way when the guest pauses.
        event("audio_started", play.id);
        now += 5000;
        expect(status(id, MODE)).toBe(MODE_PAUSE);
        expect(status(id, POSITION)).toBe(3000);
        expect(notes).toEqual([]);
        expect(send(id, RESUME, 0)).toBe(0);
        expect(take()).toEqual([{ type: "audio_resume", payload: { id: play.id } }]);
        now += 60_000;
        expect(status(id, POSITION)).toBe(6000);
        event("audio_ended", play.id);
        expect(status(id, POSITION)).toBe(6000);
        expect(notes.splice(0)).toEqual([[HWND, MM_MCINOTIFY, SUCCESSFUL, id]]);

        expect(send(id, SEEK, TO, [0, SONG_MS + 1])).toBe(282);
        expect(send(id, SEEK, 0)).toBe(273);
        expect(send(id, SEEK, TO, [0, 1234])).toBe(0);
        expect(status(id, POSITION)).toBe(1234);
        expect(send(id, PLAY, TO, [0, 0, 1000])).toBe(282);
        expect(take()).toEqual([]);

        // At the end there is nothing left to play, so the command completes at once.
        expect(send(id, SEEK, 0x200)).toBe(0);
        expect(send(id, PLAY, NOTIFY, [HWND])).toBe(0);
        expect(take()).toEqual([]);
        expect(notes).toEqual([[HWND, MM_MCINOTIFY, SUCCESSFUL, id]]);
        expect(status(id, MODE)).toBe(MODE_STOP);
    });

    test("repeat never completes, and its position wraps", () => {
        const [, id] = openFile("song.mp3");
        send(id, PLAY, NOTIFY | REPEAT, [HWND]);
        expect(played()).toMatchObject({ loopCount: 0 });
        now += SONG_MS + 700;
        expect(status(id, POSITION)).toBeLessThan(1000);
        send(id, PLAY, NOTIFY | REPEAT | FROM | TO, [HWND, 1000, 3000]);
        const range = played();
        expect(range).toMatchObject({ startOffsetMs: 1000, endOffsetMs: 3000, loopCount: 1 });
        notes.length = 0;
        event("audio_ended", range.id);
        expect(played()).toMatchObject({ startOffsetMs: 1000, endOffsetMs: 3000 });
        expect(status(id, MODE)).toBe(MODE_PLAY);
        expect(notes).toEqual([]);
        send(id, STOP, 0);
        expect(notes).toEqual([[HWND, MM_MCINOTIFY, ABORTED, id]]);
    });

    test("play wait returns at the end of the track", async () => {
        const [, id] = openFile("song.mp3");
        const waiting = send(id, PLAY, WAIT) as Promise<ThunkResult>;
        let done = false;
        void waiting.then(() => { done = true; });
        await Promise.resolve();
        expect(done).toBe(false);
        event("audio_ended", played().id);
        expect(await waiting).toEqual({ value: 0, stackCleanup: 16 });
        expect(notes).toEqual([]);
    });

    test("volume, capabilities and time format", () => {
        const [, id] = openFile("song.mp3");
        expect(send(id, SETAUDIO, 0x01800000, [0, 0x4002, 250])).toBe(0);
        expect(status(id, 0x4019)).toBe(250);
        send(id, PLAY, 0);
        const play = played();
        expect(play.volume).toBe(0.25);
        expect(send(id, SET, 0x4800, [0, 0, 0])).toBe(0);
        expect(take()).toEqual([{ type: "audio_update", payload: { id: play.id, volume: 0, pan: 0, playbackRate: 1 } }]);
        expect(send(id, SET, 0x2800, [0, 0, 0])).toBe(0);
        expect(take()[0]!.payload.volume).toBe(0.25);
        expect(send(id, SETAUDIO, 0x01800000, [0, 0x4002, 1001])).toBe(282);
        expect(send(id, SET, 0x400, [0, 0])).toBe(0);
        expect(send(id, SET, 0x400, [0, 3])).toBe(293);
        expect(send(id, GETDEVCAPS, ITEM, [0, 0, 4])).toBe(0);
        expect(view.getUint32(0x104, true)).toBe(520);
    });

    test("a file that cannot be played fails instead of reporting success", () => {
        expect(openFile("broken.mp3")).toEqual([296, 0]);
        expect(openFile("missing.mp3")).toEqual([275, 0]);
        expect(text("open broken.wav alias b")).toBe(296);
        expect(text("open missing.wav alias b")).toBe(275);
        expect(text("status b mode")).toBe(263);
        const failed = take().filter((message) => message.type === "audio_failure").map((message) => message.payload);
        expect(failed).toEqual([
            { origin: { api: "MCI", name: "C:\\music\\broken.mp3" }, reason: "open failed: MCI error 296" },
            { origin: { api: "MCI", name: "C:\\music\\missing.mp3" }, reason: "open failed: MCI error 275" },
            { origin: { api: "MCI", name: "broken.wav" }, reason: "open failed: MCI error 296" },
            { origin: { api: "MCI", name: "missing.wav" }, reason: "open failed: MCI error 275" },
        ]);
        const [, id] = openFile("song.mp3");
        send(id, PLAY, NOTIFY, [HWND]);
        event("audio_error", played().id, { error: "media error 4" });
        expect(notes).toEqual([[HWND, MM_MCINOTIFY, FAILURE, id]]);
        expect(status(id, MODE)).toBe(MODE_STOP);
    });

    test("mciSendString drives the same player", () => {
        for (const open of ["open song.mp3 alias m", 'open "C:\\music\\song.mp3" type MPEGVideo alias m']) {
            expect(text(open)).toBe(0);
            expect(ask("status m length")).toBe(String(SONG_MS));
            expect(ask("status m mode")).toBe("stopped");
            expect(text("play m from 1000 notify")).toBe(0);
            const play = played();
            expect(play).toMatchObject({ mimeType: "audio/mpeg", startOffsetMs: 1000 });
            now += 500;
            expect(ask("status m position")).toBe("1500");
            expect(ask("status m mode")).toBe("playing");
            expect(text("setaudio m volume to 500")).toBe(0);
            expect(take()[0]!.payload.volume).toBe(0.5);
            expect(ask("status m volume")).toBe("500");
            expect(text("pause m")).toBe(0);
            expect(ask("status m mode")).toBe("paused");
            expect(text("resume m")).toBe(0);
            expect(notes).toEqual([]);
            event("audio_ended", play.id);
            expect(notes.splice(0)).toEqual([[HWND, MM_MCINOTIFY, SUCCESSFUL, expect.any(Number)]]);
            expect(text("seek m to start")).toBe(0);
            expect(ask("status m position")).toBe("0");
            expect(text("play m from x")).toBe(270);
            take();
            expect(text("play m repeat")).toBe(0);
            expect(played()).toMatchObject({ loopCount: 0 });
            expect(text("close all")).toBe(0);
            expect(take()).toHaveLength(1);
        }
    });

    test("waveaudio plays PCM and ADPCM files; a recording device stays what it was", () => {
        expect(text("open beep.wav alias w")).toBe(0);
        expect(ask("status w length")).toBe("2000");
        expect(text("play w notify")).toBe(0);
        const play = played();
        expect(play).toMatchObject({ mimeType: "audio/wav", stream: true });
        event("audio_ended", play.id);
        expect(notes).toEqual([[HWND, MM_MCINOTIFY, SUCCESSFUL, expect.any(Number)]]);
        expect(text("play w repeat")).toBe(259);
        expect(text("setaudio w volume to 100")).toBe(274);

        expect(text("open adpcm.wav alias a")).toBe(0);
        expect(text("play a")).toBe(0);
        const wave = played().data as Uint8Array;
        expect(new DataView(wave.buffer).getUint16(20, true)).toBe(1);
        expect(text("open new type waveaudio alias rec")).toBe(0);
        expect(text("open waveaudio alias dev")).toBe(0);
    });

    test("mpegvideo asks the content: a movie keeps the video path, audio in an .mpg plays", async () => {
        expect(text("open movie.mpg alias v")).toBe(0);
        await text("play v");
        expect(opened).toHaveBeenCalledTimes(1);
        expect(take()).toEqual([]);
        expect(text("open music.mpg alias s")).toBe(0);
        expect(text("play s")).toBe(0);
        expect(played()).toMatchObject({ mimeType: "audio/mpeg" });
        expect(opened).toHaveBeenCalledTimes(1);
    });

    test("skipVideo completes an AVI at once and leaves music alone", async () => {
        skipVideo = true;
        expect(text("open intro.avi alias v")).toBe(0);
        await text("play v notify");
        expect(notes.splice(0)).toEqual([[HWND, MM_MCINOTIFY, SUCCESSFUL, expect.any(Number)]]);
        expect(take()).toEqual([]);
        expect(text("open song.mp3 alias m")).toBe(0);
        expect(text("play m notify")).toBe(0);
        played();
        expect(notes).toEqual([]);
        expect(ask("status m mode")).toBe("playing");
    });

    test("AVI still decodes in the video engine, in frames", async () => {
        const [error, id] = openFile("intro.avi");
        expect(error).toBe(0);
        expect(status(id, 6)).toBe(3);
        await send(id, PLAY, 0);
        expect(opened).toHaveBeenCalledTimes(1);
        expect(take()).toEqual([]);
    });

    test("reset silences the host and forgets the devices", () => {
        const [, id] = openFile("song.mp3");
        send(id, PLAY, NOTIFY, [HWND]);
        const play = played();
        mci.reset();
        expect(take()).toEqual([{ type: "audio_stop", payload: { id: play.id } }]);
        event("audio_ended", play.id);
        expect(notes).toEqual([]);
    });
});
