/**
 * Split D3D8 — the D3D8 profile of the split engine (render/split/; plan/render-off-thread/
 * D3D8-SPLIT-PLAN.md, D3D8-PROFILE-DRAFT.md). The engine records the front adapter's API
 * surface and replays it on the render twin; this file says what that surface is.
 *
 * `__d3d8Split` (boot-time, default on; `false` opts out) splits every device. The twin runs in
 * the shared render worker, or in this worker when `__d3d8SplitWorker` is false or the render
 * worker is unavailable. The twin owns its own executor and draws from its own arena
 * (D3D8TwinArena): the front never touches the GPU, the twin never reads guest memory, and a
 * DirectDraw device sharing the process keeps the executor it had.
 */

import type { D3D8DeviceAdapter } from "../../backends/webgpu/d3d8/d3d8-device-adapter";
import type { DDrawWebGPUExecutor } from "../../backends/webgpu/ddraw/ddraw-backend-executor";
import { LogCategory } from "../../core/logger";
import { setGuestMemoryBorrowProbe } from "../../core/memory/guest-memory";
import { attachSplit, splitAudit, splitAuditRemote, splitRecordsFor, splitRecordTwinCall } from "../../render/split/stream";
import type {
    SplitDispatcher, SplitEmit, SplitPostRecord, SplitProfile, SplitRemote, SplitTransform,
} from "../../render/split/types";
import { muteD3D8CensusForReplay } from "./census";
import { beginD3D8SplitReplay, endD3D8SplitReplay } from "./shared-state";

export function d3d8SplitWanted(): boolean {
    return (globalThis as { __d3d8Split?: boolean }).__d3d8Split !== false;
}

/** API calls that change device state: recorded, then replayed on the twin. */
const RECORDED = [
    "setWindowed", "setPresentWindow", "enableDrawDiag", "beginScene", "endScene", "setViewportValues",
    "setRenderState", "setTextureStageState", "setTransform", "multiplyTransform", "setTextureByPtr",
    "invalidateTextureComPtr", "clearTextureBindings", "setStreamSource", "setIndices", "setFVF",
    "setVertexShaderHandle", "setPixelShader", "setMaterial", "setLight", "lightEnable", "setClipPlane",
    "setPaletteEntries", "setCurrentTexturePalette", "setRenderTargetOverride", "setDepthStencilSurfacePtr",
    "applyPresentMultiSampleType", "setPresentationInterval", "reset",
    "recordStateBlock", "beginStateBlock", "endStateBlock", "applyStateBlock", "captureStateBlock",
    "createStateBlock", "deleteStateBlock", "clearBufferReferences",
    "createVertexShader", "createPixelShader", "deleteVertexShader", "deletePixelShader",
    "setVertexShaderConstant", "setPixelShaderConstant",
    "allocateResourceStorage", "registerVertexBuffer", "registerIndexBuffer", "destroyBuffer",
    "registerTexture", "releaseTexture", "registerSurface", "registerSurfaceAlias", "releaseSurface",
    "ensureSurfaceGuestStorage", "markBufferDirty", "unlockGeometryBuffer",
    "noteTextureCpuWrite", "noteRenderSurfaceCpuWrite", "markSurfaceWritten", "noteReadLockCandidate",
    "drawPrimitive", "drawPrimitiveUP", "drawIndexedPrimitive", "drawIndexedPrimitiveUP",
    "clear", "present", "readbackSurface", "getFrontBuffer", "setDebugToggle", "setDrawScrub",
] as const;

/** Queries an in-process twin answers once brought current. A render-worker front answers
 *  from its own shadow instead (no synchronous remote call): getDrawScrub from the recorded
 *  setDrawScrub and the draws it accepted, getDebugResourcesInfo from its resource registry,
 *  with the GPU residency fields null; flushProgrammablePending has nothing to submit there (the twin submits at its own fences). */
const DELEGATED = ["getDebugResourcesInfo", "getDrawScrub", "flushProgrammablePending"] as const;

// @transient(constant table)
const FENCES = new Set<string>(["present"]);

/** GPU readbacks: a fence only when the front started one (a Promise); it then adopts the
 *  twin's copy of the surface (D3D8DeviceAdapter.adoptTwinSurface).
 *  @transient(constant table) */
const READBACK_FENCES = new Set<string>(["readbackSurface", "getFrontBuffer"]);

type Transform = SplitTransform<D3D8DeviceAdapter>;

const TRANSFORMS: Record<string, Transform> = {
    unlockGeometryBuffer: (front, [kind, ptr]) => {
        const captured = front.captureLockedGeometry(kind as "vb" | "ib", ptr as number);
        return captured ? ["unlockGeometryBufferBytes", [kind, ptr, captured.start, captured.bytes]] : null;
    },
    noteTextureCpuWrite: (front, [id]) => ["unlockTextureBytes", [id, front.captureSurfaceBytes(id as number)]],
    noteRenderSurfaceCpuWrite: (front, [id]) => ["renderSurfaceWriteBytes", [id, front.captureSurfaceBytes(id as number)]],
    markSurfaceWritten: (front, [id]) => ["surfaceWrittenBytes", [id, front.captureSurfaceBytes(id as number)]],
    // The module passes a reused scratch: only the registers the call names cross.
    setVertexShaderConstant: (_f, [start, count, bits]) =>
        ["setVertexShaderConstant", [start, count, (bits as Uint32Array).subarray(0, ((count as number) >>> 0) * 4)]],
    setPixelShaderConstant: (_f, [start, count, bits]) =>
        ["setPixelShaderConstant", [start, count, (bits as Uint32Array).subarray(0, ((count as number) >>> 0) * 4)]],
};

/** Bytes a buffer still under a write Lock holds, ahead of a draw that reads them. */
function emitOpenLocks(front: D3D8DeviceAdapter, emit: SplitEmit): void {
    if (front.openGeometryWriteLocks === 0) return;
    front.forEachOpenGeometryLock((kind, ptr, start, bytes) => emit("syncGeometryBufferBytes", [kind, ptr, start, bytes]));
}

const POST_RECORDS: Record<string, SplitPostRecord<D3D8DeviceAdapter>> = {
    drawPrimitive: (front, args, result, emit) => {
        emitOpenLocks(front, emit);
        emit("drawPrimitive", args, result);
    },
    drawIndexedPrimitive: (front, args, result, emit) => {
        emitOpenLocks(front, emit);
        emit("drawIndexedPrimitive", args, result);
    },
    drawPrimitiveUP: (front, [type, count, dataPtr, stride], result, emit) => {
        emitOpenLocks(front, emit);
        emit("drawPrimitiveUPBytes", [type, count, stride,
            front.captureUpVertexBytes(type as number, count as number, dataPtr as number, stride as number)], result);
    },
    drawIndexedPrimitiveUP: (front, [type, minV, numV, count, indexPtr, is32, dataPtr, stride], result, emit) => {
        emitOpenLocks(front, emit);
        const up = front.captureIndexedUpBytes(type as number, minV as number, numV as number, count as number,
            indexPtr as number, is32 as boolean, dataPtr as number, stride as number);
        emit("drawIndexedPrimitiveUPBytes", [type, minV, numV, count, is32, stride, up.vertices, up.indices], result);
    },
};

/** Getters both instances answer from their own state; equal after a flush. */
const AUDITED: Array<[string, unknown[]]> = [
    ["getAllRenderStates", []], ["getAllTextureStageStates", []], ["getAllTransforms", []],
    ["getAllLights", []], ["getEnabledLightIndices", []], ["getAllClipPlanes", []],
    ["getIndexBinding", []], ["getActiveVertexToken", []], ["getPixelShaderHandle", []],
    ["getMaterial", []], ["getViewport", []], ["getCurrentTexturePalette", []],
    ["getDepthStencilSurfacePtr", []], ["getShaderConstants", []], ["isRecordingStateBlock", []],
    ["getStateBlockTokens", []], ["getResourceIds", []],
    ...Array.from({ length: 16 }, (_, i) => ["getStreamSource", [i]] as [string, unknown[]]),
    ...Array.from({ length: 8 }, (_, i) => ["getTextureComPtr", [i]] as [string, unknown[]]),
];

/** Frames the guest may run ahead of the render worker (`__d3d8SplitDepth`, default 2). */
export function d3d8SplitPresentDepth(): number {
    const v = (globalThis as { __d3d8SplitDepth?: number }).__d3d8SplitDepth;
    return typeof v === "number" && v >= 1 ? Math.floor(v) : 2;
}

/** A split front's executor: it has none, and a path that reaches for one fails loudly. */
export function splitFrontExecutor(): DDrawWebGPUExecutor {
    return new Proxy({}, {
        get: (_t, prop) => { throw new Error(`d3d8 split front reached its executor (${String(prop)})`); },
    }) as DDrawWebGPUExecutor;
}

/** Guest-memory reads made while the twin replayed (the P2 acceptance metric: 0).
 *  @transient(diagnostic counters, reset by the harness verb) */
const replayGuestReads = { count: 0, replays: 0 };
const noteReplayGuestRead = (): void => { replayGuestReads.count++; };

export const d3d8SplitProfile: SplitProfile<D3D8DeviceAdapter> = {
    kind: "d3d8",
    logCategory: LogCategory.SYSTEM,
    recorded: RECORDED,
    delegated: DELEGATED,
    fences: FENCES,
    readbackFences: READBACK_FENCES,
    transforms: TRANSFORMS,
    postRecords: POST_RECORDS,
    unsupported: new Set<string>(),
    nestedRecorded: new Set<string>(["destroyBuffer"]),
    audited: AUDITED,
    presentDepth: () => d3d8SplitPresentDepth(),
    // A draw the ring carried reads what the guest wrote under an open Lock (undefined in D3D8,
    // done by real games); the drain is the last point those bytes can still be captured.
    drainBegin: (front) => { front.splitDrainDrawMark = front.drawSerial; },
    drainEnd: (front, emit) => {
        if (front.drawSerial !== front.splitDrainDrawMark) emitOpenLocks(front, emit);
    },
    frameFences: FENCES,
    twinOptions: (front) => ({ width: front.renderTarget.width, height: front.renderTarget.height }),
    // Its frames arrive from the render worker onto this screen; a delegated getter has no
    // synchronous twin to ask, so the front's own state answers (it is recorded state).
    attachRemote: (front, link) => { front.splitScreen = link.screen; },
    replayBegin: () => {
        beginD3D8SplitReplay();
        muteD3D8CensusForReplay(true);
        replayGuestReads.replays++;
        setGuestMemoryBorrowProbe(noteReplayGuestRead);
    },
    replayEnd: () => {
        setGuestMemoryBorrowProbe(null);
        muteD3D8CensusForReplay(false);
        endD3D8SplitReplay();
    },
};

/** Split a D3D8 device the factory just created; P2 has an in-process twin only. */
/** False: the stream replays in this worker and `twin` was null; attach again with one. */
export function attachD3D8Split(front: D3D8DeviceAdapter, twin: D3D8DeviceAdapter | null, dispatcher: SplitDispatcher,
    remote: SplitRemote | null = null): boolean {
    return attachSplit(d3d8SplitProfile, front, twin, dispatcher, remote);
}

/** d3d8SplitAudit for fronts whose twins are in the render worker. */
export function d3d8SplitAuditRemote(fronts: Iterable<D3D8DeviceAdapter>,
    request: (kind: string, payload: Record<string, unknown>) => Promise<unknown>) {
    return splitAuditRemote(d3d8SplitProfile, fronts, request);
}

/** The guest's COM pointer for a split device, for the twin side's ring handlers. */
export function splitBindD3D8DevicePointer(front: D3D8DeviceAdapter, devicePtr: number): void {
    if (splitRecordsFor(front)) splitRecordTwinCall(front, "twinBindDevicePointer", [devicePtr >>> 0]);
}

export function d3d8SplitReplayGuestReads(reset = false): { count: number; replays: number } {
    const out = { ...replayGuestReads };
    if (reset) { replayGuestReads.count = 0; replayGuestReads.replays = 0; }
    return out;
}

/** Compare every split device's front and twin with the audited getters. */
export function d3d8SplitAudit(fronts: Iterable<D3D8DeviceAdapter>): { devices: number; checked: number; differences: string[] } {
    return splitAudit(d3d8SplitProfile, fronts);
}
