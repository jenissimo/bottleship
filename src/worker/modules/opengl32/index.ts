import { IModule } from "../../core/module";
import { Process } from "../../core/process";
import { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import { createOpenGLContext, OpenGLContext, GLFrameSnapshot, resetOpenGLContext } from "./context";
import { OpenGLPresenter } from "./presenter";
import { OpenGLBackendExecutor } from "../../backends/webgpu/opengl/opengl-backend-executor";
import { buildOpenGLDebugInfo, OpenGLDebugInfo } from "./diagnostics";
import { createStateExports } from "./state";
import { createAttributeStackExports } from "./attribute-stack";
import { createClearExports } from "./clear";
import { createDrawBufferExports } from "./draw-buffers";
import { createKeptStateExports } from "./kept-state";
import { createLightingQueryExports } from "./lighting-queries";
import { createRasterPositionExports } from "./raster-position";
import { createRasterImageExports } from "./raster-images";
import { createRectExports } from "./rects";
import { createFontListExports } from "./font-lists";
import { createBlendStencilExports } from "./blend-stencil";
import { createMatrixExports } from "./matrix";
import { createQueryExports } from "./query";
import { createImmediateExports, registerWriteBufferGLFunctions } from "./immediate";
import { createTextureExports } from "./texture";
import { createTextureGenerationExports } from "./texture-coordinates";
import { createWglExports, createWglState, resetWglState, wglSwapInterval, type WglState } from "./wgl";
import { createListExports } from "./lists";
import { isProxyImage, listRecorder } from "./list-recorder";
import { createArrayExports } from "./arrays";
import { createMultitextureExports } from "./multitexture";
import { createSecondaryAttributeExports } from "./secondary-attributes";
import { createBufferExports } from "./buffers";
import { createVertexArrayExports } from "./vertex-arrays";
import { createProgramExports } from "./programs";
import { createAssemblyExports } from "./assembly-programs";
import { createSyncExports } from "./sync";
import { createFramebufferExports } from "./framebuffers";
import { createBlitExports } from "./blit-framebuffer";
import { createGenerateMipmapExports } from "./generate-mipmap";
import { withPixelBuffers } from "./pixel-buffers";
import { createQueryObjectExports } from "./queries";
import { registerFastDraws } from "./fast-draw";
import { registerWriteBufferGLStateFunctions } from "./wbuf-state";
import { GL_COMPILE } from "./constants";
import { resetImmediateMaterials } from "./lighting";
import { DRIVER_MODULE } from "./capabilities";
import { savestateParticipants, savestatesEnabled } from "../../savestate/participant";
import type { SaveValue } from "../../savestate/value-codec";
import {
    OPENGL32_SCHEMA, captureOpenGL, createRestoreDebt, migrateBakedLists, migrateBorderless, migrateDepthFog, migrateFlatImages, migrateGivenLevels, migrateOneByteOrder, migrateWithoutDepthTextures, migrateSharedGeneration, migrateSharedSides, migrateSingleImages, migrateSingleOutput, migrateSingleSamples, migrateSingleTarget, migrateTwoCoordinateSets,
    migrateUndrawnQuadrics, migrateUnswizzled, migrateWithoutAssembly, migrateWithoutFramebuffers, migrateWithoutObjects, migrateWithoutOffers, migrateWithoutQueries, migrateWithoutStacks, prepareOpenGL, restoreOpenGL, settleRestoreDebt,
    type OpenGLSavedState,
} from "./savestate";

export class OpenGL32 implements IModule {
    name = "opengl32";
    readonly aliases = [DRIVER_MODULE];
    exports: Record<string, ThunkImplementation> = {};
    private context: OpenGLContext | null = null;
    private wgl: WglState = createWglState();
    private restoreDebt = createRestoreDebt();

    registerSavestate(): () => void {
        return savestateParticipants.add({
            id: 'opengl32', version: 30, order: 59, covers: ['opengl32', 'glu32'], schema: OPENGL32_SCHEMA as unknown as SaveValue,
            migrations: {
                4: { schemaHash: 'd6f14fb250731270', migrate: migrateWithoutOffers },
                5: { schemaHash: '2ca1f5508ce65350', migrate: migrateWithoutOffers },
                6: { schemaHash: '7d0494a4dff2a740', migrate: migrateWithoutObjects },
                7: { schemaHash: 'ee465be233d41992', migrate: migrateBakedLists },
                8: { schemaHash: 'db466857e009e4d3', migrate: migrateSharedSides },
                // Only what a state leaves out has changed.
                9: { schemaHash: 'e1272934aea649c6', migrate: migrateSingleImages },
                10: { schemaHash: 'fb415f824edae212', migrate: migrateSingleImages },
                11: { schemaHash: 'f314dee905f5052d', migrate: migrateSingleTarget },
                12: { schemaHash: 'dcdaf96f8bb64f75', migrate: migrateTwoCoordinateSets },
                13: { schemaHash: 'ee5c1c14b12b1fea', migrate: migrateWithoutAssembly },
                14: { schemaHash: '5f77778cdb2ff150', migrate: migrateSharedGeneration },
                15: { schemaHash: '3f8b2421dbe4aca5', migrate: migrateUnswizzled },
                16: { schemaHash: '64f86a7aa1ca84a6', migrate: migrateBorderless },
                17: { schemaHash: 'ca3b8ca069c43ce8', migrate: migrateOneByteOrder },
                18: { schemaHash: 'be8d38a26fc5dd1c', migrate: migrateDepthFog },
                19: { schemaHash: 'e4f6a3cb08afa775', migrate: migrateWithoutStacks },
                // The layout is the same; resumePrimitive knows the vertices of an open primitive by their size.
                20: { schemaHash: '40b764712609abe7', migrate: migrateUndrawnQuadrics },
                21: { schemaHash: '5302a886ea5c90c8', migrate: migrateUndrawnQuadrics },
                22: { schemaHash: '5302a886ea5c90c8', migrate: migrateWithoutFramebuffers },
                23: { schemaHash: 'a8e679f3c083979d', migrate: migrateSingleSamples },
                24: { schemaHash: '7bc07d053f00243f', migrate: migrateSingleOutput },
                25: { schemaHash: 'c79f0c1c492be300', migrate: migrateGivenLevels },
                26: { schemaHash: '11d448b67e5a87c0', migrate: migrateWithoutDepthTextures },
                27: { schemaHash: '136a7a9e275d0d6c', migrate: migrateWithoutQueries },
                28: { schemaHash: '121d3943d2344dd3', migrate: migrateFlatImages },
                29: { schemaHash: '52b11e1caaa20ada', migrate: migrateFlatImages },
            },
            prepare: () => prepareOpenGL(this.context),
            capture: (io) => {
                if (!this.context) throw new Error("opengl32: the module is not initialized");
                return captureOpenGL(this.context, this.wgl, io) as unknown as SaveValue;
            },
            restore: (saved, io) => {
                if (!this.context) throw new Error("opengl32: the module is not initialized");
                restoreOpenGL(this.context, this.wgl, saved as unknown as OpenGLSavedState, io.blob, this.restoreDebt);
                const glu = this.context.process?.getModule?.("glu32") as { dropCachedStrings?: () => void } | undefined;
                glu?.dropCachedStrings?.();
            },
        });
    }

    initialize(process: Process): void {
        if (savestatesEnabled()) this.registerSavestate();
        this.wgl = createWglState();
        this.restoreDebt = createRestoreDebt();
        this.context = createOpenGLContext(process);
        this.context.presenter = new OpenGLPresenter(this.context, () => wglSwapInterval(this.wgl));

        Object.assign(this.exports, createStateExports(this.context));
        Object.assign(this.exports, createAttributeStackExports(this.context));
        Object.assign(this.exports, createKeptStateExports(this.context));
        Object.assign(this.exports, createDrawBufferExports(this.context));
        Object.assign(this.exports, createClearExports(this.context));
        Object.assign(this.exports, createLightingQueryExports(this.context));
        Object.assign(this.exports, createRasterPositionExports(this.context));
        Object.assign(this.exports, createRasterImageExports(this.context));
        Object.assign(this.exports, createFontListExports(this.context));
        Object.assign(this.exports, createBlendStencilExports(this.context));
        Object.assign(this.exports, createMatrixExports(this.context));
        Object.assign(this.exports, createQueryExports(this.context));
        const primitives = createImmediateExports(this.context);
        Object.assign(this.exports, primitives);
        Object.assign(this.exports, createRectExports(this.context, primitives));
        Object.assign(this.exports, createTextureExports(this.context));
        Object.assign(this.exports, createTextureGenerationExports(this.context));
        Object.assign(this.exports, createWglExports(this.context, undefined, this.wgl));
        Object.assign(this.exports, createListExports(this.context));
        Object.assign(this.exports, createArrayExports(this.context));
        Object.assign(this.exports, createMultitextureExports(this.context));
        Object.assign(this.exports, createSecondaryAttributeExports(this.context));
        const objectExports = {
            ...createBufferExports(this.context), ...createVertexArrayExports(this.context), ...createProgramExports(this.context),
            ...createAssemblyExports(this.context), ...createSyncExports(this.context),
            ...createFramebufferExports(this.context), ...createBlitExports(this.context), ...createGenerateMipmapExports(this.context),
            ...createQueryObjectExports(this.context),
        };
        Object.assign(this.exports, objectExports);

        // While glNewList is active, a call goes into the list; only GL_COMPILE keeps it from running too.
        // Of the object calls a list takes only the ones that draw, feed a program or count samples.
        const runsAtOnce = (name: string): boolean => name in objectExports && !/^gl(UseProgram|(Begin|End)Query|Uniform(Matrix)?\d|VertexAttribI?\d|BindProgram|Program(String|Env|Local))/.test(name);
        for (const [name, impl] of Object.entries(this.exports)) {
            const record = runsAtOnce(name) ? null : listRecorder(name, this.exports);
            if (!record) continue;
            this.exports[name] = (sysCtx, mem, args) => {
                const ctx = this.context;
                if (ctx && ctx.compilingList !== null && !ctx.replayingList && !isProxyImage(name, args)) {
                    record(ctx, args);
                    if (ctx.compilingListMode === GL_COMPILE) return 0;
                }
                return impl(sysCtx, mem, args);
            };
        }

        // Around the recorders: a list copies its pixels out of the buffer that is bound while it is compiled.
        Object.assign(this.exports, withPixelBuffers(this.context, this.exports));

        // Register Tier-0 write-buffer stubs for high-frequency immediate-mode functions.
        // Stubs may not exist yet (PE loading is deferred); registerWriteBufferGLFunctions
        // uses the pending-registration mechanism and will be applied at applyPendingRegistrations().
        const runs = registerWriteBufferGLFunctions(process.dispatcher, this.context);

        // State / bind / array-pointer entrypoints drain through the table above, so this
        // must run AFTER the display-list wrapper has replaced every entry.
        // The ring cannot wait for pixels on their way into a buffer; it binds the buffer, and the draws wait.
        registerWriteBufferGLStateFunctions(process.dispatcher, { ...this.exports, glBindBuffer: objectExports.glBindBuffer }, runs);
        registerFastDraws(process.dispatcher, this.exports, this.context);
    }

    setBackend(backend: WebGPUBackend): void {
        if (!this.context) return;
        this.context.backend = backend;
        this.context.executor?.destroy();
        this.context.executor = null;
        settleRestoreDebt(this.context, this.restoreDebt);
    }

    getFrameSnapshot(): GLFrameSnapshot {
        if (!this.context) {
            return { frameId: 0, drawCalls: 0, presents: 0, texUploads: 0, clearCalls: 0, vertexCount: 0 };
        }
        return { ...this.context.frameSnapshot };
    }

    getDebugResourcesInfo(): OpenGLDebugInfo | null {
        if (!this.context) return null;
        return buildOpenGLDebugInfo(this.context);
    }

    getContext(): OpenGLContext | null {
        return this.context;
    }

    reset(): void {
        if (this.context) {
            resetOpenGLContext(this.context);
            resetImmediateMaterials(this.context);
        }
        // The next game gets fresh WGL state: the cached extensions string lived in the old
        // guest memory, and contexts and swap intervals belonged to the old windows.
        resetWglState(this.wgl);
        this.restoreDebt = createRestoreDebt();
    }
}
