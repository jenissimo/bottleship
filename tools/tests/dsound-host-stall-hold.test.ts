/**
 * A looping DirectSound stream while the HOST keeps the app from refilling it.
 *
 * A Present that waits for the render worker to build pipelines stops the guest for hundreds of
 * milliseconds; the sound output runs on and replays the lap before the app's last write, which
 * is heard as a stuck loop. The stream waits at that write instead. An app that stops writing by
 * itself must not get that treatment: DirectSound plays its ring on, and a pump that sizes each
 * write from the cursor's movement never writes again if the cursor waits for it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
    createAudioRingBuffer, ctrlView, setCtrl, writeRingData,
    CTRL_DATA_LENGTH, CTRL_FLAGS, CTRL_LOOP_MODE, CTRL_PLAY_CURSOR, CTRL_STATE, CTRL_WRITE_CURSOR,
    FLAG_HOST_HOLD, FLAG_STREAMING, STATE_PLAYING,
} from "../../src/audio/audio-ring-buffer";
import { DSound } from "../../src/worker/modules/dsound/dsound";
import { SplitPresentBacklog, SplitRenderClient } from "../../src/worker/render/split/render-client";
import { HOST_STALL_ANNOUNCE_MS, HostStall, hostStall } from "../../src/worker/runtime/host-stall";

type Any = any;

/** Timers the code under test starts, fired by hand. */
let timers: Map<number, { run: () => void; ms: number }>;
let spies: Array<{ mockRestore(): void }>;
beforeEach(() => {
    timers = new Map();
    let next = 1;
    spies = [
        spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number) => {
            timers.set(next, { run, ms });
            return next++;
        }) as never),
        spyOn(globalThis, "clearTimeout").mockImplementation(((id: number) => { timers.delete(id); }) as never),
    ];
});
afterEach(() => { for (const s of spies) s.mockRestore(); });
function fireTimers(): void {
    const due = [...timers.values()];
    timers.clear();
    for (const t of due) t.run();
}
function deferred() {
    let resolve!: (value: number) => void, reject!: (error: Error) => void;
    const promise = new Promise<number>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

describe("host stall", () => {
    test("a wait that outlasts frame pacing is announced, and its end too", async () => {
        const stall = new HostStall(), heard: boolean[] = [];
        stall.listen("t", (stalled) => heard.push(stalled));
        const wait = deferred();
        const held = stall.during(wait.promise);
        expect(heard).toEqual([]);
        expect([...timers.values()].map((t) => t.ms)).toEqual([HOST_STALL_ANNOUNCE_MS]);
        fireTimers();
        expect(heard).toEqual([true]);
        expect(stall.active).toBe(true);
        wait.resolve(7);
        expect(await held).toBe(7);
        expect(heard).toEqual([true, false]);
        expect(stall.active).toBe(false);
    });

    test("a frame-pacing wait is not, and leaves no timer", async () => {
        const stall = new HostStall(), heard: boolean[] = [];
        stall.listen("t", (stalled) => heard.push(stalled));
        await stall.during(Promise.resolve(0));
        expect(heard).toEqual([]);
        expect(timers.size).toBe(0);
    });

    test("overlapping waits are one stall, and a failed wait ends it", async () => {
        const stall = new HostStall(), heard: boolean[] = [];
        stall.listen("t", (stalled) => heard.push(stalled));
        const a = deferred(), b = deferred();
        const first = stall.during(a.promise), second = stall.during(b.promise);
        fireTimers();
        a.resolve(0);
        await first;
        expect(heard).toEqual([true]);
        b.reject(new Error("render worker gone"));
        await expect(second).rejects.toThrow("render worker gone");
        expect(heard).toEqual([true, false]);
    });

    test("a listener registered again under its name replaces the earlier one", async () => {
        const stall = new HostStall(), heard: string[] = [];
        stall.listen("dsound", () => heard.push("old"));
        stall.listen("dsound", () => heard.push("new"));
        const wait = deferred();
        const held = stall.during(wait.promise);
        fireTimers();
        wait.resolve(0);
        await held;
        expect(heard).toEqual(["new", "new"]);
    });
});

describe("a Present held back by the render worker is a host stall", () => {
    // D3D9 gates its own Present through the first, D3D8's frame fence waits in the second.
    for (const gate of ["waitForBacklog", "waitForPresentBacklog"] as const) {
        test(gate, async () => {
            const client = Object.create(SplitRenderClient.prototype) as Any, heard: boolean[] = [];
            client.presents = new SplitPresentBacklog();
            client.retireWaiters = [];
            client.counters = { retiredBatch: 0, backpressureWaits: 0, maxPresentsInFlight: 0 };
            client.batch = 2;
            client.presents.notePresent(1, 0);
            client.presents.notePresent(2, 0);
            hostStall.listen("dsound", (stalled) => heard.push(stalled));
            const gated: Promise<void> = client[gate](1);
            await Promise.resolve();
            fireTimers();
            expect(heard).toEqual([true]);
            client.presents.retire(1);
            for (const wake of client.retireWaiters.splice(0)) wake();
            await gated;
            expect(heard).toEqual([true, false]);
        });
    }
});

const SIZE = 16384, PTR = 0x1000, BLOCK = 4, OUT = 48000;

/** A looping stereo s16 buffer in a two-lap ring, registered with a DSound that has no Process. */
function stream(opts: { streamed?: boolean } = {}) {
    const mem = new Uint8Array(PTR + SIZE);
    const ds = Object.create(DSound.prototype) as Any;
    ds.getMemory = () => mem;
    const sab = createAudioRingBuffer(2 * SIZE, { channels: 2, sampleRate: OUT, bitsPerSample: 16 }, true);
    const buffer: Any = {
        id: 1, bytes: SIZE, ringBytes: 2 * SIZE, ptr: PTR, sab, frequency: OUT, isPlaying: true, isLooping: true,
        streamed: opts.streamed ?? true, streamWroteAtMs: performance.now(), format: { sampleRate: OUT, blockAlign: BLOCK },
    };
    ds.objects = new Map([[0x2000, { type: "IDirectSoundBuffer8", buffer }]]);
    ds.syncFrontierHold(buffer);
    const ctrl = ctrlView(sab);
    return {
        ds, buffer, sab, ctrl,
        held: () => (Atomics.load(ctrl, CTRL_FLAGS) & FLAG_HOST_HOLD) !== 0,
        write: (pos: number, len: number) => ds.writeToLaps(buffer, mem, pos, len),
    };
}

describe("dsound during a host stall", () => {
    test("streams are held, static loops are not", () => {
        const s = stream(), loop = stream({ streamed: false });
        s.ds.onHostStall(true);
        loop.ds.onHostStall(true);
        expect(s.held()).toBe(true);
        expect(Atomics.load(s.ctrl, CTRL_FLAGS) & FLAG_STREAMING).toBe(FLAG_STREAMING);
        expect(loop.held()).toBe(false);
    });

    test("a stream the app left alone for a lap repeats, as a static loop does", () => {
        const s = stream();
        s.buffer.streamWroteAtMs = performance.now() - SIZE * 1000 / (OUT * BLOCK) - 1;
        s.ds.onHostStall(true);
        expect(s.held()).toBe(false);
        s.write(0, 2048);
        s.ds.onHostStall(true);
        expect(s.held()).toBe(true);
    });

    test("the app's next write lets the stream go", () => {
        const s = stream();
        s.ds.onHostStall(true);
        s.ds.onHostStall(false);
        expect(s.held()).toBe(true);
        Atomics.store(s.ctrl, CTRL_WRITE_CURSOR, 0);
        s.buffer.stepLastCursor = 0;
        s.write(0, 2048);
        expect(Atomics.load(s.ctrl, CTRL_WRITE_CURSOR)).toBe(2048);
        expect(s.held()).toBe(false);
    });

    test("a write from another thread while the stall lasts moves the frontier and keeps the hold", async () => {
        const s = stream(), wait = deferred();
        hostStall.listen("dsound", (stalled) => s.ds.onHostStall(stalled));
        const parked = hostStall.during(wait.promise);
        fireTimers();
        Atomics.store(s.ctrl, CTRL_WRITE_CURSOR, 0);
        s.buffer.stepLastCursor = 0;
        s.write(0, 2048);
        expect(Atomics.load(s.ctrl, CTRL_WRITE_CURSOR)).toBe(2048);
        expect(s.held()).toBe(true);
        wait.resolve(0);
        await parked;
    });

    test("an app with nothing to write is let go by the timer, unless the host stalls again first", () => {
        const s = stream();
        s.ds.onHostStall(true);
        s.ds.onHostStall(false);
        s.ds.onHostStall(true);
        expect(timers.size).toBe(0);
        s.ds.onHostStall(false);
        expect(s.held()).toBe(true);
        fireTimers();
        expect(s.held()).toBe(false);
    });
});

describe("the ring mixer at a held stream's frontier", () => {
    let Processor: Any;
    const saved = new Map<string, PropertyDescriptor | undefined>();
    const install = (key: string, value: unknown): void => {
        saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
        Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    };
    beforeAll(async () => {
        install("AudioWorkletProcessor", class { port = { postMessage(_m: unknown) {}, onmessage: null as Any }; });
        install("registerProcessor", (name: string, ctor: unknown) => { if (name === "bottleship-audio") Processor = ctor; });
        install("sampleRate", OUT);
        install("currentTime", 0);
        // A private module instance: the worklet registers its processor once per evaluation.
        await import("../../src/audio/bottleship-audio-worklet.ts?dsound-host-stall");
    });
    afterAll(() => {
        for (const [key, d] of saved) {
            if (d) Object.defineProperty(globalThis, key, d);
            else Reflect.deleteProperty(globalThis, key);
        }
    });

    /** Written: `frontier` quiet frames. Behind them the lap before: loud. */
    function play(frontier: number) {
        const s = stream(), frames = 2 * SIZE / BLOCK;
        const pcm = new Int16Array(frames * 2).fill(20000);
        pcm.fill(0, 0, frontier * 2);
        writeRingData(s.sab, 0, new Uint8Array(pcm.buffer), pcm.byteLength);
        setCtrl(s.sab, CTRL_DATA_LENGTH, 2 * SIZE);
        setCtrl(s.sab, CTRL_LOOP_MODE, -1);
        setCtrl(s.sab, CTRL_WRITE_CURSOR, frontier * BLOCK);
        setCtrl(s.sab, CTRL_STATE, STATE_PLAYING);
        const proc = new Processor();
        proc.port.onmessage({ data: { type: "register", id: 1, sab: s.sab } });
        const peak = (blocks: number): number => {
            let max = 0;
            for (let b = 0; b < blocks; b++) {
                const out = [new Float32Array(128), new Float32Array(128)];
                proc.process([], [out], {});
                for (const v of out[0]!) max = Math.max(max, Math.abs(v));
            }
            return max;
        };
        let dump: Any;
        proc.port.postMessage = (m: Any) => { dump = m; };
        const ring = () => { proc.port.onmessage({ data: { type: "ringDump" } }); return dump.dump[0]; };
        return { ...s, peak, ring };
    }

    test("it waits there in silence, the cursor with it, and plays on when released", () => {
        const s = play(1000);
        s.ds.onHostStall(true);
        expect(s.peak(40)).toBe(0);
        expect(Atomics.load(s.ctrl, CTRL_PLAY_CURSOR)).toBe(1000 * BLOCK);
        expect(s.ring().overruns).toBe(0);
        s.ds.onHostStall(false);
        fireTimers();
        expect(s.peak(4)).toBeGreaterThan(0.5);
    });

    test("without a host stall the ring plays on into the lap before, and the overrun is counted", () => {
        const s = play(1000);
        expect(s.peak(40)).toBeGreaterThan(0.5);
        expect(s.ring().overruns).toBe(1);
    });
});
