import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { VirtualCdAudio, type CdTrack } from "../../src/worker/core/audio/virtual-cd";

const TRACK: CdTrack = {
    number: 1,
    isAudio: true,
    file: "C:\\music\\Track01.ogg",
    mimeType: "audio/ogg",
    startMs: 0,
    lengthMs: 60_000,
    lengthKnown: true,
};

let originalSelf: unknown;
let posted: any[];
let live: VirtualCdAudio[];

function makeCd(
    read: () => Promise<Uint8Array | null>,
    tracks: CdTrack[] = [{ ...TRACK }],
    probe?: (file: string) => number,
): VirtualCdAudio {
    const cd = new VirtualCdAudio();
    const state = cd as any;
    state.scanned = true;
    state.trackTable = tracks;
    // No live VFS behind these tracks: without a probe stub the TOC counts as already
    // completed, so geometry queries never reach probeDuration.
    if (probe) state.probeDuration = probe;
    else state.tocCompleted = true;
    state.readTrackBytes = read;
    live.push(cd);
    return cd;
}

async function drainPromises(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
}

beforeEach(() => {
    originalSelf = (globalThis as any).self;
    posted = [];
    live = [];
    (globalThis as any).self = {
        postMessage(message: any) {
            posted.push(message);
        },
    };
});

afterEach(() => {
    for (const cd of live) cd.reset();
    (globalThis as any).self = originalSelf;
});

describe("VirtualCdAudio host lifecycle", () => {
    test("pause during a cold read defers host playback until resume", async () => {
        let finishRead!: (data: Uint8Array) => void;
        const cd = makeCd(() => new Promise((resolve) => {
            finishRead = (data) => resolve(data);
        }));

        expect(cd.play(0, 10_000)).toBeGreaterThan(0);
        cd.pause();
        expect(cd.getMode()).toBe("paused");
        expect(posted.some((m) => m.type === "audio_play_encoded")).toBe(false);

        finishRead(new Uint8Array([1, 2, 3, 4]));
        await drainPromises();
        expect(posted.some((m) => m.type === "audio_play_encoded")).toBe(false);

        cd.resume();
        expect(cd.getMode()).toBe("playing");
        expect(posted.filter((m) => m.type === "audio_play_encoded")).toHaveLength(1);
        expect(posted.some((m) => m.type === "audio_resume")).toBe(false);
    });

    test("a pause goes to the host at once, and a resume lets the same sound go on", async () => {
        const cd = makeCd(async () => new Uint8Array([1, 2, 3, 4]));

        expect(cd.play(0, 10_000)).toBeGreaterThan(0);
        await drainPromises();
        const id = posted.find((m) => m.type === "audio_play_encoded").payload.id;

        cd.pause();
        expect(cd.handleAudioStarted(id)).toBe(true);
        expect(cd.handleAudioStarted(id + 1)).toBe(false);
        cd.resume();
        expect(posted.slice(1)).toEqual([
            { type: "audio_pause", payload: { id } },
            { type: "audio_resume", payload: { id } },
        ]);
    });
    test("a host playback error aborts the owned request and notifies listeners", async () => {
        const cd = makeCd(async () => new Uint8Array([1, 2, 3, 4]));
        const completions: Array<{ token: number; reason: string }> = [];
        cd.addCompletionListener((token, reason) => completions.push({ token, reason }));

        const token = cd.play(0, 10_000);
        await drainPromises();
        const play = posted.find((m) => m.type === "audio_play_encoded");
        expect(play).toBeDefined();

        expect(cd.handleAudioError(play.payload.id, "decode failed")).toBe(true);
        expect(cd.getMode()).toBe("stopped");
        expect(completions).toEqual([{ token, reason: "aborted" }]);
        expect(cd.handleAudioError(play.payload.id + 1, "foreign")).toBe(false);
    });

    test("a track that ends as the drive is paused is followed by the next one on resume", async () => {
        const cd = makeCd(async () => new Uint8Array([1, 2, 3, 4]), [
            { ...TRACK }, { ...TRACK, number: 2, file: "C:\\music\\Track02.ogg", startMs: 60_000 },
        ]);
        const completions: string[] = [];
        cd.addCompletionListener((_token, reason) => completions.push(reason));
        const sounds = () => posted.filter((m) => m.type === "audio_play_encoded").map((m) => m.payload);

        cd.play(50_000, 70_000);
        await drainPromises();
        // The first track plays until its file is over, the second one as far as was asked for.
        expect(sounds()[0]).toMatchObject({ startOffsetMs: 50_000, endOffsetMs: undefined });
        cd.pause();
        expect(cd.handleAudioEnded(sounds()[0].id)).toBe(true);
        await drainPromises();
        expect(sounds()).toHaveLength(1);
        cd.resume();
        await drainPromises();
        expect(sounds()[1]).toMatchObject({ startOffsetMs: 0, endOffsetMs: 10_000, origin: { name: "C:\\music\\Track02.ogg" } });
        expect(cd.currentTrackNumber()).toBe(2);
        cd.handleAudioEnded(sounds()[1].id);
        expect(completions).toEqual(["finished"]);
        expect(cd.positionMs()).toBe(70_000);
    });
    // The mid-track start offset is best-effort on the host (the seek may land before a
    // seekable range exists). Without the report back, positionMs() claims the requested
    // offset while the audio plays from the top.
    test("a host position report retimes the transport onto the achieved offset", async () => {
        const cd = makeCd(async () => new Uint8Array([1, 2, 3, 4]));

        expect(cd.play(30_000, 40_000)).toBeGreaterThan(0);
        await drainPromises();
        const play = posted.find((m) => m.type === "audio_play_encoded");
        expect(play.payload.startOffsetMs).toBe(30_000);
        expect(cd.positionMs()).toBeGreaterThanOrEqual(30_000);

        expect(cd.handleAudioPosition(play.payload.id, 0)).toBe(true);
        expect(cd.positionMs()).toBeLessThan(1_000);
        expect(cd.currentTrackNumber()).toBe(1);
        expect(cd.handleAudioPosition(play.payload.id + 1, 0)).toBe(false);

        // Later reports waited for the worker's turn: only a large difference counts.
        const { id, positionRateHz } = play.payload;
        cd.handleAudioPosition(id, positionRateHz * 0.4);
        expect(cd.positionMs()).toBeLessThan(300);
        cd.handleAudioPosition(id, positionRateHz * 5);
        expect(cd.positionMs()).toBeGreaterThanOrEqual(5_000);
    });
});

describe("VirtualCdAudio disc timeline", () => {
    const twoTracks = (): CdTrack[] => [
        { ...TRACK, number: 1, lengthMs: 300_000, lengthKnown: false },
        {
            ...TRACK, number: 2, file: "C:\\music\\Track02.ogg",
            startMs: 300_000, lengthMs: 200_000, lengthKnown: true,
        },
    ];

    // A refined length that does not move the start times leaves the ranges overlapping:
    // trackAt(track(N).startMs) then resolves to N-1 and every MCI/Miles position is
    // wrong for the rest of the session.
    test("a refined length moves the starts, and the running request with them", async () => {
        const tracks = twoTracks();
        const cd = makeCd(async () => new Uint8Array([1, 2, 3, 4]), tracks);
        (cd as any).refinePasses = 99; // no live VFS behind these tracks

        expect(cd.play(310_000, 500_000)).toBeGreaterThan(0);
        await drainPromises();
        const { id } = posted.find((m) => m.type === "audio_play_encoded").payload;

        // What the refine pass discovers: track 1 is really 400 s, not the 300 s fallback.
        tracks[0].lengthMs = 400_000;
        tracks[0].lengthKnown = true;
        (cd as any).recomputeStarts();

        expect(cd.track(2)!.startMs).toBe(400_000);
        expect(cd.trackAt(400_000)!.number).toBe(2);
        expect(cd.trackAt(399_999)!.number).toBe(1);
        expect(cd.discLengthMs()).toBe(600_000);
        expect(cd.positionMs()).toBeGreaterThanOrEqual(410_000);
        expect(cd.currentTrackNumber()).toBe(2);
        cd.handleAudioEnded(id);
        expect(cd.getMode()).toBe("stopped");
    });
    // The scan's sync probes are budgeted, so the refine pass is what turns fallback
    // lengths into real ones — it has to be reachable more than once, and has to stop.
    test("ensureDisc retries the refine pass while a length is unknown, then gives up", () => {
        const cd = makeCd(async () => null, [{ ...TRACK, lengthKnown: false }]);
        let calls = 0;
        (cd as any).refineDurations = async () => {
            calls++;
            (cd as any).refinePasses++;
        };
        for (let i = 0; i < 8; i++) cd.getMode();
        expect(calls).toBe(3);
    });

    // What the budgeted scan leaves behind on a 43-track rip: the first tracks probed,
    // the rest at the 300 s fallback.
    const partlyProbed = (): CdTrack[] => [
        { ...TRACK, number: 1, isAudio: false, file: "", mimeType: "", lengthMs: 0 },
        { ...TRACK, number: 2, file: "C:\\MUSIC\\Track02.ogg", startMs: 0, lengthMs: 60_000 },
        { ...TRACK, number: 3, file: "C:\\MUSIC\\Track03.ogg", startMs: 60_000, lengthMs: 300_000, lengthKnown: false },
        { ...TRACK, number: 4, file: "C:\\MUSIC\\Track04.ogg", startMs: 360_000, lengthMs: 300_000, lengthKnown: false },
    ];
    const realLengths: Record<string, number> = {
        "C:\\MUSIC\\Track03.ogg": 90_000,
        "C:\\MUSIC\\Track04.ogg": 45_000,
    };

    test("mode and count queries do not complete the TOC", () => {
        const probed: string[] = [];
        const cd = makeCd(async () => null, partlyProbed(), (file) => { probed.push(file); return realLengths[file] ?? 0; });
        (cd as any).refinePasses = 99;
        expect(cd.getMode()).toBe("stopped");
        expect(cd.numberOfTracks()).toBe(4);
        expect(cd.hasMedia()).toBe(true);
        expect(probed).toEqual([]);
    });

    // A guest reads a span once and plays it later. The span must already be the final
    // one: a fallback start past the real end of the disc plays nothing.
    test("the first geometry query reports final lengths, probing each unknown track once", () => {
        const probed: string[] = [];
        const cd = makeCd(async () => null, partlyProbed(), (file) => { probed.push(file); return realLengths[file] ?? 0; });
        (cd as any).refinePasses = 99;

        const t4 = cd.track(4)!;
        expect(t4.startMs).toBe(150_000);
        expect(t4.lengthMs).toBe(45_000);
        expect(t4.lengthKnown).toBe(true);
        expect(cd.track(3)!.startMs).toBe(60_000);
        expect(cd.discLengthMs()).toBe(195_000);
        expect(probed).toEqual(["C:\\MUSIC\\Track03.ogg", "C:\\MUSIC\\Track04.ogg"]);

        cd.track(2); cd.trackAt(0); cd.audioTracks(); cd.discLengthMs();
        expect(probed).toHaveLength(2);
    });

    test("a span read from the TOC plays that track from its start to its end", async () => {
        const cd = makeCd(async () => new Uint8Array([1, 2, 3, 4]), partlyProbed(),
            (file) => realLengths[file] ?? 0);
        (cd as any).refinePasses = 99;

        // AIL_redbook_track_info, then AIL_redbook_play with the same numbers.
        const t4 = cd.track(4)!;
        expect(cd.play(t4.startMs, t4.startMs + t4.lengthMs)).toBeGreaterThan(0);
        expect(cd.currentTrackNumber()).toBe(4);
        await drainPromises();
        const play = posted.find((m) => m.type === "audio_play_encoded");
        expect(play.payload.startOffsetMs).toBe(0);
        expect(play.payload.endOffsetMs).toBeUndefined();
        cd.handleAudioEnded(play.payload.id);
        expect(cd.getMode()).toBe("stopped");
    });

    test("a track that cannot be probed keeps the fallback and is not re-probed per query", () => {
        let probes = 0;
        const cd = makeCd(async () => null, partlyProbed(), (file) => {
            probes++;
            return file.endsWith("Track03.ogg") ? 90_000 : 0;
        });
        (cd as any).refinePasses = 99;

        expect(cd.track(4)!.lengthMs).toBe(300_000);
        expect(cd.track(4)!.lengthKnown).toBe(false);
        expect(cd.track(4)!.startMs).toBe(150_000);
        cd.track(4); cd.discLengthMs();
        expect(probes).toBe(2);
    });

    test("a new disc completes its TOC again", () => {
        let probes = 0;
        const cd = makeCd(async () => null, partlyProbed(), (file) => { probes++; return realLengths[file] ?? 0; });
        (cd as any).refinePasses = 99;
        cd.track(4);
        expect(probes).toBe(2);

        cd.invalidateDisc();
        const state = cd as any;
        state.scanned = true;
        state.trackTable = partlyProbed();
        state.refinePasses = 99;
        expect(cd.track(4)!.startMs).toBe(150_000);
        expect(probes).toBe(4);
    });

    test("a disc whose lengths are all known never re-probes", () => {
        const cd = makeCd(async () => null, [{ ...TRACK }]);
        let calls = 0;
        (cd as any).refineDurations = async () => { calls++; };
        for (let i = 0; i < 4; i++) cd.getMode();
        expect(calls).toBe(0);
    });
});
