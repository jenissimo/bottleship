/**
 * The two pieces of Bink state that decide what the player sees and how fast.
 *
 * `stepUploadLatch` suppresses our video overlay once the app is believed to publish the
 * movie's pixels itself. Its input (the D3D9 texture-upload counter) is PROCESS-WIDE, so
 * without a causal link to THIS session's copy any unrelated upload latches it — and a
 * latch with no way down turns one transient coincidence into a permanent decision.
 *
 * `rebaseBinkPacing` moves BinkWait's anchors when the timeline moves (a loop wrap or a
 * BinkGoto). Left stale, the target sits in the past and BinkWait answers "ready" for
 * every frame after the wrap.
 */
import { describe, expect, test } from "bun:test";
import {
    stepUploadLatch,
    rebaseBinkPacing,
    resumeBinkPacing,
    stepBinkWallClock,
    binkWaitTargetMs,
    binkWallClockEarly,
    type UploadLatchState,
    type BinkPacingState,
} from "../../src/worker/modules/binkw32";

const FRESH: UploadLatchState = { latched: false, inStep: 0, framesWithoutMatch: 0, lastUploadSeq: -1 };

/** Drive `frames` steps, each observing one upload with the given causal link. */
function run(from: UploadLatchState, frames: number, obs: { hasLockTarget: boolean; msSinceCopy: number; uploads?: boolean }) {
    let state = from;
    let seq = from.lastUploadSeq === -1 ? 0 : from.lastUploadSeq;
    for (let i = 0; i < frames; i++) {
        if (obs.uploads !== false) seq++;
        state = stepUploadLatch(state, { uploadSeq: seq, hasLockTarget: obs.hasLockTarget, msSinceCopy: obs.msSinceCopy });
    }
    return state;
}

describe("app-uploads-its-own-frames latch", () => {
    test("the first observation is only a baseline", () => {
        const after = stepUploadLatch(FRESH, { uploadSeq: 900, hasLockTarget: true, msSinceCopy: 0 });
        expect(after).toEqual({ latched: false, inStep: 0, framesWithoutMatch: 1, lastUploadSeq: 900 });
    });

    test("uploads with no lock target never latch, however long they keep coming", () => {
        const after = run(FRESH, 50, { hasLockTarget: false, msSinceCopy: 0 });
        expect(after.latched).toBe(false);
        expect(after.inStep).toBe(0);
    });

    test("a same-frame upload into this session's lock target latches after the cadence", () => {
        const two = run(FRESH, 3, { hasLockTarget: true, msSinceCopy: 4 });  // 1 baseline + 2 matches
        expect(two.latched).toBe(false);
        const three = run(two, 1, { hasLockTarget: true, msSinceCopy: 4 });
        expect(three.latched).toBe(true);
    });

    test("an upload a frame late is not evidence", () => {
        expect(run(FRESH, 20, { hasLockTarget: true, msSinceCopy: 200 }).latched).toBe(false);
    });

    test("the latch decays once the matching uploads stop", () => {
        const latched = run(FRESH, 8, { hasLockTarget: true, msSinceCopy: 4 });
        expect(latched.latched).toBe(true);
        // 29 quiet frames keep it; the 30th expires it.
        const nearly = run(latched, 29, { hasLockTarget: false, msSinceCopy: 4 });
        expect(nearly.latched).toBe(true);
        expect(run(nearly, 1, { hasLockTarget: false, msSinceCopy: 4 }).latched).toBe(false);
    });

    test("a frame with no upload at all breaks the cadence", () => {
        const two = run(FRESH, 3, { hasLockTarget: true, msSinceCopy: 4 });
        const idle = run(two, 1, { hasLockTarget: true, msSinceCopy: 4, uploads: false });
        expect(idle.inStep).toBe(0);
        expect(run(idle, 1, { hasLockTarget: true, msSinceCopy: 4 }).latched).toBe(false);
    });
});

describe("BinkWait pacing rebase", () => {
    const stale = (): BinkPacingState => ({
        audioBaselineMs: 120,
        frameDecodeCount: 900,
        lastPlayCursor: 65536,
        audioWrapCount: 7,
        lastFrameMs: 1234,
        wallBaselineMs: 900,
    });

    test("a wrap or seek puts every anchor back to its clip-start value", () => {
        const s = stale();
        rebaseBinkPacing(s);
        expect(s).toEqual({
            audioBaselineMs: -1,
            frameDecodeCount: 0,
            lastPlayCursor: 0,
            audioWrapCount: 0,
            lastFrameMs: 0,
            wallBaselineMs: -1,
        });
    });

    test("the stale anchors put BinkWait's target 30s into the pass it just left", () => {
        const s = stale();
        const msPerFrame = 1000 / 30;
        expect(binkWaitTargetMs(s, msPerFrame)).toBeCloseTo(120 + 30_000, 3);

        // After the rebase the next decode re-samples the baseline from the live clock;
        // frame 0 of the new pass is then paced against that, not against the old one.
        rebaseBinkPacing(s);
        s.audioBaselineMs = 31_500;  // what _decodeFrame samples on the first frame after
        expect(binkWaitTargetMs(s, msPerFrame)).toBe(31_500);
        s.frameDecodeCount = 1;
        expect(binkWaitTargetMs(s, msPerFrame)).toBeCloseTo(31_500 + msPerFrame, 6);
    });
});

describe("the wall clock of a movie without sound", () => {
    /** Decodes frames of 40 ms at these times, and says for each when the next one is due. */
    const due = (s: BinkPacingState, ...times: number[]): number[] => times.map(at => {
        s.lastFrameMs = at;
        s.frameDecodeCount++;
        stepBinkWallClock(s, 40);
        let next = at;
        while (binkWallClockEarly(s, 40, next)) next++;
        return next;
    });
    const fresh = (): BinkPacingState => ({ audioBaselineMs: -1, frameDecodeCount: 0, lastPlayCursor: 0, audioWrapCount: 0, lastFrameMs: 0, wallBaselineMs: -1 });

    test("counts from the first frame, so that a program that looks every 17 ms keeps the frame rate", () => {
        expect(due(fresh(), 1000, 1051, 1085, 1136)).toEqual([1040, 1080, 1120, 1160]);
    });

    test("begins anew at a frame that is more than two frame times late", () => {
        expect(due(fresh(), 1000, 1120, 1121)).toEqual([1040, 1120, 1121]);
        expect(due(fresh(), 1000, 1121, 1161)).toEqual([1040, 1161, 1201]);
    });

    test("stands still in a pause", () => {
        const s = fresh();
        expect(due(s, 1000, 1040)).toEqual([1040, 1080]);
        resumeBinkPacing(s, 5000);
        expect(due(s, 6080)).toEqual([6120]);
        const unstarted = fresh();
        resumeBinkPacing(unstarted, 5000);
        expect(unstarted).toEqual(fresh());
    });
});
