/** A game that lost sound must be named with what it lost, and an ordinary second run must pass. */
import { describe, expect, test } from "bun:test";
import type { SoundApi, SoundCounts, SoundRecord } from "../../src/audio/sound-ledger";
import { compareSound, describeSound, type SoundRun } from "../harness/sound-check";

const sound = (heardMs: number, rmsMilli: number, more: Partial<SoundCounts> = {}): SoundCounts =>
    ({ sources: 4, starts: 4, heard: heardMs > 0 ? 4 : 0, heardMs, peakMilli: rmsMilli * 4, rmsMilli, ...more });

type Parts = { output?: SoundCounts; apis?: Partial<Record<SoundApi, SoundCounts>>; sounds?: [SoundApi, string, SoundCounts][]; failures?: [SoundApi, string, string][] };

/** Music through MCI over effects through DirectSound, the way Sonic 666 plays. */
function record(parts: Parts = {}, more: Partial<SoundRecord> = {}): SoundRecord {
    const apis = parts.apis ?? { MCI: sound(60_000, 150), DirectSound: sound(9_000, 200) };
    return {
        measuredMs: 80_000, contextState: "running", volume: 1, muted: false, unlisted: 0,
        output: parts.output ?? sound(62_000, 180),
        apis: Object.entries(apis).map(([api, row]) => ({ api: api as SoundApi, ...row })),
        sounds: (parts.sounds ?? [["MCI", "C:\\GAME\\MUSIC\\01.mp3", sound(60_000, 150)]]).map(([api, name, row]) => ({ api, name, ...row })),
        failures: (parts.failures ?? []).map(([api, name, reason]) => ({ api, name, reason, count: 1 })),
        ...more,
    };
}

const run = (sound: SoundRecord | null, ended?: string): SoundRun => ({ game: "sonic", ended, sound });
const losses = (before: SoundRecord[], after: SoundRun) => compareSound(before.map(r => run(r)), after).filter(f => f.level === "loss").map(f => f.text);
const notes = (before: SoundRecord[], after: SoundRun) => compareSound(before.map(r => run(r)), after).filter(f => f.level === "note").map(f => f.text);

describe("a loss is named", () => {
    test("music gone while the effects still reach full level", () => {
        const after = record({ output: sound(9_000, 200, { peakMilli: 1226 }), apis: { DirectSound: sound(9_000, 200) }, sounds: [], failures: [["MCI", "C:\\GAME\\MUSIC\\01.mp3", "open failed: MCI error 277"]] });
        expect(losses([record()], run(after))).toEqual([
            "newly fails: MCI C:\\GAME\\MUSIC\\01.mp3 (open failed: MCI error 277)",
            "the mixed output was heard for 9.0 s, before for 62.0 s",
            "MCI went silent: it was started 4 times before, never now",
        ]);
        expect(notes([record()], run(after))).toEqual(["MCI C:\\GAME\\MUSIC\\01.mp3 was not played: it was started 4 times before, never now"]);
    });

    test("an API and a file that still start but deliver silence", () => {
        const mute = sound(0, 0);
        const after = record({ apis: { MCI: mute, DirectSound: sound(9_000, 200) }, sounds: [["MCI", "D:\\music\\01.MP3", mute]] });
        expect(losses([record()], run(after))).toEqual([
            "MCI went silent: started 4 times, but nothing was audible",
            "MCI C:\\GAME\\MUSIC\\01.mp3 went silent: started 4 times, but nothing was audible",
        ]);
    });

    test("one part that got quieter under an unchanged output", () => {
        const after = record({ apis: { MCI: sound(60_000, 70), DirectSound: sound(9_000, 200) }, sounds: [] });
        expect(losses([record()], run(after))).toEqual(["MCI got quieter: RMS 70, before 150 (thousandths of full scale)"]);
    });

    test("much less sound than the shorter time of the run explains", () => {
        const after = record({ output: sound(11_000, 180), apis: { MCI: sound(11_000, 150), DirectSound: sound(3_000, 200) }, sounds: [] }, { measuredMs: 40_000 });
        expect(losses([record()], run(after))).toEqual([
            "the mixed output was heard for 11.0 s, before for 31.0 s in as much time",
            "MCI was heard for 11.0 s, before for 30.0 s in as much time",
        ]);
    });

    test("one more broken or mute file among temporary files, whose names change every run", () => {
        const temp = (n: number, row: SoundCounts): [SoundApi, string, SoundCounts] => ["MCI", `C:\\TEMP\\gm_ttt_${n}\\a${n}.mp3`, row];
        const before = record({ sounds: [temp(1, sound(9_000, 100)), temp(2, sound(9_000, 100))], failures: [["MCI", "C:\\TEMP\\gm_ttt_1\\a5.mp3", "bad file"]] });
        const same = record({ sounds: [temp(7, sound(9_000, 100)), temp(8, sound(9_000, 100))], failures: [["MCI", "C:\\TEMP\\gm_ttt_7\\a6.mp3", "bad file"]] });
        expect(losses([before], run(same))).toEqual([]);
        const worse = record({
            sounds: [temp(7, sound(9_000, 100)), temp(8, sound(0, 0))],
            failures: [["MCI", "C:\\TEMP\\gm_ttt_7\\a6.mp3", "bad file"], ["MCI", "C:\\TEMP\\gm_ttt_7\\a9.mp3", "bad file"]],
        });
        expect(losses([before], run(worse))).toEqual([
            "newly fails: MCI C:\\TEMP\\gm_ttt_7\\a6.mp3 (bad file)",
            "newly fails: MCI C:\\TEMP\\gm_ttt_7\\a9.mp3 (bad file)",
            "MCI C:\\TEMP\\gm_ttt_8\\a8.mp3 started 4 times, but nothing was audible",
        ]);
    });

    test("a silent game", () => {
        const after = record({ output: sound(0, 0), apis: {}, sounds: [] });
        expect(losses([record()], run(after))).toContain("the whole game is silent");
    });

    test("a game that stopped early", () => {
        expect(losses([record()], run(record(), "process_exit"))).toEqual(["the game stopped early: process_exit"]);
        expect(compareSound([run(record(), "process_exit")], run(record(), "process_exit"))).toEqual([]);
    });
});

describe("nothing to compare is not a pass", () => {
    test.each([
        ["no record", null, "no sound was measured (no record)"],
        ["a context that never ran", record({}, { measuredMs: 0, contextState: "suspended" }), "no sound was measured (audio context suspended)"],
        ["another volume", record({}, { volume: 0.3 }), "not comparable: master volume 0.3 differs from the earlier run"],
    ])("%s", (_, after, text) => {
        expect(losses([record()], run(after))).toEqual([text]);
    });

    test("a run whose audio clock was slow, now or before", () => {
        const slow = { ...run(record()), audioClock: 0.66 }, good = { ...run(record()), audioClock: 0.99 };
        expect(compareSound([good], slow)).toEqual([{ level: "loss", text: "not comparable: the audio clock ran at 66% of real time (a busy PC, or a mixer that is too slow)" }]);
        expect(compareSound([slow], good)).toEqual([{ level: "loss", text: "no usable earlier run to compare with" }]);
        expect(compareSound([slow, good], good)).toEqual([]);
        expect(compareSound([good], { ...good, audioClock: 0.89 })).toEqual([{ level: "note", text: "the audio clock ran at 89% of real time (a busy PC, or a mixer that is too slow)" }]);
    });

    test("no earlier run", () => {
        expect(losses([], run(record()))).toEqual(["no usable earlier run to compare with"]);
        expect(losses([record({}, { measuredMs: 0 })], run(record()))).toEqual(["no usable earlier run to compare with"]);
    });
});

describe("ordinary differences between two runs pass", () => {
    test("the same record", () => {
        expect(compareSound([run(record())], run(record()))).toEqual([]);
    });

    test("another scene: less time, other levels, a track that was not reached", () => {
        const after = record({
            output: sound(45_000, 120), apis: { MCI: sound(40_000, 100), DirectSound: sound(5_000, 110) },
            sounds: [["MCI", "C:\\GAME\\MUSIC\\02.mp3", sound(40_000, 100)]],
        });
        expect(losses([record()], run(after))).toEqual([]);
        expect(notes([record()], run(after))).toEqual(["MCI C:\\GAME\\MUSIC\\01.mp3 was not played: it was started 4 times before, never now"]);
    });

    test("a run that was measured for less time, or for more", () => {
        const half = record({ output: sound(29_000, 180), apis: { MCI: sound(28_000, 150), DirectSound: sound(4_000, 200) }, sounds: [] }, { measuredMs: 40_000 });
        expect(losses([record()], run(half))).toEqual([]);
        expect(losses([half], run(record()))).toEqual([]);
        // A longer run owes no more than the earlier one played.
        expect(losses([half], run({ ...half, measuredMs: 80_000 }))).toEqual([]);
    });

    test("a file that already failed before, by whatever path", () => {
        const before = record({ failures: [["MCI", "C:\\GAME\\intro.wma", "open failed"]] });
        const after = run(record({ failures: [["MCI", ".\\INTRO.WMA", "open failed"]] }));
        expect(losses([before], after)).toEqual([]);
        expect(notes([before], after)).toEqual(["still fails: MCI .\\INTRO.WMA (open failed)"]);
    });

    test("what only one of several earlier runs played, or played that loud, is not expected", () => {
        const second = record({ output: sound(30_000, 90), apis: { MCI: sound(28_000, 80) } });
        const after = record({ output: sound(20_000, 60), apis: { MCI: sound(20_000, 50) }, sounds: [] });
        expect(losses([record()], run(after))).not.toEqual([]);
        expect(losses([record(), second], run(after))).toEqual([]);
    });
});

test("the summary names every API and every failure", () => {
    expect(describeSound(record({ failures: [["PlaySound", "ding.wav", "not supported"]] }))).toEqual([
        "output: peak 720, RMS 180, heard 62.0 s of 80.0 s",
        "MCI: 4 of 4 starts heard, 60.0 s, peak 600, RMS 150",
        "DirectSound: 4 of 4 starts heard, 9.0 s, peak 800, RMS 200",
        "failed: PlaySound ding.wav (not supported, 1 times)",
    ]);
    expect(describeSound(null)).toEqual(["no sound was measured"]);
});
