/**
 * The dispatcher has ONE WbufSplitClient, so every API's split devices share one stream: one
 * client, one queue record id, slots numbered across profiles, every profile's replay bracket
 * around each queue run, and each record replayed on the twin of its own slot.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { attachSplit, resetSplitStreamForTests, splitFlush, splitStats } from "../../src/worker/render/split/stream";
import type { SplitProfile } from "../../src/worker/render/split/types";
import { LogCategory } from "../../src/worker/core/logger";

class Device {
    role = "both" as "both" | "front" | "render";
    renderTwin: Device | null = null;
    splitFrontResult: unknown = undefined;
    splitFramesRemote = false;
    splitPresentGate = null;
    splitFetchTexture = null;
    calls: string[] = [];
    constructor(readonly tag: string) {}
    adoptSplitLossSource(): void {}
    copyTextureShadow(): Uint8Array | null { return null; }
    setState(v: number): number { this.calls.push(`${this.tag}:setState(${v})`); return 0; }
}

function profile(kind: string, brackets: string[]): SplitProfile<Device> {
    return {
        kind, logCategory: LogCategory.SYSTEM, recorded: ["setState"], delegated: [],
        fences: new Set(), readbackFences: new Set(), transforms: {}, postRecords: {}, unsupported: new Set(), audited: [],
        presentDepth: () => 2, twinOptions: () => ({}),
        createScreen: () => { throw new Error("in-process"); },
        replayBegin: () => brackets.push(`${kind}+`), replayEnd: () => brackets.push(`${kind}-`),
    };
}

function dispatcher() {
    let handler: ((m8: Uint8Array, m32: Uint32Array, ptr: number) => void) | null = null;
    const clients: Array<{ replayBegin(): void; replayEnd(): void }> = [];
    const queue: Uint8Array[] = [];
    let handlerRegistrations = 0;
    return {
        clients, queue, registrations: () => handlerRegistrations,
        registerQueuePayloadHandler: (h: typeof handler) => { handler = h; handlerRegistrations++; return 7; },
        enqueuePayloadById: (_id: number, h0: number, h1: number, h2: number, h3: number,
            src: Uint8Array, off: number, len: number, tail: Uint8Array | null = null) => {
            const size = len + (tail ? tail.length : 0);
            const bytes = new Uint8Array(20 + Math.ceil(size / 4) * 4);
            new Uint32Array(bytes.buffer).set([h0, h1, h2, h3, size]);
            bytes.set(src.subarray(off, off + len), 20);
            if (tail) bytes.set(tail, 20 + len);
            queue.push(bytes);
            return true;
        },
        executeWbufQueue: () => {
            const c = clients[clients.length - 1]!;
            c.replayBegin();
            try { for (const b of queue.splice(0)) { handler!(b, new Uint32Array(b.buffer), 0); b.fill(0xee); } } finally { c.replayEnd(); }
        },
        setWbufSplitClient: (c: never) => { clients.push(c); },
    };
}

afterEach(() => resetSplitStreamForTests());

describe("split engine: several APIs on one dispatcher", () => {
    test("two profiles share one client and stream; records reach their own twins", () => {
        resetSplitStreamForTests();
        const d = dispatcher();
        const brackets: string[] = [];
        const a = profile("a", brackets), b = profile("b", brackets);
        const frontA = new Device("frontA"), twinA = new Device("twinA");
        const frontB = new Device("frontB"), twinB = new Device("twinB");
        attachSplit(a, frontA, twinA, d, null);
        attachSplit(b, frontB, twinB, d, null);
        expect(d.clients).toHaveLength(1);
        expect(d.registrations()).toBe(1);
        frontA.setState(1);
        frontB.setState(2);
        frontA.setState(3);
        splitFlush();
        expect(twinA.calls).toEqual(["twinA:setState(1)", "twinA:setState(3)"]);
        expect(twinB.calls).toEqual(["twinB:setState(2)"]);
        expect(brackets).toEqual(["a+", "b+", "b-", "a-"]);
        const stats = splitStats()!;
        expect(stats.recorded).toBe(3);
        expect(stats.replayed).toBe(3);
        expect(stats.divergences).toEqual({});
        expect(stats.replayErrors).toEqual({});
    });
});
