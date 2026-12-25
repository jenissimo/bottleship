/**
 * D3DXCheckTextureRequirements / D3DXCheckCubeTextureRequirements /
 * D3DXCheckVolumeTextureRequirements, and the D3DXCreate*Texture calls that apply the same rules.
 *
 * "Given what I want, what will the device actually give me?" — the call a title makes
 * BEFORE CreateTexture, then passes the adjusted values straight through. Refusing it
 * leaves the caller with whatever it had on the stack: D3DX_DEFAULT as a width, an
 * UNKNOWN format, and a CreateTexture that fails for reasons the caller cannot see.
 *
 * Every value is in/out: we clamp to the device's limits, resolve the defaults, and
 * substitute a supported format for one the device refuses — which is exactly what the
 * shipped d3dx9 does, and why the caller never checks the numbers afterwards.
 */

import { ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import { Mem } from '../../core/memory/mem-accessor';
import { Logger, LogCategory } from '../../core/logger';
import { devices } from '../d3d9/shared-state';
import { createGuestTexture } from '../d3d9/resource-registry';
import { createGuestCubeTexture } from '../d3d9/resources';
import { createGuestVolumeTexture } from '../d3d9/volume';
import { checkDxDeviceFormat } from '../../backends/webgpu/shared/dx-format-support';
import { isBlockCompressedFormat } from '../../backends/webgpu/shared/texture-formats';
import { pixelFormatOf } from './pixel-format';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DX_DEFAULT = 0xffffffff;

const D3DFMT_UNKNOWN = 0;
const D3DFMT_A8R8G8B8 = 21;
const D3DFMT_X8R8G8B8 = 22;

const D3DRTYPE_TEXTURE = 3;
const D3DRTYPE_VOLUMETEXTURE = 4;
const D3DRTYPE_CUBETEXTURE = 5;
const D3DDEVTYPE_HAL = 1;

const D3DUSAGE_AUTOGENMIPMAP = 0x400;
/** WRITEONLY, DONOTCLIP, POINTS, RTPATCHES, NPATCHES: they describe vertex buffers, never a texture. */
const BUFFER_USAGES = 0x8 | 0x20 | 0x40 | 0x80 | 0x100;
const D3DPOOL_SCRATCH = 3;

/** D3DX's own default when the caller asks for one and gives nothing to derive it from. */
const DEFAULT_EXTENT = 256;
/** What our device advertises; the caps blob is the authority, this is the fallback. */
const MAX_EXTENT = 8192;
const MAX_VOLUME_EXTENT = 2048;

/** Full mip chain length for an extent — floor(log2(max)) + 1. */
function fullMipLevels(...extents: number[]): number {
    let levels = 1;
    let n = Math.max(1, ...extents);
    while (n > 1) { n >>= 1; levels++; }
    return levels;
}

/** Read an in/out UINT; a NULL pointer asks for the default. */
function readOpt(ptr: number): number {
    return ptr ? (Mem.readUint32(ptr) ?? D3DX_DEFAULT) >>> 0 : D3DX_DEFAULT;
}

/**
 * A format the device can actually hold a texture in.
 *
 * D3DFMT_UNKNOWN means "pick for me"; a format the device refuses is replaced rather
 * than reported, because the caller passes the result straight to CreateTexture and a
 * refusal it never reads becomes a texture it never gets.
 */
function resolveFormat(requested: number, usage: number, rType: number): number {
    if (requested === D3DFMT_UNKNOWN || requested === D3DX_DEFAULT) return D3DFMT_A8R8G8B8;
    const ok = checkDxDeviceFormat(9, 0, D3DDEVTYPE_HAL, D3DFMT_X8R8G8B8, usage, rType, requested);
    if (ok === D3D_OK) return requested;
    const known = pixelFormatOf(requested);
    return known && !known.channels[3] && !known.index ? D3DFMT_X8R8G8B8 : D3DFMT_A8R8G8B8;
}

/** Largest extent this device will hold, from its own caps when it has published them. */
function maxExtent(devicePtr: number, volume: boolean): number {
    const device = devices.get(devicePtr >>> 0) as unknown as {
        getCaps?: () => { MaxTextureWidth?: number; MaxVolumeExtent?: number } | null;
    } | undefined;
    const caps = device?.getCaps?.() ?? null;
    if (volume) return caps?.MaxVolumeExtent || MAX_VOLUME_EXTENT;
    return caps?.MaxTextureWidth || MAX_EXTENT;
}

interface TextureRequest {
    width: number;
    height: number;
    depth: number;
    levels: number;
    usage: number;
    format: number;
    pool: number;
}

/** The request with every default filled in and every value cut to what the device holds, or null if it is invalid. */
function resolveRequest(devicePtr: number, rType: number, want: TextureRequest): TextureRequest | null {
    const usage = want.usage === D3DX_DEFAULT ? 0 : want.usage;
    if (!devices.get(devicePtr) || (usage & BUFFER_USAGES) !== 0 || want.pool > D3DPOOL_SCRATCH) return null;
    const format = resolveFormat(want.format, usage, rType);
    const limit = maxExtent(devicePtr, rType === D3DRTYPE_VOLUMETEXTURE);
    // Block-compressed textures come in whole blocks.
    const block = isBlockCompressedFormat(format) ? 4 : 1;
    const fit = (extent: number): number => Math.ceil(Math.max(1, Math.min(extent, limit)) / block) * block;

    // An extent left open follows the one that was given.
    const { width: w, height: h } = want;
    const width = fit(w !== D3DX_DEFAULT ? w : h !== D3DX_DEFAULT ? h : DEFAULT_EXTENT);
    const height = fit(h !== D3DX_DEFAULT ? h : w !== D3DX_DEFAULT ? w : DEFAULT_EXTENT);
    const depth = want.depth === D3DX_DEFAULT ? 1 : Math.max(1, Math.min(want.depth, limit));

    const maxLevels = fullMipLevels(width, height, depth);
    // Generated mips are invisible: the application sees one level, or asks for all of them with 0.
    const levels = usage & D3DUSAGE_AUTOGENMIPMAP ? (want.levels === 1 ? 1 : 0)
        : want.levels === 0 ? maxLevels : Math.min(want.levels, maxLevels);
    return { width, height, depth, levels, usage, format, pool: want.pool };
}

interface RequestPointers { width: number; height: number; depth: number; levels: number; format: number }

function checkRequest(devicePtr: number, rType: number, at: RequestPointers, usage: number, pool: number): number {
    const answer = resolveRequest(devicePtr, rType, {
        width: readOpt(at.width), height: readOpt(at.height), depth: readOpt(at.depth),
        levels: readOpt(at.levels), format: readOpt(at.format), usage, pool,
    });
    if (!answer) return D3DERR_INVALIDCALL;
    for (const field of ['width', 'height', 'depth', 'levels', 'format'] as const) {
        if (at[field] && !Mem.writeUint32(at[field], answer[field])) return D3DERR_INVALIDCALL;
    }
    return D3D_OK;
}

export function createTextureRequirementExports(): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    // (pDevice, pWidth, pHeight, pMipLevels, Usage, pFormat, Pool)
    exports['D3DXCheckTextureRequirements'] = (_ctx, _mem, args) => {
        const hr = checkRequest(args[0]! >>> 0, D3DRTYPE_TEXTURE, {
            width: args[1]! >>> 0, height: args[2]! >>> 0, depth: 0, levels: args[3]! >>> 0, format: args[5]! >>> 0,
        }, args[4]! >>> 0, args[6]! >>> 0);
        Logger.verbose(LogCategory.D3D9, `D3DXCheckTextureRequirements -> 0x${(hr >>> 0).toString(16)}`);
        return hr;
    };

    // (pDevice, pSize, pMipLevels, Usage, pFormat, Pool) — one extent, six faces.
    exports['D3DXCheckCubeTextureRequirements'] = (_ctx, _mem, args) => checkRequest(args[0]! >>> 0, D3DRTYPE_CUBETEXTURE, {
        width: args[1]! >>> 0, height: 0, depth: 0, levels: args[2]! >>> 0, format: args[4]! >>> 0,
    }, args[3]! >>> 0, args[5]! >>> 0);

    // (pDevice, pWidth, pHeight, pDepth, pMipLevels, Usage, pFormat, Pool)
    exports['D3DXCheckVolumeTextureRequirements'] = (_ctx, _mem, args) => checkRequest(args[0]! >>> 0, D3DRTYPE_VOLUMETEXTURE, {
        width: args[1]! >>> 0, height: args[2]! >>> 0, depth: args[3]! >>> 0, levels: args[4]! >>> 0, format: args[6]! >>> 0,
    }, args[5]! >>> 0, args[7]! >>> 0);

    // (pDevice, Width, Height, MipLevels, Usage, Format, Pool, ppTexture)
    exports['D3DXCreateTexture'] = (_ctx, _mem, args) => {
        const [device, width, height, levels, usage, format, pool, ppTexture] = args.map((v) => v >>> 0) as [
            number, number, number, number, number, number, number, number];
        const t = ppTexture && resolveRequest(device, D3DRTYPE_TEXTURE, { width, height, depth: 1, levels, usage, format, pool });
        return t ? createGuestTexture(device, t.width, t.height, t.levels, t.usage, t.format, t.pool, ppTexture) : D3DERR_INVALIDCALL;
    };

    // (pDevice, Size, MipLevels, Usage, Format, Pool, ppCubeTexture)
    exports['D3DXCreateCubeTexture'] = (_ctx, _mem, args) => {
        const [device, size, levels, usage, format, pool, ppTexture] = args.map((v) => v >>> 0) as [
            number, number, number, number, number, number, number];
        const t = ppTexture && resolveRequest(device, D3DRTYPE_CUBETEXTURE, {
            width: size, height: size, depth: 1, levels, usage, format, pool,
        });
        return t ? createGuestCubeTexture(device, t.width, t.levels, t.usage, t.format, t.pool, ppTexture) : D3DERR_INVALIDCALL;
    };

    // (pDevice, Width, Height, Depth, MipLevels, Usage, Format, Pool, ppVolumeTexture)
    exports['D3DXCreateVolumeTexture'] = (_ctx, _mem, args) => {
        const [device, width, height, depth, levels, usage, format, pool, ppTexture] = args.map((v) => v >>> 0) as [
            number, number, number, number, number, number, number, number, number];
        const t = ppTexture && resolveRequest(device, D3DRTYPE_VOLUMETEXTURE, { width, height, depth, levels, usage, format, pool });
        return t ? createGuestVolumeTexture(device, t.width, t.height, t.depth, t.levels, t.usage, t.format, t.pool, ppTexture)
            : D3DERR_INVALIDCALL;
    };

    return exports;
}
