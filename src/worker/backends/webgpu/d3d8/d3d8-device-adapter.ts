/**
 * D3D8 Device Adapter — holds D3D8 state, delegates rendering to FFPRenderer.
 *
 * This is NOT a copy of the renderer. It's a ~300 line adapter that:
 * 1. Holds D3D8 state (render states, TSS, transforms, bound textures, viewport)
 * 2. On draw calls, resolves state into FFPRenderer parameters and calls through
 */

import { DDrawWebGPUExecutor, ffpEncoderSubmitStats } from '../ddraw/ddraw-backend-executor';
import { finishDrawCommands } from '../ddraw/compute/vertex-prepass';
import { ffpRetainedIndexStats, ffpRetainedVertexStats, retainedVertexMode, reuseRetainedGeometry,
    type RetainedGeometryKey } from '../ddraw/retained-geometry';
import { directVertexBytes, makeDirectVertexLayout, type DirectVertexLayout, type DirectVertexStreams } from '../ddraw/direct-vertex-input';
import type { DirectDrawSurfaceState, RenderSurface, BitmapTextureSurface } from '../../../modules/ddraw/com-objects';
import {
    convertRGBAToSurface, convertSurfaceToRGBA, detectPixelFormat, PixelFormat, type FormatInfo,
} from '../../../modules/ddraw/gpu-texture-utils';
import { clipLockRect, regionOfBox, type LockRect } from '../../../modules/ddraw/readback-region';
import { compareStaleServe } from '../../../modules/ddraw/lock-flags';
import { GpuWriteLedger } from '../../../core/gpu/gpu-write-ledger';
import {
    readTextureRegion, readbackTexelBytes, releaseReadbackStaging, type TextureRegion,
} from '../shared/gpu-readback';
import type { Viewport } from '../ddraw/types';
import { sanitizeViewport } from '../ddraw/types';
import { recordGpuError } from '../../../core/gpu-error-log';
import { registerGpuDeviceObserver } from '../../../core/gpu/gpu-device-lifecycle';
import { registerDDrawSurfaceSource } from '../../../modules/ddraw/surface-device-loss';
import type { RenderActive } from '../../../runtime/runtime-services';
import { createRenderTarget, createTextureSurface } from '../shared/surface-factory';
import { createPresentPlan, resolvePresentPlan, type PresentRegion } from '../shared/present-region';
import { decodeD3DTextureToRgba8, getD3DTextureLayout, D3DFMT_P8, D3DFMT_A8P8 } from '../shared/texture-formats';
import { TexturePaletteStore } from '../shared/texture-palette-store';
import { D3DTEXF_NONE, D3DTEXF_POINT } from './d3d8-sampler';
import { Logger, LogCategory } from '../../../core/logger';
import * as frameCapture from '../../../modules/ddraw/frame-capture';
import { System } from '../../../core/system';
import { framePacer, decodeD3DPresentInterval, PRESENT_INTERVAL_ONE } from '../../../core/frame-pacer';
import { frameProfiler } from '../../../core/frame-profiler';
import { profiler } from '../../../core/profiler';
import { statsOverlay } from '../../../core/stats-overlay';
import { WebGPUBackend } from '../webgpu-backend';
import { alignUploadRange, noteBufferUpload, noteGuestBufferWrite, noteUploadReason } from '../buffer-upload';
import { PassBufferReads, SpareBuffers } from '../pass-buffer-reads';
import { D3DLOCK_DISCARD, D3DLOCK_NOOVERWRITE } from '../../../modules/d3d-common/lock-flags';
import { EmulatorConfig } from '../../../core/emulator-config-manager';
import { getOverlayCompositePlan } from '../../../modules/user32/dialog-overlay';
import { getVideoPlanePlan, notifyVideoPlaneComposited } from '../../../video/video-plane-policy';
import { presentD3D8FrameToCanvas } from './d3d8-screen';
import { D3D9FrameVehicle, type D3D9FrameSink } from '../d3d9/d3d9-frame-handoff';
import type { RemoteTwinScreen } from '../../../render/split/types';
import {
    D3DRENDERSTATE_ALPHABLENDENABLE,
    D3DRENDERSTATE_ALPHAFUNC,
    D3DRENDERSTATE_ALPHAREF,
    D3DRENDERSTATE_ALPHATESTENABLE,
    D3DRENDERSTATE_AMBIENT,
    D3DRENDERSTATE_COLORKEYENABLE,
    D3DRENDERSTATE_CULLMODE,
    D3DRENDERSTATE_DESTBLEND,
    D3DRENDERSTATE_DITHERENABLE,
    D3DRENDERSTATE_FILLMODE,
    D3DRENDERSTATE_FOGENABLE,
    D3DRENDERSTATE_FOGTABLEMODE,
    D3DRENDERSTATE_FOGVERTEXMODE,
    D3DRENDERSTATE_FOGSTART,
    D3DRENDERSTATE_FOGEND,
    D3DRENDERSTATE_FOGDENSITY,
    D3DRENDERSTATE_LIGHTING,
    D3DRENDERSTATE_POINTSIZE,
    D3DRENDERSTATE_POINTSIZE_MIN,
    D3DRENDERSTATE_POINTSIZE_MAX,
    D3DRENDERSTATE_POINTSCALE_A,
    D3DRENDERSTATE_SHADEMODE,
    D3DRENDERSTATE_SPECULARENABLE,
    D3DRENDERSTATE_SRCBLEND,
    D3DRENDERSTATE_STENCILMASK,
    D3DRENDERSTATE_STENCILENABLE,
    D3DRENDERSTATE_STENCILFAIL,
    D3DRENDERSTATE_STENCILZFAIL,
    D3DRENDERSTATE_STENCILPASS,
    D3DRENDERSTATE_STENCILFUNC,
    D3DRENDERSTATE_STENCILREF,
    D3DSTENCILOP_KEEP,
    D3DRENDERSTATE_STENCILWRITEMASK,
    D3DRENDERSTATE_TEXTUREFACTOR,
    D3DRENDERSTATE_ZENABLE,
    D3DRENDERSTATE_ZFUNC,
    D3DRENDERSTATE_ZWRITEENABLE,
    D3DRENDERSTATE_DIFFUSEMATERIALSOURCE,
    D3DRENDERSTATE_AMBIENTMATERIALSOURCE,
    D3DRENDERSTATE_SPECULARMATERIALSOURCE,
    D3DRENDERSTATE_EMISSIVEMATERIALSOURCE,
    D3DRENDERSTATE_COLORVERTEX,
    D3DRENDERSTATE_LOCALVIEWER,
    D3DTADDRESS_WRAP,
    D3DTA_DIFFUSE,
    D3DTA_CURRENT,
    D3DTA_TEXTURE,
    D3DBLEND_ONE,
    D3DBLEND_ZERO,
    D3DCMP_ALWAYS,
    D3DCMP_LESSEQUAL,
    D3DCULL_CCW,
    D3DFILL_SOLID,
    D3DFOG_NONE,
    D3DSHADE_GOURAUD,
    D3DTOP_DISABLE,
    D3DTOP_MODULATE,
    D3DTOP_SELECTARG1,
    D3DTSS_ADDRESSU,
    D3DTSS_ADDRESSV,
    D3DTSS_ALPHAARG1,
    D3DTSS_ALPHAARG0,
    D3DTSS_ALPHAARG2,
    D3DTSS_ALPHAOP,
    D3DTSS_COLORARG1,
    D3DTSS_COLORARG0,
    D3DTSS_COLORARG2,
    D3DTSS_COLOROP,
    D3DTSS_MAGFILTER,
    D3DTSS_MIPFILTER,
    D3DTSS_MINFILTER,
    D3DTSS_TEXCOORDINDEX,
    D3DTSS_TEXTURETRANSFORMFLAGS,
    D3DZB_FALSE,
    D3DZB_TRUE,
    D3DRENDERSTATE_VERTEXBLEND,
    D3DRENDERSTATE_INDEXEDVERTEXBLENDENABLE,
    D3DVBF_1WEIGHTS,
    D3DVBF_2WEIGHTS,
    D3DVBF_3WEIGHTS,
    D3DFVF_POSITION_MASK,
    D3DFVF_XYZB1,
    D3DFVF_XYZB2,
    D3DFVF_XYZB3,
    D3DFVF_XYZB4,
    D3DFVF_XYZB5,
    D3DFVF_LASTBETA_UBYTE4,
    D3DVBF_0WEIGHTS,
    DDSCAPS_MIPMAP,
} from '../../../modules/ddraw/constants';
import { resolveDxMsaaPolicy } from '../shared/msaa-policy';
import { D3DERR_NOTAVAILABLE } from '../shared/dx-format-support';
import { FFPLightingSource, FFPLightingState } from '../../../modules/ddraw/d3d/ffp-lighting';
import { D3DMaterial7Data, D3DLight7Data, createDefaultMaterial } from '../../../modules/ddraw/d3d/types';
import { RGBA } from '../ddraw/types';
import { computeFvfStride } from '../ddraw/compute/vertex-converter';
import type { VertexBlendInput } from '../ddraw/compute/vertex-converter';
import { MAX_FFP_SAMPLED_STAGES } from '../ddraw/ffp-stages';
import { D3D8ShaderRegistry, D3D8VsObject } from './d3d8-shader-registry';
import { D3D8ProgrammableRenderer } from './d3d8-programmable-draw';
import { retainBuffer, releaseBuffer } from "../../../modules/d3d8/buffer-lifetime";
import { d3d8Census } from "../../../modules/d3d8/census";
import { checkDrawSource, noteSourceLock, noteSourceUnlock, sourceCheckEnabled } from "./d3d8-source-check";
import { KeyedStateBlockRecorder } from '../shared/state-block-recorder';
import type { D3D8StateBlockEntry } from './d3d8-state-block';
import {
    D3DSBT_ALL,
    D3DSBT_PIXELSTATE,
    D3DSBT_VERTEXSTATE,
    applyD3D8StateBlockEntries,
    captureD3D8StateToEntries,
    cloneD3DLight,
    copyD3DLight,
    d3d8EntryKey,
    refreshD3D8CapturedEntries,
} from './d3d8-state-block';
import { declToSyntheticFvf, DeclStreamCopy } from './decl-to-ffp';
import { isValidAddress } from '../../../core/memory/address-guard';
import {
    collectExtraStreamBindings, declStreamMask, MAX_VERTEX_STREAMS, slotsInMask, type StreamVertexBinding,
} from '../shared/vertex-streams';
import { D3D8FfpVertexPlanner, type FfpVertexPlan } from './d3d8-draw-planner';
import type { SplitDevice, SplitRole, SplitTextureFetch } from '../../../render/split/types';
import type { RemoteGpuLifecycle } from '../../../render/split/remote-state';
import { guestMemoryBytes, type GuestBytes } from '../../../core/memory/guest-bytes';
import { D3D8TwinArena } from './d3d8-twin-arena';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DPT_TRIANGLEFAN = 6;
const D3DUSAGE_DYNAMIC = 0x200;

/** Replaced buffer copies one batch may hold; a Lock that finds more submits the batch first. */
const REPLACED_BYTES_MAX = 32 * 1024 * 1024;

// D3D transform types
const D3DTS_VIEW       = 2;
const D3DTS_PROJECTION = 3;
const D3DTS_WORLD      = 256; // 0x100
const D3DTS_TEXTURE0   = 16;  // D3DTS_TEXTURE0..7 = 16..23

// D3D8-only render states (d3d8types.h) — D3D7's enum stops at 152, so they have no
// entry in the shared ddraw constants the rest of this adapter imports.
const D3DRENDERSTATE_COLORWRITEENABLE = 168;
const D3DRENDERSTATE_BLENDOP          = 171;

/**
 * Pure D3D8 default render-state table — extracted so it can be pinned by a unit test without
 * constructing a full D3D8DeviceAdapter (which needs a live WebGPU/guest-memory context). Keep
 * D3D8 defaults aligned with the DX7 executor defaults (createDefaultRenderStates in
 * modules/ddraw/d3d/types.ts): the renderer consumes a single shared render-state namespace, so
 * mismatched indices here can silently turn on invalid states (e.g. ZFUNC=NEVER).
 */
export function createD3D8DefaultRenderStates(): Int32Array {
    const rs = new Int32Array(256);
    // Keep D3D8 defaults aligned with DX7 executor defaults.
    // The renderer consumes a single shared render-state namespace, so mismatched
    // indices here can silently turn on invalid states (e.g. ZFUNC=NEVER).
        // The default of a device with an automatic depth-stencil buffer; the present parameters
        // are not known here, so CreateDevice and Reset settle it (bindAutoDepthStencil).
        rs[D3DRENDERSTATE_ZENABLE] = D3DZB_TRUE;
        rs[D3DRENDERSTATE_ZWRITEENABLE] = 1;
        rs[D3DRENDERSTATE_ZFUNC] = D3DCMP_LESSEQUAL;
        rs[D3DRENDERSTATE_FILLMODE] = D3DFILL_SOLID;
        rs[D3DRENDERSTATE_SHADEMODE] = D3DSHADE_GOURAUD;
        rs[D3DRENDERSTATE_ALPHATESTENABLE] = 0;
        rs[D3DRENDERSTATE_ALPHAREF] = 0;
        rs[D3DRENDERSTATE_ALPHAFUNC] = D3DCMP_ALWAYS;
        rs[D3DRENDERSTATE_ALPHABLENDENABLE] = 0;
        rs[D3DRENDERSTATE_SRCBLEND] = D3DBLEND_ONE;
        rs[D3DRENDERSTATE_DESTBLEND] = D3DBLEND_ZERO;
        rs[D3DRENDERSTATE_CULLMODE] = D3DCULL_CCW;
        rs[D3DRENDERSTATE_DITHERENABLE] = 0;
        rs[D3DRENDERSTATE_FOGENABLE] = 0;
        rs[D3DRENDERSTATE_FOGTABLEMODE] = D3DFOG_NONE;
        rs[D3DRENDERSTATE_FOGVERTEXMODE] = D3DFOG_NONE;
        // Float-as-DWORD fog params, D3D defaults (start=0.0, end=1.0, density=1.0).
        rs[D3DRENDERSTATE_FOGSTART] = 0x00000000;
        rs[D3DRENDERSTATE_FOGEND] = 0x3F800000;
        rs[D3DRENDERSTATE_FOGDENSITY] = 0x3F800000;
        rs[D3DRENDERSTATE_COLORKEYENABLE] = 0;
        // KNOWN DEVIATION, shared with the D3D7 backend: D3D8's documented default is TRUE,
        // exactly as in D3D9 — and the D3D9 state tracker does seed TRUE. Seeding FALSE here
        // keeps the two legacy backends' lighting behaviour identical until this path reaches
        // parity, at the cost of a title routed through a d3d8→d3d9 wrapper being lit while
        // the same title on native d3d8 is not. Explicit SetRenderState(LIGHTING, TRUE) works
        // either way. Close this by flipping it to 1, not by reverting the D3D9 tracker.
        rs[D3DRENDERSTATE_LIGHTING] = 0;
        rs[D3DRENDERSTATE_AMBIENT] = 0;
        rs[D3DRENDERSTATE_SPECULARENABLE] = 0;
        rs[D3DRENDERSTATE_TEXTUREFACTOR] = 0xffffffff;
        // D3D FFP colour-source defaults: DIFFUSE=COLOR1, SPECULAR=COLOR2, AMBIENT/EMISSIVE=MATERIAL.
        // Matches the D3D9 state-tracker defaults; the executor resolves these against COLORVERTEX
        // and the per-draw FVF so a source naming an absent vertex colour falls back to MATERIAL.
        rs[D3DRENDERSTATE_DIFFUSEMATERIALSOURCE] = 1; // D3DMCS_COLOR1
        rs[D3DRENDERSTATE_AMBIENTMATERIALSOURCE] = 0; // D3DMCS_MATERIAL
        rs[D3DRENDERSTATE_SPECULARMATERIALSOURCE] = 2; // D3DMCS_COLOR2
        rs[D3DRENDERSTATE_EMISSIVEMATERIALSOURCE] = 0; // D3DMCS_MATERIAL
        // COLORVERTEX/LOCALVIEWER default TRUE per D3D. renderStates is an Int32Array, so an
        // unseeded slot reads 0 — the executor would treat that as an explicit FALSE and
        // collapse every material source to MATERIAL (white ambient×ambient), turning e.g.
        // translucent black vertex-colored UI panels opaque white (Morrowind main menu).
        rs[D3DRENDERSTATE_COLORVERTEX] = 1;
        rs[D3DRENDERSTATE_LOCALVIEWER] = 1;
        // Point-sprite size render states are FLOATS bit-cast into the DWORD. Seed the D3D
        // defaults so an explicit 0.0f (points suppressed / no lower clamp) is distinguishable
        // from "never set" — the point-sprite path reads these directly via rsFloat.
        rs[D3DRENDERSTATE_POINTSIZE] = 0x3F800000;     // 1.0f
        rs[D3DRENDERSTATE_POINTSIZE_MIN] = 0x3F800000; // 1.0f
        rs[D3DRENDERSTATE_POINTSIZE_MAX] = 0x46000000; // 8192.0f (advertised MaxPointSize)
        // D3DRS_POINTSCALE_A defaults to 1.0f (B/C default to 0.0f, which an unseeded slot
        // already gives correctly). Left at 0.0f, the attenuation formula
        // size/sqrt(A+B·De+C·De²) divides by zero the moment a title enables
        // POINTSCALEENABLE without setting all three constants.
        rs[D3DRENDERSTATE_POINTSCALE_A] = 0x3F800000; // 1.0f

        // COLORWRITEENABLE's D3D default is ALL channels and BLENDOP's is ADD, and an
        // unseeded slot reads 0 — which for COLORWRITEENABLE is the LEGAL value "write no
        // colour", so the difference between "app asked for a depth-only pass" and "app
        // never touched the state" is not recoverable from the array. Seed both, the way
        // d3d9-state-tracker does; GetRenderState then reports the D3D defaults too.
        rs[D3DRENDERSTATE_COLORWRITEENABLE] = 0xF;
        rs[D3DRENDERSTATE_BLENDOP] = 1; // D3DBLENDOP_ADD

        // Same trap for the stencil masks: 0 is the legal mask "no bits", so a title that
        // enables stencil without setting them tests against nothing and writes nothing.
        // All bits of the stencil8 attachment we allocate is 0xff (matches the D3D7 defaults).
        rs[D3DRENDERSTATE_STENCILMASK] = 0xff;
        rs[D3DRENDERSTATE_STENCILWRITEMASK] = 0xff;
        // ...and the same trap once more for the stencil OPS and the compare, where 0 is not
        // even a legal D3DSTENCILOP/D3DCMP — both enumerations start at 1. A title that enables
        // stencil without setting them (XIII does, for its shadow passes) reads back nonsense
        // from GetRenderState and captures nonsense into a state block. The draw path defends
        // itself with its own fallbacks, so seeding these changes no pixel today; it makes the
        // state the game can OBSERVE match D3D. Defaults per wined3d stateblock.c.
        rs[D3DRENDERSTATE_STENCILENABLE] = 0;
        rs[D3DRENDERSTATE_STENCILFAIL] = D3DSTENCILOP_KEEP;
        rs[D3DRENDERSTATE_STENCILZFAIL] = D3DSTENCILOP_KEEP;
        rs[D3DRENDERSTATE_STENCILPASS] = D3DSTENCILOP_KEEP;
        rs[D3DRENDERSTATE_STENCILFUNC] = D3DCMP_ALWAYS;
        rs[D3DRENDERSTATE_STENCILREF] = 0;

    return rs;
}

/** Pure D3D8 default texture-stage-state table — see createD3D8DefaultRenderStates. */
export function createD3D8DefaultTextureStates(): Int32Array {
    const states = new Int32Array(256); // 8 stages × 32 TSS types
        // Stage 0: modulate texture with diffuse, alpha from texture.
        states[0 * 32 + D3DTSS_COLOROP] = D3DTOP_MODULATE;
        states[0 * 32 + D3DTSS_COLORARG1] = D3DTA_TEXTURE;
        states[0 * 32 + D3DTSS_COLORARG2] = D3DTA_DIFFUSE;
        states[0 * 32 + D3DTSS_ALPHAOP] = D3DTOP_SELECTARG1;
        states[0 * 32 + D3DTSS_ALPHAARG1] = D3DTA_TEXTURE;
        states[0 * 32 + D3DTSS_ALPHAARG2] = D3DTA_DIFFUSE;

        for (let stage = 0; stage < 8; stage++) {
            const offset = stage * 32;
            // Seed defaults even on disabled stages: zero is an explicit DIFFUSE selector.
            states[offset + D3DTSS_COLORARG0] = D3DTA_CURRENT;
            states[offset + D3DTSS_ALPHAARG0] = D3DTA_CURRENT;
            states[offset + D3DTSS_COLORARG1] = D3DTA_TEXTURE;
            states[offset + D3DTSS_ALPHAARG1] = D3DTA_TEXTURE;
            states[offset + D3DTSS_COLORARG2] = stage === 0 ? D3DTA_DIFFUSE : D3DTA_CURRENT;
            states[offset + D3DTSS_ALPHAARG2] = stage === 0 ? D3DTA_DIFFUSE : D3DTA_CURRENT;
            states[offset + D3DTSS_ADDRESSU] = D3DTADDRESS_WRAP;
            states[offset + D3DTSS_ADDRESSV] = D3DTADDRESS_WRAP;
            states[offset + D3DTSS_TEXCOORDINDEX] = stage;
            states[offset + D3DTSS_MINFILTER] = D3DTEXF_POINT;
            states[offset + D3DTSS_MAGFILTER] = D3DTEXF_POINT;
            states[offset + D3DTSS_MIPFILTER] = D3DTEXF_NONE;
            if (stage > 0) {
                states[offset + D3DTSS_COLOROP] = D3DTOP_DISABLE;
                states[offset + D3DTSS_ALPHAOP] = D3DTOP_DISABLE;
            }
        }

    return states;
}

/** Formats a GPUCanvasContext can be configured with: what the frame hand-off vehicle carries. */
// @transient(constant table)
const HANDOFF_FORMATS: ReadonlySet<GPUTextureFormat> = new Set<GPUTextureFormat>(["bgra8unorm", "rgba8unorm", "rgba16float"]);

/** See SplitDevice.splitBorrowedBytes: all of these copy into the twin's storage. */
// @transient(constant table)
const BORROWED_BYTES: ReadonlySet<string> = new Set([
    "unlockGeometryBufferBytes", "syncGeometryBufferBytes", "unlockTextureBytes", "renderSurfaceWriteBytes", "surfaceWrittenBytes",
]);

export class D3D8DeviceAdapter implements RenderActive, FFPLightingSource, SplitDevice {
    readonly suppressGdiOverlay = true;

    /** Split rendering (render/split/types.ts). 'both' is the single device; 'front' answers
     *  the guest without GPU work; 'render' is its twin, replaying the front's calls. */
    role: SplitRole = "both";
    renderTwin: D3D8DeviceAdapter | null = null;
    /** On a twin replaying a call: the front's answer, adopted where it is guest-owned. */
    splitFrontResult: unknown = undefined;
    splitFramesRemote = false;
    splitPresentGate: (() => Promise<void>) | null = null;
    /** Split front: the draw serial when the current guest-ring drain began. */
    splitDrainDrawMark = 0;
    /** What getDrawScrub answers on a front, which has no executor to ask. */
    private drawScrubMaxShadow = -1;
    private lastFrameDrawCount = 0;
    /** Render-worker twin: where each presented frame goes instead of a canvas. */
    private frameSink: D3D9FrameSink | null = null;
    private frameVehicle: D3D9FrameVehicle | null = null;
    private frameSinkSerial = 0;
    private frameHandoffFormat: GPUTextureFormat = "bgra8unorm";
    /** Split front with a render-worker twin: its frames' screen on this worker. */
    splitScreen: RemoteTwinScreen | null = null;

    /** Render-worker twin: present into `sink` (an ImageBitmap of the present source, before
     *  the canvas composite) instead of the canvas. */
    setFrameSink(sink: D3D9FrameSink | null): void {
        this.frameSink = sink;
    }

    /** Copy the present source into the hand-off vehicle on the frame's encoder (the vehicle
     *  resolves a multisampled source and converts one the canvas cannot carry). False: the
     *  source has no texture. */
    private encodeFrameHandoff(device: GPUDevice, encoder: GPUCommandEncoder, source: RenderSurface, canvasFormat: GPUTextureFormat): boolean {
        const texture = source.gpuTexture;
        if (!texture) {
            d3d8Census.frameHandoffRefused++;
            return false;
        }
        this.frameVehicle ??= new D3D9FrameVehicle();
        const format = HANDOFF_FORMATS.has(texture.format) ? texture.format : canvasFormat;
        this.frameHandoffFormat = format;
        return this.frameVehicle.encode(device, format, encoder, texture);
    }

    /** After the frame's submit: ship what encodeFrameHandoff copied. */
    private sendFrameHandoff(source: RenderSurface): void {
        const bitmap = this.frameVehicle?.transfer();
        if (!bitmap || !this.frameSink) return;
        this.frameSink(bitmap, {
            serial: ++this.frameSinkSerial,
            guestWidth: source.width, guestHeight: source.height,
            physicalWidth: bitmap.width, physicalHeight: bitmap.height,
            format: this.frameHandoffFormat,
            drawCount: this.frameSnapshot.drawCalls,
            sentAt: performance.timeOrigin + performance.now(),
        });
    }

    /** Set by the render worker's D3D8 twin kind: where a twin is registered under the guest's
     *  device pointer for the ring handlers. Unset in the emulator worker, whose registry
     *  holds the fronts and answers with their twins during replay. */
    // @transient(render-worker wiring: set once when the D3D8 twin kind loads)
    static onTwinBindDevicePointer: ((devicePtr: number, twin: D3D8DeviceAdapter) => void) | null = null;

    /** Twin: the guest's COM pointer for this device (recorded by the front at CreateDevice). */
    twinBindDevicePointer(devicePtr: number): void {
        if (this.role === "render") D3D8DeviceAdapter.onTwinBindDevicePointer?.(devicePtr >>> 0, this);
    }

    /** Draws this device accepted, ever (the split front marks ring drains with it). */
    get drawSerial(): number { return this.frameSnapshot.frameId; }
    splitFetchTexture: SplitTextureFetch | null = null;
    /** On a remote front: the render worker's GPUDevice, whose loss is this device's loss. */
    private splitLossSource: RemoteGpuLifecycle | null = null;
    private unregisterGpuObserver: (() => void) | null = null;

    /** D3DPRESENT_PARAMETERS.Windowed, from CreateDevice and every Reset. */
    private deviceIsWindowed = true;
    setWindowed(windowed: boolean): void { this.deviceIsWindowed = windowed; }
    /** D3DPRESENT_PARAMETERS.hDeviceWindow (or the focus window): where a Present without
     *  hDestWindowOverride goes. */
    presentWindow = 0;
    setPresentWindow(hwnd: number): void { this.presentWindow = hwnd >>> 0; }
    /** RenderActive: a fullscreen device owns the display like a DDraw flip chain. */
    get presentsExclusiveFullscreen(): boolean { return !this.deviceIsWindowed; }

    // State arrays — passed to FFPRenderer per draw call
    readonly renderStates = new Int32Array(256);
    readonly textureStates = new Int32Array(256); // 8 stages × 32 TSS types

    // Transforms
    private transforms = new Map<number, Float32Array>();
    private mvpDirty = true;
    private cachedMVP: Float32Array | null = null;

    // Viewport
    viewport: Viewport;

    // FVF (set via D3D8 SetVertexShader when the token is an FVF, not a shader handle)
    fvf = 0;
    private activeVertexShaderHandle = 0;
    private warnedShaderFallbacks = new Set<number>();

    // Stream sources — D3D8 supports up to 16 streams (caps.MaxStreams); index = stream number.
    // vb = VB COM pointer (resource lookup key), stride from SetStreamSource (D3D8 has no offset).
    readonly streamSources: { vb: number; stride: number }[] =
        Array.from({ length: 16 }, () => ({ vb: 0, stride: 0 }));

    // Index buffer
    indexIB: number = 0;     // IB COM pointer
    baseVertexIndex = 0;

    // Palettes for D3D8 palettized (P8/A8P8) textures — shared store with D3D9.
    readonly texturePalettes = new TexturePaletteStore();

    // Bound textures (up to 8 stages)
    readonly textures: (DirectDrawSurfaceState | null)[] = [null, null, null, null, null, null, null, null];
    /** COM ptr per stage — IDirect3DDevice8::GetTexture returns these with AddRef. */
    readonly textureHandles: number[] = [0, 0, 0, 0, 0, 0, 0, 0];

    // Pixel shader handle mirrored from shader registry for GetPixelShader
    private pixelShaderHandle = 0;

    // Shader registry + programmable renderer
    readonly shaders = new D3D8ShaderRegistry();
    readonly ffpVertexPlanner = new D3D8FfpVertexPlanner();
    private programmable: D3D8ProgrammableRenderer | null = null;
    /** The device has the programmable link (a WebGPU backend to run it on). */
    readonly programmableLinkAvailable: boolean;
    private vbGpuBuffers = new Map<number, RetainedBuffer>();
    private ibGpuBuffers = new Map<number, RetainedBuffer>();
    /** What the recorded programmable draws read, and the buffers they alone still use: an
     *  upload reaches the queue at once, the draws only when their batch is submitted. */
    private passReads = new PassBufferReads();
    private spareBuffers = new SpareBuffers(REPLACED_BYTES_MAX);
    /**
     * Byte range of each retained buffer the guest has rewritten since its last upload.
     * D3D8 hands the guest a pointer to its own memory. A writable Lock marks the upload range.
     * Retained geometry bypasses its cache while the region is open for writes. Unlock then
     * closes the write generation. Uploads at draw time take a snapshot of the guest bytes.
     */
    private vbDirty = new Map<number, { start: number; end: number }>();
    private ibDirty = new Map<number, { start: number; end: number }>();
    private syntheticDeclFvf = 0;
    private syntheticDeclStride = 0;
    /** Multi-stream decl-only shaders: copy plan into the canonical FVF layout
     *  (the FFP renderer consumes one interleaved stream). Null = single-stream. */
    private declInterleave: DeclStreamCopy[] | null = null;
    /** Per-stream decl strides — SetStreamSource(stride=0) fallback for the interleave. */
    private declStreamStrides: number[] = [];
    /** Reusable interleave scratch (vertices + appended index range). */
    private declScratch = new Uint8Array(0);
    private declScratchVertexKey: string | undefined;
    private declScratchVertexCount = 0;
    private declScratchIndexKey: RetainedGeometryKey | undefined;
    private readonly directFvfLayouts = new Map<string, DirectVertexLayout | null>();
    private readonly directDeclLayouts = new WeakMap<object, Map<string, DirectVertexLayout | null>>();

    // D3DPT_TRIANGLEFAN expansion scratch: the gathered original indices and the emitted
    // triangle-list, in both index widths. Grown, never shrunk — a fan draw is per-frame work
    // and must not allocate three arrays each time (§3.1).
    private fanGather = new Uint32Array(0);
    private fanOut16 = new Uint16Array(0);
    private fanOut32 = new Uint32Array(0);
    private fanGatherScratch(count: number): Uint32Array {
        if (this.fanGather.length < count) this.fanGather = new Uint32Array(Math.max(count, 1024));
        return this.fanGather;
    }
    private fanIndexScratch16(count: number): Uint16Array {
        if (this.fanOut16.length < count) this.fanOut16 = new Uint16Array(Math.max(count, 1024));
        return this.fanOut16;
    }
    private fanIndexScratch32(count: number): Uint32Array {
        if (this.fanOut32.length < count) this.fanOut32 = new Uint32Array(Math.max(count, 1024));
        return this.fanOut32;
    }

    // Bound depth-stencil surface COM ptr (0 = none)
    depthStencilSurfacePtr = 0;
    setDepthStencilSurfacePtr(ptr: number): void { this.depthStencilSurfacePtr = ptr >>> 0; }

    /** BeginScene: the viewport is forced valid for the back buffer. */
    beginScene(): void {
        const rt = this.renderTarget;
        this.viewport = sanitizeViewport(this.viewport, rt.width, rt.height);
    }

    /** EndScene: the frame's pixels are final here, and a title that read-Locks the finished
     *  frame does so between this call and Present, the only kick early enough. */
    endScene(): void {
        if (this.role !== "front") this.pumpLockReadbackPrefetch("endScene");
    }

    /** SetViewport, already fit-checked against the active render target by the caller. */
    setViewportValues(vp: Viewport): void {
        this.viewport = vp;
    }

    /** Harness/debug toggles of the executor this device draws through. */
    setDebugToggle(toggle: string, enabled: boolean, value?: number | string): void {
        if (this.role !== "front") this.renderer.setDebugToggle(toggle, enabled, value);
    }

    // Swap-chain back buffer — Present always composites THIS surface.
    renderTarget: RenderSurface;
    // Explicit SetRenderTarget override (offscreen RT); null = back buffer.
    private rtOverride: RenderSurface | null = null;

    // Profiling
    private prevPresentTime: number = 0;
    private presentCount: number = 0;
    // Stats can arrive mid-frame. Only requested includes refused and programmable draws.
    readonly lastPresentedDraws = { requested: 0, encoded: 0, merged: 0, pending: 0 };

    // Debug GPU panel frame snapshot (same shape as the D3D9 device's).
    private frameIdCounter = 0;
    private readonly frameSnapshot: {
        frameId: number;
        drawCalls: number;
        presents: number;
        lastPresent?: { surfaceAddr: number; width: number; height: number; format: string; timestamp: number };
        lastDraw?: { api: "d3d8"; primitiveType: number; numVerts: number; numIndices?: number; timestamp: number };
    } = { frameId: 0, drawCalls: 0, presents: 0 };

    // Resource stores (COM ptr → data)
    readonly vbData = new Map<number, D3D8VertexBufferRecord>();
    readonly ibData = new Map<number, D3D8IndexBufferRecord>();
    readonly texSurfaces = new Map<number, DirectDrawSurfaceState>();
    
    // Lighting state
    private material: D3DMaterial7Data = createDefaultMaterial();
    private lights = new Map<number, D3DLight7Data>();
    private lightsEnabled = new Set<number>();

    /** `role` "front" builds a device that never touches the GPU: no executor setup, no
     *  programmable renderer, no device-loss registrations (its twin owns all of those). */
    constructor(
        readonly renderer: DDrawWebGPUExecutor,
        width: number,
        height: number,
        backend?: WebGPUBackend,
        role: SplitRole = "both",
    ) {
        this.role = role;
        this.renderTarget = createRenderTarget(width, height);
        this.viewport = { x: 0, y: 0, width, height };
        this.initDefaultStates();
        // The path choice depends on the link existing, so a front knows it from the backend.
        this.programmableLinkAvailable = backend !== undefined;
        if (role === "front") return;
        // D3D8 writes D3D9's D3DTEXF_* numbering into TSS; the shared executor defaults to
        // D3D7's, where MIPFILTER's values differ. Declaring it here is what makes a D3D8
        // title's MIPFILTER request survive the shared path.
        this.renderer.setFfpFilterVocabulary("d3d9");
        if (backend) {
            this.programmable = new D3D8ProgrammableRenderer(backend, () => this.submitProgrammablePending());
            this.renderer.setWaitingDraws(this.programmable);
        }
        this.unregisterGpuObserver = registerGpuDeviceObserver("d3d8-adapter", {
            onDeviceLost: () => this.dropDeviceDerivedState(),
        });
        // A D3D8 texture's surface state is NOT a ddraw COM object, so the COM walk never sees
        // it — this device's own texture map and its render target are the only route to them.
        registerDDrawSurfaceSource(`d3d8-device-${D3D8DeviceAdapter.nextSourceId++}`, () => this.ownedSurfaces());
    }

    /** Diagnostics that read guest memory run where the guest's bytes are. */
    private sourceCheck(): boolean {
        return this.role !== "render" && sourceCheckEnabled();
    }

    private static nextSourceId = 0;

    /** The two buffer maps are the only device-derived state this adapter owns directly;
     *  both are refilled from guest memory by uploadVb/uploadIb on the next draw. */
    private dropDeviceDerivedState(): void {
        this.vbGpuBuffers.clear();
        this.ibGpuBuffers.clear();
        this.passReads = new PassBufferReads();
        this.spareBuffers.drop();
        this.programmable?.onDeviceLost();
    }

    /** A split front whose twin renders on the render worker's GPUDevice: that device's loss
     *  is this device's loss. */
    adoptSplitLossSource(source: RemoteGpuLifecycle): void {
        this.unregisterGpuObserver?.();
        this.splitLossSource = source;
        this.unregisterGpuObserver = source.subscribe({ onDeviceLost: () => this.dropDeviceDerivedState() });
    }

    getSplitLossSource(): RemoteGpuLifecycle | null {
        return this.splitLossSource;
    }

    /** Where this side's resource bytes live: guest memory, or a render twin's arena. */
    private bytes: GuestBytes = guestMemoryBytes;
    private arena: D3D8TwinArena | null = null;
    /** Render twin with an arena: the front's guest address of each storage block -> the
     *  arena offset holding the twin's copy. Calls name storage by the front's address. */
    private readonly twinAddresses = new Map<number, number>();

    /** A render twin's storage, reads and executor surface uploads come from `arena`. */
    useTwinArena(arena: D3D8TwinArena): void {
        this.arena = arena;
        this.bytes = arena;
        this.renderer.setBytesSource(arena);
    }

    /** The address the front's call answered with (a bare pointer, or a result's `ptr`). */
    private adoptedFrontPointer(): number {
        const r = this.splitFrontResult;
        const ptr = typeof r === "number" ? r : (r as { ptr?: unknown } | null | undefined)?.ptr;
        if (typeof ptr !== "number" || ptr <= 0) throw new Error("d3d8 split twin: no front allocation to adopt");
        return ptr;
    }

    /** Guest heap belongs to the front. A render twin over the same memory takes the address
     *  the front's call returned; one with an arena keeps its copy there instead. */
    private guestAlloc(bytes: number): number {
        if (this.role === "render") {
            const front = this.adoptedFrontPointer();
            if (!this.arena) return front;
            const off = this.arena.alloc(bytes);
            this.twinAddresses.set(front, off);
            return off;
        }
        return System.getInstance().process!.memory.alloc(bytes);
    }

    private guestFree(ptr: number): void {
        if (this.role === "render") {
            this.arena?.release(ptr);
            return;
        }
        System.getInstance().process?.memory.free(ptr);
    }

    /** Where this side keeps the storage a call names by the front's guest address. */
    private storageAddress(guestPtr: number): number {
        if (!guestPtr || this.role !== "render" || !this.arena) return guestPtr;
        return this.twinAddresses.get(guestPtr) ?? 0;
    }

    /** What a storage-returning call answers: on an arena twin the front's address it adopted. */
    private answerAddress(ptr: number): number {
        return ptr && this.role === "render" && this.arena ? this.adoptedFrontPointer() : ptr;
    }

    /** Copy `src` into this side's storage at `addr`, clipped to `limit` bytes. */
    private writeStorage(addr: number, src: Uint8Array, limit: number): void {
        const mem = this.getMemoryView();
        const n = Math.min(src.length, limit, mem.length - addr);
        if (addr <= 0 || n <= 0) return;
        mem.set(n === src.length ? src : src.subarray(0, n), addr);
    }

    /** The bytes of a surface (or a texture's level 0) in its guest layout, copied (what a
     *  split front adopts after a twin-side readback). */
    copyTextureShadow(texPtr: number): Uint8Array | null {
        const surface = this.surfaceById(texPtr >>> 0);
        if (!surface?.surfacePtr) return null;
        const bytes = surfaceStorageBytes(surface);
        const mem = this.getMemoryView();
        if (bytes <= 0 || surface.surfacePtr + bytes > mem.length) return null;
        return mem.slice(surface.surfacePtr, surface.surfacePtr + bytes);
    }

    private *ownedSurfaces(): Iterable<{ state: DirectDrawSurfaceState }> {
        yield { state: this.renderTarget };
        if (this.rtOverride) yield { state: this.rtOverride };
        if (this.presentComposite) yield { state: this.presentComposite };
        if (this.frontBufferCopy) yield { state: this.frontBufferCopy };
        for (const surf of this.texSurfaces.values()) yield { state: surf };
        // Mip levels a LOD brought in and targets not set at the moment have textures too.
        for (const surf of this.surfaces.values()) if (typeof surf !== "number") yield { state: surf };
    }

    /** Surface all draws/clears target right now (SetRenderTarget override or back buffer). */
    get activeRenderTarget(): RenderSurface {
        return this.rtOverride ?? this.renderTarget;
    }

    // ── Surface identity ────────────────────────────────────────────────────────────
    // Calls name a surface by its COM pointer, which is the same on the front and on a
    // render twin; the objects behind it are each side's own. A number entry aliases
    // another id: a texture's level-0 wrapper names the texture, the back-buffer wrapper
    // names BACK_BUFFER_ID, which always resolves to the live back buffer.
    static readonly BACK_BUFFER_ID = 0;
    private readonly surfaces = new Map<number, DirectDrawSurfaceState | number>();

    /** CreateRenderTarget / CreateDepthStencilSurface / CreateImageSurface / a texture mip
     *  level: `guestPtr` from allocateResourceStorage, 0 for a GPU-only render target. */
    registerSurface(surfaceId: number, desc: D3D8SurfaceDesc, guestPtr: number): DirectDrawSurfaceState {
        const surface = desc.renderTarget
            ? createRenderTarget(desc.width, desc.height, desc.format)
            : createTextureSurface(desc.width, desc.height, desc.format);
        const storage = this.storageAddress(guestPtr);
        if (storage) surface.surfacePtr = storage;
        this.surfaces.set(surfaceId >>> 0, surface);
        return surface;
    }

    /** A surface wrapper over storage another id names (a texture, BACK_BUFFER_ID). */
    registerSurfaceAlias(surfaceId: number, targetId: number): void {
        this.surfaces.set(surfaceId >>> 0, targetId >>> 0);
    }

    releaseSurface(surfaceId: number): void {
        this.surfaces.delete(surfaceId >>> 0);
    }

    /** The surface an id names on this side: a registered surface, a texture's level 0, or
     *  the live back buffer. */
    surfaceById(surfaceId: number): DirectDrawSurfaceState | null {
        let id = surfaceId >>> 0;
        for (let hop = 0; hop < 2; hop++) {
            if (id === D3D8DeviceAdapter.BACK_BUFFER_ID) return this.renderTarget;
            const entry = this.surfaces.get(id);
            if (entry === undefined) return this.texSurfaces.get(id) ?? null;
            if (typeof entry !== "number") return entry;
            id = entry;
        }
        return null;
    }

    private renderSurfaceById(surfaceId: number): RenderSurface | null {
        const surface = this.surfaceById(surfaceId);
        return surface?.surfaceType === 'render_surface' ? surface : null;
    }

    /**
     * Retarget rendering (IDirect3DDevice8::SetRenderTarget). BACK_BUFFER_ID (or any id
     * naming the back buffer) restores it. Pending programmable draws are flushed first so
     * they land in the OLD target. Real D3D8 resets the viewport to cover the whole new target.
     */
    setRenderTargetOverride(surfaceId: number): void {
        const surface = this.renderSurfaceById(surfaceId);
        const next = surface && surface !== this.renderTarget ? surface : null;
        if (next !== this.rtOverride) {
            this.submitProgrammablePending();
            this.rtOverride = next;
        }
        // Real D3D8 resets the viewport on EVERY SetRenderTarget — including
        // re-setting the current target (apps rely on it to restore a full viewport).
        const rt = this.activeRenderTarget;
        this.viewport = { x: 0, y: 0, width: rt.width, height: rt.height, minZ: 0, maxZ: 1 };
    }

    /**
     * Stage texture for a draw, dropping a self-reference: WebGPU forbids sampling
     * the texture the render pass is writing (same guard as the D3D9 backend).
     */
    stageTexForDraw(stage: number): DirectDrawSurfaceState | null {
        const t = this.textures[stage];
        return t && t === this.rtOverride ? null : t;
    }

    // Reusable per-draw stage-texture array for the executor (index = stage; index 0
    // unused — stage 0 rides its own parameter).
    private readonly stageTexturesScratch: (DirectDrawSurfaceState | null)[] =
        new Array(MAX_FFP_SAMPLED_STAGES).fill(null);

    /** Textures for stages 1..MAX_FFP_SAMPLED_STAGES-1, with the self-sampling guard applied. */
    stageTexturesForDraw(): (DirectDrawSurfaceState | null)[] {
        for (let s = 1; s < MAX_FFP_SAMPLED_STAGES; s++) {
            this.stageTexturesScratch[s] = this.stageTexForDraw(s);
        }
        return this.stageTexturesScratch;
    }

    /** Guest RAM, re-derived per use — a stored view detaches on WASM growth and the
     *  adapter outlives any number of growths. */
    private getMemoryView(): Uint8Array {
        return this.bytes.view()!;
    }

    setStreamSource(streamNumber: number, vbPtr: number, stride: number): void {
        d3d8Census.setStreamSource++;
        // Recording lives in the device layer so the Tier-0 WBUF drain path (which bypasses
        // the thunk/FastPath) journals correctly during BeginStateBlock — same model as D3D9.
        // The thunk/FastPath recording branches short-circuit before this, so no double-record.
        if (vbPtr !== 0 && !this.vbData.has(vbPtr >>> 0)) return;
        if (this.recordingStateBlock) { this.recordStateBlock({ op: 'streamSource', stream: streamNumber, vb: vbPtr >>> 0, stride: stride >>> 0 }); return; }
        const src = this.streamSources[streamNumber];
        if (!src) return;
        const next = vbPtr >>> 0, previous = src.vb;
        if (previous !== next) {
            retainBuffer(this, "vb", next);
            src.vb = next;
            releaseBuffer(this, "vb", previous);
        }
        src.stride = stride >>> 0;
    }

    /** SetIndices(pIB, BaseVertexIndex) — D3D8 folds BaseVertexIndex into the IB binding. */
    setIndices(ibPtr: number, baseVertex: number): void {
        d3d8Census.setIndices++;
        if (ibPtr !== 0 && !this.ibData.has(ibPtr >>> 0)) return;
        if (this.recordingStateBlock) { this.recordStateBlock({ op: 'indices', ib: ibPtr >>> 0, baseVertex: baseVertex | 0 }); return; }
        const next = ibPtr >>> 0, previous = this.indexIB;
        if (previous !== next) {
            retainBuffer(this, "ib", next);
            this.indexIB = next;
            releaseBuffer(this, "ib", previous);
        }
        this.baseVertexIndex = baseVertex | 0;
    }

    getStreamSource(streamNumber: number): { vb: number; stride: number } {
        return this.streamSources[streamNumber] ?? { vb: 0, stride: 0 };
    }

    private getSourceStride(activeFvf: number): number {
        if (this.streamSources[0].stride > 0) {
            return this.streamSources[0].stride;
        }
        try {
            return computeFvfStride(activeFvf);
        } catch {
            return 0;
        }
    }

    getActiveVertexToken(): number {
        return this.shaders.activeVsHandle !== 0
            ? this.shaders.activeVsHandle
            : this.fvf;
    }

    isProgrammable(): boolean {
        return this.shaders.isProgrammable();
    }

    /** Whether a draw runs through the programmable link: a compiled vertex shader, or a
     *  declaration-only one paired with a pixel shader whose fixed-function vertex stage can
     *  be synthesized. Decided from device state alone: it changes the draw's stride rule
     *  and so its answer. */
    private usesProgrammableLink(): boolean {
        if (!this.programmableLinkAvailable) return false;
        return this.shaders.isProgrammable() || this.ffpVertexPlan() !== null;
    }

    /** The fixed-function vertex stage a decl-only shader + pixel shader pairing gets, if any. */
    ffpVertexPlan(): FfpVertexPlan | null {
        return this.ffpVertexPlanner.resolve(this.renderStates, this.textureStates, this.shaders);
    }

    isDeclOnly(): boolean {
        return this.shaders.isDeclOnly();
    }

    /** The harness's entry, delegated to an in-process twin. The device's own call sites use
     *  submitProgrammablePending, so a split front's internal calls never fence the stream. */
    flushProgrammablePending(): void {
        this.submitProgrammablePending();
    }

    submitProgrammablePending(): void {
        if (!this.programmable) return;
        if (!this.programmable.hasPendingWork()) {
            this.closeBufferPass();
            return;
        }
        // GUEST-ORDER SUBMIT: FFP draws accumulate in the ddraw executor's currentEncoder
        // (submitted LATE at flush()/present), while the programmable batch runs through
        // D3D9BackendExecutor.execute() which creates its OWN encoder and submits it
        // IMMEDIATELY. Without submitting the FFP-so-far first, the LATE FFP world pass
        // lands on the GPU AFTER the already-submitted programmable meshes and overpaints
        // them (and, sharing the depth buffer, corrupts occlusion). Ending + submitting the
        // FFP encoder here makes both paths hit the GPU timeline in the guest's interleaved
        // order. flush() submits without rotating the ring / ending the frame; the shared
        // depthManager's needsClear flag guarantees the depth clear still happens exactly
        // once per frame regardless of which path opens the frame's first pass (FFP resuming
        // after a programmable batch opens a new pass with depthLoadOp="load").
        // A/B kill-switch (globalThis.__d3d8NoOrderFix, default off): skip the pre-flush to
        // reproduce the LATE-FFP-overpaints-programmable ordering bug for regression/diagnosis.
        if (!(globalThis as { __d3d8NoOrderFix?: boolean }).__d3d8NoOrderFix) {
            this.renderer.flush();
        }
        this.programmable.flush(this);
        this.closeBufferPass();
    }

    /** No recorded draw waits any more: an upload from here on is ordered after all of them. */
    private closeBufferPass(): void {
        this.passReads.nextPass();
        this.spareBuffers.passClosed(destroyBuffer);
    }

    private getGpuDevice(): GPUDevice | null {
        const backend = System.getInstance().services.render.getBackend();
        if (WebGPUBackend.supports(backend)) {
            return (backend as WebGPUBackend).getDevice() ?? null;
        }
        return null;
    }

    /** Mark a retained buffer's rewritten range; `size` 0 means "to the end" (D3D8 Lock).
     *  `flags` are the Lock's D3DLOCK_* flags. */
    markBufferDirty(kind: "vb" | "ib", ptr: number, offset: number, size: number, totalSize: number, flags = 0): void {
        let end = size > 0 ? Math.min(offset + size, totalSize) : totalSize;
        if (end <= offset) return;
        if (kind === "vb") d3d8Census.vbLockWriteBytes += end - offset;
        else d3d8Census.ibLockWriteBytes += end - offset;
        if (this.role !== "render") noteGuestBufferWrite("d3d8", end - offset);
        const resource = (kind === "vb" ? this.vbData : this.ibData).get(ptr);
        if (resource) {
            // A new buffer is dirty in full, and SizeToLock narrows later updates only: titles
            // pass a short SizeToLock on the first fill and write past it.
            if (!resource.everWriteLocked) {
                resource.everWriteLocked = true;
                offset = 0;
                end = totalSize;
            }
            const locks = D3D8DeviceAdapter.geometryWriteLocks;
            locks.set(resource, (locks.get(resource) ?? 0) + 1);
            if (this.sourceCheck()) noteSourceLock(resource, offset, end, this.getMemoryView());
            if (this.role === "front") {
                const range = this.lockRanges.get(resource);
                if (range) {
                    range.start = Math.min(range.start, offset);
                    range.end = Math.max(range.end, end);
                } else {
                    this.lockRanges.set(resource, { kind, ptr, start: offset, end });
                }
            }
        }
        this.invalidateGeometryVersion(kind, ptr);
        const retained = (kind === "vb" ? this.vbGpuBuffers : this.ibGpuBuffers).get(ptr);
        if (retained) {
            // DISCARD and NOOVERWRITE mean something on a dynamic buffer only.
            this.noteRewrite(retained, offset, end, totalSize, (resource?.usage ?? 0) & D3DUSAGE_DYNAMIC ? flags : 0);
        }
        const map = kind === "vb" ? this.vbDirty : this.ibDirty;
        const cur = map.get(ptr);
        if (cur && cur.end > cur.start) {
            cur.start = Math.min(cur.start, offset);
            cur.end = Math.max(cur.end, end);
        } else {
            map.set(ptr, { start: offset, end });
        }
    }

    /** Decide whether the upload after a writable Lock may write over the GPU copy. A draw reads
     *  the bytes that were there when it was called, so it may not when a recorded draw reads
     *  them. NOOVERWRITE promises to leave those alone. */
    private noteRewrite(retained: RetainedBuffer, start: number, end: number, size: number, flags: number): void {
        if ((flags & D3DLOCK_NOOVERWRITE) !== 0) return;
        if (this.spareBuffers.retiredBytes >= REPLACED_BYTES_MAX) this.submitProgrammablePending();
        if ((flags & D3DLOCK_DISCARD) !== 0) retained.rewrite = "discard";
        else if (retained.rewrite === "none" && this.passReads.overlaps(retained.row, start, end, size)) retained.rewrite = "plain";
    }

    /** Buffer created or re-created: nothing on the GPU corresponds to it yet. */
    markBufferAllDirty(kind: "vb" | "ib", ptr: number, totalSize: number): void {
        this.invalidateGeometryVersion(kind, ptr);
        const retained = (kind === "vb" ? this.vbGpuBuffers : this.ibGpuBuffers).get(ptr);
        if (retained) retained.rewrite = "plain";
        (kind === "vb" ? this.vbDirty : this.ibDirty).set(ptr, { start: 0, end: totalSize });
    }

    /** Guest storage of a new resource, allocated before its COM object exists. 0 = out of memory. */
    allocateResourceStorage(bytes: number): number {
        try {
            return this.answerAddress(this.guestAlloc(bytes) || 0);
        } catch {
            return 0;
        }
    }

    /** CreateVertexBuffer: `guestPtr` from allocateResourceStorage. */
    registerVertexBuffer(vbPtr: number, guestPtr: number, size: number, fvf: number, usage: number, pool: number): void {
        this.vbData.set(vbPtr, { guestPtr: this.storageAddress(guestPtr), size, fvf: fvf >>> 0, usage: usage >>> 0, pool: pool >>> 0 });
        // A recycled COM pointer can land on a GPU buffer big enough to be reused, whose bytes
        // belong to the dead resource: the new buffer's first upload must be whole.
        this.markBufferAllDirty("vb", vbPtr, size);
    }

    registerIndexBuffer(ibPtr: number, guestPtr: number, size: number, format: number, usage: number, pool: number): void {
        this.ibData.set(ibPtr, { guestPtr: this.storageAddress(guestPtr), size, format: format >>> 0, usage: usage >>> 0, pool: pool >>> 0 });
        this.markBufferAllDirty("ib", ibPtr, size);
    }

    hasBuffer(ptr: number): boolean {
        return this.vbData.has(ptr) || this.ibData.has(ptr);
    }

    /** A binding or state-block reference that keeps a buffer alive past its public count. */
    addBufferInternalRef(kind: "vb" | "ib", ptr: number): void {
        const data = (kind === "vb" ? this.vbData : this.ibData).get(ptr);
        if (data) data.internalRefs = (data.internalRefs ?? 0) + 1;
    }

    /** False when the buffer is unknown. */
    dropBufferInternalRef(kind: "vb" | "ib", ptr: number): boolean {
        const data = (kind === "vb" ? this.vbData : this.ibData).get(ptr);
        if (!data) return false;
        data.internalRefs = Math.max(0, (data.internalRefs ?? 0) - 1);
        return true;
    }

    /** Known and held by no binding or state block (the public count is the module's). */
    bufferUnreferenced(kind: "vb" | "ib", ptr: number): boolean {
        const data = (kind === "vb" ? this.vbData : this.ibData).get(ptr);
        return data !== undefined && !data.internalRefs;
    }

    /** Final release: GPU allocation, bindings, guest storage, the record. */
    destroyBuffer(kind: "vb" | "ib", ptr: number): void {
        const store = kind === "vb" ? this.vbData : this.ibData;
        const data = store.get(ptr);
        if (!data) return;
        this.releaseBuffer(kind, ptr);
        this.guestFree(data.guestPtr);
        store.delete(ptr);
    }

    /** @transient(unique renderer cache tokens can keep increasing across guest sessions) */
    private static nextGeometryVersion = 1;
    /** @transient(tokens are weakly keyed by live resource and shader objects) */
    private static readonly geometryVersions = new WeakMap<object, number>();
    /** @transient(cache suppression is scoped to the current live buffer object's writable lock) */
    private static readonly geometryWriteLocks = new WeakMap<object, number>();

    private geometryVersion(object: object): number {
        const version = D3D8DeviceAdapter.geometryVersions.get(object);
        if (version !== undefined) return version;
        const next = D3D8DeviceAdapter.nextGeometryVersion++;
        D3D8DeviceAdapter.geometryVersions.set(object, next);
        return next;
    }

    private geometryBufferVersion(buffer: object): number | undefined {
        return D3D8DeviceAdapter.geometryWriteLocks.has(buffer) ? undefined : this.geometryVersion(buffer);
    }

    unlockGeometryBuffer(kind: "vb" | "ib", ptr: number): void {
        const resource = (kind === "vb" ? this.vbData : this.ibData).get(ptr);
        if (!resource) return;
        const locks = D3D8DeviceAdapter.geometryWriteLocks;
        const depth = locks.get(resource);
        if (depth === undefined) return;
        if (depth > 1) {
            locks.set(resource, depth - 1);
        } else {
            locks.delete(resource);
            if (this.role === "front") this.lockRanges.delete(resource);
            this.invalidateGeometryVersion(kind, ptr);
            if (this.sourceCheck()) noteSourceUnlock(resource, this.getMemoryView());
        }
    }

    private invalidateGeometryVersion(kind: "vb" | "ib", ptr: number): void {
        if (D3D8DeviceAdapter.nextGeometryVersion === 1) return;
        const resource = (kind === "vb" ? this.vbData : this.ibData).get(ptr);
        if (resource) {
            D3D8DeviceAdapter.geometryVersions.delete(resource);
        }
    }

    private retainedIndexKey(buffer: object, offset: number, count: number, isUint32: boolean): RetainedGeometryKey | undefined {
        if (!retainedVertexMode() || D3D8DeviceAdapter.geometryWriteLocks.has(buffer)) return undefined;
        return `i:${this.geometryVersion(buffer)}:${offset}:${count}:${Number(isUint32)}`;
    }

    private canUseDirectFfp(primitiveType: number, indexIsUint32: boolean): boolean {
        return (globalThis as { __ffpDirectVertexInput?: boolean }).__ffpDirectVertexInput !== false &&
            !frameCapture.isCapturing() &&
            (this.renderStates[D3DRENDERSTATE_VERTEXBLEND] | 0) === 0 &&
            (this.renderStates[D3DRENDERSTATE_INDEXEDVERTEXBLENDENABLE] | 0) === 0 &&
            this.renderer.canUseDirectVertexInput(primitiveType, indexIsUint32);
    }

    private directFvfInput(fvf: number, sourceStride: number, address: number, vertexCount: number, mem: Uint8Array, sourceBuffer: object): DirectVertexStreams | undefined {
        const key = `${fvf}:${sourceStride}`;
        let layout = this.directFvfLayouts.get(key);
        if (layout === undefined) {
            if (this.directFvfLayouts.size >= 128) this.directFvfLayouts.clear();
            layout = makeDirectVertexLayout(fvf, [sourceStride], undefined, this.renderer.maxDirectVertexStride);
            this.directFvfLayouts.set(key, layout);
        }
        const bytes = vertexCount * sourceStride;
        return layout && address >= 0 && address + bytes <= mem.length && bytes <= (8 << 20)
            ? { layout, addresses: [address], versions: retainedVertexMode() ? [this.geometryBufferVersion(sourceBuffer)] : undefined }
            : undefined;
    }

    private directDeclInput(baseVertex: number, vertexCount: number, mem: Uint8Array): DirectVertexStreams | undefined {
        const vs = this.shaders.getActiveVs();
        if (!vs || !this.declInterleave || baseVertex < 0 || vertexCount <= 0) return undefined;
        const strides: number[] = [];
        const bases: number[] = [];
        const versions: (number | undefined)[] | undefined = retainedVertexMode() ? [] : undefined;
        for (const copy of this.declInterleave) {
            const stream = copy.stream;
            if (bases[stream] !== undefined) continue;
            // Resolved by validateDeclInterleave for this draw.
            const buffer = this.drawPlan.streamVb[stream];
            const stride = this.drawPlan.streamStride[stream]!;
            if (!buffer || stride <= 0 || (baseVertex + vertexCount) * stride > buffer.size) return undefined;
            const address = buffer.guestPtr + baseVertex * stride;
            if (address < 0 || address + vertexCount * stride > mem.length) return undefined;
            bases[stream] = address;
            strides[stream] = stride;
            if (versions) versions[stream] = this.geometryBufferVersion(buffer);
        }
        const strideKey = strides.join(",");
        let variants = this.directDeclLayouts.get(vs);
        if (!variants) this.directDeclLayouts.set(vs, variants = new Map());
        let layout = variants.get(strideKey);
        if (layout === undefined) {
            if (variants.size >= 16) variants.clear();
            layout = makeDirectVertexLayout(this.syntheticDeclFvf, strides, this.declInterleave, this.renderer.maxDirectVertexStride);
            variants.set(strideKey, layout);
        }
        return layout && directVertexBytes(layout, vertexCount) <= (8 << 20)
            ? { layout, addresses: layout.streamNumbers.map(stream => bases[stream]),
                versions: versions && layout.streamNumbers.map(stream => versions[stream]) }
            : undefined;
    }

    private retainedDeclVertexKey(baseVertex: number): string | undefined {
        if (!retainedVertexMode()) return undefined;
        const vs = this.shaders.getActiveVs();
        if (!vs || !this.declInterleave) return undefined;
        let key = `d:${this.geometryVersion(vs)}:${baseVertex}`;
        let seenStreams = 0;
        for (const copy of this.declInterleave) {
            const bit = 1 << copy.stream;
            if (seenStreams & bit) continue;
            seenStreams |= bit;
            const buffer = this.drawPlan.streamVb[copy.stream];
            if (!buffer) return undefined;
            const version = this.geometryBufferVersion(buffer);
            if (version === undefined) return undefined;
            key += `:${version}:${buffer.guestPtr}:${this.drawPlan.streamStride[copy.stream]}`;
        }
        return key;
    }

    /** Release the GPU allocation and bookkeeping of a retired vertex/index buffer. */
    releaseBuffer(kind: "vb" | "ib", ptr: number): void {
        // Submit recorded draws before destroying buffers they still reference.
        this.submitProgrammablePending();

        const gpuBuffers = kind === "vb" ? this.vbGpuBuffers : this.ibGpuBuffers;
        const retained = gpuBuffers.get(ptr);
        if (retained) {
            retained.gpu.destroy();
            this.passReads.release(retained.row);
            gpuBuffers.delete(ptr);
        }
        this.invalidateGeometryVersion(kind, ptr);
        const resource = (kind === "vb" ? this.vbData : this.ibData).get(ptr);
        if (resource) {
            D3D8DeviceAdapter.geometryWriteLocks.delete(resource);
            if (this.role === "front") this.lockRanges.delete(resource);
        }
        (kind === "vb" ? this.vbDirty : this.ibDirty).delete(ptr);

        // Final release invalidates bindings to the retired object.
        if (kind === "vb") {
            for (const src of this.streamSources) {
                if (src.vb === ptr) src.vb = 0;
            }
        } else if (this.indexIB === ptr) {
            this.indexIB = 0;
        }
    }

    private ensureGpuBuffer(kind: "vb" | "ib", ptr: number, size: number, device: GPUDevice): RetainedBuffer {
        const buffers = kind === "vb" ? this.vbGpuBuffers : this.ibGpuBuffers;
        const gpuSize = Math.max(16, (size + 3) & ~3);
        let retained = buffers.get(ptr);
        if (retained && retained.gpu.size >= gpuSize) return retained;
        if (retained) {
            this.replaceGpuBuffer(retained, gpuSize, device);
        } else {
            const usage = (kind === "vb" ? GPUBufferUsage.VERTEX : GPUBufferUsage.INDEX) | GPUBufferUsage.COPY_DST;
            retained = { gpu: this.spareBuffers.take(device, gpuSize, usage), row: this.passReads.claim(), rewrite: "none" };
            buffers.set(ptr, retained);
        }
        this.markBufferAllDirty(kind, ptr, size);
        return retained;
    }

    /** Leave the GPU buffer to the draws recorded so far and take another one. */
    private replaceGpuBuffer(retained: RetainedBuffer, gpuSize: number, device: GPUDevice): void {
        const old = retained.gpu;
        this.spareBuffers.retire(old);
        retained.gpu = this.spareBuffers.take(device, gpuSize, old.usage);
        this.passReads.forget(retained.row);
    }

    /**
     * The GPU buffer a draw binds, with the guest's bytes in it, for a draw that reads
     * `readStart`..`readEnd`. Callers invoke this once per draw per bound buffer, so an
     * unchanged buffer must cost nothing: the rewritten range is consumed here and only a
     * fresh Lock refills it. Null when there is no GPU device.
     */
    private uploadRetained(
        kind: "vb" | "ib", ptr: number, record: D3D8VertexBufferRecord | D3D8IndexBufferRecord,
        readStart: number, readEnd: number, mem: Uint8Array,
    ): GPUBuffer | null {
        const device = this.getGpuDevice();
        if (!device) return null;
        const retained = this.ensureGpuBuffer(kind, ptr, record.size, device);
        const dirty = (kind === "vb" ? this.vbDirty : this.ibDirty).get(ptr);
        if (dirty && dirty.end > dirty.start) {
            const written = dirty.end - dirty.start;
            let whole = false;
            if (retained.rewrite !== "none" && this.passReads.any(retained.row)) {
                this.replaceGpuBuffer(retained, retained.gpu.size, device);
                // DISCARD leaves undefined what the guest did not write; a plain Lock keeps it.
                whole = retained.rewrite === "plain";
                if (whole) {
                    dirty.start = 0;
                    dirty.end = record.size;
                }
            }
            const bytes = this.writeRetained(retained.gpu, dirty.start, dirty.end, record, mem, device);
            noteUploadReason("d3d8", bytes, whole ? "wholeRenamed" : "dirtySpan", written);
            retained.rewrite = "none";
            dirty.start = 0;
            dirty.end = 0;
        }
        this.passReads.note(retained.row, readStart, readEnd, record.size);
        return retained.gpu;
    }

    /** Copy `start`..`end` of a buffer out of guest memory; the bytes written. */
    private writeRetained(
        buf: GPUBuffer, start: number, end: number, { guestPtr, size }: { guestPtr: number; size: number },
        mem: Uint8Array, device: GPUDevice,
    ): number {
        const { offset, length } = alignUploadRange(start, Math.min(end, size), buf.size);
        if (length === 0) return 0;
        // Rounding the range up to a 4-byte boundary can reach past the guest allocation by
        // up to 3 bytes; those are padding the GPU buffer has room for but guest memory may
        // not, so copy what exists and zero the rest rather than reading out of bounds.
        const available = Math.max(0, Math.min(length, mem.length - (guestPtr + offset)));
        if (available === length) {
            device.queue.writeBuffer(buf, offset, mem.buffer, mem.byteOffset + guestPtr + offset, length);
        } else {
            const padded = new Uint8Array(length);
            if (available > 0) padded.set(mem.subarray(guestPtr + offset, guestPtr + offset + available));
            device.queue.writeBuffer(buf, offset, padded);
        }
        noteBufferUpload("d3d8", length, offset === 0 && length >= size);
        return length;
    }

    private uploadVb(vbPtr: number, vb: D3D8VertexBufferRecord, readStart: number, readEnd: number, mem: Uint8Array): GPUBuffer | null {
        return this.uploadRetained("vb", vbPtr, vb, readStart, readEnd, mem);
    }

    private uploadIb(ibPtr: number, ib: D3D8IndexBufferRecord, readStart: number, readEnd: number, mem: Uint8Array): GPUBuffer | null {
        return this.uploadRetained("ib", ibPtr, ib, readStart, readEnd, mem);
    }

    /** Transient index buffer for CPU-expanded D3DPT_TRIANGLEFAN draws (see resolveD3D8Topology /
     *  buildFanIndices). Not retained across draws — caller must registerPooledBuffer it on the
     *  frame that consumes it, same convention as the *UP draw paths' scratch VB/IB buffers. */
    private createTransientIndexBuffer(data: Uint16Array | Uint32Array): GPUBuffer | null {
        const device = this.getGpuDevice();
        if (!device) return null;
        const byteLen = data.byteLength;
        const buffer = device.createBuffer({
            size: Math.max(16, (byteLen + 3) & ~3),
            usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
        });
        device.queue.writeBuffer(buffer, 0, data.buffer as ArrayBuffer, data.byteOffset, byteLen);
        return buffer;
    }

    private resolveDrawFVF(vbFvf: number): number {
        if (this.shaders.isDeclOnly()) {
            return this.syntheticDeclFvf || vbFvf;
        }
        if (this.shaders.isProgrammable()) {
            const vs = this.shaders.getActiveVs();
            if (vs && vs.declStride > 0) {
                return vbFvf || this.fvf;
            }
        }
        if (this.activeVertexShaderHandle !== 0 && vbFvf !== 0) {
            if (!this.warnedShaderFallbacks.has(this.activeVertexShaderHandle)) {
                this.warnedShaderFallbacks.add(this.activeVertexShaderHandle);
                Logger.warn(
                    LogCategory.SYSTEM,
                    `D3D8: vertex shader handle 0x${this.activeVertexShaderHandle.toString(16)}; falling back to VB FVF=0x${vbFvf.toString(16)}`
                );
            }
            return vbFvf;
        }
        return this.fvf;
    }

    private resolveDrawStride(activeFvf: number): number {
        if (this.shaders.isDeclOnly() && this.syntheticDeclStride > 0) {
            return this.syntheticDeclStride;
        }
        return this.getSourceStride(activeFvf);
    }

    /** Stream-0 stride on the programmable link, which reads every stream in place. A
     *  declaration-only shader's synthetic stride describes the fixed-function interleave
     *  target instead, so it does not apply there. */
    private resolveProgrammableStride(activeFvf: number): number {
        if (!this.shaders.isDeclOnly()) return this.resolveDrawStride(activeFvf);
        const stride = this.streamSources[0].stride;
        return stride > 0 ? stride : (this.declStreamStrides[0] ?? 0);
    }

    private updateDeclOnlyMapping(): void {
        const vs = this.shaders.getActiveVs();
        if (!vs || vs.compiled !== null) {
            this.syntheticDeclFvf = 0;
            this.syntheticDeclStride = 0;
            this.declInterleave = null;
            this.declStreamStrides = [];
            return;
        }
        // The declaration is immutable. Warn about a lossy mapping once per shader object.
        let mapped = vs.ffpMapping;
        if (!mapped) {
            mapped = vs.ffpMapping = declToSyntheticFvf(vs.decl, vs.declStride);
            if (!mapped.faithful) {
                Logger.warn(LogCategory.SYSTEM, "D3D8: decl-only layout may not map faithfully to FVF");
            }
        }
        this.syntheticDeclFvf = mapped.fvf;
        this.syntheticDeclStride = mapped.stride;
        this.declInterleave = mapped.interleave ?? null;
        this.declStreamStrides = vs.streamStrides;
    }

    private initDefaultStates(): void {
        this.renderStates.set(createD3D8DefaultRenderStates());
        this.textureStates.set(createD3D8DefaultTextureStates());
    }


    // ---------------------------------------------------------------
    // State setters
    // ---------------------------------------------------------------

    setRenderState(state: number, value: number): void {
        d3d8Census.setRenderState++;
        if (this.recordingStateBlock) { this.recordStateBlock({ op: 'renderState', state, value }); return; }
        if (state >= 0 && state < 256) {
            this.renderStates[state] = value;
        }
    }

    getRenderState(state: number): number {
        return (state >= 0 && state < 256) ? this.renderStates[state] : 0;
    }

    setTextureStageState(stage: number, type: number, value: number): void {
        d3d8Census.setTextureStageState++;
        if (this.recordingStateBlock) { this.recordStateBlock({ op: 'textureStageState', stage, type, value }); return; }
        if (stage >= 0 && stage < 8 && type >= 0 && type < 32) {
            this.textureStates[stage * 32 + type] = value;
        }
    }

    getTextureStageState(stage: number, type: number): number {
        if (stage >= 0 && stage < 8 && type >= 0 && type < 32) {
            return this.textureStates[stage * 32 + type];
        }
        return 0;
    }

    setTransform(type: number, matrix: Float32Array): void {
        d3d8Census.setTransform++;
        if (this.recordingStateBlock) { this.recordStateBlock({ op: 'transform', state: type, matrix: new Float32Array(matrix) }); return; }
        this.transformSlot(type).set(matrix);
        this.mvpDirty = true;
    }

    /** A transform state's stored matrix: created on first use, rewritten in place after
     *  that, because SetTransform runs per object per frame. */
    private transformSlot(type: number): Float32Array {
        let slot = this.transforms.get(type);
        if (!slot) this.transforms.set(type, slot = new Float32Array(16));
        return slot;
    }

    getTransform(type: number): Float32Array | null {
        const matrix = this.transforms.get(type);
        if (matrix) return matrix;
        // A valid unset transform has the identity value at creation and after Reset.
        if (type === D3DTS_VIEW || type === D3DTS_PROJECTION
            || (type >= D3DTS_TEXTURE0 && type < D3DTS_TEXTURE0 + 8)
            || (type >= D3DTS_WORLD && type < D3DTS_WORLD + 256)) {
            return identityMatrix();
        }
        return null;
    }

    // Reused per-draw texture-matrix list (index = stage 0..2); zero-alloc hot path.
    private texMatricesScratch: (Float32Array | null)[] = [null, null, null];

    /** Collect the D3DTS_TEXTURE0..2 matrices for stages whose
     *  D3DTSS_TEXTURETRANSFORMFLAGS is non-DISABLE. Returns null when no stage
     *  transforms so untransformed draws pay nothing (and stay MegaBatch-eligible). */
    private getTexMatricesForDraw(): (Float32Array | null)[] | null {
        let any = false;
        for (let stage = 0; stage < 3; stage++) {
            let m: Float32Array | null = null;
            if (this.textureStates[stage * 32 + D3DTSS_TEXTURETRANSFORMFLAGS] !== 0) {
                m = this.transforms.get(D3DTS_TEXTURE0 + stage) ?? null;
            }
            this.texMatricesScratch[stage] = m;
            if (m) any = true;
        }
        return any ? this.texMatricesScratch : null;
    }

    /** SetTexture by COM pointer (0 unbinds). An unknown pointer binds no surface but keeps
     *  the handle GetTexture answers with. */
    setTextureByPtr(stage: number, texComPtr: number): void {
        d3d8Census.setTexture++;
        const ptr = texComPtr >>> 0;
        if (this.recordingStateBlock) { this.recordStateBlock({ op: 'texture', stage, texPtr: ptr }); return; }
        if (stage >= 0 && stage < 8) {
            this.textures[stage] = ptr === 0 ? null : (this.texSurfaces.get(ptr) ?? null);
            this.textureHandles[stage] = ptr;
        }
    }

    /** CreateTexture: the surface of a smaller level holds the pixels of that mip of the texture.
     *  Levels come in order. A render target has only its full-size level on the GPU. */
    attachTextureLevel(texPtr: number, level: number, levelSurfaceId: number): void {
        const texture = this.texSurfaces.get(texPtr >>> 0);
        const surface = this.surfaceById(levelSurfaceId);
        if (texture?.surfaceType !== 'bitmap_texture' || surface?.surfaceType !== 'bitmap_texture') return;
        (texture.mipSublevels ??= [])[level - 1] = surface;
        texture.caps |= DDSCAPS_MIPMAP;
    }

    /** IDirect3DBaseTexture8::SetLOD on a managed texture: the most detailed level a draw samples. */
    setTextureLod(texPtr: number, lod: number): void {
        const texture = this.texSurfaces.get(texPtr >>> 0);
        if (texture) texture.lod = lod;
    }

    getTextureComPtr(stage: number): number {
        if (stage < 0 || stage >= 8) return 0;
        return this.textureHandles[stage] >>> 0;
    }

    /** CreateTexture: builds the level-0 surface (a render target for D3DUSAGE_RENDERTARGET),
     *  over `guestPtr` from allocateResourceStorage (0 for a render target). */
    registerTexture(texPtr: number, desc: D3D8SurfaceDesc, guestPtr: number): DirectDrawSurfaceState {
        const surface = desc.renderTarget
            ? createRenderTarget(desc.width, desc.height, desc.format)
            : createTextureSurface(desc.width, desc.height, desc.format);
        const storage = this.storageAddress(guestPtr);
        if (storage) surface.surfacePtr = storage;
        this.texSurfaces.set(texPtr >>> 0, surface);
        return surface;
    }

    /** Final texture release: unbound from every stage, forgotten. */
    releaseTexture(texPtr: number): void {
        const ptr = texPtr >>> 0;
        const surface = this.texSurfaces.get(ptr);
        if (surface) {
            for (let i = 0; i < this.textures.length; i++) {
                if (this.textures[i] === surface) this.textures[i] = null;
            }
        }
        this.texSurfaces.delete(ptr);
        this.invalidateTextureComPtr(ptr);
    }

    /** Drop a released texture from every stage that still references it. */
    invalidateTextureComPtr(texComPtr: number): void {
        const ptr = texComPtr >>> 0;
        if (!ptr) return;
        for (let stage = 0; stage < 8; stage++) {
            if ((this.textureHandles[stage] >>> 0) === ptr) {
                this.textures[stage] = null;
                this.textureHandles[stage] = 0;
            }
        }
    }

    clearTextureBindings(): void {
        for (let stage = 0; stage < 8; stage++) {
            this.textures[stage] = null;
            this.textureHandles[stage] = 0;
        }
    }

    /** SetPaletteEntries(PaletteNumber, pEntries): capture 256 PALETTEENTRY
     *  ({peRed,peGreen,peBlue,peFlags}) verbatim — that byte order already matches the
     *  RGBA the shared decoder expects (peFlags = alpha for P8). A fresh array per call
     *  makes the draw-time identity check re-decode textures bound to a swapped palette. */
    setPaletteEntries(paletteNumber: number, entries: Uint32Array): void {
        this.texturePalettes.setPalette(paletteNumber, entries);
    }

    getPaletteEntries(paletteNumber: number, pEntries: number, mem: Uint8Array): boolean {
        return this.texturePalettes.getPaletteEntries(paletteNumber, pEntries, mem);
    }

    setCurrentTexturePalette(paletteNumber: number): void {
        this.texturePalettes.setCurrentTexturePalette(paletteNumber);
    }

    getCurrentTexturePalette(): number {
        return this.texturePalettes.getCurrentTexturePalette();
    }

    /** Re-decode bound P8/A8P8 textures against the device's current palette before a
     *  draw. Only fires when the bound palette differs (by identity) from the one baked
     *  into rgbaScratch, so it is a no-op for the steady state and for non-palettized
     *  textures. This decouples palette binding from upload order (RenderWare sets the
     *  texture palette per glyph, often after the font texture was already uploaded). */
    private bakeTexturePalettes(): void {
        this.ensureTexturePalette(this.textures[0]);
        this.ensureTexturePalette(this.textures[1]);
        this.ensureTexturePalette(this.textures[2]);
    }

    private ensureTexturePalette(surface: DirectDrawSurfaceState | null): void {
        if (!surface || surface.surfaceType !== 'bitmap_texture') return;
        const bmp = surface as BitmapTextureSurface;
        const fmt = bmp.d3dFormat;
        if (fmt !== D3DFMT_P8 && fmt !== D3DFMT_A8P8) return;

        const pal = this.texturePalettes.getPalette(this.texturePalettes.getCurrentTexturePalette());
        if (bmp.palette === pal || !bmp.surfacePtr) return;
        this.bakePalette(bmp, fmt, pal);
        for (const level of bmp.mipSublevels ?? []) {
            if (level.surfaceType === 'bitmap_texture') this.bakePalette(level, fmt, pal);
        }
    }

    private bakePalette(bmp: BitmapTextureSurface, fmt: number, pal: Uint32Array | undefined): void {
        bmp.palette = pal;
        const mem = this.getMemoryView();
        const layout = getD3DTextureLayout(fmt, bmp.width, bmp.height);
        const pitch = bmp.pitch || layout.pitch;
        const px = bmp.width * bmp.height * 4;
        if (bmp.rgbaScratch.length !== px) bmp.rgbaScratch = new Uint8Array(px);
        if (bmp.surfacePtr + pitch * bmp.height > mem.length) return;
        d3d8Census.paletteDecodeBytes += pitch * bmp.height;

        decodeD3DTextureToRgba8(mem, bmp.surfacePtr, bmp.width, bmp.height, fmt, {
            pitch,
            out: bmp.rgbaScratch,
            surfaceFormat: bmp.format,
            palette: pal,
        });
        bmp.gpuNeedsUpload = true;
        bmp.contentVersion = (bmp.contentVersion ?? 0) + 1;
    }

    // NOTE (perf): setPixelShader/setVertexShader/setFVF must NOT invalidate the programmable
    // pipeline cache. The cache key embeds vsHandle:psHandle and shader handles are allocated
    // monotonically (never reused — see D3D8ShaderRegistry.allocHandle), so switching the active
    // shader simply selects a different key; no entry can ever alias a different shader.
    // Clearing here made every SetVertexShader (UE2 does one per mesh) rebuild the
    // GPURenderPipeline + shader module on the next draw — measured ~170 createRenderPipeline/s
    // on XIII. Invalidation lives in delete*Shader (handle retirement) only.
    setPixelShader(handle: number): number {
        d3d8Census.setPixelShader++;
        const token = handle >>> 0;
        if (token === 0) {
            this.submitProgrammablePending();
            this.pixelShaderHandle = 0;
            this.shaders.activePsHandle = 0;
            return 0;
        }
        if (!this.shaders.getPsObject(token)) return 0x8876086c;
        this.pixelShaderHandle = token;
        this.shaders.activePsHandle = token;
        return 0;
    }

    getPixelShaderHandle(): number {
        return this.pixelShaderHandle >>> 0;
    }

    /** CreateVertexShader from its captured declaration tokens (through D3DVSD_END) and
     *  function tokens (null: declaration-only). */
    createVertexShader(declTokens: Uint32Array, fnTokens: Uint32Array | null): { hr: number; handle: number } {
        return this.shaders.createVertexShaderFromTokens(declTokens, fnTokens);
    }

    createPixelShader(fnTokens: Uint32Array): { hr: number; handle: number } {
        return this.shaders.createPixelShaderFromTokens(fnTokens);
    }

    /** Set{Vertex,Pixel}ShaderConstant: `count` vec4 registers from `bits` (the guest's raw
     *  dwords, so NaN payloads survive), `bits` holding at least count × 4 entries. */
    setVertexShaderConstant(start: number, count: number, bits: Uint32Array): number {
        return this.shaders.setVertexShaderConstantBits(start, count, bits);
    }

    setPixelShaderConstant(start: number, count: number, bits: Uint32Array): number {
        return this.shaders.setPixelShaderConstantBits(start, count, bits);
    }

    /** DeleteVertexShader: registry delete + retire its cached pipelines (hygiene). */
    deleteVertexShader(handle: number): number {
        const hr = this.shaders.deleteVertexShader(handle);
        if (hr === 0) this.programmable?.purgeShaderPipelines(handle >>> 0, null);
        return hr;
    }

    /** DeletePixelShader: registry delete + retire its cached pipelines (hygiene). */
    deletePixelShader(handle: number): number {
        const hr = this.shaders.deletePixelShader(handle);
        if (hr === 0) this.programmable?.purgeShaderPipelines(null, handle >>> 0);
        return hr;
    }

    /**
     * Map a D3DPRESENT_PARAMETERS MultiSampleType to the shared executor only when the
     * D3D8 policy accepts it. WebGPU has no portable two-sample attachment, so 2x is
     * refused instead of being silently forwarded to MsaaColorManager/DepthManager.
     * The executor folds an accepted count as
     * max(quality.msaa, guest-requested) at the next frame boundary, so a game that asks for
     * back-buffer MSAA gets it even when quality.msaa is 1. NONE/NONMASKABLE/other → 1 keeps
     * the guest-NONE default byte-identical. Device-global (matches our single-count backend).
     */
    applyPresentMultiSampleType(multiSampleType: number): boolean {
        const t = multiSampleType >>> 0;
        const policy = resolveDxMsaaPolicy(8, t);
        if (this.role !== "front") this.renderer.setGuestRequestedMsaa(policy.supported ? policy.sampleCount : 1);
        return policy.supported;
    }

    /**
     * D3DPRESENT_PARAMETERS.FullScreen_PresentationInterval, as refreshes to hold each
     * Present. Same encoding as d3d9's PresentationInterval; windowed mode is required to
     * pass DEFAULT, which decodes to ONE, so no mode-dependent branch is needed.
     */
    private presentInterval = PRESENT_INTERVAL_ONE;

    setPresentationInterval(rawInterval: number): void {
        this.presentInterval = decodeD3DPresentInterval(rawInterval);
    }

    /** Reset with the D3DPRESENT_PARAMETERS fields it reads (null: no parameters). */
    reset(params: D3D8ResetParams | null): number {
        if (!params) return 0x8876086c;

        const width = Math.max(1, params.width || 800);
        const height = Math.max(1, params.height || 600);
        if (!this.applyPresentMultiSampleType(params.multiSampleType)) {
            return D3DERR_NOTAVAILABLE;
        }
        // FullScreen_PresentationInterval is re-declared by every Reset.
        this.setPresentationInterval(params.presentationInterval);

        Logger.log(LogCategory.SYSTEM, `D3D8 Reset(${width}x${height}, interval=${this.presentInterval})`);

        this.submitProgrammablePending();
        // Only a fullscreen Reset sets the display mode.
        this.setWindowed(params.windowed);
        const resetDeviceWindow = params.deviceWindow >>> 0;
        if (resetDeviceWindow) this.presentWindow = resetDeviceWindow;
        if (this.role !== "render" && this.presentsExclusiveFullscreen) {
            System.getInstance().requestHostResize(width, height, { modeSet: true });
        }
        this.renderTarget = createRenderTarget(width, height);
        this.dropPresentComposite();
        this.dropFrontBufferCopy();
        this.lastPresentSource = null;
        this.rtOverride = null;
        this.viewport = sanitizeViewport({ x: 0, y: 0, width, height, minZ: 0, maxZ: 1 }, width, height);
        this.depthStencilSurfacePtr = 0;
        this.clearTextureBindings();
        this.initDefaultStates();
        this.transforms.clear();
        this.mvpDirty = true;
        this.cachedMVP = null;
        return 0;
    }

    // ── Guest-visible reads of GPU-authored pixels ─────────────────────────────────────

    /** Which of this device's surfaces the GPU wrote since their CPU copy was current. */
    readonly gpuWrites = new GpuWriteLedger();
    /** Depadded RGBA of the readback being landed; grown, never shrunk. */
    private readbackRgba = new Uint8Array(0);
    /** `__d3d8NoReadLockReadback`: the bytes a stale-served Lock handed out, for the compare. */
    private staleServeBytes = new Uint8Array(0);
    /** Whole-surface readbacks of a surface's own storage that have not landed yet. */
    private readonly readbacksInFlight = new WeakMap<RenderSurface, { token: number; promise: Promise<boolean> }>();
    /** Read-Locked render surfaces → the Present count of their last read Lock. */
    private readonly readLockCandidates = new Map<RenderSurface, number>();
    private prefetchEpoch = 0;
    /** Set by the first GetFrontBuffer: from then on every Present keeps a copy of the image
     *  it showed, because the back buffer moves on as soon as the next frame draws. */
    private frontBufferArmed = false;
    private frontBufferCopy: RenderSurface | null = null;
    private lastPresentSource: RenderSurface | null = null;
    /** `gpuWrites` checkpoint taken at the last Present. */
    private presentSerial = 0;
    private warnedUnarmedFrontBuffer = false;

    /**
     * Bring `rect` (null = whole) of a render surface's current pixels into guest memory:
     * into its own storage at `surfacePtr` in its own format, or into `into`. This is the
     * split readback fence — the front decides from `gpuWrites`, the render side reads.
     * Answers synchronously when guest memory already holds the pixels (the GPU has not
     * written since the CPU copy was current), otherwise with a promise of the landing.
     */
    readbackSurface(surfaceId: number, rect: LockRect | null, into?: SurfaceReadbackTarget): boolean | Promise<boolean> {
        const surface = this.renderSurfaceById(surfaceId);
        if (!surface) return false;
        if (this.role === "front") return this.readbackFromTwin(surfaceId, surface, rect);
        const result = this.readbackRenderSurface(surface, rect, into);
        // A twin always settles through a promise: that is where its front reads the answer.
        return this.role === "render" && typeof result === "boolean" ? Promise.resolve(result) : result;
    }

    /** Front: the ledger decides; GPU-authored pixels are the twin's to read back into its
     *  copy of the surface, which this then lands in guest memory. */
    private readbackFromTwin(surfaceId: number, surface: RenderSurface, rect: LockRect | null): boolean | Promise<boolean> {
        if (!this.gpuWrites.needsReadback(surface)) {
            d3d8Census.readbackCpuServed++;
            return true;
        }
        if (!surface.surfacePtr) return false;
        d3d8Census.readbackGpuTrips++;
        const token = this.gpuWrites.checkpoint();
        const region = regionOfBox(clipLockRect(rect, surface.width, surface.height), surface.width, surface.height);
        const whole = region.x === 0 && region.y === 0 && region.width === surface.width && region.height === surface.height;
        return this.adoptTwinSurface(surfaceId, "readbackSurface", (shadow, answer) => {
            if (answer !== true) return false;
            const bpp = Math.max(1, surface.format.bpp >> 3);
            const pitch = Math.max(surface.pitch, surface.width * bpp);
            if (!this.landShadowRows(shadow, surface.surfacePtr, pitch, region.x * bpp, region.y, region.width * bpp, region.height)) return false;
            d3d8Census.readbackBytes += region.width * region.height * bpp;
            if (whole) this.gpuWrites.completeReadback(surface, token);
            return true;
        });
    }

    /** Front: after the call that got here was recorded and its fence ran, take the twin's
     *  copy of `surfaceId` and the twin's answer to `method`. */
    private async adoptTwinSurface(
        surfaceId: number, method: string, land: (shadow: Uint8Array, answer: unknown) => boolean,
    ): Promise<boolean> {
        await null;
        const fetched = await this.splitFetchTexture?.(surfaceId, method);
        if (!fetched?.data) return false;
        return land(fetched.data, fetched.answer);
    }

    /** Copy `rows` rows of `rowBytes` at (xBytes, y) of a surface layout from `shadow` into
     *  guest storage at `base`. Derives the view here: this runs after awaits. */
    private landShadowRows(shadow: Uint8Array, base: number, pitch: number, xBytes: number, y: number, rowBytes: number, rows: number): boolean {
        const mem = this.getMemoryView();
        const last = (y + rows - 1) * pitch + xBytes + rowBytes;
        if (rows <= 0) return true;
        if (base <= 0 || last > shadow.length || base + last > mem.length ||
            (this.bytes.isGuestMemory && !isValidAddress(mem, base + y * pitch + xBytes, last - y * pitch - xBytes, "rw"))) return false;
        for (let r = 0; r < rows; r++) {
            const off = (y + r) * pitch + xBytes;
            mem.set(shadow.subarray(off, off + rowBytes), base + off);
        }
        return true;
    }

    private readbackRenderSurface(surface: RenderSurface, rect: LockRect | null, into?: SurfaceReadbackTarget): boolean | Promise<boolean> {
        const region = regionOfBox(clipLockRect(rect, surface.width, surface.height), surface.width, surface.height);
        const dirty = this.gpuWrites.needsReadback(surface);
        if (into) {
            if (!dirty && surface.surfacePtr) {
                d3d8Census.readbackCpuServed++;
                return this.landFromGuestCopy(surface, region, into);
            }
            return this.startReadback(surface, region, into, false, false);
        }
        if (!dirty) {
            d3d8Census.readbackCpuServed++;
            return true;
        }
        if (!surface.surfacePtr) return false;
        const inflight = this.readbacksInFlight.get(surface);
        if (inflight && !this.gpuWrites.gpuWroteSince(surface, inflight.token)) {
            d3d8Census.readbackPrefetchServed++;
            return inflight.promise.then((ok) =>
                ok || this.startReadback(surface, region, ownReadbackTarget(surface, region), true, false));
        }
        return this.startReadback(surface, region, ownReadbackTarget(surface, region), true, false);
    }

    /** A render surface's guest storage, allocated on first need (a Lock or CopyRects of a
     *  GPU-only target). */
    ensureSurfaceGuestStorage(surfaceId: number): number {
        const surface = this.renderSurfaceById(surfaceId);
        if (!surface) return 0;
        if (surface.surfacePtr > 0) return this.answerAddress(surface.surfacePtr);
        const bpp = Math.max(1, Math.floor(surface.format.bpp / 8));
        const pitch = Math.max(surface.pitch, surface.width * bpp);
        let ptr: number;
        try {
            ptr = this.guestAlloc(pitch * surface.height) || 0;
        } catch {
            return 0;
        }
        if (!ptr) return 0;
        surface.surfacePtr = ptr;
        surface.pitch = pitch;
        return this.answerAddress(ptr);
    }

    // ── Front capture / twin apply ─────────────────────────────────────────────────────
    // What a call changed in guest memory, captured by the front at the call and written by
    // the twin into its own storage before it runs the same call (D3D8-PROFILE-DRAFT 3.4).

    /** Front: open write range of each buffer under a writable Lock (role "front" only). */
    private readonly lockRanges = new Map<object, { kind: "vb" | "ib"; ptr: number; start: number; end: number }>();

    /** Front: the bytes a buffer's open write range covers, as the Unlock about to run will
     *  publish them; null when no writable Lock is open. A view of guest memory. */
    captureLockedGeometry(kind: "vb" | "ib", ptr: number): { start: number; bytes: Uint8Array } | null {
        const resource = (kind === "vb" ? this.vbData : this.ibData).get(ptr);
        const range = resource && this.lockRanges.get(resource);
        if (!resource || !range) return null;
        const mem = this.getMemoryView();
        const from = resource.guestPtr + range.start;
        const to = Math.min(resource.guestPtr + range.end, mem.length);
        return { start: range.start, bytes: mem.subarray(from, Math.max(from, to)) };
    }

    /** Front: buffers with a writable Lock open (a draw may read bytes still being written). */
    get openGeometryWriteLocks(): number {
        return this.lockRanges.size;
    }

    /** Front: each open write range, for the bytes a draw made under the Lock reads. */
    forEachOpenGeometryLock(visit: (kind: "vb" | "ib", ptr: number, start: number, bytes: Uint8Array) => void): void {
        for (const range of this.lockRanges.values()) {
            const captured = this.captureLockedGeometry(range.kind, range.ptr);
            if (captured) visit(range.kind, range.ptr, captured.start, captured.bytes);
        }
    }

    get splitBorrowedBytes(): ReadonlySet<string> { return BORROWED_BYTES; }

    /** Twin: a buffer's bytes as the front's Unlock published them, then that Unlock. */
    unlockGeometryBufferBytes(kind: "vb" | "ib", ptr: number, start: number, bytes: Uint8Array): void {
        this.syncGeometryBufferBytes(kind, ptr, start, bytes);
        this.unlockGeometryBuffer(kind, ptr);
    }

    /** Twin: bytes of a buffer still under a Lock, ahead of a draw that reads them. */
    syncGeometryBufferBytes(kind: "vb" | "ib", ptr: number, start: number, bytes: Uint8Array): void {
        const resource = (kind === "vb" ? this.vbData : this.ibData).get(ptr);
        if (resource && start >= 0) this.writeStorage(resource.guestPtr + start, bytes, resource.size - start);
    }

    /** Front: a surface's storage bytes (a texture level, a render surface) in its guest
     *  layout; a view of guest memory. */
    captureSurfaceBytes(surfaceId: number): Uint8Array | null {
        const surface = this.surfaceById(surfaceId);
        if (!surface?.surfacePtr) return null;
        const mem = this.getMemoryView();
        const end = Math.min(surface.surfacePtr + surfaceStorageBytes(surface), mem.length);
        return end > surface.surfacePtr ? mem.subarray(surface.surfacePtr, end) : null;
    }

    private writeSurfaceBytes(surfaceId: number, bytes: Uint8Array | null): void {
        const surface = this.surfaceById(surfaceId);
        if (surface?.surfacePtr && bytes) this.writeStorage(surface.surfacePtr, bytes, surfaceStorageBytes(surface));
    }

    /** Twin of noteTextureCpuWrite, with the level's bytes. */
    unlockTextureBytes(surfaceId: number, bytes: Uint8Array | null): void {
        this.writeSurfaceBytes(surfaceId, bytes);
        this.noteTextureCpuWrite(surfaceId);
    }

    /** Twin of noteRenderSurfaceCpuWrite, with the surface's bytes. */
    renderSurfaceWriteBytes(surfaceId: number, bytes: Uint8Array | null): void {
        this.writeSurfaceBytes(surfaceId, bytes);
        this.noteRenderSurfaceCpuWrite(surfaceId);
    }

    /** Twin of markSurfaceWritten, with the surface's bytes. */
    surfaceWrittenBytes(surfaceId: number, bytes: Uint8Array | null): void {
        this.writeSurfaceBytes(surfaceId, bytes);
        this.markSurfaceWritten(surfaceId);
    }

    /** Front: the vertex bytes a DrawPrimitiveUP reads at `dataPtr` (at every stride the draw
     *  could step by, so the capture never comes up short); a view of guest memory. */
    captureUpVertexBytes(primitiveType: number, primitiveCount: number, dataPtr: number, stride: number): Uint8Array {
        return this.guestSpan(dataPtr, primCountToVertexCount(primitiveType, primitiveCount) * this.upStrideBound(stride));
    }

    /** Front: DrawIndexedPrimitiveUP's vertex range [0, minIndex + numVertices) and indices. */
    captureIndexedUpBytes(
        primitiveType: number, minVertexIndex: number, numVertices: number, primitiveCount: number,
        indexPtr: number, indexIsUint32: boolean, dataPtr: number, stride: number,
    ): { vertices: Uint8Array; indices: Uint8Array } {
        const vertexCount = (minVertexIndex >>> 0) + (numVertices >>> 0);
        const indexBytes = primCountToVertexCount(primitiveType, primitiveCount) * (indexIsUint32 ? 4 : 2);
        return {
            vertices: this.guestSpan(dataPtr, vertexCount * this.upStrideBound(stride)),
            indices: this.guestSpan(indexPtr, indexBytes),
        };
    }

    private upStrideBound(stride: number): number {
        return Math.max(stride >>> 0, this.declStreamStrides[0] ?? 0, this.syntheticDeclStride);
    }

    private guestSpan(ptr: number, bytes: number): Uint8Array {
        const mem = this.getMemoryView();
        const from = Math.max(0, Math.min(ptr, mem.length));
        return mem.subarray(from, Math.min(mem.length, from + Math.max(0, bytes)));
    }

    /** Twin: UP vertex (and index) bytes land in one scratch block of the arena. */
    private upScratchOff = 0;
    private upScratchSize = 0;
    private upScratch(bytes: number): number {
        if (bytes > this.upScratchSize || this.upScratchOff === 0) {
            if (this.upScratchOff) this.arena?.release(this.upScratchOff);
            this.upScratchSize = Math.max(bytes, 64 * 1024, this.upScratchSize * 2);
            this.upScratchOff = this.arena ? this.arena.alloc(this.upScratchSize) : 0;
        }
        return this.upScratchOff;
    }

    /** Twin of drawPrimitiveUP, with the vertices the front's call read. */
    drawPrimitiveUPBytes(primitiveType: number, primitiveCount: number, stride: number, vertices: Uint8Array): number {
        const off = this.upScratch(vertices.length);
        this.writeStorage(off, vertices, this.upScratchSize);
        return this.drawPrimitiveUP(primitiveType, primitiveCount, off, stride);
    }

    /** Twin of drawIndexedPrimitiveUP, with the vertices and indices the front's call read. */
    drawIndexedPrimitiveUPBytes(
        primitiveType: number, minVertexIndex: number, numVertices: number, primitiveCount: number,
        indexIsUint32: boolean, stride: number, vertices: Uint8Array, indices: Uint8Array,
    ): number {
        const indexOffset = (vertices.length + 15) & ~15;
        const off = this.upScratch(indexOffset + indices.length);
        this.writeStorage(off, vertices, this.upScratchSize);
        this.writeStorage(off + indexOffset, indices, this.upScratchSize - indexOffset);
        return this.drawIndexedPrimitiveUP(primitiveType, minVertexIndex, numVertices, primitiveCount,
            off + indexOffset, indexIsUint32, off, stride);
    }

    /** The guest wrote a render surface's CPU copy (a writable Unlock, a CopyRects into it):
     *  that copy is now the authority the next draw or Present uploads. */
    noteRenderSurfaceCpuWrite(surfaceId: number): void {
        const surface = this.renderSurfaceById(surfaceId);
        if (!surface) return;
        surface.version++;
        surface.gpuDirty = true;
        surface.mode = 'CPU';
        surface.everLocked = true;
        this.gpuWrites.noteCpuWrite(surface);
    }

    /** The guest rewrote a texture level's storage (a writable Unlock, CopyRects,
     *  UpdateTexture): decode it for the next upload. */
    noteTextureCpuWrite(surfaceId: number): void {
        const surface = this.surfaceById(surfaceId);
        // The decode feeds the GPU upload, so a front only counts it.
        if (surface?.surfaceType === 'bitmap_texture') syncBitmapSurfaceFromGuest(surface, this.getMemoryView(), this.role !== "front");
    }

    /** Bytes another subsystem (a video decoder) wrote straight into a texture's storage,
     *  in its own format: uploaded as they are, no decode. */
    markSurfaceWritten(surfaceId: number): void {
        const surface = this.surfaceById(surfaceId);
        if (surface?.surfaceType !== 'bitmap_texture') return;
        surface.gpuNeedsUpload = true;
        surface.contentVersion = (surface.contentVersion ?? 0) + 1;
    }

    /** The guest read-Locked this surface: keep it on the prefetch list. */
    noteReadLockCandidate(surfaceId: number): void {
        const surface = this.renderSurfaceById(surfaceId);
        if (surface) this.readLockCandidates.set(surface, this.prefetchEpoch);
    }

    private startReadback(
        surface: RenderSurface, region: TextureRegion, target: SurfaceReadbackTarget, own: boolean, speculative: boolean,
    ): Promise<boolean> {
        this.submitProgrammablePending();
        const texture = this.renderer.prepareSurfaceReadback(surface);
        const device = this.getGpuDevice();
        if (!texture || !device) return Promise.resolve(false);
        const token = this.gpuWrites.checkpoint();
        const ptr = surface.surfacePtr;
        const whole = region.x === 0 && region.y === 0 && region.width === surface.width && region.height === surface.height;
        const stale = own && (globalThis as { __d3d8NoReadLockReadback?: boolean }).__d3d8NoReadLockReadback === true
            ? token : -1;
        d3d8Census.readbackGpuTrips++;
        const promise = readTextureRegion(device, {
            owner: surface,
            texture,
            region,
            // Own storage is guest memory the guest may have rewritten while the copy was in
            // flight; a speculative read must also never land under an open write Lock.
            stillCurrent: () => surface.gpuTexture === texture && (!own || (surface.surfacePtr === ptr &&
                !this.gpuWrites.cpuWroteSince(surface, token) && !(speculative && surface.lastLockReadOnly === false))),
        }, (rows, stride, _rowBytes, height, format) =>
            this.landReadbackRows(rows, stride, region.width, height, format, target, stale >= 0 ? surface : null, stale),
        ).then((ok) => {
            if (ok) {
                d3d8Census.readbackBytes += region.width * region.height * Math.max(1, target.format.bpp >> 3);
                if (own && whole) this.gpuWrites.completeReadback(surface, token);
            }
            return ok;
        });
        if (own && whole) {
            this.readbacksInFlight.set(surface, { token, promise });
            void promise.finally(() => {
                if (this.readbacksInFlight.get(surface)?.promise === promise) this.readbacksInFlight.delete(surface);
            });
        }
        return promise;
    }

    /** Rows of an RGBA8/BGRA8 readback → `target`, converted to its format. */
    private landReadbackRows(
        rows: Uint8Array, stride: number, width: number, height: number, format: GPUTextureFormat,
        target: SurfaceReadbackTarget, staleOf: RenderSurface | null, staleToken: number,
    ): boolean {
        if (readbackTexelBytes(format) !== 4 || format.endsWith("float")) return false;
        const pixels = width * height;
        if (this.readbackRgba.length < pixels * 4) this.readbackRgba = new Uint8Array(pixels * 4);
        const src = new Uint32Array(rows.buffer, rows.byteOffset, rows.byteLength >> 2);
        const dst = new Uint32Array(this.readbackRgba.buffer, 0, pixels);
        const swap = format.startsWith("bgra");
        const alpha = target.opaque ? 0xff000000 : 0;
        const rowWords = stride >> 2;
        for (let y = 0; y < height; y++) {
            const s = y * rowWords, d = y * width;
            for (let x = 0; x < width; x++) {
                let v = src[s + x]!;
                if (swap) v = (v & 0xff00ff00) | ((v & 0xff) << 16) | ((v >>> 16) & 0xff);
                dst[d + x] = (v | alpha) >>> 0;
            }
        }
        return this.landRgba(width, height, target, staleOf, staleToken);
    }

    /** The CPU copy is current: serve `into` from it without touching the GPU. */
    private landFromGuestCopy(surface: RenderSurface, region: TextureRegion, into: SurfaceReadbackTarget): boolean {
        const bpp = Math.max(1, surface.format.bpp >> 3);
        const pitch = Math.max(surface.pitch, surface.width * bpp);
        const pixels = region.width * region.height;
        if (this.readbackRgba.length < pixels * 4) this.readbackRgba = new Uint8Array(pixels * 4);
        const rgba = convertSurfaceToRGBA(this.getMemoryView(), surface.surfacePtr + region.y * pitch + region.x * bpp,
            region.width, region.height, pitch, surface.format, this.readbackRgba);
        if (rgba !== this.readbackRgba) this.readbackRgba.set(rgba.subarray(0, pixels * 4));
        if (into.opaque) for (let i = 3; i < pixels * 4; i += 4) this.readbackRgba[i] = 0xff;
        return this.landRgba(region.width, region.height, into, null, -1);
    }

    private landRgba(
        width: number, height: number, target: SurfaceReadbackTarget, staleOf: RenderSurface | null, staleToken: number,
    ): boolean {
        // Derived here: this runs after the readback's await, where WASM growth detaches a view.
        // This device's bytes: guest memory, or a render twin's arena.
        const mem = this.getMemoryView();
        const bpp = Math.max(1, target.format.bpp >> 3);
        const rowBytes = width * bpp;
        const span = (height - 1) * target.pitch + rowBytes;
        if (target.ptr <= 0 || target.ptr + span > mem.length ||
            (this.bytes.isGuestMemory && !isValidAddress(mem, target.ptr, span, "rw"))) return false;
        if (staleOf) {
            if (this.staleServeBytes.length < rowBytes * height) this.staleServeBytes = new Uint8Array(rowBytes * height);
            for (let y = 0; y < height; y++) {
                const from = target.ptr + y * target.pitch;
                this.staleServeBytes.set(mem.subarray(from, from + rowBytes), y * rowBytes);
            }
        }
        convertRGBAToSurface(new Uint8ClampedArray(this.readbackRgba.buffer, 0, width * height * 4),
            mem, target.ptr, width, height, target.pitch, target.format);
        if (staleOf) {
            compareStaleServe(staleOf, staleToken, mem, target.ptr, target.pitch, this.staleServeBytes, rowBytes, height, bpp);
        }
        return true;
    }

    /**
     * Start the GPU→CPU readback for render surfaces the guest read-Locks, so the copy
     * can overlap guest work instead of stalling the Lock that asks for it.
     *
     * OPT-IN (`__d3d8LockPrefetch`), because hiding a round trip needs a GAP between the
     * moment the pixels are final and the Lock that reads them, and whether one exists is
     * a property of the title, not of this code. Warcraft III has none — it locks
     * immediately after EndScene, so the kick lands microseconds early and the Lock still
     * blocks for the full trip. Measured there: `fromPrefetch` 239/239 and `memoHits` 0,
     * i.e. every readback relocated and none hidden, p50 25.5→27.0 ms. Reach for this
     * when `readbackStats` shows a title whose Lock is NOT adjacent to its EndScene.
     *
     * Two kick points, because which one can pay depends on where the title locks:
     * EndScene is the earliest moment the frame's pixels are final and covers a title that
     * reads the finished frame before presenting it; Present covers one that locks after.
     *
     * The row that tells them apart is `d3d8Census.readbackPrefetchServed` (a Lock found
     * the kick in flight or landed) against `rtLockGpuWaits` (it paid a trip of its own).
     */
    pumpLockReadbackPrefetch(phase: "endScene" | "present"): void {
        const g = globalThis as Record<string, unknown>;
        if (g["__d3d8LockPrefetch"] !== true) return;
        if (phase === "present") this.prefetchEpoch++;
        const off = phase === "endScene"
            ? "__noD3D8EndScenePrefetch"
            : "__noD3D8PresentPrefetch";
        if (g[off] === true) return;
        for (const [surface, lastRead] of this.readLockCandidates) {
            if (this.prefetchEpoch - lastRead > READ_LOCK_CANDIDATE_FRAMES) {
                this.readLockCandidates.delete(surface);
                continue;
            }
            if (!surface.surfacePtr || !this.gpuWrites.needsReadback(surface)) continue;
            const inflight = this.readbacksInFlight.get(surface);
            if (inflight && !this.gpuWrites.gpuWroteSince(surface, inflight.token)) continue;
            d3d8Census.readbackPrefetches++;
            const whole = { x: 0, y: 0, width: surface.width, height: surface.height };
            void this.startReadback(surface, whole, ownReadbackTarget(surface, whole), true, true);
        }
    }

    /**
     * IDirect3DDevice8::GetFrontBuffer: the image last presented, converted to the
     * destination's format (D3DFMT_A8R8G8B8 is the documented one; alpha is opaque), placed
     * at (originX, originY) — the device window's client origin on the desktop when
     * windowed, (0,0) fullscreen — and clipped to `dest`. False = INVALIDCALL.
     */
    getFrontBuffer(destSurfaceId: number, originX: number, originY: number): boolean | Promise<boolean> {
        d3d8Census.frontBufferReads++;
        const dest = this.surfaceById(destSurfaceId);
        if (dest?.surfaceType !== 'bitmap_texture') return false;
        if (!dest.surfacePtr || !FRONT_BUFFER_DEST_FORMATS.has(detectPixelFormat(dest.format))) return false;
        if (this.role === "front") {
            // What was presented, and where, is the twin's: it lands the rectangle in its copy
            // of the destination and answers with it.
            d3d8Census.frontBufferGpuWaits++;
            const destBpp = Math.max(1, dest.format.bpp >> 3);
            const destPitch = dest.pitch || dest.width * destBpp;
            return this.adoptTwinSurface(destSurfaceId, "getFrontBuffer", (shadow, answer) => {
                if (answer === true) return true;
                const r = answer as FrontBufferLanding | false | undefined;
                if (!r) return false;
                return this.landShadowRows(shadow, dest.surfacePtr, destPitch, r.x * destBpp, r.y, r.width * destBpp, r.height);
            });
        }
        const landing = this.landFrontBuffer(dest, originX, originY);
        if (this.role !== "render") return landing;
        const rect = this.frontBufferLanding;
        return Promise.resolve(landing).then((ok) => (ok && rect ? { ...rect } : ok) as unknown as boolean);
    }

    /** Twin: the rectangle its last getFrontBuffer wrote (null: nothing to write). */
    private frontBufferLanding: FrontBufferLanding | null = null;

    private landFrontBuffer(dest: BitmapTextureSurface, originX: number, originY: number): boolean | Promise<boolean> {
        this.frontBufferLanding = null;
        const source = this.frontBufferSource();
        const x0 = Math.max(0, originX), y0 = Math.max(0, originY);
        const sx = x0 - originX, sy = y0 - originY;
        const width = Math.min(source.width - sx, dest.width - x0);
        const height = Math.min(source.height - sy, dest.height - y0);
        if (width <= 0 || height <= 0) return true;
        this.frontBufferLanding = { x: x0, y: y0, width, height };
        const bpp = Math.max(1, dest.format.bpp >> 3);
        const pitch = dest.pitch || dest.width * bpp;
        const result = this.readbackRenderSurface(source, { left: sx, top: sy, right: sx + width, bottom: sy + height },
            { ptr: dest.surfacePtr + y0 * pitch + x0 * bpp, pitch, format: dest.format, opaque: true });
        if (typeof result !== "boolean") d3d8Census.frontBufferGpuWaits++;
        return result;
    }

    private frontBufferSource(): RenderSurface {
        if (this.frontBufferArmed && this.frontBufferCopy) return this.frontBufferCopy;
        this.frontBufferArmed = true;
        const presented = this.lastPresentSource ?? this.renderTarget;
        if (this.lastPresentSource && this.gpuWrites.changedSince(presented, this.presentSerial) &&
            !this.warnedUnarmedFrontBuffer) {
            this.warnedUnarmedFrontBuffer = true;
            Logger.warn(LogCategory.SYSTEM,
                "D3D8 GetFrontBuffer: the back buffer changed since its Present; this first call answers its " +
                "current contents, every later one the presented image");
        }
        return presented;
    }

    /** Keep the image this Present shows (GetFrontBuffer is armed). */
    private captureFrontBuffer(source: RenderSurface): void {
        let copy = this.frontBufferCopy;
        if (!copy || copy.width !== source.width || copy.height !== source.height) {
            this.dropFrontBufferCopy();
            copy = this.frontBufferCopy = createRenderTarget(source.width, source.height);
        }
        this.renderer.copySurfaceGpuToGpu(source, copy);
        this.gpuWrites.noteGpuWrite(copy);
    }

    private dropFrontBufferCopy(): void {
        const old = this.frontBufferCopy;
        if (!old) return;
        this.frontBufferCopy = null;
        this.renderer.invalidateSurfaceCache(old);
        releaseReadbackStaging(old);
        old.gpuTexture?.destroy();
        old.gpuTexture = undefined;
        old.gpuTextureView = undefined;
    }

    setFVF(fvf: number): void {
        d3d8Census.setVertexShader++;
        this.submitProgrammablePending();
        this.fvf = fvf;
        this.activeVertexShaderHandle = 0;
        this.shaders.activeVsHandle = 0;
        // No pipeline-cache invalidation — see the note on setPixelShader.
    }

    setVertexShaderHandle(handle: number): number {
        d3d8Census.setVertexShader++;
        this.submitProgrammablePending();
        const h = handle >>> 0;
        if (!this.shaders.getVsObject(h)) return 0x8876086c;
        this.activeVertexShaderHandle = h;
        this.shaders.activeVsHandle = h;
        this.fvf = 0;
        this.updateDeclOnlyMapping();
        // No pipeline-cache invalidation — see the note on setPixelShader.
        return 0;
    }

    setMaterial(mat: D3DMaterial7Data): void {
        d3d8Census.setMaterial++;
        this.material = mat;
    }

    /** Snapshot of the current material (GetMaterial / state-block capture). */
    getMaterial(): D3DMaterial7Data {
        const m = this.material;
        return {
            diffuse: { ...m.diffuse },
            ambient: { ...m.ambient },
            specular: { ...m.specular },
            emissive: { ...m.emissive },
            power: m.power,
        };
    }

    /** Harness draw bisect. The shared DDraw executor supports a cumulative upper cut. */
    setDrawScrub(min: number, max: number): void {
        if ((min | 0) !== 0 && (max | 0) >= 0) {
            throw new Error("D3D8 draw scrub currently supports min=0 only");
        }
        this.drawScrubMaxShadow = (max | 0) >= 0 ? max | 0 : -1;
        if (this.role !== "front") this.renderer.setDebugToggle("drawScrubMax", (max | 0) >= 0, max | 0);
    }

    getDrawScrub(): { min: number; max: number; lastFrameDraws: number } {
        // A front's shadow: the scrub it was told (recorded) and the draws it accepted.
        if (this.role === "front") return { min: 0, max: this.drawScrubMaxShadow, lastFrameDraws: this.lastFrameDrawCount };
        const flags = this.renderer.getDebugFlags();
        return {
            min: 0,
            max: flags.drawScrubMax,
            lastFrameDraws: flags.scrubLastFrameDraws,
        };
    }

    getAllTransforms(): { state: number; matrix: Float32Array }[] {
        const out: { state: number; matrix: Float32Array }[] = [];
        for (const [state, matrix] of this.transforms) out.push({ state, matrix });
        return out;
    }

    getAllLights(): { index: number; light: D3DLight7Data }[] {
        const out: { index: number; light: D3DLight7Data }[] = [];
        for (const [index, light] of this.lights) out.push({ index, light });
        return out;
    }

    getEnabledLightIndices(): number[] {
        return Array.from(this.lightsEnabled).sort((a, b) => a - b);
    }

    /** MultiplyTransform: the given matrix composes BEFORE the current one
     *  (row-vector order v' = v·M·T — hierarchical child-then-parent). */
    multiplyTransform(type: number, matrix: Float32Array): void {
        const current = this.transforms.get(type);
        if (current) current.set(multiplyMatricesInto(matrix, current, this.multiplyScratch));
        else this.transformSlot(type).set(matrix);
        this.mvpDirty = true;
    }
    private readonly multiplyScratch = new Float32Array(16);

    // Clip planes: stored faithfully for Get/Set + state blocks and pushed to the shared
    // ddraw executor (device-global binding-6 buffer) so the FFP raster path evaluates them
    // (world space, per D3DRS_CLIPPLANEENABLE). See DDrawWebGPUExecutor.updateClipPlanes.
    private clipPlanes = new Map<number, Float32Array>();

    setClipPlane(index: number, plane: Float32Array): void {
        this.clipPlanes.set(index, new Float32Array(plane));
        if (this.role !== "front") this.renderer.updateClipPlanes(this.getAllClipPlanes());
    }

    getClipPlane(index: number): Float32Array | null {
        return this.clipPlanes.get(index) ?? null;
    }

    // Audited getters (modules/d3d8/split.ts): a front and its twin answer them from their own
    // state, and must agree after a flush.
    getAllRenderStates(): Int32Array { return this.renderStates; }
    getAllTextureStageStates(): Int32Array { return this.textureStates; }
    getIndexBinding(): { ib: number; baseVertex: number } { return { ib: this.indexIB, baseVertex: this.baseVertexIndex }; }
    getViewport(): Viewport { return this.viewport; }
    getDepthStencilSurfacePtr(): number { return this.depthStencilSurfacePtr; }
    getShaderConstants(): { vs: Float32Array; ps: Float32Array } { return { vs: this.shaders.vsConstants, ps: this.shaders.psConstants }; }
    isRecordingStateBlock(): boolean { return this.recordingStateBlock; }
    getStateBlockTokens(): number[] { return [...this.stateBlocks.keys()]; }
    /** Registered resources by COM id (storage addresses differ between the roles by design). */
    getResourceIds(): { vb: number[]; ib: number[]; textures: number[]; surfaces: number[] } {
        const sorted = (keys: Iterable<number>) => [...keys].sort((a, b) => a - b);
        return { vb: sorted(this.vbData.keys()), ib: sorted(this.ibData.keys()),
            textures: sorted(this.texSurfaces.keys()), surfaces: sorted(this.surfaces.keys()) };
    }

    getAllClipPlanes(): { index: number; plane: Float32Array }[] {
        const out: { index: number; plane: Float32Array }[] = [];
        for (const [index, plane] of this.clipPlanes) out.push({ index, plane });
        return out;
    }

    // ── State blocks (D3D8 DWORD tokens) ────────────────────────────────
    private readonly stateBlockRecorder = new KeyedStateBlockRecorder<D3D8StateBlockEntry>(d3d8EntryKey);
    private readonly stateBlocks = new Map<number, D3D8StateBlockEntry[]>();
    private nextStateBlockToken = 1;

    /** True while BeginStateBlock recording is open — Set* calls journal, not apply. */
    get recordingStateBlock(): boolean {
        return this.stateBlockRecorder.isRecording();
    }

    recordStateBlock(entry: D3D8StateBlockEntry): void {
        if (!this.recordingStateBlock) return;
        this.referenceStateBlockBuffer(entry, true);
        const previous = this.stateBlockRecorder.record(entry);
        if (previous) this.referenceStateBlockBuffer(previous, false);
    }

    private referenceStateBlockBuffer(entry: D3D8StateBlockEntry, retain: boolean): void {
        const update = retain ? retainBuffer : releaseBuffer;
        if (entry.op === "streamSource") update(this, "vb", entry.vb);
        else if (entry.op === "indices") update(this, "ib", entry.ib);
    }

    clearBufferReferences(): void {
        if (this.recordingStateBlock) {
            for (const entry of this.stateBlockRecorder.end()) this.referenceStateBlockBuffer(entry, false);
        }
        for (let stream = 0; stream < this.streamSources.length; stream++) this.setStreamSource(stream, 0, 0);
        this.setIndices(0, 0);
        for (const token of this.stateBlocks.keys()) this.deleteStateBlock(token);
    }

    beginStateBlock(): number {
        if (this.stateBlockRecorder.isRecording()) return 0x88760825; // D3DERR_INBEGINSTATEBLOCK
        this.stateBlockRecorder.begin();
        return 0;
    }

    endStateBlock(): { hr: number; token: number } {
        if (!this.stateBlockRecorder.isRecording()) return { hr: 0x88760826, token: 0 }; // D3DERR_NOTINBEGINSTATEBLOCK
        const entries = this.stateBlockRecorder.end();
        const token = this.nextStateBlockToken++;
        this.stateBlocks.set(token, entries);
        return { hr: 0, token };
    }

    applyStateBlock(token: number): number {
        d3d8Census.applyStateBlock++;
        const entries = this.stateBlocks.get(token >>> 0);
        if (!entries) return 0x8876086c; // D3DERR_INVALIDCALL
        applyD3D8StateBlockEntries(this, entries);
        return 0;
    }

    captureStateBlock(token: number): number {
        const entries = this.stateBlocks.get(token >>> 0);
        if (!entries) return 0x8876086c;
        const previous = entries.slice();
        refreshD3D8CapturedEntries(this, entries);
        for (const entry of entries) this.referenceStateBlockBuffer(entry, true);
        for (const entry of previous) this.referenceStateBlockBuffer(entry, false);
        return 0;
    }

    createStateBlock(blockType: number): { hr: number; token: number } {
        if (blockType !== D3DSBT_ALL && blockType !== D3DSBT_PIXELSTATE && blockType !== D3DSBT_VERTEXSTATE) {
            return { hr: 0x8876086c, token: 0 };
        }
        const token = this.nextStateBlockToken++;
        const entries = captureD3D8StateToEntries(this, blockType);
        for (const entry of entries) this.referenceStateBlockBuffer(entry, true);
        this.stateBlocks.set(token, entries);
        return { hr: 0, token };
    }

    deleteStateBlock(token: number): number {
        const entries = this.stateBlocks.get(token >>> 0);
        if (!entries) return 0x8876086c;
        this.stateBlocks.delete(token >>> 0);
        for (const entry of entries) this.referenceStateBlockBuffer(entry, false);
        return 0;
    }

    /** Copies `light` into the index's stored light (created on first use): the caller's
     *  object stays the caller's, and a per-frame SetLight does not allocate. */
    setLight(index: number, light: D3DLight7Data): void {
        d3d8Census.setLight++;
        const slot = this.lights.get(index);
        if (slot) copyD3DLight(slot, light);
        else this.lights.set(index, cloneD3DLight(light));
    }

    /** Retrieve a previously-Set light (for IDirect3DDevice8::GetLight). */
    getLight(index: number): D3DLight7Data | undefined {
        return this.lights.get(index);
    }

    lightEnable(index: number, enable: boolean): void {
        d3d8Census.lightEnable++;
        if (this.recordingStateBlock) { this.recordStateBlock({ op: 'lightEnable', index, enable }); return; }
        if (enable) this.lightsEnabled.add(index);
        else this.lightsEnabled.delete(index);
    }

    isLightEnabled(index: number): boolean {
        return this.lightsEnabled.has(index);
    }

    getFFPLightingState(): FFPLightingState | null {
        const lightingEnabled = !!this.renderStates[D3DRENDERSTATE_LIGHTING];
        
        const ambientVal = this.renderStates[D3DRENDERSTATE_AMBIENT] >>> 0;
        const ambientColor: RGBA = {
            r: ((ambientVal >> 16) & 0xFF) / 255.0,
            g: ((ambientVal >> 8) & 0xFF) / 255.0,
            b: (ambientVal & 0xFF) / 255.0,
            a: ((ambientVal >> 24) & 0xFF) / 255.0,
        };

        const enabledLights: D3DLight7Data[] = [];
        const sortedIndices = Array.from(this.lightsEnabled).sort((a, b) => a - b);
        for (const index of sortedIndices) {
            const light = this.lights.get(index);
            if (light) {
                enabledLights.push(light);
            }
            if (enabledLights.length >= 8) break;
        }

        return {
            lightingEnabled,
            material: this.material,
            lights: enabledLights,
            ambientColor,
            worldMatrix: this.transforms.get(D3DTS_WORLD) ?? identityMatrix(),
            worldViewMatrix: this.getWorldViewMatrix(),
            viewMatrix: this.transforms.get(D3DTS_VIEW) ?? identityMatrix(),
            diffuseSource: this.renderStates[D3DRENDERSTATE_DIFFUSEMATERIALSOURCE],
            ambientSource: this.renderStates[D3DRENDERSTATE_AMBIENTMATERIALSOURCE],
            specularSource: this.renderStates[D3DRENDERSTATE_SPECULARMATERIALSOURCE],
            emissiveSource: this.renderStates[D3DRENDERSTATE_EMISSIVEMATERIALSOURCE],
        };
    }

    // ---------------------------------------------------------------
    // MVP matrix computation
    // ---------------------------------------------------------------

    /** World×View (camera/eye space) for D3DTSS_TCI_CAMERASPACE* texgen. Row-major, same
     *  convention as getMVP. Null only when neither world nor view has been set. */
    getWorldViewMatrix(): Float32Array | null {
        const world = this.transforms.get(D3DTS_WORLD);
        const view = this.transforms.get(D3DTS_VIEW);
        if (!world && !view) return null;
        const result = world ? new Float32Array(world) : identityMatrix();
        return view ? multiplyMatrices(result, view) : result;
    }

    // Reused world-matrix palette for fixed-function vertex blend (max 4 matrices = D3DVBF_3WEIGHTS).
    private readonly blendPaletteScratch: (Float32Array | null)[] = [null, null, null, null];

    // Indexed-blend palette cap. Real HW (DXVK D3D9MaxVertexBlendTransformsHw / the
    // MaxVertexBlendMatrixIndex=7 (the highest advertised index) exposes 8 world matrices
    // D3DTS_WORLDMATRIX(0..7);
    // the per-vertex UBYTE4 selects an index into this palette. SWVP's 256 is out of scope for the
    // FFP path — 8 covers the practical fixed-function skinning set. Documented cap.
    private static readonly MAX_INDEXED_BLEND_MATRICES = 8;
    // Reused full palette for indexed blend (index selects into it; can't shrink to `count`).
    private readonly indexedBlendPaletteScratch: (Float32Array | null)[] =
        new Array(D3D8DeviceAdapter.MAX_INDEXED_BLEND_MATRICES).fill(null);

    /**
     * Fixed-function vertex blend (D3DRS_VERTEXBLEND / GPU skinning) descriptor for a draw whose
     * FVF is XYZBn, else null (→ every non-skinned draw is byte-identical).
     * palette[i] = D3DTS_WORLDMATRIX(i) = transform index D3DTS_WORLD(256)+i (identity when unset),
     * matching the D3D macro. Model verified against DXVK d3d9_device.cpp UpdateFixedFunction /
     * d3d9_fixed_function_vert.vert (D3D9FF_VertexBlendMode_Normal): N+1 matrices for N weights,
     * last weight = 1 − Σ(others).
     *
     * INDEXED (D3DRS_INDEXEDVERTEXBLENDENABLE): the vertex's LAST beta is a D3DFVF_LASTBETA_UBYTE4
     * dword packing 4 unsigned-BYTE matrix indices; iteration i selects palette[index_i] instead of
     * palette[i] (index_i = (packed >> (i*8)) & 0xFF, matching DXVK's R8G8B8A8_USCALED unpack +
     * uint(roundEven(in_BlendIndices[i]))). Requires the UBYTE4 flag. Iteration count = weights + 1
     * (D3DVBF_0WEIGHTS → 1 matrix from index_0, implicit weight 1.0). The full [0..cap) palette is
     * passed since the per-vertex index selects into it. D3DVBF_TWEENING stays inert (null).
     */
    private resolveVertexBlend(activeFvf: number): VertexBlendInput | null {
        const vbf = this.renderStates[D3DRENDERSTATE_VERTEXBLEND] | 0;
        const indexed = (this.renderStates[D3DRENDERSTATE_INDEXEDVERTEXBLENDENABLE] | 0) !== 0;
        const posType = activeFvf & D3DFVF_POSITION_MASK;
        if (posType !== D3DFVF_XYZB1 && posType !== D3DFVF_XYZB2 && posType !== D3DFVF_XYZB3 &&
            posType !== D3DFVF_XYZB4 && posType !== D3DFVF_XYZB5) return null;

        if (indexed) {
            // Requires the UBYTE4 last-beta flag; without it the last beta is a float weight (a
            // non-indexed blend was requested with the indexed enable spuriously set — stay inert).
            if ((activeFvf & D3DFVF_LASTBETA_UBYTE4) === 0) return null;
            // D3DVBF_0WEIGHTS(256)&0xff = 0 explicit weights (single index); 1/2/3 → N weights.
            const w = vbf === D3DVBF_0WEIGHTS ? 0 : vbf;
            if (w !== 0 && w !== D3DVBF_1WEIGHTS && w !== D3DVBF_2WEIGHTS && w !== D3DVBF_3WEIGHTS) return null;
            const count = w + 1; // N weights → N+1 iterations/indices
            for (let i = 0; i < D3D8DeviceAdapter.MAX_INDEXED_BLEND_MATRICES; i++) {
                this.indexedBlendPaletteScratch[i] = this.transforms.get(D3DTS_WORLD + i) ?? null;
            }
            return { palette: this.indexedBlendPaletteScratch, count, indexed: true };
        }

        if (vbf !== D3DVBF_1WEIGHTS && vbf !== D3DVBF_2WEIGHTS && vbf !== D3DVBF_3WEIGHTS) return null;
        const count = vbf + 1; // N weights → N+1 matrices
        for (let i = 0; i < count; i++) {
            this.blendPaletteScratch[i] = this.transforms.get(D3DTS_WORLD + i) ?? null;
        }
        return { palette: this.blendPaletteScratch, count };
    }

    /** View×Projection (world excluded), row-major — the MVP a vertex-blend draw needs because
     *  its positions are pre-blended into WORLD space on the CPU. Null when neither is set. */
    private getViewProjMatrix(): Float32Array | null {
        const view = this.transforms.get(D3DTS_VIEW);
        const proj = this.transforms.get(D3DTS_PROJECTION);
        if (!view && !proj) return null;
        let result = view ? new Float32Array(view) : identityMatrix();
        if (proj) result = multiplyMatrices(result, proj);
        return result;
    }

    /**
     * Resolve the per-draw FFP matrices + lighting, honoring fixed-function vertex blend. For a
     * normal draw these are exactly getMVP()/getWorldViewMatrix()/getFFPLightingState(). For a
     * blended (skinned) draw the CPU converter emits WORLD-space positions/normals, so world MUST
     * be excluded from everything downstream — equivalent to "world = identity for this draw":
     *   mvp        → View·Proj   (VS applies this to the world-space position → correct clip)
     *   worldView  → View        (FFP lighting eye-space pos/normal = View·world-space → correct)
     *   lighting.worldMatrix/worldViewMatrix likewise reset to identity/View.
     * This keeps BOTH the MVP transform and the eye-space lighting inputs correct simultaneously.
     */
    private buildFfpDrawContext(activeFvf: number): {
        blend: VertexBlendInput | null;
        mvp: Float32Array | undefined;
        worldView: Float32Array | null;
        lighting: FFPLightingState | undefined;
    } {
        const blend = this.resolveVertexBlend(activeFvf);
        let mvp = this.getMVP() ?? undefined;
        let worldView = this.getWorldViewMatrix();
        const lighting = this.getFFPLightingState() ?? undefined;
        if (blend) {
            const view = this.transforms.get(D3DTS_VIEW) ?? null;
            mvp = this.getViewProjMatrix() ?? undefined;
            worldView = view ? new Float32Array(view) : null;
            if (lighting) {
                lighting.worldMatrix = identityMatrix();
                lighting.worldViewMatrix = view ? new Float32Array(view) : identityMatrix();
            }
        }
        return { blend, mvp, worldView, lighting };
    }

    getMVP(): Float32Array | null {
        if (!this.mvpDirty && this.cachedMVP) return this.cachedMVP;

        const world = this.transforms.get(D3DTS_WORLD);
        const view = this.transforms.get(D3DTS_VIEW);
        const proj = this.transforms.get(D3DTS_PROJECTION);

        if (!world && !view && !proj) {
            this.cachedMVP = null;
            this.mvpDirty = false;
            return null;
        }

        // MVP = World × View × Projection
        let result = world ? new Float32Array(world) : identityMatrix();
        if (view) result = multiplyMatrices(result, view);
        if (proj) result = multiplyMatrices(result, proj);

        this.cachedMVP = result;
        this.mvpDirty = false;
        return result;
    }

    // ---------------------------------------------------------------
    // Draw calls — delegate to FFPRenderer
    // ---------------------------------------------------------------

    // Draw call diagnostic: log first N draws per frame to identify blurry textures
    private drawDiagCount = 0;
    private drawDiagFrame = 0;
    private drawDiagMaxPerFrame = 0; // 0 = disabled, set via console: d3d8DiagDraws(N)
    private drawDiagLog(kind: string, verticesAddr: number, vertexCount: number, sourceStride = 0, activeFvf = 0, indicesAddr = 0): void {
        if (this.drawDiagMaxPerFrame <= 0) return;
        if (this.drawDiagCount >= this.drawDiagMaxPerFrame) return;
        this.drawDiagCount++;

        const tex0 = this.textures[0];
        const tex1 = this.textures[1];
        const minF = this.textureStates[0 * 32 + D3DTSS_MINFILTER];
        const magF = this.textureStates[0 * 32 + D3DTSS_MAGFILTER];
        const fvf = activeFvf || this.getActiveVertexToken();
        const posType = fvf & 0x000E; // D3DFVF_POSITION_MASK
        const fvfType = posType === 0x0004 ? "RHW" : (posType === 0x0002 ? "XYZ" : `pos0x${posType.toString(16)}`);

        const stride = sourceStride || this.streamSources[0].stride || 32;
        const mem = this.getMemoryView();
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

        // Follow the index buffer for indexed draws so we read the ACTUAL drawn
        // vertices (linear VB[0..] is meaningless for indexed glyph runs).
        const idx = (i: number): number => {
            if (!indicesAddr) return i;
            const a = indicesAddr + i * 2;
            return a + 2 <= mem.length ? view.getUint16(a, true) : i;
        };
        // Apply the MVP (row-vector × row-major matrix, D3D convention) → NDC.
        const mvp = this.getMVP();
        const ndcOf = (x: number, y: number, z: number): string => {
            if (!mvp || mvp.length < 16) return "(no-mvp)";
            const cx = x*mvp[0] + y*mvp[4] + z*mvp[8]  + mvp[12];
            const cy = x*mvp[1] + y*mvp[5] + z*mvp[9]  + mvp[13];
            const cw = x*mvp[3] + y*mvp[7] + z*mvp[11] + mvp[15];
            if (Math.abs(cw) < 1e-6) return "(w~0)";
            return `ndc(${(cx/cw).toFixed(3)},${(cy/cw).toFixed(3)})`;
        };

        let verts = "";
        for (let i = 0; i < Math.min(4, vertexCount); i++) {
            const base = verticesAddr + idx(i) * stride;
            if (base + 16 > mem.length) break;
            const x = view.getFloat32(base, true);
            const y = view.getFloat32(base + 4, true);
            const z = view.getFloat32(base + 8, true);
            const uvOff = base + stride - 8; // UVs are typically last 8 bytes
            const u = uvOff + 8 <= mem.length ? view.getFloat32(uvOff, true).toFixed(3) : "?";
            const v = uvOff + 8 <= mem.length ? view.getFloat32(uvOff + 4, true).toFixed(3) : "?";
            verts += ` v${i}=(${x.toFixed(1)},${y.toFixed(1)},${z.toFixed(2)} uv=${u},${v} ${ndcOf(x,y,z)})`;
        }

        const mvpTag = mvp ? `mvp[sx=${mvp[0].toFixed(3)},sy=${mvp[5].toFixed(3)},tx=${mvp[12].toFixed(3)},ty=${mvp[13].toFixed(3)},w3=${mvp[3].toFixed(3)},w7=${mvp[7].toFixed(3)}]` : "mvp=none";

        // Diffuse vertex color (ARGB) of v0, if FVF has DIFFUSE — offset depends on
        // whether a NORMAL is present (XYZ=12, +NORMAL=12, then DIFFUSE).
        let diffuseTag = "noDiffuse";
        if (fvf & 0x40) {
            const dOff = verticesAddr + 12 + ((fvf & 0x10) ? 12 : 0);
            if (dOff + 4 <= mem.length) diffuseTag = `diffuse=0x${(view.getUint32(dOff, true) >>> 0).toString(16).padStart(8, "0")}`;
        }
        const L = this.getFFPLightingState();
        const c3 = (c: { r: number; g: number; b: number } | undefined) => c ? `${c.r.toFixed(2)},${c.g.toFixed(2)},${c.b.toFixed(2)}` : "?";
        const lightTag = L
            ? `LIGHT[on=${L.lightingEnabled ? 1 : 0} n=${L.lights.length} gAmb=${c3(L.ambientColor)} mEmis=${c3(L.material?.emissive)} mAmb=${c3(L.material?.ambient)} mDif=${c3(L.material?.diffuse)} dSrc=${L.diffuseSource} aSrc=${L.ambientSource} eSrc=${L.emissiveSource}]`
            : "LIGHT[null]";
        const rs = this.renderStates;
        const stateTag =
            `LIGHTING=${rs[D3DRENDERSTATE_LIGHTING]} ` +
            `aBlend=${rs[D3DRENDERSTATE_ALPHABLENDENABLE]} src=${rs[D3DRENDERSTATE_SRCBLEND]} dst=${rs[D3DRENDERSTATE_DESTBLEND]} ` +
            `aTest=${rs[D3DRENDERSTATE_ALPHATESTENABLE]} aRef=${rs[D3DRENDERSTATE_ALPHAREF]} aFunc=${rs[D3DRENDERSTATE_ALPHAFUNC]} ` +
            `texF=0x${(rs[D3DRENDERSTATE_TEXTUREFACTOR] >>> 0).toString(16)} ` +
            `cOp=${this.textureStates[0 * 32 + D3DTSS_COLOROP]} aOp=${this.textureStates[0 * 32 + D3DTSS_ALPHAOP]}`;

        const line =
            `#${this.drawDiagCount} ${kind} fvf=0x${fvf.toString(16)}(${fvfType}) stride=${stride} ` +
            `tex0=${tex0 ? `${tex0.width}x${tex0.height}` : 'none'}${tex0 ? ` fmt=0x${((tex0 as { d3dFormat?: number }).d3dFormat ?? 0).toString(16)}/aMask=0x${((tex0.format?.aMask ?? 0) >>> 0).toString(16)}${(() => { const s = (tex0 as { rgbaScratch?: Uint8Array }).rgbaScratch; if (!s) return '/noScratch'; let a0 = 0, a255 = 0, aMid = 0, a0white = 0, sampleRGB = ''; for (let i = 3; i < s.length; i += 4) { const a = s[i]; if (a === 0) { a0++; if (s[i-3] >= 250 && s[i-2] >= 250 && s[i-1] >= 250) a0white++; if (!sampleRGB) sampleRGB = `${s[i-3]},${s[i-2]},${s[i-1]}`; } else if (a === 255) a255++; else aMid++; } return `/aHist[0=${a0}(white=${a0white},rgb0=${sampleRGB}),255=${a255},mid=${aMid}]`; })()}` : ''} ` +
            `filter=${minF}/${magF} vp=${this.viewport.width}x${this.viewport.height} ${diffuseTag} ${lightTag} ${stateTag} ${mvpTag} ` +
            `vCount=${vertexCount}${verts}`;
        Logger.warn(LogCategory.SYSTEM, `[D3D8-DIAG] ${line}`);
        // Durable sink: the log ring rotates out under D3D8 state spam before a
        // harness can fetch it; this array survives until the next enable.
        const sink = ((globalThis as any).__d3d8diag ??= []);
        sink.push(line);
    }

    /** Console API: call d3d8DiagDraws(N) to log next N draw calls */
    enableDrawDiag(maxPerFrame: number): void {
        this.drawDiagMaxPerFrame = maxPerFrame;
        this.drawDiagCount = 0;
        (globalThis as any).__d3d8diag = [];
        Logger.warn(LogCategory.SYSTEM, `[D3D8-DIAG] Enabled: logging ${maxPerFrame} draws`);
    }

    /** Harness CaptureBus producer for D3D8. D3D8 bypasses draw-handler.ts
     *  but its renderStates/textureStates/textures are the SAME layout the FFP
     *  recordDrawCall consumes — so it feeds the one schema with backend:"d3d8".
     *  Gated by isCapturing() → zero cost when not capturing.
     *  `vertexSourceValid` defaults to `lpVertices > 0` (a real guest pointer never
     *  legitimately sits at NULL) but the decl-interleave path passes `mem` as a local
     *  scratch buffer with vertices starting at offset 0 — a legitimate address that the
     *  default gate would otherwise read as "no vertex buffer". */
    private captureDrawIfArmed(primitiveType: number, vertexType: number, lpVertices: number, count: number, isIndexed: boolean, lpIndices: number, iCount: number, mem: Uint8Array, sourceStride: number, vertexSourceValid = lpVertices > 0): void {
        if (!frameCapture.isCapturing()) return;
        frameCapture.recordDrawCall({
            primitiveType, vertexType, lpVertices, count, lpIndices, iCount, mem, isIndexed, vertexSourceValid,
            rtState: this.activeRenderTarget,
            texStateObj: this.textures[0] ?? null,
            texStateObj1: this.textures[1] ?? null,
            stageTextures: this.textures,
            renderStates: this.renderStates,
            texStates: this.textureStates,
            backend: "d3d8",
            sourceStride,
            mvp: this.getMVP(),
            viewport: {
                x: this.viewport.x, y: this.viewport.y,
                width: this.viewport.width, height: this.viewport.height,
                minZ: this.viewport.minZ ?? 0, maxZ: this.viewport.maxZ ?? 1,
            },
            lighting: this.getFFPLightingState(),
            pixelShader: this.pixelShaderHandle,
            executionDiagnostics: (this.renderer as any).getLastDrawDiagnostics?.() ?? null,
        });
    }

    /** Streams ≥ 1 the active declaration reads that no binding could serve: unbound, no
     *  stride, or starting past the buffer's end (collectExtraStreamBindings' rules). D3D8's
     *  programmable path indexes streams through a shader-declared register map, so such a
     *  stream leaves a register with no source: the draw is refused rather than fed something
     *  arbitrary (D3D9 binds an empty buffer instead). Resolves each stream's buffer into the
     *  draw plan. */
    private validateExtraStreams(vsObj: D3D8VsObject, firstVertex: number): boolean {
        const mask = declStreamMask(vsObj.decl);
        const extraVb = this.drawPlan.extraVb;
        let missing = 0;
        for (let s = 1; s < MAX_VERTEX_STREAMS; s++) {
            if (((mask >>> s) & 1) === 0) continue;
            const src = this.streamSources[s];
            const vb = this.vbData.get(src.vb) ?? null;
            extraVb[s] = vb;
            const stride = src.stride > 0 ? src.stride : (vsObj.streamStrides[s] ?? 0);
            if (!vb || stride <= 0 || firstVertex * stride >= vb.size) missing |= 1 << s;
        }
        if (missing === 0) return true;
        Logger.warn(LogCategory.SYSTEM, `D3D8 draw: decl references unbound/unsized stream(s) ${slotsInMask(missing).join(",")}`);
        return false;
    }

    /** GPU bindings for the streams ≥ 1 validateExtraStreams resolved. Offsets follow stream
     *  0's convention: firstVertex × per-stream stride, and the size runs from that offset — the
     *  origin the executor's vertex-range guard compares against, which owns the rule for a
     *  stream too SHORT for the draw. `vertexCount` is what the draw reads from there. Null when
     *  an upload found no GPU device. */
    private collectExtraStreamBindings(
        vsObj: D3D8VsObject,
        firstVertex: number,
        vertexCount: number,
        mem: Uint8Array,
    ): StreamVertexBinding[] | null {
        const extraVb = this.drawPlan.extraVb;
        const { bindings, missing } = collectExtraStreamBindings(vsObj.decl, (s) => {
            const vb = extraVb[s];
            if (!vb) return null;
            const src = this.streamSources[s];
            const stride = src.stride > 0 ? src.stride : (vsObj.streamStrides[s] ?? 0);
            if (stride <= 0) return null;
            const gpu = this.uploadVb(src.vb, vb, firstVertex * stride, (firstVertex + vertexCount) * stride, mem);
            if (!gpu) return null;
            return { buffer: gpu, offset: 0, size: vb.size, stride };
        }, firstVertex);
        return missing.length > 0 ? null : bindings;
    }

    /** The CPU checks of a decl-only interleave: every stream the plan reads is bound, has a
     *  stride, holds vertices [firstVertex, +vertexCount) and lies in guest memory. Fills the
     *  draw plan's per-stream base and stride. `upStride` > 0 feeds stream 0 from UP data. */
    private validateDeclInterleave(firstVertex: number, vertexCount: number, upPtr: number, upStride: number): boolean {
        const plan = this.declInterleave!;
        const bases = this.drawPlan.streamBase, strides = this.drawPlan.streamStride;
        let resolved = 0;
        for (const c of plan) {
            const bit = 1 << c.stream;
            if (resolved & bit) continue;
            resolved |= bit;
            if (c.stream === 0 && upStride > 0) {
                bases[0] = upPtr;
                strides[0] = upStride;
                this.drawPlan.streamVb[0] = null;
                continue;
            }
            const src = this.streamSources[c.stream];
            const vb = this.vbData.get(src.vb);
            if (!vb) {
                Logger.warn(LogCategory.SYSTEM, `D3D8 decl-only draw: stream ${c.stream} has no VB bound`);
                return false;
            }
            const stride = src.stride > 0 ? src.stride : (this.declStreamStrides[c.stream] ?? 0);
            if (stride <= 0) {
                Logger.warn(LogCategory.SYSTEM, `D3D8 decl-only draw: stream ${c.stream} has no resolvable stride`);
                return false;
            }
            const end = (firstVertex + vertexCount) * stride;
            if (end > vb.size) {
                Logger.warn(
                    LogCategory.SYSTEM,
                    `D3D8 decl-only draw: stream ${c.stream} range out of bounds first=${firstVertex} count=${vertexCount} stride=${stride} size=${vb.size}`
                );
                return false;
            }
            bases[c.stream] = vb.guestPtr;
            strides[c.stream] = stride;
            this.drawPlan.streamVb[c.stream] = vb;
        }
        const memLength = this.getMemoryView().length;
        for (const c of plan) {
            const srcStride = strides[c.stream]!;
            const src = bases[c.stream]! + firstVertex * srcStride + c.srcOffset;
            if (src < 0 || src + (vertexCount - 1) * srcStride + c.size > memLength) return false;
        }
        return true;
    }

    /** Interleave vertices [firstVertex, firstVertex+vertexCount) of every stream the
     *  decl-only plan references (resolved by validateDeclInterleave) into the canonical FVF
     *  layout at scratch[0..). Extra bytes (copied index range) are reserved after the vertex
     *  block. */
    private interleaveDeclStreams(
        firstVertex: number,
        vertexCount: number,
        mem: Uint8Array,
        extraBytes: number,
        retainedKey?: string,
    ): Uint8Array | null {
        const plan = this.declInterleave!;
        const dstStride = this.syntheticDeclStride;
        const vertexBytes = vertexCount * dstStride;
        // The scratch stands in for a guest memory view downstream, and the vertex converter
        // takes whole-buffer u32/f32 views over it — so its LENGTH must be word-aligned, which
        // the appended index block (16-bit indices, odd count) otherwise breaks.
        const total = (vertexBytes + extraBytes + 3) & ~3;
        if (this.declScratch.length < total) {
            this.declScratch = new Uint8Array(Math.max(total, this.declScratch.length * 2, 4096));
            this.declScratchVertexKey = undefined;
        }
        const scratch = this.declScratch;
        if (retainedKey !== undefined && retainedKey === this.declScratchVertexKey &&
            vertexCount === this.declScratchVertexCount && reuseRetainedGeometry()) {
            ffpRetainedVertexStats.declInterleaveHits++;
            ffpRetainedVertexStats.declInterleaveBytesSaved += vertexBytes;
            return scratch;
        }
        this.declScratchVertexKey = undefined;
        this.declScratchIndexKey = undefined;
        d3d8Census.declInterleaveBytes += vertexBytes;
        if (!interleaveDeclVertices(plan, scratch, dstStride, firstVertex, vertexCount, mem,
            this.drawPlan.streamBase, this.drawPlan.streamStride)) {
            return null;
        }
        this.declScratchVertexKey = retainedKey;
        this.declScratchVertexCount = vertexCount;
        return scratch;
    }

    /** FFP draw for a multi-stream decl-only shader: streams are interleaved into the
     *  canonical FVF layout, then rendered as a single-stream draw from scratch memory. */
    private drawDeclInterleavedFFP(primitiveType: number, startVertex: number, vertexCount: number): void {
        const mem = this.getMemoryView();
        const scratch = this.interleaveDeclStreams(startVertex, vertexCount, mem, 0);
        if (!scratch) return;

        this.submitProgrammablePending();
        const mvp = this.getMVP();
        this.renderer.drawPrimitive(
            this.activeRenderTarget,
            primitiveType,
            this.syntheticDeclFvf,
            0,
            vertexCount,
            scratch,
            this.viewport,
            this.stageTexForDraw(0),
            this.renderStates,
            this.textureStates,
            mvp ?? undefined,
            this.stageTexturesForDraw(),
            this.getTexMatricesForDraw(),
            this.getFFPLightingState() ?? undefined,
            this.syntheticDeclStride,
            this.getWorldViewMatrix(), // point-sprite attenuation (D3DRS_POINTSCALEENABLE)
            undefined,
            true
        );
        this.captureDrawIfArmed(primitiveType, this.syntheticDeclFvf, 0, vertexCount, false, 0, 0, scratch, this.syntheticDeclStride, true);
    }

    /** The CPU half of an indexed decl-only draw: the index range (an IB's, or UP indices at
     *  `upIndexPtr` when `upStride` > 0 feeds stream 0) and the interleave's streams. */
    private validateIndexedDeclDraw(
        minIndex: number,
        numVertices: number,
        startIndex: number,
        indexCount: number,
        upPtr: number,
        upStride: number,
        upIndexPtr: number,
        upIndex32: boolean,
    ): number {
        d3d8Census.declInterleaveDraws++;
        const up = upStride > 0;
        const plan = this.drawPlan;
        let indexIsUint32: boolean;
        let ibGuestPtr: number;
        let indexByteOffset: number;
        if (up) {
            indexIsUint32 = upIndex32;
            ibGuestPtr = upIndexPtr;
            indexByteOffset = startIndex * (indexIsUint32 ? 4 : 2);
            plan.ib = null;
        } else {
            const ib = this.ibData.get(this.indexIB);
            if (!ib) {
                Logger.warn(LogCategory.SYSTEM, `D3D8 DrawIndexedPrimitive: no IB bound`);
                return D3DERR_INVALIDCALL;
            }
            indexIsUint32 = ib.format === 102;
            const indexStride = indexIsUint32 ? 4 : 2;
            indexByteOffset = startIndex * indexStride;
            const indexBytes = indexCount * indexStride;
            if (indexByteOffset < 0 || indexBytes < 0 || indexByteOffset + indexBytes > ib.size) {
                Logger.warn(
                    LogCategory.SYSTEM,
                    `D3D8 DrawIndexedPrimitive: IB range out of bounds start=${startIndex} count=${indexCount} size=${ib.size}`
                );
                return D3DERR_INVALIDCALL;
            }
            ibGuestPtr = ib.guestPtr;
            plan.ib = ib;
            if (this.sourceCheck()) {
                checkDrawSource(ib, indexByteOffset, indexBytes, true,
                    D3D8DeviceAdapter.geometryWriteLocks.has(ib), this.getMemoryView());
            }
        }
        const indexBytes = indexCount * (indexIsUint32 ? 4 : 2);
        if (!up) d3d8Census.ibDrawIndexBytes += indexBytes;
        if (this.sourceCheck()) {
            this.checkStreamSources(this.declPlanStreamMask(up),
                (up ? 0 : this.baseVertexIndex) + (minIndex >>> 0), numVertices, this.declStreamStrides);
        }
        const ibStart = ibGuestPtr + indexByteOffset;
        if (ibStart < 0 || ibStart + indexBytes > this.getMemoryView().length) return D3DERR_INVALIDCALL;
        const vertexRangeCount = (minIndex >>> 0) + numVertices;
        if (!this.validateDeclInterleave(up ? 0 : this.baseVertexIndex, vertexRangeCount, upPtr, upStride)) {
            return D3DERR_INVALIDCALL;
        }
        plan.indexIsUint32 = indexIsUint32;
        plan.indexByteOffset = indexByteOffset;
        plan.indexStart = ibStart;
        plan.indexBytes = indexBytes;
        return D3D_OK;
    }

    /** Indexed variant of drawDeclInterleavedFFP — the used index range is copied into the
     *  scratch after the vertex block so both resolve within one memory view. `up`: UP data
     *  feeds stream 0 and the indices (DrawIndexedPrimitiveUP). */
    private drawIndexedDeclInterleavedFFP(
        primitiveType: number,
        minIndex: number,
        numVertices: number,
        indexCount: number,
        up: boolean,
    ): void {
        const plan = this.drawPlan;
        const indexIsUint32 = plan.indexIsUint32;
        const indexBytes = plan.indexBytes;
        const ibStart = plan.indexStart;
        const retainedIndexKey = plan.ib
            ? this.retainedIndexKey(plan.ib, plan.indexByteOffset, indexCount, indexIsUint32) : undefined;

        const mem = this.getMemoryView();
        const vertexRangeCount = (minIndex >>> 0) + numVertices;
        const baseVertex = up ? 0 : this.baseVertexIndex;
        const direct = !up && this.canUseDirectFfp(primitiveType, indexIsUint32)
            ? this.directDeclInput(baseVertex, vertexRangeCount, mem) : undefined;
        const retainedVertexKey = up || direct ? undefined : this.retainedDeclVertexKey(baseVertex);
        let drawMem = mem;
        let indicesOffset = ibStart;
        if (!direct) {
            const scratch = this.interleaveDeclStreams(baseVertex, vertexRangeCount, mem, indexBytes, retainedVertexKey);
            if (!scratch) return;
            drawMem = scratch;
            indicesOffset = vertexRangeCount * this.syntheticDeclStride;
            if (retainedIndexKey !== undefined && retainedIndexKey === this.declScratchIndexKey && reuseRetainedGeometry()) {
                ffpRetainedIndexStats.declCopyHits++;
                ffpRetainedIndexStats.declCopyBytesSaved += indexBytes;
            } else {
                scratch.set(mem.subarray(ibStart, ibStart + indexBytes), indicesOffset);
                this.declScratchIndexKey = retainedIndexKey;
            }
        }

        this.submitProgrammablePending();
        const mvp = this.getMVP();
        this.renderer.drawIndexedPrimitive(
            this.activeRenderTarget,
            primitiveType,
            this.syntheticDeclFvf,
            0,
            vertexRangeCount,
            indicesOffset,
            indexCount,
            drawMem,
            this.viewport,
            this.stageTexForDraw(0),
            this.renderStates,
            this.textureStates,
            mvp ?? undefined,
            this.stageTexturesForDraw(),
            this.getTexMatricesForDraw(),
            0,
            this.getFFPLightingState() ?? undefined,
            this.syntheticDeclStride,
            indexIsUint32,
            undefined,
            retainedVertexKey,
            retainedIndexKey,
            direct,
            true
        );
        if (!direct) this.captureDrawIfArmed(primitiveType, this.syntheticDeclFvf, 0, vertexRangeCount, true, indicesOffset, indexCount, drawMem, this.syntheticDeclStride, true);
    }

    /** The VB streams a decl-only draw's interleave plan reads; stream 0 is left out when it
     *  is fed from UP data. */
    private declPlanStreamMask(upStream0: boolean): number {
        let mask = 0;
        for (const copy of this.declInterleave ?? []) mask |= 1 << copy.stream;
        return upStream0 ? mask & ~1 : mask;
    }

    /** `__d3d8SourceCheck` over every bound VB stream in `mask` for vertices
     *  [firstVertex, firstVertex + vertexCount), at each stream's own stride. */
    private checkStreamSources(mask: number, firstVertex: number, vertexCount: number, fallbackStrides: readonly number[]): void {
        if (vertexCount <= 0 || firstVertex < 0) return;
        const mem = this.getMemoryView();
        for (let stream = 0; mask >>> stream; stream++) {
            if (((mask >>> stream) & 1) === 0) continue;
            const source = this.streamSources[stream];
            const vb = source && this.vbData.get(source.vb);
            if (!vb) continue;
            const stride = source.stride > 0 ? source.stride : (fallbackStrides[stream] ?? 0);
            if (stride <= 0) continue;
            checkDrawSource(vb, firstVertex * stride, vertexCount * stride, false,
                D3D8DeviceAdapter.geometryWriteLocks.has(vb), mem);
        }
    }

    /** The programmable link's streams beyond stream 0 (which the draw already checked). */
    private checkProgrammableExtraStreams(firstVertex: number, vertexCount: number): void {
        const vs = this.shaders.getActiveVs();
        if (vs) this.checkStreamSources(declStreamMask(vs.decl) & ~1, firstVertex, vertexCount, vs.streamStrides);
    }

    private noteDrawForDebug(primitiveType: number, numVerts: number, numIndices?: number): void {
        this.frameSnapshot.drawCalls++;
        this.frameSnapshot.frameId = ++this.frameIdCounter;
        const last = this.frameSnapshot.lastDraw;
        if (last) {
            last.primitiveType = primitiveType;
            last.numVerts = numVerts;
            last.numIndices = numIndices;
            last.timestamp = Date.now();
        } else {
            this.frameSnapshot.lastDraw = { api: "d3d8", primitiveType, numVerts, numIndices, timestamp: Date.now() };
        }
    }

    // ── Draws ────────────────────────────────────────────────────────────────────────
    // Each draw is a validate step and a GPU tail. Validation decides the HRESULT from device
    // state alone — counters, the FFP-vs-programmable choice, every binding/range check — and
    // fills drawPlan; the tail does the GPU work and answers nothing: a failure there (no GPU
    // device, no pipeline) drops the draw. A split front runs the first half only.

    /** Per-draw validation result the GPU tail reads; reused, so a draw allocates nothing. */
    private readonly drawPlan = new D3D8DrawPlan();

    /** Draws refused by validation and draws whose GPU tail ran, on this side. */
    readonly drawOutcomes = { refused: 0, rendered: 0 };

    /** The executor's draw/skip counters; a front has no executor. */
    getExecutorStats(): Record<string, number> | null {
        return this.role === "front" ? null : { ...this.renderer.getRenderStats() };
    }

    drawPrimitive(primitiveType: number, startVertex: number, primitiveCount: number): number {
        const hr = this.validateDrawPrimitive(primitiveType, startVertex, primitiveCount);
        // After validation: a refused draw wrote nothing and must not cost a readback.
        if (hr === D3D_OK) this.gpuWrites.noteGpuWrite(this.activeRenderTarget);
        if (hr !== D3D_OK) this.drawOutcomes.refused++;
        else if (this.role !== "front") this.drawOutcomes.rendered++;
        if (hr === D3D_OK && this.role !== "front") this.renderDrawPrimitive(primitiveType, startVertex, primitiveCount);
        return hr;
    }

    private validateDrawPrimitive(primitiveType: number, startVertex: number, primitiveCount: number): number {
        const vertexCount = primCountToVertexCount(primitiveType, primitiveCount);
        this.noteDrawForDebug(primitiveType, vertexCount);
        const programmableLink = this.usesProgrammableLink();
        d3d8Census.drawPrimitive++;
        d3d8Census.primitives += primitiveCount;
        if (programmableLink) d3d8Census.programmableDraws++;
        const plan = this.drawPlan;
        plan.programmable = programmableLink;
        plan.declInterleaved = !programmableLink && this.isDeclOnly() && this.declInterleave !== null;
        if (plan.declInterleaved) {
            d3d8Census.declInterleaveDraws++;
            if (this.sourceCheck()) this.checkStreamSources(this.declPlanStreamMask(false), startVertex, vertexCount, this.declStreamStrides);
            return this.validateDeclInterleave(startVertex, vertexCount, 0, 0) ? D3D_OK : D3DERR_INVALIDCALL;
        }
        const vb = this.vbData.get(this.streamSources[0].vb);
        if (!vb) {
            Logger.warn(LogCategory.SYSTEM, `D3D8 DrawPrimitive: no VB bound`);
            return D3DERR_INVALIDCALL;
        }

        const activeFvf = this.resolveDrawFVF(vb.fvf);
        const sourceStride = programmableLink
            ? this.resolveProgrammableStride(activeFvf)
            : this.resolveDrawStride(activeFvf);
        if (sourceStride <= 0) {
            Logger.warn(LogCategory.SYSTEM, `D3D8 DrawPrimitive: invalid source stride=${sourceStride} fvf=0x${activeFvf.toString(16)}`);
            return D3DERR_INVALIDCALL;
        }
        const vertexByteOffset = startVertex * sourceStride;
        const vertexBytes = vertexCount * sourceStride;
        if (vertexByteOffset < 0 || vertexBytes < 0 || vertexByteOffset + vertexBytes > vb.size) {
            Logger.warn(
                LogCategory.SYSTEM,
                `D3D8 DrawPrimitive: VB range out of bounds start=${startVertex} count=${vertexCount} stride=${sourceStride} size=${vb.size}`
            );
            return D3DERR_INVALIDCALL;
        }
        d3d8Census.vbDrawVertexBytes += vertexBytes;
        if (this.sourceCheck()) {
            checkDrawSource(vb, vertexByteOffset, vertexBytes, false,
                D3D8DeviceAdapter.geometryWriteLocks.has(vb), this.getMemoryView());
            if (programmableLink) this.checkProgrammableExtraStreams(startVertex, vertexCount);
        }
        if (programmableLink && !this.validateExtraStreams(this.shaders.getActiveVs()!, startVertex)) {
            return D3DERR_INVALIDCALL;
        }
        plan.vb = vb;
        plan.activeFvf = activeFvf;
        plan.sourceStride = sourceStride;
        return D3D_OK;
    }

    private renderDrawPrimitive(primitiveType: number, startVertex: number, primitiveCount: number): void {
        this.bakeTexturePalettes();
        const plan = this.drawPlan;
        const vertexCount = primCountToVertexCount(primitiveType, primitiveCount);
        if (plan.declInterleaved) {
            this.drawDeclInterleavedFFP(primitiveType, startVertex, vertexCount);
            return;
        }
        const vb = plan.vb!;
        const activeFvf = plan.activeFvf;
        const sourceStride = plan.sourceStride;
        const vertexByteOffset = startVertex * sourceStride;
        const mem = this.getMemoryView();

        if (plan.programmable) {
            const programmable = this.programmable;
            if (!programmable || this.renderer.scrubDraw()) return;
            programmable.syncTextures(this, this.renderer);
            const gpuBuffer = this.uploadVb(this.streamSources[0].vb, vb,
                vertexByteOffset, vertexByteOffset + vertexCount * sourceStride, mem);
            if (!gpuBuffer) return;
            const extraStreams = this.collectExtraStreamBindings(
                this.shaders.getActiveVs()!, startVertex, vertexCount, mem,
            );
            if (extraStreams === null) return;
            const { topology, needsFanExpansion, isLineOrPoint } = resolveD3D8Topology(primitiveType);
            const pipelineId = programmable.resolveProgrammablePipeline(
                this, this.shaders, topology, isLineOrPoint, sourceStride,
            );
            if (pipelineId < 0) return;
            const bindStateIndex = programmable.captureDrawState(this, this.shaders);
            if (needsFanExpansion) {
                const fanIndices = buildFanIndices(
                    primitiveCount, undefined, this.fanIndexScratch16(primitiveCount * 3), undefined);
                const ibGpu = this.createTransientIndexBuffer(fanIndices);
                if (!ibGpu) return;
                programmable.getCommandRecorder().recordDrawIndexed({
                    pipelineId,
                    vbGpuBuffer: gpuBuffer,
                    vbOffset: vertexByteOffset,
                    vbSize: vb.size - vertexByteOffset,
                    ibGpuBuffer: ibGpu,
                    ibFormat: fanIndices instanceof Uint32Array ? "uint32" : "uint16",
                    indexCount: primitiveCount * 3,
                    startIndex: 0,
                    baseVertex: 0,
                    bindStateIndex,
                    extraStreams: extraStreams.length > 0 ? extraStreams : undefined,
                    viewport: programmable.drawViewport(this),
                });
                programmable.getCommandRecorder().registerPooledBuffer(ibGpu);
            } else {
                programmable.getCommandRecorder().recordDraw({
                    pipelineId,
                    gpuBuffer,
                    bufferOffset: vertexByteOffset,
                    bufferSize: vb.size - vertexByteOffset,
                    vertexCount,
                    startVertex: 0,
                    bindStateIndex,
                    extraStreams: extraStreams.length > 0 ? extraStreams : undefined,
                    viewport: programmable.drawViewport(this),
                });
            }
            this.drawDiagLog("DP-prog", vb.guestPtr + vertexByteOffset, vertexCount, sourceStride, activeFvf);
            return;
        }

        this.submitProgrammablePending();

        const verticesAddr = vb.guestPtr + vertexByteOffset;
        const ctx = this.buildFfpDrawContext(activeFvf);

        this.drawDiagLog("DP", verticesAddr, vertexCount, sourceStride, activeFvf);

        this.renderer.drawPrimitive(
            this.activeRenderTarget,
            primitiveType,
            activeFvf,
            verticesAddr,
            vertexCount,
            mem,
            this.viewport,
            this.stageTexForDraw(0),
            this.renderStates,
            this.textureStates,
            ctx.mvp,
            this.stageTexturesForDraw(),
            this.getTexMatricesForDraw(),
            ctx.lighting,
            sourceStride,
            ctx.worldView, // point-sprite attenuation (D3DRS_POINTSCALEENABLE)
            ctx.blend,     // fixed-function vertex blend (GPU skinning)
            true
        );
        this.captureDrawIfArmed(primitiveType, activeFvf, verticesAddr, vertexCount, false, 0, 0, mem, sourceStride);
    }

    drawPrimitiveUP(primitiveType: number, primitiveCount: number, dataPtr: number, stride: number): number {
        const hr = this.validateDrawPrimitiveUP(primitiveType, primitiveCount, dataPtr, stride);
        // After validation: a refused draw wrote nothing and must not cost a readback.
        if (hr === D3D_OK) this.gpuWrites.noteGpuWrite(this.activeRenderTarget);
        if (hr === D3D_OK && this.role !== "front") this.renderDrawPrimitiveUP(primitiveType, primitiveCount, dataPtr);
        return hr;
    }

    private validateDrawPrimitiveUP(primitiveType: number, primitiveCount: number, dataPtr: number, stride: number): number {
        const vertexCount = primCountToVertexCount(primitiveType, primitiveCount);
        this.noteDrawForDebug(primitiveType, vertexCount);
        const programmableLink = this.usesProgrammableLink();
        d3d8Census.drawPrimitiveUP++;
        d3d8Census.primitives += primitiveCount;
        if (programmableLink) d3d8Census.programmableDraws++;
        const plan = this.drawPlan;
        plan.programmable = programmableLink;
        plan.declInterleaved = !programmableLink && this.isDeclOnly() && this.declInterleave !== null;
        if (plan.declInterleaved) {
            // UP data feeds stream 0; streams ≥ 1 keep their SetStreamSource bindings.
            const s0 = stride > 0 ? stride : (this.declStreamStrides[0] ?? 0);
            if (s0 <= 0) return D3DERR_INVALIDCALL;
            d3d8Census.upVertexBytes += vertexCount * s0;
            d3d8Census.declInterleaveDraws++;
            if (this.sourceCheck()) this.checkStreamSources(this.declPlanStreamMask(true), 0, vertexCount, this.declStreamStrides);
            return this.validateDeclInterleave(0, vertexCount, dataPtr, s0) ? D3D_OK : D3DERR_INVALIDCALL;
        }
        const activeFvf = this.isDeclOnly()
            ? this.syntheticDeclFvf
            : (this.shaders.activeVsHandle !== 0 ? this.fvf : this.getActiveVertexToken());
        const effectiveStride = !this.isDeclOnly() ? stride
            : programmableLink ? (stride > 0 ? stride : (this.declStreamStrides[0] ?? 0))
            : this.syntheticDeclStride > 0 ? this.syntheticDeclStride : stride;
        // A vertex shader's stream-0 layout is its declaration, not an FVF (SetVertexShader with a
        // handle leaves none): only the fixed-function path needs one.
        if (activeFvf === 0 && !programmableLink) {
            Logger.warn(LogCategory.SYSTEM, `D3D8 DrawPrimitiveUP: no valid FVF for active vertex shader token=0x${this.getActiveVertexToken().toString(16)}`);
            return D3DERR_INVALIDCALL;
        }
        d3d8Census.upVertexBytes += vertexCount * effectiveStride;
        if (programmableLink && !this.validateExtraStreams(this.shaders.getActiveVs()!, 0)) return D3DERR_INVALIDCALL;
        plan.activeFvf = activeFvf;
        plan.sourceStride = effectiveStride;
        return D3D_OK;
    }

    private renderDrawPrimitiveUP(primitiveType: number, primitiveCount: number, dataPtr: number): void {
        this.bakeTexturePalettes();
        const plan = this.drawPlan;
        const vertexCount = primCountToVertexCount(primitiveType, primitiveCount);
        if (plan.declInterleaved) {
            this.drawDeclInterleavedFFP(primitiveType, 0, vertexCount);
            return;
        }
        const mem = this.getMemoryView();
        const activeFvf = plan.activeFvf;
        const effectiveStride = plan.sourceStride;

        if (plan.programmable) {
            const programmable = this.programmable;
            if (!programmable || this.renderer.scrubDraw()) return;
            programmable.syncTextures(this, this.renderer);
            const device = this.getGpuDevice();
            if (!device) return;
            const byteSize = vertexCount * effectiveStride;
            const gpuBuffer = device.createBuffer({
                size: Math.max(16, byteSize),
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
            });
            device.queue.writeBuffer(gpuBuffer, 0, mem.buffer, mem.byteOffset + dataPtr, byteSize);
            const extraStreams = this.collectExtraStreamBindings(
                this.shaders.getActiveVs()!, 0, vertexCount, mem,
            );
            if (extraStreams === null) { gpuBuffer.destroy(); return; }
            const { topology, needsFanExpansion } = resolveD3D8Topology(primitiveType);
            // UP draws force cull-none regardless of topology (pre-existing behavior).
            const pipelineId = programmable.resolveProgrammablePipeline(
                this, this.shaders, topology, true, effectiveStride,
            );
            if (pipelineId < 0) { gpuBuffer.destroy(); return; }
            const bindStateIndex = programmable.captureDrawState(this, this.shaders);
            programmable.getCommandRecorder().registerPooledBuffer(gpuBuffer);
            if (needsFanExpansion) {
                const fanIndices = buildFanIndices(
                    primitiveCount, undefined, this.fanIndexScratch16(primitiveCount * 3), undefined);
                const ibGpu = this.createTransientIndexBuffer(fanIndices);
                if (!ibGpu) return;
                programmable.getCommandRecorder().recordDrawIndexed({
                    pipelineId,
                    vbGpuBuffer: gpuBuffer,
                    vbOffset: 0,
                    vbSize: byteSize,
                    ibGpuBuffer: ibGpu,
                    ibFormat: fanIndices instanceof Uint32Array ? "uint32" : "uint16",
                    indexCount: primitiveCount * 3,
                    startIndex: 0,
                    baseVertex: 0,
                    bindStateIndex,
                    extraStreams: extraStreams.length > 0 ? extraStreams : undefined,
                    viewport: programmable.drawViewport(this),
                });
                programmable.getCommandRecorder().registerPooledBuffer(ibGpu);
            } else {
                programmable.getCommandRecorder().recordDraw({
                    pipelineId,
                    gpuBuffer,
                    bufferOffset: 0,
                    bufferSize: byteSize,
                    vertexCount,
                    startVertex: 0,
                    bindStateIndex,
                    extraStreams: extraStreams.length > 0 ? extraStreams : undefined,
                    viewport: programmable.drawViewport(this),
                });
            }
            return;
        }

        this.submitProgrammablePending();

        const ctx = this.buildFfpDrawContext(activeFvf);

        this.drawDiagLog("DPUP", dataPtr, vertexCount, effectiveStride, activeFvf);

        this.renderer.drawPrimitive(
            this.activeRenderTarget,
            primitiveType,
            activeFvf,
            dataPtr,
            vertexCount,
            mem,
            this.viewport,
            this.stageTexForDraw(0),
            this.renderStates,
            this.textureStates,
            ctx.mvp,
            this.stageTexturesForDraw(),
            this.getTexMatricesForDraw(),
            ctx.lighting,
            effectiveStride,
            ctx.worldView, // point-sprite attenuation (D3DRS_POINTSCALEENABLE)
            ctx.blend,     // fixed-function vertex blend (GPU skinning)
            true
        );
        this.captureDrawIfArmed(primitiveType, activeFvf, dataPtr, vertexCount, false, 0, 0, mem, effectiveStride);
    }

    drawIndexedPrimitive(primitiveType: number, minIndex: number, numVertices: number, startIndex: number, primitiveCount: number): number {
        const hr = this.validateDrawIndexedPrimitive(primitiveType, minIndex, numVertices, startIndex, primitiveCount);
        // After validation: a refused draw wrote nothing and must not cost a readback.
        if (hr === D3D_OK) this.gpuWrites.noteGpuWrite(this.activeRenderTarget);
        if (hr !== D3D_OK) this.drawOutcomes.refused++;
        else if (this.role !== "front") this.drawOutcomes.rendered++;
        if (hr === D3D_OK && this.role !== "front") this.renderDrawIndexedPrimitive(primitiveType, minIndex, numVertices, startIndex, primitiveCount);
        return hr;
    }

    private validateDrawIndexedPrimitive(primitiveType: number, minIndex: number, numVertices: number, startIndex: number, primitiveCount: number): number {
        const indexCount = primCountToVertexCount(primitiveType, primitiveCount);
        this.noteDrawForDebug(primitiveType, numVertices, indexCount);
        const programmableLink = this.usesProgrammableLink();
        d3d8Census.drawIndexedPrimitive++;
        d3d8Census.primitives += primitiveCount;
        if (programmableLink) d3d8Census.programmableDraws++;
        const plan = this.drawPlan;
        plan.programmable = programmableLink;
        plan.declInterleaved = !programmableLink && this.isDeclOnly() && this.declInterleave !== null;
        if (plan.declInterleaved) {
            return this.validateIndexedDeclDraw(minIndex, numVertices, startIndex, indexCount, 0, 0, 0, false);
        }
        const vb = this.vbData.get(this.streamSources[0].vb);
        const ib = this.ibData.get(this.indexIB);
        if (!vb || !ib) {
            Logger.warn(LogCategory.SYSTEM, `D3D8 DrawIndexedPrimitive: no VB/IB bound`);
            return D3DERR_INVALIDCALL;
        }

        const activeFvf = this.resolveDrawFVF(vb.fvf);
        const sourceStride = programmableLink
            ? this.resolveProgrammableStride(activeFvf)
            : this.resolveDrawStride(activeFvf);
        if (sourceStride <= 0) {
            Logger.warn(LogCategory.SYSTEM, `D3D8 DrawIndexedPrimitive: invalid source stride=${sourceStride} fvf=0x${activeFvf.toString(16)}`);
            return D3DERR_INVALIDCALL;
        }
        const minVertexIndex = minIndex >>> 0;
        const baseVertexByteOffset = this.baseVertexIndex * sourceStride;
        const vertexRangeCount = (minVertexIndex + numVertices) >>> 0;
        const vertexBytes = vertexRangeCount * sourceStride;
        if (baseVertexByteOffset < 0 || vertexBytes < 0 || baseVertexByteOffset + vertexBytes > vb.size) {
            Logger.warn(
                LogCategory.SYSTEM,
                `D3D8 DrawIndexedPrimitive: VB range out of bounds base=${this.baseVertexIndex} min=${minVertexIndex} count=${numVertices} stride=${sourceStride} size=${vb.size}`
            );
            return D3DERR_INVALIDCALL;
        }

        const indexIsUint32 = ib.format === 102;
        const indexStride = indexIsUint32 ? 4 : 2;
        const indexByteOffset = startIndex * indexStride;
        const indexBytes = indexCount * indexStride;
        if (indexByteOffset < 0 || indexBytes < 0 || indexByteOffset + indexBytes > ib.size) {
            Logger.warn(
                LogCategory.SYSTEM,
                `D3D8 DrawIndexedPrimitive: IB range out of bounds start=${startIndex} count=${indexCount} size=${ib.size}`
            );
            return D3DERR_INVALIDCALL;
        }
        d3d8Census.vbDrawVertexBytes += numVertices * sourceStride;
        d3d8Census.ibDrawIndexBytes += indexBytes;
        if (this.sourceCheck()) {
            const locks = D3D8DeviceAdapter.geometryWriteLocks, m = this.getMemoryView();
            checkDrawSource(vb, baseVertexByteOffset + minVertexIndex * sourceStride, numVertices * sourceStride,
                false, locks.has(vb), m);
            checkDrawSource(ib, indexByteOffset, indexBytes, true, locks.has(ib), m);
            if (programmableLink) this.checkProgrammableExtraStreams(this.baseVertexIndex + minVertexIndex, numVertices);
        }
        if (programmableLink) {
            if (!this.validateExtraStreams(this.shaders.getActiveVs()!, this.baseVertexIndex)) return D3DERR_INVALIDCALL;
            // A fan over an index buffer is expanded from the real index values on the CPU.
            if (primitiveType === D3DPT_TRIANGLEFAN &&
                !guestIndexRangeReadable(this.getMemoryView(), ib.guestPtr + indexByteOffset, indexCount, indexIsUint32,
                    this.bytes.isGuestMemory)) {
                return D3DERR_INVALIDCALL;
            }
        }
        plan.vb = vb;
        plan.ib = ib;
        plan.activeFvf = activeFvf;
        plan.sourceStride = sourceStride;
        plan.indexIsUint32 = indexIsUint32;
        plan.indexByteOffset = indexByteOffset;
        return D3D_OK;
    }

    private renderDrawIndexedPrimitive(primitiveType: number, minIndex: number, numVertices: number, startIndex: number, primitiveCount: number): void {
        this.bakeTexturePalettes();
        const plan = this.drawPlan;
        const indexCount = primCountToVertexCount(primitiveType, primitiveCount);
        if (plan.declInterleaved) {
            this.drawIndexedDeclInterleavedFFP(primitiveType, minIndex, numVertices, indexCount, false);
            return;
        }
        const vb = plan.vb!, ib = plan.ib!;
        const activeFvf = plan.activeFvf;
        const sourceStride = plan.sourceStride;
        const indexIsUint32 = plan.indexIsUint32;
        const indexByteOffset = plan.indexByteOffset;
        const baseVertexByteOffset = this.baseVertexIndex * sourceStride;
        const vertexRangeCount = ((minIndex >>> 0) + numVertices) >>> 0;
        const mem = this.getMemoryView();

        if (plan.programmable) {
            const programmable = this.programmable;
            if (!programmable || this.renderer.scrubDraw()) return;
            programmable.syncTextures(this, this.renderer);
            const vbGpu = this.uploadVb(this.streamSources[0].vb, vb,
                baseVertexByteOffset + (minIndex >>> 0) * sourceStride, baseVertexByteOffset + vertexRangeCount * sourceStride, mem);
            const ibGpu = this.uploadIb(this.indexIB, ib,
                indexByteOffset, indexByteOffset + indexCount * (indexIsUint32 ? 4 : 2), mem);
            if (!vbGpu || !ibGpu) return;
            const extraStreams = this.collectExtraStreamBindings(
                this.shaders.getActiveVs()!, this.baseVertexIndex, vertexRangeCount, mem,
            );
            if (extraStreams === null) return;
            const { topology, needsFanExpansion, isLineOrPoint } = resolveD3D8Topology(primitiveType);
            const pipelineId = programmable.resolveProgrammablePipeline(
                this, this.shaders, topology, isLineOrPoint, sourceStride,
                indexIsUint32 ? "uint32" : "uint16",
            );
            if (pipelineId < 0) return;
            const bindStateIndex = programmable.captureDrawState(this, this.shaders);
            if (needsFanExpansion) {
                // TRIANGLEFAN over an existing index buffer: gather the real (already-indexed)
                // vertex indices, not synthetic 0-based ones, then expand those into a
                // triangle-list index array — the original index values still address the VB.
                const originalIndices = readGuestIndices(
                    mem, ib.guestPtr + indexByteOffset, indexCount, indexIsUint32,
                    this.fanGatherScratch(indexCount), this.bytes.isGuestMemory);
                if (!originalIndices) return;
                const fanIndices = buildFanIndices(
                    primitiveCount, originalIndices,
                    this.fanIndexScratch16(primitiveCount * 3), this.fanIndexScratch32(primitiveCount * 3));
                const fanIbGpu = this.createTransientIndexBuffer(fanIndices);
                if (!fanIbGpu) return;
                programmable.getCommandRecorder().recordDrawIndexed({
                    pipelineId,
                    vbGpuBuffer: vbGpu,
                    vbOffset: baseVertexByteOffset,
                    vbSize: vb.size - baseVertexByteOffset,
                    ibGpuBuffer: fanIbGpu,
                    ibFormat: fanIndices instanceof Uint32Array ? "uint32" : "uint16",
                    indexCount: primitiveCount * 3,
                    startIndex: 0,
                    baseVertex: 0,
                    bindStateIndex,
                    extraStreams: extraStreams.length > 0 ? extraStreams : undefined,
                    viewport: programmable.drawViewport(this),
                });
                programmable.getCommandRecorder().registerPooledBuffer(fanIbGpu);
            } else {
                programmable.getCommandRecorder().recordDrawIndexed({
                    pipelineId,
                    vbGpuBuffer: vbGpu,
                    vbOffset: baseVertexByteOffset,
                    vbSize: vb.size - baseVertexByteOffset,
                    ibGpuBuffer: ibGpu,
                    ibFormat: indexIsUint32 ? "uint32" : "uint16",
                    indexCount,
                    startIndex,
                    baseVertex: 0,
                    bindStateIndex,
                    extraStreams: extraStreams.length > 0 ? extraStreams : undefined,
                    viewport: programmable.drawViewport(this),
                });
            }
            return;
        }

        this.submitProgrammablePending();

        const verticesAddr = vb.guestPtr + baseVertexByteOffset;
        const indicesAddr = ib.guestPtr + indexByteOffset;
        const ctx = this.buildFfpDrawContext(activeFvf);
        const direct = !ctx.blend && this.canUseDirectFfp(primitiveType, indexIsUint32)
            ? this.directFvfInput(activeFvf, sourceStride, verticesAddr, vertexRangeCount, mem, vb) : undefined;

        this.drawDiagLog("DIP", verticesAddr, indexCount, sourceStride, activeFvf, indicesAddr);
        const retainedVersion = !direct && retainedVertexMode() ? this.geometryBufferVersion(vb) : undefined;

        this.renderer.drawIndexedPrimitive(
            this.activeRenderTarget,
            primitiveType,
            activeFvf,
            verticesAddr,
            vertexRangeCount,
            indicesAddr,
            indexCount,
            mem,
            this.viewport,
            this.stageTexForDraw(0),
            this.renderStates,
            this.textureStates,
            ctx.mvp,
            this.stageTexturesForDraw(),
            this.getTexMatricesForDraw(),
            0,
            ctx.lighting,
            sourceStride,
            indexIsUint32,
            ctx.blend, // fixed-function vertex blend (GPU skinning)
            retainedVersion === undefined ? undefined : `b:${retainedVersion}`,
            this.retainedIndexKey(ib, indexByteOffset, indexCount, indexIsUint32),
            direct,
            true
        );
        this.captureDrawIfArmed(primitiveType, activeFvf, verticesAddr, vertexRangeCount, true, indicesAddr, indexCount, mem, sourceStride);
    }

    /** DrawIndexedPrimitiveUP: vertices AND indices come from app memory (no VB/IB).
     *  Indices address the UP vertex data directly (no BaseVertexIndex). */
    drawIndexedPrimitiveUP(
        primitiveType: number,
        minVertexIndex: number,
        numVertices: number,
        primitiveCount: number,
        indexPtr: number,
        indexIsUint32: boolean,
        dataPtr: number,
        stride: number,
    ): number {
        const hr = this.validateDrawIndexedPrimitiveUP(
            primitiveType, minVertexIndex, numVertices, primitiveCount, indexPtr, indexIsUint32, dataPtr, stride);
        // After validation: a refused draw wrote nothing and must not cost a readback.
        if (hr === D3D_OK) this.gpuWrites.noteGpuWrite(this.activeRenderTarget);
        if (hr === D3D_OK && this.role !== "front") {
            this.renderDrawIndexedPrimitiveUP(primitiveType, minVertexIndex, numVertices, primitiveCount, indexPtr, indexIsUint32, dataPtr);
        }
        return hr;
    }

    private validateDrawIndexedPrimitiveUP(
        primitiveType: number,
        minVertexIndex: number,
        numVertices: number,
        primitiveCount: number,
        indexPtr: number,
        indexIsUint32: boolean,
        dataPtr: number,
        stride: number,
    ): number {
        const indexCount = primCountToVertexCount(primitiveType, primitiveCount);
        this.noteDrawForDebug(primitiveType, numVertices >>> 0, indexCount);
        const minIndex = minVertexIndex >>> 0;
        const vertexRangeCount = minIndex + (numVertices >>> 0);

        const programmableLink = this.usesProgrammableLink();
        d3d8Census.drawIndexedPrimitiveUP++;
        d3d8Census.primitives += primitiveCount;
        if (programmableLink) d3d8Census.programmableDraws++;
        d3d8Census.upIndexBytes += indexCount * (indexIsUint32 ? 4 : 2);
        const plan = this.drawPlan;
        plan.programmable = programmableLink;
        plan.declInterleaved = !programmableLink && this.isDeclOnly() && this.declInterleave !== null;
        if (plan.declInterleaved) {
            const s0 = stride > 0 ? stride : (this.declStreamStrides[0] ?? 0);
            if (s0 <= 0) return D3DERR_INVALIDCALL;
            d3d8Census.upVertexBytes += vertexRangeCount * s0;
            return this.validateIndexedDeclDraw(minIndex, numVertices >>> 0, 0, indexCount, dataPtr, s0, indexPtr, indexIsUint32);
        }

        const activeFvf = this.isDeclOnly()
            ? this.syntheticDeclFvf
            : (this.shaders.activeVsHandle !== 0 ? this.fvf : this.getActiveVertexToken());
        const effectiveStride = !this.isDeclOnly() ? stride
            : programmableLink ? (stride > 0 ? stride : (this.declStreamStrides[0] ?? 0))
            : this.syntheticDeclStride > 0 ? this.syntheticDeclStride : stride;
        if ((activeFvf === 0 && !programmableLink) || effectiveStride <= 0) {
            Logger.warn(LogCategory.SYSTEM, `D3D8 DrawIndexedPrimitiveUP: no valid FVF/stride for token=0x${this.getActiveVertexToken().toString(16)}`);
            return D3DERR_INVALIDCALL;
        }
        d3d8Census.upVertexBytes += vertexRangeCount * effectiveStride;
        if (programmableLink) {
            if (!this.validateExtraStreams(this.shaders.getActiveVs()!, 0)) return D3DERR_INVALIDCALL;
            if (primitiveType === D3DPT_TRIANGLEFAN &&
                !guestIndexRangeReadable(this.getMemoryView(), indexPtr, indexCount, indexIsUint32, this.bytes.isGuestMemory)) {
                return D3DERR_INVALIDCALL;
            }
        }
        plan.activeFvf = activeFvf;
        plan.sourceStride = effectiveStride;
        return D3D_OK;
    }

    private renderDrawIndexedPrimitiveUP(
        primitiveType: number,
        minVertexIndex: number,
        numVertices: number,
        primitiveCount: number,
        indexPtr: number,
        indexIsUint32: boolean,
        dataPtr: number,
    ): void {
        this.bakeTexturePalettes();
        const plan = this.drawPlan;
        const indexCount = primCountToVertexCount(primitiveType, primitiveCount);
        const minIndex = minVertexIndex >>> 0;
        const vertexRangeCount = minIndex + (numVertices >>> 0);
        if (plan.declInterleaved) {
            this.drawIndexedDeclInterleavedFFP(primitiveType, minIndex, numVertices >>> 0, indexCount, true);
            return;
        }
        const mem = this.getMemoryView();
        const activeFvf = plan.activeFvf;
        const effectiveStride = plan.sourceStride;

        if (plan.programmable) {
            const programmable = this.programmable;
            if (!programmable || this.renderer.scrubDraw()) return;
            programmable.syncTextures(this, this.renderer);
            const device = this.getGpuDevice();
            if (!device) return;
            const vertexBytes = vertexRangeCount * effectiveStride;
            const indexBytes = indexCount * (indexIsUint32 ? 4 : 2);
            const vbGpu = device.createBuffer({
                size: Math.max(16, vertexBytes),
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
            });
            device.queue.writeBuffer(vbGpu, 0, mem.buffer, mem.byteOffset + dataPtr, vertexBytes);
            const ibGpu = device.createBuffer({
                size: Math.max(16, (indexBytes + 3) & ~3),
                usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
            });
            device.queue.writeBuffer(ibGpu, 0, mem.buffer, mem.byteOffset + indexPtr, indexBytes);
            const extraStreams = this.collectExtraStreamBindings(
                this.shaders.getActiveVs()!, 0, vertexRangeCount, mem,
            );
            if (extraStreams === null) { vbGpu.destroy(); ibGpu.destroy(); return; }
            const { topology, needsFanExpansion } = resolveD3D8Topology(primitiveType);
            // UP draws force cull-none regardless of topology (pre-existing behavior).
            const pipelineId = programmable.resolveProgrammablePipeline(
                this, this.shaders, topology, true, effectiveStride,
                indexIsUint32 ? "uint32" : "uint16",
            );
            if (pipelineId < 0) { vbGpu.destroy(); ibGpu.destroy(); return; }
            const bindStateIndex = programmable.captureDrawState(this, this.shaders);
            programmable.getCommandRecorder().registerPooledBuffer(vbGpu);
            programmable.getCommandRecorder().registerPooledBuffer(ibGpu);
            if (needsFanExpansion) {
                // Same real-index gather as drawIndexedPrimitive: the UP index data already
                // addresses the UP vertex data directly (no BaseVertexIndex for this entry point).
                const originalIndices = readGuestIndices(
                    mem, indexPtr, indexCount, indexIsUint32, this.fanGatherScratch(indexCount), this.bytes.isGuestMemory);
                if (!originalIndices) return;
                const fanIndices = buildFanIndices(
                    primitiveCount, originalIndices,
                    this.fanIndexScratch16(primitiveCount * 3), this.fanIndexScratch32(primitiveCount * 3));
                const fanIbGpu = this.createTransientIndexBuffer(fanIndices);
                if (!fanIbGpu) return;
                programmable.getCommandRecorder().recordDrawIndexed({
                    pipelineId,
                    vbGpuBuffer: vbGpu,
                    vbOffset: 0,
                    vbSize: vertexBytes,
                    ibGpuBuffer: fanIbGpu,
                    ibFormat: fanIndices instanceof Uint32Array ? "uint32" : "uint16",
                    indexCount: primitiveCount * 3,
                    startIndex: 0,
                    baseVertex: 0,
                    bindStateIndex,
                    extraStreams: extraStreams.length > 0 ? extraStreams : undefined,
                    viewport: programmable.drawViewport(this),
                });
                programmable.getCommandRecorder().registerPooledBuffer(fanIbGpu);
            } else {
                programmable.getCommandRecorder().recordDrawIndexed({
                    pipelineId,
                    vbGpuBuffer: vbGpu,
                    vbOffset: 0,
                    vbSize: vertexBytes,
                    ibGpuBuffer: ibGpu,
                    ibFormat: indexIsUint32 ? "uint32" : "uint16",
                    indexCount,
                    startIndex: 0,
                    baseVertex: 0,
                    bindStateIndex,
                    extraStreams: extraStreams.length > 0 ? extraStreams : undefined,
                    viewport: programmable.drawViewport(this),
                });
            }
            return;
        }

        this.submitProgrammablePending();

        const ctx = this.buildFfpDrawContext(activeFvf);
        this.drawDiagLog("DIPUP", dataPtr, indexCount, effectiveStride, activeFvf, indexPtr);

        this.renderer.drawIndexedPrimitive(
            this.activeRenderTarget,
            primitiveType,
            activeFvf,
            dataPtr,
            vertexRangeCount,
            indexPtr,
            indexCount,
            mem,
            this.viewport,
            this.stageTexForDraw(0),
            this.renderStates,
            this.textureStates,
            ctx.mvp,
            this.stageTexturesForDraw(),
            this.getTexMatricesForDraw(),
            0,
            ctx.lighting,
            effectiveStride,
            indexIsUint32,
            ctx.blend, // fixed-function vertex blend (GPU skinning)
            undefined,
            undefined,
            undefined,
            true
        );
        this.captureDrawIfArmed(primitiveType, activeFvf, dataPtr, vertexRangeCount, true, indexPtr, indexCount, mem, effectiveStride);
    }

    clear(flags: number, color: number, z: number, stencil: number,
        rects?: Array<{ x1: number; y1: number; x2: number; y2: number }>): void {
        d3d8Census.clears++;
        const rt = this.activeRenderTarget;
        if (flags & 1 /* D3DCLEAR_TARGET */) this.gpuWrites.noteGpuWrite(rt);
        if (this.role === "front") return;
        this.submitProgrammablePending();
        const vp = sanitizeViewport(this.viewport, rt.width, rt.height);
        this.renderer.clear(rt, flags, color, z, vp, rects, stencil);
    }

    // The client-area image of a Present that names a source or destination rectangle:
    // the back buffer's source rectangle stretched onto the destination rectangle, at the
    // destination window's client size. One surface, reused; replaced when the client
    // size changes and dropped with the back buffer (Reset) or the device.
    private presentComposite: RenderSurface | null = null;
    private readonly presentPlan = createPresentPlan();
    private readonly presentCompositeDst = { left: 0, top: 0, right: 0, bottom: 0 };

    private dropPresentComposite(): void {
        const old = this.presentComposite;
        if (!old) return;
        this.presentComposite = null;
        if (this.lastPresentSource === old) this.lastPresentSource = null;
        this.renderer.invalidateSurfaceCache(old);
        releaseReadbackStaging(old);
        old.gpuTexture?.destroy();
        old.gpuTexture = undefined;
        old.gpuTextureView = undefined;
    }

    /** The surface this Present shows: the back buffer, or the composed client image. */
    private resolvePresentSource(region: PresentRegion | undefined): RenderSurface {
        if (!region) return this.renderTarget;
        const plan = resolvePresentPlan(this.renderTarget.width, this.renderTarget.height, region, this.presentPlan);
        if (plan.identity) return this.renderTarget;
        // `painted` is the part of the composite that holds a picture; all zero = black
        // all over, which is also what a fresh texture is. Outside the destination
        // rectangle the client area is black, so a rectangle that leaves another part
        // painted than this frame covers takes one clear first.
        const d = plan.dst, painted = this.presentCompositeDst;
        let composite = this.presentComposite;
        if (!composite || composite.width !== plan.clientWidth || composite.height !== plan.clientHeight) {
            this.dropPresentComposite();
            composite = this.presentComposite = createRenderTarget(plan.clientWidth, plan.clientHeight);
            painted.left = painted.top = painted.right = painted.bottom = 0;
        }
        this.gpuWrites.noteGpuWrite(composite);
        const black = painted.right <= painted.left || painted.bottom <= painted.top;
        if (plan.empty) {
            // Also when the texture is gone (device loss): the clear brings it back.
            if (!black || !composite.gpuTextureView) {
                this.renderer.clear(composite, 1 /* D3DCLEAR_TARGET */, 0xff000000, 1.0);
            }
            painted.left = painted.top = painted.right = painted.bottom = 0;
            return composite;
        }
        const same = painted.left === d.left && painted.top === d.top && painted.right === d.right && painted.bottom === d.bottom;
        if (!plan.covers && !black && !same) {
            this.renderer.clear(composite, 1 /* D3DCLEAR_TARGET */, 0xff000000, 1.0);
        }
        painted.left = d.left; painted.top = d.top; painted.right = d.right; painted.bottom = d.bottom;
        // The copy samples the finished frame: batched draws and a deferred clear of the
        // back buffer have to be in front of it, and neither is recorded yet. The same
        // flush carries out the composite's own clear before the copy lands on it.
        this.renderer.flush();
        this.renderer.blitWithShaderCopy(this.renderTarget, composite, plan.src, plan.dst);
        return composite;
    }

    /**
     * IDirect3DDevice8::Present. Completes synchronously when the frame pacer has nothing to
     * hold it for, so the guest thread parks only for a wait that exists.
     */
    present(region?: PresentRegion): number | Promise<number> {
        // Reset draw diagnostic counter each frame
        if (this.drawDiagCount > 0 && this.drawDiagMaxPerFrame > 0) {
            Logger.warn(LogCategory.SYSTEM, `[D3D8-DIAG] Frame ${this.drawDiagFrame}: ${this.drawDiagCount} draws logged`);
            this.drawDiagFrame++;
            this.drawDiagCount = 0;
            // Auto-disable after first frame dump
            this.drawDiagMaxPerFrame = 0;
        }

        // A render twin presents when the front's Present reaches it; pacing is guest time.
        if (this.role === "render") return this.presentPaced(region, 0, 0);
        profiler.start("present");
        const presentStart = frameProfiler.startTimer();
        // Present is an unambiguous frame boundary (unlike DDraw's many-Blts-per-frame
        // primary), so it paces on the interval the device declared, exactly like d3d9.
        const paceStart = performance.now();
        if (framePacer.tryReleasePresent(this.presentInterval)) {
            return this.presentPaced(region, presentStart, paceStart);
        }
        d3d8Census.presentParks++;
        return framePacer.waitForPresentInterval(this.presentInterval)
            .then(() => this.presentPaced(region, presentStart, paceStart));
    }

    private presentPaced(region: PresentRegion | undefined, presentStart: number, paceStart: number): number {
        const guestSide = this.role !== "render";
        if (guestSide) {
            const pacedMs = performance.now() - paceStart;
            d3d8Census.presents++;
            d3d8Census.presentPacedUs += Math.round(pacedMs * 1000);
            if (pacedMs >= 0.5) d3d8Census.presentPacedWaits++;
            framePacer.reserveFrameSlot();
        }
        if (this.role === "front") {
            try {
                this.presentSerial = this.gpuWrites.checkpoint();
                this.notePresented(System.getInstance());
                return 0;
            } finally {
                this.endPresentFrame(presentStart);
            }
        }
        let detachedDrawEncoder: GPUCommandEncoder | null = null;

        try {
            this.submitProgrammablePending();

            const system = System.getInstance();
            const backend = system.services.render.getBackend();
            if (!WebGPUBackend.supports(backend)) {
                this.renderer.endFrameForPresent();
                return 0;
            }

            const webgpu = backend as WebGPUBackend;
            const device = webgpu.getDevice();
            const queue = webgpu.getQueue();
            const context = webgpu.getContext();
            // LockRect/UnlockRect and CopyRects can write the backbuffer on the CPU
            // without any subsequent primitive draw (native video players do this).
            // Present must sample the current frame, not the previous GPU copy.
            // The executor's authority/version check leaves GPU-authored frames alone.
            if (device && queue && context) {
                this.renderer.syncSurfaceFromMemory(this.renderTarget);
            }
            const presentSource = device && queue && context
                ? this.resolvePresentSource(region) : this.renderTarget;
            const sourceView = presentSource.gpuTextureView;
            if (!device || !queue || !context || !sourceView) {
                Logger.warn(
                    LogCategory.SYSTEM,
                    `D3D8 Present skipped: device=${!!device} queue=${!!queue} context=${!!context} sourceView=${!!sourceView}`
                );
                this.renderer.endFrameForPresent();
                // Clear canvas to prevent undefined swapchain content (white flash)
                if (device && queue && context) {
                    const encoder = device.createCommandEncoder();
                    const targetView = context.getCurrentTexture().createView();
                    encoder.beginRenderPass({
                        colorAttachments: [{
                            view: targetView,
                            loadOp: "clear" as const,
                            clearValue: { r: 0, g: 0, b: 0, a: 1 },
                            storeOp: "store" as const,
                        }],
                    }).end();
                    queue.submit([encoder.finish()]);
                }
                return 0;
            }

            if (this.frontBufferArmed) this.captureFrontBuffer(presentSource);
            this.lastPresentSource = presentSource;
            this.presentSerial = this.gpuWrites.checkpoint();

            // SINGLE-SUBMIT PRESENT: Finalize draws + present copy in ONE queue.submit().
            // Two submits (endFrameForPresent then drawTexture) can flicker: the
            // compositor may read the swap-chain texture between submits.
            const drawEncoder = this.renderer.finalizePendingDraws();
            detachedDrawEncoder = drawEncoder;

            // GPU error scopes for first 10 frames
            const useErrorScopes = this.presentCount < 10;
            if (useErrorScopes) {
                device.pushErrorScope("out-of-memory");
                device.pushErrorScope("validation");
            }

            // Reuse the draw encoder if available, otherwise create a new one
            const encoder = drawEncoder ?? device.createCommandEncoder();
            // A render-worker twin hands the frame to the emulator's screen, which composites it
            // through the same route (d3d8-screen.ts) this present takes to its own canvas.
            const handOff = !!this.frameSink && this.encodeFrameHandoff(device, encoder, presentSource, webgpu.getFormat() ?? "bgra8unorm");
            if (!handOff) {
                // GDI per the single shared policy (getOverlayCompositePlan): when this 3D renderer
                // owns the screen only live modal dialog rects composite; windowed, the whole overlay.
                const overlay = system.gdiContext.getOverlayCanvas();
                const gdiShown = !!overlay && system.gdiContext.hasOverlayContent();
                let gdiOverlayRects: Array<{ x: number; y: number; w: number; h: number }> | undefined;
                if (gdiShown) {
                    const plan = getOverlayCompositePlan(this);
                    gdiOverlayRects = plan.mode === 'rects' ? plan.rects : plan.mode === 'full' ? undefined : [];
                }
                const videoPlan = getVideoPlanePlan();
                presentD3D8FrameToCanvas(webgpu, sourceView, presentSource.width, presentSource.height, encoder, {
                    gdiOverlayCanvas: gdiShown ? overlay : null, gdiOverlayRects,
                    videoOverlayCanvas: videoPlan.onScreen ? videoPlan.canvas : null,
                });
                if (gdiShown && system.gdiContext.isOverlayDirty()) system.gdiContext.clearOverlayDirty();
                if (videoPlan.onScreen) notifyVideoPlaneComposited(videoPlan);
            }

            this.renderer.flushVertexParams();
            this.renderer.ringBufferManager.flushUniforms();
            this.renderer.ringBufferManager.flushStorageBuffer();

            const submitStart = frameProfiler.startTimer();
            queue.submit(finishDrawCommands(encoder));
            ffpEncoderSubmitStats.count++;
            frameProfiler.endTimer("gpu", submitStart);
            if (handOff) this.sendFrameHandoff(presentSource);

            // Post-submit cleanup: rotate ring buffers, destroy pending resources
            this.renderer.sampleFrameStats(); // per-frame draw/skip/ring-HW ring (dbg.fstats)
            this.renderer.ringBufferManager.nextFrame();
            this.renderer.postSubmitCleanup(encoder);

            // Pop error scopes and log any GPU errors
            if (useErrorScopes) {
                const frameNum = this.presentCount;
                device.popErrorScope().then(err => {
                    if (!err) return;
                    recordGpuError("scope", "d3d8Present.validation", err.message);
                    Logger.error(LogCategory.SYSTEM, `[D3D8 PRESENT] Validation error frame=${frameNum}: ${err.message}`);
                });
                device.popErrorScope().then(err => {
                    if (!err) return;
                    recordGpuError("scope", "d3d8Present.oom", err.message);
                    Logger.error(LogCategory.SYSTEM, `[D3D8 PRESENT] OOM error frame=${frameNum}: ${err.message}`);
                });
            }

            // Flush pending GPU resource destruction
            if (system.gpuResourceManager) {
                system.gpuResourceManager.flushPendingDestruction();
            }

            this.notePresented(system);
            // Complementary to the EndScene kick: covers a title that read-Locks the
            // frame it has just presented rather than the one it is about to.
            this.pumpLockReadbackPrefetch("present");
            return 0;
        } finally {
            // finalizePendingDraws transfers ownership out of the renderer. Any
            // subsequent swapchain/draw/finish/submit failure abandons that exact
            // encoder; retire its clear uniforms even before post-submit cleanup.
            // Normal submission already retired them, so this is idempotent.
            if (detachedDrawEncoder) this.renderer.discardPendingDraws(detachedDrawEncoder);
            if (guestSide) this.endPresentFrame(presentStart);
        }
    }

    /** The presented frame's bookkeeping. The guest-visible half (the active presenter, the
     *  present serial, the capture bus, the stats overlay) is the front's; a twin that drew
     *  the canvas only says so. */
    private notePresented(system: System): void {
        this.presentCount++;
        this.frameSnapshot.presents = this.presentCount;
        this.frameSnapshot.lastPresent = {
            surfaceAddr: this.renderTarget.surfacePtr ?? 0,
            width: this.renderTarget.width,
            height: this.renderTarget.height,
            format: `${this.renderTarget.format?.bpp ?? 32}bpp`,
            timestamp: Date.now(),
        };
        this.lastFrameDrawCount = this.frameSnapshot.drawCalls;
        this.frameSnapshot.drawCalls = 0;
        const render = system.services.render;
        if (this.role === "render") {
            const ledger = this.lastPresentedDraws;
            ledger.requested = this.frameSnapshot.frameId;
            ledger.encoded = this.renderer.renderStats.encodedDrawCalls;
            ledger.merged = this.renderer.renderStats.mergedExtraDraws;
            ledger.pending = this.renderer.pendingBatchDraws;
            render.notifyCanvasPresent("d3d8");
            return;
        }
        if (render.getActive() !== this) render.setActive(this);
        // A split front's twin brings the canvas edge with its own present; under the debug
        // `__splitDropReplay` no twin presents, so the front stands in for that edge.
        if (this.role === "front" && (globalThis as { __splitDropReplay?: boolean }).__splitDropReplay !== true) render.notifyGuestPresent();
        else render.notifyPresent("d3d8");
        frameCapture.onFrameEnd("d3d8"); // harness CaptureBus frame boundary (D3D8)
        const now = performance.now();
        if (this.prevPresentTime > 0) {
            statsOverlay.updateMetrics(now - this.prevPresentTime);
        }
        this.prevPresentTime = now;
    }

    private endPresentFrame(presentStart: number): void {
        profiler.end("present");
        frameProfiler.endTimer("present", presentStart);
        frameProfiler.markFrame("d3d8");
        framePacer.releaseFrameSlot();
    }

    redrawBeneath(): void {
        if (this.splitScreen) return this.splitScreen.repaintLastFrame();
        const source = this.lastPresentSource, backend = System.getInstance().services.render.getBackend();
        if (!source?.gpuTextureView || !WebGPUBackend.supports(backend)) return;
        const webgpu = backend as WebGPUBackend, device = webgpu.getDevice(), queue = webgpu.getQueue();
        if (!device || !queue) return;
        const encoder = device.createCommandEncoder();
        presentD3D8FrameToCanvas(webgpu, source.gpuTextureView, source.width, source.height, encoder);
        queue.submit([encoder.finish()]);
    }

    /** PNG of the screen — the canvas, i.e. the final composite (RT + GDI/video/stats
     *  overlays), snapshotted from the last present so it works while paused. */
    async captureFrame(): Promise<Blob> {
        return (await System.getInstance().services.render.tryCaptureScreen())
            ?? new Blob([], { type: "image/png" });
    }

    getCounters(): Record<string, number> {
        return { presents: this.presentCount };
    }

    /** Debug GPU panel — same shape as the D3D9 device's getDebugResourcesInfo. */
    getDebugResourcesInfo(_scope: "summary" | "full" = "summary", onlyActive = false): {
        textures: Array<{ handle: number; width: number; height: number; levels: number; format: number; isDirty: boolean; isLocked: boolean; hasGpuTexture: boolean | null }>;
        vertexBuffers: Array<{ handle: number; size: number; fvf: number; isDirty: boolean; isLocked: boolean; hasGpuBuffer: boolean | null }>;
        indexBuffers: Array<{ handle: number; size: number; format: number; isDirty: boolean; isLocked: boolean; hasGpuBuffer: boolean | null }>;
        /** Null on a split front: GPU residency is its twin's. */
        pipelineCacheSize: number | null;
    } {
        const gpu = this.role !== "front";
        const boundTextures = new Set(this.textureHandles.filter(h => h !== 0));
        const boundVbs = new Set(this.streamSources.map(s => s.vb).filter(vb => vb !== 0));

        const textures: Array<{ handle: number; width: number; height: number; levels: number; format: number; isDirty: boolean; isLocked: boolean; hasGpuTexture: boolean | null }> = [];
        for (const [handle, surf] of this.texSurfaces) {
            const isDirty = surf.surfaceType === "bitmap_texture" ? surf.gpuNeedsUpload : false;
            if (onlyActive && !boundTextures.has(handle) && !isDirty) continue;
            textures.push({
                handle,
                width: surf.width,
                height: surf.height,
                levels: surf.mipMapCount ?? surf.gpuMipLevels ?? 1,
                format: (surf.surfaceType === "bitmap_texture" ? surf.d3dFormat : undefined) ?? 0,
                isDirty,
                isLocked: surf.activeLeaseId !== undefined,
                hasGpuTexture: gpu ? !!surf.gpuTexture : null,
            });
        }

        const vertexBuffers: Array<{ handle: number; size: number; fvf: number; isDirty: boolean; isLocked: boolean; hasGpuBuffer: boolean | null }> = [];
        for (const [handle, vb] of this.vbData) {
            if (onlyActive && !boundVbs.has(handle)) continue;
            vertexBuffers.push({
                handle,
                size: vb.size,
                fvf: vb.fvf,
                isDirty: false,
                isLocked: false,
                hasGpuBuffer: gpu ? this.vbGpuBuffers.has(handle) : null,
            });
        }

        const indexBuffers: Array<{ handle: number; size: number; format: number; isDirty: boolean; isLocked: boolean; hasGpuBuffer: boolean | null }> = [];
        for (const [handle, ib] of this.ibData) {
            if (onlyActive && handle !== this.indexIB) continue;
            indexBuffers.push({
                handle,
                size: ib.size,
                format: ib.format,
                isDirty: false,
                isLocked: false,
                hasGpuBuffer: gpu ? this.ibGpuBuffers.has(handle) : null,
            });
        }

        return {
            textures,
            vertexBuffers,
            indexBuffers,
            pipelineCacheSize: gpu ? this.renderer.getPipelineCacheSize() : null,
        };
    }

    /** Debug GPU panel frame snapshot (drawCalls reset each Present, like D3D9). */
    getFrameSnapshot() {
        const snapshot = { ...this.frameSnapshot };
        if (snapshot.lastDraw) snapshot.lastDraw = { ...snapshot.lastDraw };
        return snapshot;
    }
}

// ---------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------

export function primCountToVertexCount(type: number, primCount: number): number {
    switch (type) {
        case 1: return primCount;          // POINTLIST
        case 2: return primCount * 2;      // LINELIST
        case 3: return primCount + 1;      // LINESTRIP
        case 4: return primCount * 3;      // TRIANGLELIST
        case 5: return primCount + 2;      // TRIANGLESTRIP
        case 6: return primCount + 2;      // TRIANGLEFAN
        default: return primCount * 3;
    }
}

/** D3DPRIMITIVETYPE → WebGPU topology for the programmable-VS draw paths. WebGPU has native
 *  point-list/line-strip/triangle-strip topologies, so only D3DPT_TRIANGLEFAN (no WebGPU
 *  equivalent) needs CPU-side expansion — via a synthetic triangle-list index buffer, mirroring
 *  d3d9-device.ts's fan conversion but at the index level instead of duplicating vertex data. */
export function resolveD3D8Topology(primitiveType: number): {
    topology: GPUPrimitiveTopology;
    needsFanExpansion: boolean;
    isLineOrPoint: boolean;
} {
    switch (primitiveType) {
        case 1: return { topology: "point-list", needsFanExpansion: false, isLineOrPoint: true };
        case 2: return { topology: "line-list", needsFanExpansion: false, isLineOrPoint: true };
        case 3: return { topology: "line-strip", needsFanExpansion: false, isLineOrPoint: true };
        case 5: return { topology: "triangle-strip", needsFanExpansion: false, isLineOrPoint: false };
        case 6: return { topology: "triangle-list", needsFanExpansion: true, isLineOrPoint: false };
        case 4:
        default: return { topology: "triangle-list", needsFanExpansion: false, isLineOrPoint: false };
    }
}

/** Copy one decl-only interleave plan's elements for vertices [firstVertex, +vertexCount) out of
 *  guest memory into `scratch` at the canonical FVF layout. False (nothing usable written) when a
 *  stream's extent leaves guest memory. Exported for tests — the destination is a scratch buffer
 *  reused across draws, so every byte of a canonical slot must be written, not just the copied
 *  ones (see DeclStreamCopy.slotSize). */
export function interleaveDeclVertices(
    plan: readonly DeclStreamCopy[],
    scratch: Uint8Array,
    dstStride: number,
    firstVertex: number,
    vertexCount: number,
    mem: Uint8Array,
    bases: readonly number[],
    strides: readonly number[],
): boolean {
    for (const c of plan) {
        const srcStride = strides[c.stream];
        let src = bases[c.stream] + firstVertex * srcStride + c.srcOffset;
        let dst = c.dstOffset;
        const size = c.size;
        if (src < 0 || src + (vertexCount - 1) * srcStride + size > mem.length) return false;
        if (c.swizzleColorBytes) {
            // D3DVSDT_UBYTE4-typed COLOR register (memory order R,G,B,A) landing in the
            // canonical D3DCOLOR slot the FFP renderer assumes (memory order B,G,R,A) —
            // swap bytes 0 and 2 (R<->B) per vertex; G (byte 1) and A (byte 3) are unchanged.
            for (let v = 0; v < vertexCount; v++) {
                scratch[dst + 0] = mem[src + 2]!;
                scratch[dst + 1] = mem[src + 1]!;
                scratch[dst + 2] = mem[src + 0]!;
                scratch[dst + 3] = mem[src + 3]!;
                src += srcStride;
                dst += dstStride;
            }
        } else {
            // A degraded texcoord (FLOAT1 into the 8-byte UV slot) copies fewer bytes than the
            // slot holds; D3D reads the missing components as 0, so clear the remainder instead
            // of inheriting the previous draw's bytes at that offset.
            const slotSize = c.slotSize;
            for (let v = 0; v < vertexCount; v++) {
                for (let b = 0; b < size; b++) scratch[dst + b] = mem[src + b];
                for (let b = size; b < slotSize; b++) scratch[dst + b] = 0;
                src += srcStride;
                dst += dstStride;
            }
        }
    }
    return true;
}

/** Read `count` guest index values (16- or 32-bit) starting at byte `ptr` into a plain array,
 *  used only for the (rare) D3DPT_TRIANGLEFAN-on-an-index-buffer case — DataView-based rather
 *  than an aliased typed-array view because `ptr` is not guaranteed 4-byte aligned.
 *  The WHOLE extent is validated at this boundary (§3.1): a guest-supplied index count that
 *  runs off the buffer would otherwise throw a RangeError out of the middle of a draw. Null
 *  means "refuse the draw" (D3DERR_INVALIDCALL), never a partially-read array.
 *  `scratch`, when it fits, is filled and returned as a subarray so a fan draw allocates
 *  nothing per call. */
export function readGuestIndices(
    mem: Uint8Array,
    ptr: number,
    count: number,
    is32: boolean,
    scratch?: Uint32Array,
    guest = true,
): Uint32Array | null {
    if (!guestIndexRangeReadable(mem, ptr, count, is32, guest)) return null;
    const bytes = count * (is32 ? 4 : 2);
    d3d8Census.fanGatherBytes += bytes;
    const out = scratch && scratch.length >= count ? scratch.subarray(0, count) : new Uint32Array(count);
    const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    if (is32) {
        for (let i = 0; i < count; i++) out[i] = dv.getUint32(ptr + i * 4, true);
    } else {
        for (let i = 0; i < count; i++) out[i] = dv.getUint16(ptr + i * 2, true);
    }
    return out;
}

/** `count` 16/32-bit indices at `ptr` are inside guest memory and readable. */
/** `count` 16/32-bit indices at `ptr` are inside `mem` and, when it is guest memory, readable
 *  there (a twin's arena has no region map; its owner validated what it holds). */
function guestIndexRangeReadable(mem: Uint8Array, ptr: number, count: number, is32: boolean, guest = true): boolean {
    if (count < 0) return false;
    const bytes = count * (is32 ? 4 : 2);
    return ptr >= 0 && ptr + bytes <= mem.length && (!guest || isValidAddress(mem, ptr, bytes, "r"));
}

/** Build a triangle-list index array for a fan of `primCount` triangles: (v0, v[i+1], v[i+2]).
 *  `gather`, when given, supplies the ORIGINAL index values (already-indexed draw); omitted, the
 *  fan is over a flat non-indexed vertex range and indices are simply 0, i+1, i+2. */
export function buildFanIndices(
    primCount: number,
    gather?: Uint32Array,
    /** Reusable destinations (see §3.1 zero-alloc hot paths); either may be too small or absent,
     *  in which case that call allocates. Width is chosen by the largest index, so both are
     *  offered and exactly one is used. */
    scratch16?: Uint16Array,
    scratch32?: Uint32Array,
): Uint16Array | Uint32Array {
    const count = primCount * 3;
    let maxIndex = primCount + 1;
    if (gather) {
        maxIndex = 0;
        for (let i = 0; i < gather.length; i++) if (gather[i] > maxIndex) maxIndex = gather[i];
    }
    const out: Uint16Array | Uint32Array = maxIndex > 0xffff
        ? (scratch32 && scratch32.length >= count ? scratch32.subarray(0, count) : new Uint32Array(count))
        : (scratch16 && scratch16.length >= count ? scratch16.subarray(0, count) : new Uint16Array(count));
    for (let i = 0; i < primCount; i++) {
        out[i * 3 + 0] = gather ? gather[0] : 0;
        out[i * 3 + 1] = gather ? gather[i + 1] : i + 1;
        out[i * 3 + 2] = gather ? gather[i + 2] : i + 2;
    }
    return out;
}

export interface D3D8VertexBufferRecord { guestPtr: number; size: number; fvf: number; usage: number; pool: number; internalRefs?: number; everWriteLocked?: boolean }
export interface D3D8IndexBufferRecord { guestPtr: number; size: number; format: number; usage: number; pool: number; internalRefs?: number; everWriteLocked?: boolean }

/** The GPU copy of a vertex or index buffer, which programmable draws bind in place. */
interface RetainedBuffer {
    gpu: GPUBuffer;
    /** Its row in passReads. */
    readonly row: number;
    /** What the Locks since the last upload mean for the draws recorded before them: "plain"
     *  rewrote bytes one of them reads, "discard" gave up the whole contents. */
    rewrite: "none" | "plain" | "discard";
}

const destroyBuffer = (buffer: GPUBuffer): void => buffer.destroy();

/** What validation resolved for the draw in flight; the GPU tail draws from it. */
export class D3D8DrawPlan {
    programmable = false;
    /** Fixed-function draw of a multi-stream declaration-only shader (CPU interleave). */
    declInterleaved = false;
    activeFvf = 0;
    sourceStride = 0;
    vb: D3D8VertexBufferRecord | null = null;
    ib: D3D8IndexBufferRecord | null = null;
    indexIsUint32 = false;
    indexByteOffset = 0;
    /** Decl-only indexed draws: guest address and byte length of the index range. */
    indexStart = 0;
    indexBytes = 0;
    /** Decl-only draws: buffer, guest base and stride of each declaration stream. */
    readonly streamVb: (D3D8VertexBufferRecord | null)[] = new Array<D3D8VertexBufferRecord | null>(MAX_VERTEX_STREAMS).fill(null);
    readonly streamBase: number[] = new Array<number>(MAX_VERTEX_STREAMS).fill(0);
    readonly streamStride: number[] = new Array<number>(MAX_VERTEX_STREAMS).fill(0);
    /** Programmable draws: the buffer bound to each stream ≥ 1 the declaration reads. */
    readonly extraVb: (D3D8VertexBufferRecord | null)[] = new Array<D3D8VertexBufferRecord | null>(MAX_VERTEX_STREAMS).fill(null);
}

/** Where a twin's GetFrontBuffer wrote in the destination. */
interface FrontBufferLanding { x: number; y: number; width: number; height: number }

/** What a surface is made of: extent, D3DFORMAT, and whether it is a GPU render target. */
export interface D3D8SurfaceDesc {
    width: number;
    height: number;
    format: number;
    renderTarget: boolean;
}

/** The D3DPRESENT_PARAMETERS fields Reset reads. */
export interface D3D8ResetParams {
    width: number;
    height: number;
    multiSampleType: number;
    deviceWindow: number;
    windowed: boolean;
    presentationInterval: number;
}

/** Where a readback lands: guest address of the region's first texel, the row pitch there,
 *  and the format it is stored in. `opaque` forces alpha to one (a front buffer has none). */
export interface SurfaceReadbackTarget {
    ptr: number;
    pitch: number;
    format: FormatInfo;
    opaque: boolean;
}

/** Decode a texture level's guest bytes into its RGBA upload copy. */
function syncBitmapSurfaceFromGuest(surface: BitmapTextureSurface, guestMem: Uint8Array, decode = true): void {
    surface.gpuNeedsUpload = true;
    // The pixels changed (BitmapTextureSurface.contentVersion). Bumped before any early
    // return: a caller that skips the decode still rewrote guest memory.
    surface.contentVersion = (surface.contentVersion ?? 0) + 1;
    if (!surface.surfacePtr) return;

    // DXT/BC textures hold compressed 4×4 blocks (declared 32bpp by the surface-format
    // fallback); the shared decoder expands them.
    const d3dFormat = surface.d3dFormat ?? surface.dxtFormat ?? 22 /* D3DFMT_X8R8G8B8 */;
    const layout = getD3DTextureLayout(d3dFormat, surface.width, surface.height);
    const pitch = surface.pitch || layout.pitch;
    const rows = layout.compressed ? layout.rows : surface.height;
    const srcBytes = pitch * rows;
    const start = surface.surfacePtr;
    if (start + srcBytes > guestMem.length) return;
    d3d8Census.texUploads++;
    d3d8Census.texUploadBytes += srcBytes;
    if (!decode) return;

    const pixelSize = surface.width * surface.height * 4;
    if (surface.rgbaScratch.length !== pixelSize) surface.rgbaScratch = new Uint8Array(pixelSize);

    decodeD3DTextureToRgba8(guestMem, start, surface.width, surface.height, d3dFormat, {
        pitch,
        out: surface.rgbaScratch,
        surfaceFormat: surface.format,
        // P8/A8P8 decode against the palette the draw-time bake stamped on the surface;
        // undefined before any SetCurrentTexturePalette, re-decoded at draw time.
        palette: surface.palette,
    });
}

/** Bytes of a surface's guest storage: the D3D layout of a texture level (whole blocks for
 *  a compressed one), pitch × height for a render surface. */
function surfaceStorageBytes(surface: DirectDrawSurfaceState): number {
    if (surface.surfaceType === "bitmap_texture") {
        const bmp = surface as BitmapTextureSurface;
        const layout = getD3DTextureLayout(bmp.d3dFormat ?? bmp.dxtFormat ?? 22, bmp.width, bmp.height);
        return (bmp.pitch || layout.pitch) * (layout.compressed ? layout.rows : bmp.height);
    }
    const bpp = Math.max(1, surface.format.bpp >> 3);
    return Math.max(surface.pitch, surface.width * bpp) * surface.height;
}

function ownReadbackTarget(surface: RenderSurface, region: TextureRegion): SurfaceReadbackTarget {
    const bpp = Math.max(1, surface.format.bpp >> 3);
    const pitch = Math.max(surface.pitch, surface.width * bpp);
    return { ptr: surface.surfacePtr + region.y * pitch + region.x * bpp, pitch, format: surface.format, opaque: false };
}

/** Presents a read-Locked surface stays a prefetch candidate without another read Lock. */
const READ_LOCK_CANDIDATE_FRAMES = 8;

/** Destination formats GetFrontBuffer converts to; anything else (palettized, FOURCC,
 *  luminance) has no RGB to receive and is refused. */
// @transient(constant table)
const FRONT_BUFFER_DEST_FORMATS: ReadonlySet<PixelFormat> = new Set([
    PixelFormat.ARGB8888, PixelFormat.XRGB8888, PixelFormat.RGB565,
    PixelFormat.RGB555, PixelFormat.ARGB1555, PixelFormat.ARGB4444,
]);

function identityMatrix(): Float32Array {
    const m = new Float32Array(16);
    m[0] = m[5] = m[10] = m[15] = 1;
    return m;
}

function multiplyMatrices(a: Float32Array, b: Float32Array): Float32Array {
    return multiplyMatricesInto(a, b, new Float32Array(16));
}

/** a × b into `r`, which must alias neither. */
function multiplyMatricesInto(a: Float32Array, b: Float32Array, r: Float32Array): Float32Array {
    for (let i = 0; i < 4; i++) {
        for (let j = 0; j < 4; j++) {
            r[i * 4 + j] =
                a[i * 4 + 0] * b[0 * 4 + j] +
                a[i * 4 + 1] * b[1 * 4 + j] +
                a[i * 4 + 2] * b[2 * 4 + j] +
                a[i * 4 + 3] * b[3 * 4 + j];
        }
    }
    return r;
}
