import { expect, test } from "bun:test";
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
