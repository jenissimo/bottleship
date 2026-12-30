import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import "../../src/worker/core/system";
import { resetGmBankForTests } from "../../src/worker/core/audio/gm-bank";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { System } from "../../src/worker/core/system";
import { Quartz } from "../../src/worker/modules/quartz";
import { FilterGraphObject } from "../../src/worker/modules/quartz/com-objects";
import { EC_COMPLETE, FilterState, IID_IMediaEvent, TIME_FORMAT_FRAME } from "../../src/worker/modules/quartz/constants";
import { CaptureRefusal, newObjectGraph, restoreObjectGraph } from "../../src/worker/savestate/object-codecs";
import { savestateParticipants } from "../../src/worker/savestate/participant";
import { decodeValue, encodeValue, type SaveValue } from "../../src/worker/savestate/value-codec";
import { ascii, chunk, i16, i32, list, riff, u16, u32 } from "./dmusic-fixtures";
import { preserveComReleaseTracking, preserveSavestateParticipants } from "./helpers/scoped-process-state";

preserveSavestateParticipants();
preserveComReleaseTracking();

type Posted = { type: string; payload: Record<string, unknown> };
type Internals = Record<string, unknown>;

const MP3 = [0xff, 0xfb, 1, 2];
/** One track: a note at once, its end after 240 ticks of 480 (250 ms). */
const MIDI = new Uint8Array([
    ...ascii("MThd"), 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0,
    ...ascii("MTrk"), 0, 0, 0, 13, 0, 0x90, 60, 100, 0x81, 0x70, 0x80, 60, 0, 0, 0xff, 0x2f, 0,
]);

function bank(): Uint8Array {
    const sine = Int16Array.from({ length: 400 }, (_, i) => Math.round(Math.sin((2 * Math.PI * i) / 50) * 20000));
    const wave = list("wave",
        chunk("fmt ", u16(1, 1), u32(22050, 44100), u16(2, 16)),
        chunk("wsmp", u32(20), u16(60), i16(0), i32(0), u32(0, 1), u32(16, 0, 0, 400)),
        chunk("data", new Uint8Array(sine.buffer)));
    const piano = list("ins ",
        chunk("insh", u32(1, 0, 0)),
        list("lrgn", list("rgn ", chunk("rgnh", u16(0, 127, 0, 127, 0, 0)), chunk("wlnk", u16(0, 0), u32(1, 0)))));
    return riff("DLS ", chunk("colh", u32(1)), list("lins", piano), chunk("ptbl", u32(8, 1), u32(0)), list("wvpl", wave));
}

let now = 1000;
let undo: Array<() => void> = [];
const posted: Posted[] = [];
const take = (): Posted[] => posted.splice(0);

/** A restore resumes every graph of the process, so none may outlive its test. */
function dropGraphs(): void {
    const provider = SystemResourceProvider.getInstance();
    for (const obj of provider.getAllComObjects()) if (obj instanceof FilterGraphObject) provider.unregisterComObject(obj.handle);
}

beforeEach(() => {
    dropGraphs();
    now = 1000;
    posted.length = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    const scope = globalThis as unknown as { postMessage?: unknown };
    const post = scope.postMessage;
    scope.postMessage = (message: Posted) => { posted.push(message); };
    undo = [() => clock.mockRestore(), () => { scope.postMessage = post; }];
    FilterGraphObject.registerSavestateCodec();
});
afterEach(() => {
    dropGraphs();
    for (const back of undo) back();
});

/** The bank that a MIDI file is rendered with, as the guest's GM.DLS; without one there is none at all. */
function gmBank(onDisk: boolean): void {
    const bytes = bank();
    const system = System.getInstance() as unknown as Internals;
    const files = system.fileSystem;
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("{}")) as never);
    resetGmBankForTests();
    system.fileSystem = {
        getFileSize: (path: string) => onDisk && path.toUpperCase().endsWith("DRIVERS\\GM.DLS") ? bytes.length : -1,
        openSync: () => ({ at: 0 }),
        readSync: (file: { at: number }, size: number) => { const out = bytes.subarray(file.at, file.at + size); file.at += out.length; return out; },
    };
    undo.push(() => { system.fileSystem = files; fetched.mockRestore(); resetGmBankForTests(); });
}

function song(): FilterGraphObject {
    const graph = new FilterGraphObject(0x1000);
    graph.prepareAudio(Uint8Array.from(MP3), "audio/mpeg", 22050, 21, "music/theme.mp3");
    graph.setAudioVolume(-2000);
    graph.setAudioBalance(5000);
    return graph;
}

function save(graph: FilterGraphObject) {
    const saved = newObjectGraph();
    const ref = saved.ref(graph, "com");
    const objects = decodeValue(encodeValue(saved.objects as unknown as SaveValue)) as unknown as typeof saved.objects;
    return { blobs: saved.blobs, load: () => restoreObjectGraph(objects, saved.blobs).object(ref) as FilterGraphObject };
}

describe("quartz filter graphs in a savestate", () => {
    test("every field of a graph is saved, or belongs to an open movie, a wait or a render", () => {
        const base = ["_refCount", "_handle", "_iid", "_vtableAddress", "_ifaceRefs", "_liveIfaces", "_destroyed", "_zeroRefKeptLogged"];
        const kept = [
            "state", "videoWidth", "videoHeight", "videoFps", "videoFrameCount", "audio", "midiSource", "audioStopTime", "audioPrerollTime",
            "audioVolume", "audioBalance", "seekTimeFormat", "subObjects", "notifyHwnd", "notifyMsg", "notifyInstanceData", "videoOwnerHwnd",
            "completionNotified", "eventQueue", "completionEventRaised",
        ];
        const refused = ["engineHandle", "frameDecodeCount", "videoRoutingOpen", "playbackTimer", "frameInterval", "nextFrameDeadline", "completionResolvers"];
        const guarded = ["renderVersion"];
        expect(Object.keys(new FilterGraphObject(0)).sort()).toEqual([...base, ...kept, ...refused, ...guarded].sort());
    });

    test("the values a game set and the events it has not read yet survive", () => {
        const graph = new FilterGraphObject(0x1000);
        Object.assign(graph, {
            videoWidth: 640, videoHeight: 480, videoFps: 25, videoFrameCount: 50, audioStopTime: 3, audioPrerollTime: 1,
            seekTimeFormat: TIME_FORMAT_FRAME, notifyInstanceData: -7, videoOwnerHwnd: 0x10010,
        });
        graph.subObjects.set(IID_IMediaEvent, 0x1040);
        graph.addRef();
        graph.markCompleted();
        const back = save(graph).load();
        expect(back).not.toBe(graph);
        expect(back.handle).toBe(graph.handle);
        expect(back.vtableAddress).toBe(0x1000);
        expect(back).toMatchObject({
            state: FilterState.COMPLETED, videoWidth: 640, videoHeight: 480, videoFps: 25, videoFrameCount: 50, audioStopTime: 3,
            audioPrerollTime: 1, seekTimeFormat: TIME_FORMAT_FRAME, notifyInstanceData: -7, videoOwnerHwnd: 0x10010,
        });
        expect([...back.subObjects]).toEqual([[IID_IMediaEvent, 0x1040]]);
        expect(back.getMediaPositionSeconds()).toBe(2);
        back.markCompleted();
        expect(back.dequeueEvent()?.code).toBe(EC_COMPLETE);
        expect(back.dequeueEvent()).toBeNull();
        expect(back.release()).toBe(1);
    });

    test("playing music goes on at the saved position with its volume, balance and rate", async () => {
        const graph = song();
        graph.setAudioRate(2);
        graph.startPlayback();
        graph.handleAudioStarted(take()[0]!.payload.id as number);
        now += 3000;
        const saved = save(graph);
        now += 60_000;
        const back = saved.load();
        expect(take()).toEqual([]);
        await back.resumeAfterRestore();
        const [play] = take();
        expect(play).toMatchObject({
            type: "audio_play_encoded",
            payload: { mimeType: "audio/mpeg", playbackRate: 2, positionRateHz: 22050, volume: 0.1, pan: 0.5, origin: { api: "DirectShow", name: "music/theme.mp3" } },
        });
        expect([...(play!.payload.data as Uint8Array)]).toEqual(MP3);
        const id = play!.payload.id as number;
        back.handleAudioStarted(id);
        expect(take()).toEqual([{ type: "audio_seek", payload: { id, timeMs: 6000 } }]);
        back.handleAudioEnded(id);
        expect(back.dequeueEvent()?.code).toBe(EC_COMPLETE);
    });

    test("paused music stays silent until the game runs it again", async () => {
        const graph = song();
        graph.startPlayback();
        now += 4000;
        graph.pausePlayback();
        take();
        const back = save(graph).load();
        await back.resumeAfterRestore();
        now += 5000;
        expect(take()).toEqual([]);
        expect(back.state).toBe(FilterState.PAUSED);
        expect(back.getMediaPositionSeconds()).toBeCloseTo(4);
        back.startPlayback();
        const [play] = take();
        back.handleAudioStarted(play!.payload.id as number);
        expect(take()).toEqual([{ type: "audio_seek", payload: { id: play!.payload.id, timeMs: 4000 } }]);
    });

    test("a MIDI file is saved instead of the wave rendered from it, and is rendered again", async () => {
        gmBank(true);
        const graph = new FilterGraphObject(0x1000);
        graph.prepareAudio(new Uint8Array(4096), "audio/wav", 32000, 0.25);
        graph.midiSource = MIDI.slice();
        graph.startPlayback();
        take();
        now += 100;
        const saved = save(graph);
        expect([...saved.blobs.values()].map(blob => [...blob])).toEqual([[...MIDI]]);
        const back = saved.load();
        expect(back.audioBytes).toBeNull();
        await back.resumeAfterRestore();
        const [play] = take();
        expect(play!.payload).toMatchObject({ mimeType: "audio/wav", stream: true, startOffsetMs: 100, positionRateHz: 32000 });
        const wave = play!.payload.data as Uint8Array;
        expect(wave.length).toBe(44 + 0.25 * 32000 * 4);
        expect(new Int16Array(wave.slice(44).buffer).some(sample => Math.abs(sample) > 100)).toBe(true);
    });

    test("a MIDI file that cannot be rendered fails the restore by name", async () => {
        gmBank(false);
        const graph = new FilterGraphObject(0x1000);
        graph.prepareAudio(new Uint8Array(4096), "audio/wav", 32000, 0.25);
        graph.midiSource = MIDI.slice();
        await expect(save(graph).load().resumeAfterRestore()).rejects.toThrow("quartz: the MIDI file of the save could not be rendered");
    });

    test("an open movie and a wait for its end are refused by name; a finished movie is not", () => {
        for (const state of [FilterState.STOPPED, FilterState.RUNNING, FilterState.PAUSED]) {
            const movie = Object.assign(new FilterGraphObject(0), { engineHandle: 5, state });
            expect(() => save(movie)).toThrow(new CaptureRefusal("quartz: a movie is open"));
            movie.engineHandle = 0;
        }
        const waiting = song();
        waiting.startPlayback();
        void waiting.waitForCompletion(null);
        expect(() => save(waiting)).toThrow(new CaptureRefusal("quartz: a thread waits for the end of the media"));
        const finished = Object.assign(new FilterGraphObject(0), { engineHandle: 5, videoFps: 10, videoFrameCount: 30 });
        finished.markCompleted();
        const back = save(finished).load();
        finished.engineHandle = 0;
        expect(back.engineHandle).toBe(0);
        expect(back.getMediaPositionSeconds()).toBe(3);
    });

    test("the module is covered, and its restore resumes every graph", async () => {
        expect(savestateParticipants.coveredModules().has("quartz")).toBe(false);
        const quartz = new Quartz();
        const remove = quartz.registerSavestate();
        try {
            expect(savestateParticipants.coveredModules().has("quartz")).toBe(true);
            const resumed: FilterGraphObject[] = [];
            const graphs = [song(), song()];
            for (const graph of graphs) graph.resumeAfterRestore = async () => { resumed.push(graph); };
            const participant = savestateParticipants.all().find(({ id }) => id === "quartz")!;
            await participant.restore(null, undefined as never);
            expect(new Set(resumed)).toEqual(new Set(graphs));
        } finally {
            remove();
        }
    });
});
