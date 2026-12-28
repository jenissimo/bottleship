import { baseInternalFormat, BaseFormat } from "./texture";
import { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Mem } from "../../core/memory/mem-accessor";
import { OpenGLContext, boundTextureStorageId } from "./context";
import {
    GL_NO_ERROR, GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_INVALID_VALUE, GL_VENDOR, GL_RENDERER, GL_VERSION, GL_EXTENSIONS,
    GL_VIEWPORT, GL_DEPTH_BITS, GL_STENCIL_BITS,
    GL_DEPTH_RANGE, GL_DEPTH_TEST, GL_BLEND, GL_ALPHA_TEST, GL_CULL_FACE,
    GL_DEPTH_FUNC, GL_DEPTH_WRITEMASK, GL_ALPHA_TEST_FUNC,
    GL_ALPHA_TEST_REF, GL_CULL_FACE_MODE, GL_FRONT_FACE, GL_SHADE_MODEL,
    GL_MODELVIEW_MATRIX, GL_PROJECTION_MATRIX, GL_TEXTURE_MATRIX,
    GL_MODELVIEW_STACK_DEPTH, GL_PROJECTION_STACK_DEPTH, GL_TEXTURE_STACK_DEPTH,
    GL_MATRIX_MODE, GL_ACTIVE_TEXTURE, GL_CLIENT_ACTIVE_TEXTURE,
    GL_TEXTURE_BINDING_2D, GL_COLOR_CLEAR_VALUE, GL_COLOR_WRITEMASK,
    GL_SCISSOR_BOX, GL_SCISSOR_TEST, GL_RGBA_MODE, GL_DOUBLEBUFFER,
    GL_UNPACK_ALIGNMENT, GL_PACK_ALIGNMENT, GL_FOG, GL_FOG_MODE, GL_FOG_DENSITY,
    GL_FOG_START, GL_FOG_END, GL_FOG_COLOR, GL_LIGHTING,
    GL_POLYGON_MODE, GL_LINE_WIDTH, GL_POINT_SIZE,
    GL_NUM_COMPRESSED_TEXTURE_FORMATS, GL_COMPRESSED_TEXTURE_FORMATS,
    GL_COMPRESSED_RGB_S3TC_DXT1_EXT, GL_COMPRESSED_RGBA_S3TC_DXT1_EXT,
    GL_COMPRESSED_RGBA_S3TC_DXT3_EXT, GL_COMPRESSED_RGBA_S3TC_DXT5_EXT,
    GL_COMPRESSED_RED_RGTC1, GL_COMPRESSED_SIGNED_RED_RGTC1,
    GL_COMPRESSED_RG_RGTC2, GL_COMPRESSED_SIGNED_RG_RGTC2,
    GL_COMPRESSED_LUMINANCE_LATC1_EXT, GL_COMPRESSED_SIGNED_LUMINANCE_LATC1_EXT,
    GL_COMPRESSED_LUMINANCE_ALPHA_LATC2_EXT, GL_COMPRESSED_SIGNED_LUMINANCE_ALPHA_LATC2_EXT,
    GL_SAMPLE_BUFFERS, GL_SAMPLES,
    GL_TEXTURE0, GL_TRUE, GL_FALSE,
    GL_PROXY_TEXTURE_2D,
    GL_TEXTURE_ENV_MODE, GL_TEXTURE_ENV_COLOR,
    GL_COMBINE_RGB, GL_COMBINE_ALPHA, GL_RGB_SCALE, GL_ALPHA_SCALE,
    GL_SOURCE0_RGB, GL_SOURCE1_RGB, GL_SOURCE2_RGB,
    GL_SOURCE0_ALPHA, GL_SOURCE1_ALPHA, GL_SOURCE2_ALPHA,
    GL_OPERAND0_RGB, GL_OPERAND1_RGB, GL_OPERAND2_RGB,
    GL_OPERAND0_ALPHA, GL_OPERAND1_ALPHA, GL_OPERAND2_ALPHA,
    GL_TEXTURE_WRAP_S, GL_TEXTURE_WRAP_T, GL_TEXTURE_MIN_FILTER, GL_TEXTURE_MAG_FILTER,
    GL_TEXTURE_WIDTH, GL_TEXTURE_HEIGHT, GL_TEXTURE_DEPTH, GL_TEXTURE_INTERNAL_FORMAT,
    GL_TEXTURE_BORDER, GL_TEXTURE_RED_SIZE, GL_TEXTURE_GREEN_SIZE, GL_TEXTURE_BLUE_SIZE,
    GL_TEXTURE_ALPHA_SIZE, GL_TEXTURE_LUMINANCE_SIZE, GL_TEXTURE_INTENSITY_SIZE,
    GL_TEXTURE_COMPRESSED, GL_TEXTURE_COMPRESSED_IMAGE_SIZE,
} from "./constants";
import { GL_CONTEXT_CORE_PROFILE_BIT, capabilitiesOf, extensionsOf } from "./capabilities";
import { blendStencilState } from "./blend-stencil";
import { GL_MAX_TEXTURE_MAX_ANISOTROPY, GL_TEXTURE_MAX_ANISOTROPY } from "./extensions";
import { boundObject } from "./objects";
import { Logger, LogCategory } from "../../core/logger";
import { GL_PACK_ROW_LENGTH, GL_PACK_SKIP_PIXELS, GL_PACK_SKIP_ROWS } from "./constants";

const GL_RED_BITS = 0x0D52;
const GL_GREEN_BITS = 0x0D53;
const GL_BLUE_BITS = 0x0D54;
const GL_ALPHA_BITS = 0x0D55;
const GL_SUBPIXEL_BITS = 0x0D50;
const GL_INDEX_BITS = 0x0D51;
const GL_AUX_BUFFERS = 0x0C00;
const GL_STEREO = 0x0C33;
const GL_RENDER_MODE = 0x0C40;
const GL_ACCUM_RED_BITS = 0x0D58;
const GL_ACCUM_GREEN_BITS = 0x0D59;
const GL_ACCUM_BLUE_BITS = 0x0D5A;
const GL_ACCUM_ALPHA_BITS = 0x0D5B;
const GL_SHADING_LANGUAGE_VERSION = 0x8B8C;
const GL_BLEND_COLOR = 0x8005;
const GL_MAJOR_VERSION = 0x821B;
const GL_MINOR_VERSION = 0x821C;
const GL_NUM_EXTENSIONS = 0x821D;
const GL_CONTEXT_FLAGS = 0x821E;
const GL_CONTEXT_PROFILE_MASK = 0x9126;

/** @transient(log-once memo, not guest state) */
const queryWarned = new Set<string>();
function warnOnceQuery(message: string): void {
    if (queryWarned.has(message)) return;
    queryWarned.add(message);
    Logger.warn(LogCategory.GDI32, `OpenGL query: ${message}`);
}
const COMPRESSED_TEXTURE_FORMATS = [
    GL_COMPRESSED_RGB_S3TC_DXT1_EXT,
    GL_COMPRESSED_RGBA_S3TC_DXT1_EXT,
    GL_COMPRESSED_RGBA_S3TC_DXT3_EXT,
    GL_COMPRESSED_RGBA_S3TC_DXT5_EXT,
    GL_COMPRESSED_RED_RGTC1,
    GL_COMPRESSED_SIGNED_RED_RGTC1,
    GL_COMPRESSED_RG_RGTC2,
    GL_COMPRESSED_SIGNED_RG_RGTC2,
    GL_COMPRESSED_LUMINANCE_LATC1_EXT,
    GL_COMPRESSED_SIGNED_LUMINANCE_LATC1_EXT,
    GL_COMPRESSED_LUMINANCE_ALPHA_LATC2_EXT,
    GL_COMPRESSED_SIGNED_LUMINANCE_ALPHA_LATC2_EXT,
];

export function createQueryExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    /** GL strings are static: the same text keeps its address for as long as the process lives. */
    function guestString(text: string): number {
        const cached = ctx.stringCache.get(text);
        if (cached) return cached;
        const bytes = new TextEncoder().encode(text + "\0");
        const address = ctx.process.memory.alloc(bytes.length);
        if (address) {
            Mem.writeBytes(address, bytes);
            ctx.stringCache.set(text, address);
        }
        return address;
    }

    exports['glGetError'] = (): number => {
        const err = ctx.error;
        ctx.error = GL_NO_ERROR;
        return err;
    };

    exports['glGetString'] = (_ctx, _mem, args): number => {
        const name = args[0] >>> 0;
        switch (name) {
            case GL_VENDOR: return guestString("BottleShip");
            case GL_RENDERER: return guestString("BottleShip WebGPU");
            case GL_VERSION: return guestString(capabilitiesOf(ctx.offer).versionString);
            case GL_SHADING_LANGUAGE_VERSION: {
                const { shadingLanguage } = capabilitiesOf(ctx.offer);
                return shadingLanguage ? guestString(shadingLanguage) : 0;
            }
            case GL_EXTENSIONS:
                // The core profile has the indexed query only.
                if (ctx.offer.profile === GL_CONTEXT_CORE_PROFILE_BIT) {
                    if (ctx.error === GL_NO_ERROR) ctx.error = GL_INVALID_ENUM;
                    return 0;
                }
                return guestString(extensionsOf(ctx.offer).join(" "));
            default: return 0;
        }
    };

    exports['glGetStringi'] = (_ctx, _mem, args): number => {
        const extensions = extensionsOf(ctx.offer);
        const known = args[0] >>> 0 === GL_EXTENSIONS;
        const index = args[1] >>> 0;
        if (known && index < extensions.length) return guestString(extensions[index]);
        if (ctx.error === GL_NO_ERROR) ctx.error = known ? GL_INVALID_VALUE : GL_INVALID_ENUM;
        return 0;
    };

    /** State that GL keeps as integers; null for a name that this context does not know. */
    function integerState(pname: number): number | readonly number[] | null {
        const { version, limits } = capabilitiesOf(ctx.offer);
        if (limits[pname]) return limits[pname];
        const known = boundObject(ctx, pname) ?? blendStencilState(ctx, pname);
        if (known !== null) return known;
        if (version >= 30) switch (pname) {
            case GL_MAJOR_VERSION: return Math.floor(version / 10);
            case GL_MINOR_VERSION: return version % 10;
            case GL_NUM_EXTENSIONS: return extensionsOf(ctx.offer).length;
            case GL_CONTEXT_FLAGS: return ctx.offer.flags;
            case GL_CONTEXT_PROFILE_MASK: return ctx.offer.profile;
        }

        switch (pname) {
            // 0 is not a legal answer: an engine derives a rasteriser tolerance from it.
            case GL_SUBPIXEL_BITS: return 4;
            // Genuinely absent, and 0 is the correct way to say so.
            case GL_AUX_BUFFERS: return 0;
            case GL_INDEX_BITS: return 0;
            case GL_STEREO: return 0;
            case GL_ACCUM_RED_BITS: case GL_ACCUM_GREEN_BITS:
            case GL_ACCUM_BLUE_BITS: case GL_ACCUM_ALPHA_BITS: return 0;
            case GL_RENDER_MODE: return ctx.renderMode;
            case GL_VIEWPORT: return [ctx.viewportX, ctx.viewportY, ctx.viewportW, ctx.viewportH];
            case GL_SCISSOR_BOX: return [ctx.scissorX, ctx.scissorY, ctx.scissorW, ctx.scissorH];
            case GL_DEPTH_BITS: return 24;
            case GL_STENCIL_BITS: return 8;
            case GL_RED_BITS: return 8;
            case GL_GREEN_BITS: return 8;
            case GL_BLUE_BITS: return 8;
            case GL_ALPHA_BITS: return 8;
            case GL_DEPTH_FUNC: return ctx.depthFunc;
            case GL_DEPTH_WRITEMASK: return ctx.depthMask ? 1 : 0;
            case GL_ALPHA_TEST_FUNC: return ctx.alphaFunc;
            case GL_CULL_FACE_MODE: return ctx.cullFace;
            case GL_FRONT_FACE: return ctx.frontFace;
            case GL_SHADE_MODEL: return ctx.shadeModel;
            case GL_MATRIX_MODE: return ctx.matrixMode;
            case GL_ACTIVE_TEXTURE: return GL_TEXTURE0 + ctx.activeTextureUnit;
            case GL_CLIENT_ACTIVE_TEXTURE: return GL_TEXTURE0 + ctx.clientActiveTextureUnit;
            case GL_TEXTURE_BINDING_2D: return ctx.textureUnits[ctx.activeTextureUnit].boundTexture;
            case GL_MODELVIEW_STACK_DEPTH: return ctx.modelviewStack.top + 1;
            case GL_PROJECTION_STACK_DEPTH: return ctx.projectionStack.top + 1;
            case GL_TEXTURE_STACK_DEPTH: return ctx.textureStack.top + 1;
            case GL_COLOR_WRITEMASK: return [ctx.colorMaskR ? 1 : 0, ctx.colorMaskG ? 1 : 0, ctx.colorMaskB ? 1 : 0, ctx.colorMaskA ? 1 : 0];
            case GL_UNPACK_ALIGNMENT: return ctx.unpackAlignment;
            case GL_PACK_ALIGNMENT: return ctx.packAlignment;
            case GL_PACK_ROW_LENGTH: return ctx.packRowLength;
            case GL_PACK_SKIP_PIXELS: return ctx.packSkipPixels;
            case GL_PACK_SKIP_ROWS: return ctx.packSkipRows;
            case GL_FOG_MODE: return ctx.fogMode;
            case GL_POLYGON_MODE: return [ctx.polygonModeFront, ctx.polygonModeBack];
            case GL_RGBA_MODE: return 1;
            case GL_DOUBLEBUFFER: return 1;
            case GL_NUM_COMPRESSED_TEXTURE_FORMATS: return COMPRESSED_TEXTURE_FORMATS.length;
            case GL_COMPRESSED_TEXTURE_FORMATS: return COMPRESSED_TEXTURE_FORMATS;
            case GL_SAMPLE_BUFFERS: return 0;
            case GL_SAMPLES: return 0;
            default: return null;
        }
    }

    /** State that GL keeps as floats; null for any other name. */
    function floatState(pname: number): number | ArrayLike<number> | null {
        switch (pname) {
            case GL_MODELVIEW_MATRIX: return ctx.modelviewStack.stack[ctx.modelviewStack.top];
            case GL_PROJECTION_MATRIX: return ctx.projectionStack.stack[ctx.projectionStack.top];
            case GL_TEXTURE_MATRIX: return ctx.textureStack.stack[ctx.textureStack.top];
            case GL_DEPTH_RANGE: return [ctx.depthRangeNear, ctx.depthRangeFar];
            case GL_COLOR_CLEAR_VALUE: return [ctx.clearR, ctx.clearG, ctx.clearB, ctx.clearA];
            case GL_ALPHA_TEST_REF: return ctx.alphaRef;
            case GL_FOG_DENSITY: return ctx.fogDensity;
            case GL_FOG_START: return ctx.fogStart;
            case GL_FOG_END: return ctx.fogEnd;
            case GL_FOG_COLOR: return ctx.fogColor;
            case GL_LINE_WIDTH: return ctx.lineWidth;
            case GL_POINT_SIZE: return ctx.pointSize;
            case GL_BLEND_COLOR: return ctx.blendColor;
            default: return null;
        }
    }

    /** Hands every value to `write`; the caller of a glGet* cannot tell a wrong 0 from a real one, so an unknown name is logged. */
    function answer(state: number | ArrayLike<number> | null, name: string, pname: number, write: (index: number, value: number) => void): 0 {
        if (state === null) warnOnceQuery(`${name}(0x${pname.toString(16)}) unhandled -> 0`);
        if (state === null || typeof state === "number") write(0, state ?? 0);
        else for (let i = 0; i < state.length; i++) write(i, state[i]);
        return 0;
    }

    exports['glGetIntegerv'] = (_ctx, _mem, args): number => {
        const pname = args[0] >>> 0, address = args[1] >>> 0;
        if (!address) return 0;
        return answer(integerState(pname), "glGetIntegerv", pname, (i, value) => { Mem.writeUint32(address + i * 4, value); });
    };

    exports['glGetInteger64v'] = (_ctx, _mem, args): number => {
        const pname = args[0] >>> 0, address = args[1] >>> 0;
        if (!address) return 0;
        return answer(integerState(pname), "glGetInteger64v", pname, (i, value) => {
            Mem.writeUint32(address + i * 8, value);
            Mem.writeUint32(address + i * 8 + 4, Math.floor(value / 2 ** 32));
        });
    };

    exports['glGetFloatv'] = (_ctx, _mem, args): number => {
        const pname = args[0] >>> 0, address = args[1] >>> 0;
        if (!address) return 0;
        return answer(floatState(pname) ?? integerState(pname), "glGetFloatv", pname, (i, value) => { Mem.writeFloat32(address + i * 4, value); });
    };

    exports['glGetDoublev'] = (_ctx, _mem, args): number => {
        const pname = args[0] >>> 0, address = args[1] >>> 0;
        if (!address) return 0;
        return answer(floatState(pname) ?? integerState(pname), "glGetDoublev", pname, (i, value) => { Mem.writeFloat64(address + i * 8, value); });
    };
    exports['glGetBooleanv'] = (_ctx, _mem, args): number => {
        const pname = args[0] >>> 0;
        const ptr = args[1] >>> 0;
        if (!ptr) return 0;

        let val = 0;
        switch (pname) {
            case GL_DEPTH_TEST: val = ctx.enableFlags.has(GL_DEPTH_TEST) ? 1 : 0; break;
            case GL_BLEND: val = ctx.enableFlags.has(GL_BLEND) ? 1 : 0; break;
            case GL_ALPHA_TEST: val = ctx.enableFlags.has(GL_ALPHA_TEST) ? 1 : 0; break;
            case GL_CULL_FACE: val = ctx.enableFlags.has(GL_CULL_FACE) ? 1 : 0; break;
            case GL_SCISSOR_TEST: val = ctx.enableFlags.has(GL_SCISSOR_TEST) ? 1 : 0; break;
            case GL_FOG: val = ctx.enableFlags.has(GL_FOG) ? 1 : 0; break;
            case GL_LIGHTING: val = ctx.enableFlags.has(GL_LIGHTING) ? 1 : 0; break;
            case GL_DEPTH_WRITEMASK: val = ctx.depthMask ? 1 : 0; break;
            case GL_DOUBLEBUFFER: val = 1; break;
            case GL_RGBA_MODE: val = 1; break;
        }
        const mem = ctx.process.getCurrentMemory();
        mem[ptr] = val;
        return 0;
    };

    exports['glFinish'] = (): number => 0;
    exports['glFlush'] = (): number => 0;

    exports['glIsTexture'] = (_ctx, _mem, args): number => {
        return ctx.textures.has(args[0] >>> 0) ? GL_TRUE : GL_FALSE;
    };

    exports['glIsEnabled'] = (_ctx, _mem, args): number => {
        return ctx.enableFlags.has(args[0] >>> 0) ? GL_TRUE : GL_FALSE;
    };

    // ---- Getters ----
    //
    // A getter that returns without writing *ppfd leaves the caller reading its own
    // uninitialized stack slot, so the same query answers differently run to run. Any
    // getter still stubbed below writes nothing on purpose ONLY where no caller has been
    // observed; the ones an engine uses to decide something are implemented.

    /** GL_TEXTURE_ENV state of the active unit (both spellings share the enums). */
    function texEnvValue(pname: number): number | number[] | null {
        const unit = ctx.textureUnits[ctx.activeTextureUnit];
        switch (pname) {
            case GL_TEXTURE_ENV_MODE: return unit.texEnvMode;
            case GL_TEXTURE_ENV_COLOR: return [unit.envColor[0], unit.envColor[1], unit.envColor[2], unit.envColor[3]];
            case GL_COMBINE_RGB: return unit.combineRgb;
            case GL_COMBINE_ALPHA: return unit.combineAlpha;
            case GL_SOURCE0_RGB: return unit.srcRgb[0];
            case GL_SOURCE1_RGB: return unit.srcRgb[1];
            case GL_SOURCE2_RGB: return unit.srcRgb[2];
            case GL_SOURCE0_ALPHA: return unit.srcAlpha[0];
            case GL_SOURCE1_ALPHA: return unit.srcAlpha[1];
            case GL_SOURCE2_ALPHA: return unit.srcAlpha[2];
            case GL_OPERAND0_RGB: return unit.opRgb[0];
            case GL_OPERAND1_RGB: return unit.opRgb[1];
            case GL_OPERAND2_RGB: return unit.opRgb[2];
            case GL_OPERAND0_ALPHA: return unit.opAlpha[0];
            case GL_OPERAND1_ALPHA: return unit.opAlpha[1];
            case GL_OPERAND2_ALPHA: return unit.opAlpha[2];
            case GL_RGB_SCALE: return unit.rgbScale;
            case GL_ALPHA_SCALE: return unit.alphaScale;
            default: return null;
        }
    }

    exports['glGetTexEnvfv'] = (_ctx, _mem, args): number => {
        const ptr = args[2] >>> 0;
        if (!ptr) return 0;
        const v = texEnvValue(args[1] >>> 0);
        if (v === null) { warnOnceQuery(`glGetTexEnvfv(0x${(args[1] >>> 0).toString(16)}) unhandled`); return 0; }
        const mem = ctx.process.getCurrentMemory();
        const view = new DataView(mem.buffer, mem.byteOffset);
        if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) view.setFloat32(ptr + i * 4, v[i], true); }
        else view.setFloat32(ptr, v, true);
        return 0;
    };

    exports['glGetTexEnviv'] = (_ctx, _mem, args): number => {
        const ptr = args[2] >>> 0;
        if (!ptr) return 0;
        const v = texEnvValue(args[1] >>> 0);
        if (v === null) { warnOnceQuery(`glGetTexEnviv(0x${(args[1] >>> 0).toString(16)}) unhandled`); return 0; }
        if (Array.isArray(v)) {
            // Colour components come back scaled to the full int range (GL 1.3 §6.1.2).
            for (let i = 0; i < v.length; i++) Mem.writeUint32(ptr + i * 4, Math.round(v[i] * 2147483647) | 0);
        } else Mem.writeUint32(ptr, v | 0);
        return 0;
    };

    exports['glGetLightfv'] = (): number => 0;
    exports['glGetLightiv'] = (): number => 0;
    exports['glGetMaterialfv'] = (): number => 0;
    exports['glGetMaterialiv'] = (): number => 0;

    function texParameterValue(pname: number): number | null {
        const tex = ctx.textures.get(boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit]));
        if (!tex) return null;
        switch (pname) {
            case GL_TEXTURE_WRAP_S: return tex.wrapS;
            case GL_TEXTURE_WRAP_T: return tex.wrapT;
            case GL_TEXTURE_MIN_FILTER: return tex.minFilter;
            case GL_TEXTURE_MAG_FILTER: return tex.magFilter;
            case GL_TEXTURE_MAX_ANISOTROPY: return GL_MAX_TEXTURE_MAX_ANISOTROPY in capabilitiesOf(ctx.offer).limits ? tex.maxAnisotropy : null;
            default: return null;
        }
    }

    exports['glGetTexParameterfv'] = (_ctx, _mem, args): number => {
        const ptr = args[2] >>> 0;
        const v = texParameterValue(args[1] >>> 0);
        if (!ptr || v === null) return 0;
        const mem = ctx.process.getCurrentMemory();
        new DataView(mem.buffer, mem.byteOffset).setFloat32(ptr, v, true);
        return 0;
    };

    exports['glGetTexParameteriv'] = (_ctx, _mem, args): number => {
        const ptr = args[2] >>> 0;
        const v = texParameterValue(args[1] >>> 0);
        if (!ptr || v === null) return 0;
        Mem.writeUint32(ptr, v | 0);
        return 0;
    };

    /**
     * glGetTexLevelParameter — for GL_PROXY_TEXTURE_2D this is the OTHER half of the
     * "will this texture fit?" probe: the proxy glTexImage2D records the verdict and
     * this reads it back. Answering 0 without writing left the verdict as whatever was
     * on the caller's stack, so a format probe was nondeterministic.
     */
    function texLevelValue(target: number, level: number, pname: number): number | null {
        let width: number, height: number, internalFormat: number;
        if (target === GL_PROXY_TEXTURE_2D) {
            width = ctx.proxyTextureWidth;
            height = ctx.proxyTextureHeight;
            internalFormat = ctx.proxyTextureInternalFormat;
        } else {
            const tex = ctx.textures.get(boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit]));
            if (!tex || level !== 0) return 0;
            width = tex.width; height = tex.height; internalFormat = tex.internalFormat;
        }
        const present = width > 0 && height > 0;
        switch (pname) {
            case GL_TEXTURE_WIDTH: return width;
            case GL_TEXTURE_HEIGHT: return height;
            case GL_TEXTURE_DEPTH: return present ? 1 : 0;
            case GL_TEXTURE_INTERNAL_FORMAT: return internalFormat;
            case GL_TEXTURE_BORDER: return 0;
            // We decompress on upload and store RGBA8, so the component sizes a caller
            // sees are the ones it will actually sample.
            case GL_TEXTURE_RED_SIZE: case GL_TEXTURE_GREEN_SIZE:
            case GL_TEXTURE_BLUE_SIZE: return present ? 8 : 0;
            case GL_TEXTURE_ALPHA_SIZE: return present && baseInternalFormat(internalFormat) !== BaseFormat.RGB ? 8 : 0;
            case GL_TEXTURE_LUMINANCE_SIZE: case GL_TEXTURE_INTENSITY_SIZE: return 0;
            case GL_TEXTURE_COMPRESSED: return GL_FALSE;
            case GL_TEXTURE_COMPRESSED_IMAGE_SIZE: ctx.error = GL_INVALID_OPERATION; return null;
            default: return null;
        }
    }

    exports['glGetTexLevelParameterfv'] = (_ctx, _mem, args): number => {
        const ptr = args[3] >>> 0;
        const v = texLevelValue(args[0] >>> 0, args[1] | 0, args[2] >>> 0);
        if (!ptr || v === null) return 0;
        const mem = ctx.process.getCurrentMemory();
        new DataView(mem.buffer, mem.byteOffset).setFloat32(ptr, v, true);
        return 0;
    };

    exports['glGetTexLevelParameteriv'] = (_ctx, _mem, args): number => {
        const ptr = args[3] >>> 0;
        const v = texLevelValue(args[0] >>> 0, args[1] | 0, args[2] >>> 0);
        if (!ptr || v === null) return 0;
        Mem.writeUint32(ptr, v | 0);
        return 0;
    };

    exports['glGetPointerv'] = (): number => 0;
    exports['glAreTexturesResident'] = (): number => GL_TRUE;

    return exports;
}
