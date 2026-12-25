/**
 * D3DXFilterTexture: build every mip level below `srcLevel` from the one above it.
 */

import { D3D_OK, D3DERR_INVALIDCALL } from '../d3d9/resource-registry';
import { D3DFMT_A8B8G8R8, D3DFMT_A8R8G8B8, D3DFMT_X8B8G8R8, D3DFMT_X8R8G8B8 } from '../../backends/webgpu/shared/texture-formats';
import { copyPixels, D3DX_DEFAULT, D3DX_FILTER_BOX, resolveFilter } from './pixel-copy';
import { chain, describeTexture, openLevel, type MaybePromise, type OpenPixels } from './surface-pixels';

const isPowerOfTwo = (n: number): boolean => (n & (n - 1)) === 0;
const halves = (from: number, to: number): boolean => from === to * 2 || (from === 1 && to === 1);

/** The average of two by two texels, for the case nearly every texture is: four 8-bit channels, exactly halved. */
function averageQuads(dst: OpenPixels, src: OpenPixels): void {
    const right = src.width > 1 ? 4 : 0, below = src.height > 1 ? src.pitch : 0;
    for (let y = 0; y < dst.height; y++) {
        let from = y * 2 * src.pitch, to = y * dst.pitch;
        for (let x = 0; x < dst.width; x++, from += 8, to += 4) {
            for (let c = from; c < from + 4; c++) {
                dst.data[to + c - from] = (src.data[c]! + src.data[c + right]! + src.data[c + below]! + src.data[c + right + below]! + 2) >> 2;
            }
        }
    }
}

const isByteQuad = (format: number): boolean =>
    format === D3DFMT_A8R8G8B8 || format === D3DFMT_X8R8G8B8 || format === D3DFMT_A8B8G8R8 || format === D3DFMT_X8B8G8R8;

export function filterTexture(texturePtr: number, srcLevel: number, filterArg: number): MaybePromise<number> {
    const shape = describeTexture(texturePtr);
    if (!shape || shape.depth > 0) return D3DERR_INVALIDCALL;
    const start = srcLevel >>> 0 === D3DX_DEFAULT ? 0 : srcLevel >>> 0;
    // The default is a box, except for the sizes a box cannot halve all the way down.
    const wanted = filterArg >>> 0 === D3DX_DEFAULT && isPowerOfTwo(shape.width) && isPowerOfTwo(shape.height)
        ? D3DX_FILTER_BOX : filterArg;
    const filter = resolveFilter(wanted);
    if (start >= shape.levels || filter === null) return D3DERR_INVALIDCALL;

    const descend = (face: number, level: number, src: OpenPixels | null): MaybePromise<number> => {
        if (!src) return D3DERR_INVALIDCALL;
        if (level + 1 >= shape.levels) return D3D_OK;
        return chain(openLevel(texturePtr, level + 1, face, false), (dst) => {
            if (!dst) return D3DERR_INVALIDCALL;
            if (filter === D3DX_FILTER_BOX && isByteQuad(shape.format)
                && halves(src.width, dst.width) && halves(src.height, dst.height)) {
                averageQuads(dst, src);
            } else {
                const whole = (p: OpenPixels) => ({ left: 0, top: 0, right: p.width, bottom: p.height });
                const copied = copyPixels(
                    { ...dst, bytes: dst.data, rect: whole(dst) },
                    { format: src.format, bytes: src.data, offset: 0, pitch: src.pitch, rect: whole(src) },
                    filter, 0,
                );
                if (!copied) return D3DERR_INVALIDCALL;
            }
            return chain(dst.store(), (hr) => (hr === D3D_OK ? descend(face, level + 1, dst) : hr));
        });
    };
    const filterFace = (face: number): MaybePromise<number> => chain(
        chain(openLevel(texturePtr, start, face, true), (src) => descend(face, start, src)),
        (hr) => (hr === D3D_OK && face >= 0 && face < 5 ? filterFace(face + 1) : hr),
    );
    return filterFace(shape.cube ? 0 : -1);
}
