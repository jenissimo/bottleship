/**
 * The automatic depth-stencil surface of a D3D9 device, shared by CreateDevice, Reset and the
 * D3D9Ex resets. Kept out of device.ts because that module pulls in the whole API registry, and
 * ex.ts is also loaded by command-line tools that own their standard output.
 */

import { Logger, LogCategory } from '../../core/logger';
import type { D3D9Device } from '../../backends/webgpu/d3d9/d3d9-device';
import { D3DRS_ZENABLE } from '../../backends/webgpu/d3d9/d3d9-blend';
import {
    PP_BACKBUFFER_WIDTH, PP_BACKBUFFER_HEIGHT, PP_MULTISAMPLE_TYPE, PP_MULTISAMPLE_QUALITY,
    PP_ENABLE_AUTO_DEPTHSTENCIL, PP_AUTO_DEPTHSTENCIL_FORMAT,
} from './presentation-params';
import { createComObject, getVTables, registerComFinalizer, resourceToDevice } from './shared-state';
import { addBindingRef, adoptBindingRef, releaseBindingRef } from './com-refs';
import {
    AUTO_DEPTH_STENCIL_SLOT, deviceBoundDepthStencil, releaseSurfaceMetadata, setDeviceSlotRef, surfaceMeta,
    takeDeviceSlotRef,
} from './resource-registry';

const D3DRTYPE_SURFACE = 1;
const D3DUSAGE_DEPTHSTENCIL = 0x2;
const D3DPOOL_DEFAULT = 0;
const D3DFMT_D24S8 = 75;

/**
 * Faithful auto depth-stencil: a device created (or Reset) with
 * EnableAutoDepthStencil=TRUE gets an IMPLICIT depth-stencil surface that
 * IDirect3DDevice9::GetDepthStencilSurface returns. Games retrieve it (e.g. to
 * Release it during a mode-switch teardown) and assume it is non-NULL — without
 * it GetDepthStencilSurface returns 0 and the game's teardown loop calls Release
 * on a NULL pointer → access violation (NFSU's resolution-change crash). Creates
 * a surface object identical to CreateDepthStencilSurface and binds it as the
 * device's current depth-stencil. `keepRenderStates` is for the D3D9Ex resets, which
 * recreate the surface but lose no state.
 */
export function bindAutoDepthStencil(
    device: D3D9Device, devicePtr: number, mem: Uint8Array, pPresentationParameters: number, keepRenderStates = false,
): void {
    if (!pPresentationParameters) return;
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const enableAutoDS = view.getUint32(pPresentationParameters + PP_ENABLE_AUTO_DEPTHSTENCIL, true);
    for (const slot of ['ds', AUTO_DEPTH_STENCIL_SLOT]) {
        const held = takeDeviceSlotRef(devicePtr, slot);
        if (held) releaseBindingRef(held);
    }
    // D3DRS_ZENABLE is the one render state whose default the present parameters decide:
    // D3DZB_TRUE with an automatic depth-stencil buffer, D3DZB_FALSE without. Through the
    // setter, so the render twin and the guest-side setter shadow follow.
    if (!keepRenderStates) device.setRenderState(D3DRS_ZENABLE, enableAutoDS ? 1 : 0);
    if (!enableAutoDS) {
        // No implicit DS — clear any stale binding so Get returns NULL faithfully.
        deviceBoundDepthStencil.delete(devicePtr);
        device.setDepthStencilTexture(0);
        return;
    }
    const vtableAddr = getVTables()['IDirect3DSurface9']?.address;
    if (!vtableAddr) {
        Logger.error(LogCategory.D3D9, 'auto depth-stencil: IDirect3DSurface9 vtable not found');
        return;
    }
    const w = Math.max(1, view.getUint32(pPresentationParameters + PP_BACKBUFFER_WIDTH, true) || 800);
    const h = Math.max(1, view.getUint32(pPresentationParameters + PP_BACKBUFFER_HEIGHT, true) || 600);
    const format = view.getUint32(pPresentationParameters + PP_AUTO_DEPTHSTENCIL_FORMAT, true) || D3DFMT_D24S8;
    const multiSampleType = view.getUint32(pPresentationParameters + PP_MULTISAMPLE_TYPE, true) >>> 0;
    const multiSampleQuality = view.getUint32(pPresentationParameters + PP_MULTISAMPLE_QUALITY, true) >>> 0;

    const surfacePtr = createComObject(vtableAddr);
    resourceToDevice.set(surfacePtr, device);
    surfaceMeta.set(surfacePtr, {
        format,
        type: D3DRTYPE_SURFACE,
        usage: D3DUSAGE_DEPTHSTENCIL,
        pool: D3DPOOL_DEFAULT,
        multiSampleType,
        multiSampleQuality,
        width: w,
        height: h,
        standalone: true,
    });
    registerAutoDepthStencilFinalizer(surfacePtr);
    device.setDepthStencilSurface(surfacePtr, w, h, format, multiSampleType);
    deviceBoundDepthStencil.set(devicePtr, surfacePtr);
    // The implicit DS is device-owned: its creation reference IS the device's.
    adoptBindingRef(surfacePtr);
    setDeviceSlotRef(devicePtr, AUTO_DEPTH_STENCIL_SLOT, surfacePtr);
    addBindingRef(surfacePtr);
    setDeviceSlotRef(devicePtr, 'ds', surfacePtr);
    Logger.log(LogCategory.D3D9, `auto depth-stencil ${w}x${h} fmt=${format} -> 0x${surfacePtr.toString(16)} (bound)`);
}

export function registerAutoDepthStencilFinalizer(surfacePtr: number): void {
    registerComFinalizer(surfacePtr, () => {
        resourceToDevice.get(surfacePtr)?.releaseStandaloneDepthSurface?.(surfacePtr);
        releaseSurfaceMetadata(surfacePtr);
    });
}
