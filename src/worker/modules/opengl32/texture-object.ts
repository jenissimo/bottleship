/**
 * Texture objects: an image for every level, and which of them a draw can use. The front and the
 * renderer read them by the same rules; nothing here knows a context or a device.
 */

import { GL_IMPL_MAX_TEXTURE_SIZE, GL_LINEAR, GL_NEAREST, GL_NEAREST_MIPMAP_LINEAR, GL_REPEAT } from "./constants";

export interface GLTextureImage {
    readonly width: number;
    readonly height: number;
    /** What the program asked for: it decides which components a sample has. */
    readonly internalFormat: number;
    /** RGBA8, null when only the renderer has it. */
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
    minFilter: number;
    magFilter: number;
    maxAnisotropy: number;
    baseLevel: number;
    maxLevel: number;
    minLod: number;
    maxLod: number;
}

export interface GLTextureObject extends GLTextureParameters {
    id: number;
    /** By level. */
    images: (GLTextureImage | null)[];
    /** Another one for every change of an image or a parameter. */
    version: number;
}

export const MAX_TEXTURE_LEVEL = Math.log2(GL_IMPL_MAX_TEXTURE_SIZE);

/** @transient(only has to differ from every version before it) */
let lastVersion = 0;
/** For all textures together, because a deleted name comes back for another object. */
export const nextTextureVersion = (): number => ++lastVersion;

export function createTexture(id: number): GLTextureObject {
    return {
        id, images: [], version: nextTextureVersion(),
        wrapS: GL_REPEAT, wrapT: GL_REPEAT, minFilter: GL_NEAREST_MIPMAP_LINEAR, magFilter: GL_LINEAR, maxAnisotropy: 1,
        baseLevel: 0, maxLevel: 1000, minLod: -1000, maxLod: 1000,
    };
}

export function parametersOf(texture: GLTextureParameters): GLTextureParameters {
    const { wrapS, wrapT, minFilter, magFilter, maxAnisotropy, baseLevel, maxLevel, minLod, maxLod } = texture;
    return { wrapS, wrapT, minFilter, magFilter, maxAnisotropy, baseLevel, maxLevel, minLod, maxLod };
}

/** The object as it is now, for whoever gets the texels only where they are new. */
export function snapshotTexture(texture: GLTextureObject): GLTextureObject {
    return { ...texture, images: texture.images.map(image => image && { ...image, data: image.dirty ? image.data : null }) };
}

/** Gives the images of a snapshot the texels that its reader still has. */
export function keepTexels(snapshot: GLTextureObject, known: GLTextureObject | null | undefined): GLTextureObject {
    snapshot.images.forEach((image, level) => {
        const old = known?.images[level];
        if (image && !image.data && old?.version === image.version) image.data = old.data;
    });
    return snapshot;
}

/** The renderer lost its copies. What only it had is gone and becomes black. */
export function forgetTextures(textures: Iterable<GLTextureObject>): void {
    for (const texture of textures) {
        for (const image of texture.images) {
            if (!image) continue;
            image.data ??= new Uint8Array(image.width * image.height * 4);
            image.dirty = true;
            image.version = nextTextureVersion();
        }
        texture.version = nextTextureVersion();
    }
}

export function writeRectangle(image: Uint8Array, imageWidth: number, x: number, y: number, width: number, height: number, texels: Uint8Array): void {
    for (let row = 0; row < height; row++) {
        image.set(texels.subarray(row * width * 4, (row + 1) * width * 4), ((y + row) * imageWidth + x) * 4);
    }
}

// ---- Levels

/** The levels around the base level whose sizes follow each other: what one GPU texture holds. */
export interface MipChain {
    /** The level of the largest image. */
    readonly first: number;
    readonly count: number;
    readonly width: number;
    readonly height: number;
}

function follows(larger: GLTextureImage, smaller: GLTextureImage | null | undefined): smaller is GLTextureImage {
    return !!smaller && larger.width + larger.height > 2
        && smaller.width === Math.max(1, larger.width >> 1) && smaller.height === Math.max(1, larger.height >> 1);
}

/** Null without an image at the base level. */
export function mipChainOf({ images, baseLevel }: GLTextureObject): MipChain | null {
    const base = images[baseLevel];
    if (!base) return null;
    let first = baseLevel, last = baseLevel;
    for (let larger = images[first - 1]; larger && follows(larger, images[first]); larger = images[first - 1]) first--;
    while (follows(images[last]!, images[last + 1])) last++;
    const { width, height } = images[first]!;
    return { first, count: last - first + 1, width, height };
}

export const sameChain = (a: MipChain, b: MipChain): boolean =>
    a.first === b.first && a.count === b.count && a.width === b.width && a.height === b.height;

/** The levels a sampler reads, counted from the first one of the chain; null when they are not all there. */
export function levelsInUse({ baseLevel, maxLevel, minFilter }: GLTextureParameters, chain: MipChain): { base: number; count: number } | null {
    const base = baseLevel - chain.first;
    if (baseLevel > maxLevel) return null;
    if (minFilter === GL_NEAREST || minFilter === GL_LINEAR) return { base, count: 1 };
    const size = Math.max(chain.width, chain.height) >> base;
    const count = Math.min(maxLevel - baseLevel, Math.floor(Math.log2(Math.max(1, size)))) + 1;
    return base + count > chain.count ? null : { base, count };
}