/**
 * D3D9 FastPath + Tier-0 Write-Buffer registrations
 *
 * NFSU (and every in-game D3D9 title) drives the pipeline through D3D9 state
 * setters at 100K+ calls/sec. Unlike the DDraw/D3D7 path — which had 24
 * fast-path/WBUF registrations — the D3D9 backend had ZERO, so every setter fell
 * into the OUT-trap slow path (_handlePortWriteSlow + per-thunk shadow-stack
 * guard, virtual-time credit, DataView validation, winapi ring). A profile of
 * NFSU in-game showed ~28% of worker time in _handlePortWriteSlow, all of it
 * D3D9 setters.
 *
 * This mirrors registerFastPathD3DFunctions (ddraw/d3d/index.ts):
 *   - Tier-0 write-buffer (WBUF): the OUT-trap stub is patched to a JMP
 *     trampoline that writes [funcId, args…] to a ring in THUNK_DATA. The ring
 *     is drained at the start of EVERY OUT trap (handlePortWrite → drainWriteBuffer),
 *     so all buffered state is applied before any trapped call — DrawPrimitive,
 *     Begin/EndScene, Present, Begin/EndStateBlock — observes it. This drain-at-
 *     every-trap property is what makes WBUF ordering safe (incl. state-block
 *     capture: Begin/EndStateBlock are themselves traps that drain first).
 *   - FastPath: same handler reachable via the OUT trap (ring-overflow fallback,
 *     and the only path for setters whose payload must be captured at call time).
 *
 * WBUF-safe setters take scalar or STABLE-pointer args (COM ptrs, VB/IB ptrs):
 * deref-at-drain reads the same value the call-time deref would. Shader-constant
 * setters use a dedicated WBUF trampoline that copies float bits inline at call
 * time (guest may reuse pConstantData before drain); FastPath remains the ring-
 * overflow fallback.
 */

import { Logger, LogCategory } from '../../core/logger';
import type { HleDispatcher, SplitFrontHooks, ThunkImplementation, X86Context } from '../../core/thunking/thunk-dispatcher';
import { isValidAddress } from '../../core/memory/address-guard';
import { Mem } from '../../core/memory/mem-accessor';
import { System } from '../../core/system';
import { apiCensus } from '../../core/diagnostics/api-census';
import { bindCooperativeGate } from '../../core/gpu/gpu-device-loss-contract';
import {
    devices, stateBlocks, resourceToDevice, addComRef, isD3D9SplitReplay,
    D3D9_PS_SHADOW_REGISTERS, D3D9_TSS_SHADOW_SLOTS, D3D9_TSS_SHADOW_STAGES, D3D9_TSS_SHADOW_TYPES,
    D3D9_VS_SHADOW_REGISTERS,
} from './shared-state';
import { attachStateBlockShadowList, captureStateBlock, D3D9_STATE_BLOCK_SHADOW_LIST_OFFSET } from './state-block-shadow-list';
import { reopenSetterShadowGate } from './state-block-shadow-window';
import { d3d9StreamRingEnabled } from './stream-ring';
import { D3D9_FFP_STAGE_COUNT, isD3D9TextureStage } from '../../backends/webgpu/d3d9/d3d9-state-tracker';
import { streamSourceFreqArgsValid } from '../../backends/webgpu/shared/vertex-streams';
import { SHADER_BOOLEAN_REGISTER_COUNT, SHADER_INTEGER_REGISTER_COUNT } from '../../backends/webgpu/d3d9/shader/link/uniforms';
import { addD3D9ComRef, releaseD3D9ComRef } from './state';
import { GUEST_BUFFER_LOCK } from '../d3d-common/guest-buffer-lock';
import { readComRefGuestWord } from './com-refs';
import { tryFastGetData } from './query';
import { d3d9PerfAdd } from './d3d9-perf';
import {
    D3DSURFACE_DESC_SIZE,
    ensureTextureLevelSurface,
    packSurfaceDesc,
    installD3D9ResourceKindProbes,
    surfaceMeta,
    textureMeta,
} from './resource-registry';
import {
    peekDxDepthStencilMatch,
    peekDxDeviceFormat,
    peekDxDeviceMultiSampleType,
} from '../../backends/webgpu/shared/dx-format-support';
import {
    resolveVertexShaderComPtr,
    resolvePixelShaderComPtr,
    resolveVertexDeclComPtr,
} from '../../backends/webgpu/d3d9/d3d9-com-objects';
import { registerGuestAddRefStub, guestAddRefOracleActive, noteGuestAddRefOracle } from './guest-addref-stub';
import { registerGuestReleaseStub, guestReleaseOracleActive, noteGuestReleaseOracle } from './guest-release-stub';
import { registerGuestRefStubs } from './guest-ref-stubs';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DFMT_INDEX32 = 102;
const D3DMATRIX_SIZE = 16 * 4;
const D3DMATERIAL9_SIZE = 68;
const D3DLIGHT9_SIZE = 104;
const D3DCLIPPLANE_SIZE = 4 * 4;

function validGuestRange(mem: Uint8Array, ptr: number, size: number): boolean {
    return ptr !== 0 && size >= 0 && ptr <= mem.length - size;
}

// SetStreamSource(this, StreamNumber, pStreamData, OffsetInBytes, Stride), SetIndices(this,
// pIndexData) and SetStreamSourceFreq(this, StreamNumber, Setting) as ring entries: the stream ring registers them on patched stubs, the deferred
// queue (`__wbufDefer`) on the fast paths below.
const setStreamSourceEntry = (_mem8: Uint8Array, mem32: Uint32Array, ptr: number): void => {
    const device = devices.lookup(mem32[ptr >> 2]);
    if (device) device.setStreamSource(
        mem32[(ptr + 4) >> 2], mem32[(ptr + 8) >> 2], mem32[(ptr + 12) >> 2], mem32[(ptr + 16) >> 2]);
};
const setIndicesEntry = (_mem8: Uint8Array, mem32: Uint32Array, ptr: number): void => {
    const device = devices.lookup(mem32[ptr >> 2]);
    if (device) device.setIndices(mem32[(ptr + 4) >> 2]);
};
const setStreamSourceFreqEntry = (_mem8: Uint8Array, mem32: Uint32Array, ptr: number): void => {
    const device = devices.lookup(mem32[ptr >> 2]);
    if (device) device.setStreamSourceFreq(mem32[(ptr + 4) >> 2], mem32[(ptr + 8) >> 2]);
};
const D3D9_MAX_STREAMS = 16;

const NO_CONTEXT = {} as X86Context;

function ordinaryHandler(name: string): ThunkImplementation | undefined {
    const module = System.getInstance().process?.getModule('d3d9') as {
        exports?: Record<string, ThunkImplementation>;
    } | undefined;
    return module?.exports?.[name];
}

/**
 * Answer a call on the fast tier with its ordinary handler, `IDirect3DDevice9_X` or the name
 * given. Only for a handler that is synchronous, does not re-enter the guest, and neither reads
 * `ctx` nor keeps `args`: all that goes away is the slow path's dispatch, which costs more than
 * these setters do.
 */
function registerOrdinaryFastPath(
    dispatcher: HleDispatcher | null, name: string, handlerName: string, argCount: number, trivial = true,
): void {
    const args = new Array<number>(argCount).fill(0);
    dispatcher?.registerFastPath('d3d9', name, (esp: number, view: DataView, mem: Uint8Array): number | null => {
        const handler = ordinaryHandler(handlerName);
        if (!handler) return null;
        for (let i = 0; i < argCount; i++) args[i] = view.getUint32(esp + 4 + i * 4, true);
        const hr = handler(NO_CONTEXT, mem, args) as number;
        // The slow path names a failed COM call and its caller; so does this one.
        if ((hr & 0x80000000) !== 0) apiCensus.recordFailure(`d3d9:${name}`, hr, view.getUint32(esp, true));
        return hr;
    }, { trivial });
}

/** The payload of a counted capture: its byte count at ptr+16, the words from ptr+20. */
function countedCaptureInts(mem32: Uint32Array, ptr: number): Int32Array {
    return new Int32Array(mem32.buffer, mem32.byteOffset + ptr + 20, mem32[(ptr + 16) >> 2]! >>> 2);
}

/**
 * The interface prefixes one registration pass spells its device/factory method names with.
 *
 * IDirect3DDevice9Ex / IDirect3D9Ex are append-only COM interfaces: their vtables are separate
 * thunk stubs (`IDirect3DDevice9Ex_*`, ex.ts) because the Ex prefix is NOT identical to the base
 * one — QueryInterface/AddRef/Release, TestCooperativeLevel, Reset and the MANAGED-pool
 * rejecting Create* methods carry Ex-specific contracts. Every other inherited method is a pure
 * forward to the base handler, and those are the only ones this file registers: state setters,
 * draws and the three caps queries. A fast path or ring handler resolves its device from `this`
 * (devices.lookup), never from the stub it was reached through, so the same handler serves both
 * spellings. tools/tests/d3d9-ex-fast-path.test.ts pins that every Ex name registered here is a
 * pure forwarder in ex.ts — an Ex override of one of them must drop it from the inherited pass.
 */
interface D3D9PathNames { readonly device: string; readonly factory: string }
const D3D9_BASE_NAMES: D3D9PathNames = { device: 'IDirect3DDevice9', factory: 'IDirect3D9' };
const D3D9_EX_NAMES: D3D9PathNames = { device: 'IDirect3DDevice9Ex', factory: 'IDirect3D9Ex' };

/** Dispatchers whose Ex stubs already carry the inherited pass (it survives Process.reset()
 *  through the dispatcher's own pending-registration maps, so once per dispatcher is enough). */
// @transient(keyed by dispatcher identity: a new session's dispatcher is a new key, and a dead one is collected)
const exInheritedBound = new WeakSet<object>();

export function registerFastPathD3D9Functions(dispatcher: HleDispatcher): void {
    registerD3D9Paths(dispatcher, D3D9_BASE_NAMES, false);
    // The split render twin rebuilds its ring-handler table BY NAME from this very function
    // (render/split/render-worker.ts captureRingHandlers) once, at load, and the front names an Ex stub's
    // entries `d3d9:IDirect3DDevice9Ex_*`. It has no stubs to patch, so it learns the Ex
    // spellings up front; the front binds them only when an Ex device exists (ex.ts).
    if (isD3D9SplitReplay()) registerD3D9Paths(dispatcher, D3D9_EX_NAMES, true);
}

/**
 * Give the IDirect3DDevice9Ex / IDirect3D9Ex stubs the same fast paths and WBUF trampolines as
 * the base interfaces, for the methods Ex inherits unchanged. Called when the first Ex device is
 * created, not at boot: a title that never creates one keeps exactly the base registration set
 * (no extra trampolines, and the dynarec intrinsic's hot slots stay on the base stubs). Returns
 * false when this dispatcher was already bound.
 */
export function registerD3D9ExInheritedFastPaths(dispatcher: HleDispatcher | null | undefined): boolean {
    if (!dispatcher || exInheritedBound.has(dispatcher)) return false;
    exInheritedBound.add(dispatcher);
    registerD3D9Paths(dispatcher, D3D9_EX_NAMES, true);
    // An Ex device has no lost state to report, so this answer never changes (ex.ts).
    dispatcher.registerConstantReturnStub?.('d3d9', 'IDirect3DDevice9Ex_TestCooperativeLevel', D3D_OK, 4);
    return true;
}

/**
 * One registration pass. `inherited` = the Ex pass: only the device/factory registrations run
 * (under the Ex names); everything keyed by another interface (queries, surfaces, textures,
 * state blocks, VB/IB, guest refcount stubs) and every process-wide one (DebugSetMute, the
 * deferred-queue handlers, the resource-kind probes) is the base pass's alone. The deferred
 * queue stays keyed by the BASE name on purpose: an Ex fast path enqueues under it, so the
 * queue carries one id per setter whichever stub the call came through.
 */
function registerD3D9Paths(dispatcher: HleDispatcher, names: D3D9PathNames, inherited: boolean): void {
    const dev = (method: string): string => `${names.device}_${method}`;
    const fac = (method: string): string => `${names.factory}_${method}`;

    if (!inherited) {
        dispatcher.registerDeferredWriteBufHandler?.('d3d9', 'IDirect3DDevice9_SetStreamSource', 5, setStreamSourceEntry);
        dispatcher.registerDeferredWriteBufHandler?.('d3d9', 'IDirect3DDevice9_SetIndices', 2, setIndicesEntry);
        dispatcher.registerDeferredWriteBufHandler?.('d3d9', 'IDirect3DDevice9_SetStreamSourceFreq', 3, setStreamSourceFreqEntry);

        // Before any setter can be reached: the pointer->id table refuses to mint an id for a
        // pointer no registry vouches for, so it must know the registries first.
        installD3D9ResourceKindProbes();
    }

    if (!dispatcher || typeof dispatcher.registerFastPath !== 'function') {
        return;
    }
    // The registrations keyed by a non-inherited interface go through this: absent in the Ex pass.
    const baseOnly = inherited ? null : dispatcher;

    // DebugSetMute is a debug no-op the D3D9 debug runtime uses to silence its own
    // spew; the retail runtime does nothing with it. Far Cry calls it ~80K times over a
    // level load. A constant-return stub answers it in guest code, so it costs no trap
    // at all. cdecl => the caller cleans the stack, so popBytes is 0.
    if (!inherited && typeof dispatcher.registerConstantReturnStub === 'function') {
        dispatcher.registerConstantReturnStub('d3d9', 'DebugSetMute', 0, 0);
    }

    // ── Capability queries (memo hits only) ──────────────────────────────────
    // CheckDeviceFormat/MultiSampleType/DepthStencilMatch are pure in their args and the
    // runtime capability contracts, and engines re-ask them per texture (Far Cry: ~94K over
    // one level load). A hit is a Map get; a MISS returns null so the first call for each
    // key still takes the full thunk — which is what logs it. Kill-switch (A/B, boot-time):
    // globalThis.__noCapsMemo, which also stops dx-format-support filling the memo.
    if (!(globalThis as any).__noCapsMemo) {
        // CheckDeviceFormat(this, Adapter, DeviceType, AdapterFormat, Usage, RType, CheckFormat)
        dispatcher.registerFastPath('d3d9', fac('CheckDeviceFormat'), (esp: number, view: DataView): number | null => {
            return peekDxDeviceFormat(9,
                view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 16, true),
                view.getUint32(esp + 20, true), view.getUint32(esp + 24, true), view.getUint32(esp + 28, true));
        }, { trivial: true });

        // CheckDeviceMultiSampleType(this, Adapter, DeviceType, SurfaceFormat, Windowed,
        //                            MultiSampleType, pQualityLevels)
        dispatcher.registerFastPath('d3d9', fac('CheckDeviceMultiSampleType'), (esp: number, view: DataView): number | null => {
            const hr = peekDxDeviceMultiSampleType(9,
                view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 16, true),
                view.getUint32(esp + 20, true), view.getUint32(esp + 24, true));
            if (hr === null) return null;
            // Out-param write comes after the answer, so a deferral touches nothing. Mem
            // validates it against the region map, exactly as the thunk does.
            const pQualityLevels = view.getUint32(esp + 28, true) >>> 0;
            if (pQualityLevels) Mem.writeUint32(pQualityLevels, hr === D3D_OK ? 1 : 0);
            return hr;
        }, { trivial: true });

        // CheckDepthStencilMatch(this, Adapter, DeviceType, AdapterFormat, RTFormat, DSFormat)
        dispatcher.registerFastPath('d3d9', fac('CheckDepthStencilMatch'), (esp: number, view: DataView): number | null => {
            return peekDxDepthStencilMatch(9,
                view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 16, true),
                view.getUint32(esp + 20, true), view.getUint32(esp + 24, true));
        }, { trivial: true });
    }

    // ── The level-load census: the three highest-count d3d9 reads ────────────
    // IDirect3DQuery9_GetData(this, pData, dwSize, dwGetDataFlags) — 298K calls over one
    // Far Cry level load, almost all of them one turn of the guest's poll loop. The
    // ANSWER is unchanged (query.ts owns it); only the dispatch cost goes away.
    baseOnly?.registerFastPath('d3d9', 'IDirect3DQuery9_GetData', (esp: number, view: DataView): number | null => {
        return tryFastGetData(
            view.getUint32(esp + 4, true), view.getUint32(esp + 8, true),
            view.getUint32(esp + 12, true), view.getUint32(esp + 16, true));
    }, { trivial: true });

    // IDirect3DSurface9_GetDesc(this, pDesc) — a pure read of the surface registry.
    baseOnly?.registerFastPath('d3d9', 'IDirect3DSurface9_GetDesc', (esp: number, view: DataView, mem: Uint8Array): number | null => {
        const meta = surfaceMeta.get(view.getUint32(esp + 4, true));
        if (!meta) return null;
        const pDesc = view.getUint32(esp + 8, true) >>> 0;
        // Validate the WHOLE extent against the region map once, then write through the
        // hoisted view: a bounds test alone cannot see that pDesc is THUNK_CODE or read-only.
        if (!pDesc || !isValidAddress(mem, pDesc, D3DSURFACE_DESC_SIZE, "rw")) return null;
        const words = packSurfaceDesc(meta);
        for (let i = 0; i < words.length; i++) view.setUint32(pDesc + i * 4, words[i]!, true);
        return D3D_OK;
    }, { trivial: true });

    // IDirect3DTexture9_GetSurfaceLevel(this, Level, ppSurfaceLevel) — two Map gets plus an
    // AddRef of the TEXTURE (D3D9 subresource surfaces have no refcount of their own).
    baseOnly?.registerFastPath('d3d9', 'IDirect3DTexture9_GetSurfaceLevel', (esp: number, view: DataView, mem: Uint8Array): number | null => {
        const pTexture = view.getUint32(esp + 4, true);
        const level = view.getUint32(esp + 8, true) >>> 0;
        const ppSurfaceLevel = view.getUint32(esp + 12, true) >>> 0;
        if (!ppSurfaceLevel || !isValidAddress(mem, ppSurfaceLevel, 4, "rw")) return null;
        const meta = textureMeta.get(pTexture);
        if (!meta || meta.isCube || level >= meta.levels) return null;
        const surfacePtr = ensureTextureLevelSurface(pTexture, level);
        if (!surfacePtr) return null;
        view.setUint32(ppSurfaceLevel, surfacePtr >>> 0, true);
        addComRef(pTexture);
        return D3D_OK;
    }, { trivial: true });

    // ========================================================================
    // FastPath registrations (OUT-trap path: ring-overflow fallback + the only
    // path for the capture-at-call shader-constant setters).
    // devices.lookup() caches the last device and every registry mutation drops the
    // cache, so a game switch (resetD3D9SharedState clears the map) cannot alias a
    // torn-down device through a reused pointer.
    // ========================================================================

    // IDirect3DDevice9_SetRenderState(thisPtr, State, Value)
    dispatcher.registerFastPath('d3d9', dev('SetRenderState'), (esp: number, view: DataView): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3DERR_INVALIDCALL;
        const state = view.getUint32(esp + 8, true);
        // Same contract as the thunk: a selector outside the D3D9 table is a
        // successful no-op, so both paths answer one guest call identically.
        if (state >= 256) return D3D_OK;
        return device.setRenderState(state, view.getUint32(esp + 12, true));
    }, { trivial: true });

    // IDirect3DDevice9_SetTransform(thisPtr, State, pMatrix)
    // CAPTURE-AT-CALL (not WBUF): pMatrix is guest scratch memory and may be reused
    // before the next OUT trap drains the write-buffer.
    dispatcher.registerFastPath('d3d9', dev('SetTransform'), (esp: number, view: DataView, mem: Uint8Array): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3DERR_INVALIDCALL;
        const pMatrix = view.getUint32(esp + 12, true);
        if (!validGuestRange(mem, pMatrix, D3DMATRIX_SIZE)) return D3DERR_INVALIDCALL;
        const matrix = new Float32Array(16);
        for (let i = 0; i < 16; i++) {
            matrix[i] = view.getFloat32(pMatrix + i * 4, true);
        }
        return device.setTransform(view.getUint32(esp + 8, true), matrix);
    }, { trivial: true });

    // IDirect3DDevice9_GetTransform(thisPtr, State, pMatrix)
    // A read of the tracked matrix; anything the full thunk would reject takes the full thunk.
    dispatcher.registerFastPath('d3d9', dev('GetTransform'), (esp: number, view: DataView, mem: Uint8Array): number | null => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return null;
        const pMatrix = view.getUint32(esp + 12, true);
        if (!validGuestRange(mem, pMatrix, D3DMATRIX_SIZE) || !isValidAddress(mem, pMatrix, D3DMATRIX_SIZE, "rw")) return null;
        const matrix = device.getTransform(view.getUint32(esp + 8, true));
        if (!matrix || matrix.length < 16) return null;
        for (let i = 0; i < 16; i++) view.setFloat32(pMatrix + i * 4, matrix[i]!, true);
        return D3D_OK;
    }, { trivial: true });

    // GetRenderState / GetTextureStageState / GetSamplerState: engines that save and restore
    // state around their own draws (CEGUI, Ogre) read it thousands of times a frame. Reads of
    // the tracked state; anything the full thunk would reject takes the full thunk.
    const writeState = (view: DataView, mem: Uint8Array, ptr: number, value: number): number | null => {
        if (!validGuestRange(mem, ptr, 4) || !isValidAddress(mem, ptr, 4, "rw")) return null;
        view.setUint32(ptr, value, true);
        return D3D_OK;
    };
    dispatcher.registerFastPath('d3d9', dev('GetRenderState'), (esp: number, view: DataView, mem: Uint8Array): number | null => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return null;
        return writeState(view, mem, view.getUint32(esp + 12, true), device.getRenderState(view.getUint32(esp + 8, true)));
    }, { trivial: true });
    dispatcher.registerFastPath('d3d9', dev('GetTextureStageState'), (esp: number, view: DataView, mem: Uint8Array): number | null => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        const stage = view.getUint32(esp + 8, true);
        if (!device || stage >= D3D9_FFP_STAGE_COUNT) return null;
        return writeState(view, mem, view.getUint32(esp + 16, true), device.getTextureStageState(stage, view.getUint32(esp + 12, true)));
    }, { trivial: true });
    dispatcher.registerFastPath('d3d9', dev('GetSamplerState'), (esp: number, view: DataView, mem: Uint8Array): number | null => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        const sampler = view.getUint32(esp + 8, true);
        if (!device || !isD3D9TextureStage(sampler)) return null;
        return writeState(view, mem, view.getUint32(esp + 16, true), device.getSamplerState(sampler, view.getUint32(esp + 12, true)));
    }, { trivial: true });

    // IDirect3DDevice9_MultiplyTransform(thisPtr, State, pMatrix)
    // CAPTURE-AT-CALL like SetTransform: the operand is copied out of guest memory here.
    dispatcher.registerFastPath('d3d9', dev('MultiplyTransform'), (esp: number, view: DataView, mem: Uint8Array): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3DERR_INVALIDCALL;
        const pMatrix = view.getUint32(esp + 12, true);
        if (!validGuestRange(mem, pMatrix, D3DMATRIX_SIZE)) return D3DERR_INVALIDCALL;
        const matrix = new Float32Array(16);
        for (let i = 0; i < 16; i++) {
            matrix[i] = view.getFloat32(pMatrix + i * 4, true);
        }
        return device.multiplyTransform(view.getUint32(esp + 8, true), matrix);
    }, { trivial: true });

    // IDirect3DDevice9_SetFVF(thisPtr, FVF)
    dispatcher.registerFastPath('d3d9', dev('SetFVF'), (esp: number, view: DataView): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3DERR_INVALIDCALL;
        return device.setFVF(view.getUint32(esp + 8, true));
    }, { trivial: true });

    // IDirect3DDevice9_SetSamplerState(thisPtr, Sampler, Type, Value)
    dispatcher.registerFastPath('d3d9', dev('SetSamplerState'), (esp: number, view: DataView): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3DERR_INVALIDCALL;
        return device.setSamplerState(view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 16, true));
    }, { trivial: true });

    // IDirect3DDevice9_SetTexture(thisPtr, Stage, pTexture)
    dispatcher.registerFastPath('d3d9', dev('SetTexture'), (esp: number, view: DataView): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3DERR_INVALIDCALL;
        return device.setTexture(view.getUint32(esp + 8, true), view.getUint32(esp + 12, true));
    }, { trivial: true });

    // IDirect3DDevice9_SetStreamSource(thisPtr, StreamNumber, pStreamData, OffsetInBytes, Stride)
    dispatcher.registerFastPath('d3d9', dev('SetStreamSource'), (esp: number, view: DataView): number => {
        // Deferred mode: the binding applies later, in order with the ring. Only the argument
        // check the call can fail on synchronously is answered here.
        if (dispatcher.wbufDeferring?.()) {
            if (view.getUint32(esp + 8, true) >= D3D9_MAX_STREAMS) return D3DERR_INVALIDCALL;
            if (dispatcher.enqueueWriteBufCall('d3d9', 'IDirect3DDevice9_SetStreamSource', view, esp + 4)) return D3D_OK;
        }
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3DERR_INVALIDCALL;
        return device.setStreamSource(view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 16, true), view.getUint32(esp + 20, true));
    }, { trivial: true });

    // IDirect3DDevice9_SetIndices(thisPtr, pIndexData)
    dispatcher.registerFastPath('d3d9', dev('SetIndices'), (esp: number, view: DataView): number => {
        if (dispatcher.wbufDeferring?.()
            && dispatcher.enqueueWriteBufCall('d3d9', 'IDirect3DDevice9_SetIndices', view, esp + 4)) return D3D_OK;
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3DERR_INVALIDCALL;
        return device.setIndices(view.getUint32(esp + 8, true));
    }, { trivial: true });

    // IDirect3DDevice9_SetStreamSourceFreq(thisPtr, StreamNumber, Setting)
    dispatcher.registerFastPath('d3d9', dev('SetStreamSourceFreq'), (esp: number, view: DataView): number => {
        // Deferred mode: the divider applies later, in order with the ring. An invalid argument
        // pair changes nothing, so it is answered here without touching the queue.
        if (dispatcher.wbufDeferring?.()) {
            if (!streamSourceFreqArgsValid(view.getUint32(esp + 8, true), view.getUint32(esp + 12, true))) return D3DERR_INVALIDCALL;
            if (dispatcher.enqueueWriteBufCall('d3d9', 'IDirect3DDevice9_SetStreamSourceFreq', view, esp + 4)) return D3D_OK;
        }
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3DERR_INVALIDCALL;
        return device.setStreamSourceFreq(view.getUint32(esp + 8, true), view.getUint32(esp + 12, true));
    }, { trivial: true });

    // IDirect3DDevice9_SetVertexShader(thisPtr, pShader) — resolve COM ptr → internal handle.
    dispatcher.registerFastPath('d3d9', dev('SetVertexShader'), (esp: number, view: DataView): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3D_OK;
        const pShader = view.getUint32(esp + 8, true);
        if (pShader === 0) { device.setVertexShader(0, 0); return D3D_OK; }
        const meta = resolveVertexShaderComPtr(pShader);
        if (meta) device.setVertexShader(meta.internalHandle, pShader);
        return D3D_OK;
    }, { trivial: true });

    // IDirect3DDevice9_SetPixelShader(thisPtr, pShader)
    dispatcher.registerFastPath('d3d9', dev('SetPixelShader'), (esp: number, view: DataView): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3D_OK;
        const pShader = view.getUint32(esp + 8, true);
        if (pShader === 0) { device.setPixelShader(0, 0); return D3D_OK; }
        const meta = resolvePixelShaderComPtr(pShader);
        if (meta) device.setPixelShader(meta.internalHandle, pShader);
        return D3D_OK;
    }, { trivial: true });

    // IDirect3DDevice9_SetVertexShaderConstantF(thisPtr, StartRegister, pConstantData, Vector4fCount)
    // WBUF trampoline captures float bits at call time; FastPath is ring-overflow fallback.
    dispatcher.registerFastPath('d3d9', dev('SetVertexShaderConstantF'), (esp: number, view: DataView, mem: Uint8Array): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (device) device.setVertexShaderConstantF(view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 16, true), mem);
        return D3D_OK;
    }, { trivial: true });

    // IDirect3DDevice9_GetVertexShaderConstantF(thisPtr, StartRegister, pConstantData, Vector4fCount)
    // A read of the hardware bank straight into guest memory; anything unusual (SWVP, a range
    // or pointer the full thunk would reject) returns null and takes the full thunk.
    dispatcher.registerFastPath('d3d9', dev('GetVertexShaderConstantF'), (esp: number, view: DataView, mem: Uint8Array): number | null => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return null;
        const start = view.getUint32(esp + 8, true);
        const pData = view.getUint32(esp + 12, true);
        const count = view.getUint32(esp + 16, true);
        if (count === 0 || count > 256 || start > 256 || !isValidAddress(mem, pData, count * 16, "rw")) return null;
        return device.copyHardwareVertexShaderConstantsToGuest(start, count, pData, view) ? D3D_OK : null;
    }, { trivial: true });

    // IDirect3DDevice9_SetPixelShaderConstantF(thisPtr, StartRegister, pConstantData, Vector4fCount)
    dispatcher.registerFastPath('d3d9', dev('SetPixelShaderConstantF'), (esp: number, view: DataView, mem: Uint8Array): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (device) device.setPixelShaderConstantF(view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 16, true), mem);
        return D3D_OK;
    }, { trivial: true });

    // IDirect3DDevice9_SetTextureStageState(thisPtr, Stage, Type, Value) — pure FFP
    // texture-stage setter, scalar args. NFSU menu: ~38K/interval, previously all on
    // the slow path. Trivial like SetSamplerState.
    dispatcher.registerFastPath('d3d9', dev('SetTextureStageState'), (esp: number, view: DataView): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (device) device.setTextureStageState(view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 16, true));
        return D3D_OK;
    }, { trivial: true });

    // IDirect3DDevice9_SetMaterial(thisPtr, pMaterial)
    // CAPTURE-AT-CALL (not WBUF): D3DMATERIAL9 is passed by pointer.
    dispatcher.registerFastPath('d3d9', dev('SetMaterial'), (esp: number, view: DataView, mem: Uint8Array): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3DERR_INVALIDCALL;
        const pMaterial = view.getUint32(esp + 8, true);
        if (!validGuestRange(mem, pMaterial, D3DMATERIAL9_SIZE)) return D3DERR_INVALIDCALL;
        return device.setMaterial(mem.subarray(pMaterial, pMaterial + D3DMATERIAL9_SIZE));
    }, { trivial: true });

    // IDirect3DDevice9_SetLight(thisPtr, Index, pLight)
    // CAPTURE-AT-CALL (not WBUF): D3DLIGHT9 is passed by pointer.
    dispatcher.registerFastPath('d3d9', dev('SetLight'), (esp: number, view: DataView, mem: Uint8Array): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3DERR_INVALIDCALL;
        const pLight = view.getUint32(esp + 12, true);
        if (!validGuestRange(mem, pLight, D3DLIGHT9_SIZE)) return D3DERR_INVALIDCALL;
        return device.setLight(view.getUint32(esp + 8, true), mem.subarray(pLight, pLight + D3DLIGHT9_SIZE));
    }, { trivial: true });

    // IDirect3DDevice9_LightEnable(thisPtr, Index, Enable)
    dispatcher.registerFastPath('d3d9', dev('LightEnable'), (esp: number, view: DataView): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3DERR_INVALIDCALL;
        return device.lightEnable(view.getUint32(esp + 8, true), view.getUint32(esp + 12, true));
    }, { trivial: true });

    // IDirect3DDevice9_SetViewport(thisPtr, pViewport)
    // CAPTURE-AT-CALL (not WBUF): D3DVIEWPORT9 is passed by pointer.
    dispatcher.registerFastPath('d3d9', dev('SetViewport'), (esp: number, view: DataView, mem: Uint8Array): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3DERR_INVALIDCALL;
        return device.setViewport(view.getUint32(esp + 8, true), mem);
    }, { trivial: true });

    // IDirect3DDevice9_SetClipPlane(thisPtr, Index, pPlane)
    // CAPTURE-AT-CALL (not WBUF): pPlane points to four guest floats.
    dispatcher.registerFastPath('d3d9', dev('SetClipPlane'), (esp: number, view: DataView, mem: Uint8Array): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3DERR_INVALIDCALL;
        const pPlane = view.getUint32(esp + 12, true);
        if (!validGuestRange(mem, pPlane, D3DCLIPPLANE_SIZE)) return D3DERR_INVALIDCALL;
        const plane = new Float32Array(4);
        for (let i = 0; i < 4; i++) {
            plane[i] = view.getFloat32(pPlane + i * 4, true);
        }
        return device.setClipPlane(view.getUint32(esp + 8, true), plane);
    }, { trivial: true });

    // IDirect3DDevice9_SetVertexDeclaration(thisPtr, pDecl) — resolve COM ptr → handle.
    dispatcher.registerFastPath('d3d9', dev('SetVertexDeclaration'), (esp: number, view: DataView): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (!device) return D3D_OK;
        const pDecl = view.getUint32(esp + 8, true);
        if (pDecl === 0) { device.setVertexDeclaration(0, 0); return D3D_OK; }
        const meta = resolveVertexDeclComPtr(pDecl);
        if (meta) device.setVertexDeclaration(meta.internalHandle, pDecl);
        return D3D_OK;
    }, { trivial: true });

    // ── Per-pass and per-material calls whose own handler is the whole answer ──────
    // Half-Life 2 makes several hundred of these a frame. A render target or depth surface can be
    // refused, and the caller is owed that HRESULT, so those stay traps. For DrawIndexedPrimitiveUP
    // and Issue this is what the ring cannot take.
    const ordinary = (method: string, argCount: number, trivial = true): void =>
        registerOrdinaryFastPath(dispatcher, dev(method), `IDirect3DDevice9_${method}`, argCount, trivial);
    ordinary('SetRenderTarget', 3);
    ordinary('SetDepthStencilSurface', 2);
    ordinary('Clear', 7, false);
    ordinary('DrawIndexedPrimitiveUP', 9, false);
    // The fallback of the counted captures below.
    for (const method of ['SetVertexShaderConstantI', 'SetVertexShaderConstantB', 'SetPixelShaderConstantI', 'SetPixelShaderConstantB']) {
        ordinary(method, 4);
    }
    // Ex answers TestCooperativeLevel itself, so this one is the base interface's alone.
    registerOrdinaryFastPath(baseOnly, 'IDirect3DDevice9_TestCooperativeLevel', 'IDirect3DDevice9_TestCooperativeLevel', 1);
    // Unreal Engine 3 asks before every draw, some 2500 times a frame.
    if (typeof baseOnly?.registerGatedReturnStub === 'function' && typeof baseOnly.setGatedReturn === 'function') {
        baseOnly.registerGatedReturnStub('d3d9', 'IDirect3DDevice9_TestCooperativeLevel', D3D_OK, 4);
        bindCooperativeGate('d3d9', open => baseOnly.setGatedReturn('d3d9', 'IDirect3DDevice9_TestCooperativeLevel', open));
    }
    registerOrdinaryFastPath(baseOnly, 'IDirect3DQuery9_Issue', 'IDirect3DQuery9_Issue', 2);

    // ── Draw calls — FastPath OUT-trap handlers. For the scalar draws
    // (DrawPrimitive/DrawIndexedPrimitive) this is now the RING-OVERFLOW FALLBACK:
    // the primary path is the WBUF ring registration below (no trap per draw; the
    // ring drains at the next real trap — Present at the latest — with the draw as
    // a coalesce barrier). Handlers are pure-sync (read args → device.draw* → D3D_OK).
    // NON-trivial: per completeFastPathSync, trapped Draw* always notify the
    // scheduler boundary (no deferral), matching the legacy slow-path behaviour.
    // IDirect3DDevice9_DrawPrimitive(thisPtr, PrimitiveType, StartVertex, PrimitiveCount)
    dispatcher.registerFastPath('d3d9', dev('DrawPrimitive'), (esp: number, view: DataView): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (device) device.drawPrimitive(view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 16, true));
        return D3D_OK;
    });

    // IDirect3DDevice9_DrawIndexedPrimitive(thisPtr, PrimitiveType, BaseVertexIndex, MinVertexIndex, NumVertices, StartIndex, PrimitiveCount)
    dispatcher.registerFastPath('d3d9', dev('DrawIndexedPrimitive'), (esp: number, view: DataView): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (device) device.drawIndexedPrimitive(
            view.getUint32(esp + 8, true), view.getInt32(esp + 12, true), view.getUint32(esp + 16, true),
            view.getUint32(esp + 20, true), view.getUint32(esp + 24, true), view.getUint32(esp + 28, true));
        return D3D_OK;
    });

    // IDirect3DDevice9_DrawPrimitiveUP(thisPtr, PrimitiveType, PrimitiveCount, pVertexStreamZeroData, VertexStreamZeroStride)
    dispatcher.registerFastPath('d3d9', dev('DrawPrimitiveUP'), (esp: number, view: DataView): number => {
        const device = devices.lookup(view.getUint32(esp + 4, true));
        if (device) device.drawPrimitiveUP(view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 16, true), view.getUint32(esp + 20, true));
        return D3D_OK;
    });

    // ── State blocks — the heaviest remaining slow-path storm (NFSU in-race:
    // ~4.7K Apply + 4.7K Capture traps/s, each through the full _handlePortWriteSlow
    // ladder). Both are pure-sync (map lookup → device method → HRESULT), so they
    // fast-path cleanly. They stay TRAPS (Capture reads live tracker state and Apply
    // must be ordered vs ring setters — the drain-before-every-trap invariant gives
    // both for free).
    // IDirect3DStateBlock9_Apply(thisPtr)
    baseOnly?.registerFastPath('d3d9', 'IDirect3DStateBlock9_Apply', (esp: number, view: DataView): number => {
        const block = stateBlocks.get(view.getUint32(esp + 4, true));
        const device = block ? devices.get(block.devicePtr) : null;
        if (!block || !device) return D3DERR_INVALIDCALL;
        return device.applyStateBlockData(block);
    }, { trivial: true });

    // IDirect3DStateBlock9_Capture(thisPtr)
    baseOnly?.registerFastPath('d3d9', 'IDirect3DStateBlock9_Capture', (esp: number, view: DataView): number => {
        const pBlock = view.getUint32(esp + 4, true);
        const block = stateBlocks.get(pBlock);
        const device = block ? devices.get(block.devicePtr) : null;
        if (!block || !device) return D3DERR_INVALIDCALL;
        return captureStateBlock(pBlock, block, device);
    }, { trivial: true });

    // ── VB/IB Lock/Unlock — the per-draw RenderWare pattern (Lock(NOOVERWRITE) →
    // guest writes vertices → Unlock → Draw), and the largest remaining slow-path
    // consumer in GTA III gameplay.
    //
    // These qualify despite being "Lock": a D3D9 vertex/index buffer's storage is a
    // guest HEAP allocation made once at Create time, so Lock is not an allocation and
    // not a GPU map — it computes guestBase+offset, records the locked range, and hands
    // the pointer back. Unlock copies that range into the CPU shadow and widens the
    // dirty span; the actual GPU upload is batched at draw/present time. No await, no
    // host allocation, no LeaseRegistry entry (§3.1's lease model covers DDraw/GDI
    // surface pixels, whose pointers are borrowed and whose upload paths validate a
    // lease — the buffer stores own their memory and track the lock in lockedPtrs/
    // lockedSizes themselves, which unlock() checks).
    //
    // These answer every Lock the guest-side trampoline below does not (DISCARD, plain,
    // READONLY, errors) and a full ring. The trap-time drain of the ring
    // (handlePortWrite → drainWriteBuffer) keeps both correctly ordered against the
    // buffered setters and draws.
    //
    // Returning null (→ slow path) is only used BEFORE any side effect, so the slow
    // path's re-execution is a first execution.
    for (const [iface, lockFn, unlockFn] of [
        ['IDirect3DVertexBuffer9', 'lockVertexBuffer', 'unlockVertexBuffer'],
        ['IDirect3DIndexBuffer9', 'lockIndexBuffer', 'unlockIndexBuffer'],
    ] as const) {
        // Lock(thisPtr, OffsetToLock, SizeToLock, ppbData, Flags)
        baseOnly?.registerFastPath('d3d9', `${iface}_Lock`, (esp: number, view: DataView, mem: Uint8Array): number | null => {
            const pBuf = view.getUint32(esp + 4, true);
            const device = resourceToDevice.get(pBuf);
            // Unknown buffer / bad out-param: no state touched yet, so let the slow path
            // run it and produce the diagnostic.
            if (!device) return null;
            const ppbData = view.getUint32(esp + 16, true);
            if (ppbData !== 0 && !validGuestRange(mem, ppbData, 4)) return null;
            const dataPtr = (device as any)[lockFn](
                pBuf, view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 20, true));
            if (dataPtr === 0) {
                // The lock recorded its flags before refusing, so this cannot fall through.
                Logger.error(LogCategory.D3D9, `${iface}::Lock failed for 0x${pBuf.toString(16)}`);
                if (ppbData !== 0) view.setUint32(ppbData, 0, true);
                return D3DERR_INVALIDCALL;
            }
            if (ppbData !== 0) view.setUint32(ppbData, dataPtr >>> 0, true);
            return D3D_OK;
        }, { trivial: true });

        // Unlock(thisPtr)
        baseOnly?.registerFastPath('d3d9', `${iface}_Unlock`, (esp: number, view: DataView, mem: Uint8Array): number | null => {
            const pBuf = view.getUint32(esp + 4, true);
            const device = resourceToDevice.get(pBuf);
            if (!device) return null;
            (device as any)[unlockFn](pBuf, mem);
            return D3D_OK;
        }, { trivial: true });
    }

    // Resource AddRef/Release — pure JS bookkeeping over the same registry the thunk
    // handlers use, so the refcount stays exact while skipping the slow-path ladder.
    // (Per-frame texture/surface churn puts ~100K of each through here per interval;
    // they can no longer be constant-return stubs now that the counts are real.)
    for (const prefix of ['IDirect3DTexture9', 'IDirect3DCubeTexture9', 'IDirect3DSurface9', 'IDirect3DVertexBuffer9', 'IDirect3DIndexBuffer9',
        'IDirect3DVertexDeclaration9', 'IDirect3DVertexShader9', 'IDirect3DPixelShader9', 'IDirect3DStateBlock9']) {
        const oracled = prefix === 'IDirect3DTexture9';
        baseOnly?.registerFastPath('d3d9', `${prefix}_AddRef`,
            (esp: number, view: DataView): number => {
                const ptr = view.getUint32(esp + 4, true);
                // Read BEFORE the mutation: the oracle needs the count as JS found it to
                // separate a real disagreement from one its own trap's drain created.
                const oracle = oracled && guestAddRefOracleActive();
                const before = oracle ? readComRefGuestWord(ptr) : 0;
                const answer = addD3D9ComRef(prefix, ptr);
                // Oracle only: with the live stub installed this handler is not reached at all.
                if (oracle) noteGuestAddRefOracle(answer, before);
                return answer;
            },
            { trivial: true });
        baseOnly?.registerFastPath('d3d9', `${prefix}_Release`,
            (esp: number, view: DataView): number => {
                const ptr = view.getUint32(esp + 4, true);
                const oracle = oracled && guestReleaseOracleActive();
                const before = oracle ? readComRefGuestWord(ptr) : 0;
                const answer = releaseD3D9ComRef(prefix, ptr);
                // With the live stub installed this handler still runs — for the 1→0 transition,
                // which the stub deliberately hands back.
                if (oracle) noteGuestReleaseOracle(answer, before);
                return answer;
            },
            { trivial: true });
    }

    Logger.log(LogCategory.D3D9, inherited
        ? `Registered FastPath for the ${names.device}/${names.factory} methods inherited from the base interfaces`
        : 'Registered FastPath for hot D3D9 state setters, shader constants, draw calls, and resource AddRef/Release');

    // Texture9::AddRef answered in guest code — 40 % of every WASM exit this title makes.
    // Default ON, and self-refusing under its own preconditions; see guest-addref-stub.ts.
    if (baseOnly) registerGuestAddRefStub(baseOnly);

    // Texture9::Release, the other 40 %. Default ON; answers only above zero — the 1→0
    // transition keeps trapping, because that is where the finalizer and disposer run.
    if (baseOnly) registerGuestReleaseStub(baseOnly);

    if (baseOnly) registerGuestRefStubs(baseOnly);

    // ========================================================================
    // Tier-0 Write-Buffer registrations (the no-trap hot path).
    // Only setters with scalar / stable-pointer args — the shader-constant
    // setters above stay FastPath-only (raw float buffer, reuse hazard).
    // ========================================================================
    if (typeof dispatcher.registerWriteBufferFunction !== 'function') return;

    // SetRenderState (3 args) — guest-side value shadow: ~97% of these re-set the same value
    // (measured, NFSU in-race). Slot = State (this=arg0, State=arg1, Value=arg2). The handler
    // below runs only on a genuine change (or when the device isn't the bound shadow owner).
    // Guest-side setter shadow: short-circuit redundant SetRenderState/SetSamplerState (~97% are
    // measured redundant) in guest code — no ring entry, no JS drain. Coherence is held by the
    // device mirroring every real change back into the shadow (d3d9-device.syncSetterShadow), so it
    // stays a faithful tracker mirror even for paths that bypass the trampoline (notably state-block
    // Apply, which calls device.setRenderState directly). Kill-switch (A/B): globalThis.__noSetterShadow
    // (checked in dispatcher.registerShadowedWriteBufferFunction).
    const regShadowed = typeof dispatcher.registerShadowedWriteBufferFunction === 'function';
    if (regShadowed) {
        dispatcher.registerShadowedWriteBufferFunction('d3d9', dev('SetRenderState'), 3,
            (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const device = devices.lookup(mem32[ptr >> 2]);
                if (device) device.setRenderState(mem32[(ptr + 4) >> 2], mem32[(ptr + 8) >> 2]);
            }, 0x3,
            { argCount: 3, valueArgIndex: 2, slotCount: 256, keyParts: [{ argIndex: 1, shift: 0, max: 256 }] });
    } else {
        dispatcher.registerWriteBufferFunction('d3d9', dev('SetRenderState'), 3,
            (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const device = devices.lookup(mem32[ptr >> 2]);
                if (device) device.setRenderState(mem32[(ptr + 4) >> 2], mem32[(ptr + 8) >> 2]);
            }, true, 0x3);
    }

    // SetSamplerState (4 args) — guest-side value shadow. Slot = (Sampler<<4)|Type
    // (this=arg0, Sampler=arg1, Type=arg2, Value=arg3).
    if (regShadowed) {
        dispatcher.registerShadowedWriteBufferFunction('d3d9', dev('SetSamplerState'), 4,
            (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const device = devices.lookup(mem32[ptr >> 2]);
                if (device) device.setSamplerState(mem32[(ptr + 4) >> 2], mem32[(ptr + 8) >> 2], mem32[(ptr + 12) >> 2]);
            }, 0x7,
            { argCount: 4, valueArgIndex: 3, slotCount: 256, keyParts: [{ argIndex: 1, shift: 4, max: 16 }, { argIndex: 2, shift: 0, max: 16 }] });
    } else {
        dispatcher.registerWriteBufferFunction('d3d9', dev('SetSamplerState'), 4,
            (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const device = devices.lookup(mem32[ptr >> 2]);
                if (device) device.setSamplerState(mem32[(ptr + 4) >> 2], mem32[(ptr + 8) >> 2], mem32[(ptr + 12) >> 2]);
            }, true, 0x7);
    }

    // SetFVF (2 args)
    dispatcher.registerWriteBufferFunction('d3d9', dev('SetFVF'), 2,
        (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
            const device = devices.lookup(mem32[ptr >> 2]);
            if (device) device.setFVF(mem32[(ptr + 4) >> 2]);
        }, true, 0x1);

    // SetVertexShader / SetPixelShader (2 args) — resolve COM ptr → internal handle at drain.
    // Guest-side value shadow, single slot: the whole setter is one piece of state. A title
    // sets a shader per DRAW from its material table and almost never changes it (NFS
    // Underground: 3.5M calls, 38 real changes), so without the shadow every one of those is
    // an OUT trap that resolves to "unchanged". Coherence comes from the device mirroring
    // every real change back (d3d9-device.syncSetterShadow), which also covers the paths that
    // bypass the trampoline — state-block Apply above all.
    const vsHandler = (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
        const device = devices.lookup(mem32[ptr >> 2]);
        if (!device) return;
        const pShader = mem32[(ptr + 4) >> 2];
        if (pShader === 0) { device.setVertexShader(0, 0); return; }
        const meta = resolveVertexShaderComPtr(pShader);
        if (meta) device.setVertexShader(meta.internalHandle, pShader);
        else device.resyncVertexShaderShadow();
    };
    const psHandler = (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
        const device = devices.lookup(mem32[ptr >> 2]);
        if (!device) return;
        const pShader = mem32[(ptr + 4) >> 2];
        if (pShader === 0) { device.setPixelShader(0, 0); return; }
        const meta = resolvePixelShaderComPtr(pShader);
        if (meta) device.setPixelShader(meta.internalHandle, pShader);
        else device.resyncPixelShaderShadow();
    };
    const singleSlotShadow = { argCount: 2, valueArgIndex: 1, slotCount: 1, keyParts: [] };
    // Setters beyond render/sampler states shadow only while guest code is the sole writer of
    // their ring entries. EAGL's token hook (legacy core) writes entries itself, knows the
    // render/sampler tables only, and caches function ids from before a later stub patch.
    // A/B override: globalThis.__d3d9PtrShadow.
    const guestSetters = regShadowed
        && ((globalThis as { __d3d9PtrShadow?: boolean }).__d3d9PtrShadow ?? dispatcher.guestOwnsSetterRing === true);
    if (guestSetters) {
        dispatcher.registerShadowedWriteBufferFunction('d3d9', dev('SetVertexShader'), 2,
            vsHandler, 0x1, singleSlotShadow);
        dispatcher.registerShadowedWriteBufferFunction('d3d9', dev('SetPixelShader'), 2,
            psHandler, 0x1, singleSlotShadow);
    } else {
        dispatcher.registerWriteBufferFunction('d3d9', dev('SetVertexShader'), 2, vsHandler, true, 0x1);
        dispatcher.registerWriteBufferFunction('d3d9', dev('SetPixelShader'), 2, psHandler, true, 0x1);
    }

    // SetTexture (3 args) — slot = Stage. The pixel stages 0..15 shadow; the vertex-texture
    // window (257+) is out of the guarded range and falls through to the ring by construction.
    // Three quarters of a title's SetTexture calls re-bind what is already bound.
    const setTextureHandler = (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
        const device = devices.lookup(mem32[ptr >> 2]);
        if (device) device.setTexture(mem32[(ptr + 4) >> 2], mem32[(ptr + 8) >> 2]);
    };
    if (guestSetters) {
        dispatcher.registerShadowedWriteBufferFunction('d3d9', dev('SetTexture'), 3,
            setTextureHandler, 0x3,
            { argCount: 3, valueArgIndex: 2, slotCount: 16, keyParts: [{ argIndex: 1, shift: 0, max: 16 }] });
    } else {
        dispatcher.registerWriteBufferFunction('d3d9', dev('SetTexture'), 3,
            setTextureHandler, true, 0x3);
    }

    // SetTextureStageState (4 args) — scalar FFP setter, same shape as SetSamplerState.
    const setTextureStageStateHandler = (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
        const device = devices.lookup(mem32[ptr >> 2]);
        if (device) device.setTextureStageState(mem32[(ptr + 4) >> 2], mem32[(ptr + 8) >> 2], mem32[(ptr + 12) >> 2]);
    };
    if (guestSetters) {
        dispatcher.registerShadowedWriteBufferFunction('d3d9', dev('SetTextureStageState'), 4,
            setTextureStageStateHandler, 0x7,
            {
                argCount: 4, valueArgIndex: 3, slotCount: D3D9_TSS_SHADOW_SLOTS,
                keyParts: [
                    { argIndex: 1, shift: 6, max: D3D9_TSS_SHADOW_STAGES },
                    { argIndex: 2, shift: 0, max: D3D9_TSS_SHADOW_TYPES },
                ],
            });
    } else {
        dispatcher.registerWriteBufferFunction('d3d9', dev('SetTextureStageState'), 4,
            setTextureStageStateHandler, true, 0x7);
    }

    // LightEnable (3 args)
    dispatcher.registerWriteBufferFunction('d3d9', dev('LightEnable'), 3,
        (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
            const device = devices.lookup(mem32[ptr >> 2]);
            if (device) device.lightEnable(mem32[(ptr + 4) >> 2], mem32[(ptr + 8) >> 2]);
        }, true, 0x3);

    // SetVertexDeclaration (2 args) — stable COM ptr, resolved → internal handle at drain.
    dispatcher.registerWriteBufferFunction('d3d9', dev('SetVertexDeclaration'), 2,
        (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
            const device = devices.lookup(mem32[ptr >> 2]);
            if (!device) return;
            const pDecl = mem32[(ptr + 4) >> 2];
            if (pDecl === 0) { device.setVertexDeclaration(0, 0); return; }
            const meta = resolveVertexDeclComPtr(pDecl);
            if (meta) device.setVertexDeclaration(meta.internalHandle, pDecl);
        }, true, 0x1);

    // ── SetStreamSource / SetIndices / SetStreamSourceFreq on the ring ─────────────────────────────
    // OPT-OUT: globalThis.__d3d9StreamRing = false (default on). Registration patches a guest
    // stub, so unlike the storage flags this one is read once, at boot — there is no
    // unpatch path, which is why every WBUF kill-switch in this file is boot-time.
    //
    // ORDER: both are stable-pointer scalar setters, so deref-at-drain reads what a
    // call-time deref would, and the ring drains at the start of EVERY OUT trap with
    // draws as barrier entries — a stream binding buffered before a buffered draw is
    // applied before it, and one buffered before a TRAPPED draw is applied by that
    // trap's own drain. Coalescing keys on (this, StreamNumber) / (this): a dropped
    // earlier set never took a reference, and the later one's replaceHeldComRef still
    // releases whatever the device actually holds, so refcounts stay balanced.
    //
    // COM LIFETIME: the deferral window must not contain the buffer's own destruction. A Release
    // that reaches zero traps, which drains the ring before it is dispatched, and a buffer whose
    // binding is dropped inside a drain dies only at its end (com-refs destroyUnreferenced).
    //
    // Cost: a deferred setter answers D3D_OK unconditionally, so a guest that checks
    // the HRESULT no longer sees D3DERR_INVALIDCALL for an unknown buffer pointer —
    // the same trade already accepted for SetTexture and SetVertexDeclaration.
    if (d3d9StreamRingEnabled()) {
        // SetStreamSource(this, StreamNumber, pStreamData, OffsetInBytes, Stride)
        dispatcher.registerWriteBufferFunction('d3d9', dev('SetStreamSource'), 5,
            setStreamSourceEntry, true, 0x3);

        // SetIndices(this, pIndexData)
        dispatcher.registerWriteBufferFunction('d3d9', dev('SetIndices'), 2,
            setIndicesEntry, true, 0x1);

        // SetStreamSourceFreq(this, StreamNumber, Setting) — scalar args, same key as SetStreamSource.
        // The divider only feeds the step mode of the next draw, and draws are barrier entries.
        dispatcher.registerWriteBufferFunction('d3d9', dev('SetStreamSourceFreq'), 3,
            setStreamSourceFreqEntry, true, 0x3);
    }

    // ── Draw calls on the ring (kill the per-draw OUT trap) ──────────────────
    // A draw does NOT need to be the trap that drains the ring: the ring drains at
    // the start of EVERY OUT trap (Present/EndScene/Lock/SetTransform/...), so a
    // buffered draw is applied — in program order, after every setter buffered
    // before it — no later than the next real trap (Present at the latest). What a
    // draw DOES need is barrier semantics inside the ring: it OBSERVES buffered
    // state, so the drain-side coalescer must not apply a later same-key setter
    // across it (barrier:true → per-segment coalesce keys in drainWriteBuffer).
    // DrawPrimitiveUP/DrawIndexedPrimitiveUP pass guest scratch pointers and have
    // their own capture-at-call trampolines below. The FastPath handlers above
    // remain the ring-overflow fallback.
    // Kill-switch (A/B, boot-time): globalThis.__noDrawWbuf.
    if (!(globalThis as any).__noDrawWbuf) {
        // DrawPrimitive(thisPtr, PrimitiveType, StartVertex, PrimitiveCount)
        dispatcher.registerWriteBufferFunction('d3d9', dev('DrawPrimitive'), 4,
            (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const device = devices.lookup(mem32[ptr >> 2]);
                if (device) device.drawPrimitive(mem32[(ptr + 4) >> 2], mem32[(ptr + 8) >> 2], mem32[(ptr + 12) >> 2]);
            }, true, 0, { barrier: true });

        // DrawIndexedPrimitive(thisPtr, PrimitiveType, BaseVertexIndex, MinVertexIndex, NumVertices, StartIndex, PrimitiveCount)
        // BaseVertexIndex is signed (| 0 matches the FastPath handler's getInt32).
        dispatcher.registerWriteBufferFunction('d3d9', dev('DrawIndexedPrimitive'), 7,
            (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const device = devices.lookup(mem32[ptr >> 2]);
                if (device) device.drawIndexedPrimitive(
                    mem32[(ptr + 4) >> 2], mem32[(ptr + 8) >> 2] | 0, mem32[(ptr + 12) >> 2],
                    mem32[(ptr + 16) >> 2], mem32[(ptr + 20) >> 2], mem32[(ptr + 24) >> 2]);
            }, true, 0, { barrier: true });

        // IDirect3DQuery9_Issue(thisPtr, dwIssueFlags): the boundary of a query is its place among
        // the draws, which the ring keeps, and GetData traps, so it finds every Issue before it
        // applied. It answers D3D_OK for any live query. The front runs it (`readsGuest`): the
        // query's state is there, and what the twin gets is the boundary that handler records.
        const issueArgs = [0, 0];
        baseOnly?.registerWriteBufferFunction('d3d9', 'IDirect3DQuery9_Issue', 2,
            (mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                issueArgs[0] = mem32[ptr >> 2]!;
                issueArgs[1] = mem32[(ptr + 4) >> 2]!;
                const hr = ordinaryHandler('IDirect3DQuery9_Issue')?.(NO_CONTEXT, mem8, issueArgs) as number;
                if ((hr & 0x80000000) !== 0) apiCensus.recordFailure('d3d9:IDirect3DQuery9_Issue', hr, 0);
            }, true, 0, { barrier: true, readsGuest: true });
    }

    // Buffer Lock/Unlock on the ring. The guest answers a NOOVERWRITE lock itself
    // (d3d-common/guest-buffer-lock.ts) and every other lock traps, which drains the ring
    // first. That is what lets an Unlock wait for the drain after ANY lock: nothing may
    // overwrite the bytes it copies before a trap has run it.
    // Kill-switch (A/B): globalThis.__noLockWbuf.
    if (typeof baseOnly?.registerMappedLockWriteBufferFunction === 'function') {
        for (const [iface, lockFn, unlockFn] of [
            ['IDirect3DVertexBuffer9', 'lockVertexBuffer', 'unlockVertexBuffer'],
            ['IDirect3DIndexBuffer9', 'lockIndexBuffer', 'unlockIndexBuffer'],
        ] as const) {
            // Lock(thisPtr, OffsetToLock, SizeToLock, ppbData, Flags)
            baseOnly.registerMappedLockWriteBufferFunction('d3d9', `${iface}_Lock`,
                (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                    const pBuf = mem32[ptr >> 2]!;
                    resourceToDevice.get(pBuf)?.[lockFn](
                        pBuf, mem32[(ptr + 4) >> 2]!, mem32[(ptr + 8) >> 2]!, mem32[(ptr + 16) >> 2]!);
                }, GUEST_BUFFER_LOCK);

            // Unlock(thisPtr)
            baseOnly.registerWriteBufferFunction('d3d9', `${iface}_Unlock`, 1,
                (mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                    const pBuf = mem32[ptr >> 2]!;
                    resourceToDevice.get(pBuf)?.[unlockFn](pBuf, mem8);
                }, true, 0, { barrier: true, readsGuest: true });
        }
    }
    // ── State-block Capture/Apply on the ring ────────────────────────────────
    // Both are barriers: Capture READS device state and Apply WRITES it, so the coalescer may
    // not move a setter across either.
    //
    // Program order alone is not enough for the setter shadows, which the guest compares at
    // CALL time: after a deferred Apply a setter would compare against the pre-Apply value,
    // skip, and leave the device with the block's value. So the trampolines move the block's
    // shadowed values themselves (state-block-shadow-list.ts), and only an Apply that cannot,
    // because its list is missing or stale, closes the owner gate until the drain below.
    // Kill-switch (A/B, boot-time): globalThis.__noStateBlockWbuf.
    if (baseOnly && !(globalThis as any).__noStateBlockWbuf
        && typeof baseOnly.registerShadowListWriteBufferFunction === 'function') {
        // IDirect3DStateBlock9_Capture(thisPtr)
        baseOnly.registerShadowListWriteBufferFunction('d3d9', 'IDirect3DStateBlock9_Capture',
            (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const pBlock = mem32[ptr >> 2]!;
                const block = stateBlocks.get(pBlock);
                const device = block ? devices.get(block.devicePtr) : null;
                if (block && device) captureStateBlock(pBlock, block, device);
            }, { mode: 'save', listField: D3D9_STATE_BLOCK_SHADOW_LIST_OFFSET }, { barrier: true });

        // IDirect3DStateBlock9_Apply(thisPtr)
        baseOnly.registerShadowListWriteBufferFunction('d3d9', 'IDirect3DStateBlock9_Apply',
            (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const pBlock = mem32[ptr >> 2]!;
                const block = stateBlocks.get(pBlock);
                const device = block ? devices.get(block.devicePtr) : null;
                if (block && device) device.applyStateBlockData(block);
                // Gate and list are guest memory: the front's, never the split render twin's.
                if (isD3D9SplitReplay()) return;
                if (block && device) attachStateBlockShadowList(pBlock, block, device);
                // The device wrote every real change into the tables, so they mirror it again.
                reopenSetterShadowGate();
            }, { mode: 'restore', listField: D3D9_STATE_BLOCK_SHADOW_LIST_OFFSET }, { barrier: true });
    }

    // ── Struct setters on the ring (capture-at-call trampolines) ─────────────
    // SetTransform/SetMaterial/SetLight/SetViewport/SetClipPlane pass pointer-to-
    // struct args the guest may reuse before drain — the trampoline copies the
    // struct bytes INTO the ring at call time; the drain handler reads them from
    // the ring (guest RAM), never from the original pointer. FastPath above stays
    // as the ring-overflow / bad-pointer fallback. Kill-switch: __noStructCapture.
    if (typeof dispatcher.registerStructCaptureWriteBufferFunction === 'function'
        && !(globalThis as any).__noStructCapture) {
        // SetTransform(this, State, pMatrix[16 floats]) — payload at ptr+12.
        // One scratch matrix for every call: setTransform copies it (tracker, state-block
        // journal, split recorder) and keeps no reference.
        const transformScratch = new Float32Array(16);
        const transformScratchBits = new Uint32Array(transformScratch.buffer);
        dispatcher.registerStructCaptureWriteBufferFunction('d3d9', dev('SetTransform'), 3, 2, 16,
            (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const device = devices.lookup(mem32[ptr >> 2]);
                if (!device) return;
                const w = (ptr + 12) >> 2;
                for (let i = 0; i < 16; i++) transformScratchBits[i] = mem32[w + i];
                device.setTransform(mem32[(ptr + 4) >> 2], transformScratch);
            });

        // SetMaterial(this, pMaterial[68 bytes = 17 dwords]) — payload at ptr+8.
        dispatcher.registerStructCaptureWriteBufferFunction('d3d9', dev('SetMaterial'), 2, 1, 17,
            (mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const device = devices.lookup(mem32[ptr >> 2]);
                if (device) device.setMaterial(mem8.subarray(ptr + 8, ptr + 8 + D3DMATERIAL9_SIZE));
            });

        // SetLight(this, Index, pLight[104 bytes = 26 dwords]) — payload at ptr+12.
        dispatcher.registerStructCaptureWriteBufferFunction('d3d9', dev('SetLight'), 3, 2, 26,
            (mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const device = devices.lookup(mem32[ptr >> 2]);
                if (device) device.setLight(mem32[(ptr + 4) >> 2], mem8.subarray(ptr + 12, ptr + 12 + D3DLIGHT9_SIZE));
            });

        // SetViewport(this, pViewport[24 bytes = 6 dwords]) — payload at ptr+8; the device
        // reads the D3DVIEWPORT9 from guest memory, so pass the ring address of the copy.
        dispatcher.registerStructCaptureWriteBufferFunction('d3d9', dev('SetViewport'), 2, 1, 6,
            (mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const device = devices.lookup(mem32[ptr >> 2]);
                if (device) device.setViewport(ptr + 8, mem8, true);
            });

        // SetScissorRect(this, pRect[4 LONGs]) — payload at ptr+8.
        dispatcher.registerStructCaptureWriteBufferFunction('d3d9', dev('SetScissorRect'), 2, 1, 4,
            (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const w = (ptr + 8) >> 2;
                devices.lookup(mem32[ptr >> 2])?.setScissorRect(
                    mem32[w]! | 0, mem32[w + 1]! | 0, mem32[w + 2]! | 0, mem32[w + 3]! | 0);
            });

        // SetClipPlane(this, Index, pPlane[4 floats]) — payload at ptr+12.
        dispatcher.registerStructCaptureWriteBufferFunction('d3d9', dev('SetClipPlane'), 3, 2, 4,
            (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const device = devices.lookup(mem32[ptr >> 2]);
                if (!device) return;
                const f = new Float32Array(4);
                const u = new Uint32Array(f.buffer);
                const w = (ptr + 12) >> 2;
                for (let i = 0; i < 4; i++) u[i] = mem32[w + i];
                device.setClipPlane(mem32[(ptr + 4) >> 2], f);
            });
    }

    // ── Integer and boolean shader constants on the ring (capture-at-call) ─────────
    // The trampoline takes only a range that fits the hardware bank, so the D3D_OK it answers is
    // the handler's own. Kill-switch: __noStructCapture, as for the captures above.
    if (typeof dispatcher.registerCountedCaptureWriteBufferFunction === 'function'
        && !(globalThis as any).__noStructCapture) {
        for (const [method, unitDwords, limit, apply] of [
            ['SetVertexShaderConstantI', 4, SHADER_INTEGER_REGISTER_COUNT, 'setVertexShaderConstantIFromArray'],
            ['SetVertexShaderConstantB', 1, SHADER_BOOLEAN_REGISTER_COUNT, 'setVertexShaderConstantBFromArray'],
            ['SetPixelShaderConstantI', 4, SHADER_INTEGER_REGISTER_COUNT, 'setPixelShaderConstantIFromArray'],
            ['SetPixelShaderConstantB', 1, SHADER_BOOLEAN_REGISTER_COUNT, 'setPixelShaderConstantBFromArray'],
        ] as const) {
            dispatcher.registerCountedCaptureWriteBufferFunction('d3d9', dev(method),
                { unitDwords, limit },
                (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                    devices.lookup(mem32[ptr >> 2])?.[apply](mem32[(ptr + 4) >> 2]!, countedCaptureInts(mem32, ptr));
                });
        }
    }

    // ── DrawPrimitiveUP / DrawIndexedPrimitiveUP on the ring (capture-at-call) ──
    // The trampolines compute the byte counts in x86 and copy the vertices (and
    // indices) into the ring; the drain passes the ring address of the captured
    // bytes to the device, which reads them synchronously. Barrier entries like
    // the scalar draws. Share the __noDrawWbuf kill-switch.
    if (typeof dispatcher.registerUpDrawWriteBufferFunction === 'function'
        && !(globalThis as any).__noDrawWbuf) {
        dispatcher.registerUpDrawWriteBufferFunction('d3d9', dev('DrawPrimitiveUP'),
            (mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const device = devices.lookup(mem32[ptr >> 2]);
                if (device) device.drawPrimitiveUP(
                    mem32[(ptr + 4) >> 2], mem32[(ptr + 8) >> 2], ptr + 20, mem32[(ptr + 12) >> 2], mem8);
            });

        // [this][primType][primCount][stride][byteCount][numVertices][indexFormat][indices][vertices]
        dispatcher.registerUpDrawWriteBufferFunction('d3d9', dev('DrawIndexedPrimitiveUP'),
            (mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const device = devices.lookup(mem32[ptr >> 2]);
                if (!device) return;
                const stride = mem32[(ptr + 12) >> 2]!, numVertices = mem32[(ptr + 20) >> 2]!;
                device.drawIndexedPrimitiveUP(
                    mem32[(ptr + 4) >> 2]!, 0, numVertices, mem32[(ptr + 8) >> 2]!,
                    ptr + 28, mem32[(ptr + 24) >> 2] === D3DFMT_INDEX32,
                    ptr + 20 + mem32[(ptr + 16) >> 2]! - numVertices * stride, stride,
                    { index: mem8, vertex: mem8 });
            }, true);
    }

    // Shader constants — WBUF with inline capture-at-call (dedicated trampoline).
    if (typeof dispatcher.registerShaderConstantWriteBufferFunction === 'function') {
        dispatcher.registerShaderConstantWriteBufferFunction('d3d9', dev('SetVertexShaderConstantF'),
            (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const device = devices.lookup(mem32[ptr >> 2]);
                if (device) device.setVertexShaderConstantFFromWbufRing(mem32, ptr);
            }, guestSetters ? D3D9_VS_SHADOW_REGISTERS : 0);
        dispatcher.registerShaderConstantWriteBufferFunction('d3d9', dev('SetPixelShaderConstantF'),
            (_mem8: Uint8Array, mem32: Uint32Array, ptr: number) => {
                const device = devices.lookup(mem32[ptr >> 2]);
                if (device) device.setPixelShaderConstantFFromWbufRing(mem32, ptr);
            }, guestSetters ? D3D9_PS_SHADOW_REGISTERS : 0);
    }

    // ── What a split front may put off (dispatcher.drainSplitRing) ───────────
    // Its setters only store state for someone to read back; its draws are only counted, and a
    // buffer lock, a query, a Clear or a change of attachments touches none of that state. Only
    // SetRenderTarget resets the viewport and the scissor rectangle, so those go first. State
    // blocks and every Get* of state stay unnamed: they read it, so all setters before them are
    // applied first.
    if (typeof dispatcher.registerSplitFrontPolicy === 'function') {
        type TakesEffect = NonNullable<SplitFrontHooks['takesEffect']>;
        const value = (mem32: Uint32Array, ptr: number): number => mem32[(ptr + 4) >> 2]!;
        // An unknown resource unbinds, but BeginStateBlock leaves it out of the block.
        const applied: TakesEffect = (mem32, ptr) => devices.lookup(mem32[ptr >> 2])?.isRecordingStateBlock() === false;
        const vertexShader: TakesEffect = (mem32, ptr) => value(mem32, ptr) === 0 || resolveVertexShaderComPtr(value(mem32, ptr)) !== null;
        const pixelShader: TakesEffect = (mem32, ptr) => value(mem32, ptr) === 0 || resolvePixelShaderComPtr(value(mem32, ptr)) !== null;
        // A NULL declaration leaves GetFVF alone, which a real one zeroes.
        const declaration: TakesEffect = (mem32, ptr) => value(mem32, ptr) !== 0 && resolveVertexDeclComPtr(value(mem32, ptr)) !== null;
        const fvf: TakesEffect = (mem32, ptr) => value(mem32, ptr) !== 0;
        const held = (method: string, counter: Parameters<typeof d3d9PerfAdd>[0] | null, takesEffect?: TakesEffect, resettable = false): void =>
            dispatcher.registerSplitFrontPolicy('d3d9', dev(method), 'held', {
                takesEffect, noteOverwritten: counter ? (count: number) => d3d9PerfAdd(counter, count) : undefined, resettable,
            } satisfies SplitFrontHooks);
        held('SetRenderState', 'setRenderState');
        held('SetSamplerState', 'setSamplerState');
        held('SetTextureStageState', 'setTextureStageState');
        held('SetTexture', 'setTexture', applied);
        held('SetStreamSource', 'setStreamSource', applied);
        held('SetIndices', 'setIndices', applied);
        held('SetVertexShader', 'setVertexShader', vertexShader);
        held('SetPixelShader', 'setPixelShader', pixelShader);
        held('SetVertexDeclaration', 'setVertexDeclaration', declaration);
        held('SetFVF', 'setFVF', fvf);
        held('SetVertexShaderConstantF', 'setVertexShaderConstantF');
        held('SetPixelShaderConstantF', 'setPixelShaderConstantF');
        held('SetStreamSourceFreq', null, (mem32, ptr) => streamSourceFreqArgsValid(value(mem32, ptr), mem32[(ptr + 8) >> 2]!));
        held('SetViewport', null, undefined, true);
        held('SetScissorRect', null, undefined, true);
        for (const method of ['LightEnable', 'SetTransform', 'SetMaterial', 'SetLight', 'SetClipPlane',
            'SetVertexShaderConstantI', 'SetVertexShaderConstantB', 'SetPixelShaderConstantI', 'SetPixelShaderConstantB']) {
            held(method, null);
        }
        for (const method of ['DrawPrimitive', 'DrawIndexedPrimitive']) {
            const indexed = method === 'DrawIndexedPrimitive';
            dispatcher.registerSplitFrontPolicy('d3d9', dev(method), 'independent', {
                tally: (devicePtr, count) => devices.lookup(devicePtr)?.noteFrontDraws(indexed, count),
            } satisfies SplitFrontHooks);
        }
        dispatcher.registerSplitFrontPolicy('d3d9', dev('SetRenderTarget'), 'independent', { resets: true });
        for (const method of ['DrawPrimitiveUP', 'DrawIndexedPrimitiveUP', 'Clear', 'BeginScene', 'EndScene', 'SetDepthStencilSurface']) {
            dispatcher.registerSplitFrontPolicy('d3d9', dev(method), 'independent');
        }
        for (const name of ['IDirect3DVertexBuffer9_Lock', 'IDirect3DVertexBuffer9_Unlock', 'IDirect3DIndexBuffer9_Lock',
            'IDirect3DIndexBuffer9_Unlock', 'IDirect3DQuery9_Issue', 'IDirect3DQuery9_GetData', 'IDirect3DTexture9_GetSurfaceLevel']) {
            baseOnly?.registerSplitFrontPolicy('d3d9', name, 'independent');
        }
    }

    // Arena-authoritative hot shape: exact alternating
    // SetVertexShaderConstantF -> DrawIndexedPrimitive runs. The dispatcher invokes this
    // transaction before either ordinary handler; false replays both entries unchanged.
    // Default on, with a live explicit kill switch for immediate A/B and recovery.
    if (typeof dispatcher.registerWriteBufferPairRun === 'function') {
        dispatcher.registerWriteBufferPairRun(
            'd3d9', dev('SetVertexShaderConstantF'),
            'd3d9', dev('DrawIndexedPrimitive'),
            (_mem8: Uint8Array, mem32: Uint32Array, startPtr: number, endPtr: number, pairCount: number,
                prefixConstantPtr?: number, prefixDrawPtr?: number): boolean => {
                if ((globalThis as { __noD3D9ArenaRuns?: boolean }).__noD3D9ArenaRuns === true) return false;
                const device = devices.get(mem32[(startPtr + 4) >> 2] >>> 0);
                return device?.tryDrawIndexedWbufRun(
                    mem32, startPtr, endPtr, pairCount, prefixConstantPtr, prefixDrawPtr,
                ) === true;
            },
        );
    }

    Logger.log(LogCategory.D3D9, 'Registered Tier-0 write-buffer stubs for scalar/stable-pointer D3D9 state setters and shader constants');
}
