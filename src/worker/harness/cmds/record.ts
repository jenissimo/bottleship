/**
 * record / replay verbs. record() starts capturing harness inputs with
 * present-frame stamps; recordStop() returns the Recording; replay(recording)
 * re-injects each input gated to its recorded present-frame offset — so the replay
 * follows the same frame cadence rather than wall-clock.
 */

import type { HarnessService, HarnessCtx } from "../service";
import { HarnessError, HarnessErrorCode } from "../rpc";
import { sys, proc } from "../serialize";
import { recorder, type Recording } from "../recorder";
import { applyInput } from "./input";
import { harnessBus } from "../event-bus";

function delay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        signal.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason ?? new Error("aborted")); }, { once: true });
    });
}

interface FrameFingerprint {
    offset: number;
    presenter: string;
    width: number;
    height: number;
    sha256: string;
}

async function fingerprint(capture: Promise<Blob | null>, offset: number, presenter: string): Promise<FrameFingerprint> {
    const blob = await capture;
    if (!blob) throw new Error(`screen capture unavailable at replay frame ${offset}`);
    const bitmap = await createImageBitmap(blob);
    try {
        const { width, height } = bitmap;
        const context = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true });
        if (!context) throw new Error("cannot read replay pixels");
        context.drawImage(bitmap, 0, 0);
        const pixels = context.getImageData(0, 0, width, height).data;
        const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", pixels)),
            value => value.toString(16).padStart(2, "0")).join("");
        return { offset, presenter, width, height, sha256 };
    } finally {
        bitmap.close();
    }
}

export function registerRecordCommands(svc: HarnessService): void {
    svc.register("record", () => recorder.start());
    svc.register("recordStop", () => recorder.stop());
    svc.register("recording", () => recorder.snapshot());

    /**
     * replay(recording, {speed?}) — re-inject recorded inputs gated to present
     * serial. Resumes v86 if parked. speed scales the frame gate (1 = same cadence).
     */
    svc.register("replay", async (args, ctx: HarnessCtx) => {
        const rec = args[0] as Recording | undefined;
        if (!rec || !Array.isArray(rec.events)) throw new HarnessError("replay expects a Recording {startSerial,events[]}", HarnessErrorCode.BAD_ARGS);
        const render: any = sys().services?.render;
        if (!render?.getPresentSerial) throw new HarnessError("render service unavailable", HarnessErrorCode.NO_PROCESS);
        const v86: any = proc()?.v86;
        if (v86?.is_running && !v86.is_running()) (globalThis as any).__harnessResume?.();
        const base = render.getPresentSerial() >>> 0;
        const applied: unknown[] = [];
        for (const ev of rec.events) {
            const targetSerial = base + (ev.atFrame >>> 0);
            // Gate to the present boundary (poll; cheap).
            while ((render.getPresentSerial() >>> 0) < targetSerial) {
                if (ctx.signal.aborted) throw ctx.signal.reason ?? new HarnessError("aborted", HarnessErrorCode.CANCELLED);
                await delay(4, ctx.signal);
            }
            try {
                applied.push({ atFrame: ev.atFrame, cmd: ev.cmd, result: applyInput(ev.cmd, ev.args) });
            } catch (e) {
                applied.push({ atFrame: ev.atFrame, cmd: ev.cmd, error: (e as Error).message });
            }
        }
        return { replayed: applied.length, baseSerial: base, applied };
    });

    /**
     * Capture and compare selected screen frames on the actual Present edge.
     * The replay schedule is exact in canvas presents; the guest clock and
     * scheduling can still differ across separate boots.
     */
    let capturingReplay = false;
    svc.register("replayFrames", async (args, ctx: HarnessCtx) => {
        const rec = args[0] as Recording | undefined;
        const offsets = args[1] as number[] | undefined;
        const expected = args[2] as FrameFingerprint[] | undefined;
        const options = args[3] as { startSerial?: number } | undefined;
        if (!Array.isArray(rec?.events) || !Array.isArray(offsets) || !offsets.length ||
            offsets.some((offset, i) => !Number.isSafeInteger(offset) || offset <= (offsets[i - 1] ?? 0))) {
            throw new HarnessError("replayFrames needs a recording and increasing positive frame offsets", HarnessErrorCode.BAD_ARGS);
        }
        const lastOffset = offsets[offsets.length - 1]!;
        if (rec.events.some((event, i) => !Number.isSafeInteger(event?.atFrame) ||
            event.atFrame < (rec.events[i - 1]?.atFrame ?? 0) || event.atFrame > lastOffset ||
            typeof event.cmd !== "string" || !Array.isArray(event.args))) {
            throw new HarnessError("replayFrames inputs must be ordered and within the capture window", HarnessErrorCode.BAD_ARGS);
        }
        if (expected != null && (!Array.isArray(expected) || expected.length !== offsets.length ||
            expected.some((frame, i) => frame?.offset !== offsets[i]))) {
            throw new HarnessError("reference frames must cover the same offsets", HarnessErrorCode.BAD_ARGS);
        }

        const render = sys().services?.render;
        if (!render) throw new HarnessError("render service unavailable", HarnessErrorCode.NO_PROCESS);
        ctx.signal.throwIfAborted();
        if (capturingReplay) throw new HarnessError("another replay is capturing frames", HarnessErrorCode.BAD_ARGS);
        const currentSerial = render.getPresentSerial();
        const baseSerial = options?.startSerial ?? currentSerial;
        if (!Number.isSafeInteger(baseSerial) || baseSerial < currentSerial) {
            throw new HarnessError(`replay start ${baseSerial} is behind present ${currentSerial}`, HarnessErrorCode.BAD_ARGS);
        }
        const captures: Promise<FrameFingerprint>[] = [];
        let inputIndex = 0;
        const applyAt = (offset: number) => {
            while (rec.events[inputIndex]?.atFrame === offset) {
                const event = rec.events[inputIndex++]!;
                applyInput(event.cmd, event.args);
            }
        };

        const previousFrameEvents = harnessBus.frameEvents;
        let unsubscribe = () => {};
        let onAbort = () => {};
        capturingReplay = true;
        try {
            const frames = await new Promise<FrameFingerprint[]>((resolve, reject) => {
                onAbort = () => reject(ctx.signal.reason);
                ctx.signal.addEventListener("abort", onAbort, { once: true });
                unsubscribe = harnessBus.onLocal("frameRendered", data => {
                    try {
                        const { serial, presenterKind } = data as { serial: number; presenterKind: string };
                        const offset = serial - baseSerial;
                        if (offset < 0) return;
                        if (offset === offsets[captures.length]) {
                            if (render.screenMirrorAge() !== 0) throw new Error(`stale screen mirror at replay frame ${offset}`);
                            // Starts the GPU copy synchronously, before the next
                            // present can overwrite the mirror.
                            const pending = fingerprint(render.captureScreen(), offset, presenterKind);
                            captures.push(pending);
                            void pending.catch(reject);
                        }
                        applyAt(offset);
                        if (offset === lastOffset) {
                            if (captures.length !== offsets.length) throw new Error("replay skipped a requested frame");
                            unsubscribe();
                            void Promise.all(captures).then(resolve, reject);
                        }
                    } catch (error) {
                        reject(error);
                    }
                });
                harnessBus.frameEvents = true;
                if (baseSerial === currentSerial) applyAt(0);
                const v86 = proc()?.v86;
                if (v86?.is_running && !v86.is_running()) (globalThis as any).__harnessResume?.();
            });
            const differences = expected?.flatMap((want, i) => {
                const actual = frames[i]!;
                return actual.sha256 === want.sha256 && actual.presenter === want.presenter &&
                    actual.width === want.width && actual.height === want.height ? [] : [actual.offset];
            });
            return { baseSerial, replayed: inputIndex, frames, differences: differences ?? null };
        } finally {
            unsubscribe();
            harnessBus.frameEvents = previousFrameEvents;
            capturingReplay = false;
            ctx.signal.removeEventListener("abort", onAbort);
        }
    });
}
