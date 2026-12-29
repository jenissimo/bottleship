/** glClear and glClearBuffer. The scissor box and the masks hold for them, the other tests and blending do not. */

import { isValidAddress } from "../../core/memory/address-guard";
import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { bitsToF32, bitsToF64 } from "./by-value";
import { limitOf } from "./capabilities";
import { guestViews } from "./client-arrays";
import {
    GL_ACCUM_BUFFER_BIT, GL_COLOR, GL_COLOR_BUFFER_BIT, GL_DEPTH, GL_DEPTH_BUFFER_BIT, GL_DEPTH_STENCIL, GL_INVALID_ENUM, GL_INVALID_VALUE, GL_MAX_DRAW_BUFFERS,
    GL_RENDER, GL_SCISSOR_TEST, GL_STENCIL, GL_STENCIL_BUFFER_BIT,
} from "./constants";
import {
    CF_CLEAR_A, CF_CLEAR_B, CF_CLEAR_DEPTH, CF_CLEAR_G, CF_CLEAR_R, CI_CLEAR_COMPONENTS, CI_CLEAR_MASK, CI_CLEAR_STENCIL, CI_CLEAR_STENCIL_MASK, CI_SCISSOR_H,
    CI_SCISSOR_W, CI_SCISSOR_X, CI_SCISSOR_Y, CLEAR_PART, CMD_F32, CMD_I32, GLDrawCommandType, type OpenGLContext,
} from "./context";
import { OUTPUT_BITS, writtenComponents } from "./draw-target";
import { useDrawTarget } from "./framebuffers";
import { fail } from "./objects";

const EVERY_COMPONENT = -1, NO_COLOR: readonly number[] = [0, 0, 0, 0];
const CLEARABLE = GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT | GL_STENCIL_BUFFER_BIT;

/** Records the clear of the buffers in `mask`, and of the colours in `components`, which has four bits for every output. */
function recordClear(ctx: OpenGLContext, mask: number, components: number, [r, g, b, a]: readonly number[], depth: number, stencil: number): void {
    // Picking code may clear after the visible scene: selection and feedback leave the picture alone.
    if (ctx.renderMode !== GL_RENDER) return;
    const target = useDrawTarget(ctx);
    if (!target) return;
    const { commands, scissorW, scissorH } = ctx, isScissored = ctx.enableFlags.has(GL_SCISSOR_TEST);
    const written = writtenComponents(ctx, target) & components, stencilMask = ctx.stencilWriteMask & 0xFF;
    let cleared = mask & CLEARABLE;
    if (!written) cleared &= ~GL_COLOR_BUFFER_BIT;
    if (!target.hasDepth || !ctx.depthMask) cleared &= ~GL_DEPTH_BUFFER_BIT;
    if (!target.hasStencil || !stencilMask) cleared &= ~GL_STENCIL_BUFFER_BIT;
    if (!cleared || (isScissored && (scissorW <= 0 || scissorH <= 0))) return;

    const isPart = isScissored || (cleared & GL_COLOR_BUFFER_BIT && written !== target.components) || (cleared & GL_STENCIL_BUFFER_BIT && stencilMask !== 0xFF);
    const index = commands.alloc(GLDrawCommandType.CLEAR), i = index * CMD_I32, f = index * CMD_F32, { i32: I, f32: F } = commands;
    I[i + CI_CLEAR_MASK] = isPart ? cleared | CLEAR_PART : cleared;
    I[i + CI_CLEAR_STENCIL] = stencil;
    F[f + CF_CLEAR_R] = r;
    F[f + CF_CLEAR_G] = g;
    F[f + CF_CLEAR_B] = b;
    F[f + CF_CLEAR_A] = a;
    F[f + CF_CLEAR_DEPTH] = depth;
    ctx.frameSnapshot.clearCalls++;
    if (!isPart) return;
    I[i + CI_CLEAR_COMPONENTS] = cleared & GL_COLOR_BUFFER_BIT ? written : 0;
    I[i + CI_CLEAR_STENCIL_MASK] = cleared & GL_STENCIL_BUFFER_BIT ? stencilMask : 0;
    I[i + CI_SCISSOR_X] = isScissored ? ctx.scissorX : 0;
    I[i + CI_SCISSOR_Y] = isScissored ? ctx.scissorY : 0;
    I[i + CI_SCISSOR_W] = isScissored ? scissorW : 0x7FFFFFFF;
    I[i + CI_SCISSOR_H] = isScissored ? scissorH : 0x7FFFFFFF;
}

export function createClearExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    /** Where the values of glClearBuffer*v are; 0 after an error. */
    function valuesOf(args: number[]): number {
        const buffer = args[0] >>> 0, output = args[1] >>> 0, address = args[2] >>> 0, isColor = buffer === GL_COLOR;
        if (!isColor && buffer !== GL_DEPTH && buffer !== GL_STENCIL) return fail(ctx, GL_INVALID_ENUM);
        if (output >= (isColor ? limitOf(ctx, GL_MAX_DRAW_BUFFERS)?.[0] ?? 1 : 1)) return fail(ctx, GL_INVALID_VALUE);
        return isValidAddress(guestViews(ctx).u8, address, isColor ? 16 : 4, "r") ? address : 0;
    }

    return {
        glClear: (_c, _m, args) => {
            const mask = args[0] >>> 0;
            if (mask & ~(CLEARABLE | GL_ACCUM_BUFFER_BIT)) return fail(ctx, GL_INVALID_VALUE);
            recordClear(ctx, mask, EVERY_COMPONENT, [ctx.clearR, ctx.clearG, ctx.clearB, ctx.clearA], ctx.clearDepth, ctx.clearStencil);
            return 0;
        },
        glClearColor: (_c, _m, args) => {
            ctx.clearR = bitsToF32(args[0]);
            ctx.clearG = bitsToF32(args[1]);
            ctx.clearB = bitsToF32(args[2]);
            ctx.clearA = bitsToF32(args[3]);
            return 0;
        },
        glClearDepth: (_c, _m, args) => { ctx.clearDepth = bitsToF64(args[0], args[1]); return 0; },
        glClearStencil: (_c, _m, args) => { ctx.clearStencil = args[0] | 0; return 0; },

        // GL leaves open what numbers of another kind than those of the buffer do. Here they do nothing.
        glClearBufferfv: (_c, _m, args) => {
            const address = valuesOf(args), buffer = args[0] >>> 0, { dv } = guestViews(ctx);
            if (!address) return 0;
            if (buffer === GL_DEPTH) recordClear(ctx, GL_DEPTH_BUFFER_BIT, 0, NO_COLOR, dv.getFloat32(address, true), 0);
            if (buffer === GL_COLOR) recordClear(ctx, GL_COLOR_BUFFER_BIT, 15 << args[1] * OUTPUT_BITS, [0, 4, 8, 12].map(at => dv.getFloat32(address + at, true)), 0, 0);
            return 0;
        },
        glClearBufferiv: (_c, _m, args) => {
            const address = valuesOf(args);
            if (address && args[0] >>> 0 === GL_STENCIL) recordClear(ctx, GL_STENCIL_BUFFER_BIT, 0, NO_COLOR, 0, guestViews(ctx).dv.getInt32(address, true));
            return 0;
        },
        glClearBufferuiv: (_c, _m, args) => { valuesOf(args); return 0; },
        glClearBufferfi: (_c, _m, args) => {
            if (args[0] >>> 0 !== GL_DEPTH_STENCIL) return fail(ctx, GL_INVALID_ENUM);
            if (args[1]) return fail(ctx, GL_INVALID_VALUE);
            recordClear(ctx, GL_DEPTH_BUFFER_BIT | GL_STENCIL_BUFFER_BIT, 0, NO_COLOR, bitsToF32(args[2]), args[3] | 0);
            return 0;
        },
    };
}
