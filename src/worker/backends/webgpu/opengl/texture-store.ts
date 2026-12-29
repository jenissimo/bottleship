/**
 * The renderer's half of texture objects: GPU textures with the levels that fit each other, what a
 * draw binds of them, and their changes between the draws of a batch.
 */

import { EmulatorConfig } from "../../../core/emulator-config-manager";
import {
    GL_CLAMP, GL_CLAMP_TO_EDGE, GL_LINEAR, GL_LINEAR_MIPMAP_LINEAR, GL_LINEAR_MIPMAP_NEAREST, GL_NEAREST_MIPMAP_LINEAR,
} from "../../../modules/opengl32/constants";
import { baseInternalFormat, type BaseFormat } from "../../../modules/opengl32/texture";
import { isPatch, type GLTextureChanges, type GLTextureDefinition, type GLTexturePatch } from "../../../modules/opengl32/texture-changes";
import {
    keepTexels, levelsInUse, mipChainOf, parametersOf, sameChain, writeRectangle,
    type GLTextureImage, type GLTextureObject, type GLTextureParameters, type MipChain,
} from "../../../modules/opengl32/texture-object";
import { readTextureRegion } from "../shared/gpu-readback";

/** What a draw binds. */
export interface DrawTexture {
    readonly view: GPUTextureView;
    readonly sampler: GPUSampler;
    /** The components that its samples have. */
    readonly format: BaseFormat;
}

interface StoredTexture {
    readonly chain: MipChain;
    readonly texture: GPUTexture;
    /** The version of the image in each level of the GPU texture, 0 for none. */
    readonly versions: number[];
    readonly views: Map<number, GPUTextureView>;
    /** Earlier textures of the object, while they have images that the chain leaves out. */
    readonly spares: StoredTexture[];
    /** The version of the object that `bound` was made for. */
    seen: number;
    /** Null while the texture is not complete. */
    bound: DrawTexture | null;
}

/** The one that has this version of a level. */
function holderOf(stored: StoredTexture | null | undefined, level: number, version: number): StoredTexture | undefined {
    const has = ({ chain, versions }: StoredTexture): boolean => versions[level - chain.first] === version;
    return stored && has(stored) ? stored : stored?.spares.find(has);
}

/** Where commands between the draws go; ends the pass. */
type OpenEncoder = () => GPUCommandEncoder;

const patchPitch = (width: number): number => Math.ceil(width * 4 / 256) * 256;
const patchBytes = ({ width, height }: GLTexturePatch): number => patchPitch(width) * height;
const LEAST_PATCH_ROOM = 1 << 16;
/** Batches without a rectangle until its buffer goes. */
const PATCH_ROOM_KEPT = 240;

export class TextureStore {
    /** An image had to be drawn that this renderer does not have. */
    lost = false;
    private readonly stored = new Map<number, StoredTexture>();
    private readonly samplers = new Map<string, GPUSampler>();
    /** Alive until the batch that still draws with them is submitted. */
    private readonly replaced: GPUTexture[] = [];
    private objects: ReadonlyMap<number, GLTextureObject> = new Map();
    /** What the changes made of the objects so far, null for a deleted one. */
    private readonly changed = new Map<number, GLTextureObject | null>();
    private quality = "";

    private patchBuffer: GPUBuffer | null = null;
    private patchStaging = new Uint8Array(0);
    private patchOffset = 0;
    private batchesWithoutPatch = 0;

    /** `ownsTexels`: the objects are not the guest's own, so texels can go once the GPU has them. */
    constructor(readonly device: GPUDevice, private readonly ownsTexels: boolean, private readonly onReplaced: () => void) {}

    /** The objects as they are after the batch; its changes know what they were before. */
    begin(objects: ReadonlyMap<number, GLTextureObject>, { bases, list }: Pick<GLTextureChanges, "bases" | "list">): void {
        let gone = this.replaced.length > 0;
        for (const texture of this.replaced.splice(0)) texture.destroy();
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
            if (stored) for (let at = 0; at < stored.chain.count; at++) this.settle(stored, at, object.images[stored.chain.first + at]);
        }
    }

    texture(id: number): DrawTexture | null {
        const object = this.objectOf(id);
        if (!object) return null;
        const known = this.stored.get(id);
        return (known?.seen === object.version ? known : this.update(object))?.bound ?? null;
    }

    apply(change: GLTextureDefinition | GLTexturePatch, open: OpenEncoder): void {
        if (isPatch(change)) this.patch(change, open);
        else this.redefine(change, open);
    }

    /** The view of a level that the next commands of `open` write to, `whole` when nothing of it stays. Null when the level has no
     *  place on the GPU, because no image is there at the base level. */
    target(id: number, level: number, whole: boolean, open: OpenEncoder): GPUTextureView | null {
        const object = this.objectOf(id), stored = object && this.update(object, open, whole ? level : -1);
        const image = object?.images[level], at = stored ? level - stored.chain.first : -1;
        if (!stored || !image || at < 0 || at >= stored.chain.count) {
            this.lost ||= !!image;
            return null;
        }
        stored.versions[at] = image.version;
        image.data = null;
        return this.view(stored, at, 1);
    }

    /** The image at the base level, whether the texture is complete or not. */
    baseImage(object: GLTextureObject): { view: GPUTextureView; width: number; height: number } | null {
        const stored = this.update(object), image = object.images[object.baseLevel];
        return stored && image ? { view: this.view(stored, object.baseLevel - stored.chain.first, 1), width: image.width, height: image.height } : null;
    }

    async read(id: number, level: number): Promise<Uint8Array | null> {
        const image = this.objectOf(id)?.images[level], holder = image && holderOf(this.stored.get(id), level, image.version);
        if (!holder) return null;
        const { width, height } = image, mipLevel = level - holder.chain.first;
        let texels: Uint8Array | null = null;
        await readTextureRegion(this.device, {
            owner: this, texture: holder.texture, region: { x: 0, y: 0, width, height }, mipLevel,
            stillCurrent: () => holderOf(this.stored.get(id), level, image.version) === holder,
        }, (rows, stride, rowBytes) => {
            texels = new Uint8Array(rowBytes * height);
            for (let y = 0; y < height; y++) texels.set(rows.subarray(y * stride, y * stride + rowBytes), y * rowBytes);
            return true;
        });
        return texels;
    }

    destroy(): void {
        for (const stored of this.stored.values()) for (const { texture } of [stored, ...stored.spares]) texture.destroy();
        for (const texture of this.replaced.splice(0)) texture.destroy();
        this.stored.clear();
        this.patchBuffer?.destroy();
        this.patchBuffer = null;
    }

    private objectOf(id: number): GLTextureObject | null {
        const changed = this.changed.get(id);
        return changed === undefined ? this.objects.get(id) ?? null : changed;
    }

    /** Brings the GPU texture up to date. The level `made` is about to be written by commands. */
    private update(object: GLTextureObject, open?: OpenEncoder, made = -1, fresh = false): StoredTexture | null {
        const chain = mipChainOf(object), old = this.stored.get(object.id);
        if (!chain) {
            if (old) { old.seen = object.version; old.bound = null; }
            return null;
        }
        const stored = old && !fresh && sameChain(old.chain, chain) ? old : this.rebuild(object, chain, old, open);
        for (let at = 0; at < chain.count; at++) {
            const image = object.images[chain.first + at]!;
            if (chain.first + at === made) continue;
            if (this.settle(stored, at, image)) continue;
            if (!image.data) { this.lost = true; continue; }
            this.device.queue.writeTexture({ texture: stored.texture, mipLevel: at }, image.data as Uint8Array<ArrayBuffer>,
                { bytesPerRow: image.width * 4 }, { width: image.width, height: image.height });
            stored.versions[at] = image.version;
            this.settle(stored, at, image);
        }
        const levels = levelsInUse(object, chain);
        stored.seen = object.version;
        stored.bound = levels && {
            view: this.view(stored, levels.base, levels.count), sampler: this.sampler(object),
            format: baseInternalFormat(object.images[object.baseLevel]!.internalFormat),
        };
        return stored;
    }

    /** Whether the GPU has the image, whose texels are then not needed any more. */
    private settle({ versions }: StoredTexture, at: number, image: GLTextureImage | null | undefined): boolean {
        if (image?.version !== versions[at]) return false;
        image.dirty = false;
        if (this.ownsTexels) image.data = null;
        return true;
    }

    /** A GPU texture of another shape, with the levels of the old one that did not change. */
    private rebuild({ id, images }: GLTextureObject, chain: MipChain, old: StoredTexture | undefined, open?: OpenEncoder): StoredTexture {
        const { device } = this;
        const texture = device.createTexture({
            size: { width: chain.width, height: chain.height }, mipLevelCount: chain.count, format: "rgba8unorm",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        });
        const stored: StoredTexture = { chain, texture, versions: new Array<number>(chain.count).fill(0), views: new Map(), spares: [], seen: 0, bound: null };
        this.stored.set(id, stored);
        if (!old) return stored;
        // Before the first change of the batch the copies can run ahead of it.
        let encoder: GPUCommandEncoder | null = null;
        for (const [level, image] of images.entries()) {
            const at = level - chain.first, holder = image && holderOf(old, level, image.version);
            if (!holder) continue;
            if (at < 0 || at >= chain.count) {
                if (!stored.spares.includes(holder)) stored.spares.push(holder);
                continue;
            }
            encoder ??= open ? open() : device.createCommandEncoder();
            encoder.copyTextureToTexture({ texture: holder.texture, mipLevel: level - holder.chain.first }, { texture, mipLevel: at }, image);
            stored.versions[at] = image.version;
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
            if (this.stored.has(id)) this.update(object, open, -1, true);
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
        const { id, level, x, y, width, height, version, texels } = patch, offset = this.patchOffset;
        this.patchOffset += patchBytes(patch);
        const object = this.objectOf(id), image = object?.images[level];
        if (!object || !image) return;
        this.update(object, open);
        const stored = this.stored.get(id), holder = holderOf(stored, level, image.version);
        const data = image.data;
        const images = object.images.slice();
        if (holder) {
            open().copyBufferToTexture({ buffer: this.patchBuffer!, offset, bytesPerRow: patchPitch(width) },
                { texture: holder.texture, mipLevel: level - holder.chain.first, origin: { x, y } }, { width, height });
            holder.versions[level - holder.chain.first] = stored!.seen = version;
            images[level] = { ...image, data: null, version };
        } else if (data) {
            writeRectangle(data, image.width, x, y, width, height, texels);
            images[level] = { ...image, version };
        } else this.lost = true;
        this.changed.set(id, { ...object, images, version });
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
        for (const { width, height, texels } of patches) {
            const row = width * 4, pitch = patchPitch(width);
            for (let y = 0; y < height; y++, to += pitch) this.patchStaging.set(texels.subarray(y * row, (y + 1) * row), to);
        }
        this.device.queue.writeBuffer(this.patchBuffer!, 0, this.patchStaging, 0, size);
    }

    private view({ views, texture }: StoredTexture, baseMipLevel: number, mipLevelCount: number): GPUTextureView {
        const name = baseMipLevel * 32 + mipLevelCount;
        let view = views.get(name);
        if (!view) views.set(name, view = texture.createView({ baseMipLevel, mipLevelCount }));
        return view;
    }

    private sampler({ wrapS, wrapT, minFilter, magFilter, maxAnisotropy, minLod, maxLod }: GLTextureParameters): GPUSampler {
        let min = filterOf(minFilter), mag = filterOf(magFilter), mipmap: GPUFilterMode =
            minFilter === GL_NEAREST_MIPMAP_LINEAR || minFilter === GL_LINEAR_MIPMAP_LINEAR ? "linear" : "nearest";
        // Quality settings, by the policy of the DirectDraw sampler: point sampling stays as it is, and
        // anisotropy needs linear filters.
        const { anisotropy, forceTrilinear } = EmulatorConfig.getInstance().quality;
        const point = min === "nearest" || mag === "nearest";
        const samples = point ? 1 : Math.min(16, Math.max(1, anisotropy, Math.floor(maxAnisotropy)));
        if (forceTrilinear && !point) mipmap = "linear";
        if (samples > 1) min = mag = mipmap = "linear";
        const lodMinClamp = Math.max(0, minLod), lodMaxClamp = Math.max(lodMinClamp, maxLod);
        const description: GPUSamplerDescriptor = {
            addressModeU: addressOf(wrapS), addressModeV: addressOf(wrapT), minFilter: min, magFilter: mag, mipmapFilter: mipmap,
            maxAnisotropy: samples, lodMinClamp, lodMaxClamp,
        };
        const name = Object.values(description).join("|");
        let sampler = this.samplers.get(name);
        if (!sampler) this.samplers.set(name, sampler = this.device.createSampler(description));
        return sampler;
    }
}

const filterOf = (name: number): GPUFilterMode =>
    name === GL_LINEAR || name === GL_LINEAR_MIPMAP_NEAREST || name === GL_LINEAR_MIPMAP_LINEAR ? "linear" : "nearest";
const addressOf = (name: number): GPUAddressMode => name === GL_CLAMP || name === GL_CLAMP_TO_EDGE ? "clamp-to-edge" : "repeat";