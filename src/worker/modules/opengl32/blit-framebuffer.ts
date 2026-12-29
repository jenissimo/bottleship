/** glBlitFramebuffer: pixels of the frame buffer that is read into the one that is drawn to. The renderer draws them. */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import {
    GL_COLOR_ATTACHMENT0, GL_COLOR_BUFFER_BIT, GL_DEPTH_BUFFER_BIT, GL_INVALID_ENUM, GL_INVALID_FRAMEBUFFER_OPERATION, GL_INVALID_OPERATION, GL_INVALID_VALUE,
    GL_LINEAR, GL_NEAREST, GL_NONE, GL_RENDER, GL_SCISSOR_TEST, GL_STENCIL_BUFFER_BIT,
} from "./constants";
import {
    BLIT_FROM_WINDOW, BLIT_LINEAR, BLIT_SCISSOR, CI_BLIT_COLOR_ID, CI_BLIT_COLOR_IMAGE, CI_BLIT_DEPTH_ID, CI_BLIT_DEPTH_IMAGE, CI_BLIT_FLAGS, CI_BLIT_FROM,
    CI_BLIT_MASK, CI_SCISSOR_H, CI_SCISSOR_W, CI_SCISSOR_X, CI_SCISSOR_Y, CMD_I32, GLDrawCommandType, type OpenGLContext,
} from "./context";
import type { GLDrawTarget } from "./draw-target";
import { targetOf, useDrawTarget } from "./framebuffers";
import { fail } from "./objects";

/** The buffers of a frame buffer, `buffer` being the one that it reads or draws colours with. */
const buffersOf = ({ hasDepth, hasStencil }: GLDrawTarget, buffer: number): number =>
    (buffer === GL_NONE ? 0 : GL_COLOR_BUFFER_BIT) | (hasDepth ? GL_DEPTH_BUFFER_BIT : 0) | (hasStencil ? GL_STENCIL_BUFFER_BIT : 0);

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

            const mask = wanted & buffersOf(source, readFramebuffer.readBuffer) & buffersOf(target, drawFramebuffer.drawBuffer);
            if (!mask || !side(0) || !side(1) || !side(4) || !side(5) || ctx.renderMode !== GL_RENDER || !useDrawTarget(ctx)) return 0;
            const i = ctx.commands.alloc(GLDrawCommandType.BLIT) * CMD_I32, I = ctx.commands.i32;
            const color = mask & GL_COLOR_BUFFER_BIT ? readFramebuffer.color[readFramebuffer.readBuffer - GL_COLOR_ATTACHMENT0] : null;
            const depthStencil = mask & ~GL_COLOR_BUFFER_BIT ? source.depthStencil : null;
            I[i + CI_BLIT_MASK] = mask;
            I[i + CI_BLIT_FLAGS] = (filter === GL_LINEAR ? BLIT_LINEAR : 0) | (ctx.enableFlags.has(GL_SCISSOR_TEST) ? BLIT_SCISSOR : 0) | (readFramebuffer.name ? 0 : BLIT_FROM_WINDOW);
            for (let k = 0; k < 8; k++) I[i + CI_BLIT_FROM + k] = args[k];
            I[i + CI_BLIT_COLOR_ID] = color?.texture.id ?? 0;
            I[i + CI_BLIT_COLOR_IMAGE] = color?.index ?? 0;
            I[i + CI_BLIT_DEPTH_ID] = depthStencil?.texture.id ?? 0;
            I[i + CI_BLIT_DEPTH_IMAGE] = depthStencil?.index ?? 0;
            I[i + CI_SCISSOR_X] = ctx.scissorX;
            I[i + CI_SCISSOR_Y] = ctx.scissorY;
            I[i + CI_SCISSOR_W] = ctx.scissorW;
            I[i + CI_SCISSOR_H] = ctx.scissorH;
            return 0;
        },
    };
}
