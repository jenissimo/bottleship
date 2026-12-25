/**
 * The pixels of a D3D9 surface as bytes D3DX can compute on, whichever way the surface is backed:
 * a texture level, a cube face, a render target whose contents live on the GPU, or the implicit
 * back buffer, which has no texture at all.
 *
 * Only the last two have to wait for the GPU, so only they answer with a promise.
 */

import type { D3D9Device } from '../../backends/webgpu/d3d9/d3d9-device';
import { resolveD3D9StretchRectPolicy } from '../../backends/webgpu/d3d9/copy-policy';
import { releaseComRef } from '../d3d9/com-refs';
import { D3D_OK, D3DERR_INVALIDCALL, resolveTextureInfo, surfaceMeta, type SurfaceMeta } from '../d3d9/resource-registry';
import { createBackBufferShadow, shadowEndpoint } from '../d3d9/resources';
import { resourceToDevice } from '../d3d9/shared-state';
import { getVolumeLevel, volumeTextureResources } from '../d3d9/volume-resources';
import { Mem } from '../../core/memory/mem-accessor';
import type { PixelRect } from './pixel-copy';

const D3DUSAGE_RENDERTARGET = 1;

export type MaybePromise<T> = T | Promise<T>;

/** Continue with a value that may still be on its way, without making the immediate case wait. */
export function chain<T, R>(value: MaybePromise<T>, next: (value: T) => MaybePromise<R>): MaybePromise<R> {
    return value instanceof Promise ? value.then(next) : next(value);
}

export interface OpenPixels {
    format: number;
    width: number;
    height: number;
    /** 1 for everything but a volume level, whose slices follow each other `slicePitch` bytes apart. */
    depth: number;
    pitch: number;
    slicePitch: number;
    /** May be written to; `store` publishes it. */
    data: Uint8Array;
    store(): MaybePromise<number>;
    close(): void;
}

interface Subresource {
    device: D3D9Device;
    texturePtr: number;
    format: number;
    width: number;
    height: number;
    level: number;
    /** 0..5 for a cube map, -1 for any other texture. */
    face: number;
    /** A render target: the CPU copy is only as new as the last readback. */
    gpuOwned: boolean;
}

function openTextureLevel(at: Subresource, readBack: boolean): MaybePromise<OpenPixels | null> {
    const { device, texturePtr, format, width, height, level, face } = at;
    const open = (ready: boolean): OpenPixels | null => {
        const pixels = !ready ? null
            : face >= 0 ? device.getCubeFacePixels(texturePtr, face, level) : device.getTextureLevelPixels(texturePtr, level);
        return pixels && {
            ...pixels, format, depth: 1, slicePitch: pixels.data.length,
            store: () => (face >= 0
                ? device.setCubeFacePixels(texturePtr, face, level, pixels.data, pixels.pitch)
                : device.setTextureLevelPixels(texturePtr, level, pixels.data, pixels.pitch)) ? D3D_OK : D3DERR_INVALIDCALL,
            close: () => {},
        };
    };
    if (!at.gpuOwned || !readBack) return open(true);
    if (face < 0 && level === 0) {
        const pending = device.textureReadbackForLock(texturePtr, 0, false);
        return pending ? pending.then(open) : open(true);
    }
    // Only level 0 of a plain texture has a CPU copy to read into; anything else goes through a texture of its own.
    const shadow = createBackBufferShadow(device, { format, width, height });
    if (!shadow) return null;
    return device.readTextureIntoGuestTexture(texturePtr, shadow, level, face).then((hr) => {
        const target = open(true);
        const read = hr === D3D_OK ? device.getTextureLevelPixels(shadow, 0) : null;
        if (target && read) target.data.set(read.data.subarray(0, target.data.length));
        releaseComRef(shadow);
        return read ? target : null;
    });
}

function openBackBuffer(device: D3D9Device, meta: SurfaceMeta, readBack: boolean): MaybePromise<OpenPixels | null> {
    const shadow = createBackBufferShadow(device, meta);
    if (!shadow) return null;
    const close = (): void => { releaseComRef(shadow); };
    const full = { left: 0, top: 0, right: meta.width, bottom: meta.height };
    const copied = readBack ? device.stretchRect(null, shadowEndpoint(shadow, meta), full, full, false) : true;
    return chain(copied, (ok) => chain(
        ok ? openTextureLevel({
            device, texturePtr: shadow, format: meta.format, width: meta.width, height: meta.height,
            level: 0, face: -1, gpuOwned: true,
        }, readBack) : null,
        (pixels) => {
            if (!pixels) {
                close();
                return null;
            }
            const store = (): MaybePromise<number> => chain(pixels.store(), (hr) => hr !== D3D_OK ? hr : chain(
                device.stretchRect(shadowEndpoint(shadow, meta), null, full, full, false),
                (drawn) => (drawn ? D3D_OK : D3DERR_INVALIDCALL),
            ));
            return { ...pixels, store, close };
        },
    ));
}

/** `readBack` asks for the surface's current contents; without it they may be stale and must all be overwritten. */
export function openSurface(pSurface: number, readBack: boolean): MaybePromise<OpenPixels | null> {
    const meta = surfaceMeta.get(pSurface);
    const device = resourceToDevice.get(pSurface);
    if (!meta || !device) return null;
    if (!meta.texturePtr) return openBackBuffer(device, meta, readBack);
    return openTextureLevel({
        device, texturePtr: meta.texturePtr, format: meta.format, width: meta.width, height: meta.height,
        level: meta.level ?? 0, face: meta.face ?? -1, gpuOwned: (meta.usage & D3DUSAGE_RENDERTARGET) !== 0,
    }, readBack);
}

const gpuOwned = (meta: SurfaceMeta): boolean => !meta.texturePtr || (meta.usage & D3DUSAGE_RENDERTARGET) !== 0;

/** Copy between two render targets without a trip through memory; false when the GPU cannot do it. */
export function copyOnGpu(
    pDst: number, dstRect: PixelRect, pSrc: number, srcRect: PixelRect, linear: boolean,
): MaybePromise<boolean> {
    const dst = surfaceMeta.get(pDst), src = surfaceMeta.get(pSrc);
    const device = resourceToDevice.get(pDst);
    if (!dst || !src || !device || resourceToDevice.get(pSrc) !== device || !gpuOwned(dst) || !gpuOwned(src)) return false;
    if (!resolveD3D9StretchRectPolicy(src, dst, linear ? 2 : 0, srcRect, dstRect).supported) return false;
    const endpoint = (meta: SurfaceMeta) => meta.texturePtr ? {
        texturePtr: meta.texturePtr, face: meta.face ?? -1, width: meta.width, height: meta.height,
        multiSampleType: meta.multiSampleType, offscreenPlain: meta.offscreenPlain === true,
    } : null;
    return device.stretchRect(endpoint(src), endpoint(dst), srcRect, dstRect, linear);
}

export interface TextureShape {
    format: number;
    width: number;
    height: number;
    /** 0 for anything but a volume. */
    depth: number;
    levels: number;
    usage: number;
    pool: number;
    cube: boolean;
}

export function describeTexture(pTexture: number): TextureShape | null {
    const volume = volumeTextureResources.get(pTexture);
    if (volume) {
        const { format, width, height, depth, levels, usage, pool } = volume;
        return { format, width, height, depth, levels, usage, pool, cube: false };
    }
    const meta = resolveTextureInfo(pTexture)?.meta;
    return meta ? { ...meta, depth: 0, cube: meta.isCube === true } : null;
}

/** One level of a texture; `face` is 0..5 for a cube map and -1 for any other. */
export function openLevel(pTexture: number, level: number, face: number, readBack: false): OpenPixels | null;
export function openLevel(pTexture: number, level: number, face: number, readBack: boolean): MaybePromise<OpenPixels | null>;
export function openLevel(pTexture: number, level: number, face: number, readBack: boolean): MaybePromise<OpenPixels | null> {
    const device = resourceToDevice.get(pTexture);
    const shape = describeTexture(pTexture);
    if (!device || !shape || level >= shape.levels) return null;
    if (shape.depth > 0) {
        const box = getVolumeLevel(pTexture, level);
        const data = box && Mem.readBytes(box.ptr, box.bytes)?.slice();
        return data ? {
            ...box, format: shape.format, data,
            store: () => {
                if (Mem.writeBytes(box.ptr, data) !== data.length) return D3DERR_INVALIDCALL;
                device.markVolumeTextureDirty(pTexture);
                return D3D_OK;
            },
            close: () => {},
        } : null;
    }
    return openTextureLevel({
        device, texturePtr: pTexture, format: shape.format, level, face,
        width: Math.max(1, shape.width >>> level), height: Math.max(1, shape.height >>> level),
        gpuOwned: (shape.usage & D3DUSAGE_RENDERTARGET) !== 0,
    }, readBack);
}
