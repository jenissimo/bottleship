/**
 * The shared queue of sounds (core/audio/sound-queue.ts), heard through the real ring mixer and, for long random runs,
 * through a small consumer that keeps the mixer's rule: it stops at the write cursor.
 *
 * Every frame of a test sound has its own value, so what was heard says which sound and which of its frames it was.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CTRL_BLOCK_BYTES, CTRL_FREQUENCY, CTRL_PLAY_CURSOR, CTRL_STATE, CTRL_WRITE_CURSOR, STATE_PLAYING, getCtrl, setCtrl } from "../../src/audio/audio-ring-buffer";
import { SoundQueue, type QueuedSound } from "../../src/worker/core/audio/sound-queue";

const RATE = 48000, BLOCK = 128, FORMAT = { channels: 1, sampleRate: RATE, bitsPerSample: 32 };
const ORIGIN = { api: "test" } as never;

interface TestSound extends QueuedSound { readonly id: number }

/** What the mixer does while the queue is writing. */
let whileWriting: () => void = () => {};

/** Frame n of sound `id` is id + n / 65536, which a float holds exactly. */
const valueOf = (id: number, frame: number): number => id + frame / 65536;

function sound(id: number, end: number, options: Partial<Pick<QueuedSound, "begin" | "loops" | "loopBegin" | "loopEnd">> = {}): TestSound {
    return {
        id, begin: 0, end, loops: 0, loopBegin: 0, loopEnd: end, ...options,
        read(frame, frames, out) {
            const to = new Float32Array(out.buffer, out.byteOffset, frames);
            for (let i = 0; i < frames; i++) to[i] = valueOf(id, frame + i);
            whileWriting();
        },
    };
}

function frames(id: number, from: number, to: number): number[] {
    return Array.from({ length: to - from }, (_, i) => valueOf(id, from + i));
}

let Processor: any;
const posted: any[] = [];
const saved = new Map<string, PropertyDescriptor | undefined>();
function installGlobal(key: string, value: unknown): void {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

beforeAll(async () => {
    installGlobal("self", { postMessage: (message: unknown) => posted.push(message) });
    installGlobal("AudioWorkletProcessor", class { port = { postMessage(_m: unknown) {}, onmessage: null as any }; });
    installGlobal("registerProcessor", (name: string, ctor: unknown) => { if (name === "bottleship-audio") Processor = ctor; });
    installGlobal("sampleRate", RATE);
    installGlobal("currentTime", 0);
    await import("../../src/audio/bottleship-audio-worklet.ts?sound-queue");
});

afterAll(() => {
    for (const [key, d] of saved) {
        if (d) Object.defineProperty(globalThis, key, d);
        else Reflect.deleteProperty(globalThis, key);
    }
});

function player(aheadMs?: number) {
    const events: string[] = [];
    const note = (what: string) => (s: TestSound) => { events.push(`${what} ${s.id}`); };
    const queue = new SoundQueue<TestSound>(7, FORMAT, ORIGIN, { started: note("start"), looped: note("loop"), ended: note("end") }, aheadMs);
    return { queue, events };
}

/** The queue on the real mixer. */
function mixed(aheadMs?: number) {
    const { queue, events } = player(aheadMs);
    const mixer = new Processor();
    mixer.port.onmessage({ data: { type: "register", id: queue.id, sab: queue.ring } });
    const heard: number[] = [];
    return {
        queue, events, heard,
        play(blocks: number, pump = true): void {
            for (let i = 0; i < blocks; i++) {
                const out = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
                mixer.process([], [out], {});
                heard.push(...out[0]!);
                if (pump) queue.pump();
            }
        },
    };
}

describe("sounds in the queue, heard through the mixer", () => {
    test("follow each other without a gap, whatever their length", () => {
        const { queue, events, heard, play } = mixed();
        queue.submit(sound(1, 1000));
        queue.submit(sound(2, 1));
        queue.submit(sound(3, 301, { begin: 100 }));
        play(2);
        expect(heard.every(v => v === 0)).toBe(true);
        expect(events).toEqual([]);
        heard.length = 0;
        queue.start();
        play(10);
        const expected = [...frames(1, 0, 1000), ...frames(2, 0, 1), ...frames(3, 100, 301)];
        expect(heard.slice(0, expected.length)).toEqual(expected);
        expect(events).toEqual(["start 1", "end 1", "start 2", "end 2", "start 3", "end 3"]);
        expect(queue.framesPlayed).toBe(expected.length);
        expect(queue.length).toBe(0);
        expect(getCtrl(queue.ring, CTRL_STATE)).not.toBe(STATE_PLAYING);
    });

    test("repeat their loop region and then go on to their end", () => {
        const { queue, events, heard, play } = mixed();
        queue.submit(sound(1, 700, { begin: 50, loopBegin: 200, loopEnd: 400, loops: 2 }));
        queue.submit(sound(2, 500));
        queue.start();
        play(16);
        const expected = [...frames(1, 50, 400), ...frames(1, 200, 400), ...frames(1, 200, 700), ...frames(2, 0, 500)];
        expect(heard.slice(0, expected.length)).toEqual(expected);
        expect(events).toEqual(["start 1", "loop 1", "loop 1", "end 1", "start 2", "end 2"]);
        expect(queue.framesPlayed).toBe(expected.length);
    });

    test("a loop without end stops after the pass that is heard, and the lead is taken back", () => {
        const { queue, events, heard, play } = mixed();
        queue.submit(sound(1, 6000, { loopBegin: 1000, loopEnd: 5000, loops: Infinity }));
        queue.submit(sound(2, 500));
        queue.start();
        play(80); // 10240 frames: the third pass, 2760 frames before its end
        expect(events).toEqual(["start 1", "loop 1", "loop 1"]);
        queue.exitLoop();
        play(50);
        const expected = [...frames(1, 0, 5000), ...frames(1, 1000, 5000), ...frames(1, 1000, 6000), ...frames(2, 0, 500)];
        expect(heard.slice(0, expected.length)).toEqual(expected);
        expect(events.slice(3)).toEqual(["end 1", "start 2", "end 2"]);
        expect(queue.framesPlayed).toBe(expected.length);
    });

    test("an exit that comes too close to the end of a pass lets one more pass through", () => {
        const { queue, events, heard, play } = mixed();
        queue.submit(sound(1, 6000, { loopEnd: 5000, loops: Infinity }));
        queue.start();
        play(39); // 8 frames before the end of the first pass, which the mixer may have read by now
        queue.exitLoop();
        play(90);
        const expected = [...frames(1, 0, 5000), ...frames(1, 0, 6000)];
        expect(heard.slice(0, expected.length)).toEqual(expected);
        expect(events).toEqual(["start 1", "loop 1", "end 1"]);
    });

    test("a stop keeps the place", () => {
        const { queue, heard, play } = mixed();
        queue.submit(sound(1, 5000));
        queue.start();
        play(3);
        queue.stop();
        play(5);
        expect(queue.framesPlayed).toBe(3 * BLOCK);
        expect(heard.splice(3 * BLOCK).every(v => v === 0)).toBe(true);
        queue.start();
        play(3);
        expect(heard).toEqual(frames(1, 0, 6 * BLOCK));
    });

    test("a flush drops what follows the sound that is heard, a flush of the stopped queue drops that one as well", () => {
        const { queue, events, heard, play } = mixed();
        queue.submit(sound(1, 5000));
        queue.submit(sound(2, 5000));
        queue.submit(sound(3, 5000));
        queue.start();
        play(3);
        queue.flush(true);
        queue.submit(sound(4, 5000));
        expect(events).toEqual(["start 1", "end 2", "end 3"]);
        play(47);
        expect(heard).toEqual([...frames(1, 0, 5000), ...frames(4, 0, 50 * BLOCK - 5000)]);
        queue.stop();
        queue.flush(false);
        queue.submit(sound(5, 5000));
        heard.length = 0;
        queue.start();
        play(10);
        expect(events).toEqual(["start 1", "end 2", "end 3", "end 1", "start 4", "end 4", "start 5"]);
        const first = heard.findIndex(v => v !== 0);
        expect(first).toBeLessThan(2 * BLOCK);
        expect(heard.slice(first)).toEqual(frames(5, 0, heard.length - first));
        expect(queue.framesPlayed).toBe(50 * BLOCK + heard.length - first);
    });

    test("a sound that comes too late plays from its first frame", () => {
        const { queue, events, heard, play } = mixed();
        queue.start();
        play(2);
        queue.submit(sound(1, 100));
        play(4);
        queue.submit(sound(2, 1000));
        play(4);
        expect(events).toEqual(["start 1", "end 1", "start 2"]);
        expect(queue.framesPlayed).toBe(100 + 4 * BLOCK);
        // The mixer fades in for 64 frames after a stream that ran dry.
        expect(heard.slice(6 * BLOCK + 64)).toEqual(frames(2, 64, 4 * BLOCK));
    });

    test("a worker that is late by the whole lead goes on in the loop where the mixer stopped", () => {
        const { queue, events, heard, play } = mixed(1);
        queue.submit(sound(1, 1500, { loopBegin: 24, loopEnd: 1024, loops: 1 }));
        queue.start();
        play(8, false); // the smallest lead, 1024 frames
        play(1);
        expect(events).toEqual(["start 1"]);
        heard.length = 0;
        play(16);
        expect(heard.slice(64, 1476)).toEqual(frames(1, 88, 1500));
        expect(events).toEqual(["start 1", "loop 1", "end 1"]);
    });

    test("a loop can be left before the sound is written", () => {
        const { queue, events, play } = mixed(1);
        queue.submit(sound(1, 5000));
        queue.start();
        queue.flush(false); // the mixer may be anywhere in the lead, which is all silence now
        queue.submit(sound(2, 500, { loops: Infinity }));
        queue.exitLoop();
        play(20);
        expect(events).toEqual(["start 1", "end 1", "start 2", "end 2"]);
        expect(queue.framesPlayed).toBe(500);
    });

    test("the ring leaves the mixer with the queue", () => {
        const { queue } = player();
        posted.length = 0;
        queue.dispose();
        expect(posted).toEqual([{ type: "audio_unregister", payload: { id: 7 } }]);
    });
});

describe("random runs", () => {
    function random(seed: number): (n: number) => number {
        let state = seed >>> 0;
        return n => {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            return Math.floor(state / 4294967296 * n);
        };
    }

    test("everything is heard in order, once, and reported where it was heard", () => {
        let jumps = 0, exits = 0, flushes = 0, laps = 0;
        for (let seed = 1; seed <= 24; seed++) {
            const next = random(seed), { queue, events } = player(30);
            const data = new Float32Array(queue.ring, CTRL_BLOCK_BYTES), capacity = data.length;
            const all: TestSound[] = [], heard: { id: number; frame: number }[] = [];
            const flushed = new Set<number>(), left = new Set<number>();
            let consumed = 0;
            const consume = (limit: number): void => {
                if (getCtrl(queue.ring, CTRL_STATE) !== STATE_PLAYING) return;
                let at = getCtrl(queue.ring, CTRL_PLAY_CURSOR) / 4;
                const end = getCtrl(queue.ring, CTRL_WRITE_CURSOR) / 4;
                for (; limit > 0 && at !== end; limit--, at = (at + 1) % capacity, consumed++) {
                    const value = data[at]!;
                    if (value !== 0) heard.push({ id: Math.floor(value), frame: (value - Math.floor(value)) * 65536 });
                }
                setCtrl(queue.ring, CTRL_PLAY_CURSOR, at * 4);
            };
            setCtrl(queue.ring, CTRL_FREQUENCY, RATE >> next(3));
            const mixing = () => { if (!next(4)) consume(next(200)); };
            whileWriting = mixing;
            for (let step = 0; step < 400; step++) {
                const what = next(20);
                if (what < 5 && queue.length < 6) {
                    const begin = next(300), end = begin + 1 + next(next(4) ? 900 : 5), loopBegin = begin + next(end - begin);
                    const s = sound(all.length + 1, end, {
                        begin, loopBegin, loopEnd: loopBegin + 1 + next(end - loopBegin), loops: next(3) ? 0 : next(4) ? next(5) : Infinity,
                    });
                    all.push(s);
                    queue.submit(s);
                } else if (what === 5) queue.stop();
                else if (what < 8) queue.start();
                else if (what === 8) {
                    whileWriting = () => {};
                    queue.pump(); // first is the sound that is heard now
                    whileWriting = mixing;
                    if (!queue.first) continue;
                    exits++;
                    left.add(queue.first.id);
                    queue.exitLoop();
                } else if (what === 9 && !next(3)) {
                    flushes++;
                    const keep = next(2) === 1, before = events.length;
                    queue.flush(keep);
                    for (const e of events.slice(before)) if (e.startsWith("end")) flushed.add(Number(e.slice(4)));
                } else {
                    consume(1 + next(500));
                    queue.pump();
                }
                expect(queue.framesPlayed).toBe(heard.length);
            }
            whileWriting = () => {};
            queue.pump();
            laps += Math.floor(consumed / capacity);

            const expected: string[] = [];
            for (let i = 0; i < heard.length; i++) {
                const now = heard[i]!, before = heard[i - 1], s = all[now.id - 1]!;
                if (before?.id === now.id) {
                    if (now.frame === before.frame + 1) continue;
                    expect([before.frame + 1, now.frame]).toEqual([s.loopEnd, s.loopBegin]);
                    expected.push(`loop ${now.id}`);
                    jumps++;
                } else {
                    expect(now.frame).toBe(s.begin);
                    if (before) {
                        expect(now.id).toBeGreaterThan(before.id);
                        if (!flushed.has(before.id)) expect(before.frame + 1).toBe(all[before.id - 1]!.end);
                    }
                    expected.push(`start ${now.id}`);
                }
            }
            const heardIds = new Set(heard.map(h => h.id));
            const reported = events.filter(e => !e.startsWith("end") && heardIds.has(Number(e.split(" ")[1])));
            const ended = events.filter(e => e.startsWith("end")).map(e => Number(e.slice(4)));
            // Flushed, or the run is over, exactly at the end of a pass: the jump is reported and nothing was heard after it.
            for (const id of heardIds) {
                const jump = `loop ${id}`, extra = reported.filter(e => e === jump).length - expected.filter(e => e === jump).length;
                if (extra === 1 && (flushed.has(id) || !ended.includes(id))) reported.splice(reported.lastIndexOf(jump), 1);
            }
            expect(reported).toEqual(expected);
            expect(new Set(ended).size).toBe(ended.length);
            expect(ended.length + queue.length).toBe(all.length);
            for (const s of all) {
                const count = expected.filter(e => e === `loop ${s.id}`).length;
                if (!left.has(s.id) && !flushed.has(s.id) && ended.includes(s.id)) expect(count).toBe(s.loops);
                else expect(count).toBeLessThanOrEqual(s.loops);
            }
        }
        expect(Math.min(jumps, exits, flushes, laps)).toBeGreaterThan(100);
    });
});