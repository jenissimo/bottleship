import { afterEach, describe, expect, test } from "bun:test";
import { CTRL_PLAY_CURSOR, setCtrl } from "../../src/audio/audio-ring-buffer";
import { WinMM } from "../../src/worker/modules/winmm";
import { System } from "../../src/worker/core/system";
import { TimerWheel } from "../../src/worker/core/scheduler/timer-wheel";
import { ThreadState } from "../../src/worker/core/scheduler/types";

const g = globalThis as { postMessage?: unknown };
g.postMessage ??= () => undefined;

const WOM_OPEN = 0x3bb, WOM_CLOSE = 0x3bc, WOM_DONE = 0x3bd;
const CALLBACK_WINDOW = 0x10000, CALLBACK_THREAD = 0x20000, CALLBACK_EVENT = 0x50000;
const PWFX = 0x100, PHWO = 0x200, HDR = 0x300, HDR2 = 0x340, DATA = 0x400;
const BUFFER_BYTES = 2048;
const WHDR_DONE = 0x1, WHDR_INQUEUE = 0x10;

type Call = (name: string, args: number[]) => number;
const restore: Array<() => void> = [];
afterEach(() => { while (restore.length) restore.pop()!(); });

function setup(flags: number, callback: number) {
    const posted: number[][] = [];
    const events: number[] = [];
    let threadState = ThreadState.RUNNING;
    const system = System.getInstance() as unknown as { windowManager: unknown; scheduler: unknown; process: unknown };
    const { windowManager, scheduler, process } = system;
    const mem = new Uint8Array(0x2000);
    const timerWheel = new TimerWheel();
    system.windowManager = {
        postMessage: (hwnd: number, m: number, w: number, l: number, _x: number, _y: number, tid: number) => posted.push([hwnd, m, w, l, tid ?? 0]),
    };
    system.scheduler = {
        getThreadStateById: (id: number) => (id === 0x2c ? { state: threadState } : null),
        setEvent: (h: number) => events.push(h),
        timerWheel,
    };
    system.process = { getCurrentMemory: () => mem };
    restore.push(() => { Object.assign(system, { windowManager, scheduler, process }); });

    const winmm = new WinMM();
    winmm.initialize({} as never);
    const v = new DataView(mem.buffer);
    v.setUint16(PWFX, 1, true);
    v.setUint16(PWFX + 2, 1, true);
    v.setUint32(PWFX + 4, 22050, true);
    v.setUint32(PWFX + 8, 22050, true);
    v.setUint16(PWFX + 12, 1, true);
    v.setUint16(PWFX + 14, 8, true);
    const call: Call = (name, args) =>
        (winmm.exports[name] as (c: unknown, m: Uint8Array, a: number[]) => number)({ esp: 0 }, mem, args);
    expect(call("waveOutOpen", [PHWO, 0, PWFX, callback, 0x77, flags])).toBe(0);
    const hwo = v.getUint32(PHWO, true);
    const write = (hdr: number) => {
        v.setUint32(hdr, DATA, true);
        v.setUint32(hdr + 4, BUFFER_BYTES, true);
        return call("waveOutWrite", [hwo, hdr, 32]);
    };
    const sab = (winmm as unknown as { waveOutDevices: Map<number, { sab: SharedArrayBuffer }> }).waveOutDevices.get(hwo)!.sab;
    const pollPlayback = (cursor: number) => {
        setCtrl(sab, CTRL_PLAY_CURSOR, cursor);
        const deadline = timerWheel.captureState().entries[0]![1];
        expect(timerWheel.poll(deadline)).toBe(1);
    };
    const headerFlags = (hdr: number) => v.getUint32(hdr + 16, true);
    return { call, hwo, write, posted, events, pollPlayback, headerFlags, setThreadState: (s: ThreadState) => { threadState = s; } };
}

describe("waveOut CALLBACK_WINDOW / CALLBACK_THREAD / CALLBACK_EVENT", () => {
    test("CALLBACK_WINDOW posts MM_WOM_OPEN, one MM_WOM_DONE per returned buffer in order, and MM_WOM_CLOSE", () => {
        const d = setup(CALLBACK_WINDOW, 0x1234);
        expect(d.posted).toEqual([[0x1234, WOM_OPEN, d.hwo, 0, 0]]);
        expect(d.write(HDR)).toBe(0);
        expect(d.write(HDR2)).toBe(0);
        expect(d.call("waveOutReset", [d.hwo])).toBe(0);
        expect(d.call("waveOutClose", [d.hwo])).toBe(0);
        expect(d.posted).toEqual([
            [0x1234, WOM_OPEN, d.hwo, 0, 0],
            [0x1234, WOM_DONE, d.hwo, HDR, 0],
            [0x1234, WOM_DONE, d.hwo, HDR2, 0],
            [0x1234, WOM_CLOSE, d.hwo, 0, 0],
        ]);
    });

    test("CALLBACK_THREAD posts the same messages through the thread queue (hwnd 0)", () => {
        const d = setup(CALLBACK_THREAD, 0x2c);
        expect(d.write(HDR)).toBe(0);
        expect(d.call("waveOutReset", [d.hwo])).toBe(0);
        expect(d.call("waveOutClose", [d.hwo])).toBe(0);
        expect(d.posted).toEqual([
            [0, WOM_OPEN, d.hwo, 0, 0x2c],
            [0, WOM_DONE, d.hwo, HDR, 0x2c],
            [0, WOM_CLOSE, d.hwo, 0, 0x2c],
        ]);
    });

    test("CALLBACK_EVENT signals the event on open, on each returned buffer and on close", () => {
        const d = setup(CALLBACK_EVENT, 0x5150);
        expect(d.write(HDR)).toBe(0);
        expect(d.write(HDR2)).toBe(0);
        expect(d.call("waveOutReset", [d.hwo])).toBe(0);
        expect(d.call("waveOutClose", [d.hwo])).toBe(0);
        expect(d.events).toEqual([0x5150, 0x5150, 0x5150, 0x5150]);
        expect(d.posted).toEqual([]);
    });

    test.each([
        { name: "CALLBACK_WINDOW", mode: CALLBACK_WINDOW, target: 0x1234, hwnd: 0x1234, tid: 0 },
        { name: "CALLBACK_THREAD", mode: CALLBACK_THREAD, target: 0x2c, hwnd: 0, tid: 0x2c },
        { name: "CALLBACK_EVENT", mode: CALLBACK_EVENT, target: 0x5150, hwnd: 0, tid: 0 },
    ])("$name returns played buffers through the timer wheel and allows refilling", ({ mode, target, hwnd, tid }) => {
        const d = setup(mode, target);
        d.posted.length = 0;
        d.events.length = 0;

        const expectCompletions = (...headers: number[]) => {
            expect(d.posted).toEqual(mode === CALLBACK_EVENT ? [] : headers.map(hdr => [hwnd, WOM_DONE, d.hwo, hdr, tid]));
            expect(d.events).toEqual(mode === CALLBACK_EVENT ? headers.map(() => target) : []);
        };

        expect(d.write(HDR)).toBe(0);
        expect(d.write(HDR2)).toBe(0);
        d.pollPlayback(0);
        expectCompletions();
        expect(d.headerFlags(HDR)).toBe(WHDR_INQUEUE);
        expect(d.headerFlags(HDR2)).toBe(WHDR_INQUEUE);

        d.pollPlayback(BUFFER_BYTES);
        expectCompletions(HDR);
        expect(d.headerFlags(HDR)).toBe(WHDR_DONE);
        expect(d.headerFlags(HDR2)).toBe(WHDR_INQUEUE);

        // Requeue the header returned by WOM_DONE, as a streaming client would.
        expect(d.write(HDR)).toBe(0);
        expect(d.headerFlags(HDR)).toBe(WHDR_INQUEUE);
        expectCompletions(HDR);

        d.pollPlayback(2 * BUFFER_BYTES);
        expectCompletions(HDR, HDR2);
        expect(d.headerFlags(HDR2)).toBe(WHDR_DONE);
        expect(d.headerFlags(HDR)).toBe(WHDR_INQUEUE);

        d.pollPlayback(3 * BUFFER_BYTES);
        expectCompletions(HDR, HDR2, HDR);
        expect(d.headerFlags(HDR)).toBe(WHDR_DONE);
        d.pollPlayback(3 * BUFFER_BYTES);
        expectCompletions(HDR, HDR2, HDR);
        expect(d.call("waveOutClose", [d.hwo])).toBe(0);
    });

    test("a terminated or unknown thread receives nothing", () => {
        const dead = setup(CALLBACK_THREAD, 0x2c);
        dead.posted.length = 0;
        dead.setThreadState(ThreadState.TERMINATED);
        expect(dead.call("waveOutClose", [dead.hwo])).toBe(0);
        expect(dead.posted).toEqual([]);
        const unknown = setup(CALLBACK_THREAD, 0x99);
        expect(unknown.posted).toEqual([]);
    });

    test("negative control: CALLBACK_NULL posts and signals nothing", () => {
        const d = setup(0, 0);
        expect(d.write(HDR)).toBe(0);
        expect(d.call("waveOutReset", [d.hwo])).toBe(0);
        expect(d.call("waveOutClose", [d.hwo])).toBe(0);
        expect(d.posted).toEqual([]);
        expect(d.events).toEqual([]);
    });
});
