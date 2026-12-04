/**
 * apiTranscript — the WinAPI transcript for engine-differential tracing (api-transcript.ts).
 * Arm it before the bundle loads, run the same input on two CPU engines, dump both, and
 * compare with `bun tools/api-transcript-diff.ts a.json b.json`: the first call whose
 * arguments, result or out-parameters differ is where the guests stopped agreeing.
 *
 *   apiTranscript("arm", capacity?)   start recording (default 1M calls); the debug flag
 *                                     `__apiTranscript` arms it before the bundle's first call
 *   apiTranscript("status")
 *   apiTranscript("dump", {from?, count?, thread?, match?, exclude?})
 *   apiTranscript("disarm")
 */

import type { HarnessService } from "../service";
import { HarnessError, HarnessErrorCode } from "../rpc";
import { proc } from "../serialize";
import { apiTranscript, type ApiTranscriptEntry } from "../../core/thunking/api-transcript";

export function registerApiTranscriptCommands(svc: HarnessService): void {
    svc.register("apiTranscript", (args) => {
        const op = String(args[0] ?? "status");
        if (op === "arm") {
            apiTranscript.arm(typeof args[1] === "number" ? args[1] : 1 << 20);
            return apiTranscript.status();
        }
        if (op === "disarm") {
            apiTranscript.disarm();
            return apiTranscript.status();
        }
        if (op === "status") return apiTranscript.status();
        if (op !== "dump") throw new HarnessError(`apiTranscript: unknown op '${op}'`, HarnessErrorCode.BAD_ARGS);
        const opts = (args[1] ?? {}) as { from?: number; count?: number; thread?: number; match?: string; exclude?: string };
        const dispatcher = proc()?.dispatcher as { getApiTranscript?: (from: number, count: number) => ApiTranscriptEntry[] } | undefined;
        if (!dispatcher?.getApiTranscript) throw new HarnessError("no thunk dispatcher", HarnessErrorCode.NO_PROCESS);
        const match = opts.match ? new RegExp(opts.match, "i") : null;
        const exclude = opts.exclude ? new RegExp(opts.exclude, "i") : null;
        const entries = dispatcher.getApiTranscript(opts.from ?? 0, opts.count ?? 200000)
            .filter(e => (opts.thread === undefined || e.thread === opts.thread)
                && (!match || match.test(e.name)) && (!exclude || !exclude.test(e.name)));
        return { ...apiTranscript.status(), entries };
    });
}
