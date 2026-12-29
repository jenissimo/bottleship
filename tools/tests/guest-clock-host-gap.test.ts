import { afterEach, expect, test } from "bun:test";
import { TimeService } from "../../src/worker/runtime/time";
import { TimerWheel } from "../../src/worker/core/scheduler/timer-wheel";
import { TimerKind } from "../../src/worker/core/scheduler/types";

const realNow = performance.now;
const realWarn = console.warn;
let host = 0;
afterEach(() => { performance.now = realNow; console.warn = realWarn; });

function start(virtual: boolean): { time: TimeService; warnings: string[] } {
    const warnings: string[] = [];
    host = 1000;
    performance.now = () => host;
    console.warn = (text: string) => { warnings.push(text); };
    const time = new TimeService();
    if (virtual) time.enableVirtualTime();
    return { time, warnings };
}

test("the wall-paced clock keeps running at full speed after a gap of more than a minute", () => {
    const { time, warnings } = start(false);
    const before = time.nowMs();
    host += 92_500;
    const resumed = time.nowMs();
    expect(resumed - before).toBeCloseTo(16.666, 3);
    for (let i = 1; i <= 100; i++) {
        host += 25;
        expect(time.nowMs() - resumed).toBeCloseTo(i * 25, 3);
    }
    expect(warnings).toHaveLength(1);
});

test("a second gap is skipped as well and a shorter one is passed on", () => {
    const { time, warnings } = start(false);
    time.nowMs();
    host += 70_000;
    time.nowMs();
    host += 500;
    const before = time.nowMs();
    host += 80_000;
    expect(time.nowMs() - before).toBeCloseTo(16.666, 3);
    const last = time.nowMs();
    host += 59_000;
    expect(time.nowMs() - last).toBeCloseTo(59_000, 3);
    expect(warnings).toHaveLength(2);
});

test("other guest processors are told that the clock was set", () => {
    const { time } = start(false);
    const origin = host;
    time.nowMs();
    const setting = time.settings;
    host += 59_000;
    time.nowMs();
    expect(time.settings).toBe(setting);
    host += 92_500;
    const now = time.nowMs();
    expect(time.settings).not.toBe(setting);
    expect(now - time.fromPerformanceNow(origin)).toBeCloseTo(host - origin, 3);
});

test("the clock goes on, and other processors are told, when the host's clock steps back", () => {
    const { time } = start(false);
    const origin = host;
    host += 40_000;
    const before = time.nowMs(), setting = time.settings;
    // A sample from before the last answer is no step back.
    expect(time.nowMs(host - 5)).toBe(before);
    expect(time.settings).toBe(setting);
    host -= 40_000;
    expect(time.nowMs()).toBe(before);
    expect(time.settings).not.toBe(setting);
    host += 25;
    expect(time.nowMs()).toBeCloseTo(before + 25, 3);
    expect(time.nowMs() - time.fromPerformanceNow(origin)).toBeCloseTo(host - origin, 3);
});

test("the instruction-paced clock still continues from the clamped value", () => {
    const { time, warnings } = start(true);
    const before = time.nowMs();
    time.advanceVirtualTime(92_500);
    expect(time.nowMs() - before).toBeCloseTo(16.666, 3);
    time.advanceVirtualTime(10);
    expect(time.nowMs() - before).toBeCloseTo(26.666, 3);
    expect(warnings).toHaveLength(1);
});

test("a periodic timer fires once after the gap and then keeps its period", () => {
    const { time } = start(false);
    const wheel = new TimerWheel();
    let fired = 0;
    wheel.bind(TimerKind.USER32_TIMER, () => { fired++; });
    wheel.add(40, true, TimerKind.USER32_TIMER, 1, time.nowMs());
    host += 30;
    wheel.poll(time.nowMs());
    expect(fired).toBe(0);
    host += 75_000;
    wheel.poll(time.nowMs());
    expect(fired).toBe(1);
    for (let i = 0; i < 100; i++) {
        host += 10;
        wheel.poll(time.nowMs());
    }
    expect(fired).toBeGreaterThanOrEqual(24);
    expect(fired).toBeLessThanOrEqual(27);
});

test("a clock saved after a gap restores where it was saved", () => {
    const { time, warnings } = start(false);
    time.nowMs();
    host += 75_000;
    time.nowMs();
    host += 1000;
    const state = time.captureClock();
    host = 50;
    const loaded = new TimeService();
    loaded.restoreClock(state);
    host += 250;
    expect(loaded.nowMs()).toBeCloseTo(state.nowMs + 250, 3);
    expect(warnings).toHaveLength(1);
});

test("the clock goes on from where it was set to by hand", () => {
    for (const virtual of [false, true]) {
        const { time } = start(virtual);
        time.setManualTime(500_000);
        expect(time.nowMs()).toBe(500_000);
        time.setManualTime(400_000);
        time.setMode("realtime");
        expect(time.nowMs()).toBe(500_000);
        host += 25;
        // Virtual time runs with the guest, up to a little ahead of the wall.
        if (virtual) expect(time.creditIdleMs(20)).toBe(20);
        expect(time.nowMs()).toBe(virtual ? 500_020 : 500_025);
    }
});
