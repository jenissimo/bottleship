/**
 * D3D8 FastPath registrations.
 *
 * Max Payne (and every in-game D3D8 title) drives the pipeline through D3D8 state
 * setters at ~240K calls/sec. Unlike the DDraw/D3D7 path (registerFastPathD3DFunctions,
 * ddraw/d3d/index.ts) and the D3D9 backend (registerFastPathD3D9Functions), the D3D8
 * backend had ZERO fast-path/WBUF registrations — so EVERY setter fell into the OUT-trap
 * slow path (_handlePortWriteSlow: module-base lookup on the return addr, ESP/EBP sanity,
 * WinAPI ring record, polling detector, virtual-time credit). A live profile of Max Payne
 * showed ~15% of worker self-time in _handlePortWriteSlow, ~85% of it D3D8 setters.
 *
 * These FastPath handlers read the args straight off the guest stack (esp+4+4*i, stdcall/
 * thiscall: this=arg0) and apply them, bypassing the slow-path prologue. They mirror the
 * thunk bodies in state.ts / device.ts EXACTLY — including the BeginStateBlock recording
 * branch (record-without-apply, real D3D8 semantics) — minus the eager diagnostic logging.
 * A handler that hits a bad pointer / missing device returns null to fall through to the
 * slow thunk (which keeps the full diagnostics).
 *
 * Phase 2 (follow-up) layers Tier-0 WBUF trampolines on top to kill the OUT trap itself,
 * mirroring d3d9/fast-path.ts; this file stays as the ring-overflow fallback for that.
 */

import { Logger, LogCategory } from '../../core/logger';
import type { HleDispatcher } from '../../core/thunking/thunk-dispatcher';
import { bindCooperativeGate } from '../../core/gpu/gpu-device-loss-contract';
import { sanitizeViewport } from '../../backends/webgpu/ddraw/types';
import { devices, resourceToDevice } from './shared-state';
import { validateLockRange } from './resources';
import { d3d8Census, noteD3D8BufferLock } from './census';
import { D3DLOCK_READONLY } from './lock-flags';
import { GUEST_BUFFER_LOCK } from '../d3d-common/guest-buffer-lock';
import { blankD3DLight, readD3DLight8, readD3DMaterial8 } from './state';
import { D3D8_MAX_STREAMS } from '../../backends/webgpu/d3d8/vsd-constants';
import {
    peekDxDepthStencilMatch,
    peekDxDeviceFormat,
    peekDxDeviceMultiSampleType,
} from '../../backends/webgpu/shared/dx-format-support';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DLIGHT8_SIZE = 104;

/** Call-time copies of a guest matrix / light: the device copies them into its own storage,
 *  so these setters allocate nothing outside state-block recording. */
// @transient(call-time scratch, fully rewritten before every use)
const transformScratch = new Float32Array(16);
const lightScratch = blankD3DLight();
// @transient(call-time scratch, fully rewritten before every use)
const drainTransform = new Float32Array(16);
// @transient(view of drainTransform)
const drainTransformBits = new Uint32Array(drainTransform.buffer);

export function registerFastPathD3D8Functions(dispatcher: HleDispatcher): void {
    if (!dispatcher || typeof dispatcher.registerFastPath !== 'function') return;

    // Debug no-op of the D3D8 debug runtime; retail does nothing with it. A constant-return
    // stub answers it in guest code with no trap at all. cdecl => the caller cleans the stack.
    if (typeof dispatcher.registerConstantReturnStub === 'function') {
        dispatcher.registerConstantReturnStub('d3d8', 'DebugSetMute', 0, 0);
    }
    if (typeof dispatcher.registerGatedReturnStub === 'function' && typeof dispatcher.setGatedReturn === 'function') {
        dispatcher.registerGatedReturnStub('d3d8', 'IDirect3DDevice8_TestCooperativeLevel', D3D_OK, 4);
        bindCooperativeGate('d3d8', open => dispatcher.setGatedReturn('d3d8', 'IDirect3DDevice8_TestCooperativeLevel', open));
    }

    // ── Capability queries (memo hits only) ──────────────────────────────────
    // Pure in their args and the runtime capability contracts; Max Payne re-asks them ~5K
    // times at boot. A MISS returns null so the first call for each key still takes the full
    // thunk (which logs it). Kill-switch (A/B, boot-time): globalThis.__noCapsMemo.
    if (!(globalThis as any).__noCapsMemo) {
        // CheckDeviceFormat(this, Adapter, DeviceType, AdapterFormat, Usage, RType, CheckFormat)
        dispatcher.registerFastPath('d3d8', 'IDirect3D8_CheckDeviceFormat',
            (esp: number, view: DataView): number | null => {
                return peekDxDeviceFormat(8,
                    view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 16, true),
                    view.getUint32(esp + 20, true), view.getUint32(esp + 24, true), view.getUint32(esp + 28, true));
            }, { trivial: true });

        // CheckDeviceMultiSampleType(this, Adapter, DeviceType, SurfaceFormat, Windowed,
        //                            MultiSampleType) — D3D8 has no pQualityLevels out-param.
        dispatcher.registerFastPath('d3d8', 'IDirect3D8_CheckDeviceMultiSampleType',
            (esp: number, view: DataView): number | null => {
                return peekDxDeviceMultiSampleType(8,
                    view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 16, true),
                    view.getUint32(esp + 20, true), view.getUint32(esp + 24, true));
            }, { trivial: true });

        // CheckDepthStencilMatch(this, Adapter, DeviceType, AdapterFormat, RTFormat, DSFormat)
        dispatcher.registerFastPath('d3d8', 'IDirect3D8_CheckDepthStencilMatch',
            (esp: number, view: DataView): number | null => {
                return peekDxDepthStencilMatch(8,
                    view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 16, true),
                    view.getUint32(esp + 20, true), view.getUint32(esp + 24, true));
            }, { trivial: true });
    }

    // IDirect3DDevice8_SetRenderState(this, State, Value)
    dispatcher.registerFastPath('d3d8', 'IDirect3DDevice8_SetRenderState',
        (esp: number, view: DataView): number | null => {
            const device = devices.get(view.getUint32(esp + 4, true));
            if (!device) return D3DERR_INVALIDCALL;
            const state = view.getUint32(esp + 8, true), value = view.getUint32(esp + 12, true);
            if (device.recordingStateBlock) { device.recordStateBlock({ op: 'renderState', state, value }); return D3D_OK; }
            device.setRenderState(state, value);
            return D3D_OK;
        }, { trivial: true });

    // IDirect3DDevice8_SetTextureStageState(this, Stage, Type, Value)
    dispatcher.registerFastPath('d3d8', 'IDirect3DDevice8_SetTextureStageState',
        (esp: number, view: DataView): number | null => {
            const device = devices.get(view.getUint32(esp + 4, true));
            if (!device) return D3DERR_INVALIDCALL;
            const stage = view.getUint32(esp + 8, true), type = view.getUint32(esp + 12, true), value = view.getUint32(esp + 16, true);
            if (device.recordingStateBlock) { device.recordStateBlock({ op: 'textureStageState', stage, type, value }); return D3D_OK; }
            device.setTextureStageState(stage, type, value);
            return D3D_OK;
        }, { trivial: true });

    // IDirect3DDevice8_SetTexture(this, Stage, pTexture) — resolve COM ptr → surface at call time.
    dispatcher.registerFastPath('d3d8', 'IDirect3DDevice8_SetTexture',
        (esp: number, view: DataView): number | null => {
            const device = devices.get(view.getUint32(esp + 4, true));
            if (!device) return D3DERR_INVALIDCALL;
            const stage = view.getUint32(esp + 8, true), texPtr = view.getUint32(esp + 12, true);
            if (device.recordingStateBlock) { device.recordStateBlock({ op: 'texture', stage, texPtr: texPtr >>> 0 }); return D3D_OK; }
            device.setTextureByPtr(stage, texPtr);
            return D3D_OK;
        }, { trivial: true });

    // IDirect3DDevice8_LightEnable(this, Index, Enable)
    dispatcher.registerFastPath('d3d8', 'IDirect3DDevice8_LightEnable',
        (esp: number, view: DataView): number | null => {
            const device = devices.get(view.getUint32(esp + 4, true));
            if (!device) return D3DERR_INVALIDCALL;
            const index = view.getUint32(esp + 8, true), enable = view.getUint32(esp + 12, true) !== 0;
            if (device.recordingStateBlock) { device.recordStateBlock({ op: 'lightEnable', index, enable }); return D3D_OK; }
            device.lightEnable(index, enable);
            return D3D_OK;
        }, { trivial: true });

    // IDirect3DDevice8_SetTransform(this, State, pMatrix[16 floats]) — capture-at-call
    // (pMatrix is guest scratch; copy the 16 floats out now).
    dispatcher.registerFastPath('d3d8', 'IDirect3DDevice8_SetTransform',
        (esp: number, view: DataView, mem: Uint8Array): number | null => {
            const device = devices.get(view.getUint32(esp + 4, true));
            if (!device) return D3DERR_INVALIDCALL;
            const state = view.getUint32(esp + 8, true), pMatrix = view.getUint32(esp + 12, true) >>> 0;
            if (!pMatrix || pMatrix + 64 > mem.length) return null; // bad ptr → slow thunk
            const matrix = transformScratch;
            for (let i = 0; i < 16; i++) matrix[i] = view.getFloat32(pMatrix + i * 4, true);
            if (device.recordingStateBlock) { device.recordStateBlock({ op: 'transform', state, matrix: new Float32Array(matrix) }); return D3D_OK; }
            device.setTransform(state, matrix);
            return D3D_OK;
        }, { trivial: true });

    // IDirect3DDevice8_SetStreamSource(this, StreamNumber, pStreamData, Stride) — D3D8 has NO OffsetInBytes.
    dispatcher.registerFastPath('d3d8', 'IDirect3DDevice8_SetStreamSource',
        (esp: number, view: DataView): number | null => {
            const device = devices.get(view.getUint32(esp + 4, true));
            if (!device) return D3DERR_INVALIDCALL;
            const streamNumber = view.getUint32(esp + 8, true) >>> 0;
            const vbPtr = view.getUint32(esp + 12, true) >>> 0;
            const stride = view.getUint32(esp + 16, true) >>> 0;
            if (streamNumber >= D3D8_MAX_STREAMS) {
                Logger.warn(LogCategory.SYSTEM, `D3D8 SetStreamSource: stream ${streamNumber} exceeds MaxStreams`);
                return D3DERR_INVALIDCALL;
            }
            if (vbPtr !== 0 && !device.vbData.has(vbPtr)) return null; // unknown VB → slow thunk (warns)
            if (device.recordingStateBlock) { device.recordStateBlock({ op: 'streamSource', stream: streamNumber, vb: vbPtr, stride }); return D3D_OK; }
            device.setStreamSource(streamNumber, vbPtr, stride);
            return D3D_OK;
        }, { trivial: true });

    // IDirect3DDevice8_SetIndices(this, pIndexData, BaseVertexIndex) — D3D8 folds BaseVertexIndex here.
    dispatcher.registerFastPath('d3d8', 'IDirect3DDevice8_SetIndices',
        (esp: number, view: DataView): number | null => {
            const device = devices.get(view.getUint32(esp + 4, true));
            if (!device) return D3DERR_INVALIDCALL;
            const ibPtr = view.getUint32(esp + 8, true) >>> 0;
            const baseVertex = view.getInt32(esp + 12, true);
            if (ibPtr !== 0 && !device.ibData.has(ibPtr)) return null; // unknown IB → slow thunk (warns)
            if (device.recordingStateBlock) { device.recordStateBlock({ op: 'indices', ib: ibPtr, baseVertex }); return D3D_OK; }
            device.setIndices(ibPtr, baseVertex);
            return D3D_OK;
        }, { trivial: true });

    // IDirect3DDevice8_SetVertexShader(this, Handle) — D3D8 quirk: FVF token (bit0 clear) or shader handle (bit0 set).
    dispatcher.registerFastPath('d3d8', 'IDirect3DDevice8_SetVertexShader',
        (esp: number, view: DataView): number | null => {
            const device = devices.get(view.getUint32(esp + 4, true));
            if (!device) return D3DERR_INVALIDCALL;
            const token = view.getUint32(esp + 8, true) >>> 0;
            if (device.recordingStateBlock) {
                if ((token & 0x1) !== 0 && !device.shaders.getVsObject(token)) return D3DERR_INVALIDCALL;
                device.recordStateBlock({ op: 'vertexShader', token });
                return D3D_OK;
            }
            if ((token & 0x1) === 0) { device.setFVF(token); return D3D_OK; }
            return device.setVertexShaderHandle(token);
        }, { trivial: true });

    // IDirect3DDevice8_SetViewport(this, pViewport) — capture-at-call (fit-checked against the active RT).
    dispatcher.registerFastPath('d3d8', 'IDirect3DDevice8_SetViewport',
        (esp: number, view: DataView, mem: Uint8Array): number | null => {
            const device = devices.get(view.getUint32(esp + 4, true));
            if (!device) return D3DERR_INVALIDCALL;
            const pVP = view.getUint32(esp + 8, true) >>> 0;
            if (!pVP || pVP + 24 > mem.length) return null; // bad ptr → slow thunk
            const rt = device.activeRenderTarget;
            const x = view.getUint32(pVP + 0, true);
            const y = view.getUint32(pVP + 4, true);
            const width = view.getUint32(pVP + 8, true);
            const height = view.getUint32(pVP + 12, true);
            // A viewport that does not fit the active render target is rejected and leaves
            // the current one in place; the slow thunk owns that answer and its diagnostic.
            if (x > rt.width || width > rt.width - x || y > rt.height || height > rt.height - y) return null;
            const vp = sanitizeViewport({
                x, y, width, height,
                minZ: view.getFloat32(pVP + 16, true),
                maxZ: view.getFloat32(pVP + 20, true),
            }, rt.width, rt.height);
            d3d8Census.setViewport++;
            if (device.recordingStateBlock) { device.recordStateBlock({ op: 'viewport', vp }); return D3D_OK; }
            device.setViewportValues(vp);
            return D3D_OK;
        }, { trivial: true });

    // ── Draws on the FastPath (kill the slow-path prologue; ring/barrier comes in Phase 2) ──
    // IDirect3DDevice8_DrawPrimitive(this, PrimitiveType, StartVertex, PrimitiveCount)
    dispatcher.registerFastPath('d3d8', 'IDirect3DDevice8_DrawPrimitive',
        (esp: number, view: DataView): number | null => {
            const device = devices.get(view.getUint32(esp + 4, true));
            if (!device) return D3DERR_INVALIDCALL;
            return device.drawPrimitive(view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 16, true));
        });

    // IDirect3DDevice8_DrawIndexedPrimitive(this, PrimType, MinIndex, NumVertices, StartIndex, PrimCount)
    dispatcher.registerFastPath('d3d8', 'IDirect3DDevice8_DrawIndexedPrimitive',
        (esp: number, view: DataView): number | null => {
            const device = devices.get(view.getUint32(esp + 4, true));
            if (!device) return D3DERR_INVALIDCALL;
            return device.drawIndexedPrimitive(
                view.getUint32(esp + 8, true), view.getUint32(esp + 12, true), view.getUint32(esp + 16, true),
                view.getUint32(esp + 20, true), view.getUint32(esp + 24, true));
        });

    // ── per-DRAW buffer traffic ────────────────────────────────────────────────
    // These answer the locks the guest-side trampoline below sends here (DISCARD, plain,
    // READONLY, errors) and a full ring.
    // Finish the same write generation at Unlock on every path.

    // IDirect3DVertexBuffer8_Lock(this, Offset, Size, ppData, Flags)
    dispatcher.registerFastPath('d3d8', 'IDirect3DVertexBuffer8_Lock',
        (esp: number, view: DataView, mem: Uint8Array): number | null => {
            const pVB = view.getUint32(esp + 4, true);
            const offset = view.getUint32(esp + 8, true);
            const size = view.getUint32(esp + 12, true);
            const ppData = view.getUint32(esp + 16, true) >>> 0;
            const device = resourceToDevice.get(pVB);
            if (!device) return D3DERR_INVALIDCALL;
            if (!ppData) return D3DERR_INVALIDCALL;
            const vb = device.vbData.get(pVB);
            if (!vb) return D3DERR_INVALIDCALL;
            // Out of range, or an out-param we would have to validate against the region
            // map, falls through to the slow thunk — it owns Mem.writeUint32 and the
            // diagnostic. A raw view write past the end of guest memory would throw.
            const vbLock = validateLockRange(vb.size, offset, size);
            if (vbLock === null) return null;
            if (ppData + 4 > mem.length) return null;
            view.setUint32(ppData, (vb.guestPtr + offset) >>> 0, true);
            const flags = view.getUint32(esp + 20, true);
            noteD3D8BufferLock(false, flags);
            // The upload path keys on this mark, so a fast path that skipped it would leave
            // the buffer's new vertices on the CPU side and draw the previous frame's.
            if ((flags & D3DLOCK_READONLY) === 0) {
                device.markBufferDirty("vb", pVB, offset, vbLock, vb.size, flags);
            }
            return D3D_OK;
        }, { trivial: true });

    // IDirect3DIndexBuffer8_Lock(this, Offset, Size, ppData, Flags)
    dispatcher.registerFastPath('d3d8', 'IDirect3DIndexBuffer8_Lock',
        (esp: number, view: DataView, mem: Uint8Array): number | null => {
            const pIB = view.getUint32(esp + 4, true);
            const offset = view.getUint32(esp + 8, true);
            const size = view.getUint32(esp + 12, true);
            const ppData = view.getUint32(esp + 16, true) >>> 0;
            const device = resourceToDevice.get(pIB);
            if (!device) return D3DERR_INVALIDCALL;
            if (!ppData) return D3DERR_INVALIDCALL;
            const ib = device.ibData.get(pIB);
            if (!ib) return D3DERR_INVALIDCALL;
            const ibLock = validateLockRange(ib.size, offset, size);
            if (ibLock === null) return null;
            if (ppData + 4 > mem.length) return null;
            view.setUint32(ppData, (ib.guestPtr + offset) >>> 0, true);
            const flags = view.getUint32(esp + 20, true);
            noteD3D8BufferLock(true, flags);
            if ((flags & D3DLOCK_READONLY) === 0) {
                device.markBufferDirty("ib", pIB, offset, ibLock, ib.size, flags);
            }
            return D3D_OK;
        }, { trivial: true });

    dispatcher.registerFastPath('d3d8', 'IDirect3DVertexBuffer8_Unlock',
        (esp: number, view: DataView): number => {
            const ptr = view.getUint32(esp + 4, true);
            d3d8Census.vbUnlocks++;
            resourceToDevice.get(ptr)?.unlockGeometryBuffer("vb", ptr);
            return D3D_OK;
        }, { trivial: true });
    dispatcher.registerFastPath('d3d8', 'IDirect3DIndexBuffer8_Unlock',
        (esp: number, view: DataView): number => {
            const ptr = view.getUint32(esp + 4, true);
            d3d8Census.ibUnlocks++;
            resourceToDevice.get(ptr)?.unlockGeometryBuffer("ib", ptr);
            return D3D_OK;
        }, { trivial: true });

    // IDirect3DDevice8_SetLight(this, Index, pLight) — reads the guest D3DLIGHT8 through
    // the same reader the thunk uses (state.ts readD3DLight8), so the two cannot drift.
    dispatcher.registerFastPath('d3d8', 'IDirect3DDevice8_SetLight',
        (esp: number, view: DataView, mem: Uint8Array): number | null => {
            const device = devices.get(view.getUint32(esp + 4, true));
            if (!device) return D3DERR_INVALIDCALL;
            const index = view.getUint32(esp + 8, true);
            const pLight = view.getUint32(esp + 12, true) >>> 0;
            if (!pLight) return D3DERR_INVALIDCALL;
            if (pLight + D3DLIGHT8_SIZE > mem.length) return null; // bad ptr → slow thunk
            if (device.recordingStateBlock) { device.recordStateBlock({ op: 'light', index, light: readD3DLight8(view, pLight) }); return D3D_OK; }
            device.setLight(index, readD3DLight8(view, pLight, lightScratch));
            return D3D_OK;
        }, { trivial: true });

    // =========================================================================
    // Phase 2 — Tier-0 write-buffer (WBUF) trampolines. The OUT-trap stub is patched
    // to a JMP trampoline that writes [funcId, args…] to a ring in THUNK_DATA; the ring
    // is drained at the START of every OUT trap (handlePortWrite → drainWriteBuffer), so
    // all buffered state is applied before any trapped call (Present/BeginScene/Lock/…)
    // or buffered draw observes it. This kills the per-setter OUT trap entirely — the
    // setters run as JIT'd guest trampolines, and JS only runs once per drain.
    //
    // Recording (BeginStateBlock) is correct because the drain handlers call the SAME
    // device methods as the thunk/FastPath, and recording now lives INSIDE those device
    // methods (d3d8-device-adapter.ts) — the WBUF drain journals without applying while a
    // block records. Begin/EndStateBlock are themselves OUT traps that drain first, so a
    // setter buffered during recording is journaled before EndStateBlock closes the block.
    //
    // WBUF-safe setters take scalar or STABLE-pointer args (VB/IB/texture COM ptrs): the
    // deref-at-drain reads the same value a call-time deref would. SetTransform passes a
    // scratch pointer the guest may reuse before drain, so it rides a struct-capture
    // trampoline that copies the 16 matrix floats INTO the ring at call time.
    //
    // Kill-switch (A/B, boot-time): globalThis.__noD3D8Wbuf. FastPath handlers above stay
    // registered as the ring-overflow / bad-pointer fallback.
    // =========================================================================
    if (typeof dispatcher.registerWriteBufferFunction !== 'function' || (globalThis as any).__noD3D8Wbuf) {
        Logger.log(LogCategory.SYSTEM, '[D3D8] Registered fast paths for hot device setters + draws (WBUF off)');
        return;
    }

    // SetRenderState (3 args) — coalesce slot = (this, State).
    dispatcher.registerWriteBufferFunction('d3d8', 'IDirect3DDevice8_SetRenderState', 3,
        (_m8: Uint8Array, m32: Uint32Array, ptr: number) => {
            const d = devices.get(m32[ptr >> 2]);
            if (d) d.setRenderState(m32[(ptr + 4) >> 2], m32[(ptr + 8) >> 2]);
        }, true, 0x3);

    // SetTextureStageState (4 args) — coalesce slot = (this, Stage, Type).
    dispatcher.registerWriteBufferFunction('d3d8', 'IDirect3DDevice8_SetTextureStageState', 4,
        (_m8: Uint8Array, m32: Uint32Array, ptr: number) => {
            const d = devices.get(m32[ptr >> 2]);
            if (d) d.setTextureStageState(m32[(ptr + 4) >> 2], m32[(ptr + 8) >> 2], m32[(ptr + 12) >> 2]);
        }, true, 0x7);

    // SetTexture (3 args) — stable COM ptr; resolve → surface at drain. Slot = (this, Stage).
    dispatcher.registerWriteBufferFunction('d3d8', 'IDirect3DDevice8_SetTexture', 3,
        (_m8: Uint8Array, m32: Uint32Array, ptr: number) => {
            const d = devices.get(m32[ptr >> 2]);
            if (!d) return;
            d.setTextureByPtr(m32[(ptr + 4) >> 2], m32[(ptr + 8) >> 2] >>> 0);
        }, true, 0x3);

    // LightEnable (3 args) — coalesce slot = (this, Index).
    dispatcher.registerWriteBufferFunction('d3d8', 'IDirect3DDevice8_LightEnable', 3,
        (_m8: Uint8Array, m32: Uint32Array, ptr: number) => {
            const d = devices.get(m32[ptr >> 2]);
            if (d) d.lightEnable(m32[(ptr + 4) >> 2], m32[(ptr + 8) >> 2] !== 0);
        }, true, 0x3);

    // SetStreamSource (4 args: this, Stream, pVB, Stride — D3D8 has NO Offset). Slot = (this, Stream).
    dispatcher.registerWriteBufferFunction('d3d8', 'IDirect3DDevice8_SetStreamSource', 4,
        (_m8: Uint8Array, m32: Uint32Array, ptr: number) => {
            const d = devices.get(m32[ptr >> 2]);
            if (d) d.setStreamSource(m32[(ptr + 4) >> 2] >>> 0, m32[(ptr + 8) >> 2] >>> 0, m32[(ptr + 12) >> 2] >>> 0);
        }, true, 0x3);

    // SetIndices (3 args: this, pIB, BaseVertexIndex). Slot = (this) — last binding wins.
    dispatcher.registerWriteBufferFunction('d3d8', 'IDirect3DDevice8_SetIndices', 3,
        (_m8: Uint8Array, m32: Uint32Array, ptr: number) => {
            const d = devices.get(m32[ptr >> 2]);
            if (d) d.setIndices(m32[(ptr + 4) >> 2] >>> 0, m32[(ptr + 8) >> 2] | 0);
        }, true, 0x1);

    // ── Draws on the ring (barrier: observes buffered state, blocks cross-draw coalescing) ──
    // DrawPrimitive(this, PrimitiveType, StartVertex, PrimitiveCount)
    dispatcher.registerWriteBufferFunction('d3d8', 'IDirect3DDevice8_DrawPrimitive', 4,
        (_m8: Uint8Array, m32: Uint32Array, ptr: number) => {
            const d = devices.get(m32[ptr >> 2]);
            if (d) d.drawPrimitive(m32[(ptr + 4) >> 2], m32[(ptr + 8) >> 2], m32[(ptr + 12) >> 2]);
        }, true, 0, { barrier: true });

    // DrawIndexedPrimitive(this, PrimType, MinIndex, NumVertices, StartIndex, PrimCount)
    dispatcher.registerWriteBufferFunction('d3d8', 'IDirect3DDevice8_DrawIndexedPrimitive', 6,
        (_m8: Uint8Array, m32: Uint32Array, ptr: number) => {
            const d = devices.get(m32[ptr >> 2]);
            if (d) d.drawIndexedPrimitive(
                m32[(ptr + 4) >> 2], m32[(ptr + 8) >> 2], m32[(ptr + 12) >> 2],
                m32[(ptr + 16) >> 2], m32[(ptr + 20) >> 2]);
        }, true, 0, { barrier: true });

    // Buffer Lock/Unlock on the ring: the guest answers a NOOVERWRITE lock itself
    // (d3d-common/guest-buffer-lock.ts), every other lock traps and drains the ring first, so
    // the bytes an Unlock hands on are still the caller's when the drain runs it.
    // Kill-switch (A/B): globalThis.__noLockWbuf.
    if (typeof dispatcher.registerMappedLockWriteBufferFunction === 'function') {
        for (const [iface, kind] of [['IDirect3DVertexBuffer8', 'vb'], ['IDirect3DIndexBuffer8', 'ib']] as const) {
            // Lock(this, Offset, Size, ppData, Flags)
            dispatcher.registerMappedLockWriteBufferFunction('d3d8', `${iface}_Lock`,
                (_m8: Uint8Array, m32: Uint32Array, ptr: number) => {
                    const pBuf = m32[ptr >> 2]!;
                    const d = resourceToDevice.get(pBuf);
                    const buf = kind === 'vb' ? d?.vbData.get(pBuf) : d?.ibData.get(pBuf);
                    if (!d || !buf) return;
                    const offset = m32[(ptr + 4) >> 2]!;
                    const size = validateLockRange(buf.size, offset, m32[(ptr + 8) >> 2]!);
                    if (size === null) return;
                    const flags = m32[(ptr + 16) >> 2]!;
                    noteD3D8BufferLock(kind === 'ib', flags);
                    d.markBufferDirty(kind, pBuf, offset, size, buf.size, flags);
                }, GUEST_BUFFER_LOCK);

            // Unlock(this)
            dispatcher.registerWriteBufferFunction('d3d8', `${iface}_Unlock`, 1,
                (_m8: Uint8Array, m32: Uint32Array, ptr: number) => {
                    const pBuf = m32[ptr >> 2]!;
                    if (kind === 'vb') d3d8Census.vbUnlocks++;
                    else d3d8Census.ibUnlocks++;
                    resourceToDevice.get(pBuf)?.unlockGeometryBuffer(kind, pBuf);
                }, true, 0, { barrier: true, readsGuest: true });
        }
    }
    // SetTransform (this, State, pMatrix[16 floats]) — capture-at-call (pMatrix is guest
    // scratch). Ring layout: this@+0, State@+4, pMatrix-ptr@+8, payload floats@+12.
    if (typeof dispatcher.registerStructCaptureWriteBufferFunction === 'function') {
        dispatcher.registerStructCaptureWriteBufferFunction('d3d8', 'IDirect3DDevice8_SetTransform', 3, 2, 16,
            (_m8: Uint8Array, m32: Uint32Array, ptr: number) => {
                const d = devices.get(m32[ptr >> 2]);
                if (!d) return;
                const w = (ptr + 12) >> 2;
                for (let i = 0; i < 16; i++) drainTransformBits[i] = m32[w + i];
                d.setTransform(m32[(ptr + 4) >> 2], drainTransform);
            });

        // The other struct setters answer D3D_OK for every non-null pointer, which is what the
        // trampoline answers; a null pointer takes the OUT trap and gets the thunk's error.
        // Each mirrors its thunk in state.ts, recording branch included.
        // SetMaterial (this, pMaterial[17 floats]) — payload@+8.
        dispatcher.registerStructCaptureWriteBufferFunction('d3d8', 'IDirect3DDevice8_SetMaterial', 2, 1, 17,
            (m8: Uint8Array, m32: Uint32Array, ptr: number) => {
                const d = devices.get(m32[ptr >> 2]);
                if (!d) return;
                const mat = readD3DMaterial8(new DataView(m8.buffer, m8.byteOffset, m8.byteLength), ptr + 8);
                if (d.recordingStateBlock) d.recordStateBlock({ op: 'material', mat });
                else d.setMaterial(mat);
            });

        // SetLight (this, Index, pLight[26 dwords]) — payload@+12.
        dispatcher.registerStructCaptureWriteBufferFunction('d3d8', 'IDirect3DDevice8_SetLight', 3, 2, D3DLIGHT8_SIZE >> 2,
            (m8: Uint8Array, m32: Uint32Array, ptr: number) => {
                const d = devices.get(m32[ptr >> 2]);
                if (!d) return;
                const view = new DataView(m8.buffer, m8.byteOffset, m8.byteLength);
                const index = m32[(ptr + 4) >> 2];
                if (d.recordingStateBlock) d.recordStateBlock({ op: 'light', index, light: readD3DLight8(view, ptr + 12) });
                else d.setLight(index, readD3DLight8(view, ptr + 12, lightScratch));
            });

        // SetClipPlane (this, Index, pPlane[4 floats]) — payload@+12.
        dispatcher.registerStructCaptureWriteBufferFunction('d3d8', 'IDirect3DDevice8_SetClipPlane', 3, 2, 4,
            (_m8: Uint8Array, m32: Uint32Array, ptr: number) => {
                const d = devices.get(m32[ptr >> 2]);
                if (!d) return;
                const plane = new Float32Array(4);
                new Uint32Array(plane.buffer).set(m32.subarray((ptr + 12) >> 2, ((ptr + 12) >> 2) + 4));
                const index = m32[(ptr + 4) >> 2] >>> 0;
                if (d.recordingStateBlock) d.recordStateBlock({ op: 'clipPlane', index, plane });
                else d.setClipPlane(index, plane);
            });
    }

    Logger.log(LogCategory.SYSTEM, '[D3D8] Registered fast paths + Tier-0 WBUF for hot device setters + draws');
}
