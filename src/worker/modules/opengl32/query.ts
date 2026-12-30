import { baseInternalFormat, BaseFormat, internalFormatHasAlpha, SWIZZLE_VALUES } from "./texture";
import { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Mem } from "../../core/memory/mem-accessor";
import { OpenGLContext, boundTextureStorageId } from "./context";
import {
    GL_NO_ERROR, GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_INVALID_VALUE, GL_VENDOR, GL_RENDERER, GL_VERSION, GL_EXTENSIONS,
    GL_VIEWPORT, GL_DEPTH_BITS, GL_STENCIL_BITS,
    GL_DEPTH_RANGE, GL_DEPTH_TEST, GL_BLEND, GL_ALPHA_TEST, GL_CULL_FACE, GL_STENCIL_TEST, GL_DITHER, GL_COLOR_LOGIC_OP,
    GL_COLOR_MATERIAL, GL_NORMALIZE, GL_RESCALE_NORMAL, GL_POINT_SMOOTH, GL_LINE_SMOOTH, GL_POLYGON_SMOOTH, GL_LINE_STIPPLE, GL_POLYGON_STIPPLE,
    GL_POLYGON_OFFSET_POINT, GL_POLYGON_OFFSET_LINE, GL_POLYGON_OFFSET_FILL, GL_POLYGON_OFFSET_FACTOR, GL_POLYGON_OFFSET_UNITS,
    GL_MULTISAMPLE, GL_SAMPLE_ALPHA_TO_COVERAGE, GL_SAMPLE_COVERAGE, GL_CLIP_PLANE0, GL_CLIP_PLANE5, GL_LIGHT0,
    GL_VERTEX_ARRAY, GL_NORMAL_ARRAY, GL_COLOR_ARRAY, GL_TEXTURE_COORD_ARRAY, GL_SECONDARY_COLOR_ARRAY, GL_FOG_COORD_ARRAY, GL_INDEX_ARRAY, GL_EDGE_FLAG_ARRAY,
    GL_CURRENT_COLOR, GL_CURRENT_NORMAL, GL_CURRENT_TEXTURE_COORDS, GL_CURRENT_SECONDARY_COLOR, GL_CURRENT_FOG_COORD, GL_COLOR_SUM, GL_FOG_COORD_SRC, GL_DEPTH_CLEAR_VALUE, GL_STENCIL_CLEAR_VALUE,
    GL_LINE_STIPPLE_PATTERN, GL_LINE_STIPPLE_REPEAT, GL_COLOR_MATERIAL_FACE, GL_COLOR_MATERIAL_PARAMETER,
    GL_LIGHT_MODEL_AMBIENT, GL_LIGHT_MODEL_TWO_SIDE, GL_LIGHT_MODEL_LOCAL_VIEWER, GL_LIGHT_MODEL_COLOR_CONTROL, GL_SINGLE_COLOR,
    GL_PERSPECTIVE_CORRECTION_HINT, GL_POINT_SMOOTH_HINT, GL_LINE_SMOOTH_HINT, GL_POLYGON_SMOOTH_HINT, GL_FOG_HINT, GL_TEXTURE_COMPRESSION_HINT, GL_DONT_CARE,
    GL_LIST_BASE, GL_LIST_INDEX, GL_LIST_MODE, GL_UNPACK_ROW_LENGTH, GL_UNPACK_SKIP_PIXELS, GL_UNPACK_SKIP_ROWS,
    GL_TRANSPOSE_MODELVIEW_MATRIX, GL_TRANSPOSE_PROJECTION_MATRIX, GL_TRANSPOSE_TEXTURE_MATRIX,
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
    GL_DEPTH_TEXTURE_MODE, GL_TEXTURE_COMPARE_MODE, GL_TEXTURE_COMPARE_FUNC, GL_TEXTURE_DEPTH_SIZE, GL_TEXTURE_STENCIL_SIZE, GL_TEXTURE_DEPTH_TYPE,
    GL_GENERATE_MIPMAP, GL_TEXTURE_PRIORITY, GL_TEXTURE_BASE_LEVEL, GL_TEXTURE_MAX_LEVEL, GL_TEXTURE_MIN_LOD, GL_TEXTURE_MAX_LOD, GL_TEXTURE_FILTER_CONTROL, GL_TEXTURE_LOD_BIAS, GL_TEXTURE_WRAP_R, GL_TEXTURE_BORDER_COLOR,
    GL_TEXTURE_SWIZZLE_R, GL_TEXTURE_SWIZZLE_A, GL_TEXTURE_SWIZZLE_RGBA,
    GL_TEXTURE_WIDTH, GL_TEXTURE_HEIGHT, GL_TEXTURE_DEPTH, GL_TEXTURE_INTERNAL_FORMAT,
    GL_TEXTURE_BORDER, GL_TEXTURE_RED_SIZE, GL_TEXTURE_GREEN_SIZE, GL_TEXTURE_BLUE_SIZE,
    GL_TEXTURE_ALPHA_SIZE, GL_TEXTURE_LUMINANCE_SIZE, GL_TEXTURE_INTENSITY_SIZE,
    GL_TEXTURE_BINDING_1D, GL_TEXTURE_BINDING_3D, GL_TEXTURE_BINDING_CUBE_MAP, GL_PROXY_TEXTURE_CUBE_MAP,
    GL_TEXTURE_COMPRESSED, GL_TEXTURE_COMPRESSED_IMAGE_SIZE,
    GL_VERTEX_PROGRAM, GL_FRAGMENT_PROGRAM,
} from "./constants";
import { arrayState } from "./arrays";
import { assemblyState } from "./assembly-programs";
import { GL_CONTEXT_CORE_PROFILE_BIT, capabilitiesOf, extensionsOf, hasAssemblyPrograms, limitOf } from "./capabilities";
import { blendStencilState } from "./blend-stencil";
import { colorMaskOf } from "./draw-buffers";
import { DEPTH, depthStencilOf, STENCIL } from "./depth-pixels";
import { GL_MAX_TEXTURE_MAX_ANISOTROPY, GL_TEXTURE_MAX_ANISOTROPY } from "./extensions";
import { framebufferState } from "./framebuffers";
import { keptColors, keptFloats, keptIntegers } from "./kept-state";
import { boundObject, fail } from "./objects";
import { isBlocks, texelBytes, type TexelLayout } from "./texel-layout";
import { unitCapability } from "./texture-coordinates";
import { imageTargetOf, sidesOf, TextureTarget, textureTargetOf, type GLTextureObject } from "./texture-object";
import { Logger, LogCategory } from "../../core/logger";
import {
    GL_PACK_LSB_FIRST, GL_PACK_ROW_LENGTH, GL_PACK_SKIP_PIXELS, GL_PACK_SKIP_ROWS, GL_PACK_SWAP_BYTES, GL_UNPACK_LSB_FIRST, GL_UNPACK_SWAP_BYTES,
} from "./constants";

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
const GL_INDEX_LOGIC_OP = 0x0BF1;
const GL_LOGIC_OP_MODE = 0x0BF0;
const GL_AUTO_NORMAL = 0x0D80;
const GL_SAMPLE_ALPHA_TO_ONE = 0x809F;
const GL_CURRENT_RASTER_POSITION = 0x0B07;
const GL_CURRENT_RASTER_POSITION_VALID = 0x0B08;
const GL_ZOOM_X = 0x0D16;
const GL_ZOOM_Y = 0x0D17;
const LARGEST_INTEGER = 0x7FFFFFFF;
const GL_MAJOR_VERSION = 0x821B;
const GL_MINOR_VERSION = 0x821C;
const GL_NUM_EXTENSIONS = 0x821D;
const GL_CONTEXT_FLAGS = 0x821E;
const GL_CONTEXT_PROFILE_MASK = 0x9126;
const GL_PROGRAM_ERROR_STRING = 0x8874;
const GL_CURRENT_MATRIX = 0x8641;
const GL_TRANSPOSE_CURRENT_MATRIX = 0x88B7;
const GL_VERTEX_PROGRAM_POINT_SIZE = 0x8642;
const GL_VERTEX_PROGRAM_TWO_SIDE = 0x8643;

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
            case GL_PROGRAM_ERROR_STRING: return hasAssemblyPrograms(ctx.offer) ? guestString(ctx.objects.assembly.errorString) : 0;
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

    const top = ({ stack, top }: OpenGLContext["modelviewStack"]): Float32Array => stack[top];
    const transposed = (matrix: Float32Array): Float32Array => matrix.map((_, i) => matrix[(i & 3) * 4 + (i >> 2)]);

    /** What glEnable or glEnableClientState switches; null for any other name. */
    function enabled(cap: number): boolean | null {
        const ofUnit = unitCapability(ctx, cap);
        if (ofUnit !== null) return ofUnit;
        switch (cap) {
            case GL_BLEND: return (ctx.blendedOutputs & 1) !== 0;
            case GL_VERTEX_ARRAY: return ctx.vertexArray.enabled;
            case GL_INDEX_ARRAY: return ctx.objects.vertexArray.fixed.index.enabled;
            case GL_EDGE_FLAG_ARRAY: return ctx.objects.vertexArray.fixed.edgeFlag.enabled;
            case GL_NORMAL_ARRAY: return ctx.normalArray.enabled;
            case GL_COLOR_ARRAY: return ctx.colorArray.enabled;
            case GL_TEXTURE_COORD_ARRAY: return ctx.texCoordArrays[ctx.clientActiveTextureUnit].enabled;
            case GL_SECONDARY_COLOR_ARRAY: return ctx.objects.vertexArray.fixed.secondaryColor.enabled;
            case GL_FOG_COORD_ARRAY: return ctx.objects.vertexArray.fixed.fogCoord.enabled;
            case GL_FOG: case GL_LIGHTING: case GL_COLOR_MATERIAL: case GL_NORMALIZE: case GL_RESCALE_NORMAL:
            case GL_CULL_FACE: case GL_DEPTH_TEST: case GL_STENCIL_TEST: case GL_ALPHA_TEST: case GL_SCISSOR_TEST:
            case GL_DITHER: case GL_INDEX_LOGIC_OP: case GL_COLOR_LOGIC_OP: case GL_AUTO_NORMAL:
            case GL_POINT_SMOOTH: case GL_LINE_SMOOTH: case GL_POLYGON_SMOOTH: case GL_LINE_STIPPLE: case GL_POLYGON_STIPPLE:
            case GL_POLYGON_OFFSET_POINT: case GL_POLYGON_OFFSET_LINE: case GL_POLYGON_OFFSET_FILL:
            case GL_MULTISAMPLE: case GL_SAMPLE_ALPHA_TO_COVERAGE: case GL_SAMPLE_ALPHA_TO_ONE: case GL_SAMPLE_COVERAGE:
                return ctx.enableFlags.has(cap);
            case GL_VERTEX_PROGRAM: case GL_FRAGMENT_PROGRAM: return hasAssemblyPrograms(ctx.offer) ? ctx.enableFlags.has(cap) : null;
            case GL_COLOR_SUM: case GL_VERTEX_PROGRAM_POINT_SIZE: case GL_VERTEX_PROGRAM_TWO_SIDE:
                return capabilitiesOf(ctx.offer).version >= 20 ? ctx.enableFlags.has(cap) : null;
        }
        const counted = (cap >= GL_CLIP_PLANE0 && cap <= GL_CLIP_PLANE5) || (cap >= GL_LIGHT0 && cap < GL_LIGHT0 + 8);
        return counted ? ctx.enableFlags.has(cap) : null;
    }

    /** State that GL keeps as integers; null for a name that this context does not know. */
    function integerState(pname: number): number | readonly number[] | null {
        const { version } = capabilitiesOf(ctx.offer), limit = limitOf(ctx, pname);
        if (limit) return limit;
        const known = boundObject(ctx, pname) ?? blendStencilState(ctx, pname) ?? assemblyState(ctx, pname) ?? arrayState(ctx, pname)
            ?? framebufferState(ctx, pname) ?? keptIntegers(ctx, pname);
        if (known !== null) return known;
        const on = enabled(pname);
        if (on !== null) return on ? 1 : 0;
        if (version >= 14 && pname === GL_FOG_COORD_SRC) return ctx.fogCoordSource;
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
            case GL_TEXTURE_BINDING_2D: return ctx.textureUnits[ctx.activeTextureUnit].bound[TextureTarget.D2];
            case GL_TEXTURE_BINDING_CUBE_MAP: return ctx.textureUnits[ctx.activeTextureUnit].bound[TextureTarget.CUBE];
            case GL_TEXTURE_BINDING_1D: return ctx.textureUnits[ctx.activeTextureUnit].bound[TextureTarget.D1];
            case GL_TEXTURE_BINDING_3D: return ctx.textureUnits[ctx.activeTextureUnit].bound[TextureTarget.D3];
            case GL_MODELVIEW_STACK_DEPTH: return ctx.modelviewStack.top + 1;
            case GL_PROJECTION_STACK_DEPTH: return ctx.projectionStack.top + 1;
            case GL_TEXTURE_STACK_DEPTH: return ctx.textureStacks[ctx.activeTextureUnit].top + 1;
            case GL_COLOR_WRITEMASK: return colorMaskOf(ctx, 0);
            case GL_UNPACK_SWAP_BYTES: return ctx.unpackSwapBytes ? 1 : 0;
            case GL_UNPACK_LSB_FIRST: return ctx.unpackLsbFirst ? 1 : 0;
            case GL_UNPACK_ALIGNMENT: return ctx.unpackAlignment;
            case GL_UNPACK_ROW_LENGTH: return ctx.unpackRowLength;
            case GL_UNPACK_SKIP_PIXELS: return ctx.unpackSkipPixels;
            case GL_UNPACK_SKIP_ROWS: return ctx.unpackSkipRows;
            case GL_PACK_SWAP_BYTES: return ctx.packSwapBytes ? 1 : 0;
            case GL_PACK_LSB_FIRST: return ctx.packLsbFirst ? 1 : 0;
            case GL_PACK_ALIGNMENT: return ctx.packAlignment;
            case GL_PACK_ROW_LENGTH: return ctx.packRowLength;
            case GL_PACK_SKIP_PIXELS: return ctx.packSkipPixels;
            case GL_PACK_SKIP_ROWS: return ctx.packSkipRows;
            case GL_FOG_MODE: return ctx.fogMode;
            case GL_POLYGON_MODE: return [ctx.polygonModeFront, ctx.polygonModeBack];
            case GL_STENCIL_CLEAR_VALUE: return ctx.clearStencil;
            case GL_LOGIC_OP_MODE: return ctx.logicOp;
            case GL_LINE_STIPPLE_PATTERN: return ctx.lineStipplePattern;
            case GL_LINE_STIPPLE_REPEAT: return ctx.lineStippleFactor;
            case GL_COLOR_MATERIAL_FACE: return ctx.colorMaterialFace;
            case GL_COLOR_MATERIAL_PARAMETER: return ctx.colorMaterialParam;
            case GL_LIGHT_MODEL_TWO_SIDE: case GL_LIGHT_MODEL_LOCAL_VIEWER: return ctx.hints.get(pname) ?? 0;
            case GL_LIGHT_MODEL_COLOR_CONTROL: return ctx.hints.get(pname) ?? GL_SINGLE_COLOR;
            case GL_PERSPECTIVE_CORRECTION_HINT: case GL_POINT_SMOOTH_HINT: case GL_LINE_SMOOTH_HINT:
            case GL_POLYGON_SMOOTH_HINT: case GL_FOG_HINT: case GL_TEXTURE_COMPRESSION_HINT:
                return ctx.hints.get(pname) ?? GL_DONT_CARE;
            case GL_LIST_BASE: return ctx.listBase;
            case GL_LIST_INDEX: return ctx.compilingList ?? 0;
            case GL_LIST_MODE: return ctx.compilingList === null ? 0 : ctx.compilingListMode;
            case GL_CURRENT_RASTER_POSITION_VALID: return ctx.rasterPosValid ? 1 : 0;
            case GL_RGBA_MODE: return 1;
            case GL_DOUBLEBUFFER: return 1;
            case GL_NUM_COMPRESSED_TEXTURE_FORMATS: return COMPRESSED_TEXTURE_FORMATS.length;
            case GL_COMPRESSED_TEXTURE_FORMATS: return COMPRESSED_TEXTURE_FORMATS;
            case GL_SAMPLE_BUFFERS: return 0;
            case GL_SAMPLES: return 0;
            default: return null;
        }
    }

    /** Colours, normals and depths, of which an integer query makes 1.0 the largest integer; null for any other name. */
    function normalizedState(pname: number): number | ArrayLike<number> | null {
        switch (pname) {
            case GL_CURRENT_COLOR: return ctx.currentColor;
            case GL_CURRENT_NORMAL: return ctx.currentNormal;
            case GL_CURRENT_SECONDARY_COLOR: return ctx.currentSecondaryColor;
            case GL_DEPTH_RANGE: return [ctx.depthRangeNear, ctx.depthRangeFar];
            case GL_DEPTH_CLEAR_VALUE: return ctx.clearDepth;
            case GL_COLOR_CLEAR_VALUE: return [ctx.clearR, ctx.clearG, ctx.clearB, ctx.clearA];
            case GL_ALPHA_TEST_REF: return ctx.alphaRef;
            case GL_FOG_COLOR: return ctx.fogColor;
            case GL_LIGHT_MODEL_AMBIENT: return ctx.lightModelAmbient;
            case GL_BLEND_COLOR: return ctx.blendColor;
            default: return keptColors(ctx, pname);
        }
    }

    /** The other state that GL keeps as floats, which an integer query rounds; null for any other name. */
    function floatState(pname: number): number | ArrayLike<number> | null {
        switch (pname) {
            case GL_MODELVIEW_MATRIX: return top(ctx.modelviewStack);
            case GL_PROJECTION_MATRIX: return top(ctx.projectionStack);
            case GL_TEXTURE_MATRIX: return top(ctx.textureStacks[ctx.activeTextureUnit]);
            case GL_TRANSPOSE_MODELVIEW_MATRIX: return transposed(top(ctx.modelviewStack));
            case GL_TRANSPOSE_PROJECTION_MATRIX: return transposed(top(ctx.projectionStack));
            case GL_TRANSPOSE_TEXTURE_MATRIX: return transposed(top(ctx.textureStacks[ctx.activeTextureUnit]));
            case GL_CURRENT_MATRIX: return hasAssemblyPrograms(ctx.offer) ? ctx.currentMatrix() : null;
            case GL_TRANSPOSE_CURRENT_MATRIX: return hasAssemblyPrograms(ctx.offer) ? transposed(ctx.currentMatrix()) : null;
            case GL_CURRENT_FOG_COORD: return ctx.currentFogCoord;
            case GL_CURRENT_TEXTURE_COORDS: return ctx.currentTexCoord[ctx.activeTextureUnit] ?? null;
            case GL_CURRENT_RASTER_POSITION: return [ctx.rasterPosX, ctx.rasterPosY, ctx.rasterPosZ, ctx.rasterPosW];
            case GL_FOG_DENSITY: return ctx.fogDensity;
            case GL_FOG_START: return ctx.fogStart;
            case GL_FOG_END: return ctx.fogEnd;
            case GL_LINE_WIDTH: return ctx.lineWidth;
            case GL_POINT_SIZE: return ctx.pointSize;
            case GL_POLYGON_OFFSET_FACTOR: return ctx.polygonOffsetFactor;
            case GL_POLYGON_OFFSET_UNITS: return ctx.polygonOffsetUnits;
            case GL_ZOOM_X: return ctx.pixelZoomX;
            case GL_ZOOM_Y: return ctx.pixelZoomY;
            default: return keptFloats(ctx, pname);
        }
    }

    const asNumbers = (pname: number): number | ArrayLike<number> | null => normalizedState(pname) ?? floatState(pname) ?? integerState(pname);

    function asIntegers(pname: number): number | ArrayLike<number> | null {
        const normalized = normalizedState(pname);
        const values = normalized ?? floatState(pname);
        if (values === null) return integerState(pname);
        // What does not fit becomes the nearest value that does.
        const convert = (value: number): number =>
            Math.min(Math.max(Math.round(normalized === null ? value : value * LARGEST_INTEGER), -LARGEST_INTEGER - 1), LARGEST_INTEGER);
        return typeof values === "number" ? convert(values) : Array.from(values, convert);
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
        return answer(asIntegers(pname), "glGetIntegerv", pname, (i, value) => { Mem.writeUint32(address + i * 4, value); });
    };

    exports['glGetInteger64v'] = (_ctx, _mem, args): number => {
        const pname = args[0] >>> 0, address = args[1] >>> 0;
        if (!address) return 0;
        return answer(asIntegers(pname), "glGetInteger64v", pname, (i, value) => {
            Mem.writeUint32(address + i * 8, value);
            Mem.writeUint32(address + i * 8 + 4, Math.floor(value / 2 ** 32));
        });
    };

    exports['glGetFloatv'] = (_ctx, _mem, args): number => {
        const pname = args[0] >>> 0, address = args[1] >>> 0;
        if (!address) return 0;
        return answer(asNumbers(pname), "glGetFloatv", pname, (i, value) => { Mem.writeFloat32(address + i * 4, value); });
    };

    exports['glGetDoublev'] = (_ctx, _mem, args): number => {
        const pname = args[0] >>> 0, address = args[1] >>> 0;
        if (!address) return 0;
        return answer(asNumbers(pname), "glGetDoublev", pname, (i, value) => { Mem.writeFloat64(address + i * 8, value); });
    };

    exports['glGetBooleanv'] = (_ctx, _mem, args): number => {
        const pname = args[0] >>> 0, address = args[1] >>> 0;
        if (!address) return 0;
        return answer(asNumbers(pname), "glGetBooleanv", pname, (i, value) => { Mem.writeUint8(address + i, value !== 0 ? GL_TRUE : GL_FALSE); });
    };

    exports['glFinish'] = (): number => 0;
    exports['glFlush'] = (): number => 0;

    exports['glIsTexture'] = (_ctx, _mem, args): number => {
        return ctx.textures.has(args[0] >>> 0) ? GL_TRUE : GL_FALSE;
    };

    exports['glIsEnabled'] = (_ctx, _mem, args): number => {
        const on = enabled(args[0] >>> 0);
        return on === null ? fail(ctx, GL_INVALID_ENUM) : on ? GL_TRUE : GL_FALSE;
    };

    // ---- Getters ----
    //
    // A getter that returns without writing *ppfd leaves the caller reading its own
    // uninitialized stack slot, so the same query answers differently run to run. Any
    // getter still stubbed below writes nothing on purpose ONLY where no caller has been
    // observed; the ones an engine uses to decide something are implemented.

    /** GL_TEXTURE_ENV state of the active unit (both spellings share the enums). */
    function texEnvValue(target: number, pname: number): number | number[] | null {
        const unit = ctx.textureUnits[ctx.activeTextureUnit];
        if (target === GL_TEXTURE_FILTER_CONTROL) return pname === GL_TEXTURE_LOD_BIAS && capabilitiesOf(ctx.offer).version >= 14 ? unit.lodBias : null;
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
        const v = texEnvValue(args[0] >>> 0, args[1] >>> 0);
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
        const v = texEnvValue(args[0] >>> 0, args[1] >>> 0);
        if (v === null) { warnOnceQuery(`glGetTexEnviv(0x${(args[1] >>> 0).toString(16)}) unhandled`); return 0; }
        if (Array.isArray(v)) {
            // Colour components come back scaled to the full int range (GL 1.3 §6.1.2).
            for (let i = 0; i < v.length; i++) Mem.writeUint32(ptr + i * 4, Math.round(v[i] * 2147483647) | 0);
        } else Mem.writeUint32(ptr, v | 0);
        return 0;
    };

    const boundTexture = (target: TextureTarget): GLTextureObject | undefined =>
        ctx.textures.get(boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit], target));

    function texParameterValue(name: number, pname: number): number | readonly number[] | null {
        const target = textureTargetOf(name), tex = target === null ? null : boundTexture(target);
        if (target === null) fail(ctx, GL_INVALID_ENUM);
        if (!tex) return null;
        switch (pname) {
            case GL_TEXTURE_WRAP_S: return tex.wrapS;
            case GL_TEXTURE_WRAP_T: return tex.wrapT;
            case GL_TEXTURE_WRAP_R: return tex.wrapR;
            case GL_TEXTURE_BORDER_COLOR: return tex.borderColor;
            case GL_TEXTURE_LOD_BIAS: return capabilitiesOf(ctx.offer).version >= 14 ? tex.lodBias : null;
            case GL_TEXTURE_PRIORITY: return tex.priority;
            case GL_GENERATE_MIPMAP: return capabilitiesOf(ctx.offer).version >= 14 ? Number(tex.generateMipmap) : null;
            case GL_DEPTH_TEXTURE_MODE: return capabilitiesOf(ctx.offer).version >= 14 ? tex.depthMode : null;
            case GL_TEXTURE_COMPARE_MODE: return capabilitiesOf(ctx.offer).version >= 14 ? tex.compareMode : null;
            case GL_TEXTURE_COMPARE_FUNC: return capabilitiesOf(ctx.offer).version >= 14 ? tex.compareFunc : null;
            case 0x8067: return 1; // GL_TEXTURE_RESIDENT
            case GL_TEXTURE_MIN_FILTER: return tex.minFilter;
            case GL_TEXTURE_MAG_FILTER: return tex.magFilter;
            case GL_TEXTURE_BASE_LEVEL: return tex.baseLevel;
            case GL_TEXTURE_MAX_LEVEL: return tex.maxLevel;
            case GL_TEXTURE_MIN_LOD: return tex.minLod;
            case GL_TEXTURE_MAX_LOD: return tex.maxLod;
            case GL_TEXTURE_MAX_ANISOTROPY: return GL_MAX_TEXTURE_MAX_ANISOTROPY in capabilitiesOf(ctx.offer).limits ? tex.maxAnisotropy : null;
        }
        if (pname < GL_TEXTURE_SWIZZLE_R || pname > GL_TEXTURE_SWIZZLE_RGBA || !capabilitiesOf(ctx.offer).extensions.includes("GL_ARB_texture_swizzle")) return null;
        const shown = [0, 3, 6, 9].map(shift => SWIZZLE_VALUES[tex.swizzle >> shift & 7]);
        return pname <= GL_TEXTURE_SWIZZLE_A ? shown[pname - GL_TEXTURE_SWIZZLE_R] : shown;
    }

    exports['glGetTexParameterfv'] = (_ctx, _mem, args): number => {
        const ptr = args[2] >>> 0, value = texParameterValue(args[0] >>> 0, args[1] >>> 0);
        if (ptr && value !== null) [value].flat().forEach((one, i) => Mem.writeFloat32(ptr + i * 4, one));
        return 0;
    };

    exports['glGetTexParameteriv'] = (_ctx, _mem, args): number => {
        const ptr = args[2] >>> 0, pname = args[1] >>> 0, value = texParameterValue(args[0] >>> 0, pname);
        const whole = pname === GL_TEXTURE_BORDER_COLOR || pname === GL_TEXTURE_PRIORITY ? 0x7FFFFFFF : 1;
        if (ptr && value !== null) [value].flat().forEach((one, i) => Mem.writeUint32(ptr + i * 4, Math.round(one * whole) | 0));
        return 0;
    };
    /**
     * glGetTexLevelParameter — for a proxy target this is the OTHER half of the
     * "will this texture fit?" probe: the proxy glTexImage2D records the verdict and
     * this reads it back. Answering 0 without writing left the verdict as whatever was
     * on the caller's stack, so a format probe was nondeterministic.
     */
    function texLevelValue(target: number, level: number, pname: number): number | null {
        let width: number, height: number, internalFormat: number, layout: TexelLayout = "rgba8unorm";
        if (target === GL_PROXY_TEXTURE_2D || target === GL_PROXY_TEXTURE_CUBE_MAP) {
            width = ctx.proxyTextureWidth;
            height = ctx.proxyTextureHeight;
            internalFormat = ctx.proxyTextureInternalFormat;
        } else {
            const named = imageTargetOf(target);
            if (!named) { fail(ctx, GL_INVALID_ENUM); return null; }
            const image = boundTexture(named.target)?.images[level * sidesOf(named.target) + named.side];
            // What a level without an image has: one component is the first internal format of all.
            ({ width, height, internalFormat, layout } = image ?? { width: 0, height: 0, internalFormat: 1, layout });
        }
        const { version } = capabilitiesOf(ctx.offer), parts = version >= 14 && width > 0 ? depthStencilOf(internalFormat) : 0;
        const present = width > 0 && height > 0, base = baseInternalFormat(internalFormat);
        if (parts && pname >= GL_TEXTURE_RED_SIZE && pname <= GL_TEXTURE_ALPHA_SIZE) return 0;
        switch (pname) {
            case GL_TEXTURE_DEPTH_SIZE: return version < 14 ? null : parts & DEPTH ? 24 : 0;
            case GL_TEXTURE_STENCIL_SIZE: return version < 30 ? null : parts & STENCIL ? 8 : 0;
            case GL_TEXTURE_DEPTH_TYPE: return version < 30 ? null : parts & DEPTH ? 0x8C17 : 0; // GL_UNSIGNED_NORMALIZED
            case GL_TEXTURE_WIDTH: return width;
            case GL_TEXTURE_HEIGHT: return height;
            case GL_TEXTURE_DEPTH: return present ? 1 : 0;
            case GL_TEXTURE_INTERNAL_FORMAT: return internalFormat;
            case GL_TEXTURE_BORDER: return 0;
            // What a program samples, of blocks as well.
            case GL_TEXTURE_RED_SIZE: return present ? 8 : 0;
            case GL_TEXTURE_GREEN_SIZE: return present && base !== BaseFormat.RED ? 8 : 0;
            case GL_TEXTURE_BLUE_SIZE: return present && base !== BaseFormat.RED && base !== BaseFormat.RG ? 8 : 0;
            case GL_TEXTURE_ALPHA_SIZE: return present && internalFormatHasAlpha(internalFormat) ? 8 : 0;
            case GL_TEXTURE_LUMINANCE_SIZE: case GL_TEXTURE_INTENSITY_SIZE: return 0;
            case GL_TEXTURE_COMPRESSED: return isBlocks(layout) ? GL_TRUE : GL_FALSE;
            case GL_TEXTURE_COMPRESSED_IMAGE_SIZE:
                if (isBlocks(layout)) return texelBytes(layout, width, height);
                fail(ctx, GL_INVALID_OPERATION);
                return null;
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

    exports['glAreTexturesResident'] = (): number => GL_TRUE;

    return exports;
}
