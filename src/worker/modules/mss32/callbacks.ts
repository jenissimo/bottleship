import { Logger, LogCategory } from "../../core/logger";
import { System } from "../../core/system";
import { MSSContext } from "./context";
import { MSSSample } from "./types";
import { getMemory, makeView } from "./helpers";
import { runGuestCallChain } from "./app-file-io";
import type { ThunkResult } from "../../core/thunking/thunk-dispatcher";

/**
 * Tell the app that a voice has ended. Miles does it from its own background thread, so
 * a title need never call AIL_serve: the callback runs on the shared timer-pump thread.
 * The AIL_serve queues are only the fallback when that thread cannot be created.
 * AILSAMPLECB and AILSTREAMCB both take one argument, the handle.
 */
function postEndCallback(queue: MSSContext["pendingEOSCallbacks"], callback: number, handle: number): void {
    if (System.getInstance().scheduler?.postTimerCallback(callback, [handle])) return;
    queue.push({ callback, handle });
}

/**
 * Withdraw end notifications of `handle` that have not started. In Miles releasing the
 * handle or changing its callback excludes the background thread, so none follows.
 */
export function withdrawEndCallbacks(ctx: MSSContext, handle: number, callback: number): void {
    if (callback) {
        System.getInstance().scheduler?.cancelTimerCallbacks((cb) =>
            cb.callbackAddr === callback && cb.args?.length === 1 && cb.args[0] === handle);
    }
    for (const queue of [ctx.pendingEOSCallbacks, ctx.pendingStreamCallbacks]) {
        for (let i = queue.length - 1; i >= 0; i--) {
            if (queue[i]!.handle === handle) queue.splice(i, 1);
        }
    }
}

/** The sample's EOS callback (guest struct +0x4C), or 0. The struct starts with -1 there. */
export function sampleEOSCallback(ctx: MSSContext, handle: number): number {
    const eos = makeView(getMemory(ctx)).getUint32(handle + 0x4C, true);
    return eos === 0xFFFFFFFF ? 0 : eos;
}

export function invokeEOSCallback(ctx: MSSContext, sample: MSSSample): void {
    const eos = sampleEOSCallback(ctx, sample.handle);
    if (eos) postEndCallback(ctx.pendingEOSCallbacks, eos, sample.handle);
}

export function notifyStreamEnd(ctx: MSSContext, handle: number): void {
    const callback = ctx.streamCallbacks.get(handle) ?? 0;
    if (callback) postEndCallback(ctx.pendingStreamCallbacks, callback, handle);
}

/**
 * Process pending timer callbacks that were queued from the scheduler timer wheel.
 * Called during _AIL_serve@0 when CPU state is stable.
 * Only processes ONE callback per call to avoid re-entrancy issues.
 */
export function processPendingTimerCallbacks(ctx: MSSContext): boolean {
    if (ctx.pendingTimerCallbacks.length === 0) return false;

    const cm = ctx.process?.dispatcher?.callbackManager;
    if (!cm) return false;

    const pending = ctx.pendingTimerCallbacks.shift();
    if (!pending) return false;

    try {
        cm.invokeCallback(pending.callback, [pending.user], 0);
        Logger.verbose(LogCategory.SYSTEM,
            `MSS32: Processed timer callback 0x${pending.callback.toString(16)} (${ctx.pendingTimerCallbacks.length} remaining)`);
        return true;
    } catch (e) {
        Logger.warn(LogCategory.SYSTEM, `MSS32: Timer callback invoke failed: ${e}`);
        return false;
    }
}

/** Process one pending stream callback (AIL_register_stream_callback). */
export function processPendingStreamCallbacks(ctx: MSSContext): boolean {
    if (ctx.pendingStreamCallbacks.length === 0) return false;

    const cm = ctx.process?.dispatcher?.callbackManager;
    if (!cm) return false;

    const pending = ctx.pendingStreamCallbacks.shift();
    if (!pending) return false;

    try {
        cm.invokeCallback(pending.callback, [pending.handle], 0);
        return true;
    } catch (e) {
        Logger.warn(LogCategory.SYSTEM, `MSS32: stream callback invoke failed: ${e}`);
        return false;
    }
}

/**
 * Process pending EOS callbacks that could not be posted to the timer pump.
 * Called during _AIL_serve@0 when CPU state is stable.
 * Only processes ONE callback per call to avoid re-entrancy issues.
 */
export function processPendingEOSCallbacks(ctx: MSSContext): boolean {
    if (ctx.pendingEOSCallbacks.length === 0) return false;

    const cm = ctx.process?.dispatcher?.callbackManager;
    if (!cm) return false;

    const pending = ctx.pendingEOSCallbacks.shift();
    if (!pending) return false;

    try {
        cm.invokeCallback(pending.callback, [pending.handle], 0);
        Logger.verbose(LogCategory.SYSTEM,
            `MSS32: Processed EOS callback 0x${pending.callback.toString(16)} (${ctx.pendingEOSCallbacks.length} remaining)`);
        return true;
    } catch (e) {
        Logger.warn(LogCategory.SYSTEM, `MSS32: EOS callback invoke failed: ${e}`);
        return false;
    }
}

/** EOB is a one-argument AILSAMPLECB.
 * Heartbeats only queue events. An ordinary export owns the suspended caller. */
export function servePendingEOBCallbacks(
    ctx: MSSContext, thunkCtx: unknown, cleanup: number, source: string, answer: number,
): ThunkResult | null {
    const cm = ctx.process?.dispatcher?.callbackManager;
    if (!cm || cm.getActiveSuspendedFrameId?.()) return null;
    while (ctx.pendingEOBCallbacks.length) {
        const event = ctx.pendingEOBCallbacks[0]!;
        const sample = ctx.samples.get(event.handle);
        if (!sample || sample.id !== event.id || sample.eobCallback !== event.callback) {
            ctx.pendingEOBCallbacks.shift();
            continue;
        }
        const result = runGuestCallChain(ctx, thunkCtx, cleanup, source, (function* () {
            yield { fn: event.callback, args: [event.handle], label: "EOB" };
            return answer;
        })());
        if (typeof result === "number") return null; // caller could not be parked; retain the event
        ctx.pendingEOBCallbacks.shift();
        return result;
    }
    return null;
}
