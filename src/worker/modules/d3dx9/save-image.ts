/**
 * D3DXSaveSurfaceToFile*, D3DXSaveTextureToFile* and their InMemory forms.
 */

import { Process } from '../../core/process';
import { System } from '../../core/system';
import { ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import { Marshaler } from '../../core/memory/marshaler';
import { Mem } from '../../core/memory/mem-accessor';
import { Logger, LogCategory } from '../../core/logger';
import { D3D_OK, D3DERR_INVALIDCALL, surfaceMeta } from '../d3d9/resource-registry';
import { createD3DXBufferFrom } from './buffer';
import { ImageFileFormat } from './image-decode';
import { canSaveAs, encodeDds, encodePicture } from './image-encode';
import type { PixelSource } from './pixel-copy';
import { chain, describeTexture, openLevel, openSurface, type MaybePromise } from './surface-pixels';
import { readPalette, rectWithin } from './surfaces';

const E_FAIL = 0x80004005;
const E_OUTOFMEMORY = 0x8007000e;
const D3DUSAGE_DYNAMIC = 0x200;
const D3DPOOL_DEFAULT = 0;

/** Where the finished file goes. */
type Deliver = (file: Uint8Array) => MaybePromise<number>;

function saveSurface(deliver: Deliver, fileFormat: number, pSurface: number, pPalette: number, pRect: number): MaybePromise<number> {
    const meta = surfaceMeta.get(pSurface);
    const rect = meta && rectWithin(pRect, meta);
    if (!rect || fileFormat > ImageFileFormat.Pfm || !canSaveAs(fileFormat, meta.format)) return D3DERR_INVALIDCALL;
    const palette = readPalette(pPalette);
    return chain(openSurface(pSurface, true), (pixels) => {
        if (!pixels) return D3DERR_INVALIDCALL;
        const picture = { format: pixels.format, bytes: pixels.data, offset: 0, pitch: pixels.pitch, rect, palette };
        const file = fileFormat === ImageFileFormat.Dds
            ? encodeDds({
                format: pixels.format, width: rect.right - rect.left, height: rect.bottom - rect.top,
                depth: 0, levels: 1, cube: false, palette, images: [picture],
            })
            : encodePicture(fileFormat, picture);
        pixels.close();
        return chain(file, deliver);
    });
}

function saveTexture(deliver: Deliver, fileFormat: number, pTexture: number, pPalette: number): MaybePromise<number> {
    const shape = describeTexture(pTexture);
    if (!shape || fileFormat > ImageFileFormat.Pfm || !canSaveAs(fileFormat, shape.format)) return D3DERR_INVALIDCALL;
    // Such a volume cannot be locked, and there is no call that copies one back.
    if (shape.depth > 0 && shape.pool === D3DPOOL_DEFAULT && !(shape.usage & D3DUSAGE_DYNAMIC)) return D3DERR_INVALIDCALL;
    const palette = readPalette(pPalette);
    const isDds = fileFormat === ImageFileFormat.Dds;
    // Only a DDS has room for more than the first picture: every face, each with all of its levels.
    const wanted: { face: number; level: number }[] = [];
    for (let face = shape.cube ? 0 : -1; face < (shape.cube && isDds ? 6 : shape.cube ? 1 : 0); face++) {
        for (let level = 0; level < (isDds ? shape.levels : 1); level++) wanted.push({ face, level });
    }
    const images: PixelSource[] = [];
    const collect = (next: number): MaybePromise<boolean> => next === wanted.length ? true
        : chain(openLevel(pTexture, wanted[next]!.level, wanted[next]!.face, true), (pixels) => {
            if (!pixels) return false;
            for (let slice = 0; slice < (isDds ? pixels.depth : 1); slice++) {
                images.push({
                    format: pixels.format, bytes: pixels.data, offset: slice * pixels.slicePitch, pitch: pixels.pitch, palette,
                    rect: { left: 0, top: 0, right: pixels.width, bottom: pixels.height },
                });
            }
            return collect(next + 1);
        });
    return chain(collect(0), (complete) => {
        if (!complete) return D3DERR_INVALIDCALL;
        return chain(isDds ? encodeDds({ ...shape, palette, images }) : encodePicture(fileFormat, images[0]!), deliver);
    });
}

export function createSaveExports(process: Process): Record<string, ThunkImplementation> {
    const toFile = (path: string): Deliver => async (file) => {
        if (await System.getInstance().fileSystem.replaceFile(path, file)) return D3D_OK;
        Logger.warn(LogCategory.D3D9, `d3dx9: cannot write "${path}"`);
        return E_FAIL;
    };
    const toBuffer = (ppBuffer: number): Deliver => (file) => {
        const buffer = createD3DXBufferFrom(process, file);
        if (!buffer) return E_OUTOFMEMORY;
        return Mem.writeUint32(ppBuffer, buffer) ? D3D_OK : D3DERR_INVALIDCALL;
    };
    /** The first argument names the destination; NULL has none. */
    const family = (destination: (mem: Uint8Array, ptr: number) => Deliver) => ({
        surface: ((_ctx, mem, args) => (args[0]
            ? saveSurface(destination(mem, args[0] >>> 0), args[1]! >>> 0, args[2]! >>> 0, args[3]! >>> 0, args[4]! >>> 0)
            : D3DERR_INVALIDCALL)) as ThunkImplementation,
        texture: ((_ctx, mem, args) => (args[0]
            ? saveTexture(destination(mem, args[0] >>> 0), args[1]! >>> 0, args[2]! >>> 0, args[3]! >>> 0)
            : D3DERR_INVALIDCALL)) as ThunkImplementation,
    });
    const ansi = family((mem, ptr) => toFile(Marshaler.readString(mem, ptr)));
    const wide = family((mem, ptr) => toFile(Marshaler.readWideString(mem, ptr)));
    const memory = family((_mem, ptr) => toBuffer(ptr));
    return {
        // (pDestFile, DestFormat, pSrcSurface, pSrcPalette, pSrcRect)
        D3DXSaveSurfaceToFileA: ansi.surface,
        D3DXSaveSurfaceToFileW: wide.surface,
        D3DXSaveSurfaceToFileInMemory: memory.surface,
        // (pDestFile, DestFormat, pSrcTexture, pSrcPalette)
        D3DXSaveTextureToFileA: ansi.texture,
        D3DXSaveTextureToFileW: wide.texture,
        D3DXSaveTextureToFileInMemory: memory.texture,
    };
}
