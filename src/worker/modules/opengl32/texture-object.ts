/**
 * Texture objects: an image for every level and side, and which of them a draw can use. The front
 * and the renderer read them by the same rules; nothing here knows a context or a device.
 */

import {
    GL_ALPHA, GL_CLAMP_TO_BORDER, GL_COMPARE_REF_TO_TEXTURE, GL_COMPRESSED_RGB_S3TC_DXT1_EXT, GL_INTENSITY, GL_LEQUAL, GL_LINEAR, GL_LUMINANCE, GL_NEAREST, GL_NEAREST_MIPMAP_LINEAR,
    GL_NEVER, GL_NONE, GL_RED, GL_REPEAT, GL_TEXTURE_1D, GL_TEXTURE_2D, GL_TEXTURE_3D, GL_TEXTURE_CUBE_MAP, GL_TEXTURE_CUBE_MAP_POSITIVE_X,
} from "./constants";
import { TEXTURE_FLAG } from "./glsl/helpers";
import { scaleVolume } from "./mipmaps";
import { DEPTH_LAYOUT, isBlocks, texelBytes, type TexelLayout } from "./texel-layout";

/** What a texture object is, and the place of its binding in a texture unit. */
export const enum TextureTarget { D2 = 0, CUBE, D1, D3 }
export const TEXTURE_TARGETS = 4;
const CUBE_SIDES = 6;

/** The target that a program binds and gives parameters to. */
export function textureTargetOf(name: number): TextureTarget | null {
    switch (name) {
        case GL_TEXTURE_2D: return TextureTarget.D2;
        case GL_TEXTURE_CUBE_MAP: return TextureTarget.CUBE;
        case GL_TEXTURE_1D: return TextureTarget.D1;
        case GL_TEXTURE_3D: return TextureTarget.D3;
        default: return null;
    }
}

/** The target and the side that a call for an image names. */
export function imageTargetOf(name: number): { target: TextureTarget; side: number } | null {
    const side = name - GL_TEXTURE_CUBE_MAP_POSITIVE_X;
    if (side >= 0 && side < CUBE_SIDES) return { target: TextureTarget.CUBE, side };
    const target = name === GL_TEXTURE_CUBE_MAP ? null : textureTargetOf(name);
    return target === null ? null : { target, side: 0 };
}

/** The number in the names of the calls that bring such images. */
export const dimensionsOf = (target: TextureTarget): number => target === TextureTarget.D1 ? 1 : target === TextureTarget.D3 ? 3 : 2;

/** Images of one level. */
export const sidesOf = (target: TextureTarget | null): number => target === TextureTarget.CUBE ? CUBE_SIDES : 1;

export interface GLTextureImage {
    readonly width: number;
    readonly height: number;
    /** Slices of a volume, whose texels follow each other; 1 for every other image. */
    readonly depth: number;
    /** What the program asked for: it decides which components a sample has. */
    readonly internalFormat: number;
    readonly layout: TexelLayout;
    /** Samples of a pixel, 0 for an image with one. */
    readonly samples: number;
    /** Null when only the renderer has it. */
    data: Uint8Array | null;
    /** The renderer has not got `data` yet. */
    dirty: boolean;
    /** Another one for every change of the texels. */
    version: number;
}

/** What a sampler is made from, and the levels it reads. */
export interface GLTextureParameters {
    wrapS: number;
    wrapT: number;
    wrapR: number;
    minFilter: number;
    magFilter: number;
    maxAnisotropy: number;
    baseLevel: number;
    maxLevel: number;
    minLod: number;
    maxLod: number;
    lodBias: number;
    borderColor: readonly number[];
    /** GL_TEXTURE_SWIZZLE_R to _A as selectors of 3 bits: 0 to 3 a component of the texel, 4 zero, 5 one. */
    swizzle: number;
    /** GL_TEXTURE_PRIORITY. Every texture stays resident, so it is only kept. */
    priority: number;
    /** GL_GENERATE_MIPMAP: calls that bring texels for the base level renew the levels behind it. */
    generateMipmap: boolean;
    /** GL_DEPTH_TEXTURE_MODE: the format that the samples of a depth texture look like. */
    depthMode: number;
    /** GL_TEXTURE_COMPARE_MODE and GL_TEXTURE_COMPARE_FUNC: a sample of a depth texture is the result of a comparison. */
    compareMode: number;
    compareFunc: number;
}

/** Every component where it is. */
export const RGBA_ORDER = 0 | 1 << 3 | 2 << 6 | 3 << 9;
const RGB_ONE_ORDER = 0 | 1 << 3 | 2 << 6 | 5 << 9;
/** By GL_DEPTH_TEXTURE_MODE, where the depth value is, which is the first component. */
const DEPTH_ORDERS: Readonly<Record<number, number>> = {
    [GL_LUMINANCE]: 5 << 9, [GL_INTENSITY]: 0, [GL_ALPHA]: 4 | 4 << 3 | 4 << 6, [GL_RED]: 4 << 3 | 4 << 6 | 5 << 9,
};

export interface GLTextureObject extends GLTextureParameters {
    id: number;
    /** Null until the first bind decides it. */
    target: TextureTarget | null;
    /** Level by level, the sides of a cube one after the other. */
    images: (GLTextureImage | null)[];
    /** Another one for every change of an image or a parameter. */
    version: number;
}

/** @transient(only has to differ from every version before it) */
let lastVersion = 0;
/** For all textures together, because a deleted name comes back for another object. */
export const nextTextureVersion = (): number => ++lastVersion;

export function createTexture(id: number, target: TextureTarget | null): GLTextureObject {
    return {
        id, target, images: [], version: nextTextureVersion(),
        wrapS: GL_REPEAT, wrapT: GL_REPEAT, wrapR: GL_REPEAT, minFilter: GL_NEAREST_MIPMAP_LINEAR, magFilter: GL_LINEAR, maxAnisotropy: 1,
        baseLevel: 0, maxLevel: 1000, minLod: -1000, maxLod: 1000, lodBias: 0, borderColor: [0, 0, 0, 0], swizzle: RGBA_ORDER, priority: 1, generateMipmap: false,
        depthMode: GL_LUMINANCE, compareMode: GL_NONE, compareFunc: GL_LEQUAL,
    };
}

export function copyParameters(to: GLTextureParameters, from: GLTextureParameters): GLTextureParameters {
    to.wrapS = from.wrapS;
    to.wrapT = from.wrapT;
    to.wrapR = from.wrapR;
    to.minFilter = from.minFilter;
    to.magFilter = from.magFilter;
    to.maxAnisotropy = from.maxAnisotropy;
    to.baseLevel = from.baseLevel;
    to.maxLevel = from.maxLevel;
    to.minLod = from.minLod;
    to.maxLod = from.maxLod;
    to.lodBias = from.lodBias;
    to.borderColor = from.borderColor;
    to.swizzle = from.swizzle;
    to.priority = from.priority;
    to.generateMipmap = from.generateMipmap;
    to.depthMode = from.depthMode;
    to.compareMode = from.compareMode;
    to.compareFunc = from.compareFunc;
    return to;
}

export const parametersOf = (texture: GLTextureParameters): GLTextureParameters => copyParameters({} as GLTextureParameters, texture);

export const sameParameters = (a: GLTextureParameters, b: GLTextureParameters): boolean =>
    a.wrapS === b.wrapS && a.wrapT === b.wrapT && a.wrapR === b.wrapR && a.minFilter === b.minFilter && a.magFilter === b.magFilter
    && a.maxAnisotropy === b.maxAnisotropy && a.baseLevel === b.baseLevel && a.maxLevel === b.maxLevel && a.minLod === b.minLod && a.maxLod === b.maxLod
    && a.lodBias === b.lodBias && a.swizzle === b.swizzle && a.priority === b.priority && a.generateMipmap === b.generateMipmap
    && a.depthMode === b.depthMode && a.compareMode === b.compareMode && a.compareFunc === b.compareFunc
    && (a.borderColor === b.borderColor || a.borderColor.every((value, k) => value === b.borderColor[k]));

/** What the shader does with a sample, because the texture and the sampler of the GPU do not: bits of TEXTURE_FLAG. */
export function samplingFlags(texture: GLTextureObject | undefined): number {
    const image = texture?.images[texture.baseLevel * sidesOf(texture.target)];
    if (!image) return 0;
    const { swizzle, target, wrapS, wrapT, wrapR, minFilter, magFilter, lodBias, depthMode, compareMode, compareFunc } = texture!, isDepth = image.layout === DEPTH_LAYOUT;
    let flags = lodBias ? TEXTURE_FLAG.lodBias as number : 0;
    if (isDepth) {
        const isLinear = target === TextureTarget.D2 && minFilter === GL_LINEAR && magFilter === GL_LINEAR && compareMode !== GL_COMPARE_REF_TO_TEXTURE;
        flags |= isLinear ? TEXTURE_FLAG.depth | TEXTURE_FLAG.linearDepth : TEXTURE_FLAG.depth;
    }
    // Filtering goes across the edges of a cube.
    if (target !== TextureTarget.CUBE) {
        const borders = (wrapS === GL_CLAMP_TO_BORDER ? TEXTURE_FLAG.borderS : 0) | (wrapT === GL_CLAMP_TO_BORDER ? TEXTURE_FLAG.borderT : 0)
            | (target === TextureTarget.D3 && wrapR === GL_CLAMP_TO_BORDER ? TEXTURE_FLAG.borderR : 0);
        if (borders) flags |= borders | (magFilter === GL_NEAREST ? TEXTURE_FLAG.nearest : 0) | (isDepth ? compareFunc - GL_NEVER << TEXTURE_FLAG.compareShift : 0);
    }
    // The blocks of this format can give alpha 0 where RGB has none.
    let order = isDepth ? DEPTH_ORDERS[depthMode] : image.internalFormat === GL_COMPRESSED_RGB_S3TC_DXT1_EXT ? RGB_ONE_ORDER : RGBA_ORDER;
    if (swizzle !== RGBA_ORDER) {
        const of = order;
        order = 0;
        for (let shift = 0; shift < 12; shift += 3) {
            const selector = swizzle >> shift & 7;
            order |= (selector < 4 ? of >> selector * 3 & 7 : selector) << shift;
        }
    }
    return order === RGBA_ORDER ? flags : flags | TEXTURE_FLAG.swizzle | order << TEXTURE_FLAG.swizzleShift;
}

export const BORDER_FLAGS = TEXTURE_FLAG.borderS | TEXTURE_FLAG.borderT | TEXTURE_FLAG.borderR;

/** Whether an image without `data` begins with what a clear gives. The texels of samples never come here at all. */
export const isRendererOnly = ({ layout, samples }: Pick<GLTextureImage, "layout" | "samples">): boolean => layout === DEPTH_LAYOUT || samples > 0;

/** The object as it is now, for whoever gets the texels only where they are new. */
export function snapshotTexture(texture: GLTextureObject): GLTextureObject {
    return { ...texture, images: texture.images.map(image => image && { ...image, data: image.dirty ? image.data : null }) };
}

/** Gives the images of a snapshot the texels that its reader still has. */
export function keepTexels(snapshot: GLTextureObject, known: GLTextureObject | null | undefined): GLTextureObject {
    snapshot.images.forEach((image, index) => {
        const old = known?.images[index];
        if (image && !image.data && old?.version === image.version) image.data = old.data;
    });
    return snapshot;
}

/** The renderer lost its copies. What only it had is gone: colours become black, and depth begins anew. A level behind texels that are here was made from them. */
export function forgetTextures(textures: Iterable<GLTextureObject>): void {
    for (const texture of textures) {
        const { images } = texture, sides = sidesOf(texture.target);
        for (const [index, image] of images.entries()) {
            if (!image) continue;
            const larger = images[index - sides];
            if (!image.data && larger?.data && larger.layout === "rgba8unorm" && follows(larger, image)) image.data = scaleVolume(larger.data, larger, image);
            if (!isRendererOnly(image)) image.data ??= new Uint8Array(texelBytes(image.layout, image.width, image.height) * image.depth);
            image.dirty = image.data !== null;
            image.version = nextTextureVersion();
        }
        texture.version = nextTextureVersion();
    }
}

// ---- Levels

/** The levels around the base level that fit each other: what one GPU texture holds. */
export interface MipChain {
    /** The level of the largest image. */
    readonly first: number;
    readonly count: number;
    readonly width: number;
    readonly height: number;
    /** Slices, 0 for a texture that is no volume. */
    readonly depth: number;
    readonly sides: number;
    readonly layout: TexelLayout;
    readonly samples: number;
}

/** The newest image of the level: while a cube gets sides of another size, the ones before them do not count. */
function levelImage({ images, target }: GLTextureObject, level: number): GLTextureImage | null {
    const sides = sidesOf(target);
    let newest: GLTextureImage | null = null;
    for (let i = Math.max(0, level * sides); i < (level + 1) * sides; i++) {
        const image = images[i];
        if (image && image.version > (newest?.version ?? 0)) newest = image;
    }
    return newest;
}

function follows(larger: GLTextureImage, smaller: GLTextureImage): boolean {
    return larger.width + larger.height + larger.depth > 3 && larger.layout === smaller.layout
        && smaller.width === Math.max(1, larger.width >> 1) && smaller.height === Math.max(1, larger.height >> 1) && smaller.depth === Math.max(1, larger.depth >> 1);
}

/** Null without an image at the base level. `takesBlocks`: the GPU has formats for compressed textures. */
export function mipChainOf(texture: GLTextureObject, takesBlocks: boolean): MipChain | null {
    const base = levelImage(texture, texture.baseLevel);
    if (!base) return null;
    let first = texture.baseLevel, last = first, largest = base, smallest = base;
    for (let next = levelImage(texture, first - 1); next && follows(next, largest); next = levelImage(texture, first - 1)) { largest = next; first--; }
    for (let next = levelImage(texture, last + 1); next && follows(smallest, next); next = levelImage(texture, last + 1)) { smallest = next; last++; }
    const { width, height, samples } = largest;
    // WebGPU wants whole blocks in the largest image.
    const asBrought = !isBlocks(largest.layout) || (takesBlocks && width % 4 === 0 && height % 4 === 0);
    const depth = texture.target === TextureTarget.D3 ? largest.depth : 0;
    return { first, count: last - first + 1, width, height, depth, sides: sidesOf(texture.target), layout: asBrought ? largest.layout : "rgba8unorm", samples };
}

export const sameChain = (a: MipChain, b: MipChain): boolean =>
    a.first === b.first && a.count === b.count && a.width === b.width && a.height === b.height && a.depth === b.depth && a.sides === b.sides && a.layout === b.layout && a.samples === b.samples;

/** The place of an image in the GPU texture, numbered like the images; -1 without one or when it does not fit. */
export function placeInChain({ first, count, width, height, depth, sides, layout }: MipChain, index: number, image: GLTextureImage | null | undefined): number {
    const level = Math.floor(index / sides) - first;
    const fits = image && level >= 0 && level < count && image.width === Math.max(1, width >> level) && image.height === Math.max(1, height >> level) && image.depth === Math.max(1, depth >> level)
        && (layout === image.layout || (layout === "rgba8unorm" && image.layout !== DEPTH_LAYOUT));
    return fits ? index - first * sides : -1;
}

/** The levels a sampler reads, counted from the first one of the chain; null when they are not all there. */
export function levelsInUse({ baseLevel, maxLevel, minFilter, images }: GLTextureObject, chain: MipChain): { base: number; count: number } | null {
    if (baseLevel > maxLevel) return null;
    const base = baseLevel - chain.first, size = Math.max(chain.width, chain.height, chain.depth) >> base;
    const count = minFilter === GL_NEAREST || minFilter === GL_LINEAR ? 1 : Math.min(maxLevel - baseLevel, Math.floor(Math.log2(Math.max(1, size)))) + 1;
    if (base + count > chain.count) return null;
    for (let i = baseLevel * chain.sides; i < (baseLevel + count) * chain.sides; i++) if (placeInChain(chain, i, images[i]) < 0) return null;
    return { base, count };
}