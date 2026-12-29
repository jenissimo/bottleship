/** Where each colour output goes, and which of its components are written and blended. */

import { isValidAddress } from "../../core/memory/address-guard";
import { Mem } from "../../core/memory/mem-accessor";
import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { limitOf } from "./capabilities";
import { guestViews } from "./client-arrays";
import {
    GL_BACK, GL_BLEND, GL_COLOR_WRITEMASK, GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_INVALID_VALUE, GL_MAX_DRAW_BUFFERS, GL_NONE,
} from "./constants";
import type { OpenGLContext } from "./context";
import { OUTPUT_BITS } from "./draw-target";
import { setDrawBuffers, setReadBuffer } from "./framebuffers";
import { fail, writeInts } from "./objects";

/** GL_FRONT to GL_FRONT_AND_BACK, which can stand for more than one buffer. */
const FIRST_GROUP = 0x0404, LAST_GROUP = 0x0408;
/** GL_UNIFORM_BUFFER_BINDING; the start and the size of the range follow it. */
const GL_UNIFORM_BUFFER_BINDING = 0x8A28;

/** The components that four GLboolean arguments let through, red in the lowest bit. */
export const componentsOf = (args: ArrayLike<number>, first: number): number =>
    (args[first] & 0xFF ? 1 : 0) | (args[first + 1] & 0xFF ? 2 : 0) | (args[first + 2] & 0xFF ? 4 : 0) | (args[first + 3] & 0xFF ? 8 : 0);

/** The four switches of an output. */
export const colorMaskOf = ({ colorMasks }: OpenGLContext, output: number): number[] => [0, 1, 2, 3].map(component => colorMasks >>> output * OUTPUT_BITS + component & 1);

export function createDrawBufferExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const outputs = (): number => limitOf(ctx, GL_MAX_DRAW_BUFFERS)?.[0] ?? 1;
    const answer = (error: number): number => error ? fail(ctx, error) : 0;

    /** glDrawBuffers takes buffers one by one; GL_BACK alone is the one that every program wants. */
    function drawBuffersError(buffers: Int32Array): number {
        for (let output = 0; output < buffers.length; output++) {
            const buffer = buffers[output];
            if (buffer >= FIRST_GROUP && buffer <= LAST_GROUP && (buffer !== GL_BACK || buffers.length > 1)) return GL_INVALID_ENUM;
            if (buffer !== GL_NONE && buffers.indexOf(buffer) !== output) return GL_INVALID_OPERATION;
        }
        return setDrawBuffers(ctx, buffers);
    }

    function setBlending(target: number, output: number, on: boolean): number {
        if (ctx.immediateMode) return fail(ctx, GL_INVALID_OPERATION);
        if (target !== GL_BLEND) return fail(ctx, GL_INVALID_ENUM);
        if (output >= outputs()) return fail(ctx, GL_INVALID_VALUE);
        ctx.blendedOutputs = on ? ctx.blendedOutputs | 1 << output : ctx.blendedOutputs & ~(1 << output);
        return 0;
    }

    /** State of one of several places; null after an error. */
    function indexedState(name: number, index: number): number[] | null {
        const field = name - GL_UNIFORM_BUFFER_BINDING, binding = ctx.objects.uniformBuffers[index];
        if (name === GL_COLOR_WRITEMASK && index < outputs()) return colorMaskOf(ctx, index);
        if (field >= 0 && field <= 2 && binding) return [[binding.buffer?.name ?? 0, binding.offset, binding.size][field]];
        fail(ctx, name === GL_COLOR_WRITEMASK || (field >= 0 && field <= 2) ? GL_INVALID_VALUE : GL_INVALID_ENUM);
        return null;
    }

    return {
        glDrawBuffer: (_c, _m, args) => answer(setDrawBuffers(ctx, Int32Array.of(args[0]))),
        glDrawBuffers: (_c, _m, args) => {
            const count = args[0] | 0, address = args[1] >>> 0, { u8, dv } = guestViews(ctx);
            if (count < 0 || count > outputs()) return fail(ctx, GL_INVALID_VALUE);
            if (count && !isValidAddress(u8, address, count * 4, "r")) return 0;
            return answer(drawBuffersError(Int32Array.from({ length: count }, (_, output) => dv.getInt32(address + output * 4, true))));
        },
        glReadBuffer: (_c, _m, args) => answer(setReadBuffer(ctx, args[0] >>> 0)),
        glColorMaski: (_c, _m, args) => {
            const output = args[0] >>> 0, shift = output * OUTPUT_BITS;
            if (output >= outputs()) return fail(ctx, GL_INVALID_VALUE);
            ctx.colorMasks = ctx.colorMasks & ~(15 << shift) | componentsOf(args, 1) << shift;
            return 0;
        },
        glEnablei: (_c, _m, args) => setBlending(args[0] >>> 0, args[1] >>> 0, true),
        glDisablei: (_c, _m, args) => setBlending(args[0] >>> 0, args[1] >>> 0, false),
        glIsEnabledi: (_c, _m, args) => {
            const target = args[0] >>> 0, output = args[1] >>> 0;
            if (target !== GL_BLEND) return fail(ctx, GL_INVALID_ENUM);
            return output < outputs() ? ctx.blendedOutputs >>> output & 1 : fail(ctx, GL_INVALID_VALUE);
        },
        glGetIntegeri_v: (_c, _m, args) => {
            const state = indexedState(args[0] >>> 0, args[1] >>> 0);
            if (state) writeInts(args[2], state);
            return 0;
        },
        glGetBooleani_v: (_c, _m, args) => {
            const state = indexedState(args[0] >>> 0, args[1] >>> 0);
            state?.forEach((value, i) => { Mem.writeUint8((args[2] >>> 0) + i, +(value !== 0)); });
            return 0;
        },
    };
}
