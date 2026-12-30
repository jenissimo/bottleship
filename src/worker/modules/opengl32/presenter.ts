import { RenderActive } from "../../runtime/runtime-services";
import { OpenGLContext } from "./context";
import type { OpenGLFrameInput } from "../../backends/webgpu/opengl/opengl-types";
import { System } from "../../core/system";
import { Logger, LogCategory } from "../../core/logger";
import { frameProfiler } from "../../core/frame-profiler";
import { statsOverlay } from "../../core/stats-overlay";
import { captureGLFrameIfArmed } from "./frame-capture";
import { guestDrawableSize } from "./drawable";
import { beginGLWorkPresent, finishGLWorkPresent, failGLWorkPresent } from "./work-digest";
import { PresentPipeline } from "../../render/split/present-pipeline";
import { framePacer } from "../../core/frame-pacer";

export class OpenGLPresenter implements RenderActive {
    readonly suppressGdiOverlay = true;
    private ctx: OpenGLContext;
    private prevPresentTime = 0;
    private readonly pipeline = new PresentPipeline();

    constructor(ctx: OpenGLContext, private readonly swapInterval: () => number = () => 1) {
        this.ctx = ctx;
    }

    /** Everything drawn since the last submit. */
    private batch(): OpenGLFrameInput {
        const { commands, vertArena, textures, frame, objects } = this.ctx;
        return { commands, vertArena: vertArena.data, usedVertices: vertArena.used, textures, programs: frame.packet(), queries: objects.queryAnswers.take() };
    }

    /** Commands and the memory they point into are reused: nothing may keep them past this. */
    private beginBatch(): void {
        this.ctx.commands.reset();
        this.ctx.vertArena.reset();
        this.ctx.frame.next();
    }

    /** Submit earlier GL commands before a synchronous guest read, without a swap. */
    flushForReadback(): void {
        const ctx = this.ctx;
        const executor = ctx.executor;
        if (!executor || (ctx.commands.count === 0 && !ctx.objects.queryAnswers.endedCount)) return;
        const size = guestDrawableSize(ctx.drawableDC);
        executor.setDrawableSize(size.width, size.height);
        const submitted = executor.executeFrame(this.batch(), undefined, false);
        if (submitted instanceof Promise) {
            void submitted.catch((error) => Logger.warn(LogCategory.SYSTEM, `OpenGL readback flush: ${String(error)}`));
        }
        if (submitted) this.beginBatch();
    }

    present(): void | Promise<void> {
        const interval = this.swapInterval();
        if (framePacer.tryReleasePresent(interval)) return this.presentAfterPrevious();
        return framePacer.waitForPresentInterval(interval).then(() => this.presentAfterPrevious());
    }

    private presentAfterPrevious(): void | Promise<void> {
        const previous = this.pipeline.previous();
        return previous ? previous.then(() => this.presentNow()) : this.presentNow();
    }

    /** Resolves once every submitted frame reached the screen (or failed). */
    presentsSettled(): Promise<void> {
        return this.pipeline.previous() ?? Promise.resolve();
    }

    private presentNow(): void {
        const ctx = this.ctx;
        ctx.frameSnapshot.presents++;
        ctx.frameId++;

        // Claim screen ownership on every present. Fast-path wglMakeCurrent may bypass the
        // JS handler, so present() is the reliable point to mark the GL renderer active.
        const render = System.getInstance().services.render;
        render.setActive(this);
        const work = beginGLWorkPresent(ctx, render.getPresentSerial?.() ?? null);
        let pending: Promise<boolean> | undefined;

        if (!ctx.executor) {
            Logger.warn(LogCategory.SYSTEM,
                `OpenGL present: no executor (frame=${ctx.frameId} backend=${!!ctx.backend})`);
        } else if (ctx.commands.count === 0 && ctx.textures.size === 0) {
            Logger.warn(LogCategory.SYSTEM, `OpenGL present: 0 commands, 0 textures (frame=${ctx.frameId})`);
        } else if (ctx.frameId <= 3) {
            Logger.verbose(LogCategory.SYSTEM,
                `OpenGL present: cmds=${ctx.commands.count} texs=${ctx.textures.size} frame=${ctx.frameId}`);
        }

        if (ctx.executor && (ctx.commands.count > 0 || ctx.textures.size > 0 || ctx.objects.queryAnswers.endedCount || ctx.executor.hasPendingPresentation())) {
            // The module owns the DC→window mapping, so the drawable is resolved here and
            // handed to the executor; the executor may not read user32, and must not fall
            // back to the canvas (a different space) once a context is current.
            const d = guestDrawableSize(ctx.drawableDC);
            ctx.executor.setDrawableSize(d.width, d.height);
            const [dw, dh] = ctx.executor.getDrawableSize();
            captureGLFrameIfArmed(ctx, dw, dh);
            if (work) work.executorCalled = true;
            try {
                const submitted = ctx.executor.executeFrame(this.batch(), work);
                if (submitted instanceof Promise) pending = submitted;
                else if (work) work.returned = true;
            } catch (e) {
                failGLWorkPresent(work, e);
                throw e;
            }
        } else ctx.frame.forget();
        this.beginBatch();

        if (pending) render.notifyGuestPresent();
        else {
            render.notifyPresent("opengl");
            finishGLWorkPresent(work, render.getPresentSerial?.() ?? null);
        }

        // Frame profiler & stats overlay
        frameProfiler.markFrame("opengl");
        const now = performance.now();
        if (this.prevPresentTime > 0) {
            statsOverlay.updateMetrics(now - this.prevPresentTime);
        }
        this.prevPresentTime = now;

        // Reset per-frame counters
        ctx.frameSnapshot.drawCalls = 0;
        ctx.frameSnapshot.clearCalls = 0;
        ctx.frameSnapshot.texUploads = 0;
        ctx.frameSnapshot.vertexCount = 0;

        if (pending) this.pipeline.track(pending.then(submitted => {
            if (work) work.returned = submitted;
            if (submitted && render.getActive() === this) render.notifyCanvasPresent("opengl");
            finishGLWorkPresent(work, render.getPresentSerial?.() ?? null);
        }, error => {
            failGLWorkPresent(work, error);
            Logger.error(LogCategory.SYSTEM, `OpenGL remote present: ${String(error)}`);
        }));
    }

    /** Re-blit the last GL frame to the canvas (see executor.repaintLastFrame). */
    repaintLastFrame(): void {
        this.ctx.executor?.repaintLastFrame();
    }

    /** PNG of the screen (canvas, overlays composited). The GL executor renders straight
     *  into the swap-chain texture, which has no COPY_SRC, so the canvas is the only
     *  readable source; an empty blob means nothing was presented yet, not a black frame. */
    async captureFrame(): Promise<Blob> {
        return (await System.getInstance().services.render.tryCaptureScreen()) ?? new Blob([], { type: "image/png" });
    }

    getCounters(): Record<string, number> {
        return {
            frames: this.ctx.frameId,
            drawCalls: this.ctx.frameSnapshot.drawCalls,
            presents: this.ctx.frameSnapshot.presents,
            textures: this.ctx.textures.size,
        };
    }
}
