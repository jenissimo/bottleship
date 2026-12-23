/**
 * A clean ExitProcess must end a live-guest wait, the way a crash already does — and
 * end it as an OUTCOME, not as an error.
 *
 * A fatal fault emits `fault{fatal:true}`, which latches the service and aborts every
 * wait at once. A clean exit used to emit nothing, so a parked `tickFrames` paid out its
 * full timeout; failing it fast with EXITED then turned the normal end of a self-checking
 * program (verdict printed, return from main) into an RPC rejection every runner had to
 * special-case. A wait the guest's clean exit ended RESOLVES with `{guestExited}`: exit
 * code, present serial, the last debug-output lines and the report taken at ExitProcess.
 * Verbs that needed a live guest to act on (input, expect*) still answer EXITED, and a
 * crash stays a failure.
 *
 * The post-mortem verbs (report/stubs/state/logs/fs*) must keep answering: the worker
 * is alive, only the guest is gone.
 */
import { describe, expect, test, beforeEach } from "bun:test";
import { HarnessService } from "../../src/worker/harness/service";
import { harnessBus } from "../../src/worker/harness/event-bus";
import { debugOutputRing } from "../../src/worker/core/diagnostics/debug-output-ring";
import {
    HARNESS_REPLY, HARNESS_RPC, HarnessErrorCode, type GuestExitOutcome, type HarnessReply,
} from "../../src/worker/harness/rpc";
import { preserveGlobals } from "./helpers/scoped-globals";

// capture() swaps `self` (in bun, globalThis itself) for a stub; later files get the real one.
preserveGlobals("self");

/** Capture the replies the service posts (it posts via `self.postMessage`); bus events
 *  travel the same channel and are dropped here. */
function capture(): HarnessReply[] {
    const replies: HarnessReply[] = [];
    (globalThis as any).self = {
        postMessage: (m: HarnessReply) => { if (m?.type === HARNESS_REPLY) replies.push(m); },
    };
    return replies;
}

const call = (svc: HarnessService, id: number, cmd: string, opts?: unknown) =>
    svc.dispatch({ type: HARNESS_RPC, id, cmd, args: [], opts } as any);

/** A handler that parks until the service aborts it, the way every real wait does. */
const parked = (_args: unknown[], ctx: { signal: AbortSignal }) => new Promise((_res, rej) => {
    ctx.signal.addEventListener("abort", () => rej(ctx.signal.reason), { once: true });
});

const OUTCOME: GuestExitOutcome = {
    exitCode: 0, presentSerial: 31, lastOutput: ["RESULT: PASS"], lastOutputLine: "RESULT: PASS",
    report: { lastThunk: "kernel32:ExitProcess" },
};

describe("a clean guest exit ends live-guest waits with its outcome", () => {
    let svc: HarnessService;
    let replies: HarnessReply[];
    let exited: boolean;
    let outcome: GuestExitOutcome | null;

    beforeEach(() => {
        replies = capture();
        exited = false;
        outcome = OUTCOME;
        svc = new HarnessService();
        svc.setGuestExitProbe(() => exited, () => outcome);
    });

    test("while the guest runs, a live-guest verb dispatches normally", async () => {
        svc.register("tickFrames", () => ({ frames: 3 }));
        await call(svc, 1, "tickFrames");
        expect(replies.at(-1)).toMatchObject({ id: 1, ok: true, result: { frames: 3 } });
    });

    test("a wait parked when the guest exits resolves with the exit outcome", async () => {
        svc.register("tickFrames", parked);
        const inFlight = call(svc, 2, "tickFrames");
        // Nothing announces this exit, so the service's poll is what finds it.
        exited = true;
        await inFlight;
        expect(replies.at(-1)).toEqual({ type: HARNESS_REPLY, id: 2, ok: true, result: { guestExited: OUTCOME } });
    }, 5000);

    test("the exit notification releases a parked wait at once, without the poll", async () => {
        svc.register("sleep", parked);
        const inFlight = call(svc, 3, "sleep");
        exited = true;
        harnessBus.emit("guestExit", { exitCode: 0, crashed: false });
        const settled = await Promise.race([inFlight.then(() => true), new Promise((r) => setTimeout(() => r(false), 100))]);
        expect(settled).toBe(true);
        expect(replies.at(-1)).toMatchObject({ id: 3, ok: true, result: { guestExited: { exitCode: 0 } } });
    });

    test("a wait issued after the exit answers with the outcome instead of waiting", async () => {
        svc.register("waitUntil", () => new Promise(() => { /* never settles */ }));
        exited = true;
        await call(svc, 4, "waitUntil");
        expect(replies.at(-1)).toMatchObject({ id: 4, ok: true, result: { guestExited: { exitCode: 0, lastOutputLine: "RESULT: PASS" } } });
    });

    test("a verb that needed a live guest to act on still answers EXITED", async () => {
        svc.register("click", () => ({ ok: true }));
        exited = true;
        await call(svc, 5, "click");
        const r = replies.at(-1)!;
        expect(r.ok).toBe(false);
        expect(r.error?.code).toBe(HarnessErrorCode.EXITED);
        expect(r.error?.message).toContain("ExitProcess");
    });

    test("an exit that was a crash never resolves a wait as an outcome", async () => {
        svc.register("tickFrames", parked);
        outcome = null;
        const inFlight = call(svc, 6, "tickFrames");
        exited = true;
        await inFlight;
        const r = replies.at(-1)!;
        expect(r.ok).toBe(false);
        expect(r.error?.code).toBe(HarnessErrorCode.EXITED);
    }, 5000);

    test("the post-mortem verbs still answer after the exit", async () => {
        svc.register("report", () => ({ eip: 0x401000 }));
        svc.register("stubs", () => ({ stubs: [] }));
        svc.register("fsIoReport", () => ({ reads: 7 }));
        exited = true;
        await call(svc, 7, "report");
        await call(svc, 8, "stubs");
        await call(svc, 9, "fsIoReport");
        expect(replies.map((r) => r.ok)).toEqual([true, true, true]);
        expect(replies[0].result).toMatchObject({ eip: 0x401000 });
        expect(replies[2].result).toMatchObject({ reads: 7 });
    });

    test("a probe that throws never breaks dispatch", async () => {
        svc.setGuestExitProbe(() => { throw new Error("no system yet"); });
        svc.register("tickFrames", () => ({ frames: 1 }));
        await call(svc, 10, "tickFrames");
        expect(replies.at(-1)).toMatchObject({ id: 10, ok: true });
    });
});

describe("debugOutputRing", () => {
    beforeEach(() => debugOutputRing.clear());

    test("assembles lines across calls and keeps an unterminated tail", () => {
        debugOutputRing.push("sampled band ok\nRESULT: ");
        debugOutputRing.push("PASS\n");
        debugOutputRing.push("partial");
        expect(debugOutputRing.recent(3)).toEqual(["sampled band ok", "RESULT: PASS", "partial"]);
        expect(debugOutputRing.lastLine()).toBe("partial");
    });

    test("the last line skips blank output", () => {
        debugOutputRing.push("RESULT: PASS\r\n\r\n");
        expect(debugOutputRing.lastLine()).toBe("RESULT: PASS");
    });
});
