import { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Mem } from "../../core/memory/mem-accessor";
import { isValidAddress } from "../../core/memory/address-guard";
import {
    OpenGLContext, boundTextureStorageId, textureStorageId,
} from "./context";
import {
    GL_RGBA, GL_RGBA4, GL_RGB5_A1, GL_RGBA8,
    GL_PROXY_TEXTURE_1D, GL_PROXY_TEXTURE_2D, GL_PROXY_TEXTURE_3D, GL_PROXY_TEXTURE_CUBE_MAP,
    GL_TEXTURE_WRAP_S, GL_TEXTURE_WRAP_T, GL_TEXTURE_MAG_FILTER, GL_TEXTURE_MIN_FILTER,
    GL_TEXTURE_PRIORITY, GL_TEXTURE_BASE_LEVEL, GL_TEXTURE_MAX_LEVEL, GL_TEXTURE_MIN_LOD, GL_TEXTURE_MAX_LOD, GL_TEXTURE_LOD_BIAS, GL_TEXTURE_WRAP_R, GL_TEXTURE_BORDER_COLOR,
    GL_CLAMP, GL_REPEAT, GL_CLAMP_TO_EDGE, GL_CLAMP_TO_BORDER, GL_MIRRORED_REPEAT, GL_NEAREST, GL_LINEAR,
    GL_NEAREST_MIPMAP_NEAREST, GL_LINEAR_MIPMAP_NEAREST, GL_NEAREST_MIPMAP_LINEAR, GL_LINEAR_MIPMAP_LINEAR,
    GL_TEXTURE_SWIZZLE_R, GL_TEXTURE_SWIZZLE_A, GL_TEXTURE_SWIZZLE_RGBA, GL_ZERO, GL_ONE, GL_GENERATE_MIPMAP,
    GL_DEPTH_TEXTURE_MODE, GL_TEXTURE_COMPARE_MODE, GL_TEXTURE_COMPARE_FUNC, GL_COMPARE_REF_TO_TEXTURE, GL_NEVER, GL_NONE,
    GL_RG, GL_R8, GL_R16, GL_R16F, GL_R32F, GL_RG8, GL_RG16, GL_RG16F, GL_RG32F,
    GL_INVALID_ENUM, GL_INVALID_VALUE, GL_INVALID_OPERATION,
    GL_RED, GL_GREEN, GL_BLUE, GL_DEPTH_STENCIL, GL_STENCIL_INDEX,
    GL_RGB, GL_R3_G3_B2, GL_RGB4, GL_RGB5, GL_RGB8, GL_RGB10, GL_RGB12, GL_RGB16,
    GL_LUMINANCE, GL_LUMINANCE4, GL_LUMINANCE8, GL_LUMINANCE12, GL_LUMINANCE16,
    GL_ALPHA, GL_ALPHA4, GL_ALPHA8, GL_ALPHA12, GL_ALPHA16,
    GL_LUMINANCE_ALPHA, GL_LUMINANCE4_ALPHA4, GL_LUMINANCE6_ALPHA2, GL_LUMINANCE8_ALPHA8,
    GL_LUMINANCE12_ALPHA4, GL_LUMINANCE12_ALPHA12, GL_LUMINANCE16_ALPHA16,
    GL_INTENSITY, GL_INTENSITY4, GL_INTENSITY8, GL_INTENSITY12, GL_INTENSITY16,
    GL_COMPRESSED_RGB_S3TC_DXT1_EXT, GL_COMPRESSED_RGBA_S3TC_DXT1_EXT,
    GL_COMPRESSED_RGBA_S3TC_DXT3_EXT, GL_COMPRESSED_RGBA_S3TC_DXT5_EXT,
    GL_COMPRESSED_LUMINANCE_LATC1_EXT, GL_COMPRESSED_SIGNED_LUMINANCE_LATC1_EXT,
    GL_COMPRESSED_LUMINANCE_ALPHA_LATC2_EXT, GL_COMPRESSED_SIGNED_LUMINANCE_ALPHA_LATC2_EXT,
    GL_COMPRESSED_RED_RGTC1, GL_COMPRESSED_SIGNED_RED_RGTC1, GL_COMPRESSED_RG_RGTC2, GL_COMPRESSED_SIGNED_RG_RGTC2,
} from "./constants";
import { bitsToF32 } from "./by-value";
import { capabilitiesOf, GL_CONTEXT_CORE_PROFILE_BIT, maxTextureSize, maxVolumeSize } from "./capabilities";
import { canConvert, decodePixels, decodeVolume, encodePixels, NO_SLICES, packSlices, packStore, pixelError, sliceLayout, unpackSlices, unpackStore } from "./client-pixels";
import { decodeDepth, DEPTH, depthStencilOf, encodeDepth, isDepthFormat, STENCIL } from "./depth-pixels";
import { GL_MAX_TEXTURE_MAX_ANISOTROPY, GL_TEXTURE_MAX_ANISOTROPY } from "./extensions";
import { detachFrom, readDepthSource, readSource, recordCopy } from "./framebuffers";
import { imageChanged } from "./generate-mipmap";
import { fail } from "./objects";
import { compressedBytes, compressedLayout, DEPTH_LAYOUT, isBlocks, unpackTexels } from "./texel-layout";
import {
    createTexture, dimensionsOf, imageTargetOf, sidesOf, TextureTarget, textureTargetOf, type GLTextureObject, type GLTextureParameters,
} from "./texture-object";
import { Logger, LogCategory } from "../../core/logger";
import { isOpenGLCompressedTextureFormat } from "../../backends/webgpu/shared/texture-formats";

/**
 * Base internal format a sized/legacy internal format resolves to (GL 1.x table 3.15).
 * The values are also the texel-format code the GL fragment shader receives; RGBA is 0 so
 * an unwritten uniform means "every component present".
 */
export const BaseFormat = {
    RGBA: 0, RGB: 1, ALPHA: 2, LUMINANCE: 3, LUMINANCE_ALPHA: 4, INTENSITY: 5, RED: 6, RG: 7,
} as const;
export type BaseFormat = (typeof BaseFormat)[keyof typeof BaseFormat];

/**
 * The internal format — not the client format — decides which components the texture
 * STORES; every component it does not store is substituted at sample time (GL 1.x
 * §3.8.7 table 3.21): missing R, G or B reads 0, missing A reads 1, and LUMINANCE/INTENSITY
 * replicate their single stored value.
 *
 * GL 1.0 also allows a bare component COUNT (1/2/3/4) in place of an enum.
 */
export function baseInternalFormat(internalFormat: number): BaseFormat {
    switch (internalFormat >>> 0) {
        case 1: case GL_LUMINANCE: case GL_LUMINANCE4: case GL_LUMINANCE8:
        case GL_LUMINANCE12: case GL_LUMINANCE16:
        case GL_COMPRESSED_LUMINANCE_LATC1_EXT: case GL_COMPRESSED_SIGNED_LUMINANCE_LATC1_EXT:
            return BaseFormat.LUMINANCE;
        case 2: case GL_LUMINANCE_ALPHA: case GL_LUMINANCE4_ALPHA4:
        case GL_LUMINANCE6_ALPHA2: case GL_LUMINANCE8_ALPHA8:
        case GL_LUMINANCE12_ALPHA4: case GL_LUMINANCE12_ALPHA12: case GL_LUMINANCE16_ALPHA16:
        case GL_COMPRESSED_LUMINANCE_ALPHA_LATC2_EXT: case GL_COMPRESSED_SIGNED_LUMINANCE_ALPHA_LATC2_EXT:
            return BaseFormat.LUMINANCE_ALPHA;
        case GL_ALPHA: case GL_ALPHA4: case GL_ALPHA8: case GL_ALPHA12: case GL_ALPHA16:
            return BaseFormat.ALPHA;
        case GL_INTENSITY: case GL_INTENSITY4: case GL_INTENSITY8:
        case GL_INTENSITY12: case GL_INTENSITY16:
            return BaseFormat.INTENSITY;
        case 3: case GL_RGB: case GL_R3_G3_B2: case GL_RGB4: case GL_RGB5:
        case GL_RGB8: case GL_RGB10: case GL_RGB12: case GL_RGB16: case GL_COMPRESSED_RGB_S3TC_DXT1_EXT:
        case GL_COMPRESSED_RED_RGTC1: case GL_COMPRESSED_SIGNED_RED_RGTC1:
        case GL_COMPRESSED_RG_RGTC2: case GL_COMPRESSED_SIGNED_RG_RGTC2:
            return BaseFormat.RGB;
        case GL_RED: case GL_R8: case GL_R16: case GL_R16F: case GL_R32F:
            return BaseFormat.RED;
        case GL_RG: case GL_RG8: case GL_RG16: case GL_RG16F: case GL_RG32F:
            return BaseFormat.RG;
        default:
            return BaseFormat.RGBA;
    }
}

/** Whether a format keeps colours between 0 and 1 and is not compressed: what glCopyTexImage makes. */
export function isNormalizedColorFormat(format: number, version: number): boolean {
    if (version >= 30 && [GL_RED, GL_RG, GL_R8, GL_R16, GL_RG8, GL_RG16].includes(format)) return true;
    return [
        1, 2, 3, 4,
        GL_ALPHA, GL_ALPHA4, GL_ALPHA8, GL_ALPHA12, GL_ALPHA16,
        GL_LUMINANCE, GL_LUMINANCE4, GL_LUMINANCE8, GL_LUMINANCE12, GL_LUMINANCE16,
        GL_LUMINANCE_ALPHA, GL_LUMINANCE4_ALPHA4, GL_LUMINANCE6_ALPHA2, GL_LUMINANCE8_ALPHA8,
        GL_LUMINANCE12_ALPHA4, GL_LUMINANCE12_ALPHA12, GL_LUMINANCE16_ALPHA16,
        GL_INTENSITY, GL_INTENSITY4, GL_INTENSITY8, GL_INTENSITY12, GL_INTENSITY16,
        GL_RGB, GL_R3_G3_B2, GL_RGB4, GL_RGB5, GL_RGB8, GL_RGB10, GL_RGB12, GL_RGB16,
        GL_RGBA, 0x8055, GL_RGBA4, GL_RGB5_A1, GL_RGBA8, 0x8059, 0x805A, 0x805B,
    ].includes(format);
}

export function resolveTexImage2DInternalFormat(requestedFormat: number): number {
    switch (requestedFormat) {
        case GL_COMPRESSED_RGB_S3TC_DXT1_EXT: return GL_RGB;
        case GL_COMPRESSED_RGBA_S3TC_DXT1_EXT:
        case GL_COMPRESSED_RGBA_S3TC_DXT3_EXT:
        case GL_COMPRESSED_RGBA_S3TC_DXT5_EXT: return GL_RGBA;
        default: return requestedFormat;
    }
}

/**
 * Does this internal format keep an alpha component?
 *
 * Uploading GL_RGBA client pixels into a GL_RGB texture discards their alpha and
 * sampling then yields A = 1.0. Engines rely on this to hand the driver a padded
 * 4-byte-per-texel buffer whose 4th byte is meaningless: id Tech 3's RE_StretchRaw
 * uploads every cinematic frame as `internalFormat = 3` (GL_RGB) with
 * `format = GL_RGBA` and A = 0. Keeping that alpha renders the whole video invisible.
 */
export function internalFormatHasAlpha(internalFormat: number): boolean {
    switch (baseInternalFormat(internalFormat)) {
        case BaseFormat.LUMINANCE: case BaseFormat.RGB: case BaseFormat.RED: case BaseFormat.RG: return false;
        default: return true;
    }
}

/**
 * Reduce decoded RGBA texels in place to the component set the internal format stores,
 * substituting what GL substitutes for the rest. We sample the stored texture directly,
 * so the substitution has to happen at upload or the client's spare components leak
 * through (a GL_ALPHA mask uploaded from a GL_RGBA image would render in full colour).
 */
export function applyInternalFormatComponents(data: Uint8Array, internalFormat: number): void {
    switch (baseInternalFormat(internalFormat)) {
        case BaseFormat.RGBA:
            return;
        case BaseFormat.RGB:
            for (let i = 3; i < data.length; i += 4) data[i] = 255;
            return;
        case BaseFormat.RED:
            for (let i = 0; i + 3 < data.length; i += 4) { data[i + 1] = data[i + 2] = 0; data[i + 3] = 255; }
            return;
        case BaseFormat.RG:
            for (let i = 0; i + 3 < data.length; i += 4) { data[i + 2] = 0; data[i + 3] = 255; }
            return;
        case BaseFormat.ALPHA:
            for (let i = 0; i + 3 < data.length; i += 4) data[i] = data[i + 1] = data[i + 2] = 0;
            return;
        case BaseFormat.LUMINANCE:
            for (let i = 0; i + 3 < data.length; i += 4) {
                data[i + 1] = data[i + 2] = data[i];
                data[i + 3] = 255;
            }
            return;
        case BaseFormat.LUMINANCE_ALPHA:
            for (let i = 0; i + 3 < data.length; i += 4) data[i + 1] = data[i + 2] = data[i];
            return;
        case BaseFormat.INTENSITY:
            // One stored value feeds all four components; the client's red is it.
            for (let i = 0; i + 3 < data.length; i += 4) {
                data[i + 1] = data[i + 2] = data[i + 3] = data[i];
            }
            return;
    }
}

/** Texels as glGetTexImage has them: what the format does not store is 0 and an alpha of 1, and one value counts as red. */
function storedComponents(texels: Uint8Array, base: BaseFormat): Uint8Array {
    if (base === BaseFormat.RGBA) return texels;
    const result = texels.slice(), hasAlpha = base === BaseFormat.ALPHA || base === BaseFormat.LUMINANCE_ALPHA;
    const kept = base === BaseFormat.RGB ? 3 : base === BaseFormat.RG ? 2 : base === BaseFormat.ALPHA ? 0 : 1;
    for (let i = 0; i < result.length; i += 4) {
        for (let k = kept; k < 3; k++) result[i + k] = 0;
        if (!hasAlpha) result[i + 3] = 255;
    }
    return result;
}

/** The values of GL_TEXTURE_SWIZZLE_*, each at the place of its selector. */
export const SWIZZLE_VALUES: readonly number[] = [GL_RED, GL_GREEN, GL_BLUE, GL_ALPHA, GL_ZERO, GL_ONE];

/** By BaseFormat, what each component of a sample is: 0 to 3 a component of the colour, 4 zero, 5 one. */
const SAMPLE_ORDERS: readonly (readonly number[])[] = [
    [0, 1, 2, 3], [0, 1, 2, 5], [4, 4, 4, 3], [0, 0, 0, 5], [0, 0, 0, 3], [0, 0, 0, 0], [0, 4, 4, 5], [0, 1, 4, 5],
];

const DEPTH_MODES: Readonly<Record<number, BaseFormat>> = {
    [GL_LUMINANCE]: BaseFormat.LUMINANCE, [GL_INTENSITY]: BaseFormat.INTENSITY, [GL_ALPHA]: BaseFormat.ALPHA, [GL_RED]: BaseFormat.RED,
};

/** The base format that samples have, for a texture with an image at the base level. */
export function sampledFormat({ images, baseLevel, target, depthMode }: GLTextureObject): BaseFormat {
    const { layout, internalFormat } = images[baseLevel * sidesOf(target)]!;
    return layout === DEPTH_LAYOUT ? DEPTH_MODES[depthMode] : baseInternalFormat(internalFormat);
}

/** The border as a sample has it: it lacks the same components as the texels. The place of a depth value comes with the swizzle. */
export function writeBorder({ borderColor, images, baseLevel, target }: GLTextureObject, to: Float32Array, at: number): void {
    const { layout, internalFormat } = images[baseLevel * sidesOf(target)]!;
    const order = SAMPLE_ORDERS[layout === DEPTH_LAYOUT ? BaseFormat.RED : baseInternalFormat(internalFormat)];
    for (let k = 0; k < 4; k++) to[at + k] = order[k] < 4 ? Math.min(1, Math.max(0, borderColor[order[k]])) : order[k] - 4;
}

const WRAPS: readonly number[] = [GL_CLAMP, GL_REPEAT, GL_CLAMP_TO_EDGE, GL_CLAMP_TO_BORDER, GL_MIRRORED_REPEAT];
const MAG_FILTERS: readonly number[] = [GL_NEAREST, GL_LINEAR];
const MIN_FILTERS: readonly number[] = [...MAG_FILTERS, GL_NEAREST_MIPMAP_NEAREST, GL_LINEAR_MIPMAP_NEAREST, GL_NEAREST_MIPMAP_LINEAR, GL_LINEAR_MIPMAP_LINEAR];
const COMPARE_MODES: readonly number[] = [GL_NONE, GL_COMPARE_REF_TO_TEXTURE];
const COMPARE_FUNCTIONS: readonly number[] = Array.from({ length: 8 }, (_, i) => GL_NEVER + i);

/** The object behind a storage id, made with the first use of the name. */
export function textureObject(ctx: OpenGLContext, id: number, target: TextureTarget | null): GLTextureObject {
    let texture = ctx.textures.get(id);
    if (!texture) {
        ctx.textures.set(id, texture = createTexture(id, target));
        // The core profile has no GL_DEPTH_TEXTURE_MODE.
        if (ctx.offer.profile === GL_CONTEXT_CORE_PROFILE_BIT) texture.depthMode = GL_RED;
    }
    return texture;
}

/** An image of a texture object. */
interface ImagePlace { readonly texture: GLTextureObject; readonly index: number }

/** The proxy targets, and which call takes each of them. */
export const PROXY_DIMENSIONS: Readonly<Record<number, number>> = {
    [GL_PROXY_TEXTURE_1D]: 1, [GL_PROXY_TEXTURE_2D]: 2, [GL_PROXY_TEXTURE_CUBE_MAP]: 2, [GL_PROXY_TEXTURE_3D]: 3,
};

export function createTextureExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};
    /** @transient(diagnostic counter that limits log output) */
    let texUploadDiagCount = 0;

    const bound = (target: TextureTarget): GLTextureObject =>
        textureObject(ctx, boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit], target), target);

    /** Depth textures came with version 1.4. Before that the pixels of a depth format are grey. */
    const hasDepthTextures = (): boolean => capabilitiesOf(ctx.offer).version >= 14;
    const largestSize = (dimensions: number): number => dimensions === 3 ? maxVolumeSize(ctx) : maxTextureSize(ctx);
    const isLevel = (level: number, dimensions: number): boolean => level >= 0 && 2 ** level <= largestSize(dimensions);

    /** The image that a target and a level name, defined or not; null after an error. `dimensions` are those in the name of the call, 0 for one without. */
    function placeOf(name: number, level: number, dimensions = 0): ImagePlace | null {
        const named = imageTargetOf(name), own = named ? dimensionsOf(named.target) : -1, isTarget = named && (!dimensions || own === dimensions);
        if (isTarget && isLevel(level, own)) return { texture: bound(named.target), index: level * sidesOf(named.target) + named.side };
        fail(ctx, isTarget ? GL_INVALID_VALUE : GL_INVALID_ENUM);
        return null;
    }

    const canHaveSize = ({ texture }: ImagePlace, width: number, height: number, depth = 1): boolean =>
        Math.min(width, height, depth) >= 0 && Math.max(width, height, depth) <= largestSize(dimensionsOf(texture.target!)) && (texture.target !== TextureTarget.CUBE || width === height);

    /** Whether the rectangle has texels and all of them are inside the image. An image of blocks changes by whole blocks. */
    function isInside({ texture, index }: ImagePlace, x: number, y: number, width: number, height: number, ofBlocks = false, z = 0, depth = 1): boolean {
        const image = texture.images[index];
        if (!image) fail(ctx, GL_INVALID_OPERATION);
        else if (Math.min(width, height, depth, x, y, z) < 0 || x + width > image.width || y + height > image.height || z + depth > image.depth) fail(ctx, GL_INVALID_VALUE);
        else if ((ofBlocks || isBlocks(image.layout)) && ((x | y) & 3 || (width & 3 && x + width < image.width) || (height & 3 && y + height < image.height))) {
            fail(ctx, GL_INVALID_OPERATION);
        } else return width > 0 && height > 0 && depth > 0;
        return false;
    }

    /** A proxy keeps nothing: it asks whether an image would fit, and glGetTexLevelParameter reads the answer. */
    function answerProxy(dimensions: number, name: number, level: number, width: number, height: number, depth: number, internalFormat: number): boolean {
        if (PROXY_DIMENSIONS[name] !== dimensions) return false;
        const fits = level >= 0 && Math.min(width, height, depth) > 0 && Math.max(width, height, depth) <= largestSize(dimensions) && (name !== GL_PROXY_TEXTURE_CUBE_MAP || width === height);
        ctx.proxyTextureWidth = fits ? width : 0;
        ctx.proxyTextureHeight = fits ? height : 0;
        ctx.proxyTextureDepth = fits ? depth : 0;
        ctx.proxyTextureInternalFormat = fits ? internalFormat : 0;
        return true;
    }

    /** A copy of what a compressed call brings, zeros without a pointer; null after an error. */
    function readCompressed(format: number, width: number, height: number, size: number, address: number): Uint8Array | null {
        if (size !== compressedBytes(format, width, height)) { fail(ctx, GL_INVALID_VALUE); return null; }
        if (!address) return new Uint8Array(size);
        const mem = ctx.process.getCurrentMemory();
        if (!isValidAddress(mem, address, size, "r")) { fail(ctx, GL_INVALID_OPERATION); return null; }
        return mem.slice(address, address + size);
    }

    exports['glGenTextures'] = (_c, _m, args): number => {
        const n = args[0] | 0;
        const ptr = args[1] >>> 0;
        for (let j = 0; j < n; j++) {
            while (ctx.textures.has(ctx.nextTextureId)) ctx.nextTextureId++;
            const id = ctx.nextTextureId++;
            Mem.writeUint32(ptr + j * 4, id);
            textureObject(ctx, id, null);
        }
        return 0;
    };

    exports['glDeleteTextures'] = (_c, _m, args): number => {
        const n = args[0] | 0;
        const ptr = args[1] >>> 0;
        for (let j = 0; j < n; j++) {
            const id = Mem.readUint32(ptr + j * 4)! >>> 0;
            if (id === 0) continue; // the default object is not deletable
            const tex = ctx.textures.get(id);
            if (tex) {
                detachFrom(ctx.objects.drawFramebuffer, tex);
                detachFrom(ctx.objects.readFramebuffer, tex);
                ctx.commands.textureChanges.remove(tex);
            }
            ctx.textures.delete(id);
            for (const { bound } of ctx.textureUnits) bound.forEach((name, target) => { if (name === id) bound[target] = 0; });
        }
        return 0;
    };

    exports['glBindTexture'] = (_c, _m, args): number => {
        const target = textureTargetOf(args[0] >>> 0), name = args[1] >>> 0;
        if (target === null) return fail(ctx, GL_INVALID_ENUM);
        const texture = textureObject(ctx, textureStorageId(name, target), target);
        if ((texture.target ??= target) !== target) return fail(ctx, GL_INVALID_OPERATION);
        ctx.textureUnits[ctx.activeTextureUnit].bound[target] = name;
        return 0;
    };

    /** No texture has a stencil alone. */
    const imageError = (format: number, type: number): number => format === GL_STENCIL_INDEX ? GL_INVALID_ENUM : pixelError(ctx, format, type);

    /** glTexImage with this number of dimensions. The sizes of the other ones are 1. */
    const defineImage = (dimensions: number, args: readonly number[]): number => {
        const target = args[0] >>> 0;
        const level = args[1] | 0;
        const internalformat = resolveTexImage2DInternalFormat(args[2] | 0);
        const border = args[3 + dimensions] | 0, edges = border * 2;
        const width = (args[3] | 0) - edges;
        const height = dimensions > 1 ? (args[4] | 0) - edges : 1;
        const depth = dimensions > 2 ? (args[5] | 0) - edges : 1;
        const format = args[4 + dimensions] >>> 0;
        const type = args[5 + dimensions] >>> 0;
        const pixels = args[6 + dimensions] >>> 0;

        if (answerProxy(dimensions, target, level, width, height, depth, internalformat)) return 0;
        const place = placeOf(target, level, dimensions);
        if (!place) return 0;
        if (border < 0 || border > 1 || Math.min(width, height, depth) + edges < 0 || !canHaveSize(place, Math.max(0, width), Math.max(0, height), Math.max(0, depth))) {
            return fail(ctx, GL_INVALID_VALUE);
        }
        const isDepth = hasDepthTextures() && (depthStencilOf(internalformat) & DEPTH) !== 0;
        const error = imageError(format, type) || (hasDepthTextures() && (isDepth !== isDepthFormat(format) || (isDepth && dimensions > 2)) ? GL_INVALID_OPERATION : 0);
        if (error) return fail(ctx, error);
        const { texture, index } = place;
        if (width <= 0 || height <= 0 || depth <= 0) {
            ctx.commands.textureChanges.setImage(texture, index, null);
            return 0;
        }
        const given = unpackStore(ctx);
        // The border is left out: no sampler here reads it.
        const store = border ? { ...given, rowLength: given.rowLength || width + 2, skipPixels: given.skipPixels + 1, skipRows: given.skipRows + (dimensions > 1 ? 1 : 0) } : given;
        if (isDepth) {
            const data = pixels ? decodeDepth(ctx.process.getCurrentMemory(), pixels, width, height, format, type, store) : null;
            ctx.commands.textureChanges.setImage(texture, index, { width, height, internalFormat: internalformat, layout: DEPTH_LAYOUT, data });
            imageChanged(ctx, texture, index);
            if (data) ctx.frameSnapshot.texUploads++;
            return 0;
        }
        let rgba: Uint8Array;
        if (canConvert(format, type) && pixels !== 0) {
            const mem = ctx.process.getCurrentMemory(), { imageHeight, skipImages } = unpackSlices(ctx);
            rgba = dimensions < 3 ? decodePixels(mem, pixels, width, height, format, type, store)
                : decodeVolume(mem, pixels, width, height, depth, format, type, store, { imageHeight: imageHeight || height + edges, skipImages: skipImages + border });
            applyInternalFormatComponents(rgba, internalformat);
            ctx.frameSnapshot.texUploads++;
            if (texUploadDiagCount < 8) {
                const cX = Math.max(0, (width >> 1) - 1);
                const cY = Math.max(0, (height >> 1) - 1);
                const p0 = 0;
                const pc = (cY * width + cX) * 4;
                Logger.log(
                    LogCategory.SYSTEM,
                    `glTexImage${dimensions}D tex=${texture.id} ${width}x${height}x${depth} fmt=0x${format.toString(16)} type=0x${type.toString(16)} ` +
                    `ptr=0x${pixels.toString(16)} unpack(al=${ctx.unpackAlignment},row=${ctx.unpackRowLength},sx=${ctx.unpackSkipPixels},sy=${ctx.unpackSkipRows}) ` +
                    `rgba0=[${rgba[p0]},${rgba[p0 + 1]},${rgba[p0 + 2]},${rgba[p0 + 3]}] ` +
                    `center=[${rgba[pc]},${rgba[pc + 1]},${rgba[pc + 2]},${rgba[pc + 3]}]`
                );
                texUploadDiagCount++;
            }
        } else {
            rgba = new Uint8Array(width * height * depth * 4);
            applyInternalFormatComponents(rgba, internalformat);
        }
        ctx.commands.textureChanges.setImage(texture, index, { width, height, depth, internalFormat: internalformat, data: rgba });
        imageChanged(ctx, texture, index);
        return 0;
    };

    /** glTexSubImage with this number of dimensions. */
    const changeImage = (dimensions: number, args: readonly number[]): number => {
        const target = args[0] >>> 0;
        const level = args[1] | 0;
        const xoffset = args[2] | 0;
        const yoffset = dimensions > 1 ? args[3] | 0 : 0;
        const zoffset = dimensions > 2 ? args[4] | 0 : 0;
        const width = args[2 + dimensions] | 0;
        const height = dimensions > 1 ? args[3 + dimensions] | 0 : 1;
        const depth = dimensions > 2 ? args[4 + dimensions] | 0 : 1;
        const format = args[2 + dimensions * 2] >>> 0;
        const type = args[3 + dimensions * 2] >>> 0;
        const pixels = args[4 + dimensions * 2] >>> 0;

        const place = placeOf(target, level, dimensions);
        if (!place || !isInside(place, xoffset, yoffset, width, height, false, zoffset, depth) || pixels === 0) return 0;
        const { texture, index } = place, isDepth = texture.images[index]!.layout === DEPTH_LAYOUT;
        const error = imageError(format, type) || (hasDepthTextures() && isDepth !== isDepthFormat(format) ? GL_INVALID_OPERATION : 0);
        if (error) return fail(ctx, error);
        const mem = ctx.process.getCurrentMemory();
        if (isDepth) {
            ctx.commands.textureChanges.patch(texture, index, xoffset, yoffset, width, height, decodeDepth(mem, pixels, width, height, format, type, unpackStore(ctx)));
            imageChanged(ctx, texture, index);
            ctx.frameSnapshot.texUploads++;
            return 0;
        }
        if (!canConvert(format, type)) return 0;
        const sub = dimensions < 3 ? decodePixels(mem, pixels, width, height, format, type, unpackStore(ctx))
            : decodeVolume(mem, pixels, width, height, depth, format, type, unpackStore(ctx), unpackSlices(ctx));
        applyInternalFormatComponents(sub, texture.images[index]!.internalFormat);
        ctx.commands.textureChanges.unpackBlocks(texture);
        ctx.commands.textureChanges.patch(texture, index, xoffset, yoffset, width, height, sub, zoffset, depth);
        imageChanged(ctx, texture, index);
        ctx.frameSnapshot.texUploads++;
        if (texUploadDiagCount < 8) {
            const cX = Math.max(0, (width >> 1) - 1);
            const cY = Math.max(0, (height >> 1) - 1);
            const p0 = 0;
            const pc = (cY * width + cX) * 4;
            // Log raw bytes at ptr for format diagnosis: is the source BGRA or RGBA?
            const rawBytes = `raw=[${mem[pixels]},${mem[pixels+1]},${mem[pixels+2]},${mem[pixels+3]}]`;
            Logger.log(
                LogCategory.SYSTEM,
                `glTexSubImage${dimensions}D tex=${texture.id} off=(${xoffset},${yoffset},${zoffset}) ${width}x${height}x${depth} fmt=0x${format.toString(16)} type=0x${type.toString(16)} ` +
                `ptr=0x${pixels.toString(16)} ${rawBytes} unpack(al=${ctx.unpackAlignment},row=${ctx.unpackRowLength},sx=${ctx.unpackSkipPixels},sy=${ctx.unpackSkipRows}) ` +
                `rgba0=[${sub[p0]},${sub[p0 + 1]},${sub[p0 + 2]},${sub[p0 + 3]}] center=[${sub[pc]},${sub[pc + 1]},${sub[pc + 2]},${sub[pc + 3]}]`
            );
            texUploadDiagCount++;
        }
        return 0;
    };

    for (const dimensions of [1, 2, 3]) {
        exports[`glTexImage${dimensions}D`] = (_c, _m, args): number => defineImage(dimensions, args);
        exports[`glTexSubImage${dimensions}D`] = (_c, _m, args): number => changeImage(dimensions, args);
    }

    /** Read the stored image, not the framebuffer or a guest upload pointer. Engines
     * use this to preserve an atlas before replacing a small region in it.
     * GL 2.1 GetTexImage uses PACK state and performs no pixel transfer operations:
     * https://registry.khronos.org/OpenGL-Refpages/gl2.1/xhtml/glGetTexImage.xml
     */
    exports['glGetTexImage'] = (_c, _m, args): number | Promise<number> => {
        const target = args[0] >>> 0, level = args[1] | 0;
        const format = args[2] >>> 0, type = args[3] >>> 0, dst = args[4] >>> 0;
        if (ctx.immediateMode) { ctx.error = GL_INVALID_OPERATION; return 0; }
        const error = imageError(format, type);
        if (error) return fail(ctx, error);
        const place = placeOf(target, level);
        if (!place) return 0;
        const image = place.texture.images[place.index], isDepth = image?.layout === DEPTH_LAYOUT;
        const canRead = isDepth ? isDepthFormat(format) && (format !== GL_DEPTH_STENCIL || (depthStencilOf(image.internalFormat) & STENCIL) !== 0) : !isDepthFormat(format);
        if (!canRead) return fail(ctx, GL_INVALID_OPERATION);
        // An undefined level has no texels, so the destination stays as it is.
        if (!image || !(isDepth || canConvert(format, type))) return 0;
        const { texture, index } = place, { width, height, depth, version, internalFormat } = image, store = packStore(ctx);
        if (!image.data) {
            if (!ctx.executor?.readTexture) return fail(ctx, GL_INVALID_OPERATION);
            ctx.presenter?.flushForReadback();
            const { batch } = ctx.frame;
            return ctx.executor.readTexture(texture.id, index).then((data: Uint8Array | null) => {
                if (data?.length !== width * height * depth * 4) return fail(ctx, GL_INVALID_OPERATION);
                // With a pixel buffer the program goes on, and may have changed the image since.
                if (texture.images[index] === image && image.version === version && ctx.frame.batch === batch && !ctx.commands.count) image.data = data;
                return pack(data);
            });
        }
        return pack(isBlocks(image.layout) ? unpackTexels(image.data, width, height, internalFormat) : image.data);

        function pack(texels: Uint8Array): number {
            const { start, stride, end } = sliceLayout(width, height, depth, format, type, store, texture.target === TextureTarget.D3 ? packSlices(ctx) : NO_SLICES);
            const mem = ctx.process.getCurrentMemory();
            if (!dst || !Number.isSafeInteger(end) || dst + end > mem.length || !isValidAddress(mem, dst, end, "rw")) return fail(ctx, GL_INVALID_OPERATION);
            const shown = isDepth ? texels : storedComponents(texels, baseInternalFormat(internalFormat)), slice = width * height * 4;
            for (let z = 0; z < depth; z++) {
                (isDepth ? encodeDepth : encodePixels)(shown.subarray(z * slice, (z + 1) * slice), mem, dst + start + z * stride, width, height, format, type, store);
            }
            return 0;
        }
    };

    const canSwizzle = (): boolean => capabilitiesOf(ctx.offer).extensions.includes("GL_ARB_texture_swizzle");

    /** Gives the components from `first` on what they show. */
    function setSwizzle(texture: GLTextureObject, first: number, values: readonly number[]): 0 {
        const selectors = values.map(value => SWIZZLE_VALUES.indexOf(value));
        if (selectors.includes(-1)) return fail(ctx, GL_INVALID_OPERATION);
        const swizzle = selectors.reduce((sum, selector, i) => sum & ~(7 << (first + i) * 3) | selector << (first + i) * 3, texture.swizzle);
        if (swizzle !== texture.swizzle) ctx.commands.textureChanges.define(texture, () => { texture.swizzle = swizzle; });
        return 0;
    }

    /** Null for memory that cannot be read. */
    type ReadValue = (address: number) => number | null;
    /** `one` is what a full component of a colour is in the numbers of the call. */
    function setTextureParameters(name: number, pname: number, address: number, read: ReadValue, one: number): 0 {
        if (pname !== GL_TEXTURE_BORDER_COLOR && (pname !== GL_TEXTURE_SWIZZLE_RGBA || !canSwizzle())) return setTextureParameter(name, pname, read(address));
        const target = textureTargetOf(name), values = [0, 4, 8, 12].map(offset => read(address + offset));
        if (target === null) return fail(ctx, GL_INVALID_ENUM);
        if (values.includes(null)) return 0;
        const texture = bound(target);
        if (pname === GL_TEXTURE_SWIZZLE_RGBA) return setSwizzle(texture, 0, values as number[]);
        const limited = capabilitiesOf(ctx.offer).version < 30;
        const color = (values as number[]).map(value => limited ? Math.min(1, Math.max(0, value / one)) : value / one);
        if (color.some((value, k) => value !== texture.borderColor[k])) ctx.commands.textureChanges.define(texture, () => { texture.borderColor = color; });
        return 0;
    }

    /** Every other parameter is one value, whichever call brings it. */
    function setTextureParameter(name: number, pname: number, value: number | null): 0 {
        const target = textureTargetOf(name);
        if (target === null) return fail(ctx, GL_INVALID_ENUM);
        if (value === null) return 0;
        const texture = bound(target);
        const set = (key: Exclude<keyof GLTextureParameters, "borderColor" | "generateMipmap">, value: number): void => {
            if (texture[key] !== value) ctx.commands.textureChanges.define(texture, () => { texture[key] = value; });
        };
        const choose = (key: "wrapS" | "wrapT" | "wrapR" | "minFilter" | "magFilter" | "depthMode" | "compareMode" | "compareFunc", names: readonly number[]): void => {
            if (names.includes(value)) set(key, value);
            else fail(ctx, GL_INVALID_ENUM);
        };
        const setLevel = (key: "baseLevel" | "maxLevel", value: number): void => {
            if (value < 0) fail(ctx, GL_INVALID_VALUE);
            else set(key, value);
        };
        switch (pname) {
            case GL_TEXTURE_WRAP_S: choose("wrapS", WRAPS); break;
            case GL_TEXTURE_WRAP_T: choose("wrapT", WRAPS); break;
            case GL_TEXTURE_WRAP_R: choose("wrapR", WRAPS); break;
            case GL_TEXTURE_MAG_FILTER: choose("magFilter", MAG_FILTERS); break;
            case GL_TEXTURE_MIN_FILTER: choose("minFilter", MIN_FILTERS); break;
            case GL_TEXTURE_BASE_LEVEL: setLevel("baseLevel", value | 0); break;
            case GL_TEXTURE_MAX_LEVEL: setLevel("maxLevel", value | 0); break;
            case GL_TEXTURE_MIN_LOD: set("minLod", value); break;
            case GL_TEXTURE_MAX_LOD: set("maxLod", value); break;
            case GL_TEXTURE_LOD_BIAS: if (capabilitiesOf(ctx.offer).version >= 14) set("lodBias", value); break;
            case GL_TEXTURE_BORDER_COLOR: return fail(ctx, GL_INVALID_ENUM);
            case GL_TEXTURE_PRIORITY: texture.priority = Math.min(1, Math.max(0, value)); break;
            case GL_GENERATE_MIPMAP: if (capabilitiesOf(ctx.offer).version >= 14) texture.generateMipmap = value !== 0; break;
            case GL_DEPTH_TEXTURE_MODE: if (hasDepthTextures()) choose("depthMode", ctx.offer.profile === GL_CONTEXT_CORE_PROFILE_BIT ? [] : Object.keys(DEPTH_MODES).map(Number)); break;
            case GL_TEXTURE_COMPARE_MODE: if (hasDepthTextures()) choose("compareMode", COMPARE_MODES); break;
            case GL_TEXTURE_COMPARE_FUNC: if (hasDepthTextures()) choose("compareFunc", COMPARE_FUNCTIONS); break;
            case GL_TEXTURE_MAX_ANISOTROPY:
                if (!(GL_MAX_TEXTURE_MAX_ANISOTROPY in capabilitiesOf(ctx.offer).limits)) break;
                if (!(value >= 1)) return fail(ctx, GL_INVALID_VALUE);
                set("maxAnisotropy", value);
                break;
            case GL_TEXTURE_SWIZZLE_RGBA:
                return canSwizzle() ? fail(ctx, GL_INVALID_ENUM) : 0;
            default:
                if (pname >= GL_TEXTURE_SWIZZLE_R && pname <= GL_TEXTURE_SWIZZLE_A && canSwizzle()) return setSwizzle(texture, pname - GL_TEXTURE_SWIZZLE_R, [value]);
        }
        return 0;
    }

    exports['glTexParameteri'] = (_c, _m, args): number => setTextureParameter(args[0] >>> 0, args[1] >>> 0, args[2] | 0);
    exports['glTexParameterf'] = (_c, _m, args): number => setTextureParameter(args[0] >>> 0, args[1] >>> 0, bitsToF32(args[2]));
    exports['glTexParameteriv'] = (_c, _m, args): number =>
        setTextureParameters(args[0] >>> 0, args[1] >>> 0, args[2] >>> 0, address => Mem.readInt32(address), 0x7FFFFFFF);
    exports['glTexParameterfv'] = (_c, _m, args): number =>
        setTextureParameters(args[0] >>> 0, args[1] >>> 0, args[2] >>> 0, address => Mem.readFloat32(address), 1);

    function copyFramebuffer(
        dimensions: number,
        target: number,
        level: number,
        x: number,
        y: number,
        width: number,
        height: number,
        copyTo: { format: number; border: number } | { x: number; y: number; z: number },
    ): number {
        if (ctx.immediateMode) {
            ctx.error = GL_INVALID_OPERATION;
            return 0;
        }
        const place = placeOf(target, level, dimensions);
        if (!place) return 0;
        const { texture, index } = place, changes = ctx.commands.textureChanges;
        const replacing = "format" in copyTo, parts = hasDepthTextures() ? depthStencilOf(replacing ? copyTo.format : texture.images[index]?.internalFormat ?? 0) : 0;
        const isDepth = (parts & DEPTH) !== 0, layout = isDepth ? DEPTH_LAYOUT : "rgba8unorm";
        const source = isDepth ? readDepthSource(ctx, parts) : readSource(ctx);
        if (source === undefined) return 0;
        // Nobody can say what such a copy gives, and the GPU refuses it.
        const ontoItself = source?.texture === texture && source.index === index;
        if (replacing) {
            if (copyTo.border !== 0 || !canHaveSize(place, width, height)) return fail(ctx, GL_INVALID_VALUE);
            if (!isDepth && !isNormalizedColorFormat(copyTo.format, capabilitiesOf(ctx.offer).version)) return fail(ctx, GL_INVALID_ENUM);
            const image = texture.images[index], internalFormat = copyTo.format;
            if (width === 0 || height === 0) {
                changes.setImage(texture, index, null);
                return 0;
            }
            const isSame = image?.width === width && image.height === height && image.internalFormat === internalFormat;
            if (ontoItself && isSame) return 0;
            if (!ctx.executor || ontoItself) {
                const data = isDepth ? null : new Uint8Array(width * height * 4);
                if (data) applyInternalFormatComponents(data, internalFormat);
                changes.setImage(texture, index, { width, height, internalFormat, layout, data });
                imageChanged(ctx, texture, index);
                return 0;
            }
            // The copy has its own place in the command stream and can go into the same storage.
            if (isSame) changes.leaveToRenderer(texture, index);
            else changes.setImage(texture, index, { width, height, internalFormat, layout, data: null });
        } else {
            if (!isInside(place, copyTo.x, copyTo.y, width, height, false, copyTo.z) || !ctx.executor || ontoItself) return 0;
            changes.unpackBlocks(texture);
            changes.leaveToRenderer(texture, index);
        }
        const { x: toX, y: toY, z: toZ } = replacing ? { x: 0, y: 0, z: 0 } : copyTo;
        recordCopy(ctx, source, texture, index, replacing, x, y, width, height, toX, toY, toZ);
        imageChanged(ctx, texture, index);
        return 0;
    }
    exports['glCopyTexImage1D'] = (_c, _m, args) => copyFramebuffer(
        1, args[0] >>> 0, args[1] | 0, args[3] | 0, args[4] | 0, args[5] | 0, 1,
        { format: args[2] >>> 0, border: args[6] | 0 },
    );
    exports['glCopyTexSubImage1D'] = (_c, _m, args) => copyFramebuffer(
        1, args[0] >>> 0, args[1] | 0, args[3] | 0, args[4] | 0, args[5] | 0, 1,
        { x: args[2] | 0, y: 0, z: 0 },
    );
    exports['glCopyTexImage2D'] = (_c, _m, args) => copyFramebuffer(
        2, args[0] >>> 0, args[1] | 0, args[3] | 0, args[4] | 0, args[5] | 0, args[6] | 0,
        { format: args[2] >>> 0, border: args[7] | 0 },
    );
    exports['glCopyTexSubImage2D'] = (_c, _m, args) => copyFramebuffer(
        2, args[0] >>> 0, args[1] | 0, args[4] | 0, args[5] | 0, args[6] | 0, args[7] | 0,
        { x: args[2] | 0, y: args[3] | 0, z: 0 },
    );
    exports['glCopyTexSubImage3D'] = (_c, _m, args) => copyFramebuffer(
        3, args[0] >>> 0, args[1] | 0, args[5] | 0, args[6] | 0, args[7] | 0, args[8] | 0,
        { x: args[2] | 0, y: args[3] | 0, z: args[4] | 0 },
    );

    // GL 1.3 compressed: every format that we have is made of flat blocks.
    for (const name of ['glCompressedTexImage1D', 'glCompressedTexImage3D', 'glCompressedTexSubImage1D', 'glCompressedTexSubImage3D']) {
        exports[name] = (): number => fail(ctx, GL_INVALID_ENUM);
    }
    exports['glCompressedTexImage2D'] = (_c, _m, args): number => {
        const target = args[0] >>> 0, level = args[1] | 0, internalFormat = args[2] >>> 0, width = args[3] | 0, height = args[4] | 0;
        if (!isOpenGLCompressedTextureFormat(internalFormat)) return fail(ctx, GL_INVALID_ENUM);
        if (answerProxy(2, target, level, width, height, 1, internalFormat)) return 0;
        const place = placeOf(target, level, 2);
        if (!place) return 0;
        if (args[5] !== 0 || !canHaveSize(place, width, height)) return fail(ctx, GL_INVALID_VALUE);
        const { texture, index } = place, changes = ctx.commands.textureChanges;
        if (!width || !height) {
            changes.setImage(texture, index, null);
            return 0;
        }
        const brought = readCompressed(internalFormat, width, height, args[6] | 0, args[7] >>> 0), layout = compressedLayout(internalFormat);
        if (!brought) return 0;
        const data = isBlocks(layout) ? brought : unpackTexels(brought, width, height, internalFormat);
        changes.setImage(texture, index, { width, height, internalFormat, layout, data });
        imageChanged(ctx, texture, index);
        ctx.frameSnapshot.texUploads++;
        return 0;
    };
    exports['glCompressedTexSubImage2D'] = (_c, _m, args): number => {
        const x = args[2] | 0, y = args[3] | 0, width = args[4] | 0, height = args[5] | 0, format = args[6] >>> 0, address = args[8] >>> 0;
        if (!isOpenGLCompressedTextureFormat(format)) return fail(ctx, GL_INVALID_ENUM);
        const place = placeOf(args[0] >>> 0, args[1] | 0, 2);
        if (!place || !isInside(place, x, y, width, height, true) || !address) return 0;
        const { texture, index } = place, image = texture.images[index]!;
        if (image.layout === DEPTH_LAYOUT || (isBlocks(image.layout) && image.internalFormat !== format)) return fail(ctx, GL_INVALID_OPERATION);
        let texels = readCompressed(format, width, height, args[7] | 0, address);
        if (!texels) return 0;
        // An image that glTexImage2D made for a compressed format has no blocks.
        if (!isBlocks(image.layout)) applyInternalFormatComponents(texels = unpackTexels(texels, width, height, format), image.internalFormat);
        ctx.commands.textureChanges.patch(texture, index, x, y, width, height, texels);
        imageChanged(ctx, texture, index);
        ctx.frameSnapshot.texUploads++;
        return 0;
    };
    exports['glGetCompressedTexImage'] = (_c, _m, args): number => {
        const place = placeOf(args[0] >>> 0, args[1] | 0), image = place?.texture.images[place.index], address = args[2] >>> 0;
        if (!place) return 0;
        if (!image?.data || !isBlocks(image.layout)) return fail(ctx, GL_INVALID_OPERATION);
        const mem = ctx.process.getCurrentMemory();
        if (!isValidAddress(mem, address, image.data.length, "rw")) return fail(ctx, GL_INVALID_OPERATION);
        mem.set(image.data, address);
        return 0;
    };

    exports['glPrioritizeTextures'] = (_c, _m, args): number => {
        if ((args[0] | 0) < 0) return fail(ctx, GL_INVALID_VALUE);
        for (let i = 0; i < args[0]; i++) {
            const texture = ctx.textures.get(Mem.readUint32((args[1] >>> 0) + i * 4) ?? 0), priority = Mem.readFloat32((args[2] >>> 0) + i * 4);
            if (texture && priority !== null) texture.priority = Math.min(1, Math.max(0, priority));
        }
        return 0;
    };

    return exports;
}
