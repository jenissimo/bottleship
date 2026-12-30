/**
 * The renderer's half of texture objects: GPU textures with the levels that fit each other, what a
 * draw binds of them, and their changes between the draws of a batch.
 */

import { EmulatorConfig } from "../../../core/emulator-config-manager";
import {
    GL_LINEAR, GL_LINEAR_MIPMAP_LINEAR, GL_LINEAR_MIPMAP_NEAREST, GL_MIRRORED_REPEAT, GL_NEAREST_MIPMAP_LINEAR, GL_REPEAT,
} from "../../../modules/opengl32/constants";
import { depthStencilOf, STENCIL } from "../../../modules/opengl32/depth-pixels";
import { internalFormatHasAlpha, sampledFormat, writeBorder, type BaseFormat } from "../../../modules/opengl32/texture";
import { isPatch, type GLTextureChanges, type GLTextureDefinition, type GLTexturePatch } from "../../../modules/opengl32/texture-changes";
import {
    isRendererOnly, keepTexels, levelsInUse, mipChainOf, parametersOf, placeInChain, sameChain, samplingFlags,
    type GLTextureImage, type GLTextureObject, type GLTextureParameters, type MipChain,
} from "../../../modules/opengl32/texture-object";
import { copySize, DEPTH_LAYOUT, isBlocks, rowBytes, rowCount, unpackTexels, writeBox, type TexelLayout } from "../../../modules/opengl32/texel-layout";
import { readTextureRegion } from "../shared/gpu-readback";
import { mapCompareFunc } from "./gl-state-map";
import { OpenGLDepthTexels } from "./opengl-depth-texels";
import type { ReadbackRect } from "./opengl-readback";

/** What a draw binds. */
export interface DrawTexture {
    readonly view: GPUTextureView;
    readonly sampler: GPUSampler;
    /** The sampler for comparisons, null for a texture without depth values. */
    readonly compare: GPUSampler | null;
    /** The components that its samples have. */
    readonly format: BaseFormat;
    /** samplingFlags of the object. */
    readonly flags: number;
    /** The colour behind its edges, if the flags ask for one. */
    readonly border: Float32Array;
    readonly lodBias: number;
    /** The images that samples come from: the first, and the one behind the last. */
    readonly from: number;
    readonly to: number;
}

/** An image as commands between the draws use it. */
export interface StoredImage {
    readonly texture: GPUTexture;
    readonly mipLevel: number;
    readonly side: number;
    /** Of this image alone. */
    readonly view: GPUTextureView;
    readonly width: number;
    readonly height: number;
    /** Slices of a volume, 0 for a flat image. A pass into one of them names it. */
    readonly depth: number;
    readonly samples: number;
}

interface StoredTexture {
    readonly chain: MipChain;
    readonly texture: GPUTexture;
    /** The version of the image in each place of the GPU texture, 0 for none. */
    readonly versions: number[];
    readonly views: Map<number, GPUTextureView>;
    /** Earlier textures of the object, while they have images that the chain leaves out. */
    readonly spares: StoredTexture[];
    /** The version of the object that `bound` was made for. */
    seen: number;
    /** Null while the texture is not complete. */
    bound: DrawTexture | null;
}

/** The one that has this version of an image. */
function holderOf(stored: StoredTexture | null | undefined, index: number, version: number): StoredTexture | undefined {
    const has = ({ chain, versions }: StoredTexture): boolean => versions[index - chain.first * chain.sides] === version;
    return stored && has(stored) ? stored : stored?.spares.find(has);
}

/** An image in the GPU texture. */
const placeOf = ({ chain: { first, sides }, texture }: StoredTexture, index: number, x = 0, y = 0, z = 0): GPUTexelCopyTextureInfo =>
    ({ texture, mipLevel: Math.floor(index / sides) - first, origin: { x, y, z: index % sides + z } });

/** Where commands between the draws go; ends the pass. */
type OpenEncoder = () => GPUCommandEncoder;

/** Copies from a buffer want rows of this length. */
const patchPitch = (layout: TexelLayout, width: number): number => Math.ceil(rowBytes(layout, width) / 256) * 256;
/** Depth values cannot go through a buffer. */
const patchBytes = ({ layout, width, height, depth }: Pick<GLTexturePatch, "layout" | "width" | "height" | "depth">): number =>
    layout === DEPTH_LAYOUT ? 0 : patchPitch(layout, width) * rowCount(layout, height) * depth;
function writePatch({ layout, width, texels }: Pick<GLTexturePatch, "layout" | "width" | "texels">, to: Uint8Array, start: number): void {
    const row = rowBytes(layout, width), pitch = patchPitch(layout, width);
    for (let from = 0; from < texels.length; from += row, start += pitch) to.set(texels.subarray(from, from + row), start);
}
const LEAST_PATCH_ROOM = 1 << 16;
/** Batches without a rectangle until its buffer goes. */
const PATCH_ROOM_KEPT = 240;

export class TextureStore {
    /** An image had to be drawn that this renderer does not have. */
    lost = false;
    private readonly stored = new Map<number, StoredTexture>();
    private readonly samplers = new Map<string, GPUSampler>();
    /** Alive until the batch that still draws with them is submitted. */
    private readonly replaced: { destroy(): void }[] = [];
    private objects: ReadonlyMap<number, GLTextureObject> = new Map();
    /** What the changes made of the objects so far, null for a deleted one. */
    private readonly changed = new Map<number, GLTextureObject | null>();
    private quality = "";
    private texelsOfDepth: OpenGLDepthTexels | null = null;

    private patchBuffer: GPUBuffer | null = null;
    private patchStaging = new Uint8Array(0);
    private patchOffset = 0;
    private batchesWithoutPatch = 0;

    /** `takesBlocks`: the device has the formats of S3TC. `ownsTexels`: the objects are not the guest's own, so texels can go once the GPU has them. */
    constructor(readonly device: GPUDevice, private readonly takesBlocks: boolean, private readonly ownsTexels: boolean, private readonly onReplaced: () => void) {}

    /** The objects as they are after the batch; its changes know what they were before. */
    begin(objects: ReadonlyMap<number, GLTextureObject>, { bases, list }: Pick<GLTextureChanges, "bases" | "list">): void {
        let gone = this.replaced.length > 0;
        for (const resource of this.replaced.splice(0)) resource.destroy();
        this.objects = objects;
        this.changed.clear();
        this.lost = false;
        for (const [id, base] of bases) this.changed.set(id, keepTexels(base, objects.get(id)));
        for (const [id, stored] of this.stored) {
            if (objects.has(id) || bases.has(id)) continue;
            for (const { texture } of [stored, ...stored.spares]) texture.destroy();
            this.stored.delete(id);
            gone = true;
        }
        if (gone) this.onReplaced();
        const { anisotropy, forceTrilinear } = EmulatorConfig.getInstance().quality, quality = `${anisotropy}|${forceTrilinear}`;
        if (quality !== this.quality) {
            this.quality = quality;
            for (const stored of this.stored.values()) stored.seen = 0;
        }
        this.uploadPatches(list.filter(isPatch));
    }

    /** After the last change of the batch: the objects of the front show nothing that only the list had. */
    end(): void {
        if (!this.ownsTexels) return;
        for (const [id, changed] of this.changed) {
            const object = this.objects.get(id), stored = this.stored.get(id);
            if (!object || !changed) continue;
            keepTexels(object, changed);
            if (stored) for (const [index, image] of object.images.entries()) this.settle(stored, index, image);
        }
    }

    texture(id: number): DrawTexture | null {
        const object = this.objectOf(id);
        if (!object) return null;
        const known = this.stored.get(id), stored = known?.seen === object.version ? known : this.update(object);
        this.lost ||= stored?.seen === 0;
        return stored?.bound ?? null;
    }

    apply(change: GLTextureDefinition | GLTexturePatch, open: OpenEncoder): void {
        if (isPatch(change)) this.patch(change, open);
        else this.redefine(change, open);
    }

    /** An image that the next commands of `open` write to, `whole` when nothing of it stays. Null when the image has no
     *  place on the GPU, because none is there at the base level. */
    target(id: number, index: number, whole: boolean, open: OpenEncoder): StoredImage | null {
        return this.targets(id, [index], whole, open)?.[0] ?? null;
    }

    /** The same for several images. */
    targets(id: number, indexes: readonly number[], whole: boolean, open: OpenEncoder): StoredImage[] | null {
        const place = this.locate(id, indexes, open, whole);
        if (!place) return null;
        const { stored, images } = place;
        return indexes.map((index, k) => {
            const image = images[k];
            stored.versions[index - stored.chain.first * stored.chain.sides] = image.version;
            image.data = null;
            return this.imageAt(stored, index, image);
        });
    }

    /** An image as the commands before the next ones of `open` leave it. */
    source(id: number, index: number, open: OpenEncoder): StoredImage | null {
        const place = this.locate(id, [index], open, false);
        return place && this.imageAt(place.stored, index, place.images[0]);
    }

    private imageAt(stored: StoredTexture, index: number, { width, height, depth, samples }: GLTextureImage): StoredImage {
        const { first, sides, depth: slices } = stored.chain, mipLevel = Math.floor(index / sides) - first, side = index % sides;
        return { texture: stored.texture, mipLevel, side, view: this.view(stored, mipLevel, 1, side), width, height, depth: slices && depth, samples };
    }

    /** `made` when commands are about to write all of these images. */
    private locate(id: number, indexes: readonly number[], open: OpenEncoder, made: boolean): { stored: StoredTexture; images: GLTextureImage[] } | null {
        const object = this.objectOf(id), stored = object && this.update(object, open, made ? indexes : []), images: GLTextureImage[] = [];
        for (const index of indexes) {
            const image = object?.images[index], at = stored ? placeInChain(stored.chain, index, image) : -1;
            const isHere = at >= 0 && (made || stored!.versions[at] === image!.version);
            this.lost ||= !!image && !isHere;
            if (!image || at < 0) return null;
            images.push(image);
        }
        return stored && { stored, images };
    }

    /** The texels of an image, or of a part of it. Null for samples, and for blocks as well: nothing here ever writes those, so the front has them. */
    async read(id: number, index: number, part?: ReadbackRect): Promise<Uint8Array | null> {
        const image = this.objectOf(id)?.images[index], holder = image && holderOf(this.stored.get(id), index, image.version);
        if (!holder || isBlocks(holder.chain.layout) || image.samples) return null;
        const region = part ?? { x: 0, y: 0, width: image.width, height: image.height }, { x, y, height } = region, stored = this.imageAt(holder, index, image);
        const { texture, mipLevel, side: layer } = stored, convert = holder.chain.layout === DEPTH_LAYOUT ? this.depthTexels.reading(stored, [x + 0.5, y + 0.5], [1, 1]) : undefined;
        const slices: Uint8Array[] = [];
        for (let slice = 0; slice < image.depth; slice++) {
            await readTextureRegion(this.device, {
                owner: this, texture, region, mipLevel, layer: layer + slice, convert, stillCurrent: () => holderOf(this.stored.get(id), index, image.version) === holder,
            }, (rows, stride, rowBytes) => {
                const texels = new Uint8Array(rowBytes * height);
                for (let row = 0; row < height; row++) texels.set(rows.subarray(row * stride, row * stride + rowBytes), row * rowBytes);
                slices.push(texels);
                return true;
            });
        }
        if (slices.length !== image.depth) return null;
        if (slices.length === 1) return slices[0];
        const texels = new Uint8Array(slices[0].length * slices.length);
        slices.forEach((texelsOfSlice, slice) => texels.set(texelsOfSlice, slice * slices[0].length));
        return texels;
    }

    get depthTexels(): OpenGLDepthTexels {
        return this.texelsOfDepth ??= new OpenGLDepthTexels(this.device);
    }

    destroy(): void {
        this.texelsOfDepth?.destroy();
        for (const stored of this.stored.values()) for (const { texture } of [stored, ...stored.spares]) texture.destroy();
        for (const resource of this.replaced.splice(0)) resource.destroy();
        this.stored.clear();
        this.patchBuffer?.destroy();
        this.patchBuffer = null;
    }

    private objectOf(id: number): GLTextureObject | null {
        const changed = this.changed.get(id);
        return changed === undefined ? this.objects.get(id) ?? null : changed;
    }

    /** Brings the GPU texture up to date, or a `fresh` one. Commands are about to write the images `made`. While others are missing, `seen` stays 0: the next command can be the one that makes them. */
    private update(object: GLTextureObject, open?: OpenEncoder, made: readonly number[] = [], fresh = false): StoredTexture | null {
        const chain = mipChainOf(object, this.takesBlocks), old = this.stored.get(object.id);
        if (!chain) {
            if (old) { old.seen = object.version; old.bound = null; }
            return null;
        }
        const stored = old && !fresh && sameChain(old.chain, chain) ? old : this.rebuild(object, chain, old, open);
        let incomplete = false;
        for (const [index, image] of object.images.entries()) {
            const at = placeInChain(chain, index, image);
            if (!image || at < 0 || made.includes(index) || this.settle(stored, index, image)) continue;
            if (image.data) this.upload(stored, index, image, image.data, open);
            else if (isRendererOnly(image)) this.clear(stored, index, image, open);
            else {
                incomplete = true;
                continue;
            }
            stored.versions[at] = image.version;
            this.settle(stored, index, image);
        }
        const levels = levelsInUse(object, chain);
        stored.seen = incomplete ? 0 : object.version;
        const border = new Float32Array(4), hasDepth = chain.layout === DEPTH_LAYOUT;
        if (levels) writeBorder(object, border, 0);
        stored.bound = levels && {
            view: this.view(stored, levels.base, levels.count),
            sampler: this.sampler(object, hasDepth), compare: hasDepth ? this.sampler(object, false, mapCompareFunc(object.compareFunc)) : null,
            format: sampledFormat(object), flags: samplingFlags(object),
            border, lodBias: object.lodBias,
            from: (chain.first + levels.base) * chain.sides, to: (chain.first + levels.base + levels.count) * chain.sides,
        };
        return stored;
    }

    /** What a new image has when no texels come for it: black, or the farthest depth. */
    private clear(stored: StoredTexture, index: number, image: GLTextureImage, open?: OpenEncoder): void {
        const encoder = open ? open() : this.device.createCommandEncoder(), { view } = this.imageAt(stored, index, image);
        encoder.beginRenderPass(image.layout === DEPTH_LAYOUT ? {
            colorAttachments: [],
            depthStencilAttachment: {
                view, depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 1, stencilLoadOp: "clear", stencilStoreOp: "store", stencilClearValue: 0,
            },
        } : { colorAttachments: [{ view, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: internalFormatHasAlpha(image.internalFormat) ? 0 : 1 } }] }).end();
        if (!open) this.device.queue.submit([encoder.finish()]);
    }

    private upload(stored: StoredTexture, index: number, image: GLTextureImage, data: Uint8Array, open?: OpenEncoder): void {
        const { layout, width, height, depth, internalFormat } = image, { layout: wanted } = stored.chain;
        if (layout === DEPTH_LAYOUT) {
            this.writeDepth(stored, index, image, data, 0, 0, width, height, open);
            return;
        }
        const texels = layout === wanted ? data : unpackTexels(data, width, height, internalFormat);
        this.device.queue.writeTexture(placeOf(stored, index), texels as Uint8Array<ArrayBuffer>, { bytesPerRow: rowBytes(wanted, width), rowsPerImage: rowCount(wanted, height) },
            { ...copySize(wanted, width, height), depthOrArrayLayers: depth });
    }

    private writeDepth(stored: StoredTexture, index: number, image: GLTextureImage, values: Uint8Array, x: number, y: number, width: number, height: number, open?: OpenEncoder): void {
        const encoder = open ? open() : this.device.createCommandEncoder(), hasStencil = (depthStencilOf(image.internalFormat) & STENCIL) !== 0;
        this.replaced.push(this.depthTexels.write(encoder, this.imageAt(stored, index, image), values, hasStencil, x, y, width, height));
        if (!open) this.device.queue.submit([encoder.finish()]);
    }

    /** Whether the GPU has the image. Its texels are then not needed any more, unless the GPU has them in another layout. */
    private settle({ chain, versions }: StoredTexture, index: number, image: GLTextureImage | null | undefined): boolean {
        if (!image || image.version !== versions[index - chain.first * chain.sides]) return false;
        image.dirty = false;
        if (this.ownsTexels && image.layout === chain.layout) image.data = null;
        return true;
    }

    /** A GPU texture of another shape, with the images of the old one that did not change. */
    private rebuild({ id, images }: GLTextureObject, chain: MipChain, old: StoredTexture | undefined, open?: OpenEncoder): StoredTexture {
        const { device } = this, { layout, width, height, depth, count, sides, samples } = chain;
        const texture = device.createTexture({
            size: { width, height, depthOrArrayLayers: depth || sides }, dimension: depth ? "3d" : "2d", mipLevelCount: count, format: layout, sampleCount: samples || 1,
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | (isBlocks(layout) ? 0 : GPUTextureUsage.RENDER_ATTACHMENT),
        });
        const stored: StoredTexture = { chain, texture, versions: new Array<number>(count * sides).fill(0), views: new Map(), spares: [], seen: 0, bound: null };
        this.stored.set(id, stored);
        if (!old) return stored;
        // Before the first change of the batch the copies can run ahead of it.
        let encoder: GPUCommandEncoder | null = null;
        for (const [index, image] of images.entries()) {
            const at = placeInChain(chain, index, image), holder = image && holderOf(old, index, image.version);
            if (!holder) continue;
            if (at < 0) {
                if (!stored.spares.includes(holder)) stored.spares.push(holder);
            } else if (holder.chain.layout === layout) {
                encoder ??= open ? open() : device.createCommandEncoder();
                encoder.copyTextureToTexture(placeOf(holder, index), placeOf(stored, index), { ...copySize(layout, image.width, image.height), depthOrArrayLayers: image.depth });
                stored.versions[at] = image.version;
            }
        }
        if (encoder && !open) device.queue.submit([encoder.finish()]);
        this.retire([old, ...old.spares].filter(earlier => !stored.spares.includes(earlier)));
        return stored;
    }

    private retire(textures: readonly StoredTexture[]): void {
        for (const { texture } of textures) this.replaced.push(texture);
    }

    /** Draws before this one keep the texture they were recorded with. */
    private redefine({ id, object, image }: GLTextureDefinition, open: OpenEncoder): void {
        const current = this.objectOf(id);
        if (object && image) {
            this.changed.set(id, keepTexels(object, current));
            if (this.stored.has(id)) this.update(object, open, [], true);
        } else if (object) {
            const changed = current ? { ...current, ...parametersOf(object), version: object.version } : object;
            this.changed.set(id, changed);
            // Another base level can need levels from a spare texture, with what the batch has written into it so far.
            if (this.stored.has(id)) this.update(changed, open);
        } else {
            this.changed.set(id, null);
            const stored = this.stored.get(id);
            if (stored) this.retire([stored, ...stored.spares]);
            this.stored.delete(id);
        }
    }

    private patch(patch: GLTexturePatch, open: OpenEncoder): void {
        const { id, index, layout, x, y, z, width, height, depth, version, texels } = patch, offset = this.patchOffset;
        this.patchOffset += patchBytes(patch);
        const object = this.objectOf(id), image = object?.images[index];
        if (!object || !image) return;
        this.update(object, open);
        const stored = this.stored.get(id), holder = holderOf(stored, index, image.version);
        const images = object.images.slice();
        images[index] = { ...image, version };
        if (holder) {
            const { layout: wanted } = holder.chain, { width: across, height: down } = copySize(wanted, width, height);
            if (layout === DEPTH_LAYOUT) this.writeDepth(holder, index, image, texels, x, y, width, height, open);
            else {
                const source = wanted === layout ? { buffer: this.patchBuffer!, offset } : { buffer: this.unpacked(patch, image.internalFormat) };
                open().copyBufferToTexture(
                    { ...source, bytesPerRow: patchPitch(wanted, width), rowsPerImage: rowCount(wanted, height) }, placeOf(holder, index, x, y, z), { width: across, height: down, depthOrArrayLayers: depth },
                );
            }
            holder.versions[index - holder.chain.first * holder.chain.sides] = version;
            // Not while other images are missing.
            if (stored!.seen) stored!.seen = version;
        }
        if (holder?.chain.layout === layout) images[index]!.data = null;
        else if (image.data) writeBox(layout, image.data, image, x, y, z, width, height, depth, texels);
        else this.lost ||= !holder;
        this.changed.set(id, { ...object, images, version });
    }

    /** A buffer with a rectangle of blocks as RGBA8. */
    private unpacked({ width, height, texels }: GLTexturePatch, internalFormat: number): GPUBuffer {
        const patch = { layout: "rgba8unorm", width, height, depth: 1, texels: unpackTexels(texels, width, height, internalFormat) } as const;
        const rows = new Uint8Array(patchBytes(patch));
        writePatch(patch, rows, 0);
        const buffer = this.device.createBuffer({ label: "OpenGL rectangle", size: rows.length, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
        this.device.queue.writeBuffer(buffer, 0, rows);
        this.replaced.push(buffer);
        return buffer;
    }

    /** The texels go into one buffer, because a copy out of it keeps its place between the draws. */
    private uploadPatches(patches: readonly GLTexturePatch[]): void {
        this.patchOffset = 0;
        const size = patches.reduce((sum, patch) => sum + patchBytes(patch), 0), room = this.patchBuffer?.size ?? 0;
        if (size) this.batchesWithoutPatch = 0;
        else if (!room || ++this.batchesWithoutPatch < PATCH_ROOM_KEPT) return;
        const needed = size && 2 ** Math.ceil(Math.log2(Math.max(LEAST_PATCH_ROOM, size)));
        if (room < needed || room > needed * 4 || !needed) {
            this.patchBuffer?.destroy();
            this.patchBuffer = needed ? this.device.createBuffer({
                label: "OpenGL rectangles", size: needed, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
            }) : null;
            this.patchStaging = new Uint8Array(needed);
        }
        if (!size) return;
        let to = 0;
        for (const patch of patches) {
            if (patch.layout !== DEPTH_LAYOUT) writePatch(patch, this.patchStaging, to);
            to += patchBytes(patch);
        }
        this.device.queue.writeBuffer(this.patchBuffer!, 0, this.patchStaging, 0, size);
    }

    /** All sides for a draw, or one to write to. */
    private view({ chain: { sides, depth, layout }, views, texture }: StoredTexture, baseMipLevel: number, mipLevelCount: number, side = -1): GPUTextureView {
        const name = ((side + 1) * 32 + baseMipLevel) * 32 + mipLevelCount;
        let view = views.get(name);
        if (!view) {
            const cube = sides > 1 && side < 0;
            views.set(name, view = texture.createView({
                dimension: depth ? "3d" : cube ? "cube" : "2d", baseMipLevel, mipLevelCount, baseArrayLayer: Math.max(0, side), arrayLayerCount: cube ? sides : 1,
                aspect: layout === DEPTH_LAYOUT && side < 0 ? "depth-only" : "all",
            }));
        }
        return view;
    }

    /** The GPU filters depth values only for a sampler with `compare`; another one has to be `nearest` for them. */
    private sampler({ wrapS, wrapT, wrapR, minFilter, magFilter, maxAnisotropy, minLod, maxLod }: GLTextureParameters, nearest: boolean, compare?: GPUCompareFunction): GPUSampler {
        let min: GPUFilterMode = nearest ? "nearest" : filterOf(minFilter), mag: GPUFilterMode = nearest ? "nearest" : filterOf(magFilter), mipmap: GPUFilterMode =
            !nearest && (minFilter === GL_NEAREST_MIPMAP_LINEAR || minFilter === GL_LINEAR_MIPMAP_LINEAR) ? "linear" : "nearest";
        // Quality settings, by the policy of the DirectDraw sampler: point sampling stays as it is, and
        // anisotropy needs linear filters.
        const { anisotropy, forceTrilinear } = EmulatorConfig.getInstance().quality;
        const point = min === "nearest" || mag === "nearest" || compare !== undefined;
        const samples = point ? 1 : Math.min(16, Math.max(1, anisotropy, Math.floor(maxAnisotropy)));
        if (forceTrilinear && !point) mipmap = "linear";
        if (samples > 1) min = mag = mipmap = "linear";
        const lodMinClamp = Math.max(0, minLod), lodMaxClamp = Math.max(lodMinClamp, maxLod);
        const description: GPUSamplerDescriptor = {
            addressModeU: addressOf(wrapS), addressModeV: addressOf(wrapT), addressModeW: addressOf(wrapR), minFilter: min, magFilter: mag, mipmapFilter: mipmap,
            maxAnisotropy: samples, lodMinClamp, lodMaxClamp, ...(compare && { compare }),
        };
        const name = Object.values(description).join("|");
        let sampler = this.samplers.get(name);
        if (!sampler) this.samplers.set(name, sampler = this.device.createSampler(description));
        return sampler;
    }
}

const filterOf = (name: number): GPUFilterMode =>
    name === GL_LINEAR || name === GL_LINEAR_MIPMAP_NEAREST || name === GL_LINEAR_MIPMAP_LINEAR ? "linear" : "nearest";
/** The shader mixes the border in. */
const addressOf = (name: number): GPUAddressMode => name === GL_REPEAT ? "repeat" : name === GL_MIRRORED_REPEAT ? "mirror-repeat" : "clamp-to-edge";