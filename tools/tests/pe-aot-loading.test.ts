import { describe, expect, test } from "bun:test";
import { SessionWorker } from "../../src/app/session-worker";
import { launchPhase, launchPercent, workPercent } from "../../src/app/launch-progress";
import { canSkipPeAot, peAotStageLabel, updatePeAotLoadingStatus, type PeAotLoadingStatus } from "../../src/app/pe-aot-loading";
import type { PeAotProgress, PeAotStatus } from "../../src/worker/wwt/pe-aot-progress";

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
