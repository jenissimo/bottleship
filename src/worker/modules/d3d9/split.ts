/**
 * Split D3D9 — the D3D9 profile of the split engine (render/split/, plan/d3d9-threaded/P2-PLAN.md).
 *
 * The engine records the front D3D9Device's API surface and replays it on the render twin; this
 * file says what that surface is: the recorded and delegated methods, the fences, the rewrites
 * of guest-pointer arguments into captured bytes, and the getters both roles must agree on.
 * The render worker's side of D3D9 is split-twin-kind.ts; its screen, render/d3d9-render-client.ts.
 */

import type { D3D9Device } from "../../backends/webgpu/d3d9/d3d9-device";
import { LogCategory } from "../../core/logger";
import { beginD3D9SplitReplay, endD3D9SplitReplay } from "./shared-state";
import { d3d9PerfMuteApi } from "./d3d9-perf";
import type { D3D9StateBlockData } from "../../backends/webgpu/d3d9/d3d9-state-block";
import type { SplitReplayStats } from "../../render/split/replay";
import {
    attachSplit, resetSplitStreamForTests, splitAudit, splitFlush, splitRecordTwinCall, splitRecordsFor, splitStats,
    type SplitStats,
} from "../../render/split/stream";
import type {
    SplitArgs, SplitDispatcher, SplitEmit, SplitPostRecord, SplitProfile, SplitRemote, SplitTransform,
} from "../../render/split/types";

/** Frames the guest may run ahead of the render worker (`__d3d9SplitDepth`, default 2). */
function splitPresentDepth(): number {
    const v = (globalThis as { __d3d9SplitDepth?: number }).__d3d9SplitDepth;
    return typeof v === "number" && v >= 1 ? Math.floor(v) : 2;
}

export function d3d9SplitWanted(): boolean {
    // On unless a boot opts out with `false`.
    return (globalThis as { __d3d9Split?: boolean }).__d3d9Split !== false;
}

/** API calls that change device state: recorded, then replayed on the twin. */
const RECORDED = [
    "applyStateBlockData", "beginScene", "beginStateBlock", "captureStateBlockData", "clear",
    "clearTargetRects", "colorFillSurface", "configureD3D9MultisampleType", "createCubeTexture",
    "createIndexBuffer", "createPixelShader", "createTexture",
    "createVertexBuffer", "createVertexDeclaration", "createVertexShader", "drawIndexedPrimitive",
    "drawIndexedPrimitiveUP", "drawPrimitive", "drawPrimitiveUP", "endScene", "endStateBlock",
    "lightEnable", "lockCubeFace", "lockIndexBuffer", "lockTexture", "lockVertexBuffer",
    "markVolumeTextureDirty", "multiplyTransform", "noteRedundantRenderTarget", "noteRtResolve",
    "present", "presentEx", "processVertices", "readBackbufferIntoGuestTexture", "readTextureIntoGuestTexture",
    "recordQueryBegin", "recordQueryEnd", "recordQueryTimestamp", "textureReadbackForLock",
    "registerVolumeTexture", "releaseComBindings", "releaseIndexBuffer",
    "releaseTexture", "releaseVertexBuffer", "releaseVolumeTexture", "reset",
    "resyncPixelShaderShadow", "resyncVertexShaderShadow", "setBackBufferSize", "setClipPlane",
    "setCurrentTexturePalette", "setDebugToggle", "setDepthStencilSurface", "setDepthStencilTexture",
    "setDialogBoxMode", "setDrawScrub", "setFVF", "setIndices", "setLight", "setMaterial",
    "setNPatchMode", "setPaletteEntries", "setPixelShader", "setPixelShaderConstantB",
    "setPixelShaderConstantBFromArray", "setPixelShaderConstantF", "setPixelShaderConstantFFromArray",
    "setPixelShaderConstantI", "setPixelShaderConstantIFromArray", "setPresentationInterval",
    "setRenderState", "setRenderTarget", "setSamplerState", "setScissorRect", "setShaderOutputOverride",
    "setSoftwareVertexProcessing", "setStreamSource", "setStreamSourceFreq", "setSwapEffect",
    "setTexture", "setTextureLevelPixels", "setCubeFacePixels", "setTextureStageState", "setTransform",
    "setVertexDeclaration", "setVertexShader", "setVertexShaderConstantB",
    "setVertexShaderConstantBFromArray", "setVertexShaderConstantF", "setVertexShaderConstantFFromArray",
    "setVertexShaderConstantI", "setVertexShaderConstantIFromArray", "setViewport", "setViewportValues",
    "restoreViewportSnapshot",
    "createVertexShaderFromTokens", "createPixelShaderFromTokens", "setPaletteEntriesFromBytes",
    "writeVertexBufferContents", "writeIndexBufferContents", "seedRenderTargetContents", "seedBackbufferImage",
    "restoreTransform", "restoreDeviceWindow", "restoreRecordingEntries", "restoreShaderBooleanMasks",
    "stretchRect", "unlockCubeFace", "unlockIndexBuffer", "unlockTexture",
    "unlockVertexBuffer",
] as const;

/** Queries whose answer lives on the GPU side: brought current, then asked of the twin. */
const DELEGATED = [
    "captureFrame", "capturePresentedLayer", "readPresentedRgba", "repaintLastFrame", "getCounters",
    "getFrameSnapshot", "getLastPresentDrawCount", "getRtDebug", "getPassDebug", "getFrameLog",
    "getRenderSpace", "getDrawScrub", "getDebugFlags", "getDebugResourcesInfo", "getArenaDrainStats",
    "collectSubsystemPerf", "resetSubsystemPerf", "shaderCensus", "declCensus", "resetDeclCensus",
    "describeFfpShader", "getBackendExecutor", "getTexturesDebugInfo", "readTextureRgba",
    "readRenderTargetRgba", "renderTargetGallery", "getFetchAuditReport", "armFetchAudit",
    // Query results are GPU-side: GetData polls the twin's manager, brought current first.
    "getQueryManager",
] as const;

/** Calls after which the twin must be current (the front's answer or the screen needs it). */
// @transient(constant table, identical in every session)
const FENCES = new Set<string>(["present", "presentEx"]);

/** GPU readbacks: the front asks the twin for the result right after (adoptTwinReadback), so the
 *  call must reach it now — but only when it started one (a Promise): LockRect asks
 *  textureReadbackForLock of every texture and gets null for all but render targets. */
// @transient(constant table, identical in every session)
const READBACK_FENCES = new Set<string>([
    "readTextureIntoGuestTexture", "readBackbufferIntoGuestTexture", "textureReadbackForLock", "stretchRect",
]);

type Args = SplitArgs;
type Transform = SplitTransform<D3D9Device>;

const f32 = (mem: Uint8Array, ptr: number, count: number): Float32Array =>
    new Float32Array(mem.slice(ptr, ptr + count * 4).buffer);
const i32 = (mem: Uint8Array, ptr: number, count: number): Int32Array =>
    new Int32Array(mem.slice(ptr, ptr + count * 4).buffer);

const TRANSFORMS: Record<string, Transform> = {
    unlockVertexBuffer: (front, [vbPtr]) =>
        ["unlockVertexBufferBytes", [vbPtr, front.captureLockedVertexBytes(vbPtr as number)]],
    unlockIndexBuffer: (front, [ibPtr]) =>
        ["unlockIndexBufferBytes", [ibPtr, front.captureLockedIndexBytes(ibPtr as number)]],
    unlockTexture: (front, [texPtr, level, _mem, options]) =>
        ["unlockTextureBytes", [texPtr, level, front.captureLockedTextureBytes(texPtr as number, level as number), options]],
    unlockCubeFace: (front, [cubePtr, face, level]) =>
        ["unlockCubeFaceBytes", [cubePtr, face, level,
            front.captureLockedCubeFaceBytes(cubePtr as number, face as number, level as number)]],
    setViewport: (front, [ptr, mem, captured]) => {
        const values = front.readViewportArg(ptr as number, mem as Uint8Array, captured === true);
        return values ? ["setViewportValues", [values]] : null;
    },
    drawPrimitiveUP: (front, [type, count, ptr, stride, ringSource]) => {
        const bytes = front.captureUpVertexBytes(type as number, count as number, ptr as number,
            stride as number, ringSource as Uint8Array | undefined);
        return ["drawPrimitiveUP", [type, count, 0, stride, bytes ?? new Uint8Array(0)]];
    },
    drawIndexedPrimitiveUP: (front, [type, minV, numV, count, idxPtr, is32, vtxPtr, stride]) => {
        const spans = front.captureIndexedUpBytes(type as number, minV as number, numV as number, count as number,
            idxPtr as number, is32 as boolean, vtxPtr as number, stride as number);
        return spans ? ["drawIndexedPrimitiveUP", [type, minV, numV, count, 0, is32, 0, stride, spans]] : null;
    },
    setVertexShaderConstantF: (_f, [start, ptr, n, mem]) =>
        ["setVertexShaderConstantFFromArray", [start, f32(mem as Uint8Array, ptr as number, (n as number) * 4), null]],
    setPixelShaderConstantF: (_f, [start, ptr, n, mem]) =>
        ["setPixelShaderConstantFFromArray", [start, f32(mem as Uint8Array, ptr as number, (n as number) * 4), null]],
    setVertexShaderConstantI: (_f, [start, ptr, n, mem]) =>
        ["setVertexShaderConstantIFromArray", [start, i32(mem as Uint8Array, ptr as number, (n as number) * 4), null]],
    setPixelShaderConstantI: (_f, [start, ptr, n, mem]) =>
        ["setPixelShaderConstantIFromArray", [start, i32(mem as Uint8Array, ptr as number, (n as number) * 4), null]],
    setVertexShaderConstantB: (_f, [start, ptr, n, mem]) =>
        ["setVertexShaderConstantBFromArray", [start, i32(mem as Uint8Array, ptr as number, n as number), null]],
    setPixelShaderConstantB: (_f, [start, ptr, n, mem]) =>
        ["setPixelShaderConstantBFromArray", [start, i32(mem as Uint8Array, ptr as number, n as number), null]],
    createVertexShader: (front, [ptr, mem]) =>
        ["createVertexShaderFromTokens", [front.captureShaderTokens(ptr as number, mem as Uint8Array)]],
    createPixelShader: (front, [ptr, mem]) =>
        ["createPixelShaderFromTokens", [front.captureShaderTokens(ptr as number, mem as Uint8Array)]],
    setPaletteEntries: (_f, [n, ptr, mem]) =>
        ["setPaletteEntriesFromBytes", [n, (mem as Uint8Array).slice(ptr as number, (ptr as number) + 1024)]],
    reset: (front, [ptr, mem]) => ["resetFromParams", [front.readResetParams(ptr as number, mem as Uint8Array)]],
    // A state block the modules hold is named to the twin by its COM pointer (see
    // splitRegisterStateBlock): the twin has its own copy, captured from its own state.
    applyStateBlockData: (_f, [data]) => blockByPointer("applyStateBlockDataBySbPtr", data),
    captureStateBlockData: (_f, [data]) => blockByPointer("captureStateBlockDataBySbPtr", data),
};

const POST_RECORDS: Record<string, SplitPostRecord<D3D9Device>> = {
    // Software vertex processing runs on the front (it owns the constants the twin may not
    // have yet); the twin takes the destination buffer as written.
    processVertices: (front, args, result, emit) => {
        if (result === 0) emit("twinWriteVertexBufferData", [args[3], front.captureVertexBufferData(args[3] as number)]);
    },
    // A volume's pixels live in guest memory: the registration carries its descriptor, and
    // the twin gets every level's bytes after it (and before a dirty mark).
    registerVolumeTexture: (front, [ptr], result, emit) => {
        const descriptor = front.captureVolumeTextureDescriptor(ptr as number);
        emit("registerVolumeTexture", [ptr, descriptor], result);
        if (result === true && descriptor) emitVolumePixels(front, ptr as number, descriptor, emit);
    },
    markVolumeTextureDirty: (front, args, result, emit) => {
        const descriptor = front.captureVolumeTextureDescriptor(args[0] as number);
        if (descriptor) emitVolumePixels(front, args[0] as number, descriptor, emit);
        emit("markVolumeTextureDirty", args, result);
    },
};

function emitVolumePixels(front: D3D9Device, ptr: number,
    descriptor: NonNullable<ReturnType<D3D9Device["captureVolumeTextureDescriptor"]>>, emit: SplitEmit): void {
    // Keep each record below the payload limit, including the largest supported volume.
    const chunkBytes = 4 * 1024 * 1024;
    for (let level = 0; level < descriptor.levels; level++) {
        const size = descriptor.levelData[level]!.bytes;
        for (let offset = 0; offset < size; offset += chunkBytes) {
            const bytes = front.captureVolumeTextureLevelBytes(ptr, level, offset, Math.min(chunkBytes, size - offset));
            if (!bytes) throw new Error(`volume 0x${ptr.toString(16)} mip ${level} is unreadable`);
            emit("setVolumeTextureLevelBytes", [ptr, level, offset, bytes]);
        }
    }
}

// @transient(split only; capture refuses a split device)
const blockPointers = new WeakMap<object, number>();
function blockByPointer(name: string, data: unknown): [string, Args] | null {
    const sbPtr = typeof data === "object" && data !== null ? blockPointers.get(data) : undefined;
    return sbPtr === undefined ? null : [name, [sbPtr]];
}

/** Recorded calls the twin cannot perform yet: counted and named instead of desynchronizing. */
// @transient(constant table, identical in every session)
const UNSUPPORTED = new Set<string>();

/** Getters both instances answer from their own state; equal after a flush, or the stream
 *  lost or reordered something. */
const AUDITED: Array<[string, unknown[]]> = [
    ["getAllRenderStates", []], ["getAllTextureStageStates", []], ["getAllSamplerStates", []],
    ["getAllTransforms", []], ["getViewport", []], ["getFVF", []], ["getVertexShaderComPtr", []],
    ["getPixelShaderComPtr", []], ["getVertexDeclarationComPtr", []], ["getBoundIndexBufferPtr", []],
    ["getAllVertexShaderConstants", []], ["getAllPixelShaderConstants", []], ["getScissorRect", []],
    ["getSoftwareVertexProcessing", []], ["getNPatchMode", []],
    ...Array.from({ length: 16 }, (_, i) => ["getBoundTexturePtr", [i]] as [string, unknown[]]),
    ...Array.from({ length: 8 }, (_, i) => ["getStreamBinding", [i]] as [string, unknown[]]),
];

export const d3d9SplitProfile: SplitProfile<D3D9Device> = {
    kind: "d3d9",
    logCategory: LogCategory.D3D9,
    recorded: RECORDED,
    delegated: DELEGATED,
    fences: FENCES,
    readbackFences: READBACK_FENCES,
    transforms: TRANSFORMS,
    postRecords: POST_RECORDS,
    unsupported: UNSUPPORTED,
    audited: AUDITED,
    presentDepth: splitPresentDepth,
    twinOptions: (front) => ({
        isExtended: front.isExtended,
        skipCleanLockReadback: front.skipCleanLockReadback,
    }),
    attachRemote: (front, link) => {
        // The per-present questions the screen is asked are the layer's to answer.
        const f = front as unknown as Record<string, unknown>;
        f.repaintLastFrame = () => link.screen.repaintLastFrame();
        f.getLastPresentDrawCount = () => link.screen.getLastPresentDrawCount();
        f.capturePresentedLayer = () => link.screen.capturePresentedLayer();
        f.readPresentedRgba = () => { link.flush(); return link.screen.readPresentedRgba(); };
        // The front's own query manager never submits: query.ts talks to the worker's instead,
        // through the stream (boundaries) and the result table (answers).
        f.getQueryManager = () => null;
        front.splitQueries = link.queryChannel();
    },
    replayBegin: () => { beginD3D9SplitReplay(); d3d9PerfMuteApi(true); },
    replayEnd: () => { d3d9PerfMuteApi(false); endD3D9SplitReplay(); },
};

/** Split a device the modules just created: an in-process twin, or (remote) the render worker's. */
/** False: the stream replays in this worker and `twin` was null; attach again with one. */
export function attachD3D9Split(front: D3D9Device, twin: D3D9Device | null, dispatcher: SplitDispatcher,
    remote: SplitRemote | null): boolean {
    return attachSplit(d3d9SplitProfile, front, twin, dispatcher, remote);
}

/** The COM pointer the modules registered the device under: ring entries name it by pointer. */
export function splitBindDevicePointer(front: D3D9Device, devicePtr: number): void {
    if (splitRecordsFor(front)) splitRecordTwinCall(front, "twinBindDevicePointer", [devicePtr >>> 0]);
}

/** Register a state block the modules built, on the twin side, under its COM pointer. */
export function splitRegisterStateBlock(front: D3D9Device, sbPtr: number, data: D3D9StateBlockData): void {
    if (!splitRecordsFor(front)) return;
    blockPointers.set(data, sbPtr >>> 0);
    splitRecordTwinCall(front, "twinRegisterStateBlock", [sbPtr >>> 0, data.devicePtr >>> 0, data.blockType, data.entries]);
}

export function splitForgetStateBlock(front: D3D9Device, sbPtr: number): void {
    if (splitRecordsFor(front)) splitRecordTwinCall(front, "twinForgetStateBlock", [sbPtr >>> 0]);
}

/** Shader and declaration COM pointers the ring handlers resolve to device handles. */
export function splitRegisterComObject(front: D3D9Device | undefined, kind: "vs" | "ps" | "decl", comPtr: number, handle: number): void {
    if (splitRecordsFor(front)) splitRecordTwinCall(front, "twinRegisterComObject", [kind, comPtr >>> 0, handle >>> 0]);
}

export function splitForgetComObject(front: D3D9Device | undefined, kind: "vs" | "ps" | "decl", comPtr: number): void {
    if (splitRecordsFor(front)) splitRecordTwinCall(front, "twinForgetComObject", [kind, comPtr >>> 0]);
}

export function d3d9SplitStats(reset = false, replay?: SplitReplayStats): (SplitStats & { attached: boolean }) | null {
    return splitStats(reset, replay);
}

export function d3d9SplitFlush(): void { splitFlush(); }

/** Test hook: the next attach starts a fresh stream on its own dispatcher. */
export function resetD3D9SplitStreamForTests(): void { resetSplitStreamForTests(); }

/** Compare front and twin state for every split device; names each getter that differs. */
export function d3d9SplitAudit(fronts: Iterable<D3D9Device>): { devices: number; checked: number; differences: string[] } {
    return splitAudit(d3d9SplitProfile, fronts);
}
