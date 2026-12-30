/**
 * How the texels of an image are kept: RGBA8, or the blocks of S3TC as the program brought them,
 * which the GPU takes without unpacking. RGTC and LATC become RGBA8.
 */

import {
    blockCompressedSurfaceBytes, decodeOpenGLCompressedTextureToRgba8, openGLCompressedTextureFormatToD3DFormat,
} from "../../backends/webgpu/shared/texture-formats";
import {
    GL_COMPRESSED_LUMINANCE_ALPHA_LATC2_EXT, GL_COMPRESSED_RED_RGTC1, GL_COMPRESSED_RG_RGTC2, GL_COMPRESSED_RGB_S3TC_DXT1_EXT,
    GL_COMPRESSED_RGBA_S3TC_DXT1_EXT, GL_COMPRESSED_RGBA_S3TC_DXT3_EXT, GL_COMPRESSED_RGBA_S3TC_DXT5_EXT,
    GL_COMPRESSED_SIGNED_LUMINANCE_ALPHA_LATC2_EXT, GL_COMPRESSED_SIGNED_RED_RGTC1, GL_COMPRESSED_SIGNED_RG_RGTC2,
} from "./constants";

/** Named by the GPU format that takes the texels as they are. */
export type TexelLayout = "rgba8unorm" | "bc1-rgba-unorm" | "bc2-rgba-unorm" | "bc3-rgba-unorm" | typeof DEPTH_LAYOUT;
/** Depth and stencil. Texels of it are the values of depth-pixels.ts, which the renderer has to draw into the image. */
export const DEPTH_LAYOUT = "depth24plus-stencil8";

/** The layout that texels of a compressed format are kept in. */
export function compressedLayout(internalFormat: number): TexelLayout {
    switch (internalFormat) {
        case GL_COMPRESSED_RGB_S3TC_DXT1_EXT: case GL_COMPRESSED_RGBA_S3TC_DXT1_EXT: return "bc1-rgba-unorm";
        case GL_COMPRESSED_RGBA_S3TC_DXT3_EXT: return "bc2-rgba-unorm";
        case GL_COMPRESSED_RGBA_S3TC_DXT5_EXT: return "bc3-rgba-unorm";
        default: return "rgba8unorm";
    }
}

export const isBlocks = (layout: TexelLayout): boolean => layout !== "rgba8unorm" && layout !== DEPTH_LAYOUT;

/** A row of texels, or of blocks. */
export const rowBytes = (layout: TexelLayout, width: number): number =>
    isBlocks(layout) ? ((width + 3) >> 2) * (layout === "bc1-rgba-unorm" ? 8 : 16) : width * 4;
export const rowCount = (layout: TexelLayout, height: number): number => isBlocks(layout) ? (height + 3) >> 2 : height;
export const texelBytes = (layout: TexelLayout, width: number, height: number): number => rowBytes(layout, width) * rowCount(layout, height);

/** The size of a copy on the GPU, which moves whole blocks even where the image ends inside one. */
export const copySize = (layout: TexelLayout, width: number, height: number): { width: number; height: number } =>
    isBlocks(layout) ? { width: (width + 3) & ~3, height: (height + 3) & ~3 } : { width, height };

/** Writes a rectangle, which for blocks begins with a whole one. */
export function writeRectangle(
    layout: TexelLayout, image: Uint8Array, imageWidth: number, x: number, y: number, width: number, height: number, texels: Uint8Array,
): void {
    const pitch = rowBytes(layout, imageWidth), row = rowBytes(layout, width);
    let to = rowCount(layout, y) * pitch + rowBytes(layout, x);
    for (let from = 0; from < texels.length; from += row, to += pitch) image.set(texels.subarray(from, from + row), to);
}

/** The same in several slices of a volume, or in the one of a flat image. */
export function writeBox(
    layout: TexelLayout, image: Uint8Array, { width: imageWidth, height: imageHeight }: { readonly width: number; readonly height: number },
    x: number, y: number, z: number, width: number, height: number, depth: number, texels: Uint8Array,
): void {
    const slice = texelBytes(layout, imageWidth, imageHeight), part = texelBytes(layout, width, height);
    for (let k = 0; k < depth; k++) {
        writeRectangle(layout, image.subarray((z + k) * slice, (z + k + 1) * slice), imageWidth, x, y, width, height, texels.subarray(k * part, (k + 1) * part));
    }
}

/** What the program has to bring for an image of a compressed format. */
export const compressedBytes = (internalFormat: number, width: number, height: number): number =>
    blockCompressedSurfaceBytes(openGLCompressedTextureFormatToD3DFormat(internalFormat), width, height);

/** Any compressed format as RGBA8. */
export function unpackTexels(blocks: Uint8Array, width: number, height: number, internalFormat: number): Uint8Array {
    const texels = decodeOpenGLCompressedTextureToRgba8(blocks, 0, width, height, internalFormat);
    switch (internalFormat) {
        // The decoder gives what Direct3D reads of a missing component.
        case GL_COMPRESSED_RED_RGTC1: case GL_COMPRESSED_SIGNED_RED_RGTC1:
            for (let i = 0; i < texels.length; i += 4) texels[i + 1] = texels[i + 2] = 0;
            break;
        case GL_COMPRESSED_RG_RGTC2: case GL_COMPRESSED_SIGNED_RG_RGTC2:
            for (let i = 0; i < texels.length; i += 4) texels[i + 2] = 0;
            break;
        case GL_COMPRESSED_RGB_S3TC_DXT1_EXT:
            for (let i = 3; i < texels.length; i += 4) texels[i] = 255;
            break;
        case GL_COMPRESSED_LUMINANCE_ALPHA_LATC2_EXT: case GL_COMPRESSED_SIGNED_LUMINANCE_ALPHA_LATC2_EXT:
            for (let i = 0; i < texels.length; i += 4) { texels[i + 3] = texels[i + 1]; texels[i + 1] = texels[i + 2] = texels[i]; }
    }
    return texels;
}
