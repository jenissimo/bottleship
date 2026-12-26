/**
 * IDirectDrawSurface7::SetLOD names the most detailed level a managed mipmapped texture keeps in
 * video memory, and a draw samples from that level on.
 */

import { expect, test } from "bun:test";
import { DDrawWebGPUExecutor } from "../../src/worker/backends/webgpu/ddraw/ddraw-backend-executor";
import { FfpStagesState } from "../../src/worker/backends/webgpu/ddraw/ffp-stages";
import { DEFAULT_DEBUG_FLAGS } from "../../src/worker/backends/webgpu/ddraw/types";
import { EMPTY_RENDER_STATES, EMPTY_TEX_STATES, createDefaultMaterial } from "../../src/worker/modules/ddraw/d3d/types";
import { D3DTSS_MAXMIPLEVEL } from "../../src/worker/modules/ddraw/d3d/sampler-constants";
import * as C from "../../src/worker/modules/ddraw/constants";
import { createSurfaceLodExports } from "../../src/worker/modules/ddraw/surface-lod";
import { DDrawWorkerCapture } from "../../src/worker/modules/ddraw/worker-capture";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const TEXTUREMANAGE = 0x10, D3DTEXTUREMANAGE = 0x20;
const SURFACE = 0x40000, OUT = 0x2000;
const ARGB = { flags: 0x41, bpp: 32, rMask: 0xff0000, gMask: 0xff00, bMask: 0xff, aMask: 0xff000000 };

/** An 8x8 texture of four levels whose bytes hold the number of their level. */
function texture(extra: object = {}): Any {
    const level = (n: number): Any => ({
        surfaceType: "render_surface", mode: "CPU", width: 8 >> n, height: 8 >> n, pitch: (8 >> n) * 4,
        caps: C.DDSCAPS_TEXTURE | C.DDSCAPS_MIPMAP, caps2: TEXTUREMANAGE, format: ARGB, surfacePtr: 0x4000 + n * 0x400,
        version: 1, lastUploadVersion: 1, gpuDirty: false, everLocked: false, writeGeneration: 0,
    });
    return {
        ...level(0), mipSublevels: [level(1), level(2), level(3)],
        gpuTexture: { format: "rgba8unorm", createView: () => ({}) }, gpuTextureView: {}, gpuTextureFormat: "rgba8unorm",
        gpuMipLevels: 4, ...extra,
    };
}

function calls(state: Any) {
    const mem = new Uint8Array(0x10000);
    const api = createSurfaceLodExports({
        resourceProvider: { getComObjectByAddress: (at: number) => (at === SURFACE ? { getState: () => state } : null) },
    } as never);
    const view = new DataView(mem.buffer);
    return {
        set: (lod: number, at = SURFACE) => api["IDirectDrawSurface7_SetLOD"]!({} as never, mem, [at, lod]) as number,
        get: (out = OUT, at = SURFACE) => {
            view.setUint32(OUT, 0xdead, true);
            return [api["IDirectDrawSurface7_GetLOD"]!({} as never, mem, [at, out]) as number, view.getUint32(OUT, true)];
        },
    };
}

test("SetLOD and GetLOD on a managed texture", () => {
    for (const caps2 of [TEXTUREMANAGE, D3DTEXTUREMANAGE]) {
        const s = calls(texture({ caps2 }));
        expect(s.get()).toEqual([C.DD_OK, 0]);
        expect(s.set(2)).toBe(C.DD_OK);
        expect(s.get()).toEqual([C.DD_OK, 2]);
        expect(s.set(99)).toBe(C.DD_OK);
        expect(s.get()).toEqual([C.DD_OK, 3]);
    }
});

test("a surface nobody manages has no LOD, and GetLOD needs somewhere to write", () => {
    const state = texture({ caps2: undefined });
    const s = calls(state);
    expect(s.set(2)).toBe(C.DDERR_INVALIDOBJECT);
    expect(s.get()).toEqual([C.DDERR_INVALIDOBJECT, 0xdead]);
    expect(s.set(2, 0x1234)).toBe(C.DDERR_INVALIDOBJECT);
    expect(state.lod).toBe(undefined);
    expect(calls(texture()).get(0)).toEqual([C.DDERR_INVALIDPARAMS, 0xdead]);
});

test("a draw's sampler starts at the texture's LOD or the stage's MAXMIPLEVEL, whichever is smaller in size", () => {
    const executor = Object.assign(Object.create(DDrawWebGPUExecutor.prototype), {
        ensureSurfaceGPUResources() {}, prepareStageTexture() {}, isSampledContentOverwritten: () => false,
        shouldTraceLargeTexture: () => false, resolveTexXformFlags() {}, sampleViewFor: () => ({}),
        depthManager: { ensureDepthForTarget: () => false },
        pipelineFactory: { setColorTargetFormat() {}, getOrCreateMegaBatchPipeline: () => ({}) },
        ringBufferManager: { allocateUniformSlot: () => 0, allocateDrawUniforms: () => ({ index: 0 }) },
        ffpStages: new FfpStagesState(), texXformFlagsScratch: new Int32Array(3), safeVpScratchPrepare: {},
        debugFlags: { ...DEFAULT_DEBUG_FLAGS }, defaultMaterial: createDefaultMaterial(), loggedTexCoordQuirks: new Set(),
        prepareResult: { stageViews: new Array(4).fill(null), stageSamplers: Array.from({ length: 4 }, () => ({})) },
        lastDrawDiagnostics: {},
    });
    const states = EMPTY_TEX_STATES.slice();
    for (let stage = 3; stage < 8; stage++) states[stage * 32 + C.D3DTSS_TEXCOORDINDEX] = 0;
    states[C.D3DTSS_COLOROP] = C.D3DTOP_MODULATE;
    states[D3DTSS_MAXMIPLEVEL] = 1;
    const levels = (lod0?: number, lod1?: number): number[] => {
        const target = texture(), first = texture({ lod: lod0 }), second = texture({ lod: lod1 });
        executor.prepareDraw(target, C.D3DFVF_XYZRHW | C.D3DFVF_DIFFUSE | C.D3DFVF_TEX1, C.D3DPT_TRIANGLESTRIP,
            { x: 0, y: 0, width: 8, height: 8, minZ: 0, maxZ: 1 }, first, EMPTY_RENDER_STATES.slice(), states,
            undefined, [null, second], true);
        return executor.prepareResult.stageSamplers.slice(0, 2).map((s: Any) => s.maxMipLevel);
    };
    expect(levels()).toEqual([1, 0]);
    expect(levels(2, 3)).toEqual([2, 3]);
    expect(levels(1, 0)).toEqual([1, 0]);
});

test("a level filled before SetLOD brings it in reaches the GPU, though level 0 did not change", () => {
    const mem = new Uint8Array(0x10000), uploads: Array<[number, number]> = [];
    let epochsClosed = 0;
    const executor = Object.assign(Object.create(DDrawWebGPUExecutor.prototype), {
        device: {}, queue: { writeTexture: (to: Any, data: Uint8Array) => { uploads.push([to.mipLevel, data[0]!]); } },
        debugFlags: {}, renderStats: { texSyncs: 0 }, textureEpochs: new WeakMap(), chainVersions: new WeakMap(), encoderEpoch: 1,
        ensureSurfaceGPUResources() {}, tryAdoptFreshAliasUpload() {}, shouldTraceLargeTexture: () => false,
        beforeQueueWrite() { epochsClosed++; },
    });
    executor.setBytesSource({ isGuestMemory: false, view: () => mem });
    const state = texture();
    const fill = (level: number): void => {
        const { surfacePtr, pitch, height } = state.mipSublevels[level - 1];
        mem.fill(0x10 + level, surfacePtr, surfacePtr + pitch * height);
    };
    fill(2);
    fill(3);
    calls(state).set(2);
    expect(executor.prepareStageTexture(0, state)).toBe(true);
    expect(uploads.splice(0).slice(1)).toEqual([[2, 0x12], [3, 0x13]]);
    expect(epochsClosed).toBe(1);

    // Nothing more to do until the LOD moves again.
    fill(1);
    calls(state).set(2);
    expect(executor.prepareStageTexture(0, state)).toBe(false);
    expect(uploads).toEqual([]);
    calls(state).set(1);
    executor.prepareStageTexture(0, state);
    expect(uploads.splice(0)[0]).toEqual([1, 0x11]);

    // A level that the guest writes later needs neither a new LOD nor a write to level 0.
    fill(2);
    state.mipSublevels[1].version++;
    expect(executor.prepareStageTexture(0, state)).toBe(true);
    expect(uploads.splice(0)[1]).toEqual([2, 0x12]);
    expect(executor.prepareStageTexture(0, state)).toBe(false);
    expect(uploads).toEqual([]);
});

test("a draw recorded for the render worker carries the LOD in its stage states", () => {
    const capture = Object.assign(Object.create(DDrawWorkerCapture.prototype), {
        commands: [], seededTargets: new Set(), sent: 0,
        surface: () => ({ ref: { id: 1, generation: 1 } }), texture: () => ({ id: 2, generation: 1 }),
    });
    const textureStates = EMPTY_TEX_STATES.slice();
    textureStates[D3DTSS_MAXMIPLEVEL] = 3;
    capture.draw(texture({ gpuTexture: undefined }), [texture({ lod: 1 }), texture({ lod: 2 }), texture()],
        new Uint8Array(16), { textureStates });
    const sent = capture.commands[0].textureStates;
    expect([0, 1, 2].map((stage) => sent[stage * 32 + D3DTSS_MAXMIPLEVEL])).toEqual([3, 2, 0]);
});
