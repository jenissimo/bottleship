/**
 * Bridge helpers for D3DX9 HLE: texture upload.
 */

import { resolveTextureInfo } from './resource-registry';
import { getD3DTextureLayout } from '../../backends/webgpu/shared/texture-formats';

/** Convert RGBA decode output to D3D A8R8G8B8 (BGRA byte order). */
export function rgbaToBgra(rgba: Uint8Array, out?: Uint8Array): Uint8Array {
    const dst = out ?? new Uint8Array(rgba.length);
    for (let i = 0; i < rgba.length; i += 4) {
        dst[i] = rgba[i + 2];
        dst[i + 1] = rgba[i + 1];
        dst[i + 2] = rgba[i];
        dst[i + 3] = rgba[i + 3];
    }
    return dst;
}

/**
 * Copy a DDS's surface bytes into a texture created in the SAME format, level by level.
 *
 * D3DX preserves the file's format by default (D3DFMT_FROM_FILE), and an engine that reads
 * GetLevelDesc back expects exactly what it asked for — decoding a block-compressed file to
 * RGBA answers a different question than the one it asked, besides costing 4x the memory and
 * every mip the file already contains. A DDS stores its mip chain consecutively, so the walk
 * is just the per-level layout.
 */
export function uploadDdsLevels(
    texturePtr: number,
    data: Uint8Array,
    dataOffset: number,
    format: number,
    width: number,
    height: number,
    levels: number,
): boolean {
    const info = resolveTextureInfo(texturePtr);
    if (!info) return false;
    let offset = dataOffset;
    for (let level = 0; level < levels; level++) {
        const w = Math.max(1, width >>> level);
        const h = Math.max(1, height >>> level);
        const layout = getD3DTextureLayout(format, w, h);
        if (offset + layout.bytes > data.length) {
            // A truncated chain is the file's business, not ours to invent: stop at what it
            // actually carries rather than uploading whatever follows it.
            return level > 0;
        }
        if (!info.device.setTextureLevelPixels(texturePtr, level, data.subarray(offset, offset + layout.bytes), layout.pitch)) {
            return false;
        }
        offset += layout.bytes;
    }
    return true;
}

/**
 * Copy a cube .dds straight into the six faces, in the FILE's own format — the block-compressed
 * sibling of uploadDdsLevels. A cube .dds stores the faces in +X,-X,+Y,-Y,+Z,-Z order, each
 * carrying its WHOLE mip chain, so the walk advances over every level the file holds even when
 * the caller asked for fewer: skipping that stride reads the next face from the middle of this
 * one, which decodes as plausible-looking garbage rather than as a failure. The walk itself is
 * separated out so that stride can be asserted without a live device behind it.
 */
export function ddsCubeFaceLayout(
    format: number,
    edge: number,
    fileLevels: number,
    dataOffset: number,
): Array<{ face: number; level: number; offset: number; bytes: number; pitch: number }> {
    const out: Array<{ face: number; level: number; offset: number; bytes: number; pitch: number }> = [];
    let offset = dataOffset;
    for (let face = 0; face < 6; face++) {
        for (let level = 0; level < fileLevels; level++) {
            const size = Math.max(1, edge >>> level);
            const layout = getD3DTextureLayout(format, size, size);
            out.push({ face, level, offset, bytes: layout.bytes, pitch: layout.pitch });
            offset += layout.bytes;
        }
    }
    return out;
}

export function uploadDdsCubeFaces(
    cubePtr: number,
    data: Uint8Array,
    dataOffset: number,
    format: number,
    edge: number,
    levels: number,
    fileLevels: number,
): boolean {
    const info = resolveTextureInfo(cubePtr);
    if (!info) return false;
    const setFace = (info.device as unknown as {
        setCubeFacePixels?: (t: number, f: number, l: number, src: Uint8Array, pitch: number) => boolean;
    }).setCubeFacePixels;
    if (!setFace) return false;
    let uploadedAny = false;
    for (const slice of ddsCubeFaceLayout(format, edge, fileLevels, dataOffset)) {
        if (slice.offset + slice.bytes > data.length) return uploadedAny;
        if (slice.level >= levels) continue;
        if (!setFace.call(info.device, cubePtr, slice.face, slice.level,
            data.subarray(slice.offset, slice.offset + slice.bytes), slice.pitch)) return false;
        uploadedAny = true;
    }
    return uploadedAny;
}

export function uploadRgbaToTexture(
    texturePtr: number,
    width: number,
    height: number,
    rgba: Uint8Array,
): boolean {
    const info = resolveTextureInfo(texturePtr);
    if (!info) return false;
    const bgra = rgbaToBgra(rgba);
    const pitch = width * 4;
    return info.device.setTextureLevelPixels(texturePtr, 0, bgra, pitch);
}
