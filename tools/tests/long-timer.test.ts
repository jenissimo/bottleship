import { afterEach, beforeEach, expect, spyOn, test, type Mock } from "bun:test";
import { startTimer } from "../../src/worker/runtime/long-timer";

let waits: { delay: number; run: () => void }[], timers: Mock<typeof setTimeout>, cleared: Mock<typeof clearTimeout>;
beforeEach(() => {
    waits = [];
    timers = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, delay: number) => waits.push({ delay, run })) as never);
    cleared = spyOn(globalThis, "clearTimeout").mockImplementation(() => {});
});
afterEach(() => {
    timers.mockRestore();
    cleared.mockRestore();
});

test("a time that is too long for setTimeout passes in parts", () => {
    let ended = 0;
    startTimer(0xffffffff, () => { ++ended; });
    for (let part = 0; part < 3; ++part) {
        expect([waits.length, ended]).toEqual([part + 1, 0]);
        waits[part]!.run();
    }
    expect(waits.map(({ delay }) => delay)).toEqual([0x7fffffff, 0x7fffffff, 1]);
    expect(ended).toBe(1);
});

test("a stopped timer stops the part that runs, and for ever needs no timer", () => {
    const stop = startTimer(0x80000000, () => {});
    waits[0]!.run();
    stop();
    expect(cleared.mock.calls).toEqual([[2]] as never);
    startTimer(Infinity, () => {})();
    expect(waits).toHaveLength(2);
});
