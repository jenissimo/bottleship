import { expect, spyOn, test } from "bun:test";
import { GuestProcessor } from "../../src/worker/wwt/processors/guest-processor";
import * as P from "../../src/worker/wwt/processors/protocol";
import { WwtWallClock } from "../../src/worker/wwt/wall-clock";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function armed(clock: WwtWallClock): Promise<void> {
    for (let i = 0; i < 500 && clock.arm(1) === undefined; i++) await sleep(1);
    expect(clock.arm(1)).toBeDefined();
}

for (const correction of [-420, 420]) {
    test(`a ${correction} ms system time correction between two threads does not shift the clock`, async () => {
        const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
        const timeOrigin = performance.timeOrigin;
        Object.defineProperty(performance, "timeOrigin", { value: timeOrigin + correction, configurable: true });
        const clock = new WwtWallClock(memory, 64);
        try {
            await clock.init();
            clock.setRunning(true);
            for (let round = 0; round < 2; round++) {
                await sleep(60);
                const now = clock.now();
                expect(now).toBeGreaterThanOrEqual(30);
                expect(now).toBeLessThanOrEqual(performance.now() - clock.origin);
                clock.reset();
                await armed(clock);
            }
        } finally {
            clock.dispose();
            Object.defineProperty(performance, "timeOrigin", { value: timeOrigin, configurable: true });
        }
    });
}

const ORIGIN = 1000;
/** A host clock, and a thread that is stopped for some time right after each look at it. The others go on with the tick meanwhile. */
function stoppedAfterEachLook(tick: Uint32Array, use: (host: { time: number; stop: number }) => void): void {
    const host = { time: ORIGIN, stop: 50 };
    const look = spyOn(performance, "now").mockImplementation(() => {
        const seen = host.time;
        host.time += host.stop;
        Atomics.store(tick, 0, host.time - ORIGIN);
        return seen;
    });
    try { use(host); } finally { look.mockRestore(); }
}

test("a processor that is stopped while it reads the clock does not run ahead from then on", () => {
    const buffer = new SharedArrayBuffer(P.CONTROL_BYTES), tick = new Uint32Array(new SharedArrayBuffer(4)), times = new Float64Array(buffer);
    times[P.TICK_ORIGIN] = ORIGIN;
    // Only what its clock needs.
    const processor = Object.assign(Object.create(GuestProcessor.prototype), {
        ints: new Int32Array(buffer), times, control: 0, tick, clockSetting: 0, clockOffset: -Infinity, lastNow: 0,
    }) as { now(): number };
    stoppedAfterEachLook(tick, host => {
        for (let i = 0; i < 20; i++) expect(processor.now()).toBe(host.time - host.stop);
    });
});

test("a ticker that is stopped while it reads the clock does not run ahead from then on", async () => {
    const scope = globalThis as unknown as { onmessage: unknown; postMessage: unknown }, { onmessage, postMessage } = scope;
    const buffer = new SharedArrayBuffer(4), tick = new Uint32Array(buffer);
    scope.postMessage = () => {};
    try {
        await import("../../src/worker/wwt/wall-clock.worker");
        const tell = (data: unknown) => (scope.onmessage as (event: { data: unknown }) => void)({ data });
        stoppedAfterEachLook(tick, host => {
            // The tick and the host's clock start together.
            host.stop = 0;
            tell({ buffer, address: 0 });
            // Each "resume" updates the tick once.
            const update = () => { tell("resume"); tell("pause"); };
            host.stop = 50;
            for (let i = 0; i < 20; i++) update();
            host.stop = 0;
            update();
            expect(Atomics.load(tick, 0)).toBe(host.time - ORIGIN);
        });
    } finally {
        Object.assign(scope, { onmessage, postMessage });
    }
});

test("the ticker continues from a value its owner published ahead of it", async () => {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const clock = new WwtWallClock(memory, 64);
    await clock.init();
    try {
        clock.setRunning(true);
        clock.publish(performance.now() + 500);
        const ahead = clock.now();
        expect(ahead).toBeGreaterThanOrEqual(500);
        await sleep(60);
        expect(clock.now() - ahead).toBeGreaterThanOrEqual(20);
        expect(clock.now() - ahead).toBeLessThan(500);
    } finally {
        clock.dispose();
    }
});
