import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { MidiRouter } from "../../src/worker/core/audio/midi-router";
import { parseSmfSong, smfMsAt, smfTickAt } from "../../src/worker/core/audio/smf-events";
import { SmfPlayer } from "../../src/worker/core/audio/smf-player";
import { MCI_WINDOW, MciRig } from "./helpers/mci-rig";

function vlq(n: number): number[] {
    const out = [n & 0x7f];
    while ((n >>= 7) > 0) out.unshift((n & 0x7f) | 0x80);
    return out;
}

function track(events: Array<[number, number[]]>): number[] {
    const body = events.flatMap(([delta, bytes]) => [...vlq(delta), ...bytes]);
    return [0x4d, 0x54, 0x72, 0x6b, (body.length >>> 24) & 0xff, (body.length >>> 16) & 0xff, (body.length >>> 8) & 0xff, body.length & 0xff, ...body];
}

function smf(division: number, tracks: number[][]): Uint8Array {
    return new Uint8Array([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, tracks.length, division >> 8, division & 0xff, ...tracks.flat()]);
}

const SONG = smf(96, [
    track([[0, [0xff, 0x51, 3, 0x07, 0xa1, 0x20]], [96, [0xff, 0x51, 3, 0x03, 0xd0, 0x90]], [96, [0xff, 0x2f, 0]]]),
    track([[0, [0xc0, 5]], [0, [0x90, 60, 100]], [48, [60, 0]], [48, [0x90, 62, 90]], [96, [0x80, 62, 0]],
        [0, [0xf0, 5, 0x7e, 0x7f, 0x09, 0x01, 0xf7]], [0, [0xff, 0x2f, 0]]]),
]);

describe("Standard MIDI files as timed events", () => {
    test("tracks merge in time order, tempo changes rescale, running status and sysex survive", () => {
        const song = parseSmfSong(SONG)!;
        expect(song.tracks).toBe(2);
        expect(song.events.map((e) => [Math.round(e.ms), e.message & 0xffffff])).toEqual([
            [0, 0x05c0], [0, 0x643c90], [250, 0x003c90], [500, 0x5a3e90], [750, 0x003e80], [750, 0],
        ]);
        expect([...song.events[5]!.sysex!]).toEqual([0xf0, 0x7e, 0x7f, 0x09, 0x01, 0xf7]);
        expect(song.lengthMs).toBe(750);
    });

    test("ticks and milliseconds follow the tempo", () => {
        const song = parseSmfSong(SONG)!;
        expect([48, 96, 144, 192].map(tick => smfMsAt(song, tick))).toEqual([250, 500, 625, 750]);
        expect([250, 500, 625, 750].map(ms => smfTickAt(song, ms))).toEqual([48, 96, 144, 192]);
    });

    test("an RMID wrapper is unwrapped; anything else is not a song", () => {
        const data = [0x64, 0x61, 0x74, 0x61, SONG.length & 0xff, (SONG.length >> 8) & 0xff, 0, 0, ...SONG];
        const size = 4 + data.length;
        const rmid = new Uint8Array([0x52, 0x49, 0x46, 0x46, size & 0xff, (size >> 8) & 0xff, 0, 0, 0x52, 0x4d, 0x49, 0x44, ...data]);
        expect(parseSmfSong(rmid)!.events).toHaveLength(6);
        expect(parseSmfSong(new Uint8Array(32))).toBeNull();
    });
});

describe("the SMF player", () => {
    test("events go out at their song time, seek chases controllers, the end fires once", () => {
        const router = new MidiRouter(22050, 8);
        const sent: Array<[number, number]> = [];
        spyOn(router, "shortMessage").mockImplementation((m, at) => { sent.push([m & 0xffffff, at]); });
        const player = new SmfPlayer(parseSmfSong(SONG)!, router);
        let ended = 0;
        player.play(1000, 0, () => ended++);
        player.tick(1100);
        expect(sent).toEqual([[0x05c0, 1000], [0x643c90, 1000]]);
        expect(player.positionAt(1100)).toBe(100);
        sent.length = 0;
        player.tick(1800);
        expect(sent.slice(0, 3).map(([m, at]) => [m, Math.round(at)])).toEqual([[0x003c90, 1250], [0x5a3e90, 1500], [0x003e80, 1750]]);
        expect(ended).toBe(1);
        expect(player.playing).toBe(false);
        player.tick(1900);
        expect(ended).toBe(1);
        sent.length = 0;
        player.seek(600);
        expect(sent.map(([m]) => m)).toEqual([0x05c0]);
        expect(player.positionAt(0)).toBe(600);
    });
});

describe("MCI sequencer device", () => {
    let rig: MciRig;
    beforeEach(() => { rig = new MciRig({ "song.mid": SONG, "noise.mid": new Uint8Array(64) }); });
    afterEach(() => rig.dispose());

    const ask = async (line: string): Promise<string> => {
        const { error, value } = await rig.text(line);
        expect(error).toBe(0);
        return value;
    };

    test("open, status, play with notify, end, close", async () => {
        await ask("open song.mid type sequencer alias music");
        // A quarter note is four song pointers, whatever its tempo.
        expect(await ask("status music length")).toBe("8");
        expect(await ask("status music tempo")).toBe("120");
        await ask("seek music to 6");
        expect(await ask("status music tempo")).toBe("240");
        await ask("set music time format ms");
        expect(await ask("status music position")).toBe("625");
        expect(await ask("status music length")).toBe("750");
        expect(await ask("status music mode")).toBe("stopped");
        await ask("play music from 0 notify");
        expect(await ask("status music mode")).toBe("playing");
        await rig.run(300);
        expect(await ask("status music position")).toBe("300");
        expect(rig.notes).toEqual([]);
        await rig.run(600);
        expect(rig.notes).toEqual([[MCI_WINDOW, 1, 1]]);
        expect(await ask("status music mode")).toBe("stopped");
        await ask("close music");
        expect(rig.synthesizers).toBe(0);
        expect((await rig.text("status music mode")).error).toBe(263);
    });

    test("a tempo of the program changes the speed and not the length", async () => {
        await ask("open song.mid alias music");
        await ask("set music time format ms");
        await ask("set music tempo 60");
        expect(await ask("status music length")).toBe("750");
        await ask("play music notify");
        await rig.run(1000);
        expect(await ask("status music position")).toBe("500");
        await rig.run(400);
        expect(rig.notes).toEqual([]);
        await rig.run(200);
        expect(rig.notes).toEqual([[MCI_WINDOW, 1, 1]]);
    });

    test("a pause ends the notification, and a play goes on from there", async () => {
        await ask("open song.mid alias music");
        await ask("set music time format ms");
        await ask("play music notify");
        await rig.run(200);
        await ask("pause music");
        expect(rig.notes.splice(0)).toEqual([[MCI_WINDOW, 4, 1]]);
        await rig.run(1000);
        expect(await ask("status music position")).toBe("200");
        expect((await rig.text("resume music")).error).toBe(274);
        await ask("play music wait");
        expect(await ask("status music position")).toBe("750");
    });

    test("a file that has to be waited for opens when the call is made again", async () => {
        rig.readsAtOnce = false;
        expect(await ask("open C:\\WINDOWS\\song.mid alias music")).toBe("1");
        const { error, block } = await rig.command(0, 0x803, 0x200, [0xfeed, 0, "song.mid", 0]);
        expect([error, block[0]]).toEqual([0, 2]);
        expect(await ask("status song.mid mode")).toBe("stopped");
        await ask("close all");
        expect(rig.synthesizers).toBe(0);
    });

    test("modules of ours do not wait: the file is missing for them", () => {
        rig.readsAtOnce = false;
        expect(rig.mci.executeString("open song.mid alias music")).toEqual({ error: 275, value: "" });
        rig.readsAtOnce = true;
        expect(rig.mci.executeString("open song.mid alias music")).toEqual({ error: 0, value: "1" });
    });

    test("a missing file or a non-MIDI file fails the open and leaves no device", async () => {
        expect((await rig.text("open nothere.mid alias x")).error).toBe(275);
        expect((await rig.text("open noise.mid alias x")).error).toBe(296);
        expect((await rig.text("status x mode")).error).toBe(263);
        expect(rig.synthesizers).toBe(0);
    });
});
