/**
 * Fences. Every call copies what it needs from the program's memory and buffers before it returns, so
 * whatever a program may do after a fence it may do at once: a fence is signalled from the start.
 */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { GL_INVALID_ENUM, GL_INVALID_VALUE } from "./constants";
import type { OpenGLContext } from "./context";
import { fail, writeInts } from "./objects";

const GL_SYNC_GPU_COMMANDS_COMPLETE = 0x9117;
const GL_SYNC_FLUSH_COMMANDS_BIT = 1;
const GL_ALREADY_SIGNALED = 0x911A;
const GL_WAIT_FAILED = 0x911D;

/** glGetSynciv: GL_OBJECT_TYPE is GL_SYNC_FENCE, GL_SYNC_STATUS is GL_SIGNALED, then condition and flags. */
const PROPERTIES: Readonly<Record<number, number>> = {
    0x9112: 0x9116, 0x9114: 0x9119, 0x9113: GL_SYNC_GPU_COMMANDS_COMPLETE, 0x9115: 0,
};

export function createSyncExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    return {
        glFenceSync: (_c, _m, args) => {
            if (args[0] >>> 0 !== GL_SYNC_GPU_COMMANDS_COMPLETE) return fail(ctx, GL_INVALID_ENUM);
            return args[1] ? fail(ctx, GL_INVALID_VALUE) : ctx.objects.fences.generate();
        },
        glIsSync: (_c, _m, args) => ctx.objects.fences.isTaken(args[0] >>> 0) ? 1 : 0,
        glDeleteSync: (_c, _m, args) => {
            const { fences } = ctx.objects, fence = args[0] >>> 0;
            if (fence && !fences.isTaken(fence)) return fail(ctx, GL_INVALID_VALUE);
            fences.delete(fence);
            return 0;
        },
        glClientWaitSync: (_c, _m, args) => {
            if (ctx.objects.fences.isTaken(args[0] >>> 0) && !(args[1] & ~GL_SYNC_FLUSH_COMMANDS_BIT)) return GL_ALREADY_SIGNALED;
            fail(ctx, GL_INVALID_VALUE);
            return GL_WAIT_FAILED;
        },
        glWaitSync: (_c, _m, args) => {
            // The only timeout is GL_TIMEOUT_IGNORED, 64 set bits.
            const valid = ctx.objects.fences.isTaken(args[0] >>> 0) && !args[1] && (args[2] & args[3]) === -1;
            return valid ? 0 : fail(ctx, GL_INVALID_VALUE);
        },
        glGetSynciv: (_c, _m, args) => {
            const value = PROPERTIES[args[1] >>> 0], capacity = args[2] | 0;
            if (value === undefined) return fail(ctx, GL_INVALID_ENUM);
            if (!ctx.objects.fences.isTaken(args[0] >>> 0) || capacity < 0) return fail(ctx, GL_INVALID_VALUE);
            const length = Math.min(capacity, 1);
            if (length) writeInts(args[4] >>> 0, [value]);
            if (args[3]) writeInts(args[3] >>> 0, [length]);
            return 0;
        },
    };
}
