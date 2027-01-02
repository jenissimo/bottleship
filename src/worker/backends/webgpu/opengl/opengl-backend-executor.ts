/**
 * OpenGL Backend Executor
 *
 * Executes OpenGL command stream on WebGPU:
 * - CLEAR / DRAW command processing
 * - fixed-function style fragment pipeline (vertex color + 2 texture units)
 * - depth / stencil / blend / cull / scissor state mapping
 * - offscreen rendering + present to swapchain
 */

import { OpenGLFrameInput } from "./opengl-types";
import type { GLWorkExecutorAudit } from "../../../modules/opengl32/work-digest";
import { mapBlendFactor, mapCompareFunc, mapStencilOp, multisampleState } from "./gl-state-map";
import { OpenGLPipelineConfig, pipelineConfigKey, polygonOffsetDepthBias } from "./opengl-pipeline-factory";
import { RecentModules } from "../shared/shader-modules";
import { STIPPLE_ROWS, stippledShader, stippleName } from "../../../modules/opengl32/polygon-stipple";
import { ProgramRenderer, type TextureSource } from "./program-renderer";
import { TextureStore, type DrawTexture, type StoredImage } from "./texture-store";
import { canSample, OpenGLPasses, writesTo, type PassTarget } from "./opengl-passes";
import { BlitPart, OpenGLBlitter, type BlitSource } from "./opengl-blit";
import { OpenGLClearer } from "./opengl-clear";
import { OpenGLMipmaps } from "./opengl-mipmaps";
import { OpenGLQueries } from "./opengl-queries";
import { canCount } from "../shared/occlusion-counters";
import { noSamples } from "../../../modules/opengl32/queries";
import { EmulatorConfig } from "../../../core/emulator-config-manager";
import { registerBackendQualitySupport } from "../shared/quality-capabilities";
import { resolveInternalScaleFactor } from "../shared/internal-resolution";
import { colorSeedPixels, readbackSourceRect, resolveReadback, type ReadbackRect } from "./opengl-readback";
import { readTextureRegion, releaseReadbackStaging } from "../shared/gpu-readback";
import { scissorRect, viewportRect } from "./opengl-render-space";
import { registerGpuDeviceObserver } from "../../../core/gpu/gpu-device-lifecycle";
import {
    GLCommandStream, GLDrawCommandType, VERT_FLOATS, VERT_FOG_DIST, VERT_SECONDARY_COLOR,
    CMD_I32, CMD_F32, CI_TYPE,
    CI_MODE, CI_VERT_OFFSET, CI_VERT_COUNT, CI_FLAGS, CI_DEPTH_FUNC, CI_BLEND_SRC, CI_BLEND_DST,
    CI_ALPHA_FUNC, CI_CULL_FACE, CI_FRONT_FACE, CI_TEX_ID0, CI_TEX_ID1, CI_TEXENV0, CI_TEXENV1,
    CI_FOG_MODE, CI_POLYGON_MODE, CI_STENCIL_FUNC, CI_STENCIL_REF, CI_STENCIL_MASK,
    CI_STENCIL_FAIL, CI_STENCIL_ZFAIL, CI_STENCIL_ZPASS, CI_STENCIL_WRITE_MASK,
    CI_SCISSOR_X, CI_SCISSOR_Y, CI_SCISSOR_W, CI_SCISSOR_H, CI_VP_X, CI_VP_Y, CI_VP_W, CI_VP_H,
    CI_PROGRAM_COUNT, CI_PROGRAM_INSTANCES, CI_PROGRAM_QUERY,
    CI_COPY_TEX_ID, CI_COPY_TEX_FLAGS, CI_COPY_TEX_FORMAT, CI_COPY_TEX_X, CI_COPY_TEX_Y,
    CI_COPY_TEX_W, CI_COPY_TEX_H, CI_COPY_TEX_DST_X, CI_COPY_TEX_DST_Y, CI_COPY_TEX_DST_Z, CI_COPY_TEX_IMAGE,
    CI_COPY_TEX_SOURCE_ID, CI_COPY_TEX_SOURCE_IMAGE, COPY_DEPTH, COPY_FROM_IMAGE, COPY_REPLACING, CI_BLIT_FROM, CI_BLIT_MASK, CI_BLIT_TO,
    CI_TARGET_WIDTH, CI_TARGET_HEIGHT, CI_TARGET_DEPTH_ID, CI_TARGET_DEPTH_IMAGE, CI_TARGET_COMPONENTS, CI_TARGET_OUTPUT_COUNT, CI_TARGET_OUTPUTS,
    CI_BLIT_FLAGS, CI_BLIT_COLOR_ID, CI_BLIT_COLOR_IMAGE, CI_BLIT_DEPTH_ID, CI_BLIT_DEPTH_IMAGE, BLIT_FROM_WINDOW, BLIT_ZOOM, CF_BLIT_TO, CI_MIPMAPS_ID,
    CF_ALPHA_REF, CF_FOG_R, CF_FOG_G, CF_FOG_B, CF_FOG_A, CF_FOG_DENSITY, CF_FOG_START, CF_FOG_END,
    CF_DEPTH_RANGE_NEAR, CF_DEPTH_RANGE_FAR, CF_POLYGON_OFFSET_FACTOR, CF_POLYGON_OFFSET_UNITS,
    CI_COMBINE0_RGB, CI_COMBINE0_ALPHA, CI_COMBINE1_RGB, CI_COMBINE1_ALPHA, CI_OTHER_COLOR_MASKS,
    CF_ENV_COLOR0, CF_ENV_COLOR1,
    COMBINER_FN_REPLACE, COMBINER_FN_MODULATE, COMBINER_FN_ADD, COMBINER_FN_ADD_SIGNED,
    COMBINER_FN_INTERPOLATE, COMBINER_FN_SUBTRACT, COMBINER_FN_DOT3_RGB, COMBINER_FN_DOT3_RGBA,
    COMBINER_SRC_CONSTANT, COMBINER_SRC_PRIMARY, COMBINER_SRC_PREVIOUS,
    COMBINER_OP_ONE_MINUS_SRC_COLOR, COMBINER_OP_SRC_ALPHA, COMBINER_OP_ONE_MINUS_SRC_ALPHA,
    DF_DEPTH_TEST, DF_DEPTH_MASK, DF_BLEND, DF_ALPHA_TEST, DF_CULL, DF_FOG, DF_POLYGON_STIPPLE,
    DF_COLOR_MASK_R, DF_STENCIL_TEST, DF_SCISSOR, DF_COVERAGE_SHIFT, DF_OTHER_BLENDS_SHIFT,
} from "../../../modules/opengl32/context";
import { OUTPUT_BITS } from "../../../modules/opengl32/draw-target";
import {
    GL_ADD,
    GL_ALWAYS,
    GL_BACK,
    GL_BLEND,
    GL_CCW,
    GL_COMBINE,
    GL_CW,
    GL_DECAL,
    GL_DEPTH_BUFFER_BIT,
    GL_EQUAL,
    GL_EXP,
    GL_EXP2,
    GL_FRONT,
    GL_GEQUAL,
    GL_GREATER,
    GL_LEQUAL,
    GL_LESS,
    GL_LINEAR,
    GL_LINE,
    GL_LINES,
    GL_LINE_LOOP,
    GL_LINE_STRIP,
    GL_MODULATE,
    GL_NEVER,
    GL_NOTEQUAL,
    GL_POINT,
    GL_POINTS,
    GL_REPLACE,
    GL_STENCIL_BUFFER_BIT,
    MAX_DRAW_BUFFERS,
} from "../../../modules/opengl32/constants";
import { depthStencilOf, STENCIL } from "../../../modules/opengl32/depth-pixels";
import { borderFunction, SWIZZLE_FUNCTION, TEXTURE_FLAG } from "../../../modules/opengl32/glsl/helpers";
import { baseInternalFormat, BaseFormat, internalFormatHasAlpha } from "../../../modules/opengl32/texture";
import { BORDER_FLAGS } from "../../../modules/opengl32/texture-object";
import { Logger, LogCategory } from "../../../core/logger";
import { WebGPUBackend } from "../webgpu-backend";
import { statsOverlay } from "../../../core/stats-overlay";

type OpenGLTopology = "triangle-list" | "line-list" | "line-strip" | "point-list";

function samePipeline(a: OpenGLPipelineConfig, b: OpenGLPipelineConfig): boolean {
    let key: keyof OpenGLPipelineConfig;
    for (key in a) if (a[key] !== b[key]) return false;
    return true;
}

interface PassState {
    pass: GPURenderPassEncoder | null;
    pipeline: GPURenderPipeline | null;
    bindGroup: GPUBindGroup | null;
    uniforms: number;
    hasVertices: boolean;
    readonly viewport: Float64Array;
    readonly scissor: Float64Array;
}

interface PreparedDrawData {
    topology: OpenGLTopology;
    vertexCount: number;
    data: Float32Array;
    byteLength: number;
}

/** Vertices selected for a draw: a (buffer, first-vertex, count) window. */
interface SelectedVertices {
    data: Float32Array;
    first: number;
    count: number;
    topology: OpenGLTopology;
}

const VERTEX_FLOAT_STRIDE = 16; // clip.xyzw + color.rgba + uv0.xy + uv1.xy + fog distance + secondary.rgb
const VERTEX_BYTE_STRIDE = VERTEX_FLOAT_STRIDE * 4;
const UNIFORM_BLOCK_SIZE = 176;
/** The BaseFormat of a texture lies above its TEXTURE_FLAG bits. */
const FORMAT_SHIFT = 24;
const DEPTH_FORMAT: GPUTextureFormat = "depth24plus-stencil8";

const MAX_STIPPLED_PIPELINES = 64;

export class OpenGLBackendExecutor {
    /** Called when a frame with program draws was not drawn, or not as a whole: the front has to send the objects again. */
    onObjectsLost: (() => void) | null = null;
    /** Called when images are missing here: the front has to send all it has. */
    onTexturesLost: (() => void) | null = null;
    /** Called with pairs, query and samples, a while after the batch in which the queries ended; with null when nothing more will come. */
    onQueryResults: ((samples: Uint32Array<ArrayBuffer> | null) => void) | null = null;
    private readonly backend: WebGPUBackend;
    private programs: ProgramRenderer | null = null;
    private textures: TextureStore | null = null;
    private blitter: OpenGLBlitter | null = null;
    private clearer: OpenGLClearer | null = null;
    private mipmaps: OpenGLMipmaps | null = null;
    private queries: OpenGLQueries | null = null;
    /** A copy of depth values as a BLIT record. */
    private readonly depthCopy = new Int32Array(CMD_I32);

    private offscreenTexture: GPUTexture | null = null;
    private offscreenView: GPUTextureView | null = null;
    private depthTexture: GPUTexture | null = null;
    private depthView: GPUTextureView | null = null;
    private offscreenSize: { width: number; height: number } | null = null;
    private offscreenInitialized = false;
    private offscreenBatchPending = false;
    /** Depth/stencil survives SwapBuffers exactly as GL's is: only glClear resets it.
     *  Quake-lineage engines run gl_ztrick — alternate frames swap the depth range and
     *  the compare function INSTEAD of clearing, so a per-frame clear drops every
     *  fragment of the GEQUAL frame. */
    private depthStencilInitialized = false;
    /** Last frame's PHYSICAL default-framebuffer resolution (drawable x renderScale). */
    private presentSourceW = 0;
    private presentSourceH = 0;
    /** The drawable's guest extent, as published by the opengl32 module. */
    private drawableW = 0;
    private drawableH = 0;
    /**
     * Internal render scale — ONE uniform scalar (shared/internal-resolution.ts), the same
     * policy Glide and D3D9 render at. The guest keeps its own drawable: glViewport,
     * glScissor and glReadPixels all speak guest pixels, and every one of them is multiplied
     * by this on the way into the render target and divided back out on the way to the guest.
     */
    private renderScale = 1;
    /** Guest extent the current offscreen was allocated for — the space readPixels answers in. */
    private offscreenGuestW = 0;
    private offscreenGuestH = 0;
    private targetFormat: GPUTextureFormat | null = null;
    private colorSeed: { rgba: Uint8Array; width: number; height: number } | null = null;

    private shaderModule: GPUShaderModule | null = null;
    private bindGroupLayout: GPUBindGroupLayout | null = null;
    private pipelineLayout: GPUPipelineLayout | null = null;
    private readonly pipelineCache = new Map<string, GPURenderPipeline>();
    /** Pipelines with a stipple pattern, of which a program can have a new one for every draw. */
    private readonly stippledPipelines = new Map<string, GPURenderPipeline>();
    /** Stippled ones, and those that write to every output. */
    private readonly otherModules = new RecentModules<GPUShaderModule>();

    private copyTexBindGroupLayout: GPUBindGroupLayout | null = null;
    private copyTexPipeline: GPURenderPipeline | null = null;
    private copyTexSamplerLinear: GPUSampler | null = null;
    private copyTexSamplerNearest: GPUSampler | null = null;
    private copyTexUniformBuffer: GPUBuffer | null = null;
    private copyTexUniformStaging = new Uint8Array(4096);
    private copyTexUniformCursor = 0;
    private copyTexBindGroup: GPUBindGroup | null = null;
    private copyTexBindGroupView: GPUTextureView | null = null;
    private copyTexBindGroupNearest = false;
    private readonly bindGroupCache = new Map<string, GPUBindGroup>();

    private whiteTexture: GPUTexture | null = null;
    private whiteTextureView: GPUTextureView | null = null;
    private defaultSampler: GPUSampler | null = null;

    private vertexBuffer: GPUBuffer | null = null;
    private vertexBufferSize = 0;
    private vertexUploadCursor = 0;
    private vertexScratch = new Float32Array(0);
    private readonly memo = (globalThis as { __glPassState?: boolean }).__glPassState === true;
    private readonly passState: PassState | null = this.memo ? {
        pass: null, pipeline: null, bindGroup: null, uniforms: 0, hasVertices: false, viewport: new Float64Array(6), scissor: new Float64Array(4),
    } : null;
    private lastPipeline: { readonly config: OpenGLPipelineConfig; readonly pipeline: GPURenderPipeline } | null = null;
    private lastBindGroup: { readonly resources: readonly [GPUSampler, GPUTextureView, GPUSampler, GPUTextureView]; readonly group: GPUBindGroup } | null = null;
    /** What the draws of a frame read, until flushDrawData. */
    private vertexStaging = new Float32Array(0);
    private uniformStaging = new Uint8Array(0);
    /** Staging for polygon-mode wireframe / line-loop closing expansions. */
    private expandScratch = new Float32Array(0);

    private uniformBuffer: GPUBuffer | null = null;
    private uniformStride = 256;
    private uniformCapacity = 0;
    private uniformCursor = 0;
    private readonly uniformScratchBuffer = new ArrayBuffer(UNIFORM_BLOCK_SIZE);
    private readonly uniformScratchF32 = new Float32Array(this.uniformScratchBuffer);
    private readonly uniformScratchU32 = new Uint32Array(this.uniformScratchBuffer);
    private readonly uniformBytes = new Uint8Array(this.uniformScratchBuffer);

    /** Current draw's glDepthRange, as WebGPU takes it (see readDepthRange). */
    private depthRangeMin = 0;
    private depthRangeMax = 1;
    private depthRangeReversed = false;

    private readonly samplerIds = new WeakMap<GPUSampler, number>();
    private readonly textureViewIds = new WeakMap<GPUTextureView, number>();
    private nextObjectId = 1;

    /** `ownsTexels`: the textures of a frame are not the guest's own, so the renderer can let go of texels that the GPU has. */
    constructor(backend: WebGPUBackend, private readonly ownsTexels = false) {
        this.backend = backend;
        registerBackendQualitySupport("opengl", ["anisotropy", "forceTrilinear", "internalScale"]);
        // All of this is rebuilt lazily by ensureStaticResources/ensureTargets/resolveTexture
        // from the GL object state, which lives on the CPU side and outlives the device.
        registerGpuDeviceObserver("opengl-executor", {
            onDeviceLost: () => {
                this.offscreenTexture = null;
                this.offscreenView = null;
                this.depthTexture = null;
                this.depthView = null;
                this.targetFormat = null;
                this.shaderModule = null;
                this.bindGroupLayout = null;
                this.pipelineLayout = null;
                this.programs = null;
                this.dropPipelines();
                this.textures = null;
                this.blitter = null;
                this.queries = null;
                this.resetCopyTexResources();
                this.dropBindGroups();
                this.whiteTexture = null;
                this.whiteTextureView = null;
                this.defaultSampler = null;
                this.vertexBuffer = null;
                this.vertexBufferSize = 0;
                this.vertexUploadCursor = 0;
                this.uniformBuffer = null;
                this.uniformCapacity = 0;
                this.uniformCursor = 0;
            },
        });
    }

    /**
     * The GUEST-space extent of the default framebuffer, published by the opengl32 module
     * (which owns the DC→window mapping). The canvas is only the fallback for a frame
     * executed before any WGL context was made current — it is the PRESENT TARGET, sized by
     * the host container, and a drawable measured from it puts the guest's own viewport in a
     * corner of the render target.
     */
    setDrawableSize(width: number, height: number): void {
        if (width > 0 && height > 0) {
            this.drawableW = width;
            this.drawableH = height;
        }
    }

    /** Default-framebuffer size in GUEST pixels: the surface a WGL context owns. */
    getDrawableSize(): [number, number] {
        if (this.drawableW > 0 && this.drawableH > 0) return [this.drawableW, this.drawableH];
        const canvas = this.backend.getContext()?.canvas as OffscreenCanvas | undefined;
        return [canvas?.width ?? 0, canvas?.height ?? 0];
    }

    /** Both spaces side by side, for the harness — naming them is the opposite of conflating them. */
    getRenderSpace(): { guestW: number; guestH: number; renderW: number; renderH: number; scale: number } {
        const [guestW, guestH] = this.getDrawableSize();
        return {
            guestW, guestH,
            renderW: this.presentSourceW, renderH: this.presentSourceH,
            scale: this.renderScale,
        };
    }

    /**
     * The scalar this frame renders the drawable at. `canvasW/H` are handed in by the caller
     * that already read them: the resolver decides a SAMPLE COUNT, and the render target it
     * sizes must still fit what the device can allocate.
     */
    private resolveRenderScale(
        device: GPUDevice, guestW: number, guestH: number, canvasW: number, canvasH: number,
    ): number {
        const scale = resolveInternalScaleFactor(
            EmulatorConfig.getInstance().quality.internalScale, guestW, guestH, canvasW, canvasH,
        );
        const maxDim = device.limits.maxTextureDimension2D;
        return Math.max(1, Math.min(scale, maxDim / guestW, maxDim / guestH));
    }

    hasPendingPresentation(): boolean {
        return this.offscreenBatchPending;
    }

    executeFrame(input: OpenGLFrameInput, audit?: GLWorkExecutorAudit, presentToCanvas = true): boolean {
        const submitted = this.encodeFrame(input, audit, presentToCanvas);
        if (input.programs && (!submitted || this.programs?.missing)) this.onObjectsLost?.();
        if (this.textures?.lost || (!submitted && input.commands.textureChanges.list.length)) this.onTexturesLost?.();
        this.programs?.end();
        const samples = this.queries?.submitted();
        if (samples) void samples.then(counted => this.onQueryResults?.(counted));
        else if (input.queries) this.onQueryResults?.(noSamples(input.queries));
        return submitted;
    }

    private encodeFrame(input: OpenGLFrameInput, audit: GLWorkExecutorAudit | undefined, presentToCanvas: boolean): boolean {
        const device = this.backend.getDevice();
        const queue = this.backend.getQueue();
        const context = this.backend.getContext();
        if (!device || !queue || !context) {
            Logger.warn(LogCategory.SYSTEM,
                `OpenGL executeFrame: early exit — device=${!!device} queue=${!!queue} context=${!!context}`);
            return false;
        }

        const canvas = context.canvas as OffscreenCanvas | undefined;
        const screenW = canvas?.width ?? 0;
        const screenH = canvas?.height ?? 0;
        if (screenW <= 0 || screenH <= 0) {
            Logger.warn(LogCategory.SYSTEM,
                `OpenGL executeFrame: early exit — canvas ${screenW}x${screenH}`);
            return false;
        }

        const format = this.backend.getFormat() ?? "bgra8unorm";
        // The default framebuffer is sized by the DRAWABLE — the client area of the window
        // the WGL context owns, in GUEST pixels — never by glViewport (which only maps NDC
        // onto a rectangle inside it, so a portal/HUD/letterboxed pass must still render at
        // full drawable resolution) and never by the canvas (the present target, which the
        // present pass stretches this offscreen onto).
        const [guestW, guestH] = this.getDrawableSize();
        if (guestW <= 0 || guestH <= 0) {
            Logger.warn(LogCategory.SYSTEM, `OpenGL executeFrame: early exit — drawable ${guestW}x${guestH}`);
            return false;
        }
        // The guest's drawable times ONE internal-scale scalar. Everything below that crosses
        // into the render target — viewport, scissor, the readback rect — multiplies by the
        // same `scale`; nothing the guest can query does.
        const scale = this.resolveRenderScale(device, guestW, guestH, screenW, screenH);
        const renderW = Math.max(1, Math.round(guestW * scale));
        const renderH = Math.max(1, Math.round(guestH * scale));
        this.renderScale = scale;
        this.offscreenGuestW = guestW;
        this.offscreenGuestH = guestH;
        this.presentSourceW = renderW;
        this.presentSourceH = renderH;
        this.ensureStaticResources(device);
        this.ensureTargets(device, renderW, renderH, format);
        if (this.textures?.device !== device) {
            this.textures = new TextureStore(device, this.backend.supportsBC(), this.ownsTexels, () => this.dropTextureGroups());
        }
        const { textures } = this, { list: changes } = input.commands.textureChanges;
        textures.begin(input.textures, input.commands.textureChanges);

        const drawCount = this.countDrawCommands(input.commands);
        this.ensureUniformCapacity(device, drawCount);
        this.ensureVertexBufferCapacity(device, this.estimateVertexBytes(input.commands));

        if (!this.offscreenView || !this.depthView || !this.uniformBuffer || !this.vertexBuffer) {
            Logger.warn(LogCategory.SYSTEM,
                `OpenGL executeFrame: early exit — offscreen=${!!this.offscreenView} depth=${!!this.depthView} uniform=${!!this.uniformBuffer} vertex=${!!this.vertexBuffer}`);
            return false;
        }

        this.uniformCursor = 0;
        this.copyTexUniformCursor = 0;
        this.vertexUploadCursor = 0;
        if (this.blitter?.device !== device) this.blitter = null;
        if (this.clearer?.device !== device) this.clearer = null;
        if (this.mipmaps?.device !== device) this.mipmaps = null;
        if (this.queries?.device !== device) this.queries = null;
        this.blitter?.begin();

        this.applyColorSeed(queue, renderW, renderH);
        if (input.programs) {
            if (this.programs?.device !== device) this.programs = new ProgramRenderer(device);
            this.programs.begin(input.programs, { format, depthFormat: DEPTH_FORMAT, scale, guestHeight: guestH });
        }

        const encoder = device.createCommandEncoder();
        const windowTarget: PassTarget = {
            colors: [this.offscreenView], outputSet: 1, depthStencil: this.depthView, format, components: 15, guestW, guestH, scale, renderW, renderH, bottomUp: false,
            samples: 0, images: [], hasColor: this.offscreenInitialized, hasDepthStencil: this.depthStencilInitialized,
        };
        const passes = new OpenGLPasses(encoder, windowTarget, () => this.programs?.newPass());

        const stream = input.commands;
        const I = stream.i32;
        const F = stream.f32;

        const sampled = (id: number): DrawTexture | null => {
            const texture = textures.texture(id);
            return texture && passes.target && canSample(passes.target, id, texture) ? texture : null;
        };
        const programTextures: TextureSource = sampled;
        /** The layout of these draws has no place for depth values. */
        const sampledColors = (id: number): DrawTexture | null => {
            const texture = sampled(id);
            return texture?.compare ? null : texture;
        };
        let change = 0;
        for (let c = 0; c <= stream.count; c++) {
            for (; change < changes.length && changes[change].at === c; change++) {
                textures.apply(changes[change], passes.open);
                this.programs?.forgetBoundTextures();
                passes.moved(changes[change].id);
            }
            if (c === stream.count) break;
            const i = c * CMD_I32;
            const f = c * CMD_F32;
            switch (I[i + CI_TYPE]) {
                case GLDrawCommandType.CLEAR: {
                    this.queries?.leave(passes);
                    this.clearer ??= new OpenGLClearer(device);
                    this.clearer.clear(passes, stream, c);
                    if (this.passState) this.passState.pass = null;
                    this.programs?.newPass();
                    break;
                }
                case GLDrawCommandType.TARGET: {
                    passes.use(I[i + CI_TARGET_WIDTH] ? () => this.imageTarget(textures, passes.open, I, i) : windowTarget);
                    break;
                }
                case GLDrawCommandType.DRAW: {
                    const vertCount = I[i + CI_VERT_COUNT], { target } = passes;
                    if (vertCount <= 0 || !target) break;
                    const flags = I[i + CI_FLAGS];
                    const cullEnabled = (flags & DF_CULL) !== 0;
                    const cullFace = I[i + CI_CULL_FACE] >>> 0;

                    const prepared = this.prepareDrawData(
                        input.vertArena, I[i + CI_VERT_OFFSET], vertCount,
                        I[i + CI_MODE] >>> 0, I[i + CI_POLYGON_MODE] >>> 0);
                    if (!prepared || prepared.vertexCount <= 0) break;

                    const vertexOffset = this.uploadVertices(prepared.data, prepared.byteLength);
                    if (vertexOffset < 0) break;

                    const id0 = I[i + CI_TEX_ID0], id1 = I[i + CI_TEX_ID1];
                    const tex0 = id0 ? sampledColors(id0) : null;
                    const tex1 = id1 ? sampledColors(id1) : null;
                    const sampler0 = tex0?.sampler ?? this.getDefaultSampler(device);
                    const sampler1 = tex1?.sampler ?? this.getDefaultSampler(device);

                    const view0 = tex0?.view ?? this.getWhiteTextureView(device, queue);
                    const view1 = tex1?.view ?? this.getWhiteTextureView(device, queue);
                    if (!view0 || !view1) break;

                    let uniformOffset = this.memo ? 0 : this.allocateUniformSlot();
                    if (uniformOffset < 0) break;
                    this.writeUniforms(uniformOffset, target, I, F, i, f, tex0, tex1);
                    if (this.memo) {
                        uniformOffset = this.reuseOrAllocateUniformSlot();
                        if (uniformOffset < 0) break;
                    }

                    const stencilTest = (flags & DF_STENCIL_TEST) !== 0;
                    const offsetFill = prepared.topology === "triangle-list" && (flags & DF_DEPTH_TEST) !== 0;
                    const units = F[f + CF_POLYGON_OFFSET_UNITS];
                    const slope = Math.fround(F[f + CF_POLYGON_OFFSET_FACTOR] * target.scale);
                    const depthBias = offsetFill ? polygonOffsetDepthBias(units) : 0;
                    const depthBiasSlopeScale = offsetFill && Number.isFinite(slope) ? slope : 0;
                    const isClockwise = (I[i + CI_FRONT_FACE] >>> 0) !== GL_CCW;
                    const pipelineCfg: OpenGLPipelineConfig = {
                        colorFormat: target.format,
                        outputSet: target.outputSet,
                        blended: (flags & DF_BLEND ? 1 : 0) | (flags >>> DF_OTHER_BLENDS_SHIFT) << 1,
                        colorMasks: (flags / DF_COLOR_MASK_R & 15) | I[i + CI_OTHER_COLOR_MASKS] << OUTPUT_BITS,
                        hasDepthStencil: target.depthStencil !== null,
                        samples: target.samples,
                        coverage: flags >>> DF_COVERAGE_SHIFT & 31,
                        topology: prepared.topology,
                        blendSrc: I[i + CI_BLEND_SRC] >>> 0,
                        blendDst: I[i + CI_BLEND_DST] >>> 0,
                        depthTest: (flags & DF_DEPTH_TEST) !== 0,
                        depthWrite: (flags & DF_DEPTH_MASK) !== 0,
                        depthFunc: I[i + CI_DEPTH_FUNC] >>> 0,
                        depthBias,
                        depthBiasSlopeScale,
                        cullEnabled,
                        cullFace,
                        // The other row order turns every triangle around.
                        frontFace: isClockwise !== target.bottomUp ? GL_CW : GL_CCW,
                        stencilTest,
                        stencilFunc: I[i + CI_STENCIL_FUNC] >>> 0,
                        stencilMask: I[i + CI_STENCIL_MASK] >>> 0,
                        stencilWriteMask: I[i + CI_STENCIL_WRITE_MASK] >>> 0,
                        stencilFail: I[i + CI_STENCIL_FAIL] >>> 0,
                        stencilZFail: I[i + CI_STENCIL_ZFAIL] >>> 0,
                        stencilZPass: I[i + CI_STENCIL_ZPASS] >>> 0,
                    };

                    const behind = I[i + CI_VERT_OFFSET] + vertCount * VERT_FLOATS;
                    const stipple = (flags & DF_POLYGON_STIPPLE) !== 0
                        ? new Int32Array(input.vertArena.buffer, input.vertArena.byteOffset + behind * 4, STIPPLE_ROWS) : null;
                    let pipeline = this.memo && !stipple && this.lastPipeline && samePipeline(this.lastPipeline.config, pipelineCfg) ? this.lastPipeline.pipeline : null;
                    if (!pipeline) {
                        pipeline = this.getOrCreatePipeline(device, pipelineCfg, stipple, target.scale, target.bottomUp ? null : guestH);
                        if (this.memo && !stipple) this.lastPipeline = { config: pipelineCfg, pipeline };
                    }
                    const bindGroup = this.getOrCreateBindGroup(device, sampler0, view0, sampler1, view1);
                    this.queries?.leave(passes);
                    const pass = passes.begin(target);
                    if (!this.applyScissor(pass, I, i, flags, target)) break;
                    if (!this.applyViewport(pass, I, i, target)) break;

                    this.programs?.newPass();
                    if (!this.memo) {
                        pass.setPipeline(pipeline);
                        if (stencilTest) {
                            pass.setStencilReference(I[i + CI_STENCIL_REF] >>> 0);
                        }
                        pass.setBindGroup(0, bindGroup, [uniformOffset]);
                        pass.setVertexBuffer(0, this.vertexBuffer!, vertexOffset, prepared.byteLength);
                        pass.draw(prepared.vertexCount, 1, 0, 0);
                    } else {
                        const known = this.stateOf(pass);
                        if (known.pipeline !== pipeline) pass.setPipeline(known.pipeline = pipeline);
                        if (stencilTest) {
                            pass.setStencilReference(I[i + CI_STENCIL_REF] >>> 0);
                        }
                        if (known.bindGroup !== bindGroup || known.uniforms !== uniformOffset) {
                            pass.setBindGroup(0, bindGroup, [uniformOffset]);
                            known.bindGroup = bindGroup;
                            known.uniforms = uniformOffset;
                        }
                        if (!known.hasVertices) {
                            pass.setVertexBuffer(0, this.vertexBuffer!);
                            known.hasVertices = true;
                        }
                        const firstVertex = vertexOffset / VERTEX_BYTE_STRIDE;
                        pass.draw(prepared.vertexCount, 1, firstVertex, 0);
                    }
                    if (audit) { audit.encodedDraws++; audit.encodedVertices += prepared.vertexCount; }
                    break;
                }
                case GLDrawCommandType.PROGRAM_DRAW: {
                    const { target } = passes, { programs } = this;
                    if (!target || !programs) break;
                    this.readDepthRange(F, f);
                    if (I[i + CI_PROGRAM_QUERY] && !this.queries && canCount(device)) this.queries = new OpenGLQueries(device);
                    const pass = this.queries ? this.queries.begin(passes, target, stream, c, programs) : passes.begin(target);
                    if (!this.applyScissor(pass, I, i, I[i + CI_FLAGS], target)) break;
                    if (!this.applyViewport(pass, I, i, target)) break;
                    if (this.memo) {
                        const known = this.stateOf(pass);
                        known.pipeline = known.bindGroup = null;
                        known.hasVertices = false;
                    }
                    if (!programs.draw(pass, stream, c, programTextures)) break;
                    if (audit) { audit.encodedDraws++; audit.encodedVertices += I[i + CI_PROGRAM_COUNT] * I[i + CI_PROGRAM_INSTANCES]; }
                    break;
                }
                case GLDrawCommandType.COPY_TEX_IMAGE: {
                    if (I[i + CI_COPY_TEX_FLAGS] & COPY_DEPTH) this.encodeCopyDepth(device, textures, passes, I, i, windowTarget);
                    else this.encodeCopyTexImage(device, queue, textures, passes.open, I, i, windowTarget);
                    passes.moved(I[i + CI_COPY_TEX_ID]);
                    break;
                }
                case GLDrawCommandType.MIPMAPS: {
                    this.mipmaps ??= new OpenGLMipmaps(device);
                    this.mipmaps.make(textures, passes.open, I, i);
                    passes.moved(I[i + CI_MIPMAPS_ID]);
                    break;
                }
                case GLDrawCommandType.BLIT: {
                    const { target } = passes;
                    if (!target) break;
                    this.queries?.leave(passes);
                    if (I[i + CI_BLIT_FLAGS] & BLIT_FROM_WINDOW) passes.fill(windowTarget);
                    this.blitter ??= new OpenGLBlitter(device);
                    this.blitter.blit(
                        passes, target, I, i, part => this.blitSource(textures, passes.open, I, i, part, target, windowTarget),
                        I[i + CI_BLIT_FLAGS] & BLIT_ZOOM ? F.subarray(f + CF_BLIT_TO, f + CF_BLIT_TO + 4) : undefined,
                    );
                    if (this.passState) this.passState.pass = null;
                    this.programs?.newPass();
                    break;
                }
                case GLDrawCommandType.VIEWPORT:
                case GLDrawCommandType.SCISSOR:
                default:
                    break;
            }
        }

        passes.end();
        if (this.passState) this.passState.pass = null;
        textures.end();

        this.flushCopyTexUniforms(queue);
        this.flushDrawData(queue);

        passes.fill(windowTarget);

        this.offscreenInitialized = windowTarget.hasColor;
        this.depthStencilInitialized = windowTarget.hasDepthStencil;
        if (input.queries) this.queries?.resolve(encoder, input.queries, scale);

        if (presentToCanvas) {
            const targetView = context.getCurrentTexture().createView();
            this.blitOffscreenToCanvas(targetView, encoder, screenW, screenH);
            this.compositeStatsOverlay(targetView, encoder);
        }
        queue.submit([encoder.finish()]);
        this.offscreenBatchPending = !presentToCanvas;
        if (audit) audit.submissions++;

        Logger.verbose(
            LogCategory.SYSTEM,
            `OpenGL frame: cmds=${stream.count} draws=${drawCount} drawable=${guestW}x${guestH} `
            + `render=${renderW}x${renderH} scale=${scale.toFixed(3)}`,
        );
        return true;
    }

    /**
     * Re-present the last rendered offscreen to the canvas without re-rendering.
     * Low-fps wglSwapBuffers presenters need this so the swapchain holds the frame
     * between browser composites (single blit, no geometry re-draw).
     */
    repaintLastFrame(): void {
        if (!this.offscreenView || !this.offscreenInitialized || this.offscreenBatchPending) return;
        const device = this.backend.getDevice();
        const queue = this.backend.getQueue();
        const context = this.backend.getContext();
        if (!device || !queue || !context) return;
        const canvas = context.canvas as OffscreenCanvas | undefined;
        const screenW = canvas?.width ?? 0;
        const screenH = canvas?.height ?? 0;
        if (screenW <= 0 || screenH <= 0) return;
        const encoder = device.createCommandEncoder();
        const targetView = context.getCurrentTexture().createView();
        this.blitOffscreenToCanvas(targetView, encoder, screenW, screenH);
        this.compositeStatsOverlay(targetView, encoder);
        queue.submit([encoder.finish()]);
    }

    /**
     * Blit the offscreen render target onto the swapchain.
     *
     * Filtering is LINEAR, as in every other backend's present (glide/d3d9 pass no
     * sampler override). The offscreen is sized by the internal-scale policy, which
     * preserves the guest aspect with one scalar, so it rarely matches the canvas
     * exactly; selecting nearest on "sizes differ" made every fractional fit resample
     * with point sampling, which reads as irregular pixel doubling rather than as the
     * crisp upscale the flag was named for. Pixel-crisp presentation is an aspectMode /
     * integerScale decision in the present pass, not a per-backend sampler choice.
     */
    private blitOffscreenToCanvas(
        targetView: GPUTextureView,
        encoder: GPUCommandEncoder,
        screenW: number,
        screenH: number,
    ): void {
        if (!this.offscreenView) return;
        const srcW = this.presentSourceW > 0 ? this.presentSourceW : screenW;
        const srcH = this.presentSourceH > 0 ? this.presentSourceH : screenH;
        this.backend.drawTexture(
            this.offscreenView,
            targetView,
            encoder,
            true,
            screenW,
            screenH,
            { r: 0, g: 0, b: 0, a: 1 },
            undefined,
            { srcW, srcH, outW: screenW, outH: screenH, toCanvas: true },
        );
    }

    private compositeStatsOverlay(targetView: GPUTextureView, encoder: GPUCommandEncoder): void {
        if (!statsOverlay.isEnabled()) return;
        const statsCanvas = statsOverlay.getCanvas();
        if (!statsCanvas) return;
        if (statsOverlay.isDirty()) {
            this.backend.updateStatsTexture(statsCanvas);
            statsOverlay.clearDirty();
        }
        this.backend.renderStatsOverlay(targetView, encoder);
    }

    private resetCopyTexResources(): void {
        this.copyTexUniformBuffer?.destroy();
        this.copyTexUniformBuffer = null;
        this.copyTexBindGroupLayout = null;
        this.copyTexPipeline = null;
        this.copyTexSamplerLinear = null;
        this.copyTexSamplerNearest = null;
        this.copyTexBindGroup = null;
        this.copyTexBindGroupView = null;
    }

    destroy(): void {
        this.programs?.destroy();
        this.programs = null;
        this.queries?.destroy();
        this.queries = null;
        this.onQueryResults?.(null);
        this.resetCopyTexResources();
        releaseReadbackStaging(this);
        this.textures?.destroy();
        this.textures = null;
        this.blitter?.destroy();
        this.blitter = null;
        this.dropBindGroups();
        this.dropPipelines();

        if (this.whiteTexture) {
            this.whiteTexture.destroy();
            this.whiteTexture = null;
            this.whiteTextureView = null;
        }
        this.defaultSampler = null;

        if (this.vertexBuffer) {
            this.vertexBuffer.destroy();
            this.vertexBuffer = null;
            this.vertexBufferSize = 0;
        }

        if (this.uniformBuffer) {
            this.uniformBuffer.destroy();
            this.uniformBuffer = null;
            this.uniformCapacity = 0;
        }

        if (this.offscreenTexture) {
            this.offscreenTexture.destroy();
            this.offscreenTexture = null;
            this.offscreenView = null;
        }
        if (this.depthTexture) {
            this.depthTexture.destroy();
            this.depthTexture = null;
            this.depthView = null;
        }
        this.offscreenSize = null;
        this.offscreenInitialized = false;
        this.offscreenBatchPending = false;
        this.targetFormat = null;

        this.shaderModule = null;
        this.bindGroupLayout = null;
        this.pipelineLayout = null;
    }

    private ensureStaticResources(device: GPUDevice): void {
        if (!this.bindGroupLayout) {
            this.bindGroupLayout = device.createBindGroupLayout({
                entries: [
                    {
                        binding: 0,
                        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
                        buffer: {
                            type: "uniform",
                            hasDynamicOffset: true,
                            minBindingSize: UNIFORM_BLOCK_SIZE,
                        },
                    },
                    { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
                    { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
                    { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
                    { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
                ],
            });
        }

        if (!this.pipelineLayout && this.bindGroupLayout) {
            this.pipelineLayout = device.createPipelineLayout({
                bindGroupLayouts: [this.bindGroupLayout],
            });
        }

        if (!this.shaderModule) {
            this.shaderModule = device.createShaderModule({ code: this.buildShaderCode() });
        }

        const align = device.limits.minUniformBufferOffsetAlignment || 256;
        this.uniformStride = Math.max(256, align);
    }

    private ensureTargets(device: GPUDevice, width: number, height: number, format: GPUTextureFormat): void {
        const sameSize = this.offscreenSize && this.offscreenSize.width === width && this.offscreenSize.height === height;
        const sameFormat = this.targetFormat === format;
        if (sameSize && sameFormat && this.offscreenTexture && this.depthTexture) {
            return;
        }

        if (this.offscreenTexture) {
            this.offscreenTexture.destroy();
        }
        if (this.depthTexture) {
            this.depthTexture.destroy();
        }

        if (!sameFormat) {
            this.dropPipelines();
            this.dropBindGroups();
        }

        this.targetFormat = format;
        this.offscreenTexture = device.createTexture({
            size: { width, height, depthOrArrayLayers: 1 },
            format,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
        });
        this.offscreenView = this.offscreenTexture.createView();

        this.depthTexture = device.createTexture({
            size: { width, height, depthOrArrayLayers: 1 },
            format: DEPTH_FORMAT,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        });
        this.depthView = this.depthTexture.createView();

        this.offscreenSize = { width, height };
        this.offscreenInitialized = false;
        this.depthStencilInitialized = false;
    }

    /**
     * Read a rectangle of the colour buffer back as RGBA8, GL orientation (row 0 is the
     * BOTTOM row, as glReadPixels defines it).
     *
     * `x/y/width/height` are GUEST drawable pixels and so is the image returned: the
     * internal render scale is ours, and opengl-readback.ts is what keeps it invisible here.
     *
     * The source is the offscreen colour target. A guest read first submits any
     * queued draws without swapping the canvas, so it sees the commands before it.
     *
     * Returns null when there is nothing rendered yet or the rect falls outside it; the
     * caller must then say so rather than leave the guest buffer untouched.
     */
    async readPixels(x: number, y: number, width: number, height: number): Promise<Uint8Array | null> {
        const device = this.backend.getDevice();
        const texture = this.offscreenTexture;
        const size = this.offscreenSize;
        const guestH = this.heightAround(x, y, width, height);
        if (!device || !texture || !size || !guestH || !this.offscreenInitialized) return null;

        const scale = this.renderScale;
        const rect = readbackSourceRect(x, y, width, height, guestH, scale, size.width, size.height);
        let pixels: Uint8Array | null = null;
        await readTextureRegion(device, {
            owner: this, texture, region: rect,
            stillCurrent: () => texture === this.offscreenTexture,
        }, (rows, stride, _rowBytes, _height, format) => {
            pixels = resolveReadback(rows, stride, rect, x, y, width, height, guestH, scale, format.startsWith("bgra"));
            return true;
        });
        return pixels;
    }

    /**
     * The same for depth with stencil, in the values of depth-pixels.ts. With several samples in a pixel it takes the
     * one in the middle: the mean of two depths is the depth of nothing.
     */
    async readDepth(x: number, y: number, width: number, height: number): Promise<Uint8Array | null> {
        const { textures, depthTexture: texture, renderScale: scale } = this, guestH = this.heightAround(x, y, width, height);
        if (!textures || !texture || !guestH || !this.depthStencilInitialized) return null;
        let values: Uint8Array | null = null;
        await readTextureRegion(textures.device, {
            owner: this, texture, region: { x: 0, y: 0, width, height }, stillCurrent: () => texture === this.depthTexture,
            convert: textures.depthTexels.reading({ mipLevel: 0, side: 0 }, [(x + 0.5) * scale, (guestH - y - 0.5) * scale], [scale, -scale], true),
        }, rows => {
            values = rows.slice();
            return true;
        });
        return values;
    }

    /** The height of the window in pixels of the program, 0 when nothing was drawn or the rectangle is not inside. */
    private heightAround(x: number, y: number, width: number, height: number): number {
        const size = this.offscreenSize;
        if (!size || width <= 0 || height <= 0) return 0;
        const guestW = this.offscreenGuestW > 0 ? this.offscreenGuestW : size.width;
        const guestH = this.offscreenGuestH > 0 ? this.offscreenGuestH : size.height;
        return x < 0 || y < 0 || x + width > guestW || y + height > guestH ? 0 : guestH;
    }

    async readTexture(id: number, index: number, part?: ReadbackRect): Promise<Uint8Array | null> {
        return this.textures?.read(id, index, part) ?? null;
    }

    seedColor(rgba: Uint8Array, width: number, height: number): void {
        this.colorSeed = width > 0 && height > 0 && rgba.length === width * height * 4 ? { rgba, width, height } : null;
    }

    private applyColorSeed(queue: GPUQueue, renderW: number, renderH: number): void {
        const seed = this.colorSeed;
        if (!seed) return;
        this.colorSeed = null;
        const texture = this.offscreenTexture;
        if (!texture) return;
        queue.writeTexture(
            { texture },
            colorSeedPixels(seed.rgba, seed.width, seed.height, renderW, renderH, this.targetFormat === "bgra8unorm"),
            { bytesPerRow: renderW * 4 },
            { width: renderW, height: renderH, depthOrArrayLayers: 1 },
        );
        this.offscreenInitialized = true;
    }

    /** Bind groups hold views of the textures they were made with. */
    private dropTextureGroups(): void {
        this.dropBindGroups();
        this.programs?.texturesChanged();
    }

    private countDrawCommands(stream: GLCommandStream): number {
        let count = 0;
        for (let c = 0; c < stream.count; c++) {
            if (stream.i32[c * CMD_I32 + CI_TYPE] === GLDrawCommandType.DRAW) count++;
        }
        return count;
    }

    private estimateVertexBytes(stream: GLCommandStream): number {
        const I = stream.i32;
        let totalVertices = 0;
        for (let c = 0; c < stream.count; c++) {
            const i = c * CMD_I32;
            if (I[i + CI_TYPE] !== GLDrawCommandType.DRAW) continue;
            const mode = I[i + CI_MODE] >>> 0;
            let count = I[i + CI_VERT_COUNT];
            if (mode === GL_LINE_LOOP) count += 1;
            if ((I[i + CI_POLYGON_MODE] >>> 0) === GL_LINE && this.isTriangleLikeMode(mode)) {
                count *= 2;
            }
            totalVertices += count;
        }
        return Math.max(1, totalVertices * VERTEX_BYTE_STRIDE);
    }

    private ensureUniformCapacity(device: GPUDevice, drawCount: number): void {
        const required = Math.max(1, drawCount + 8);
        if (this.uniformBuffer && this.uniformCapacity >= required) {
            return;
        }

        const nextCapacity = this.nextPow2(required);
        const size = nextCapacity * this.uniformStride;

        if (this.uniformBuffer) {
            this.uniformBuffer.destroy();
        }
        this.uniformBuffer = device.createBuffer({
            size,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        this.uniformCapacity = nextCapacity;
        this.dropBindGroups();
    }

    private ensureVertexBufferCapacity(device: GPUDevice, requiredBytes: number): void {
        if (this.vertexBuffer && this.vertexBufferSize >= requiredBytes) return;

        const nextSize = this.nextPow2(Math.max(requiredBytes, 64 * 1024));
        if (this.vertexBuffer) {
            this.vertexBuffer.destroy();
        }
        this.vertexBuffer = device.createBuffer({
            label: "OpenGL vertex upload",
            size: nextSize,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        });
        this.vertexBufferSize = nextSize;
        if (this.memo) this.vertexStaging = new Float32Array(nextSize / 4);
    }

    private allocateUniformSlot(): number {
        if (!this.uniformBuffer || this.uniformCursor >= this.uniformCapacity) {
            return -1;
        }
        const offset = this.uniformCursor * this.uniformStride;
        this.uniformCursor++;
        return offset;
    }

    private reuseOrAllocateUniformSlot(): number {
        if (this.uniformCursor > 0) {
            const last = (this.uniformCursor - 1) * this.uniformStride;
            const bytes = this.uniformBytes;
            let k = 0;
            while (k < bytes.length && this.uniformStaging[last + k] === bytes[k]) k++;
            if (k === bytes.length) return last;
        }
        const offset = this.allocateUniformSlot();
        if (offset >= 0) this.stageUniforms(offset);
        return offset;
    }

    private stageUniforms(offset: number): void {
        if (this.uniformStaging.length < this.uniformCapacity * this.uniformStride) {
            const larger = new Uint8Array(this.uniformCapacity * this.uniformStride);
            larger.set(this.uniformStaging);
            this.uniformStaging = larger;
        }
        this.uniformStaging.set(this.uniformBytes, offset);
    }

    private uploadVertices(vertices: Float32Array, byteLength: number): number {
        if (!this.vertexBuffer) return -1;
        const offset = this.vertexUploadCursor;
        this.vertexUploadCursor += byteLength;
        if (this.vertexUploadCursor > this.vertexBufferSize) return -1;
        if (this.vertexStaging.byteLength < this.vertexBufferSize) this.vertexStaging = new Float32Array(this.vertexBufferSize / 4);
        if (!this.memo || vertices.buffer !== this.vertexStaging.buffer) this.vertexStaging.set(vertices.subarray(0, byteLength / 4), offset / 4);
        return offset;
    }

    /** All draws of a frame are in one submit, so their vertices and uniforms go to the GPU with one write each. */
    private flushDrawData(queue: GPUQueue): void {
        const vertexBytes = Math.min(this.vertexUploadCursor, this.vertexBufferSize), uniformBytes = this.uniformCursor * this.uniformStride;
        if (this.vertexBuffer && vertexBytes) queue.writeBuffer(this.vertexBuffer, 0, this.vertexStaging.buffer, 0, vertexBytes);
        if (this.uniformBuffer && uniformBytes) queue.writeBuffer(this.uniformBuffer, 0, this.uniformStaging.buffer, 0, uniformBytes);
    }

    private prepareDrawData(
        arena: Float32Array,
        vertOffset: number,
        vertCount: number,
        mode: number,
        polygonMode: number,
    ): PreparedDrawData | null {
        const selected = this.selectFlatVertices(arena, vertOffset, vertCount, mode, polygonMode);
        if (!selected || selected.count <= 0) return null;

        const count = selected.count;
        const floatCount = count * VERTEX_FLOAT_STRIDE;
        const staged = this.vertexUploadCursor / 4, fits = this.memo && staged + floatCount <= this.vertexStaging.length;
        if (!fits && this.vertexScratch.length < floatCount) {
            this.vertexScratch = new Float32Array(this.nextPow2(floatCount));
        }
        const out = fits ? this.vertexStaging : this.vertexScratch, start = fits ? staged : 0;

        const src = selected.data;
        let si = selected.first;
        let idx = start;
        for (let i = 0; i < count; i++) {
            out[idx++] = src[si];       // clip.x
            out[idx++] = src[si+1];     // clip.y
            out[idx++] = src[si+2];     // clip.z
            out[idx++] = src[si+3];     // clip.w
            out[idx++] = this.clamp01(src[si+4]); // r
            out[idx++] = this.clamp01(src[si+5]); // g
            out[idx++] = this.clamp01(src[si+6]); // b
            out[idx++] = this.clamp01(src[si+7]); // a
            out[idx++] = src[si+11];    // s0
            out[idx++] = src[si+12];    // t0
            out[idx++] = src[si+13];    // s1
            out[idx++] = src[si+14];    // t1
            out[idx++] = src[si + VERT_FOG_DIST];
            out[idx++] = this.clamp01(src[si + VERT_SECONDARY_COLOR]);
            out[idx++] = this.clamp01(src[si + VERT_SECONDARY_COLOR + 1]);
            out[idx++] = this.clamp01(src[si + VERT_SECONDARY_COLOR + 2]);
            si += VERT_FLOATS;
        }

        return {
            topology: selected.topology,
            vertexCount: count,
            data: out.subarray(start, start + floatCount),
            byteLength: count * VERTEX_BYTE_STRIDE,
        };
    }

    /** Scratch big enough for `floats`, preserving nothing. */
    private expandBuffer(floats: number): Float32Array {
        if (this.expandScratch.length < floats) {
            this.expandScratch = new Float32Array(this.nextPow2(floats));
        }
        return this.expandScratch;
    }

    private selectFlatVertices(
        arena: Float32Array,
        vertOffset: number,
        vertCount: number,
        mode: number,
        polygonMode: number,
    ): SelectedVertices | null {
        if (polygonMode === GL_LINE && this.isTriangleLikeMode(mode)) {
            const triCount = (vertCount / 3) | 0;
            if (triCount <= 0) return null;
            const wireCount = triCount * 6;
            const wire = this.expandBuffer(wireCount * VERT_FLOATS);
            let wi = 0;
            for (let i = 0; i + 2 < vertCount; i += 3) {
                const a = vertOffset + i * VERT_FLOATS;
                const b = a + VERT_FLOATS;
                const c = b + VERT_FLOATS;
                wi = this.copyVertTo(arena, a, wire, wi);
                wi = this.copyVertTo(arena, b, wire, wi);
                wi = this.copyVertTo(arena, b, wire, wi);
                wi = this.copyVertTo(arena, c, wire, wi);
                wi = this.copyVertTo(arena, c, wire, wi);
                wi = this.copyVertTo(arena, a, wire, wi);
            }
            return { data: wire, first: 0, count: wireCount, topology: "line-list" };
        }

        if (polygonMode === GL_POINT && this.isTriangleLikeMode(mode)) {
            return { data: arena, first: vertOffset, count: vertCount, topology: "point-list" };
        }

        switch (mode) {
            case GL_POINTS:
                return { data: arena, first: vertOffset, count: vertCount, topology: "point-list" };
            case GL_LINES:
                return { data: arena, first: vertOffset, count: vertCount, topology: "line-list" };
            case GL_LINE_STRIP:
                return { data: arena, first: vertOffset, count: vertCount, topology: "line-strip" };
            case GL_LINE_LOOP: {
                if (vertCount < 2) return null;
                // Append the first vertex to close the loop.
                const floats = (vertCount + 1) * VERT_FLOATS;
                const looped = this.expandBuffer(floats);
                for (let k = 0; k < vertCount * VERT_FLOATS; k++) looped[k] = arena[vertOffset + k];
                this.copyVertTo(arena, vertOffset, looped, vertCount * VERT_FLOATS);
                return { data: looped, first: 0, count: vertCount + 1, topology: "line-strip" };
            }
            default:
                return { data: arena, first: vertOffset, count: vertCount, topology: "triangle-list" };
        }
    }

    /** Copy one VERT_FLOATS vertex; returns the advanced destination index. */
    private copyVertTo(src: Float32Array, s: number, dst: Float32Array, d: number): number {
        for (let k = 0; k < VERT_FLOATS; k++) dst[d + k] = src[s + k];
        return d + VERT_FLOATS;
    }

    private isTriangleLikeMode(mode: number): boolean {
        return mode !== GL_POINTS &&
            mode !== GL_LINES &&
            mode !== GL_LINE_STRIP &&
            mode !== GL_LINE_LOOP;
    }

    private ensureCopyTexResources(device: GPUDevice): void {
        if (!this.copyTexBindGroupLayout) {
            this.copyTexBindGroupLayout = device.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 32 } },
                    { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
                    { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
                ],
            });
        }
        if (!this.copyTexPipeline) {
            const module = device.createShaderModule({
                code: `
struct CopyTexUniforms { uvRect: vec4<f32>, mode: u32 };
@group(0) @binding(0) var<uniform> u: CopyTexUniforms;
@group(0) @binding(1) var srcTex: texture_2d<f32>;
@group(0) @binding(2) var srcSampler: sampler;
struct VsOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };
@vertex fn vs(@builtin(vertex_index) vid: u32) -> VsOut {
    let x = f32(vid & 1u) * 2.0 - 1.0;
    let y = 1.0 - f32(vid >> 1u) * 2.0;
    let uCoord = select(u.uvRect.x, u.uvRect.z, (vid & 1u) != 0u);
    let vCoord = select(u.uvRect.y, u.uvRect.w, (vid >> 1u) != 0u);
    var out: VsOut;
    out.pos = vec4<f32>(x, y, 0.0, 1.0);
    out.uv = vec2<f32>(uCoord, vCoord);
    return out;
}
@fragment fn fs(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
    let c = textureSample(srcTex, srcSampler, uv);
    switch u.mode {
        case 1u: { return vec4<f32>(c.r, c.g, c.b, 1.0); }
        case 2u: { return vec4<f32>(0.0, 0.0, 0.0, c.a); }
        case 3u: { return vec4<f32>(c.r, c.r, c.r, 1.0); }
        case 4u: { return vec4<f32>(c.r, c.r, c.r, c.a); }
        case 5u: { return vec4<f32>(c.r, c.r, c.r, c.r); }
        case 6u: { return vec4<f32>(c.r, 0.0, 0.0, 1.0); }
        case 7u: { return vec4<f32>(c.r, c.g, 0.0, 1.0); }
        default: { return c; }
    }
}`,
            });
            this.copyTexPipeline = device.createRenderPipeline({
                layout: device.createPipelineLayout({ bindGroupLayouts: [this.copyTexBindGroupLayout] }),
                vertex: { module, entryPoint: "vs" },
                fragment: { module, entryPoint: "fs", targets: [{ format: "rgba8unorm" }] },
                primitive: { topology: "triangle-strip", cullMode: "none" },
            });
        }
        if (!this.copyTexSamplerLinear) {
            this.copyTexSamplerLinear = device.createSampler({ magFilter: "linear", minFilter: "linear" });
        }
        if (!this.copyTexSamplerNearest) {
            this.copyTexSamplerNearest = device.createSampler({ magFilter: "nearest", minFilter: "nearest" });
        }
        if (!this.copyTexUniformBuffer) {
            this.copyTexUniformBuffer = device.createBuffer({
                size: this.copyTexUniformStaging.byteLength,
                usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
            });
            this.copyTexBindGroup = null;
        }
    }

    private flushCopyTexUniforms(queue: GPUQueue): void {
        const used = Math.min(this.copyTexUniformCursor, this.copyTexUniformBuffer?.size ?? 0);
        if (used <= 0 || !this.copyTexUniformBuffer) return;
        queue.writeBuffer(this.copyTexUniformBuffer, 0, this.copyTexUniformStaging.buffer, this.copyTexUniformStaging.byteOffset, used);
    }

    private encodeCopyTexImage(
        device: GPUDevice,
        queue: GPUQueue,
        textures: TextureStore,
        open: () => GPUCommandEncoder,
        I: Int32Array,
        i: number,
        window: PassTarget,
    ): void {
        const flags = I[i + CI_COPY_TEX_FLAGS], replacing = (flags & COPY_REPLACING) !== 0;
        const internalFormat = I[i + CI_COPY_TEX_FORMAT] >>> 0;
        const x = I[i + CI_COPY_TEX_X] | 0;
        const y = I[i + CI_COPY_TEX_Y] | 0;
        const width = I[i + CI_COPY_TEX_W] | 0;
        const height = I[i + CI_COPY_TEX_H] | 0;
        const dstX = I[i + CI_COPY_TEX_DST_X] | 0;
        const dstY = I[i + CI_COPY_TEX_DST_Y] | 0;
        const image = textures.target(I[i + CI_COPY_TEX_ID], I[i + CI_COPY_TEX_IMAGE], replacing, open);
        if (!image) return;
        const fromImage = (flags & COPY_FROM_IMAGE) !== 0;
        const source = fromImage ? textures.source(I[i + CI_COPY_TEX_SOURCE_ID], I[i + CI_COPY_TEX_SOURCE_IMAGE], open)
            : window.hasColor ? { view: window.colors[0]!, width: window.guestW, height: window.guestH } : null;
        const left = Math.max(x, 0);
        const bottom = Math.max(y, 0);
        const clippedW = Math.min(x + width, source?.width ?? 0) - left;
        const clippedH = Math.min(y + height, source?.height ?? 0) - bottom;
        const format = baseInternalFormat(internalFormat);
        if (!replacing && (!source || clippedW <= 0 || clippedH <= 0)) return;

        const pass = open().beginRenderPass({
            colorAttachments: [{
                view: image.view,
                ...(image.depth && { depthSlice: I[i + CI_COPY_TEX_DST_Z] }),
                loadOp: replacing ? "clear" : "load",
                clearValue: { r: 0, g: 0, b: 0, a: internalFormatHasAlpha(internalFormat) ? 0 : 1 },
                storeOp: "store",
            }],
        });
        if (source && clippedW > 0 && clippedH > 0) {
            this.ensureCopyTexResources(device);
            const offset = this.copyTexUniformCursor;
            this.copyTexUniformCursor += 256;
            if (this.copyTexUniformCursor > this.copyTexUniformStaging.byteLength) {
                const grown = new Uint8Array(this.copyTexUniformStaging.byteLength * 2);
                grown.set(this.copyTexUniformStaging);
                this.copyTexUniformStaging = grown;
                this.flushCopyTexUniforms(queue);
                this.copyTexUniformBuffer = device.createBuffer({
                    size: this.copyTexUniformStaging.byteLength,
                    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
                });
                this.copyTexBindGroup = null;
            }
            const f32 = new Float32Array(this.copyTexUniformStaging.buffer, this.copyTexUniformStaging.byteOffset + offset, 8);
            const u32 = new Uint32Array(this.copyTexUniformStaging.buffer, this.copyTexUniformStaging.byteOffset + offset, 8);
            const row = (up: number): number => (fromImage ? up : source.height - up) / source.height;
            f32[0] = left / source.width;
            f32[1] = row(bottom);
            f32[2] = (left + clippedW) / source.width;
            f32[3] = row(bottom + clippedH);
            u32[4] = format;

            const useNearest = fromImage || window.scale === 1;
            if (!this.copyTexBindGroup || this.copyTexBindGroupView !== source.view || this.copyTexBindGroupNearest !== useNearest) {
                this.copyTexBindGroup = device.createBindGroup({
                    layout: this.copyTexBindGroupLayout!,
                    entries: [
                        { binding: 0, resource: { buffer: this.copyTexUniformBuffer!, offset: 0, size: 32 } },
                        { binding: 1, resource: source.view },
                        { binding: 2, resource: useNearest ? this.copyTexSamplerNearest! : this.copyTexSamplerLinear! },
                    ],
                });
                this.copyTexBindGroupView = source.view;
                this.copyTexBindGroupNearest = useNearest;
            }
            const vx = (replacing ? 0 : dstX) + (left - x);
            const vy = (replacing ? 0 : dstY) + (bottom - y);
            pass.setPipeline(this.copyTexPipeline!);
            pass.setBindGroup(0, this.copyTexBindGroup, [offset]);
            pass.setViewport(vx, vy, clippedW, clippedH, 0, 1);
            pass.setScissorRect(vx, vy, clippedW, clippedH);
            pass.draw(4);
        }
        pass.end();
    }

    /** A COPY_TEX_IMAGE record for depth values, and stencil values if the image has them. */
    private encodeCopyDepth(device: GPUDevice, textures: TextureStore, passes: OpenGLPasses, I: Int32Array, i: number, window: PassTarget): void {
        const flags = I[i + CI_COPY_TEX_FLAGS], replacing = (flags & COPY_REPLACING) !== 0, id = I[i + CI_COPY_TEX_ID], index = I[i + CI_COPY_TEX_IMAGE];
        const image = textures.target(id, index, replacing, passes.open);
        if (!image) return;
        let source: BlitSource | null;
        if (flags & COPY_FROM_IMAGE) {
            const sourceId = I[i + CI_COPY_TEX_SOURCE_ID], sourceIndex = I[i + CI_COPY_TEX_SOURCE_IMAGE], from = textures.source(sourceId, sourceIndex, passes.open);
            source = from && { ...from, scale: 1, bottomUp: true, mustCopy: sourceId === id && sourceIndex === index };
        } else {
            passes.fill(window);
            source = this.windowSource(window, BlitPart.DEPTH, true);
        }
        const blit = this.depthCopy, x = I[i + CI_COPY_TEX_X], y = I[i + CI_COPY_TEX_Y], width = I[i + CI_COPY_TEX_W], height = I[i + CI_COPY_TEX_H];
        const toX = replacing ? 0 : I[i + CI_COPY_TEX_DST_X], toY = replacing ? 0 : I[i + CI_COPY_TEX_DST_Y];
        blit[CI_BLIT_MASK] = GL_DEPTH_BUFFER_BIT | (depthStencilOf(I[i + CI_COPY_TEX_FORMAT]) & STENCIL ? GL_STENCIL_BUFFER_BIT : 0);
        blit.set([x, y, x + width, y + height], CI_BLIT_FROM);
        blit.set([toX, toY, toX + width, toY + height], CI_BLIT_TO);
        const target: PassTarget = {
            colors: [], outputSet: 0, depthStencil: image.view, format: "rgba8unorm", components: 0, guestW: image.width, guestH: image.height, scale: 1, renderW: image.width, renderH: image.height,
            bottomUp: true, samples: 0, images: [id, index], hasColor: true, hasDepthStencil: !replacing,
        };
        const own = new OpenGLPasses(passes.open(), target, () => {});
        this.blitter ??= new OpenGLBlitter(device);
        this.blitter.blit(own, target, blit, 0, () => source);
        own.fill(target);
        own.end();
    }

    /** The images of a TARGET record. Null when one of them is not there: then nothing can be drawn. */
    private imageTarget(textures: TextureStore, open: () => GPUCommandEncoder, I: Int32Array, i: number): PassTarget | null {
        const images: number[] = [], colors: (GPUTextureView | null)[] = [], depthId = I[i + CI_TARGET_DEPTH_ID];
        const imageOf = (id: number, index: number): StoredImage | null => {
            images.push(id, index);
            return textures.target(id, index, false, open);
        };
        let samples = 0, outputSet = 0;
        for (let k = 0, at = i + CI_TARGET_OUTPUTS; k < I[i + CI_TARGET_OUTPUT_COUNT]; k++, at += 2) {
            if (!I[at]) {
                colors.push(null);
                continue;
            }
            const image = imageOf(I[at], I[at + 1]);
            if (!image) return null;
            colors.push(image.view);
            outputSet |= 1 << k;
            samples = image.samples;
        }
        const depthStencil = depthId ? imageOf(depthId, I[i + CI_TARGET_DEPTH_IMAGE]) : null;
        if (depthId && !depthStencil) return null;
        if (depthStencil) samples = depthStencil.samples;
        const guestW = I[i + CI_TARGET_WIDTH], guestH = I[i + CI_TARGET_HEIGHT];
        return {
            colors, outputSet, depthStencil: depthStencil?.view ?? null, format: "rgba8unorm", components: I[i + CI_TARGET_COMPONENTS], guestW, guestH, scale: 1, renderW: guestW, renderH: guestH,
            bottomUp: true, samples, images, hasColor: true, hasDepthStencil: true,
        };
    }

    /** The image that a BLIT record reads. */
    private blitSource(
        textures: TextureStore, open: () => GPUCommandEncoder, I: Int32Array, i: number, part: BlitPart, target: PassTarget, window: PassTarget,
    ): BlitSource | null {
        const isColor = part === BlitPart.COLOR;
        if (I[i + CI_BLIT_FLAGS] & BLIT_FROM_WINDOW) return this.windowSource(window, part, target === window);
        const id = I[i + (isColor ? CI_BLIT_COLOR_ID : CI_BLIT_DEPTH_ID)], index = I[i + (isColor ? CI_BLIT_COLOR_IMAGE : CI_BLIT_DEPTH_IMAGE)];
        const image = textures.source(id, index, open);
        return image && { ...image, scale: 1, bottomUp: true, mustCopy: writesTo(target, id, index, index + 1) };
    }

    private windowSource({ guestW: width, guestH: height, scale }: PassTarget, part: BlitPart, isTarget: boolean): BlitSource {
        const isColor = part === BlitPart.COLOR;
        return {
            texture: (isColor ? this.offscreenTexture : this.depthTexture)!, mipLevel: 0, side: 0, width, height, scale, samples: 0, bottomUp: false, mustCopy: !isColor || isTarget,
        };
    }

    private getWhiteTextureView(device: GPUDevice, queue: GPUQueue): GPUTextureView | null {
        if (this.whiteTextureView) return this.whiteTextureView;
        this.whiteTexture = device.createTexture({
            size: { width: 1, height: 1, depthOrArrayLayers: 1 },
            format: "rgba8unorm",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        queue.writeTexture(
            { texture: this.whiteTexture },
            new Uint8Array([255, 255, 255, 255]),
            { bytesPerRow: 4 },
            { width: 1, height: 1, depthOrArrayLayers: 1 },
        );
        this.whiteTextureView = this.whiteTexture.createView();
        return this.whiteTextureView;
    }

    private getDefaultSampler(device: GPUDevice): GPUSampler {
        if (this.defaultSampler) return this.defaultSampler;
        this.defaultSampler = device.createSampler({
            magFilter: "linear",
            minFilter: "linear",
            mipmapFilter: "linear",
            addressModeU: "repeat",
            addressModeV: "repeat",
        });
        return this.defaultSampler;
    }

    private getOrCreateBindGroup(
        device: GPUDevice,
        sampler0: GPUSampler,
        view0: GPUTextureView,
        sampler1: GPUSampler,
        view1: GPUTextureView,
    ): GPUBindGroup {
        if (!this.memo) return this.findBindGroup(device, sampler0, view0, sampler1, view1);
        const last = this.lastBindGroup;
        if (last && last.resources[0] === sampler0 && last.resources[1] === view0 && last.resources[2] === sampler1 && last.resources[3] === view1) return last.group;
        const group = this.findBindGroup(device, sampler0, view0, sampler1, view1);
        this.lastBindGroup = { resources: [sampler0, view0, sampler1, view1], group };
        return group;
    }

    private findBindGroup(
        device: GPUDevice, sampler0: GPUSampler, view0: GPUTextureView, sampler1: GPUSampler, view1: GPUTextureView,
    ): GPUBindGroup {
        const layout = this.bindGroupLayout!;
        const uniformBuffer = this.uniformBuffer!;
        const key = `${this.getWeakId(this.samplerIds, sampler0)}|${this.getWeakId(this.textureViewIds, view0)}|${this.getWeakId(this.samplerIds, sampler1)}|${this.getWeakId(this.textureViewIds, view1)}`;
        const cached = this.bindGroupCache.get(key);
        if (cached) return cached;

        const bindGroup = device.createBindGroup({
            layout,
            entries: [
                { binding: 0, resource: { buffer: uniformBuffer, size: UNIFORM_BLOCK_SIZE } },
                { binding: 1, resource: sampler0 },
                { binding: 2, resource: view0 },
                { binding: 3, resource: sampler1 },
                { binding: 4, resource: view1 },
            ],
        });
        this.bindGroupCache.set(key, bindGroup);
        if (this.bindGroupCache.size > 4096) {
            this.bindGroupCache.clear();
            this.bindGroupCache.set(key, bindGroup);
        }
        return bindGroup;
    }

    private dropBindGroups(): void {
        this.bindGroupCache.clear();
        this.lastBindGroup = null;
    }

    private dropPipelines(): void {
        this.lastPipeline = null;
        this.pipelineCache.clear();
        this.stippledPipelines.clear();
        this.otherModules.clear();
    }

    private getOrCreatePipeline(device: GPUDevice, cfg: OpenGLPipelineConfig, stipple: Int32Array | null, scale: number, height: number | null): GPURenderPipeline {
        const cache = stipple ? this.stippledPipelines : this.pipelineCache;
        const pattern = stipple ? stippleName(stipple, scale, height) : "", key = pipelineConfigKey(cfg) + pattern;
        const cached = cache.get(key);
        if (cached) return cached;
        if (stipple && cache.size >= MAX_STIPPLED_PIPELINES) cache.clear();
        const everyOutput = cfg.outputSet > 1, name = everyOutput ? `every output ${pattern}` : pattern;
        const code = (): string => stipple ? stippledShader(this.buildShaderCode(everyOutput), stipple, scale, height) : this.buildShaderCode(everyOutput);
        const module = name ? this.otherModules.get(name, () => device.createShaderModule({ code: code() })) : this.shaderModule!;

        const cullMode: GPUCullMode =
            !cfg.cullEnabled ? "none"
                : cfg.cullFace === GL_FRONT ? "front"
                    : cfg.cullFace === GL_BACK ? "back"
                        : "none";

        const frontFace: GPUFrontFace = cfg.frontFace === GL_CCW ? "ccw" : "cw";
        const blend: GPUBlendState | undefined = cfg.blended
            ? {
                color: {
                    srcFactor: mapBlendFactor(cfg.blendSrc),
                    dstFactor: mapBlendFactor(cfg.blendDst),
                    operation: "add",
                },
                alpha: {
                    srcFactor: mapBlendFactor(cfg.blendSrc),
                    dstFactor: mapBlendFactor(cfg.blendDst),
                    operation: "add",
                },
            }
            : undefined;

        const depthCompare = cfg.depthTest ? mapCompareFunc(cfg.depthFunc) : "always";
        const stencilCompare = cfg.stencilTest ? mapCompareFunc(cfg.stencilFunc) : "always";
        const stencilFront: GPUStencilFaceState = {
            compare: stencilCompare,
            failOp: cfg.stencilTest ? mapStencilOp(cfg.stencilFail) : "keep",
            depthFailOp: cfg.stencilTest ? mapStencilOp(cfg.stencilZFail) : "keep",
            passOp: cfg.stencilTest ? mapStencilOp(cfg.stencilZPass) : "keep",
        };

        const pipeline = device.createRenderPipeline({
            layout: this.pipelineLayout!,
            vertex: {
                module,
                entryPoint: "vs_main",
                buffers: [{
                    arrayStride: VERTEX_BYTE_STRIDE,
                    attributes: [
                        { shaderLocation: 0, offset: 0, format: "float32x4" },
                        { shaderLocation: 1, offset: 16, format: "float32x4" },
                        { shaderLocation: 2, offset: 32, format: "float32x2" },
                        { shaderLocation: 3, offset: 40, format: "float32x2" },
                        { shaderLocation: 4, offset: 48, format: "float32" },
                        { shaderLocation: 5, offset: 52, format: "float32x3" },
                    ],
                }],
            },
            fragment: {
                module,
                entryPoint: "fs_main",
                targets: Array.from({ length: 32 - Math.clz32(cfg.outputSet) }, (_, output) => cfg.outputSet >>> output & 1 ? {
                    format: cfg.colorFormat, blend: cfg.blended >>> output & 1 ? blend : undefined, writeMask: cfg.colorMasks >>> output * OUTPUT_BITS & 15,
                } : null),
            },
            primitive: {
                topology: cfg.topology,
                frontFace,
                cullMode,
            },
            multisample: multisampleState(cfg.samples, cfg.coverage, (cfg.outputSet & 1) !== 0),
            depthStencil: !cfg.hasDepthStencil ? undefined : {
                format: DEPTH_FORMAT,
                // In OpenGL depth writes happen only when depth test is enabled.
                depthWriteEnabled: cfg.depthTest && cfg.depthWrite,
                depthCompare,
                depthBias: cfg.depthBias ?? 0,
                depthBiasSlopeScale: cfg.depthBiasSlopeScale ?? 0,
                stencilFront,
                stencilBack: stencilFront,
                stencilReadMask: cfg.stencilMask >>> 0,
                stencilWriteMask: cfg.stencilTest ? (cfg.stencilWriteMask >>> 0) : 0,
            },
        });
        cache.set(key, pipeline);
        return pipeline;
    }

    private writeUniforms(
        offset: number,
        { guestW, guestH, bottomUp }: PassTarget,
        I: Int32Array,
        F: Float32Array,
        i: number,
        f: number,
        tex0: DrawTexture | null,
        tex1: DrawTexture | null,
    ): void {
        this.uniformScratchF32.fill(0);
        const flags = I[i + CI_FLAGS];
        const vpW = I[i + CI_VP_W];
        const vpH = I[i + CI_VP_H];

        // 0..16 — use the viewport dimensions that were active when vertices were
        // transformed (in transformVertices), in GUEST pixels — never the canvas, and never
        // the scaled render extent. The vertex shader reverses the viewport transform:
        // ndcX = (pos.x / screen.x) * 2 - 1, so screen.x must match the viewportW used in
        // the JS-side viewport transform.
        this.uniformScratchF32[0] = vpW > 0 ? vpW : guestW;
        this.uniformScratchF32[1] = vpH > 0 ? vpH : guestH;
        this.uniformScratchF32[2] = this.clamp01(F[f + CF_ALPHA_REF]);

        // 16..48 (u32s)
        this.uniformScratchU32[4] = I[i + CI_ALPHA_FUNC] >>> 0;
        this.uniformScratchU32[5] = I[i + CI_TEXENV0] >>> 0;
        this.uniformScratchU32[6] = I[i + CI_TEXENV1] >>> 0;
        this.uniformScratchU32[7] = (flags & DF_ALPHA_TEST) !== 0 ? 1 : 0;
        this.uniformScratchU32[8] = tex0 ? 1 : 0;
        this.uniformScratchU32[9] = tex1 ? 1 : 0;
        this.uniformScratchU32[10] = (flags & DF_FOG) !== 0 ? 1 : 0;
        this.uniformScratchU32[11] = I[i + CI_FOG_MODE] >>> 0;

        // 48..64
        this.uniformScratchF32[12] = Math.max(0, F[f + CF_FOG_DENSITY]);
        this.uniformScratchF32[13] = F[f + CF_FOG_START];
        this.uniformScratchF32[14] = F[f + CF_FOG_END];

        // 64..80 fogColor
        this.uniformScratchF32[16] = this.clamp01(F[f + CF_FOG_R]);
        this.uniformScratchF32[17] = this.clamp01(F[f + CF_FOG_G]);
        this.uniformScratchF32[18] = this.clamp01(F[f + CF_FOG_B]);
        this.uniformScratchF32[19] = this.clamp01(F[f + CF_FOG_A]);

        // 80..84 — reversed glDepthRange (see readDepthRange): the sorted pair goes to
        // setViewport, the mirroring happens here. writeUniforms runs before the
        // setViewport that consumes the same read.
        this.readDepthRange(F, f);
        this.uniformScratchU32[20] = this.depthRangeReversed ? 1 : 0;

        // 84..100 — packed GL_COMBINE words, decoded in the shader by the same layout
        // context.ts encodes them with.
        this.uniformScratchU32[21] = I[i + CI_COMBINE0_RGB] >>> 0;
        this.uniformScratchU32[22] = I[i + CI_COMBINE0_ALPHA] >>> 0;
        this.uniformScratchU32[23] = I[i + CI_COMBINE1_RGB] >>> 0;
        this.uniformScratchU32[24] = I[i + CI_COMBINE1_ALPHA] >>> 0;

        // 100..108 — BaseFormat of each unit's texture with its TEXTURE_FLAG bits (see sampleUnit, applyTexEnv);
        // 12..16 and 60..64 its LOD bias, 144..176 its border
        this.uniformScratchU32[25] = tex0 ? tex0.format << FORMAT_SHIFT | tex0.flags : 0;
        this.uniformScratchU32[26] = tex1 ? tex1.format << FORMAT_SHIFT | tex1.flags : 0;
        this.uniformScratchF32[3] = tex0?.lodBias ?? 0;
        this.uniformScratchF32[15] = tex1?.lodBias ?? 0;
        if (tex0) this.uniformScratchF32.set(tex0.border, 36);
        if (tex1) this.uniformScratchF32.set(tex1.border, 40);

        this.uniformScratchU32[27] = bottomUp ? 1 : 0;

        // 112..144 — GL_TEXTURE_ENV_COLOR per unit
        for (let k = 0; k < 4; k++) {
            this.uniformScratchF32[28 + k] = this.clamp01(F[f + CF_ENV_COLOR0 + k]);
            this.uniformScratchF32[32 + k] = this.clamp01(F[f + CF_ENV_COLOR1 + k]);
        }
        if (!this.memo) this.stageUniforms(offset);
    }

    private stateOf(pass: GPURenderPassEncoder): PassState {
        const state = this.passState!;
        if (state.pass !== pass) {
            state.pass = pass;
            state.pipeline = state.bindGroup = null;
            state.hasVertices = false;
            state.viewport.fill(NaN);
            state.scissor.fill(NaN);
        }
        return state;
    }

    private setScissor(pass: GPURenderPassEncoder, x: number, y: number, w: number, h: number): void {
        if (!this.memo) return pass.setScissorRect(x, y, w, h);
        const { scissor } = this.stateOf(pass);
        if (scissor[0] === x && scissor[1] === y && scissor[2] === w && scissor[3] === h) return;
        scissor[0] = x; scissor[1] = y; scissor[2] = w; scissor[3] = h;
        pass.setScissorRect(x, y, w, h);
    }

    private setViewport(pass: GPURenderPassEncoder, x: number, y: number, w: number, h: number): void {
        if (!this.memo) return pass.setViewport(x, y, w, h, this.depthRangeMin, this.depthRangeMax);
        const { viewport } = this.stateOf(pass), near = this.depthRangeMin, far = this.depthRangeMax;
        if (viewport[0] === x && viewport[1] === y && viewport[2] === w && viewport[3] === h && viewport[4] === near && viewport[5] === far) return;
        viewport[0] = x; viewport[1] = y; viewport[2] = w; viewport[3] = h; viewport[4] = near; viewport[5] = far;
        pass.setViewport(x, y, w, h, near, far);
    }

    private applyScissor(
        pass: GPURenderPassEncoder,
        I: Int32Array,
        i: number,
        flags: number,
        { guestW, guestH, scale, renderW, renderH, bottomUp }: PassTarget,
    ): boolean {
        if ((flags & DF_SCISSOR) === 0) {
            this.setScissor(pass, 0, 0, renderW, renderH);
            return true;
        }

        const r = scissorRect(
            I[i + CI_SCISSOR_X], I[i + CI_SCISSOR_Y], I[i + CI_SCISSOR_W], I[i + CI_SCISSOR_H],
            guestW, guestH, scale, renderW, renderH, bottomUp);
        if (!r) return false;
        this.setScissor(pass, r.x, r.y, r.w, r.h);
        return true;
    }

    /**
     * OpenGL Y-up to WebGPU Y-down, in the guest's own drawable, then scaled into the render target. The
     * shaders work in the GUEST viewport, so the geometry needs no change, only the rectangle.
     */
    private applyViewport(
        pass: GPURenderPassEncoder, I: Int32Array, i: number, { guestW, guestH, scale, renderW, renderH, bottomUp }: PassTarget,
    ): boolean {
        const width = I[i + CI_VP_W] > 0 ? I[i + CI_VP_W] : guestW, height = I[i + CI_VP_H] > 0 ? I[i + CI_VP_H] : guestH;
        const vp = viewportRect(I[i + CI_VP_X], I[i + CI_VP_Y], width, height, guestW, guestH, scale, renderW, renderH, bottomUp);
        if (vp) this.setViewport(pass, vp.x, vp.y, vp.w, vp.h);
        return vp !== null;
    }

    /**
     * glDepthRange(near, far) as WebGPU can express it.
     *
     * GL clamps both to [0,1] and explicitly ALLOWS near > far (a reversed mapping);
     * WebGPU's setViewport rejects minDepth > maxDepth and invalidates the whole command
     * buffer, so the frame is dropped and the canvas shows an unwritten swap image. Hand
     * setViewport the sorted pair and tell the vertex shader to mirror its normalized depth
     * (t → 1-t), which reproduces GL's z_window bit for bit.
     *
     * Results land in depthRangeMin/Max/Reversed — a per-draw call, so no object per draw.
     */
    private readDepthRange(F: Float32Array, f: number): void {
        const rawNear = F[f + CF_DEPTH_RANGE_NEAR];
        const rawFar = F[f + CF_DEPTH_RANGE_FAR];
        const near = this.clamp01(Number.isFinite(rawNear) ? rawNear : 0);
        const far = this.clamp01(Number.isFinite(rawFar) ? rawFar : 1);
        this.depthRangeReversed = near > far;
        this.depthRangeMin = this.depthRangeReversed ? far : near;
        this.depthRangeMax = this.depthRangeReversed ? near : far;
    }

    private getWeakId<T extends object>(map: WeakMap<T, number>, obj: T): number {
        const existing = map.get(obj);
        if (existing !== undefined) return existing;
        const id = this.nextObjectId++;
        map.set(obj, id);
        return id;
    }

    private nextPow2(value: number): number {
        let v = Math.max(1, value | 0);
        v--;
        v |= v >> 1;
        v |= v >> 2;
        v |= v >> 4;
        v |= v >> 8;
        v |= v >> 16;
        return v + 1;
    }

    private clamp01(v: number): number {
        if (v <= 0) return 0;
        if (v >= 1) return 1;
        return v;
    }

    /** The fixed functions make one colour, for the first output or for every one. */
    private buildShaderCode(everyOutput = false): string {
        const outputs = Array.from({ length: MAX_DRAW_BUFFERS }, (_, output) => output);
        return `
struct Uniforms {
    screen: vec2f,          // 0..8
    alphaRef: f32,          // 8..12
    lodBias0: f32,          // 12..16
    alphaFunc: u32,         // 16..20
    texEnv0: u32,           // 20..24
    texEnv1: u32,           // 24..28
    alphaTestEnabled: u32,  // 28..32
    useTex0: u32,           // 32..36
    useTex1: u32,           // 36..40
    fogEnabled: u32,        // 40..44
    fogMode: u32,           // 44..48
    fogDensity: f32,        // 48..52
    fogStart: f32,          // 52..56
    fogEnd: f32,            // 56..60
    lodBias1: f32,          // 60..64
    fogColor: vec4f,        // 64..80
    depthFlip: u32,         // 80..84
    comb0Rgb: u32,          // 84..88
    comb0Alpha: u32,        // 88..92
    comb1Rgb: u32,          // 92..96
    comb1Alpha: u32,        // 96..100
    texFormat0: u32,        // 100..104
    texFormat1: u32,        // 104..108
    bottomUp: u32,          // 108..112
    envColor0: vec4f,       // 112..128
    envColor1: vec4f,       // 128..144
    border0: vec4f,         // 144..160
    border1: vec4f,         // 160..176
};

struct VertexIn {
    @location(0) pos: vec4f,
    @location(1) color: vec4f,
    @location(2) uv0: vec2f,
    @location(3) uv1: vec2f,
    @location(4) fogDist: f32,
    @location(5) secondary: vec3f,
};

struct VertexOut {
    @builtin(position) position: vec4f,
    @location(0) color: vec4f,
    @location(1) uv0: vec2f,
    @location(2) uv1: vec2f,
    @location(3) fogCoord: f32,
    @location(4) secondary: vec3f,
};

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var samp0: sampler;
@group(0) @binding(2) var tex0: texture_2d<f32>;
@group(0) @binding(3) var samp1: sampler;
@group(0) @binding(4) var tex1: texture_2d<f32>;

// ---- ARB/EXT_texture_env_combine ----
//
// The packed word layout is defined in modules/opengl32/context.ts; these decoders are
// the other half of that contract. GL_COMBINE is the reason an engine drops its
// multi-pass lightmap path, so evaluating it as plain MODULATE is not a lost effect —
// it is the wrong image for geometry the engine deliberately stopped drawing twice.

fn combSource(src: u32, texel: vec4f, primary: vec4f, previous: vec4f, konst: vec4f) -> vec4f {
    if (src == ${COMBINER_SRC_CONSTANT}u) { return konst; }
    if (src == ${COMBINER_SRC_PRIMARY}u) { return primary; }
    if (src == ${COMBINER_SRC_PREVIOUS}u) { return previous; }
    return texel;
}

fn combOperandRgb(op: u32, v: vec4f) -> vec3f {
    if (op == ${COMBINER_OP_ONE_MINUS_SRC_COLOR}u) { return vec3f(1.0) - v.rgb; }
    if (op == ${COMBINER_OP_SRC_ALPHA}u) { return vec3f(v.a); }
    if (op == ${COMBINER_OP_ONE_MINUS_SRC_ALPHA}u) { return vec3f(1.0 - v.a); }
    return v.rgb;
}

// Alpha arguments accept only SRC_ALPHA / ONE_MINUS_SRC_ALPHA.
fn combOperandAlpha(op: u32, v: vec4f) -> f32 {
    if (op == ${COMBINER_OP_ONE_MINUS_SRC_ALPHA}u) { return 1.0 - v.a; }
    return v.a;
}

fn combArg(word: u32, index: u32, texel: vec4f, primary: vec4f, previous: vec4f, konst: vec4f) -> vec4f {
    let shift = 4u + index * 4u;
    let src = (word >> shift) & 3u;
    return combSource(src, texel, primary, previous, konst);
}

fn combOpBits(word: u32, index: u32) -> u32 {
    return (word >> (6u + index * 4u)) & 3u;
}

fn combineRgb(word: u32, texel: vec4f, primary: vec4f, previous: vec4f, konst: vec4f) -> vec3f {
    let fn_ = word & 15u;
    let a0 = combOperandRgb(combOpBits(word, 0u), combArg(word, 0u, texel, primary, previous, konst));
    let a1 = combOperandRgb(combOpBits(word, 1u), combArg(word, 1u, texel, primary, previous, konst));
    let a2 = combOperandRgb(combOpBits(word, 2u), combArg(word, 2u, texel, primary, previous, konst));
    var rgb: vec3f;
    if (fn_ == ${COMBINER_FN_REPLACE}u) { rgb = a0; }
    else if (fn_ == ${COMBINER_FN_ADD}u) { rgb = a0 + a1; }
    else if (fn_ == ${COMBINER_FN_ADD_SIGNED}u) { rgb = a0 + a1 - vec3f(0.5); }
    else if (fn_ == ${COMBINER_FN_INTERPOLATE}u) { rgb = a0 * a2 + a1 * (vec3f(1.0) - a2); }
    else if (fn_ == ${COMBINER_FN_SUBTRACT}u) { rgb = a0 - a1; }
    else if (fn_ == ${COMBINER_FN_DOT3_RGB}u || fn_ == ${COMBINER_FN_DOT3_RGBA}u) {
        rgb = vec3f(4.0 * dot(a0 - vec3f(0.5), a1 - vec3f(0.5)));
    }
    else { rgb = a0 * a1; }   // ${COMBINER_FN_MODULATE}
    let scale = f32(1u << ((word >> 16u) & 3u));
    return clamp(rgb * scale, vec3f(0.0), vec3f(1.0));
}

fn combineAlpha(word: u32, rgbWord: u32, texel: vec4f, primary: vec4f, previous: vec4f, konst: vec4f) -> f32 {
    // DOT3_RGBA replaces alpha with the same dot product, ignoring the alpha combiner.
    if ((rgbWord & 15u) == ${COMBINER_FN_DOT3_RGBA}u) {
        return combineRgb(rgbWord, texel, primary, previous, konst).r;
    }
    let fn_ = word & 15u;
    let a0 = combOperandAlpha(combOpBits(word, 0u), combArg(word, 0u, texel, primary, previous, konst));
    let a1 = combOperandAlpha(combOpBits(word, 1u), combArg(word, 1u, texel, primary, previous, konst));
    let a2 = combOperandAlpha(combOpBits(word, 2u), combArg(word, 2u, texel, primary, previous, konst));
    var a: f32;
    if (fn_ == ${COMBINER_FN_REPLACE}u) { a = a0; }
    else if (fn_ == ${COMBINER_FN_ADD}u) { a = a0 + a1; }
    else if (fn_ == ${COMBINER_FN_ADD_SIGNED}u) { a = a0 + a1 - 0.5; }
    else if (fn_ == ${COMBINER_FN_INTERPOLATE}u) { a = a0 * a2 + a1 * (1.0 - a2); }
    else if (fn_ == ${COMBINER_FN_SUBTRACT}u) { a = a0 - a1; }
    else { a = a0 * a1; }
    let scale = f32(1u << ((word >> 16u) & 3u));
    return clamp(a * scale, 0.0, 1.0);
}

${SWIZZLE_FUNCTION}
${borderFunction(2)}

fn sampleUnit(t: texture_2d<f32>, s: sampler, uv: vec2f, lodBias: f32, border: vec4f, sampling: u32) -> vec4f {
    var c = textureSampleBias(t, s, uv, lodBias);
    if ((sampling & ${BORDER_FLAGS}u) != 0u) {
        let size = vec2f(textureDimensions(t));
        c = mix(border, c, bsInside2(uv, size, fwidth(uv) * size, sampling));
    }
    if ((sampling & ${TEXTURE_FLAG.swizzle}u) == 0u) { return c; }
    return bsSwizzle(c, sampling);
}

// Texels are stored in the COMBINE-source convention (ALPHA → rgb 0, RGB/LUMINANCE → a 1).
// The classic functions instead pass the fragment's own colour/alpha through for a
// component the base format lacks (GL 1.3 tables 3.21–3.22), so they need the format,
// which GL_TEXTURE_SWIZZLE_* does not change.
fn applyTexEnv(
    mode: u32, incoming: vec4f, texel: vec4f,
    primary: vec4f, combRgb: u32, combAlpha: u32, konst: vec4f, sampling: u32,
) -> vec4f {
    if (mode == ${GL_COMBINE}u) {
        return vec4f(
            combineRgb(combRgb, texel, primary, incoming, konst),
            combineAlpha(combAlpha, combRgb, texel, primary, incoming, konst),
        );
    }
    let format = sampling >> ${FORMAT_SHIFT}u;
    let hasRgb = format != ${BaseFormat.ALPHA}u;
    let hasAlpha = format == ${BaseFormat.RGBA}u || format == ${BaseFormat.ALPHA}u
        || format == ${BaseFormat.LUMINANCE_ALPHA}u || format == ${BaseFormat.INTENSITY}u;
    if (mode == ${GL_DECAL}u) {
        return vec4f(mix(incoming.rgb, texel.rgb, select(1.0, texel.a, hasAlpha)), incoming.a);
    }
    if (mode == ${GL_REPLACE}u) {
        return vec4f(select(incoming.rgb, texel.rgb, hasRgb), select(incoming.a, texel.a, hasAlpha));
    }
    if (mode == ${GL_ADD}u) {
        let a = select(select(incoming.a, incoming.a * texel.a, hasAlpha),
                       min(incoming.a + texel.a, 1.0), format == ${BaseFormat.INTENSITY}u);
        return vec4f(select(incoming.rgb, min(incoming.rgb + texel.rgb, vec3f(1.0)), hasRgb), a);
    }
    if (mode == ${GL_BLEND}u) {
        let a = select(select(incoming.a, incoming.a * texel.a, hasAlpha),
                       mix(incoming.a, konst.a, texel.a), format == ${BaseFormat.INTENSITY}u);
        return vec4f(select(incoming.rgb, mix(incoming.rgb, konst.rgb, texel.rgb), hasRgb), a);
    }
    // GL_MODULATE / default
    return vec4f(select(incoming.rgb, incoming.rgb * texel.rgb, hasRgb),
                 select(incoming.a, incoming.a * texel.a, hasAlpha));
}

fn alphaTestPass(alpha: f32, refValue: f32, func: u32) -> bool {
    if (func == ${GL_NEVER}u) { return false; }
    if (func == ${GL_LESS}u) { return alpha < refValue; }
    if (func == ${GL_EQUAL}u) { return alpha == refValue; }
    if (func == ${GL_LEQUAL}u) { return alpha <= refValue; }
    if (func == ${GL_GREATER}u) { return alpha > refValue; }
    if (func == ${GL_NOTEQUAL}u) { return alpha != refValue; }
    if (func == ${GL_GEQUAL}u) { return alpha >= refValue; }
    return true; // GL_ALWAYS / default
}

fn computeFogFactor(mode: u32, density: f32, start: f32, end: f32, coord: f32) -> f32 {
    if (mode == ${GL_EXP}u) {
        return clamp(exp(-density * coord), 0.0, 1.0);
    }
    if (mode == ${GL_EXP2}u) {
        let d = density * coord;
        return clamp(exp(-(d * d)), 0.0, 1.0);
    }
    if (mode == ${GL_LINEAR}u) {
        let range = end - start;
        if (range == 0.0) { return select(0.0, 1.0, coord <= start); }
        return clamp((end - coord) / range, 0.0, 1.0);
    }
    return 1.0;
}

@vertex
fn vs_main(input: VertexIn) -> VertexOut {
    var out: VertexOut;
    // Pass clip-space coordinates — GPU handles perspective divide, clipping,
    // and viewport transform. Remap Z from OpenGL [-w,w] to WebGPU [0,w]; depthFlip
    // mirrors it for a reversed glDepthRange, whose sorted pair the viewport carries.
    let zHalf = input.pos.z * 0.5 + input.pos.w * 0.5;
    let zOut = select(zHalf, input.pos.w - zHalf, uniforms.depthFlip != 0u);
    out.position = vec4f(input.pos.x, select(input.pos.y, -input.pos.y, uniforms.bottomUp != 0u), zOut, input.pos.w);
    out.color = input.color;
    out.uv0 = input.uv0;
    out.uv1 = input.uv1;
    out.fogCoord = input.fogDist;
    out.secondary = input.secondary;
    return out;
}

${everyOutput ? `struct Colors { ${outputs.map(output => `@location(${output}) color${output}: vec4f`).join(", ")} }` : ""}
@fragment
fn fs_main(input: VertexOut) -> ${everyOutput ? "Colors" : "@location(0) vec4f"} {
    var color = input.color;

    // GL_PRIMARY_COLOR is the fragment's interpolated colour for EVERY unit; GL_PREVIOUS
    // is the running result, which at unit 0 is the same thing.
    let primary = input.color;
    if (uniforms.useTex0 != 0u) {
        let t0 = sampleUnit(tex0, samp0, input.uv0, uniforms.lodBias0, uniforms.border0, uniforms.texFormat0);
        color = applyTexEnv(uniforms.texEnv0, color, t0, primary,
                            uniforms.comb0Rgb, uniforms.comb0Alpha, uniforms.envColor0, uniforms.texFormat0);
    }
    if (uniforms.useTex1 != 0u) {
        let t1 = sampleUnit(tex1, samp1, input.uv1, uniforms.lodBias1, uniforms.border1, uniforms.texFormat1);
        color = applyTexEnv(uniforms.texEnv1, color, t1, primary,
                            uniforms.comb1Rgb, uniforms.comb1Alpha, uniforms.envColor1, uniforms.texFormat1);
    }

    // Separate specular bypasses every texture unit, then participates in fog.
    // Its RGB must not alter the diffuse/texture alpha used by the alpha test.
    color = vec4f(clamp(color.rgb + input.secondary, vec3f(0.0), vec3f(1.0)), clamp(color.a, 0.0, 1.0));

    if (uniforms.alphaTestEnabled != 0u && !alphaTestPass(color.a, uniforms.alphaRef, uniforms.alphaFunc)) {
        discard;
    }

    if (uniforms.fogEnabled != 0u) {
        let fogF = computeFogFactor(uniforms.fogMode, uniforms.fogDensity, uniforms.fogStart, uniforms.fogEnd, input.fogCoord);
        color = vec4f(mix(uniforms.fogColor.rgb, color.rgb, fogF), color.a);
    }

    return ${everyOutput ? `Colors(${outputs.map(() => "color").join(", ")})` : "color"};
}
`;
    }
}
