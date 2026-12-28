/**
 * What happens to texture objects between the draws of a batch.
 *
 * The renderer draws a batch after the guest has recorded all of it, and a texture object keeps only
 * its newest image. A change of a texture that the batch has already used is therefore kept here,
 * with its place in the command stream. A change before the first use needs no entry: that draw
 * finds the texture as it then is.
 */

import {
    CI_COPY_TEX_ID, CI_PROGRAM_TEXTURE_COUNT, CI_PROGRAM_TEXTURES, CI_TEX_ID0, CI_TEX_ID1, CI_TYPE, CMD_I32, GLDrawCommandType,
    type GLCommandStream, type GLTextureObject,
} from "./context";
import type { GLFrameData } from "./frame-data";

/** The object from here on, null once it is deleted. Without `image` only its parameters are new. */
export type GLTextureDefinition = { at: number; id: number; object: GLTextureObject | null; image: boolean };
/** New texels of a rectangle, RGBA8. */
export type GLTexturePatch = { at: number; id: number; x: number; y: number; width: number; height: number; rgba: Uint8Array; version: number };
export type GLTextureChange = GLTextureDefinition | GLTexturePatch;

export const isPatch = (change: GLTextureChange): change is GLTexturePatch => "rgba" in change;

export class GLTextureChanges {
    readonly list: GLTextureChange[] = [];
    /** Every changed texture as the batch first used it; without data where the renderer has the image. */
    readonly bases = new Map<number, GLTextureObject>();
    private readonly last = new Map<number, GLTextureChange>();
    /** Images that `bases` or an entry shows. */
    private readonly shown = new Set<Uint8Array>();
    /** The newest command that uses a texture, for the first `indexed` commands. */
    private readonly lastUse = new Map<number, number>();
    private indexed = 0;
    /** Where draws with programs name their textures. */
    frame: Pick<GLFrameData, "links"> | null = null;

    constructor(private readonly stream: GLCommandStream) {}

    /** Runs `change`, which gives the texture other parameters or, with `image`, another image. */
    define(texture: GLTextureObject, image: boolean, change: () => void): void {
        const last = this.last.get(texture.id), used = this.keepBase(texture, last);
        change();
        if (used || last) this.addDefinition(texture.id, texture, image, used ? undefined : last);
    }

    /** For a texture that is about to be deleted. */
    remove(texture: GLTextureObject): void {
        const last = this.last.get(texture.id), used = this.keepBase(texture, last);
        if (used || last) this.addDefinition(texture.id, null, true, used ? undefined : last);
    }

    /** Replaces a rectangle, which lies inside the image, by RGBA8 texels that the entry may keep. */
    patch(texture: GLTextureObject & { data: Uint8Array }, x: number, y: number, width: number, height: number, rgba: Uint8Array): void {
        const { id } = texture, last = this.last.get(id), used = this.keepBase(texture, last);
        const unseen = !used && last && !isPatch(last) && last.image && last.object?.data === texture.data ? last.object : null;
        texture.gpuVersion++;
        texture.dirty = true;
        if (unseen) unseen.gpuVersion = texture.gpuVersion;
        else if (used || last) {
            if (this.shown.has(texture.data)) texture.data = texture.data.slice();
            this.add({ at: this.stream.count, id, x, y, width, height, rgba, version: texture.gpuVersion });
        }
        writeRectangle(texture.data, texture.width, x, y, width, height, rgba);
    }

    /** Whether something changed after the last command, so that a draw must not join the one before. */
    changedAt(at: number): boolean {
        return this.list.length > 0 && this.list[this.list.length - 1].at === at;
    }

    reset(): void {
        if (this.indexed) this.lastUse.clear();
        this.indexed = 0;
        if (!this.list.length) return;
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

    /** Joins `last` where nothing used the texture since. */
    private addDefinition(id: number, texture: GLTextureObject | null, image: boolean, last: GLTextureChange | undefined): void {
        const joined = last && !isPatch(last) ? last : null;
        const shows = image || !!joined?.image;
        const object = texture && { ...texture, data: shows ? texture.data : null };
        if (object?.data) this.shown.add(object.data);
        if (joined) Object.assign(joined, { object, image: shows });
        else this.add({ at: this.stream.count, id, object, image: shows });
    }

    /** Whether the batch used the texture since its last entry; before the first entry its state is kept. */
    private keepBase(texture: GLTextureObject, last: GLTextureChange | undefined): boolean {
        if (!this.usedSince(texture.id, last?.at ?? 0)) return false;
        if (!last) {
            const data = texture.dirty ? texture.data : null;
            if (data) this.shown.add(data);
            this.bases.set(texture.id, { ...texture, data });
        }
        return true;
    }

    private usedSince(id: number, first: number): boolean {
        const { i32, count } = this.stream;
        for (; this.indexed < count; this.indexed++) {
            const i = this.indexed * CMD_I32, type = i32[i + CI_TYPE];
            if (type === GLDrawCommandType.DRAW) {
                this.lastUse.set(i32[i + CI_TEX_ID0], this.indexed);
                this.lastUse.set(i32[i + CI_TEX_ID1], this.indexed);
            } else if (type === GLDrawCommandType.PROGRAM_DRAW) {
                const { links } = this.frame!, start = i32[i + CI_PROGRAM_TEXTURES], end = start + i32[i + CI_PROGRAM_TEXTURE_COUNT];
                for (let link = start; link < end; link++) this.lastUse.set(links[link], this.indexed);
            } else if (type === GLDrawCommandType.COPY_TEX_IMAGE) this.lastUse.set(i32[i + CI_COPY_TEX_ID], this.indexed);
        }
        return (this.lastUse.get(id) ?? -1) >= first;
    }
}

function writeRectangle(image: Uint8Array, imageWidth: number, x: number, y: number, width: number, height: number, rgba: Uint8Array): void {
    for (let row = 0; row < height; row++) {
        image.set(rgba.subarray(row * width * 4, (row + 1) * width * 4), ((y + row) * imageWidth + x) * 4);
    }
}

/** The image of each changed texture after all its changes; null where only the renderer has it. */
export function latestImages({ list, bases }: Pick<GLTextureChanges, "list" | "bases">): Map<number, Uint8Array | null> {
    const latest = new Map<number, GLTextureObject | null>(bases);
    for (const change of list) {
        const current = latest.get(change.id);
        if (!isPatch(change)) {
            if (change.image) latest.set(change.id, change.object);
        } else if (current?.data) writeRectangle(current.data, current.width, change.x, change.y, change.width, change.height, change.rgba);
    }
    return new Map([...latest].map(([id, object]) => [id, object?.data ?? null]));
}