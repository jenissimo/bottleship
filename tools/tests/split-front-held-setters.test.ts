/**
 * A split front holds its setters back until a call may read device state, and then runs only the
 * last write of each. Here one random guest program runs twice over the real dispatcher, with the
 * hold and with `__splitEagerFront`: every reader must see the same state, the twin must get the
 * same bytes in the same order, and every call must be accounted for.
 */

import { afterEach, expect, test } from "bun:test";
import { ThunkDispatcher, type WbufSplitClient } from "../../src/worker/core/thunking/thunk-dispatcher";
import { WBUF_ARG_SHADER_CONSTANT } from "../../src/worker/core/thunking/wbuf-format";

const flags = globalThis as { __splitEagerFront?: boolean };
afterEach(() => { delete flags.__splitEagerFront; });

const RING_CTRL = 0x3000, RING_DATA = 0x3010, RING_CAP = 0x1000;

/** Ring functions by id: argument count, coalesce mask, options, front policy. */
const FN = {
    State: { id: 21, args: 3, mask: 0x3, policy: "held" },
    Sampler: { id: 22, args: 4, mask: 0x7, policy: "held" },
    // Two setters of one slot, as SetFVF and SetVertexDeclaration are.
    Format: { id: 23, args: 2, mask: 0x1, policy: "held" },
    Layout: { id: 24, args: 2, mask: 0x1, policy: "held" },
    Matrix: { id: 25, args: 5, mask: 0, policy: "held" },
    Constants: { id: 26, args: WBUF_ARG_SHADER_CONSTANT, mask: 0, policy: "held" },
    Draw: { id: 27, args: 2, mask: 0, policy: "independent" },
    Unlock: { id: 28, args: 1, mask: 0, policy: "independent" },
    Capture: { id: 29, args: 1, mask: 0, policy: null },
    Poll: { id: 30, args: 1, mask: 0, policy: "independent" },
    Rect: { id: 32, args: 2, mask: 0, policy: "held" },
    Target: { id: 33, args: 1, mask: 0, policy: "independent" },
    Get: { id: 31, args: 1, mask: 0, policy: null },
} as const;
type Name = keyof typeof FN;
const NAMES = Object.keys(FN) as Name[];

type Op = { fn: Name; args: number[] };

class Device {
    readonly states = new Map<string, number>();
    slot = "none";
    rect = "full";
    draws = 0;
    readonly constants = new Uint32Array(64);
    show(): string {
        return JSON.stringify([[...this.states].sort(), this.slot, this.rect, [...this.constants]]);
    }
}

type PolicyOf = (name: Name) => "held" | "independent" | null;
const registered: PolicyOf = (n) => FN[n].policy;

function session(eager: boolean, policyOf = registered, refusals = true, resets = true) {
    flags.__splitEagerFront = eager;
    const mem = new Uint8Array(0x10000);
    const words = new Uint32Array(mem.buffer);
    const stubs = NAMES.map((n, i) => ({
        dllName: "d3d9", functionName: n, functionId: FN[n].id as number, address: 0x1000 + i * 16, argCount: 3, stackCleanupBytes: 12,
    }));
    const generator = {
        findStubsByName: (_d: string, fn: string) => stubs.filter((s) => s.functionName.toLowerCase() === fn.toLowerCase()),
        getAllStubs: () => stubs,
        getStubById: (id: number) => stubs.find((s) => s.functionId === id),
    };
    const d = new ThunkDispatcher({ add_listener: () => {} } as never, generator as never) as any;
    d.cachedMem8 = mem;
    d.cachedDataView = new DataView(mem.buffer);
    d.cachedMem32 = words;
    d.isDataViewValid = () => true;
    d.writeBufControlAddr = RING_CTRL;
    d.writeBufDataBase = RING_DATA;
    d.writeBufCapacity = RING_CAP;

    const devices = new Map([[1, new Device()], [2, new Device()]]);
    const runs = Object.fromEntries(NAMES.map((n) => [n, 0])) as Record<Name, number>;
    const overwritten = { ...runs };
    const seen: string[] = [];
    const payload = d.registerQueuePayloadHandler(() => { throw new Error("remote queue replayed locally"); });
    let nested = 0;
    const handlers: Record<Name, (at: number) => void> = {
        State: (w) => devices.get(words[w]!)!.states.set(`rs${words[w + 1]}`, words[w + 2]!),
        Sampler: (w) => devices.get(words[w]!)!.states.set(`ss${words[w + 1]}.${words[w + 2]}`, words[w + 3]!),
        Format: (w) => { devices.get(words[w]!)!.slot = `format ${words[w + 1]}`; },
        Layout: (w) => { if (words[w + 1]) devices.get(words[w]!)!.slot = `layout ${words[w + 1]}`; },     // refuses 0
        Matrix: (w) => devices.get(words[w]!)!.states.set(`m${words[w + 1]}`, words[w + 2]! * 100 + words[w + 4]!),
        Constants: (w) => devices.get(words[w]!)!.constants.set(words.subarray(w + 3, w + 3 + words[w + 2]! * 4), words[w + 1]! * 4),
        Draw: (w) => { devices.get(words[w]!)!.draws++; },
        Rect: (w) => { devices.get(words[w]!)!.rect = `rect ${words[w + 1]}`; },
        Unlock: (w) => {
            const bytes = new Uint8Array([words[w]!, 0xaa, 0xbb]);
            expect(d.enqueuePayloadById(payload, 7, 0, 0, 0, bytes, 0, 3)).toBe(true);
        },
        Capture: (w) => { seen.push(`capture ${devices.get(words[w]!)!.show()}`); },
        Poll: () => { throw new Error("a trap has no ring entry"); },
        Get: () => { throw new Error("a trap has no ring entry"); },
        Target: () => { throw new Error("a trap has no ring entry"); },
    };
    for (const n of NAMES) {
        const f = FN[n];
        d.namesTable[f.id] = `d3d9:${n}`;
        const policy = policyOf(n);
        if (policy) d.registerSplitFrontPolicy("d3d9", n, policy, {
            noteOverwritten: (count: number) => { overwritten[n] += count; },
            resettable: n === "Rect" && resets,
            resets: n === "Target",
            tally: n === "Draw" ? (object: number, count: number) => {
                runs.Draw += count;
                devices.get(object)!.draws += count;
            } : undefined,
            takesEffect: n === "Layout" && refusals ? (m32: Uint32Array, ptr: number) => m32[(ptr >> 2) + 1] !== 0 : undefined,
        });
        if (n === "Poll" || n === "Get" || n === "Target") continue;
        d.writeBufHandlerTable[f.id] = (_m8: Uint8Array, _m32: Uint32Array, ptr: number) => { runs[n]++; handlers[n](ptr >> 2); };
        d.writeBufArgCountTable[f.id] = f.args;
        d.writeBufCoalesceMaskTable[f.id] = f.mask;
        d.writeBufBarrierTable[f.id] = n === "Draw" || n === "Capture" || n === "Unlock" ? 1 : 0;
        d.noteWriteBufTransportSafety(f.id, "d3d9", n === "Unlock");
    }

    const twin: number[] = [];
    const client: WbufSplitClient = {
        armed: () => true,
        drainBegin: () => { nested++; }, drainEnd: () => { nested--; },
        replayBegin: () => {}, replayEnd: () => {},
        ship: (queue, end) => { twin.push(...queue.subarray(0, end)); return true; },
    };
    d.setWbufSplitClient(client);
    const trap = (n: Name) => {
        d.drainSplitRing(FN[n].id);
        expect(nested).toBe(0);
    };
    return {
        d, words, twin, seen, runs, overwritten, devices, trap,
        head: () => words[RING_CTRL >> 2]!,
        call({ fn, args }: Op): void {
            if (fn === "Poll") return trap(fn);
            if (fn === "Target") {
                trap(fn);
                devices.get(args[0]!)!.rect = "full";
                return;
            }
            if (fn === "Get") {
                trap(fn);
                seen.push(`get ${devices.get(args[0]!)!.show()}`);
                return;
            }
            // A full ring sends the stub to its trap, which has to make room.
            if (words[RING_CTRL >> 2]! + (args.length + 1) * 4 > RING_CAP) trap(fn);
            const at = words[RING_CTRL >> 2]!;
            expect(at + (args.length + 1) * 4).toBeLessThanOrEqual(RING_CAP);
            words.set([FN[fn].id, ...args], (RING_DATA + at) >> 2);
            words[RING_CTRL >> 2] = at + (args.length + 1) * 4;
        },
        finish(): void {
            trap("Get");
            for (const [ptr, device] of devices) seen.push(`end ${ptr} ${device.show()} ${device.draws} draws`);
            d.executeWbufQueue();
        },
    };
}

function program(seed: number, length: number): Op[] {
    let x = seed | 1;
    const pick = (n: number) => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) % n; };
    return Array.from({ length }, (): Op => {
        const device = pick(8) ? 1 : 2, value = pick(1000);
        const op = pick(100);
        if (op < 22) return { fn: "State", args: [device, pick(12), value] };
        if (op < 34) return { fn: "Sampler", args: [device, pick(3), pick(3), value] };
        if (op < 40) return { fn: "Format", args: [device, value] };
        if (op < 46) return { fn: "Layout", args: [device, pick(3) ? value : 0] };
        if (op < 50) return { fn: "Matrix", args: [device, pick(2), value, 1, 2] };
        if (op < 72) {
            const count = 1 + pick(4);
            return { fn: "Constants", args: [device, pick(12), count, ...Array.from({ length: count * 4 }, () => pick(1000))] };
        }
        if (op < 80) return { fn: "Draw", args: [device, value] };
        if (op < 83) return { fn: "Rect", args: [device, value] };
        if (op < 86) return { fn: "Target", args: [device] };
        if (op < 89) return { fn: "Unlock", args: [pick(200)] };
        if (op < 91) return { fn: "Capture", args: [device] };
        if (op < 98) return { fn: "Poll", args: [device] };
        return { fn: "Get", args: [device] };
    });
}

function run(ops: Op[], eager: boolean, policyOf?: PolicyOf, refusals?: boolean, resets?: boolean) {
    const s = session(eager, policyOf, refusals, resets);
    for (const op of ops) s.call(op);
    s.finish();
    return s;
}

/** The writes of `fn` a reader can tell apart: the last one of each key before every reader. */
function lastWrites(ops: Op[], fn: Name, keyArgs: number): number {
    let count = 0;
    let keys = new Set<string>();
    for (const op of ops) {
        if (op.fn === fn) keys.add(op.args.slice(0, keyArgs).join());
        else if (op.fn === "Get" || op.fn === "Capture") { count += keys.size; keys = new Set(); }
    }
    return count + keys.size;
}

for (const seed of [1, 2, 3, 4, 5]) {
    test(`every reader sees the eager front's state, and the twin its bytes (seed ${seed})`, () => {
        const ops = program(seed * 0x9e3779b1, 6000);
        const eager = run(ops, true), held = run(ops, false);
        expect(held.seen.findIndex((state, i) => state !== eager.seen[i])).toBe(-1);
        expect(held.seen.length).toBe(eager.seen.length);
        expect(held.seen.length).toBeGreaterThan(100);
        expect(held.twin.length).toBe(eager.twin.length);
        expect(Buffer.from(held.twin).equals(Buffer.from(eager.twin))).toBe(true);
        expect([held.head(), eager.head()]).toEqual([0, 0]);
        for (const n of NAMES) expect([n, held.runs[n] + held.overwritten[n]]).toEqual([n, eager.runs[n] + eager.overwritten[n]]);
        expect(eager.overwritten.State).toBe(0);
        // Counted from the program alone: one run per state written since the last reader. The ring
        // passing its half, and two keys in one slot, add a few.
        const needed = lastWrites(ops, "State", 2);
        expect(held.runs.State).toBeGreaterThanOrEqual(needed);
        expect(held.runs.State).toBeLessThan(needed * 1.1);
        expect(eager.runs.State).toBeGreaterThan(needed * 1.2);
        const stats = held.d.getWbufDeferStats();
        expect(stats.frontTrapsPassed).toBeGreaterThan(50);
        expect(stats.frontOverwritten).toBe(NAMES.reduce((sum, n) => sum + held.overwritten[n], 0));
    });
}

test("the comparison notices a wrong declaration", () => {
    const ops = program(77, 6000);
    const right = run(ops, true).seen.join();
    expect(run(ops, false).seen.join() === right).toBe(true);
    const readerNotNamed = run(ops, false, (n) => (n === "Capture" ? "independent" : FN[n].policy));
    expect(readerNotNamed.seen.join() === right).toBe(false);
    const refusalNotNamed = run(ops, false, registered, false);
    expect(refusalNotNamed.seen.join() === right).toBe(false);
    const resetNotNamed = run(ops, false, registered, true, false);
    expect(resetNotNamed.seen.join() === right).toBe(false);
});

test("a trap that resets some held state runs those setters and leaves the rest waiting", () => {
    const s = session(false);
    s.call({ fn: "State", args: [1, 1, 10] });
    s.call({ fn: "Rect", args: [1, 5] });
    s.call({ fn: "Rect", args: [2, 6] });
    s.call({ fn: "Target", args: [1] });
    expect([s.runs.State, s.runs.Rect, s.devices.get(1)!.rect, s.devices.get(2)!.rect]).toEqual([0, 2, "full", "rect 6"]);
    s.call({ fn: "Rect", args: [1, 7] });
    s.call({ fn: "Get", args: [1] });
    expect([s.runs.State, s.runs.Rect, s.devices.get(1)!.rect]).toEqual([1, 3, "rect 7"]);
});

test("a call nobody classified is a reader, and an unregistered setter runs in its place", () => {
    const s = session(false, (n) => (n === "Format" || n === "Poll" ? null : FN[n].policy));
    s.call({ fn: "Layout", args: [1, 5] });
    s.call({ fn: "Format", args: [1, 6] });
    s.trap("Draw");
    expect([s.devices.get(1)!.slot, s.runs.Layout, s.runs.Format]).toEqual(["format 6", 1, 1]);
    s.call({ fn: "Layout", args: [1, 7] });
    s.trap("Draw");
    expect(s.devices.get(1)!.slot).toBe("format 6");
    s.call({ fn: "Poll", args: [1] });
    expect(s.devices.get(1)!.slot).toBe("layout 7");
});

test("held entries stay in the ring until half of it is used", () => {
    const s = session(false);
    let polls = 0;
    while (s.runs.State === 0) {
        s.call({ fn: "State", args: [1, 1, polls] });
        const head = s.head();
        s.trap("Poll");
        if (s.runs.State === 0) expect(s.head()).toBe(head);
        polls++;
    }
    expect(polls * 16).toBe(RING_CAP / 2 + 16);
    expect([s.head(), s.runs.State, s.overwritten.State]).toEqual([0, 1, polls - 1]);
});

test("a held setter that throws is skipped once, the rest of the list survives it", () => {
    const s = session(false);
    s.call({ fn: "State", args: [1, 1, 10] });
    s.call({ fn: "Sampler", args: [9, 0, 0, 1] });          // no such device
    s.call({ fn: "State", args: [1, 2, 20] });
    s.trap("Poll");
    const queued = s.d.queuedWbufBytes();
    expect(() => s.trap("Get")).toThrow();
    expect(s.d.writeBufferPendingBytes()).toBeGreaterThan(0);
    s.d.syncSplitFront();
    expect(s.devices.get(1)!.show()).toContain('[["rs1",10],["rs2",20]]');
    expect([s.runs.State, s.runs.Sampler, s.head(), s.d.queuedWbufBytes()]).toEqual([2, 1, 0, queued]);
});

test("a reader outside a trap gets current state, and the safe point sees what waits", () => {
    const s = session(false);
    s.call({ fn: "State", args: [1, 3, 30] });
    s.trap("Poll");
    s.d.executeWbufQueue();
    expect(s.d.writeBufferPendingBytes()).toBe(16);
    expect(() => s.d.captureState()).toThrow("not flushed");
    s.d.syncSplitFront();
    expect([s.d.writeBufferPendingBytes(), s.head()]).toEqual([0, 0]);
    expect(s.devices.get(1)!.states.get("rs3")).toBe(30);
});

test("the queue goes on after a ship that took its buffer", () => {
    const s = session(false);
    const taken: number[] = [];
    const asked: number[] = [];
    s.d.setWbufSplitClient({
        armed: () => true, drainBegin: () => {}, drainEnd: () => {}, replayBegin: () => {}, replayEnd: () => {},
        ship: (queue: Uint8Array, end: number) => {
            taken.push(...new Uint32Array(structuredClone(queue.buffer, { transfer: [queue.buffer] }), 0, end / 4));
            return true;
        },
        queueBuffer: (bytes: number) => { asked.push(bytes); return new ArrayBuffer(bytes + 64); },
    });
    for (let i = 0; i < 5; i++) {
        s.call({ fn: "Draw", args: [1, i] });
        s.trap("Poll");
        s.d.executeWbufQueue();
    }
    expect(taken).toEqual([0, 1, 2, 3, 4].flatMap((i) => [FN.Draw.id, 1, i]));
    expect(asked).toEqual([12, 12, 12, 12, 12]);
});
