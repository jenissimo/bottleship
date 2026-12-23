/**
 * The frame pacer must never outlive the display it paces to.
 *
 * A permit comes from requestAnimationFrame, and rAF delivery is conditional on the page
 * actually being rendered: a hidden tab, a window Chrome considers occluded, a compositor
 * that stops for any other reason — callbacks simply stop, with `document.visibilityState`
 * still "visible". Because a Blt/Flip to the primary is an ASYNC THUNK, a permit that never
 * arrives parks the GUEST THREAD that issued it, and the emulator does not slow down — it
 * stops, until someone looks at the tab again. Measured on Discworld Noir in a hidden tab:
 * 0 presents in 30 s before this, ~22/s after.
 *
 * Two properties, both of which held only accidentally before:
 *   - a wait releases even when no frame ever arrives (this file's rAF never fires);
 *   - a second waiter does not strand the first — the slot holds ONE resolver, and
 *     overwriting it used to drop whoever was already parked.
 */
import { beforeEach, afterEach, describe, expect, spyOn, test } from "bun:test";

/** rAF that never fires: the whole point is a pacer with no frames to pace to. */
const originalRaf = (globalThis as Record<string, unknown>).requestAnimationFrame;
let rafCallbacks: FrameRequestCallback[] = [];

beforeEach(() => {
    rafCallbacks = [];
    (globalThis as Record<string, unknown>).requestAnimationFrame = ((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
    }) as typeof requestAnimationFrame;
});

afterEach(() => {
    (globalThis as Record<string, unknown>).requestAnimationFrame = originalRaf;
});

/** Fresh module instance per test — the pacer is a singleton with wait state. */
async function freshPacer() {
    const mod = await import(`../../src/worker/core/frame-pacer?stall=${Math.random()}`);
    const pacer = mod.framePacer as {
        start(): void;
        stop(): void;
        waitForFrameSlot(o?: { nonBlocking?: boolean }): Promise<void>;
        getStats(): { stalledReleases: number };
    };
    pacer.start();
    return pacer;
}

describe("FramePacer without frames", () => {
    test("a frame-slot wait releases even when rAF never fires", async () => {
        const pacer = await freshPacer();
        const t0 = performance.now();
        // No rAF callback is ever invoked here — this is the hidden-tab / occluded-window case.
        await pacer.waitForFrameSlot();
        const elapsed = performance.now() - t0;

        expect(elapsed).toBeGreaterThan(100);   // it really did wait for a frame first
        expect(elapsed).toBeLessThan(2000);     // and gave up rather than parking forever
        expect(pacer.getStats().stalledReleases).toBe(1);
        pacer.stop();
    });

    test("a second waiter neither strands nor releases the first — the FRAME does", async () => {
        const pacer = await freshPacer();
        const done = [false, false];
        const first = pacer.waitForFrameSlot().then(() => { done[0] = true; });
        const second = pacer.waitForFrameSlot().then(() => { done[1] = true; });

        // Arriving second must not hand the first one its permit: releasing on overlap is
        // pacing silently switched off, which reads as a huge FPS number with visible spikes.
        await new Promise((r) => setTimeout(r, 60));
        expect(done).toEqual([false, false]);

        // One frame releases everyone parked on it — they were all waiting for this frame.
        for (const cb of rafCallbacks.splice(0)) cb(performance.now());
        await Promise.all([first, second]);
        expect(done).toEqual([true, true]);
        expect(pacer.getStats().stalledReleases).toBe(0);
        pacer.stop();
    });
});

describe("FramePacer watchdog length", () => {
    /** Deliver two real frames ~10 ms apart so the pacer has a measured refresh period. */
    async function primeWithFrames(pacer: { stop(): void }) {
        for (let i = 0; i < 3; i++) {
            for (const cb of rafCallbacks.splice(0)) cb(performance.now());
            await new Promise((r) => setTimeout(r, 10));
        }
    }

    test("first stall after live frames releases after ~2 periods, not 250 ms", async () => {
        const pacer = await freshPacer();
        await primeWithFrames(pacer);
        // Drain the pre-queued permit so the next wait really parks.
        await pacer.waitForFrameSlot();
        const t0 = performance.now();
        await pacer.waitForFrameSlot();
        const elapsed = performance.now() - t0;
        expect(elapsed).toBeGreaterThan(25);
        expect(elapsed).toBeLessThan(180);
        expect(pacer.getStats().stalledReleases).toBe(1);
        pacer.stop();
    });

    test("late frames keep the cadence for seconds, a stopped display the full 250 ms guard", async () => {
        const pacer = await freshPacer();
        await primeWithFrames(pacer);
        await pacer.waitForFrameSlot();
        // From here on time is what the watchdogs sleep, and no frame arrives.
        let clock = performance.now();
        const sleeps: number[] = [];
        const now = spyOn(performance, "now").mockImplementation(() => clock);
        const timer = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number) => {
            sleeps.push(ms);
            queueMicrotask(() => { clock += ms; run(); });
            return 0;
        }) as never);
        const start = clock;
        try {
            while (clock - start < 5000) await pacer.waitForFrameSlot();
        } finally {
            now.mockRestore();
            timer.mockRestore();
        }
        const full = sleeps.indexOf(250);
        const late = sleeps.slice(0, full);
        expect(late.every((ms) => ms >= 33 && ms <= 100)).toBe(true);
        expect(late.reduce((a, b) => a + b, 0)).toBeGreaterThan(2500);
        expect(late.reduce((a, b) => a + b, 0)).toBeLessThan(3200);
        expect(sleeps.slice(full).every((ms) => ms === 250)).toBe(true);
        expect(pacer.getStats().stalledReleases).toBe(sleeps.length);
        pacer.stop();
    });
});
