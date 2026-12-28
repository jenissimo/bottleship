import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
    createAudioRingBuffer, setCtrl, CTRL_DATA_LENGTH, CTRL_LOOP_MODE, CTRL_PLAY_CURSOR, CTRL_STATE, STATE_PLAYING,
} from "../../src/audio/audio-ring-buffer";
import { TimerWheel } from "../../src/worker/core/scheduler/timer-wheel";
import { System } from "../../src/worker/core/system";
import { DSound } from "../../src/worker/modules/dsound/dsound";
import { TimeService } from "../../src/worker/runtime/time";

type Any = any;
const SIZE = 19200, EVENT = 0x44;
let spy: { mockRestore(): void } | undefined;
afterEach(() => { spy?.mockRestore(); spy = undefined; });

function runtime(events: number[]): { ds: Any; wheel: TimerWheel } {
    spy?.mockRestore();
    const wheel = new TimerWheel();
    spy = spyOn(System, "getInstance").mockReturnValue({
        process: {}, isExiting: false,
        scheduler: { timerWheel: wheel, setEvent: (handle: number) => events.push(handle) },
    } as never);
    const ds = new DSound() as Any;
    ds.hostLatencyBytes = () => 0;
    ds.trailRing = () => {};
    ds.startNotificationPump();
    return { ds, wheel };
}

function play(ds: Any): SharedArrayBuffer {
    const format = { channels: 2, sampleRate: 48000, bitsPerSample: 16, blockAlign: 4 };
    const sab = createAudioRingBuffer(SIZE, format as Any, false);
    setCtrl(sab, CTRL_DATA_LENGTH, SIZE);
    setCtrl(sab, CTRL_LOOP_MODE, -1);
    setCtrl(sab, CTRL_STATE, STATE_PLAYING);
    ds.objects.set(1, {
        type: "IDirectSoundBuffer8", refCount: 1,
        buffer: {
            id: 1, bytes: SIZE, ptr: 0, sab, frequency: 48000, flags: 0, format, isPlaying: true, isLooping: true,
            currentPosition: 0, notifications: [{ offset: SIZE / 2, eventHandle: EVENT }],
        },
    });
    return sab;
}

describe("IDirectSoundNotify after the worker rebuilt its runtime", () => {
    test("the current runtime's module signals its positions", () => {
        const first: number[] = [], second: number[] = [];
        runtime(first);
        const { ds, wheel } = runtime(second);
        const sab = play(ds);
        const now = TimeService.getInstance().nowMs();
        wheel.poll(now + 1000);
        setCtrl(sab, CTRL_PLAY_CURSOR, SIZE / 2 + 480);
        wheel.poll(now + 1020);
        expect(first).toEqual([]);
        expect(second).toEqual([EVENT]);
    });
});
