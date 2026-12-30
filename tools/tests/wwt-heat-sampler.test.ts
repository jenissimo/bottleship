import { describe, expect, test } from "bun:test";
import { HeatRecording, HeatSampler, isIndirectCall, type HeatCpu } from "../../src/worker/wwt/heat-sampler";

const RUNNING = 0x100, AWAKE = 0x104, ESP = 0x108, EIP = 0x10c, WANTED = 0x110, STACK = 0x20000, CODE = 0x30000, OTHER = 0x38000, LIMIT = 0x40000;
const cpu: HeatCpu = { runs: [[RUNNING, 1], [AWAKE, 0]], esp: ESP, eip: EIP };

function setup(looks = 1) {
    const memory = new SharedArrayBuffer(0x50000), bytes = new Uint8Array(memory), view = new DataView(memory);
    const put = (at: number, ...values: number[]) => values.forEach((value, i) => view.setUint32(at + 4 * i, value, true));
    put(RUNNING, 1);
    put(ESP, STACK);
    const call = (at: number, to: number) => { bytes[at] = 0xe8; view.setInt32(at + 1, to - at - 5, true); return at + 5; };
    const callIndirect = (at: number) => { bytes.set([0xff, 0xd0], at); return at + 2; };
    const source = { memory, cpus: [cpu], guestLimit: LIMIT, wanted: WANTED, looks, pauseMs: 1000,
        code: [{ start: CODE, end: CODE + 0x4000 }, { start: OTHER, end: OTHER + 0x1000 }] };
    const sampler = new HeatSampler(source);
    const look = () => { sampler.look(cpu); const { looks, ...rows } = sampler.take(); return { looks, ...Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, [...v]])) }; };
    return { bytes, put, call, callIndirect, look, source };
}
const nothing = { running: [], callers: [], stacked: [], resumed: [], calls: [] };

describe("a look at a CPU", () => {
    test("finds the function of a call that has not returned, and those that wait below it", () => {
        const { put, call, look } = setup(), at = CODE + 0x20;
        const ret = call(at, CODE + 0x100), outer = call(at + 0x20, CODE), other = call(OTHER + 0x10, CODE);
        // A recursion, and values that only look like code.
        put(STACK, ret, 1, outer, CODE + 0x300, outer, OTHER - 0x100, other);
        expect(look()).toEqual({ looks: 1, ...nothing, running: [CODE + 0x100, 1], callers: [ret, 1], stacked: [ret, 1, outer, 1, other, 1] });
    });

    test("takes the target of an indirect call from the CPU state, behind the jumps of an import", () => {
        const { bytes, put, callIndirect, look } = setup(), ret = callIndirect(CODE + 0x20);
        put(STACK, ret);
        put(EIP, CODE + 0x200);
        bytes.set([0xff, 0x25], CODE + 0x200);
        put(CODE + 0x202, CODE + 0x800);
        put(CODE + 0x800, OTHER + 0x300);
        look();
        expect(look()).toEqual({ looks: 2, running: [OTHER + 0x300, 2], callers: [ret, 2], stacked: [ret, 2], resumed: [CODE + 0x200, 2], calls: [ret, OTHER + 0x300, 2] });
    });

    test("finds where the guest went on after a call, behind the arguments that it took off", () => {
        const { put, call, look } = setup(), ret = call(CODE + 0x20, CODE + 0x100);
        put(STACK - 12, ret);
        put(STACK, 12345);
        put(EIP, ret);
        expect(look()).toEqual({ looks: 1, ...nothing, running: [ret, 1], resumed: [ret, 1] });
        // Or after a stop anywhere.
        put(EIP, CODE + 0x44);
        expect(look().resumed).toEqual([ret, 1, CODE + 0x44, 1]);
    });

    test("does not count while the CPU is elsewhere, asleep or without a stack", () => {
        const { put, look } = setup();
        for (const [address, value, usual] of [[RUNNING, 0, 1], [AWAKE, 7, 0], [ESP, 0xfffffffc, STACK], [ESP, STACK + 1, STACK], [ESP, 0x40, STACK]] as const) {
            put(address, value);
            expect(look()).toEqual({ looks: 0, ...nothing });
            put(address, usual);
        }
        expect(look()).toEqual({ looks: 1, ...nothing });
    });

    test("in a call of the host tells where the guest goes on, and is no look at its code", () => {
        const { put, call, look } = setup(), ret = call(CODE + 0x20, CODE + 0x100);
        put(STACK, ret);
        put(RUNNING, 0);
        expect(look()).toEqual({ looks: 0, ...nothing, resumed: [ret, 1] });
    });
});

test("every form of an indirect call is known, a jump is none", () => {
    const calls = [[0xff, 0xd0], [0xff, 0x12], [0xff, 0x14, 0x81], [0xff, 0x52, 8], [0xff, 0x54, 0x24, 8],
        [0xff, 0x15, 1, 2, 3, 4], [0xff, 0x92, 0, 1, 0, 0], [0xff, 0x14, 0x85, 0, 1, 0, 0], [0xff, 0x94, 0x24, 0, 1, 0, 0]];
    const at = (code: number[]) => { const bytes = new Uint8Array(32); bytes.set(code, 16 - code.length); return bytes; };
    for (const code of calls) expect([code, isIndirectCall(at(code), 16)]).toEqual([code, true]);
    for (const code of [[0xff, 0xe0], [0xff, 0x25, 1, 2, 3, 4], [0x90, 0x90]]) expect(isIndirectCall(at(code), 16)).toBe(false);
});

test("a recording looks only while it is wanted, keeps the clock meanwhile, and rests between its bursts", () => {
    const { put, call, source } = setup(300);
    put(STACK, call(CODE + 0x20, CODE + 0x100));
    let ticks = 0;
    const recording = new HeatRecording(source, () => ticks++), clock = performance.now;
    // Each question for the time takes 0.05 ms.
    let now = 1000;
    performance.now = () => now += 0.05;
    try {
        expect(recording.poll()).toBeUndefined();
        expect(ticks).toBe(0);
        put(WANTED, 1);
        expect(recording.poll()).toBeUndefined();
        const burst = ticks;
        expect(burst).toBeGreaterThan(100);
        expect(recording.poll()).toBeUndefined();
        expect(ticks).toBe(burst);
        let heat;
        for (let i = 0; i < 10 && !heat; i++) {
            now += 1500;
            heat = recording.poll();
        }
        expect(heat!.looks).toBe(ticks);
        expect([...heat!.running]).toEqual([CODE + 0x100, ticks]);
    } finally { performance.now = clock; }
});
