/** Blending and stencil. OpenGL 1.4 and 2.0 split colour from alpha and front from back; the older calls set both. */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import {
    GL_BACK, GL_BLEND_DST, GL_BLEND_SRC, GL_FRONT, GL_FRONT_AND_BACK, GL_FUNC_ADD, GL_FUNC_REVERSE_SUBTRACT, GL_INVALID_ENUM,
    GL_STENCIL_FAIL, GL_STENCIL_FUNC,
    GL_STENCIL_PASS_DEPTH_FAIL, GL_STENCIL_PASS_DEPTH_PASS, GL_STENCIL_REF, GL_STENCIL_VALUE_MASK, GL_STENCIL_WRITEMASK,
} from "./constants";
import { capabilitiesOf } from "./capabilities";
import type { OpenGLContext } from "./context";
import { bitsToF32 } from "./immediate";
import { fail } from "./objects";

const GL_BLEND_EQUATION = 0x8009;
const GL_BLEND_EQUATION_ALPHA = 0x883D;

const isFace = (face: number): boolean => face === GL_FRONT || face === GL_BACK || face === GL_FRONT_AND_BACK;
const isEquation = (mode: number): boolean => mode >= GL_FUNC_ADD && mode <= GL_FUNC_REVERSE_SUBTRACT && mode !== GL_BLEND_EQUATION;

/** glGetIntegerv for this state; null for a name this file does not know. */
export function blendStencilState(ctx: OpenGLContext, pname: number): number | null {
    switch (pname) {
        case GL_BLEND_SRC: return ctx.blendSrc;
        case GL_BLEND_DST: return ctx.blendDst;
        case GL_STENCIL_FUNC: return ctx.stencilFunc;
        case GL_STENCIL_REF: return ctx.stencilRef;
        case GL_STENCIL_VALUE_MASK: return ctx.stencilMask;
        case GL_STENCIL_FAIL: return ctx.stencilFail;
        case GL_STENCIL_PASS_DEPTH_FAIL: return ctx.stencilZFail;
        case GL_STENCIL_PASS_DEPTH_PASS: return ctx.stencilZPass;
        case GL_STENCIL_WRITEMASK: return ctx.stencilWriteMask;
    }
    if (capabilitiesOf(ctx.offer).version < 14) return null;
    const back = ctx.stencilBack;
    switch (pname) {
        // GL_BLEND_SRC_RGB, _DST_RGB, _SRC_ALPHA, _DST_ALPHA
        case 0x80C9: return ctx.blendSrc;
        case 0x80C8: return ctx.blendDst;
        case 0x80CB: return ctx.blendSrcAlpha;
        case 0x80CA: return ctx.blendDstAlpha;
        case GL_BLEND_EQUATION: return ctx.blendEquationRgb;
        case GL_BLEND_EQUATION_ALPHA: return ctx.blendEquationAlpha;
        // GL_STENCIL_BACK_FUNC, _FAIL, _PASS_DEPTH_FAIL, _PASS_DEPTH_PASS, _REF, _VALUE_MASK, _WRITEMASK
        case 0x8800: return back.func;
        case 0x8801: return back.fail;
        case 0x8802: return back.zFail;
        case 0x8803: return back.zPass;
        case 0x8CA3: return back.ref;
        case 0x8CA4: return back.mask;
        case 0x8CA5: return back.writeMask;
        default: return null;
    }
}

export function createBlendStencilExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const blendFunc = (src: number, dst: number, srcAlpha: number, dstAlpha: number): number => {
        ctx.blendSrc = src;
        ctx.blendDst = dst;
        ctx.blendSrcAlpha = srcAlpha;
        ctx.blendDstAlpha = dstAlpha;
        return 0;
    };
    const blendEquation = (rgb: number, alpha: number): number => {
        if (!isEquation(rgb) || !isEquation(alpha)) return fail(ctx, GL_INVALID_ENUM);
        ctx.blendEquationRgb = rgb;
        ctx.blendEquationAlpha = alpha;
        return 0;
    };
    const stencilFunc = (face: number, func: number, ref: number, mask: number): number => {
        if (!isFace(face)) return fail(ctx, GL_INVALID_ENUM);
        if (face !== GL_BACK) {
            ctx.stencilFunc = func;
            ctx.stencilRef = ref;
            ctx.stencilMask = mask;
        }
        if (face !== GL_FRONT) {
            const back = ctx.stencilBack;
            back.func = func;
            back.ref = ref;
            back.mask = mask;
        }
        return 0;
    };
    const stencilOp = (face: number, stencilFail: number, zFail: number, zPass: number): number => {
        if (!isFace(face)) return fail(ctx, GL_INVALID_ENUM);
        if (face !== GL_BACK) {
            ctx.stencilFail = stencilFail;
            ctx.stencilZFail = zFail;
            ctx.stencilZPass = zPass;
        }
        if (face !== GL_FRONT) {
            const back = ctx.stencilBack;
            back.fail = stencilFail;
            back.zFail = zFail;
            back.zPass = zPass;
        }
        return 0;
    };
    const stencilMask = (face: number, mask: number): number => {
        if (!isFace(face)) return fail(ctx, GL_INVALID_ENUM);
        if (face !== GL_BACK) ctx.stencilWriteMask = mask;
        if (face !== GL_FRONT) ctx.stencilBack.writeMask = mask;
        return 0;
    };

    return {
        glBlendFunc: (_c, _m, args) => blendFunc(args[0] >>> 0, args[1] >>> 0, args[0] >>> 0, args[1] >>> 0),
        glBlendFuncSeparate: (_c, _m, args) => blendFunc(args[0] >>> 0, args[1] >>> 0, args[2] >>> 0, args[3] >>> 0),
        glBlendEquation: (_c, _m, args) => blendEquation(args[0] >>> 0, args[0] >>> 0),
        glBlendEquationSeparate: (_c, _m, args) => blendEquation(args[0] >>> 0, args[1] >>> 0),
        glBlendColor: (_c, _m, args) => {
            for (let i = 0; i < 4; i++) ctx.blendColor[i] = bitsToF32(args[i]);
            return 0;
        },

        glStencilFunc: (_c, _m, args) => stencilFunc(GL_FRONT_AND_BACK, args[0] >>> 0, args[1] | 0, args[2] >>> 0),
        glStencilFuncSeparate: (_c, _m, args) => stencilFunc(args[0] >>> 0, args[1] >>> 0, args[2] | 0, args[3] >>> 0),
        glStencilOp: (_c, _m, args) => stencilOp(GL_FRONT_AND_BACK, args[0] >>> 0, args[1] >>> 0, args[2] >>> 0),
        glStencilOpSeparate: (_c, _m, args) => stencilOp(args[0] >>> 0, args[1] >>> 0, args[2] >>> 0, args[3] >>> 0),
        glStencilMask: (_c, _m, args) => stencilMask(GL_FRONT_AND_BACK, args[0] >>> 0),
        glStencilMaskSeparate: (_c, _m, args) => stencilMask(args[0] >>> 0, args[1] >>> 0),
    };
}
