/**
 * Tier-0 write-buffer coverage for the vertex-array-era GL entrypoints.
 *
 * immediate.ts covers glBegin plus the glVertex / glColor / glTexCoord family — the calls an
 * immediate-mode title makes. A title that draws from client arrays never touches
 * any of them and pays a full OUT trap for every state set, bind and array pointer.
 *
 * An entrypoint belongs on the ring when ALL of:
 *   - it returns nothing the guest reads,
 *   - every argument is by value (a pointer argument is fine only when GL itself
 *     defers the dereference — the gl*Pointer family records the pointer and the
 *     draw reads it), and
 *   - its only effect is mutating our GL context.
 * Everything else keeps trapping. Ordering is not at risk: the ring is FIFO and
 * handlePortWrite drains it before ANY trapping handler runs, so a draw, a glGet*
 * or a SwapBuffers always observes every buffered call that preceded it.
 */

import { ThunkImplementation, WriteBufHandler, X86Context } from "../../core/thunking/thunk-dispatcher";
import { Logger, LogCategory } from "../../core/logger";
import { bindWriteBufRun } from "../../core/thunking/wbuf-run";
import { type ImmediateRun, RunOp } from "./ring-run";
import { APIRegistry } from "../../core/api-registry";
import { DRIVER_MODULE } from "./capabilities";

/**
 * [export name, DWORD count the caller pushes]. The count must match
 * `src/worker/api/opengl32.api.ts` — a GLdouble occupies two DWORDs — because it
 * sizes both the ring entry and the trampoline's RET N.
 *
 * Deliberately absent, with the reason:
 *   glUnlockArraysEXT                   — ends the CVA lock; dropping the cache must not be
 *                                        deferred past a following trap that reads arrays.
 *   gl*fv of a size that depends on pname — GL dereferences the pointer AT CALL TIME, so a
 *                                        deferred read can see a scratch the guest reused. Those of
 *                                        a fixed size are in VECTOR_FUNCTIONS, which copy the values.
 *   glOrtho / glFrustum                 — six GLdoubles = 12 DWORDs, past the 8-arg trampolines.
 *   glViewport / glClear                — append to the command stream, not just context state.
 *   glGet* / glIsEnabled / glGetError / glReadPixels — the guest reads the result.
 *   glTexImage* / glTexSubImage* / glCompressedTex* — variable-size guest data.
 *   glDraw* / glArrayElement / SwapBuffers / display-list control — flush points.
 */
const RING_FUNCTIONS: ReadonlyArray<readonly [string, number]> = [
    // --- pure state setters ---
    ["glEnable", 1], ["glDisable", 1],
    ["glShadeModel", 1], ["glCullFace", 1], ["glFrontFace", 1],
    ["glDepthFunc", 1], ["glDepthMask", 1],
    ["glStencilMask", 1], ["glLogicOp", 1], ["glClearStencil", 1],
    ["glLineWidth", 1], ["glPointSize", 1], ["glMatrixMode", 1],
    ["glActiveTexture", 1], ["glClientActiveTexture", 1],
    ["glActiveTextureARB", 1], ["glClientActiveTextureARB", 1],

    ["glBlendFunc", 2], ["glAlphaFunc", 2], ["glHint", 2],
    ["glPolygonMode", 2], ["glPolygonOffset", 2],
    ["glPixelStorei", 2], ["glPixelStoref", 2], ["glPixelZoom", 2],
    ["glColorMaterial", 2], ["glLineStipple", 2],
    ["glPushAttrib", 1], ["glPushClientAttrib", 1], ["glEdgeFlag", 1],
    ["glFogf", 2], ["glFogi", 2], ["glClearDepth", 2],

    ["glStencilFunc", 3], ["glStencilOp", 3],
    ["glTexEnvi", 3], ["glTexEnvf", 3], ["glTexGeni", 3], ["glTexGenf", 3],
    ["glLightf", 3], ["glLighti", 3], ["glMaterialf", 3], ["glMateriali", 3],
    ["glTexParameteri", 3], ["glTexParameterf", 3],

    ["glColorMask", 4], ["glScissor", 4], ["glClearColor", 4], ["glDepthRange", 4],

    // --- binds and client-array specification ---
    ["glBindTexture", 2],
    ["glEnableClientState", 1], ["glDisableClientState", 1],
    ["glNormalPointer", 3], ["glIndexPointer", 3], ["glEdgeFlagPointer", 2],
    ["glVertexPointer", 4], ["glColorPointer", 4], ["glTexCoordPointer", 4],
    ["glInterleavedArrays", 3],
    ["glTranslatef", 3], ["glRotatef", 4], ["glScalef", 3],
    ["glLockArraysEXT", 2],
];

/** Functions that wglGetProcAddress gives out, by the name that they have in the driver module. */
const DRIVER_RING_FUNCTIONS: ReadonlyArray<readonly [string, number]> = [
    ["glBindBuffer", 2], ["glBindProgramARB", 2], ["glVertexAttribPointer", 6],
    ["glEnableVertexAttribArray", 1], ["glDisableVertexAttribArray", 1],
];

/**
 * Functions whose last argument points at `dwords` values, which the guest copies into the ring at
 * the call.
 */
const VECTOR_FUNCTIONS: ReadonlyArray<readonly [module: string, name: string, argCount: number, dwords: number]> = [
    ["opengl32", "glLoadMatrixf", 1, 16], ["opengl32", "glMultMatrixf", 1, 16],
    [DRIVER_MODULE, "glProgramEnvParameter4fvARB", 3, 4], [DRIVER_MODULE, "glProgramLocalParameter4fvARB", 3, 4],
];

const ZERO_ARG_RING_FUNCTIONS: ReadonlyArray<string> = [
    "glPushMatrix", "glPopMatrix", "glLoadIdentity", "glEnd", "glPopAttrib", "glPopClientAttrib",
];

/**
 * Patch the listed stubs to the JMP trampoline and drain them through the module's
 * OWN export table. Reusing the export (not a second copy of the logic) is what keeps
 * the ring path and the trap path from drifting, and it inherits index.ts's
 * display-list wrapper for free, so GL_COMPILE / GL_COMPILE_AND_EXECUTE recording
 * still sees every buffered call.
 *
 * `exports` must be the WRAPPED table — call this after index.ts installs the wrapper.
 * Kill-switch `globalThis.__noGlStateWbuf` returns every listed entrypoint to the OUT
 * trap for a clean A/B.
 */
export function registerWriteBufferGLStateFunctions(
    dispatcher: any,
    exports: Record<string, ThunkImplementation>,
    runs: ImmediateRun | null = null,
): void {
    if (typeof dispatcher?.registerWriteBufferFunction !== "function") return;
    if ((globalThis as { __noGlStateWbuf?: boolean }).__noGlStateWbuf) {
        Logger.log(LogCategory.SYSTEM, "[WBUF] opengl32 state ring DISABLED (__noGlStateWbuf)");
        return;
    }

    const apiRegistry = APIRegistry.getInstance();
    let count = 0;
    // A wrong arity corrupts both the ring stride and the stub's RET N — a stack skew that
    // surfaces far from this file. Check it against the same descriptor the stub was generated
    // from and keep the OUT trap rather than register a broken one.
    const fits = (module: string, name: string, argCount: number): boolean => {
        if (typeof exports[name] !== "function") return false;
        const declared = apiRegistry.getArgCount(module, name);
        if (declared === undefined || declared === argCount) return true;
        Logger.error(LogCategory.SYSTEM,
            `[WBUF] ${module}:${name} arity ${argCount} disagrees with the API descriptor ` +
            `(${declared}) — left on the OUT trap`);
        return false;
    };
    const register = (module: string, name: string, argCount: number): void => {
        if (!fits(module, name, argCount)) return;
        const impl = exports[name];
        // One array per registration, reused: the drain is the hot path and the
        // export table's display-list wrapper copies what it needs to keep.
        const args: number[] = new Array(argCount).fill(0);
        const handler: WriteBufHandler = (mem8, mem32, dataPtr) => {
            const base = dataPtr >> 2;
            for (let i = 0; i < argCount; i++) args[i] = mem32[base + i] >>> 0;
            // Every entrypoint listed above ignores the X86Context — the drain has no
            // trap frame to hand it, which is exactly why nothing that reads one qualifies.
            impl(null as unknown as X86Context, mem8, args);
        };

        dispatcher.registerWriteBufferFunction(module, name, argCount, handler, true /* stdcall */);
        count++;
    };
    for (const [name, argCount] of RING_FUNCTIONS) register("opengl32", name, argCount);
    for (const [name, argCount] of DRIVER_RING_FUNCTIONS) register(DRIVER_MODULE, name, argCount);

    if (typeof dispatcher.registerStructCaptureWriteBufferFunction === "function") {
        for (const [module, name, argCount, dwords] of VECTOR_FUNCTIONS) {
            if (!fits(module, name, argCount)) continue;
            const impl = exports[name], args: number[] = new Array(argCount).fill(0);
            const handler: WriteBufHandler = (mem8, mem32, dataPtr) => {
                const base = dataPtr >> 2;
                for (let i = 0; i < argCount - 1; i++) args[i] = mem32[base + i] >>> 0;
                // The values follow the arguments.
                args[argCount - 1] = dataPtr + argCount * 4;
                impl(null as unknown as X86Context, mem8, args);
            };
            dispatcher.registerStructCaptureWriteBufferFunction(module, name, argCount, argCount - 1, dwords, handler);
            count++;
        }
    }

    if (typeof dispatcher.registerZeroArgWriteBufferFunction === "function") {
        for (const name of ZERO_ARG_RING_FUNCTIONS) {
            const impl = exports[name];
            if (typeof impl !== "function") continue;
            if ((apiRegistry.getArgCount("opengl32", name) ?? 0) !== 0) continue;
            const none: number[] = [];
            const handler: WriteBufHandler = (mem8) => { impl(null as unknown as X86Context, mem8, none); };
            if (runs && name === "glEnd") bindWriteBufRun(handler, runs, RunOp.END);
            dispatcher.registerZeroArgWriteBufferFunction("opengl32", name, handler);
            count++;
        }
    }

    Logger.log(LogCategory.SYSTEM,
        `[WBUF] Registered ${count} opengl32 state/bind/array entrypoints on the Tier-0 ring`);
}
