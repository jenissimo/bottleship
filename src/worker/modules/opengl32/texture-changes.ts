/**
 * What happens to texture objects between the draws of a batch.
 *
 * The renderer draws a batch after the guest has recorded all of it, and a texture object keeps only
 * its newest images. A change of a texture that the batch has already used is therefore kept here,
 * with its place in the command stream. Before the first use only a rectangle of an image that the
 * renderer already has needs an entry, so that it travels alone.
 */

import {
    CI_BLIT_COLOR_ID, CI_BLIT_DEPTH_ID, CI_COPY_TEX_FLAGS, CI_COPY_TEX_ID, CI_COPY_TEX_SOURCE_ID, CI_PROGRAM_TEXTURE_COUNT, CI_PROGRAM_TEXTURES, CI_TARGET_DEPTH_ID, CI_TARGET_OUTPUT_COUNT,
    CI_MIPMAPS_ID, CI_TARGET_OUTPUTS, CI_TARGET_WIDTH, CI_TEX_ID0, CI_TEX_ID1, CI_TYPE, CMD_I32, COPY_FROM_IMAGE, GLDrawCommandType,
    type GLCommandStream,
} from "./context";
import type { GLFrameData } from "./frame-data";
import { isBlocks, unpackTexels, writeBox, type TexelLayout } from "./texel-layout";
import { nextTextureVersion, snapshotTexture, type GLTextureImage, type GLTextureObject } from "./texture-object";

/** The object from here on, null once it is deleted. Without `image` only its parameters are new. */
export type GLTextureDefinition = { at: number; id: number; object: GLTextureObject | null; image: boolean };
/** New texels of a rectangle, in the layout of the image. In a volume it goes through several slices. */
export type GLTexturePatch = {
    at: number; id: number; index: number; layout: TexelLayout; x: number; y: number; z: number; width: number; height: number; depth: number; texels: Uint8Array; version: number;
};
export type GLTextureChange = GLTextureDefinition | GLTexturePatch;

export const isPatch = (change: GLTextureChange): change is GLTexturePatch => "texels" in change;

export class GLTextureChanges {
    readonly list: GLTextureChange[] = [];
    /** Every texture of the list as it was before its first entry; see snapshotTexture. */
    readonly bases = new Map<number, GLTextureObject>();
    private readonly last = new Map<number, GLTextureChange>();
    /** Texels that `bases` or an entry shows to a draw. */
    private readonly shown = new Set<Uint8Array>();
    /** The newest command that uses a texture, for the first `indexed` commands. */
    private readonly lastUse = new Map<number, number>();
    private indexed = 0;
    /** The TARGET record in effect there, -1 for the window. */
    private target = -1;
    /** Where draws with programs name their textures. */
    frame: Pick<GLFrameData, "links"> | null = null;

    constructor(private readonly stream: GLCommandStream) {}

    /** Runs `change`, which gives the texture other parameters. */
    define(texture: GLTextureObject, change: () => void): void {
        const used = this.keepBase(texture);
        change();
        texture.version = nextTextureVersion();
        this.addDefinition(texture.id, texture, false, used);
    }

    /** Replaces an image, or takes it away. `data` is RGBA8 without a layout; the entry may keep it. Null when the renderer makes the image. */
    setImage(
        texture: GLTextureObject, index: number,
        image: Pick<GLTextureImage, "width" | "height" | "internalFormat" | "data"> & { depth?: number; layout?: TexelLayout; samples?: number } | null,
    ): void {
        const { images } = texture, old = images[index], layout = image?.layout ?? "rgba8unorm", samples = image?.samples ?? 0, depth = image?.depth ?? 1;
        if (image?.data && old && old.width === image.width && old.height === image.height && old.depth === depth && old.internalFormat === image.internalFormat
            && old.layout === layout && old.samples === samples) {
            this.patch(texture, index, 0, 0, image.width, image.height, image.data, 0, depth);
            return;
        }
        const used = this.keepBase(texture);
        texture.version = nextTextureVersion();
        while (images.length <= index) images.push(null);
        images[index] = image && { ...image, depth, layout, samples, dirty: image.data !== null, version: texture.version };
        this.addDefinition(texture.id, texture, true, used);
    }

    /** For a texture that is about to be deleted. */
    remove(texture: GLTextureObject): void {
        this.addDefinition(texture.id, null, true, this.keepBase(texture));
    }

    /** Replaces a rectangle, which lies inside the image, by texels in its layout that the entry may keep. */
    patch(texture: GLTextureObject, index: number, x: number, y: number, width: number, height: number, texels: Uint8Array, z = 0, depth = 1): void {
        const { id } = texture, image = texture.images[index]!, { layout } = image, whole = width === image.width && height === image.height && depth === image.depth;
        const used = this.keepBase(texture), last = this.last.get(id);
        // The renderer gets the texels with the image itself: at the end of the batch, or with an entry that no draw has seen.
        const joined = !used && image.dirty && (!last || !isPatch(last));
        if (!joined && !last) this.begin(texture);
        const version = image.version = texture.version = nextTextureVersion();
        if (!joined) {
            if (whole) this.shown.add(texels);
            this.add({ at: this.stream.count, id, index, layout, x, y, z, width, height, depth, texels, version });
        }
        if (whole) image.data = texels;
        else if (image.data) {
            if (this.shown.has(image.data)) image.data = image.data.slice();
            writeBox(layout, image.data, image, x, y, z, width, height, depth, texels);
        }
        if (joined && last && !isPatch(last)) last.object = snapshotTexture(texture);
    }

    /** The commands from here on have the renderer write into an image, so the texels here are out of date. */
    leaveToRenderer(texture: GLTextureObject, index: number): void {
        const image = texture.images[index]!;
        if (!image.data) return;
        if (image.dirty && !this.last.has(texture.id)) this.begin(texture);
        image.data = null;
        image.dirty = false;
    }

    /** Makes RGBA8 of all images, before single texels or commands write into one of them. */
    unpackBlocks(texture: GLTextureObject): void {
        for (const [index, image] of texture.images.entries()) {
            if (!image?.data || !isBlocks(image.layout)) continue;
            this.setImage(texture, index, { ...image, layout: "rgba8unorm", data: unpackTexels(image.data, image.width, image.height, image.internalFormat) });
        }
    }

    /** The newest command that uses the texture, -1 for none. */
    newestUse(id: number): number {
        this.indexUses();
        return this.lastUse.get(id) ?? -1;
    }

    /** Whether something changed after the last command, so that a draw must not join the one before. */
    changedAt(at: number): boolean {
        return this.list.length > 0 && this.list[this.list.length - 1].at === at;
    }

    reset(): void {
        if (this.indexed) this.lastUse.clear();
        this.indexed = 0;
        this.target = -1;
        if (!this.bases.size) return;
        this.list.length = 0;
        this.bases.clear();
        this.last.clear();
        this.shown.clear();
    }

    /** The entries of another stream; nothing is recorded after them. */
    restore(list: readonly GLTextureChange[], bases: ReadonlyMap<number, GLTextureObject>): void {
        this.reset();
        this.list.push(...list);
        for (const [id, base] of bases) this.bases.set(id, base);
    }

    private add(change: GLTextureChange): void {
        this.list.push(change);
        this.last.set(change.id, change);
    }

    /** Nothing to do for a texture that no draw has seen; otherwise joins an entry that no draw has seen. */
    private addDefinition(id: number, texture: GLTextureObject | null, image: boolean, used: boolean): void {
        const last = this.last.get(id);
        if (!used && !last) return;
        const object = texture && snapshotTexture(texture);
        if (last && !used && !isPatch(last)) Object.assign(last, { object, image: image || last.image });
        else this.add({ at: this.stream.count, id, object, image });
    }

    /** Whether the batch used the texture since its last entry. What the draws saw then stays as it is. */
    private keepBase(texture: GLTextureObject): boolean {
        if (this.newestUse(texture.id) < (this.last.get(texture.id)?.at ?? 0)) return false;
        this.begin(texture);
        return true;
    }

    /** From here on the renderer has the images, or finds them in the list. */
    private begin(texture: GLTextureObject): void {
        if (!this.bases.has(texture.id)) this.bases.set(texture.id, snapshotTexture(texture));
        for (const image of texture.images) {
            if (!image?.dirty) continue;
            this.shown.add(image.data!);
            image.dirty = false;
        }
    }

    private indexUses(): void {
        const { i32, count } = this.stream;
        for (; this.indexed < count; this.indexed++) {
            const i = this.indexed * CMD_I32, type = i32[i + CI_TYPE];
            if (type === GLDrawCommandType.DRAW) {
                this.lastUse.set(i32[i + CI_TEX_ID0], this.indexed);
                this.lastUse.set(i32[i + CI_TEX_ID1], this.indexed);
            } else if (type === GLDrawCommandType.PROGRAM_DRAW) {
                const { links } = this.frame!, start = i32[i + CI_PROGRAM_TEXTURES], end = start + i32[i + CI_PROGRAM_TEXTURE_COUNT];
                for (let link = start; link < end; link++) this.lastUse.set(links[link], this.indexed);
            } else if (type === GLDrawCommandType.COPY_TEX_IMAGE) {
                this.lastUse.set(i32[i + CI_COPY_TEX_ID], this.indexed);
                if (i32[i + CI_COPY_TEX_FLAGS] & COPY_FROM_IMAGE) this.lastUse.set(i32[i + CI_COPY_TEX_SOURCE_ID], this.indexed);
                continue;
            } else if (type === GLDrawCommandType.MIPMAPS) {
                this.lastUse.set(i32[i + CI_MIPMAPS_ID], this.indexed);
                continue;
            } else if (type === GLDrawCommandType.TARGET) {
                this.target = i32[i + CI_TARGET_WIDTH] ? i : -1;
                continue;
            } else if (type === GLDrawCommandType.BLIT) {
                this.lastUse.set(i32[i + CI_BLIT_COLOR_ID], this.indexed);
                this.lastUse.set(i32[i + CI_BLIT_DEPTH_ID], this.indexed);
            } else if (type !== GLDrawCommandType.CLEAR) continue;
            if (this.target < 0) continue;
            this.lastUse.set(i32[this.target + CI_TARGET_DEPTH_ID], this.indexed);
            const outputs = this.target + CI_TARGET_OUTPUTS;
            for (let k = 0; k < i32[this.target + CI_TARGET_OUTPUT_COUNT]; k++) this.lastUse.set(i32[outputs + k * 2], this.indexed);
        }
    }
}