import type { FastPathImplementation, HleDispatcher, ThunkImplementation, X86Context } from "../../core/thunking/thunk-dispatcher";
import { APIRegistry } from "../../core/api-registry";
import { Logger, LogCategory } from "../../core/logger";
import { DRIVER_MODULE } from "./capabilities";
import type { OpenGLContext } from "./context";

const FAST_FUNCTIONS: ReadonlyArray<readonly [module: string, name: string, argCount: number]> = [
    ["opengl32", "glDrawElements", 4], ["opengl32", "glDrawArrays", 3], ["opengl32", "glDrawRangeElements", 6],
    ["opengl32", "glCallList", 1], ["opengl32", "glUnlockArraysEXT", 0],
    [DRIVER_MODULE, "glDrawElementsBaseVertex", 5], [DRIVER_MODULE, "glDrawRangeElementsBaseVertex", 7],
    [DRIVER_MODULE, "glMultiDrawArrays", 4], [DRIVER_MODULE, "glMultiDrawElements", 5],
];

/** The call out of the export table without a frame for it. Null leaves the call to the ordinary path, which can wait. */
function fastCall(ctx: OpenGLContext, name: string, impl: ThunkImplementation, argCount: number): FastPathImplementation {
    const args: number[] = new Array(argCount).fill(0);
    const end = 4 + argCount * 4;
    let warned = false;
    return (esp, view, mem8) => {
        if (ctx.objects.landing.size || esp + end > view.byteLength) return null;
        for (let i = 0; i < argCount; i++) args[i] = view.getUint32(esp + 4 + i * 4, true);
        try {
            const result = impl(null as unknown as X86Context, mem8, args);
            return typeof result === "number" ? result : 0;
        } catch (error) {
            // Part of it may be done: the ordinary path must not run it again.
            if (!warned) Logger.warn(LogCategory.SYSTEM, `${name}: ${String(error)}`);
            warned = true;
            return 0;
        }
    };
}

/** Draws take the short way through the dispatcher. `exports` is the wrapped table, as for the ring. */
export function registerFastDraws(dispatcher: Partial<Pick<HleDispatcher, "registerFastPath">> | undefined, exports: Readonly<Record<string, ThunkImplementation>>, ctx: OpenGLContext): void {
    if (typeof dispatcher?.registerFastPath !== "function") return;
    if ((globalThis as { __noGlFastDraw?: boolean }).__noGlFastDraw) return;
    for (const [module, name, argCount] of FAST_FUNCTIONS) {
        const declared = APIRegistry.getInstance().getArgCount(module, name);
        if (!exports[name] || (declared !== undefined && declared !== argCount)) continue;
        dispatcher.registerFastPath(module, name, fastCall(ctx, name, exports[name], argCount), { trivial: name === "glUnlockArraysEXT" });
    }
}
