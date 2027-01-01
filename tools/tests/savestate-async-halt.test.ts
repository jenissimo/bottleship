import { expect, test } from "bun:test";
import { haltAtSafePoint, HALT_ATTEMPTS, type HaltIo } from "../../src/worker/savestate/halt";
import type { Readiness } from "../../src/worker/savestate/readiness";

function loop(kind: "async-park" | "async-restore", paused = false) {
    let edge: (() => void) | undefined;
    let pending = true;
    let turns = 0;
    const io = {
        isPaused: () => paused,
        isRunning: () => !paused,
        pause: () => { paused = true; },
        resume: () => { paused = false; },
        flushWriteBuffer() {},
        async flushOverlay() {},
        readiness: (): Readiness => ({
            ready: !pending, restartableParks: 0,
            blockers: pending ? [{ kind, detail: "thread 1 in Present" }] : [],
        }),
        afterRestore: (f: () => void) => {
            edge = f;
            return () => { edge = undefined; };
        },
        async sleep() {
            turns++;
            pending = false;
            edge?.();
            if (!paused) pending = true;
        },
    };
    return { io, turns: () => turns, armed: () => !!edge, block: () => { pending = true; } };
}

for (const kind of ["async-park", "async-restore"] as const) {
    test("stop between completion and the next call: " + kind, async () => {
        const g = loop(kind);
        const point = await haltAtSafePoint(g.io);
        expect(g.io.isPaused()).toBe(true);
        expect(g.turns()).toBe(1);
        expect(g.armed()).toBe(false);
        point.stillReady();
        g.block();
        expect(() => point.stillReady()).toThrow("safe point was lost");
        point.release();
        expect(g.io.isPaused()).toBe(false);
    });
}

test("a missing completion never permits capture", async () => {
    const g = loop("async-park");
    let turns = 0;
    const io: HaltIo = { ...g.io, sleep: async () => { turns++; } };
    await expect(haltAtSafePoint(io)).rejects.toThrow("no safe point");
    expect(turns).toBe(HALT_ATTEMPTS);
    expect(g.armed()).toBe(false);
    expect(io.isPaused()).toBe(false);
});

test("do not run a paused guest to force a completion", async () => {
    const g = loop("async-park", true);
    await expect(haltAtSafePoint(g.io)).rejects.toThrow("session is paused");
    expect(g.turns()).toBe(0);
    expect(g.armed()).toBe(false);
    expect(g.io.isPaused()).toBe(true);
});
