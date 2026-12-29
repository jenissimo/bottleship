/**
 * D3DXLoadSurfaceFrom*: from memory, from another surface, and from a picture in a file, in memory or in a resource.
 */

import { ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import { Mem } from '../../core/memory/mem-accessor';
import { D3D_OK, D3DERR_INVALIDCALL, surfaceMeta } from '../d3d9/resource-registry';
import { D3DFMT_A8B8G8R8, D3DFMT_A8R8G8B8, getD3DTextureLayout, isBlockCompressedFormat } from '../../backends/webgpu/shared/texture-formats';
import {
    canRead, copyPixels, D3DX_FILTER_LINEAR, D3DX_FILTER_NONE, D3DX_FILTER_POINT, D3DX_FILTER_SRGB_IN, D3DX_FILTER_SRGB_OUT,
    rectHeight, rectWidth, resolveFilter, texelBytes, type PixelRect, type PixelSource,
} from './pixel-copy';
import { chain, copyOnGpu, openSurface, type MaybePromise } from './surface-pixels';
import { decodeImageBytes, imageFileFormatOf, readDdsInfo, readImageFile } from './image-decode';
import { bothSpellings, readText } from './source';
import { type ImageDescription, readImageResource, writeImageInfo } from './textures';

const E_FAIL = 0x80004005;
const D3DXERR_INVALIDDATA = 0x88760b59;
const D3DRTYPE_TEXTURE = 3;
const PALETTE_BYTES = 256 * 4;

export function readRect(ptr: number): PixelRect | null {
    const at = (offset: number): number | null => (ptr ? Mem.readInt32(ptr + offset) : null);
    const left = at(0), top = at(4), right = at(8), bottom = at(12);
    if (left === null || top === null || right === null || bottom === null) return null;
    return { left, top, right, bottom };
}

/** The rectangle a NULL-able pointer names within a surface, or null when it does not fit. */
export function rectWithin(ptr: number, size: { width: number; height: number }): PixelRect | null {
    const rect = ptr ? readRect(ptr) : { left: 0, top: 0, right: size.width, bottom: size.height };
    if (!rect || rect.left > rect.right || rect.top > rect.bottom
        || rect.left < 0 || rect.top < 0 || rect.right > size.width || rect.bottom > size.height) return null;
    return rect;
}

const isEmpty = (r: PixelRect): boolean => r.left === r.right || r.top === r.bottom;

export const readPalette = (ptr: number): Uint8Array | null => (ptr ? Mem.readBytes(ptr, PALETTE_BYTES)?.slice() ?? null : null);

/**
 * The part of a guest picture that `rect` selects. `rect` is relative to `ptr` and may lie before
 * it: D3DX adds it to the pointer without a check, and engines address tiles of an atlas that way.
 */
function memorySource(ptr: number, format: number, pitch: number, rect: PixelRect, palette: Uint8Array | null): PixelSource | null {
    const unit = isBlockCompressedFormat(format) ? 4 : 1;
    const column = Math.floor(rect.left / unit), row = Math.floor(rect.top / unit);
    const columns = Math.ceil(rect.right / unit) - column, rows = Math.ceil(rect.bottom / unit) - row;
    const bytes = texelBytes(format);
    const picture = Mem.readBytes(ptr + row * pitch + column * bytes, (rows - 1) * pitch + columns * bytes);
    return picture && {
        format, bytes: picture, offset: 0, pitch, palette,
        rect: {
            left: rect.left - column * unit, top: rect.top - row * unit,
            right: rect.right - column * unit, bottom: rect.bottom - row * unit,
        },
    };
}

/** Write `source` into the surface once its pixels are at hand. */
function loadSurface(
    pDest: number, destRect: PixelRect, source: PixelSource, filter: number, colorKey: number,
): MaybePromise<number> {
    const meta = surfaceMeta.get(pDest)!;
    const covered = rectWidth(destRect) === meta.width && rectHeight(destRect) === meta.height;
    const opened = openSurface(pDest, !covered);
    // Other guest threads run while the GPU answers, and the guest's memory may move.
    const kept = opened instanceof Promise ? { ...source, bytes: source.bytes.slice() } : source;
    return chain(opened, (dest) => {
        if (!dest) return D3DERR_INVALIDCALL;
        const copied = copyPixels(
            { format: dest.format, bytes: dest.data, pitch: dest.pitch, width: dest.width, height: dest.height, rect: destRect },
            kept, filter, colorKey,
        );
        return chain(copied ? dest.store() : E_FAIL, (hr) => {
            dest.close();
            return hr;
        });
    });
}

interface Picture {
    info: ImageDescription;
    source: Omit<PixelSource, 'rect'>;
}

/** The first level of a DDS as it is, any other picture as RGBA. */
function openPicture(data: Uint8Array): MaybePromise<Picture | null> {
    const dds = readDdsInfo(data);
    if (dds && canRead(dds.format)) {
        const { pitch, bytes } = getD3DTextureLayout(dds.format, dds.width, dds.height);
        if (dds.dataOffset + bytes > data.length) return null;
        return {
            info: { ...dds, mipLevels: dds.claimedMipLevels, fileFormat: imageFileFormatOf(data)! },
            source: { format: dds.format, bytes: data, offset: dds.dataOffset, pitch },
        };
    }
    const fileFormat = imageFileFormatOf(data);
    return decodeImageBytes(data).then((image) => image && {
        info: { width: image.width, height: image.height, depth: 1, mipLevels: 1, format: D3DFMT_A8R8G8B8, resourceType: D3DRTYPE_TEXTURE, fileFormat: fileFormat! },
        source: { format: D3DFMT_A8B8G8R8, bytes: image.rgba, offset: 0, pitch: image.width * 4 },
    });
}

/** `args` are those behind the source: pSrcRect, Filter, ColorKey, pSrcInfo. */
function loadPicture(pDest: number, pDestRect: number, data: Uint8Array, args: readonly number[]): MaybePromise<number> {
    const [pSrcRect, filterArg, colorKey, pSrcInfo] = args.map((a) => a >>> 0) as [number, number, number, number];
    const meta = surfaceMeta.get(pDest);
    const destRect = meta && rectWithin(pDestRect, meta), filter = resolveFilter(filterArg);
    if (!destRect || filter === null) return D3DERR_INVALIDCALL;
    return chain(openPicture(data), (picture) => {
        if (!picture) return D3DXERR_INVALIDDATA;
        const { info, source } = picture, rect = rectWithin(pSrcRect, info);
        if (!rect) return D3DERR_INVALIDCALL;
        writeImageInfo(pSrcInfo, info.width, info.height, info.mipLevels, info.format, info.fileFormat, info.depth, info.resourceType);
        if (isEmpty(destRect) || isEmpty(rect)) return (filter & 0xffff) === D3DX_FILTER_NONE ? D3D_OK : E_FAIL;
        return loadSurface(pDest, destRect, { ...source, rect }, filter, colorKey);
    });
}

export function createSurfaceExports(): Record<string, ThunkImplementation> {
    return {
        // (pDestSurface, pDestPalette, pDestRect, pSrcData, SrcDataSize, pSrcRect, Filter, ColorKey, pSrcInfo)
        D3DXLoadSurfaceFromFileInMemory: (_ctx, mem, args) => {
            const ptr = args[3]! >>> 0, size = args[4]! >>> 0;
            return ptr && size
                ? loadPicture(args[0]! >>> 0, args[2]! >>> 0, mem.subarray(ptr, ptr + size), args.slice(5)) : D3DERR_INVALIDCALL;
        },
        ...bothSpellings('D3DXLoadSurfaceFromFile', (wide) => async (_ctx, mem, args) => {
            if (!args[3]) return D3DERR_INVALIDCALL;
            const data = await readImageFile(readText(mem, args[3] >>> 0, wide));
            return data ? loadPicture(args[0]! >>> 0, args[2]! >>> 0, data, args.slice(4)) : D3DXERR_INVALIDDATA;
        }),
        ...bothSpellings('D3DXLoadSurfaceFromResource', (wide) => (_ctx, mem, args) => {
            const data = readImageResource(mem, args[3]! >>> 0, args[4]! >>> 0, wide);
            return data ? loadPicture(args[0]! >>> 0, args[2]! >>> 0, data, args.slice(5)) : D3DXERR_INVALIDDATA;
        }),
        // (pDestSurface, pDestPalette, pDestRect, pSrcMemory, SrcFormat, SrcPitch, pSrcPalette, pSrcRect, Filter, ColorKey)
        D3DXLoadSurfaceFromMemory: (_ctx, _mem, args) => {
            const pDest = args[0]! >>> 0, pSrc = args[3]! >>> 0, format = args[4]! >>> 0;
            const meta = surfaceMeta.get(pDest);
            const srcRect = readRect(args[7]! >>> 0);
            if (!meta || !pSrc || !srcRect) return D3DERR_INVALIDCALL;
            const destRect = rectWithin(args[2]! >>> 0, meta);
            const filter = resolveFilter(args[8]!);
            if (!destRect || filter === null || srcRect.left > srcRect.right || srcRect.top > srcRect.bottom) return D3DERR_INVALIDCALL;
            if (!canRead(format)) return E_FAIL;
            if (isEmpty(destRect) || isEmpty(srcRect)) return (filter & 0xffff) === D3DX_FILTER_NONE ? D3D_OK : E_FAIL;
            const source = memorySource(pSrc, format, args[5]! >>> 0, srcRect, readPalette(args[6]! >>> 0));
            return source ? loadSurface(pDest, destRect, source, filter, args[9]! >>> 0) : D3DERR_INVALIDCALL;
        },

        // (pDestSurface, pDestPalette, pDestRect, pSrcSurface, pSrcPalette, pSrcRect, Filter, ColorKey)
        D3DXLoadSurfaceFromSurface: (_ctx, _mem, args) => {
            const pDest = args[0]! >>> 0, pSrc = args[3]! >>> 0, colorKey = args[7]! >>> 0;
            const dest = surfaceMeta.get(pDest), src = surfaceMeta.get(pSrc);
            const filter = resolveFilter(args[6]!);
            if (!dest || !src || filter === null) return D3DERR_INVALIDCALL;
            const destRect = rectWithin(args[2]! >>> 0, dest), srcRect = rectWithin(args[5]! >>> 0, src);
            if (!destRect || !srcRect) return D3DERR_INVALIDCALL;
            const kind = filter & 0xffff;
            if (isEmpty(destRect) || isEmpty(srcRect)) return kind === D3DX_FILTER_NONE ? D3D_OK : E_FAIL;

            const palette = readPalette(args[4]! >>> 0);
            const sameSize = rectWidth(srcRect) === rectWidth(destRect) && rectHeight(srcRect) === rectHeight(destRect);
            const plain = colorKey === 0 && (filter & (D3DX_FILTER_SRGB_IN | D3DX_FILTER_SRGB_OUT)) === 0;
            const byGpu = plain && (sameSize || kind === D3DX_FILTER_POINT || kind === D3DX_FILTER_LINEAR)
                && copyOnGpu(pDest, destRect, pSrc, srcRect, !sameSize && kind === D3DX_FILTER_LINEAR);
            return chain(byGpu, (done) => done ? D3D_OK : chain(openSurface(pSrc, true), (pixels) => {
                if (!pixels) return D3DERR_INVALIDCALL;
                const source = { format: pixels.format, bytes: pixels.data, offset: 0, pitch: pixels.pitch, rect: srcRect, palette };
                return chain(loadSurface(pDest, destRect, source, filter, colorKey), (hr) => {
                    pixels.close();
                    return hr;
                });
            }));
        },
    };
}
