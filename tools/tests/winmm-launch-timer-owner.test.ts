import { expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { TimerKind } from "../../src/worker/core/scheduler/types";
import { TimerWheel } from "../../src/worker/core/scheduler/timer-wheel";
import { WinMM } from "../../src/worker/modules/winmm";

test("the next launch delivers timer expirations to its own WinMM instance", () => {
    const system = System.getInstance();
    const previousScheduler = system.scheduler;
    try {
        const open = (event: number) => {
            const wheel = new TimerWheel();
            const signaled: number[] = [];
            Object.assign(system, {
                scheduler: {
                    timerWheel: wheel,
                    setEvent: (handle: number) => {
                        signaled.push(handle);
                        return true;
                    },
                },
            });
            const winmm = new WinMM();
            winmm.initialize({} as never);
            const timeSetEvent = winmm.exports.timeSetEvent!;
            const id = timeSetEvent({} as never, new Uint8Array(64), [33, 0, event, 0, 0x11]);
            expect(id).toBeGreaterThan(0);
            return { wheel, signaled };
        };

        const first = open(0x30004);
        first.wheel.poll(first.wheel.captureState().entries[0][1]);
        expect(first.wheel.firedByKind[TimerKind.WINMM_TIMER]).toBe(1);
        expect(first.signaled).toEqual([0x30004]);

        const second = open(0x30008);
        second.wheel.poll(second.wheel.captureState().entries[0][1]);
        expect(second.wheel.firedByKind[TimerKind.WINMM_TIMER]).toBe(1);
        expect(second.signaled).toEqual([0x30008]);
    } finally {
        system.scheduler = previousScheduler;
    }
});
