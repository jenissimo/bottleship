/**
 * The shared queue of sounds (core/audio/sound-queue.ts), heard through the real ring mixer and, for long random runs,
 * through a small consumer that keeps the mixer's rule: it stops at the write cursor.
 *
 * Every frame of a test sound has its own value, so what was heard says which sound and which of its frames it was.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { CTRL_BLOCK_BYTES, CTRL_FREQUENCY, CTRL_PLAY_CURSOR, CTRL_STATE, CTRL_WRITE_CURSOR, STATE_PLAYING, getCtrl, setCtrl } from "../../src/audio/audio-ring-buffer";
import { LEAD_SECONDS, SoundQueue, type QueuedSound } from "../../src/worker/core/audio/sound-queue";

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
    const queue = new SoundQueue<TestSound>(7, FORMAT, ORIGIN, { started: note("start"), looped: note("loop"), ended: (s, at) => { events.push(`end ${s.id} at ${at}`); } }, aheadMs);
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

const LEAD = Math.ceil(RATE * LEAD_SECONDS);

describe("sounds in the queue, heard through the mixer", () => {
    test("follow each other without a gap, whatever their length", () => {
        const { queue, events, heard, play } = mixed();
        queue.submit(sound(1, 5000));
        queue.submit(sound(2, 1));
        queue.submit(sound(3, 301, { begin: 100 }));
        play(2);
        expect(heard.every(v => v === 0)).toBe(true);
        expect(events).toEqual([]);
        expect(queue.length).toBe(3);
        heard.length = 0;
        queue.start();
        expect(events).toEqual(["start 1"]);
        play(42);
        const expected = [...frames(1, 0, 5000), ...frames(2, 0, 1), ...frames(3, 100, 301)];
        expect(heard.slice(0, expected.length)).toEqual(expected);
        expect(events).toEqual(["start 1", "end 1 at 5000", "start 2", "end 2 at 5001", "start 3", "end 3 at 5202"]);
        expect(queue.framesPlayed).toBe(expected.length);
        expect(queue.length).toBe(0);
        expect(getCtrl(queue.ring, CTRL_STATE)).not.toBe(STATE_PLAYING);
    });

    test("an end is reported early enough to go on with the next sound", () => {
        const { queue, events, heard, play } = mixed();
        queue.submit(sound(1, 5000));
        queue.start();
        while (!events.includes("end 1 at 5000")) play(1);
        expect(heard.length).toBeGreaterThanOrEqual(5000 - LEAD);
        expect(heard.length).toBeLessThan(5000 - LEAD + BLOCK);
        play(4);
        queue.submit(sound(2, 5000));
        play(30);
        expect(heard).toEqual([...frames(1, 0, 5000), ...frames(2, 0, heard.length - 5000)]);
    });

    test("repeat their loop region and then go on to their end", () => {
        const { queue, events, heard, play } = mixed();
        queue.submit(sound(1, 700, { begin: 50, loopBegin: 200, loopEnd: 400, loops: 2 }));
        queue.submit(sound(2, 500));
        queue.start();
        play(16);
        const expected = [...frames(1, 50, 400), ...frames(1, 200, 400), ...frames(1, 200, 700), ...frames(2, 0, 500)];
        expect(heard.slice(0, expected.length)).toEqual(expected);
        expect(events).toEqual(["start 1", "loop 1", "loop 1", "end 1 at 1050", "start 2", "end 2 at 1550"]);
    });

    test("a loop may end behind the sound, and begin before it", () => {
        const { queue, heard, play } = mixed();
        queue.submit(sound(1, 500, { loopBegin: 400, loopEnd: 800, loops: 1 }));
        queue.submit(sound(2, 1100, { begin: 1000, loopBegin: 900, loopEnd: 1050, loops: 2 }));
        queue.start();
        play(12);
        const expected = [...frames(1, 0, 800), ...frames(1, 400, 500), ...frames(2, 1000, 1050), ...frames(2, 900, 1050), ...frames(2, 900, 1100)];
        expect(heard.slice(0, expected.length)).toEqual(expected);
    });

    test("a loop without end stops after the pass that plays, and what is written ahead is taken back", () => {
        const { queue, events, heard, play } = mixed();
        queue.submit(sound(1, 6000, { loopBegin: 1000, loopEnd: 5000, loops: Infinity }));
        queue.submit(sound(2, 500));
        queue.start();
        play(80);
        expect(events).toEqual(["start 1", "loop 1", "loop 1"]);
        expect(queue.framesPlayed).toBe(80 * BLOCK + LEAD); // 1320 frames before the end of the third pass
        queue.exitLoop();
        play(50);
        const expected = [...frames(1, 0, 5000), ...frames(1, 1000, 5000), ...frames(1, 1000, 6000), ...frames(2, 0, 500)];
        expect(heard.slice(0, expected.length)).toEqual(expected);
        expect(events.slice(3)).toEqual(["end 1 at 14000", "start 2", "end 2 at 14500"]);
    });

    test("a stop plays to the head and keeps the place", () => {
        const { queue, heard, play } = mixed();
        queue.submit(sound(1, 5000));
        queue.start();
        play(3);
        queue.stop();
        const stopped = queue.framesPlayed;
        expect(stopped).toBe(3 * BLOCK + LEAD);
        play(15);
        expect(queue.framesPlayed).toBe(stopped);
        expect(getCtrl(queue.ring, CTRL_STATE)).not.toBe(STATE_PLAYING);
        expect(heard.slice(0, stopped)).toEqual(frames(1, 0, stopped));
        expect(heard.slice(stopped + 64).every(v => v === 0)).toBe(true);
        heard.length = 0;
        queue.start();
        play(3);
        expect(heard.slice(64)).toEqual(frames(1, stopped + 64, stopped + 3 * BLOCK));
    });

    test("a flush drops what follows the first sound, a flush of the stopped queue drops that one as well", () => {
        const { queue, events, heard, play } = mixed();
        queue.submit(sound(1, 5000));
        queue.submit(sound(2, 5000));
        queue.submit(sound(3, 5000));
        queue.start();
        play(3);
        queue.flush(true);
        queue.submit(sound(4, 5000));
        expect(events).toEqual(["start 1", `end 2 at ${3 * BLOCK + LEAD}`, `end 3 at ${3 * BLOCK + LEAD}`]);
        play(47);
        expect(heard).toEqual([...frames(1, 0, 5000), ...frames(4, 0, 50 * BLOCK - 5000)]);
        queue.stop();
        const stopped = queue.framesPlayed;
        queue.flush(false);
        queue.submit(sound(5, 5000));
        expect(queue.length).toBe(1);
        play(12);
        heard.length = events.length = 0;
        queue.start();
        play(10);
        expect(events).toEqual(["start 5"]);
        expect(heard.slice(64)).toEqual(frames(5, 64, heard.length));
        expect(queue.framesPlayed).toBe(stopped + heard.length + LEAD);
    });

    test("a worker that is late by all that is written goes on in the loop where the mixer stopped", () => {
        const { queue, events, heard, play } = mixed(1);
        queue.submit(sound(1, 1500, { loopBegin: 24, loopEnd: 1024, loops: 1 }));
        queue.start();
        play(8, false); // the least that is written ahead, 1024 frames
        play(1);
        expect(events).toEqual(["start 1"]);
        heard.length = 0;
        play(16);
        expect(heard.slice(64, 1476)).toEqual(frames(1, 88, 1500));
        expect(events).toEqual(["start 1", "loop 1", "end 1 at 2500"]);
    });

    test("the ring leaves the mixer with the queue", () => {
        const { queue } = player();
        posted.length = 0;
        queue.dispose();
        expect(posted).toEqual([{ type: "audio_unregister", payload: { id: 7 } }]);
    });
});

/** The rule of the mixer without its arithmetic: it takes frames up to the write cursor and stops there. */
function consumer(queue: SoundQueue<TestSound>, heard: { id: number; frame: number }[]): (limit: number) => void {
    const data = new Float32Array(queue.ring, CTRL_BLOCK_BYTES), capacity = data.length;
    return limit => {
        if (getCtrl(queue.ring, CTRL_STATE) !== STATE_PLAYING) return;
        let at = getCtrl(queue.ring, CTRL_PLAY_CURSOR) / 4;
        const end = getCtrl(queue.ring, CTRL_WRITE_CURSOR) / 4;
        for (; limit > 0 && at !== end; limit--, at = (at + 1) % capacity) {
            const value = data[at]!;
            heard.push({ id: Math.floor(value), frame: (value - Math.floor(value)) * 65536 });
        }
        setCtrl(queue.ring, CTRL_PLAY_CURSOR, at * 4);
    };
}

test("a worker that stands still while it takes something back does not let the mixer play the ring once more", () => {
    for (const what of ["flush", "exitLoop", "stop"] as const) {
        const { queue, events } = player(), heard: { id: number; frame: number }[] = [], consume = consumer(queue, heard);
        queue.submit(sound(1, 5000, { loopBegin: 1000, loopEnd: 4000, loops: 9 }));
        queue.submit(sound(2, 2000));
        queue.start();
        consume(600);
        // Between the look at the mixer's position and the new write cursor: far past the head.
        const store = Atomics.store, stall = spyOn(Atomics, "store").mockImplementation(((array: Int32Array, field: number, value: number) => {
            if (field === CTRL_WRITE_CURSOR) {
                stall.mockRestore();
                consume(LEAD + 1000);
            }
            return store(array, field, value);
        }) as never);
        if (what === "flush") queue.flush(true);
        else queue[what]();
        stall.mockRestore();
        const late = 600 + LEAD + 1000, head = 600 + LEAD;
        expect(heard.length).toBe(late);
        expect(queue.framesPlayed).toBe(head); // what the mixer took after that is no part of the count
        if (what === "stop") {
            consume(100000);
            expect(heard.length).toBe(late);
            queue.start();
        }
        for (let i = 0; i < 200; i++) {
            consume(500);
            queue.pump();
        }
        const rest = heard.slice(late).map(h => h.frame);
        expect(heard[late]).toEqual({ id: 1, frame: head });
        if (what === "exitLoop") {
            expect(rest).toEqual([...Array.from({ length: 5000 - head }, (_, i) => head + i), ...Array.from({ length: 2000 }, (_, i) => i)]);
            expect(events).toEqual(["start 1", "end 1 at 5000", "start 2", "end 2 at 7000"]);
        } else expect(events.filter(e => e === "loop 1").length).toBe(9);
        expect(queue.framesPlayed).toBe(heard.length - 1000);
    }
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
        let jumps = 0, exits = 0, flushes = 0, stops = 0, frameCount = 0;
        for (let seed = 1; seed <= 24; seed++) {
            const next = random(seed), { queue, events } = player(100);
            const all: TestSound[] = [], heard: { id: number; frame: number }[] = [], consume = consumer(queue, heard);
            const flushed = new Set<number>(), left = new Map<number, number>();
            const loopsOf = (id: number) => events.filter(e => e === `loop ${id}`).length;
            const mixing = () => { if (!next(4)) consume(next(200)); };
            whileWriting = mixing;
            const rate = RATE >> next(3), lead = Math.ceil(rate * LEAD_SECONDS);
            setCtrl(queue.ring, CTRL_FREQUENCY, rate);
            for (let step = 0; step < 400; step++) {
                const what = next(20);
                if (what < 5 && queue.length < 6) {
                    const begin = next(300), end = begin + next(next(4) ? 900 : 5), loopBegin = next(4) ? begin + next(end - begin + 1) : next(begin + 1);
                    const s = sound(all.length + 1, end, {
                        begin, loopBegin, loopEnd: loopBegin + next(end - loopBegin + 1), loops: next(3) ? 0 : next(4) ? next(5) : Infinity,
                    });
                    all.push(s);
                    queue.submit(s);
                } else if (what === 5) {
                    stops++;
                    queue.stop();
                } else if (what < 8) queue.start();
                else if (what === 8) {
                    queue.pump();
                    exits++;
                    queue.exitLoop();
                    if (queue.first) left.set(queue.first.id, loopsOf(queue.first.id));
                } else if (what === 9 && !next(3)) {
                    flushes++;
                    const before = events.length, keep = next(2) === 1;
                    queue.pump();
                    const played = events.length;
                    queue.flush(keep);
                    for (const e of events.slice(played)) if (e.startsWith("end")) flushed.add(parseInt(e.slice(4)));
                    expect(before).toBeLessThanOrEqual(played);
                    expect(queue.length).toBeLessThanOrEqual(keep ? 1 : 0);
                } else {
                    consume(1 + next(500));
                    queue.pump();
                }
                expect(queue.framesPlayed).toBeLessThanOrEqual(heard.length + lead);
            }
            // To the head, so that everything that was reported is heard as well.
            whileWriting = () => {};
            queue.stop();
            consume(1e9);
            queue.pump();
            expect(queue.framesPlayed).toBe(heard.length);
            frameCount += heard.length;

            const expected: string[] = [];
            let at = 0;
            const read = (id: number, from: number, to: number): boolean => {
                for (let frame = from; frame < to; frame++, at++) {
                    if (at === heard.length) return false;
                    if (heard[at]!.id !== id) return false;
                    if (heard[at]!.frame !== frame) throw new Error(`seed ${seed}: frame ${heard[at]!.frame} of sound ${id} in the place of ${frame}`);
                }
                return true;
            };
            // What a sound has to be, from its description and the count of its jumps.
            for (const s of all) {
                const jumped = loopsOf(s.id), ended = events.some(e => e.startsWith(`end ${s.id} `));
                jumps += jumped;
                if (!events.includes(`start ${s.id}`)) continue;
                expected.push(`start ${s.id}`);
                let whole = true;
                for (let pass = 0; pass < jumped; pass++) whole &&= read(s.id, pass ? s.loopBegin : s.begin, s.loopEnd);
                expect(whole).toBe(true);
                for (let pass = 0; pass < jumped; pass++) expected.push(`loop ${s.id}`);
                if (left.has(s.id)) expect(jumped).toBe(left.get(s.id)!);
                const loops = s.loopEnd > s.loopBegin ? s.loops : 0, last = !ended || flushed.has(s.id);
                const upTo = !left.has(s.id) && jumped < loops ? s.loopEnd : s.end;
                const done = read(s.id, jumped ? s.loopBegin : s.begin, Math.max(upTo, jumped ? s.loopBegin : s.begin));
                if (!last) {
                    expect(done).toBe(true);
                    if (!left.has(s.id)) expect(jumped).toBe(loops);
                    expected.push(`end ${s.id} at ${at}`);
                }
            }
            expect(at).toBe(heard.length);
            const ends = events.filter(e => e.startsWith("end")).map(e => parseInt(e.slice(4)));
            expect(new Set(ends).size).toBe(ends.length);
            expect(ends.length + queue.length).toBe(all.length);
            expect(events.filter(e => !(e.startsWith("end") && flushed.has(parseInt(e.slice(4)))))).toEqual(expected);
        }
        expect(Math.min(jumps, exits, flushes, stops)).toBeGreaterThan(100);
        expect(frameCount).toBeGreaterThan(100 * 4800);
    });
});