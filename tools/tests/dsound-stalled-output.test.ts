import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
    createAudioRingBuffer, getCtrl, setCtrl, CTRL_DATA_LENGTH, CTRL_LOOP_MODE, CTRL_PLAY_CURSOR,
    CTRL_RESERVED, CTRL_STATE, STATE_PLAYING, STATE_STOPPED, STATS_PROC,
} from "../../src/audio/audio-ring-buffer";
import { DSound } from "../../src/worker/modules/dsound/dsound";
import { System } from "../../src/worker/core/system";
import { ensureAudioStatsSab } from "../../src/worker/modules/audio-stats-sab";

type Any = any;
const RATE = 48000, ALIGN = 4, SIZE = 19200, EVENT = 0x44;
let clock = 1_000_000;
let events: number[];
let spies: Array<{ mockRestore(): void }>;
const post = (globalThis as Any).postMessage;

beforeEach(() => {
    events = [];
    clock += 100_000;
    (globalThis as Any).postMessage = () => {};
    spies = [
        spyOn(performance, "now").mockImplementation(() => clock),
        spyOn(System, "getInstance").mockReturnValue({
            process: {}, isExiting: false, scheduler: { setEvent: (h: number) => events.push(h) },
        } as never),
    ];
});
afterEach(() => { for (const s of spies) s.mockRestore(); (globalThis as Any).postMessage = post; });

function playing(loop: boolean): { ds: Any; buffer: Any } {
    const sab = createAudioRingBuffer(SIZE, { channels: 2, sampleRate: RATE, bitsPerSample: 16, blockAlign: ALIGN } as Any, false);
    setCtrl(sab, CTRL_DATA_LENGTH, SIZE);
    setCtrl(sab, CTRL_LOOP_MODE, loop ? -1 : 1);
    setCtrl(sab, CTRL_STATE, STATE_PLAYING);
    const buffer = {
        id: 1, bytes: SIZE, ptr: 0, sab, frequency: RATE, flags: 0, isPlaying: true, isLooping: loop, currentPosition: 0,
        format: { sampleRate: RATE, blockAlign: ALIGN, channels: 2, bitsPerSample: 16 },
        notifications: [{ offset: SIZE / 2, eventHandle: EVENT }],
    };
    const ds = Object.create(DSound.prototype) as Any;
    ds.objects = new Map([[1, { type: "IDirectSoundBuffer8", refCount: 1, buffer }], [2, { type: "IDirectSoundBuffer8", refCount: 1, buffer }]]);
    ds.hostLatencyBytes = () => 0;
    return { ds, buffer };
}
function run(ds: Any, ms: number, block?: () => void): void {
    for (let t = 0; t < ms; t += 10) { clock += 10; block?.(); ds.checkNotifications(); }
}
const processed = () => { Atomics.add(new Int32Array(ensureAudioStatsSab()), STATS_PROC, 1); };

describe("DirectSound while the host's sound output does not run", () => {
    test("a looping buffer keeps playing at its rate and signals its positions", () => {
        const { ds, buffer } = playing(true);
        run(ds, 600);
        const from = getCtrl(buffer.sab, CTRL_PLAY_CURSOR);
        events = [];
        run(ds, 1000);
        expect(events.length).toBeGreaterThanOrEqual(9);
        run(ds, 30);
        const moved = (getCtrl(buffer.sab, CTRL_PLAY_CURSOR) - from + SIZE) % SIZE;
        expect(moved).toBe((1030 * RATE / 1000 * ALIGN) % SIZE);
        expect(getCtrl(buffer.sab, CTRL_RESERVED)).toBe(1);
    });

    test("a buffer played once reaches its end", () => {
        const { ds, buffer } = playing(false);
        run(ds, 700);
        expect(getCtrl(buffer.sab, CTRL_STATE)).toBe(STATE_STOPPED);
        expect(buffer.isPlaying).toBe(false);
    });

    test("a guest pause is not taken for a stalled output", () => {
        const { ds, buffer } = playing(true);
        run(ds, 100, processed);
        clock += 60_000;
        run(ds, 400);
        expect(getCtrl(buffer.sab, CTRL_PLAY_CURSOR)).toBe(0);
        run(ds, 1000);
        expect(getCtrl(buffer.sab, CTRL_RESERVED)).toBe(1);
    });

    test("a running output is left alone, also after it resumes", () => {
        const { ds, buffer } = playing(true);
        run(ds, 5000, processed);
        expect(getCtrl(buffer.sab, CTRL_PLAY_CURSOR)).toBe(0);
        expect(getCtrl(buffer.sab, CTRL_RESERVED)).toBe(0);
        run(ds, 1000);
        setCtrl(buffer.sab, CTRL_RESERVED, 0);
        const at = getCtrl(buffer.sab, CTRL_PLAY_CURSOR);
        run(ds, 1000, processed);
        expect(getCtrl(buffer.sab, CTRL_PLAY_CURSOR)).toBe(at);
        expect(getCtrl(buffer.sab, CTRL_RESERVED)).toBe(0);
    });
});
