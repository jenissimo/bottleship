/**
 * D3D8 shared state - vtable singleton and device registry.
 * Pattern matches d3d9/shared-state.ts.
 */

import { System } from '../../core/system';
import { createVTablesFromDescriptor, VTableInfo } from '../../api/adapters/module-adapter';
import { d3d8Module } from '../../api/d3d8.api';
import { D3D8DeviceAdapter } from '../../backends/webgpu/d3d8/d3d8-device-adapter';
import { Logger, LogCategory } from '../../core/logger';
import { allocateComObject as allocateGuardedComObject } from '../../core/com/com-memory';
import { resetDeviceCursor } from '../../core/device-cursor';
import type { BitmapTextureSurface, DirectDrawSurfaceState } from '../../modules/ddraw/com-objects';
import { registerDDrawSurfaceSource } from '../../modules/ddraw/surface-device-loss';

let vtables: Record<string, VTableInfo> | null = null;

/**
 * Split D3D8 (modules/d3d8/split.ts): while the call stream replays, the device registry the
 * ring handlers read answers with each device's render twin, so the same handler code drives
 * the twin. A device without a twin answers nothing then: the front applied its ring entries
 * when it drained them, and a queued copy (queued because some other split device armed the
 * stream) must not apply twice.
 * @transient(balanced within one replay)
 */
// @transient(balanced within one replay)
let splitReplayDepth = 0;
export function beginD3D8SplitReplay(): void { splitReplayDepth++; }
export function endD3D8SplitReplay(): void { splitReplayDepth--; }
export function isD3D8SplitReplay(): boolean { return splitReplayDepth !== 0; }

class D3D8DeviceRegistry extends Map<number, D3D8DeviceAdapter> {
    override get(key: number): D3D8DeviceAdapter | undefined {
        const device = super.get(key);
        if (splitReplayDepth === 0 || device === undefined) return device;
        // A render worker registers twins themselves (twinBindDevicePointer); here, fronts.
        return device.role === "render" ? device : (device.renderTwin ?? undefined);
    }
}

export const devices: Map<number, D3D8DeviceAdapter> = new D3D8DeviceRegistry();

/** Resource COM pointer -> its device. While a twin replays, the twin that has a buffer of that
 *  pointer at this point of the stream: the front may have released it since, and a render worker
 *  never sees the front's entries. */
class D3D8ResourceRegistry extends Map<number, D3D8DeviceAdapter> {
    override get(key: number): D3D8DeviceAdapter | undefined {
        if (splitReplayDepth === 0) return super.get(key);
        for (const device of devices.values()) {
            const twin = device.role === "render" ? device : device.renderTwin;
            if (twin?.hasBuffer(key)) return twin;
        }
        return undefined;
    }
}
export const resourceToDevice: Map<number, D3D8DeviceAdapter> = new D3D8ResourceRegistry();
const comRefCounts: Map<number, number> = new Map();

/**
 * What the game actually passed to IDirect3D8::CreateDevice, echoed verbatim by
 * IDirect3DDevice8::GetCreationParameters (keyed by device COM ptr). The previous
 * hardcode 0x60 was an ILLEGAL flag combo (HARDWARE|SOFTWARE_VERTEXPROCESSING).
 */
export const deviceCreationParams: Map<number, {
    adapter: number;
    deviceType: number;
    hFocusWindow: number;
    behaviorFlags: number;
}> = new Map();

export interface D3D8TextureMeta {
    width: number;
    height: number;
    levels: number;
    usage: number;
    pool: number;
    format: number;
    /** SetLOD: the most detailed level a draw samples; only a managed texture has one. */
    lod: number;
}

/** How a D3D8 surface COM object maps to backing storage. */
export type D3D8SurfaceRole = 'backbuffer' | 'texture_level' | 'standalone';

/** Info about a D3D8 surface obtained via GetSurfaceLevel or CreateImageSurface */
export interface D3D8SurfaceInfo {
    /** Parent texture COM ptr, or 0 for standalone (CreateImageSurface) */
    texturePtr: number;
    /** Mip level within parent texture */
    level: number;
    /** The actual surface state (pixels, format, dimensions) */
    surface: DirectDrawSurfaceState;
    /** Original D3DFMT number for GetDesc */
    d3dFormat: number;
    /** When set, resolveLockSurface() follows the live device back buffer. */
    role?: D3D8SurfaceRole;
    /** D3DPOOL for a standalone surface (texturePtr==0) that isn't the back buffer —
     *  e.g. CreateImageSurface's D3DPOOL_SYSTEMMEM. Texture-owned surfaces get their
     *  pool from textureMeta instead; GetDesc falls back to this only when there's no
     *  owning texture. */
    pool?: number;
}

/** Device COM ptr -> cached IDirect3DSurface8 back-buffer wrapper. */
export const deviceBackBufferSurfaces: Map<number, number> = new Map();

/** Device COM ptr -> D3DPRESENT_PARAMETERS.Windowed, as last declared by CreateDevice/Reset.
 *  Absent = fullscreen, which is what a device that never declared otherwise runs as. */
export const deviceWindowed: Map<number, boolean> = new Map();

/** Device COM ptr -> explicit SetRenderTarget color surface (0 = use back buffer). */
export const deviceRenderTargetOverride: Map<number, number> = new Map();

/** Device COM ptr -> D3DCLIPSTATUS8 {ClipUnion, ClipIntersection}, as last written by
 *  SetClipStatus. Absent = the device default "nothing was clipped, full extents"
 *  (0 / 0xFFFFFFFF). Same contract as the D3D9 path — see modules/d3d9/shared-state.ts. */
export const deviceClipStatus: Map<number, { clipUnion: number; clipIntersection: number }> = new Map();

/** Resolve the live surface backing a LockRect/GetDesc call. */
export function resolveLockSurface(info: D3D8SurfaceInfo, device: D3D8DeviceAdapter | undefined): DirectDrawSurfaceState {
    if (info.role === 'backbuffer' && device) {
        return device.renderTarget;
    }
    return info.surface;
}

/** Surface COM ptr -> surface info */
export const surfaceInfo: Map<number, D3D8SurfaceInfo> = new Map();

// Device loss: these surface states are reachable from nowhere else (a D3D8 surface is not a
// ddraw COM object), so they need their own source or they keep a dead GPU texture.
registerDDrawSurfaceSource("d3d8-surfaces", function* () {
    for (const [comAddr, info] of surfaceInfo) yield { state: info.surface, comAddr };
});

/** Texture COM ptr -> original D3DFMT (for GetDesc on texture-owned surfaces) */
export const textureD3DFormat: Map<number, number> = new Map();
/** Texture COM ptr -> creation metadata */
export const textureMeta: Map<number, D3D8TextureMeta> = new Map();

/** Texture COM ptr -> mip level -> stable IDirect3DSurface8 COM ptr (Wine/DXVK cache). */
export const textureLevelSurfaces: Map<number, Map<number, number>> = new Map();

/** If any device has surfPtr bound as its SetRenderTarget override, restore the back buffer. */
export function clearRenderTargetOverrideForSurface(surfPtr: number): void {
    const ptr = surfPtr >>> 0;
    for (const [devPtr, boundSurf] of deviceRenderTargetOverride) {
        if (boundSurf === ptr) {
            deviceRenderTargetOverride.delete(devPtr);
            devices.get(devPtr)?.setRenderTargetOverride(D3D8DeviceAdapter.BACK_BUFFER_ID);
        }
    }
}

/** Tear down cached GetSurfaceLevel wrappers when the parent texture is destroyed. */
export function clearTextureLevelSurfaces(pTex: number): void {
    const levels = textureLevelSurfaces.get(pTex >>> 0);
    if (!levels) return;
    for (const surfPtr of levels.values()) {
        clearRenderTargetOverrideForSurface(surfPtr);
        resourceToDevice.get(surfPtr)?.releaseSurface(surfPtr);
        surfaceInfo.delete(surfPtr);
        resourceToDevice.delete(surfPtr);
        forgetComObject(surfPtr);
    }
    textureLevelSurfaces.delete(pTex >>> 0);
}

/** Device COM ptr -> bound depth-stencil surface COM ptr (implicit or explicit). */
export const deviceBoundDepthStencil: Map<number, number> = new Map();

/** Surface ptrs of device-owned implicit depth-stencils we created (for teardown). */
export const implicitDepthStencils: Set<number> = new Set();

export function createComObject(vtableAddress: number, initialRefCount = 1): number {
    const system = System.getInstance();
    const process = system.process;
    if (!process) throw new Error('Process not initialized');

    const mem = process.getCurrentMemory();
    const objPtr = allocateGuardedComObject(process.memory, mem, vtableAddress);
    comRefCounts.set(objPtr, initialRefCount);
    return objPtr;
}

export function addComRef(ptr: number): number | undefined {
    const current = comRefCounts.get(ptr);
    if (current === undefined) return undefined;
    const next = current + 1;
    comRefCounts.set(ptr, next);
    return next;
}

// retainAtZero keeps internally owned buffers registered at public count 0. isComObjectLive
// then describes live storage, not a positive public count: Get* may AddRef that storage again.
export function releaseComRef(ptr: number, retainAtZero = false): number | undefined {
    const current = comRefCounts.get(ptr);
    if (current === undefined) return undefined;
    const next = current - 1;
    if (next <= 0) {
        if (retainAtZero) comRefCounts.set(ptr, 0);
        else comRefCounts.delete(ptr);
        return 0;
    }
    comRefCounts.set(ptr, next);
    return next;
}

export function getComRefCount(ptr: number): number | undefined {
    return comRefCounts.get(ptr);
}

export function isComObjectLive(ptr: number): boolean {
    return comRefCounts.has(ptr >>> 0);
}

/** Drop a COM object's refcount entry outright (device-owned implicit resources). */
export function forgetComObject(ptr: number): void {
    comRefCounts.delete(ptr >>> 0);
}

export function getVTables(): Record<string, VTableInfo> {
    if (!vtables) {
        const system = System.getInstance();
        const process = system.process;
        if (!process) throw new Error('Process not initialized');
        vtables = createVTablesFromDescriptor(process, d3d8Module);
        Logger.verbose(LogCategory.SYSTEM, 'Created D3D8 vtables');
    }
    return vtables;
}

/** Resolve a D3D8 texture by COM handle or guest pixel pointer (LockRect pBits). */
export function resolveD3D8TextureSurface(addr: number): BitmapTextureSurface | null {
    const ptr = addr >>> 0;
    if (!ptr) return null;

    for (const device of devices.values()) {
        const byCom = device.texSurfaces.get(ptr);
        if (byCom?.surfaceType === "bitmap_texture") {
            return byCom;
        }
    }

    for (const info of surfaceInfo.values()) {
        if (info.surface.surfaceType !== "bitmap_texture") continue;
        if (info.texturePtr === ptr) return info.surface;
    }

    for (const device of devices.values()) {
        for (const surface of device.texSurfaces.values()) {
            if (surface.surfaceType !== "bitmap_texture" || !surface.surfacePtr) continue;
            const base = surface.surfacePtr >>> 0;
            const size = surface.pitch * surface.height;
            if (ptr === base || (ptr > base && ptr < base + size)) {
                return surface;
            }
        }
    }

    for (const info of surfaceInfo.values()) {
        const surface = info.surface;
        if (surface.surfaceType !== "bitmap_texture" || !surface.surfacePtr) continue;
        const base = surface.surfacePtr >>> 0;
        const size = surface.pitch * surface.height;
        if (ptr === base || (ptr > base && ptr < base + size)) {
            return surface;
        }
    }

    return null;
}

/** A D3D8 texture level another subsystem wrote straight into: its device uploads the new
 *  bytes. False when no D3D8 device owns the surface. */
export function markD3D8SurfaceWritten(surface: DirectDrawSurfaceState): boolean {
    for (const [ptr, info] of surfaceInfo) {
        if (info.surface !== surface) continue;
        const device = resourceToDevice.get(ptr);
        if (!device) continue;
        device.markSurfaceWritten(ptr);
        return true;
    }
    return false;
}

export function resetD3D8SharedState(): void {
    resetDeviceCursor();
    vtables = null;
    devices.clear();
    resourceToDevice.clear();
    surfaceInfo.clear();
    textureD3DFormat.clear();
    textureMeta.clear();
    textureLevelSurfaces.clear();
    deviceBoundDepthStencil.clear();
    implicitDepthStencils.clear();
    deviceBackBufferSurfaces.clear();
    deviceRenderTargetOverride.clear();
    deviceClipStatus.clear();
    deviceWindowed.clear();
    deviceCreationParams.clear();
    comRefCounts.clear();
}
