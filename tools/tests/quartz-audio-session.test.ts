/**
 * The encoded-audio half of a DirectShow graph, pinned at its two edges: the messages the host
 * AudioEngine gets, and the position/state/events the guest reads back.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import "../../src/worker/core/system";
import { FilterGraphObject } from "../../src/worker/modules/quartz/com-objects";
import { FilterState } from "../../src/worker/modules/quartz/constants";

type Posted = { type: string; payload?: Record<string, unknown> };

describe("quartz encoded audio", () => {
    const posted: Posted[] = [];
    let now = 1000;
    let restore: Array<() => void> = [];

    beforeEach(() => {
        posted.length = 0;
        now = 1000;
        const clock = spyOn(performance, "now").mockImplementation(() => now);
        const scope = globalThis as unknown as { postMessage?: unknown };
        const saved = scope.postMessage;
        scope.postMessage = (message: Posted) => { posted.push(message); };
        restore = [() => clock.mockRestore(), () => { scope.postMessage = saved; }];
    });
    afterEach(() => { for (const undo of restore) undo(); });

    function graph(seconds = 10): FilterGraphObject {
        const fg = new FilterGraphObject(0);
        fg.prepareAudio(new Uint8Array([1, 2, 3, 4]), "audio/mpeg", 22050, seconds);
        return fg;
    }
    const take = (): Posted[] => posted.splice(0);

    test("play, host clock, pause, resume, seek, rate and end", () => {
        const fg = graph();
        fg.setAudioVolume(-2000);
        fg.setAudioBalance(5000);
        expect(take()).toEqual([]);

        fg.startPlayback();
        const [play] = take();
        const id = play!.payload!.id as number;
        expect(play!.type).toBe("audio_play_encoded");
        expect(play!.payload).toMatchObject({
            mimeType: "audio/mpeg", playbackRate: 1, stream: false, positionRateHz: 22050, volume: 0.1, pan: 0.5, loopCount: 1,
        });
        expect(play!.payload!.startOffsetMs).toBeUndefined();
        expect([...(play!.payload!.data as Uint8Array)]).toEqual([1, 2, 3, 4]);
        expect(fg.state).toBe(FilterState.RUNNING);

        now += 300;
        fg.handleAudioStarted(id + 1);
        expect(fg.getMediaPositionSeconds()).toBeCloseTo(0.3);
        fg.handleAudioStarted(id);
        fg.handleAudioPosition(id, 44100);
        now += 500;
        expect(fg.getMediaPositionSeconds()).toBeCloseTo(2.5);

        fg.pausePlayback();
        expect(take()).toEqual([{ type: "audio_pause", payload: { id } }]);
        expect(fg.state).toBe(FilterState.PAUSED);
        now += 4000;
        expect(fg.getMediaPositionSeconds()).toBeCloseTo(2.5);
        fg.startPlayback();
        expect(take()).toEqual([{ type: "audio_resume", payload: { id } }]);
        expect(fg.state).toBe(FilterState.RUNNING);

        fg.seekMediaSeconds(5);
        expect(take()).toEqual([{ type: "audio_seek", payload: { id, timeMs: 5000 } }]);
        fg.setAudioRate(2);
        expect(take()).toEqual([{ type: "audio_update", payload: { id, volume: 0.1, pan: 0.5, playbackRate: 2 } }]);
        now += 1000;
        expect(fg.getMediaPositionSeconds()).toBeCloseTo(7);
        now += 60_000;
        expect(fg.getMediaPositionSeconds()).toBe(10);

        fg.handleAudioEnded(id);
        expect(fg.state).toBe(FilterState.COMPLETED);
        expect(fg.getMediaPositionSeconds()).toBe(10);
        expect(fg.dequeueEvent()?.code).toBe(1);
        expect(fg.dequeueEvent()).toBeNull();
        expect(take()).toEqual([]);
    });

    test("a seek before Run is applied once the host has started", () => {
        const fg = graph();
        fg.seekMediaSeconds(4);
        fg.startPlayback();
        const [play] = take();
        const id = play!.payload!.id as number;
        expect(play!.payload!.startOffsetMs).toBeUndefined();
        fg.handleAudioStarted(id);
        expect(take()).toEqual([{ type: "audio_seek", payload: { id, timeMs: 4000 } }]);
        fg.handleAudioStarted(id);
        expect(take()).toEqual([]);
    });

    test("a rendered MIDI graph streams and carries its start offset in the play request", () => {
        const fg = graph();
        fg.midiSource = new Uint8Array([9]);
        fg.seekMediaSeconds(4);
        fg.startPlayback();
        const [play] = take();
        expect(play!.payload).toMatchObject({ stream: true, startOffsetMs: 4000 });
        fg.handleAudioStarted(play!.payload!.id as number);
        expect(take()).toEqual([]);
    });

    test("Stop silences the host and rewinds, and its late events are ignored", () => {
        const fg = graph();
        fg.startPlayback();
        const id = take()[0]!.payload!.id as number;
        now += 2000;
        fg.stopPlayback();
        expect(take()).toEqual([{ type: "audio_stop", payload: { id } }]);
        expect(fg.state).toBe(FilterState.STOPPED);
        expect(fg.getMediaPositionSeconds()).toBe(0);
        fg.stopPlayback();
        expect(take()).toEqual([]);
        fg.startPlayback();
        expect(take()).toHaveLength(1);
        fg.handleAudioEnded(id);
        expect(fg.state).toBe(FilterState.RUNNING);
        expect(fg.dequeueEvent()).toBeNull();
    });

    test("a host failure completes the graph, and a new render gets a new source", () => {
        const fg = graph();
        fg.startPlayback();
        const id = take()[0]!.payload!.id as number;
        fg.handleAudioError(id, "decode");
        expect(fg.state).toBe(FilterState.COMPLETED);
        expect(fg.dequeueEvent()?.code).toBe(1);
        fg.resetForRender();
        expect(fg.audioBytes).toBeNull();
        expect(fg.getMediaDurationSeconds()).toBe(0);
        fg.prepareAudio(new Uint8Array([5]), "audio/ogg", 0, 3);
        expect(fg.audioSampleRate).toBe(44100);
        fg.startPlayback();
        const next = take()[0]!.payload!;
        expect(next.id).not.toBe(id);
        expect(next).toMatchObject({ mimeType: "audio/ogg", positionRateHz: 44100 });
        expect(fg.release()).toBe(0);
        expect(take()).toEqual([{ type: "audio_stop", payload: { id: next.id } }]);
    });
});
