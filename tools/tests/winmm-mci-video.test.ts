/**
 * Movies behind MCI: when frames are decoded, where they are drawn, when a play is over, and how
 * MCI_WAIT and MCI_BREAK treat the caller. The record of Windows (winmm-mci-windows.test.ts) has
 * the errors and the texts.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { videoEngine } from "../../src/video/video-engine";
import { parseAvi } from "../../src/worker/modules/winmm-mci-video";
import { film, silentMp3 } from "./helpers/mci-files";
import { MCI_POPUP, MCI_WINDOW, MciRig } from "./helpers/mci-rig";

const PLAY = 0x806, BREAK = 0x811, PUT = 0x842, WINDOW = 0x841;
const NOTIFY = 1, WAIT = 2;
const SUCCESSFUL = 1, SUPERSEDED = 2, ABORTED = 4;

describe("the headers of an AVI file", () => {
    test("size, length and frame rate come from the main header and the video stream", () => {
        expect(parseAvi(film(320, 240, 50, true))).toEqual({ width: 320, height: 240, frames: 50, frameMs: 100, bits: 24, sound: true });
        expect(parseAvi(film(320, 240))!.sound).toBe(false);
    });

    test("a header behind a JUNK chunk is found", () => {
        const head = film(640, 272), shifted = new Uint8Array(head.length + 16);
        shifted.set(head.subarray(0, 12), 0);
        shifted.set([0x4a, 0x55, 0x4e, 0x4b, 8, 0, 0, 0], 12);
        shifted.set(head.subarray(12), 28);
        new DataView(shifted.buffer).setUint32(4, shifted.length - 8, true);
        expect(parseAvi(shifted)).toMatchObject({ width: 640, height: 272 });
    });

    test("other files, chunks beyond their list and a picture without a size are no movie", () => {
        const changed = (at: number, value: number): Uint8Array => {
            const bytes = film(320, 240);
            new DataView(bytes.buffer).setUint32(at, value, true);
            return bytes;
        };
        expect(parseAvi(new Uint8Array(64))).toBeNull();
        expect(parseAvi(film(320, 240).subarray(0, 40))).toBeNull();
        expect(parseAvi(changed(8, 0x45564157))).toBeNull();
        expect(parseAvi(changed(16, 4))).toBeNull();
        expect(parseAvi(changed(28, 0xffffffff))).toBeNull();
        expect(parseAvi(changed(4, 16))).toBeNull();
        expect(parseAvi(film(0, 240))).toBeNull();
    });
});

describe("a movie", () => {
    let rig: MciRig;
    beforeEach(async () => {
        rig = new MciRig({ "movie.avi": film(320, 240, 50), "talk.avi": film(320, 240, 50, true), "music.mpg": silentMp3(400), "noise.mpg": new Uint8Array(300) });
        expect((await rig.text("open movie.avi alias movie")).error).toBe(0);
    });
    afterEach(() => rig.dispose());

    const ask = async (line: string): Promise<string> => {
        const { error, value } = await rig.text(line);
        expect(error).toBe(0);
        return value;
    };

    test("plays at its frame rate, stops at the end and notifies once", async () => {
        await ask("play movie notify");
        await rig.run(1000);
        expect(Number(await ask("status movie position"))).toBeWithin(9, 13);
        expect(rig.notes).toEqual([]);
        await rig.run(5000);
        expect(await ask("status movie position")).toBe("50");
        expect(await ask("status movie mode")).toBe("stopped");
        expect(rig.notes).toEqual([[MCI_WINDOW, SUCCESSFUL, 1]]);
        expect(rig.pictures).toHaveLength(50);
        expect(rig.movies.size).toBe(0);
        // The clock of the program goes on with the movie.
        expect(rig.virtualMs).toBeWithin(4900, 5200);
    });

    test("a pause holds the frame, and a resume goes on from it once", async () => {
        await ask("play movie from 10 notify");
        await rig.run(500);
        await ask("pause movie");
        const at = await ask("status movie position"), shown = rig.pictures.length;
        await rig.run(3000);
        expect(await ask("status movie position")).toBe(at);
        expect(rig.pictures).toHaveLength(shown);
        await ask("resume movie");
        await ask("resume movie");
        await rig.run(1000);
        expect(rig.pictures.length - shown).toBeWithin(9, 13);
        expect(rig.notes).toEqual([]);
        await ask("stop movie");
        expect(rig.notes).toEqual([[MCI_WINDOW, ABORTED, 1]]);
    });

    test("from and to are frames, and repeat starts again", async () => {
        await ask("play movie from 20 to 25 notify");
        await rig.run(1000);
        expect(rig.notes.splice(0)).toEqual([[MCI_WINDOW, SUCCESSFUL, 1]]);
        expect(await ask("status movie position")).toBe("25");
        await ask("set movie time format ms");
        expect(await ask("status movie position")).toBe("2500");
        await ask("play movie from 4500 repeat notify");
        await rig.run(3000);
        expect(rig.pictures.length).toBeGreaterThan(30);
        expect(await ask("status movie mode")).toBe("playing");
        expect(rig.notes).toEqual([]);
    });

    test("is drawn into the window at its own size until PUT gives it another place", async () => {
        const last = () => { const { x, y, w, h, srcW, srcH } = rig.pictures.at(-1)!; return [x, y, w, h, srcW, srcH]; };
        expect((await rig.command("movie", WINDOW, 0x10000, [MCI_POPUP])).error).toBe(0);
        await ask("play movie repeat");
        await rig.run(200);
        expect(last()).toEqual([10, 20, 320, 240, 320, 240]);
        // A structure has a RECT in it, whose last two fields are the size here.
        expect((await rig.command("movie", PUT, 0x50000, [40, 30, 160, 120])).error).toBe(0);
        await rig.run(200);
        expect(last()).toEqual([50, 50, 160, 120, 320, 240]);
        await ask("put movie source at 80 60 100 50");
        await rig.run(200);
        expect(last()).toEqual([50, 50, 160, 120, 100, 50]);
        await ask("put movie source");
        // The window cuts off what does not fit into it.
        await ask("put movie destination at 200 0 400 300");
        await rig.run(200);
        expect(last()).toEqual([210, 20, 200, 300, 160, 240]);
        await ask("put movie destination");
        await rig.run(200);
        expect(last()).toEqual([10, 20, 400, 300, 320, 240]);
        await ask("play movie fullscreen from 0");
        await rig.run(200);
        expect(last()).toEqual([0, 0, 640, 480, 320, 240]);
    });

    test("in a window of its own is at the place that the program chose", async () => {
        await ask("put movie window at 100 50 640 360");
        expect(await ask("where movie destination")).toBe("0 0 640 360");
        await ask("play movie");
        await rig.run(200);
        expect(rig.pictures.at(-1)).toMatchObject({ x: 100, y: 50, w: 640, h: 360 });
        const shown = rig.pictures.length;
        await ask("window movie state hide");
        await rig.run(500);
        expect(rig.pictures).toHaveLength(shown);
    });

    test("skipVideo is over at once and lets music play", async () => {
        rig.skipVideo = true;
        await ask("play movie notify");
        expect(rig.notes.splice(0)).toEqual([[MCI_WINDOW, SUCCESSFUL, 1]]);
        expect(await ask("status movie position")).toBe("50");
        await ask("open music.mpg alias song");
        await ask("play song notify");
        await rig.run(500);
        expect(await ask("status song mode")).toBe("playing");
        expect(rig.notes).toEqual([]);
        expect(rig.pictures).toEqual([]);
    });

    test("that nothing can decode does not open, and one that fails later ends", async () => {
        expect((await rig.text("open noise.mpg alias n")).error).toBe(277);
        expect((await rig.text("open noise.mpg type avivideo alias n")).error).toBe(296);
        rig.decoderOpening = Promise.reject(new Error("no memory"));
        await ask("play movie notify");
        await rig.run(10);
        expect(rig.notes).toEqual([[MCI_WINDOW, SUCCESSFUL, 1]]);
        expect(await ask("status movie mode")).toBe("stopped");
    });

    test("SETAUDIO needs sound", async () => {
        expect((await rig.text("setaudio movie volume to 500")).error).toBe(274);
        await ask("open talk.avi alias talk");
        await ask("setaudio talk volume to 500");
        expect(await ask("status talk volume")).toBe("500");
    });

    describe("with a waiting caller", () => {
        test("MCI_BREAK releases it with the key, and the play goes on", async () => {
            await ask("break movie on 27 wait");
            const play = rig.start("play movie wait notify");
            rig.input.down = 3;
            await rig.run(100);
            expect(play.done()).toBe(false);
            rig.input.down = 27;
            await rig.run(100);
            expect(play.done()).toBe(true);
            expect(await ask("status movie mode")).toBe("playing");
            expect(rig.notes).toEqual([]);
            await ask("break movie off notify");
            expect(rig.notes.splice(0)).toEqual([[MCI_WINDOW, SUCCESSFUL, 1]]);
            await rig.run(6000);
            expect(rig.notes).toEqual([[MCI_WINDOW, SUCCESSFUL, 1]]);
        });

        test("Ctrl+Break is the usual key, a stale press does not count, and test changes nothing", async () => {
            await ask("break movie on 27 test");
            const first = rig.start("play movie wait");
            rig.input.down = 27;
            await rig.run(100);
            expect(first.done()).toBe(false);
            rig.input.down = 3;
            await rig.run(100);
            expect(first.done()).toBe(true);
            rig.input.edge = 3;
            const second = rig.start("play movie wait");
            await rig.run(100);
            expect(second.done()).toBe(false);
            await ask("break movie off");
            rig.input.edge = 3;
            await rig.run(100);
            expect(second.done()).toBe(false);
            await ask("close movie");
            await rig.run(100);
            expect(second.done()).toBe(true);
        });

        test("only the flagged fields of the structure apply, and the window needs the focus", async () => {
            expect((await rig.command("movie", BREAK, 0x300 | WAIT, [113, 0x10010])).error).toBe(0);
            const play = rig.start("play movie wait");
            rig.input.edge = 113;
            await rig.run(100);
            rig.input.focus = 0x10010;
            await rig.run(100);
            expect(play.done()).toBe(false);
            rig.input.edge = 113;
            await rig.run(100);
            expect(play.done()).toBe(true);
            // Without the flag the window no longer matters.
            expect((await rig.command("movie", BREAK, 0x100 | NOTIFY, [113, 0x10010])).error).toBe(0);
            expect(rig.notes).toEqual([[MCI_WINDOW, SUCCESSFUL, 1]]);
            rig.input.focus = 0;
            const next = rig.start("play movie wait");
            await rig.run(100);
            rig.input.edge = 113;
            await rig.run(100);
            expect(next.done()).toBe(true);
        });

        test("a play from another place takes over: the decoder that was opening is closed", async () => {
            let ready!: () => void;
            rig.decoderOpening = new Promise<void>((resolve) => { ready = resolve; });
            const first = rig.start("play movie wait notify", 0x111);
            await rig.run(50);
            rig.decoderOpening = Promise.resolve();
            const second = rig.start("play movie from 5 wait notify", 0x222);
            await rig.run(50);
            expect(first.done()).toBe(true);
            expect(second.done()).toBe(false);
            expect(rig.notes.splice(0)).toEqual([[0x111, ABORTED, 1]]);
            ready();
            await rig.run(50);
            expect(videoEngine.open).toHaveBeenCalledTimes(2);
            expect(rig.movies.size).toBe(1);
            rig.mci.reset();
            await rig.run(50);
            expect(second.done()).toBe(true);
            expect(rig.movies.size).toBe(0);
            expect(rig.notes).toEqual([]);
        });

        test("a second play of the same range goes on with the first", async () => {
            const first = rig.start("play movie wait notify", 0x111);
            await rig.run(500);
            await ask("play movie notify");
            expect(rig.notes.splice(0)).toEqual([[0x111, SUPERSEDED, 1]]);
            await rig.run(5000);
            expect(first.done()).toBe(true);
            expect(videoEngine.open).toHaveBeenCalledTimes(1);
            expect(rig.notes).toEqual([[MCI_WINDOW, SUCCESSFUL, 1]]);
        });

        test("the whole movie, and its clock is the wait's", async () => {
            const started = rig.now;
            expect((await rig.command("movie", PLAY, WAIT)).error).toBe(0);
            expect(rig.now - started).toBeWithin(4900, 5300);
            expect(rig.virtualMs).toBeWithin(4900, 5300);
        });
    });
});
