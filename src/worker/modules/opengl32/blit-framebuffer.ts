/** Pixels of the frame buffer that is read into the one that is drawn to, for glBlitFramebuffer and others. The renderer draws them. */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import {
    GL_ALWAYS, GL_COLOR_ATTACHMENT0, GL_COLOR_BUFFER_BIT, GL_DEPTH_BUFFER_BIT, GL_INVALID_ENUM, GL_INVALID_FRAMEBUFFER_OPERATION, GL_INVALID_OPERATION, GL_INVALID_VALUE,
    GL_LINEAR, GL_NEAREST, GL_NONE, GL_RENDER, GL_SCISSOR_TEST, GL_STENCIL_BUFFER_BIT,
} from "./constants";
import {
    BLIT_FROM_WINDOW, BLIT_LINEAR, BLIT_SCISSOR, BLIT_ZOOM, CF_BLIT_TO, CI_BLIT_COLOR_ID, CI_BLIT_COLOR_IMAGE, CI_BLIT_DEPTH_FUNC, CI_BLIT_DEPTH_ID, CI_BLIT_DEPTH_IMAGE,
    CI_BLIT_FLAGS, CI_BLIT_FROM, CI_BLIT_KEPT_STENCIL, CI_BLIT_MASK, CI_SCISSOR_H, CI_SCISSOR_W, CI_SCISSOR_X, CI_SCISSOR_Y, CMD_F32, CMD_I32, GLDrawCommandType, type OpenGLContext,
} from "./context";
import type { GLAttachment, GLDrawTarget } from "./draw-target";
import { targetOf, useDrawTarget } from "./framebuffers";
import { fail } from "./objects";

/** The buffers of a frame buffer for the direction in which it has colours or not. */
const buffersOf = ({ hasDepth, hasStencil }: GLDrawTarget, hasColor: boolean): number =>
    (hasColor ? GL_COLOR_BUFFER_BIT : 0) | (hasDepth ? GL_DEPTH_BUFFER_BIT : 0) | (hasStencil ? GL_STENCIL_BUFFER_BIT : 0);

/** What the per-fragment operations do with such pixels, and the exact corners of the target. */
export interface BlitZoom { readonly depthFunc: number; readonly keptStencil: number; readonly to: readonly number[] }

/** `places`: two corners of the source, then two of the target. Of the images, those that `mask` asks for, null for the window. */
export function recordBlit(
    ctx: OpenGLContext, mask: number, flags: number, places: ArrayLike<number>, color: GLAttachment | null, depthStencil: GLAttachment | null, zoom?: BlitZoom,
): void {
    const c = ctx.commands.alloc(GLDrawCommandType.BLIT), i = c * CMD_I32, I = ctx.commands.i32;
    I[i + CI_BLIT_MASK] = mask;
    I[i + CI_BLIT_FLAGS] = flags | (ctx.enableFlags.has(GL_SCISSOR_TEST) ? BLIT_SCISSOR : 0) | (zoom ? BLIT_ZOOM : 0);
    for (let k = 0; k < 8; k++) I[i + CI_BLIT_FROM + k] = places[k];
    I[i + CI_BLIT_COLOR_ID] = color?.texture.id ?? 0;
    I[i + CI_BLIT_COLOR_IMAGE] = color?.index ?? 0;
    I[i + CI_BLIT_DEPTH_ID] = depthStencil?.texture.id ?? 0;
    I[i + CI_BLIT_DEPTH_IMAGE] = depthStencil?.index ?? 0;
    I[i + CI_BLIT_DEPTH_FUNC] = zoom?.depthFunc ?? GL_ALWAYS;
    I[i + CI_BLIT_KEPT_STENCIL] = zoom?.keptStencil ?? 0;
    I[i + CI_SCISSOR_X] = ctx.scissorX;
    I[i + CI_SCISSOR_Y] = ctx.scissorY;
    I[i + CI_SCISSOR_W] = ctx.scissorW;
    I[i + CI_SCISSOR_H] = ctx.scissorH;
    if (zoom) ctx.commands.f32.set(zoom.to, c * CMD_F32 + CF_BLIT_TO);
}

export function createBlitExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    return {
        glBlitFramebuffer: (_c, _m, args) => {
            const wanted = args[8] >>> 0, filter = args[9] >>> 0, { readFramebuffer, drawFramebuffer } = ctx.objects;
            if (ctx.immediateMode) return fail(ctx, GL_INVALID_OPERATION);
            if (wanted & ~(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT | GL_STENCIL_BUFFER_BIT)) return fail(ctx, GL_INVALID_VALUE);
            if (filter !== GL_NEAREST && filter !== GL_LINEAR) return fail(ctx, GL_INVALID_ENUM);
            if (filter === GL_LINEAR && wanted & ~GL_COLOR_BUFFER_BIT) return fail(ctx, GL_INVALID_OPERATION);
            const source = targetOf(ctx, readFramebuffer), target = targetOf(ctx, drawFramebuffer);
            if (typeof source === "number" || typeof target === "number") return fail(ctx, GL_INVALID_FRAMEBUFFER_OPERATION);
            const side = (from: number): number => Math.abs((args[from + 2] | 0) - (args[from] | 0));
            if ((source.samples || target.samples) && (side(0) !== side(4) || side(1) !== side(5))) return fail(ctx, GL_INVALID_OPERATION);

            const mask = wanted & buffersOf(source, readFramebuffer.readBuffer !== GL_NONE) & buffersOf(target, target.outputSet !== 0);
            if (!mask || !side(0) || !side(1) || !side(4) || !side(5) || ctx.renderMode !== GL_RENDER || !useDrawTarget(ctx)) return 0;
            const color = mask & GL_COLOR_BUFFER_BIT ? readFramebuffer.color[readFramebuffer.readBuffer - GL_COLOR_ATTACHMENT0] : null;
            const depthStencil = mask & ~GL_COLOR_BUFFER_BIT ? source.depthStencil : null;
            recordBlit(ctx, mask, (filter === GL_LINEAR ? BLIT_LINEAR : 0) | (readFramebuffer.name ? 0 : BLIT_FROM_WINDOW), args, color, depthStencil);
            return 0;
        },
    };
}
