import { describe, expect, test } from "bun:test";
import { SessionWorker } from "../../src/app/session-worker";
import { launchPhase, launchPercent, workPercent } from "../../src/app/launch-progress";
import { canSkipPeAot, peAotStageLabel, updatePeAotLoadingStatus, type PeAotLoadingStatus } from "../../src/app/pe-aot-loading";
import { createPeAotWorkReporter, type PeAotProgress, type PeAotStatus, type PeAotWork } from "../../src/worker/wwt/pe-aot-progress";

function message(launchId: number, attempt: number, module: string, status: PeAotStatus): PeAotProgress {
    return { type: "pe_aot_progress", launchId, attempt, module, ...status };
}

describe("launch progress", () => {
    test("only trusts the percentage of measured stages with known totals", () => {
        for (const phase of ["downloading", "caching", "installing", "packing", "prefetch"]) {
            expect(launchPhase(phase).stage).toBe(1);
            expect(launchPercent({ phase, percent: 0 })).toBe(0);
            expect(launchPercent({ phase, percent: 48 })).toBe(48);
            expect(launchPercent({ phase, percent: 0, indeterminate: true })).toBeUndefined();
            expect(launchPercent({ phase })).toBeUndefined();
        }
        for (const phase of ["init", "loading", "starting", "booting"]) {
            expect(launchPercent({ phase, percent: 100 })).toBeUndefined();
        }
    });

    test("does not round unfinished work to completion or assume a function count", () => {
        expect(workPercent({ stage: "discover", completed: 1024 })).toBeUndefined();
        expect(workPercent({ stage: "lift", completed: 64, total: 0 })).toBeUndefined();
        expect(workPercent({ stage: "optimize", completed: 64, total: 256 })).toBe(25);
        expect(workPercent({ stage: "emit", completed: 14400, total: 14417 })).toBe(99);
        expect(workPercent({ stage: "emit", completed: 14417, total: 14417 })).toBe(100);
    });
});

describe("compiler progress updates", () => {
    const DISCOVER = 0, LIFT = 1, OPTIMIZE = 2, EMIT = 3, INLINE = 4;
    function record() {
        const sent: PeAotWork[] = [];
        let time = 0;
        const reporter = createPeAotWorkReporter(work => sent.push(work), () => time);
        return { sent, flush: reporter.flush, at: (ms: number, phase: number, completed: number, total = 0) => { time = ms; reporter.update(phase, completed, total); } };
    }

    test("shows inlining as work of unknown length when the last function is optimized", () => {
        const { sent, at } = record();
        at(0, OPTIMIZE, 0, 44944);
        at(130, OPTIMIZE, 44864, 44944);
        at(131, OPTIMIZE, 44928, 44944);
        at(132, OPTIMIZE, 44944, 44944);
        const last = sent.at(-1)!;
        expect(last).toEqual({ stage: "inline", completed: 44944, total: undefined });
        expect(workPercent(last)).toBeUndefined();
        expect(peAotStageLabel(message(1, 1, "game.exe", { phase: "compiling", startedAt: 0, work: last }))).toBe("Inlining functions");

        at(13_000, EMIT, 0, 44944);
        expect(sent.at(-1)).toEqual({ stage: "emit", completed: 0, total: 44944 });
    });

    test("shows how far inlining is when the compiler reports it", () => {
        const { sent, at } = record();
        at(0, OPTIMIZE, 44944, 44944);
        at(1, INLINE, 0, 44944);
        at(400, INLINE, 9000, 12000);
        const last = sent.at(-1)!;
        expect(last).toEqual({ stage: "inline", completed: 9000, total: 12000 });
        expect(workPercent(last)).toBe(75);
        at(401, EMIT, 0, 44944);
        expect(sent.at(-1)).toEqual({ stage: "emit", completed: 0, total: 44944 });
    });

    test("sends each stage change at once and limits updates within a stage", () => {
        const { sent, at, flush } = record();
        at(0, DISCOVER, 0);
        at(50, DISCOVER, 4096);
        at(60, LIFT, 0);
        at(100, LIFT, 64);
        at(184, LIFT, 128);
        at(185, LIFT, 192);
        at(200, LIFT, 256);
        expect(sent.map(work => [work.stage, work.completed])).toEqual([["discover", 0], ["discover", 4096], ["lift", 0], ["lift", 192]]);
        flush();
        flush();
        expect(sent.map(work => work.completed)).toEqual([0, 4096, 0, 192, 256]);
    });

    test("does not take an empty module or an unknown phase for finished work", () => {
        const { sent, at } = record();
        at(0, OPTIMIZE, 0, 0);
        at(1, 7, 1, 1);
        expect(sent).toEqual([{ stage: "optimize", completed: 0, total: undefined }]);
    });
});

describe("PE AOT loading status", () => {
    test("tracks concurrent modules through cold compilation and a cache hit", () => {
        let state: PeAotLoadingStatus | undefined;
        const cold = (status: PeAotStatus) => message(1, 1, "game.exe", status);
        const warm = (status: PeAotStatus) => message(1, 2, "render.dll", status);
        const compiling = cold({ phase: "compiling", startedAt: 1234, work: { stage: "lift", completed: 128 } });
        for (const event of [cold({ phase: "lookup" }), cold({ phase: "starting" }), compiling, warm({ phase: "lookup" })]) {
            state = updatePeAotLoadingStatus(state, event);
        }
        expect(peAotStageLabel(compiling)).toBe("Translating functions");
        const cacheHit = warm({ phase: "finalizing", source: "cache" });
        state = updatePeAotLoadingStatus(state, cacheHit);
        expect(peAotStageLabel(state!.pending.at(-1)!)).toBe("Cache hit, installing");

        const cached = warm({ phase: "ready", source: "cache" });
        state = updatePeAotLoadingStatus(state, cached);
        expect(state?.pending).toEqual([compiling]);
        expect(peAotStageLabel(state!.results[0])).toBe("Ready from cache");

        const compiled = cold({ phase: "ready", source: "compiler" });
        state = updatePeAotLoadingStatus(state, compiled);
        expect(state?.pending).toEqual([]);
        expect(state?.results).toEqual([cached, compiled]);
        expect(peAotStageLabel(state!.results[1])).toBe("Compilation ready");
    });

    test("offers Start now only during a compiler wait and clears the pending module on skip", () => {
        const send = (status: PeAotStatus) => ({ ...message(2, 1, "game.exe", status), canSkip: true });
        const lookup = send({ phase: "lookup" });
        const compiling = send({ phase: "compiling", startedAt: 123 });
        expect(canSkipPeAot(lookup)).toBe(false);
        expect(canSkipPeAot(send({ phase: "starting" }))).toBe(true);
        expect(canSkipPeAot(compiling)).toBe(true);
        expect(canSkipPeAot({ ...compiling, canSkip: false })).toBe(false);
        expect(canSkipPeAot(message(1, 1, "app.exe", { phase: "starting" }))).toBe(false);
        expect(canSkipPeAot(send({ phase: "output" }))).toBe(false);
        expect(canSkipPeAot(send({ phase: "finalizing", source: "cache" }))).toBe(false);
        const state = [lookup, compiling, send({ phase: "fallback", reason: "skipped" })]
            .reduce<PeAotLoadingStatus | undefined>(updatePeAotLoadingStatus, undefined);
        expect(state?.pending).toEqual([]);
        expect(peAotStageLabel(state!.results[0])).toBe("Starting with on-demand translation");
    });

    test("ends a timed-out attempt without reporting completion", () => {
        const start = message(1, 3, "engine.dll", { phase: "lookup" });
        const timeout = message(1, 3, "engine.dll", { phase: "fallback", reason: "timeout", budgetMs: 60_000 });
        const state = updatePeAotLoadingStatus(updatePeAotLoadingStatus(undefined, start), timeout);
        expect(state?.pending).toEqual([]);
        expect(peAotStageLabel(state!.results[0])).toBe("Continuing with on-demand translation after 60s");
        expect(updatePeAotLoadingStatus(undefined, timeout)).toBeUndefined();
    });

    test("routes Start now only to the current launch", () => {
        const sent: { type: string; launchId: number }[] = [];
        const worker = new SessionWorker({ postMessage: (data: typeof sent[number]) => sent.push(data) } as unknown as Worker);
        worker.postMessage({ type: "skip_pe_aot" });
        expect(sent).toHaveLength(0);

        worker.postMessage({ type: "load_bundle" });
        worker.postMessage({ type: "skip_pe_aot" });
        expect(sent[1]).toEqual({ type: "skip_pe_aot", launchId: sent[0].launchId });
        worker.postMessage({ type: "load_pe" });
        worker.postMessage({ type: "skip_pe_aot" });
        expect(sent[2].launchId).not.toBe(sent[0].launchId);
        expect(sent[3]).toEqual({ type: "skip_pe_aot", launchId: sent[2].launchId });
    });

    test("clears status on game switch and drops progress from the prior launch", () => {
        const sent: { launchId: number }[] = [];
        const root = { onmessage: null as ((event: MessageEvent) => void) | null, postMessage: (data: { launchId: number }) => sent.push(data) };
        const worker = new SessionWorker(root as unknown as Worker);
        let state: PeAotLoadingStatus | undefined;
        worker.onmessage = ({ data }) => {
            if (data.type === "child_session_reset" && data.freshLaunch) state = undefined;
            if (data.type === "pe_aot_progress") state = updatePeAotLoadingStatus(state, data);
        };
        const send = (launchId: number, attempt: number, module: string, status: PeAotStatus) => {
            root.onmessage!(new MessageEvent("message", { data: message(launchId, attempt, module, status) }));
        };

        worker.postMessage({ type: "load_bundle" });
        const first = sent[0].launchId;
        send(first, 1, "old.exe", { phase: "lookup" });
        expect(state).toBeDefined();

        worker.postMessage({ type: "load_pe" });
        const second = sent[1].launchId;
        expect(second).not.toBe(first);
        expect(state).toBeUndefined();
        send(first, 2, "old.dll", { phase: "compiling", startedAt: 1234, work: { stage: "emit", completed: 64, total: 100 } });
        expect(state).toBeUndefined();
        send(second, 3, "new.exe", { phase: "lookup" });
        send(first, 1, "old.exe", { phase: "ready", source: "compiler" });
        expect(state).toEqual({ pending: [message(second, 3, "new.exe", { phase: "lookup" })], results: [] });
    });
});
