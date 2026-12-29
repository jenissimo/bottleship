/**
 * The part of a graphics device that TextureStore uses, on plain arrays: writes of the queue happen at
 * once, commands of an encoder with its submit. `renderBatch` runs a batch as the executor does and
 * tells what every draw sampled.
 */
import { TextureStore } from "../../../src/worker/backends/webgpu/opengl/texture-store";
import {
    CI_COPY_TEX_ID, CI_COPY_TEX_LEVEL, CI_COPY_TEX_REPLACING, CI_TEX_ID0, CI_TYPE, CMD_I32, GLDrawCommandType, type GLCommandStream,
} from "../../../src/worker/modules/opengl32/context";
import type { GLTextureObject } from "../../../src/worker/modules/opengl32/texture-object";

interface FakeTexture { width: number; levels: Uint8Array[]; destroyed: boolean }
interface FakeView { texture: FakeTexture; base: number; count: number }
interface Place { texture: FakeTexture; mipLevel?: number; origin?: { x: number; y: number } }

/** Alpha of what a copy of the framebuffer leaves. */
export const COPIED = 200;

export function textureGpu() {
    const counts = { textures: 0, live: 0, bytes: 0, written: 0, buffers: [] as number[] };
    const size = (texture: FakeTexture, level: number) => Math.max(1, texture.width >> level);
    const put = ({ texture, mipLevel = 0, origin = { x: 0, y: 0 } }: Place, bytes: Uint8Array, offset: number, pitch: number, width: number, height: number) => {
        if (texture.destroyed) throw new Error("the texture is destroyed");
        for (let y = 0; y < height; y++) {
            texture.levels[mipLevel].set(bytes.subarray(offset + y * pitch, offset + y * pitch + width * 4), ((origin.y + y) * size(texture, mipLevel) + origin.x) * 4);
        }
    };
    const device = {
        limits: {},
        createTexture({ size: { width, height }, mipLevelCount = 1 }: { size: { width: number; height: number }; mipLevelCount?: number }) {
            const levels = Array.from({ length: mipLevelCount }, (_, level) => new Uint8Array(Math.max(1, width >> level) * Math.max(1, height >> level) * 4));
            const bytes = levels.reduce((sum, level) => sum + level.length, 0);
            counts.textures++; counts.live++; counts.bytes += bytes;
            return {
                width, levels, destroyed: false,
                createView(this: FakeTexture, { baseMipLevel, mipLevelCount }: { baseMipLevel: number; mipLevelCount: number }) {
                    return { texture: this, base: baseMipLevel, count: mipLevelCount };
                },
                destroy(this: FakeTexture) { this.destroyed = true; counts.live--; counts.bytes -= bytes; },
            };
        },
        createBuffer({ size }: { size: number }) { counts.buffers.push(size); return { size, bytes: new Uint8Array(size), destroy() {} }; },
        createSampler: (description: GPUSamplerDescriptor) => description,
        createCommandEncoder() {
            const work: (() => void)[] = [];
            return {
                work, finish: () => work,
                copyTextureToTexture: (from: Place, to: Place, { width, height }: { width: number; height: number }) => {
                    work.push(() => put(to, from.texture.levels[from.mipLevel!], 0, size(from.texture, from.mipLevel!) * 4, width, height));
                },
                copyBufferToTexture: ({ buffer, offset, bytesPerRow }: { buffer: { bytes: Uint8Array }; offset: number; bytesPerRow: number }, to: Place,
                    { width, height }: { width: number; height: number }) => { work.push(() => put(to, buffer.bytes, offset, bytesPerRow, width, height)); },
            };
        },
        queue: {
            writeTexture: (to: Place, bytes: Uint8Array, { bytesPerRow }: { bytesPerRow: number }, { width, height }: { width: number; height: number }) => {
                counts.written += bytes.length;
                put(to, bytes, 0, bytesPerRow, width, height);
            },
            writeBuffer: (buffer: { bytes: Uint8Array }, offset: number, bytes: Uint8Array, start: number, length: number) =>
                buffer.bytes.set(bytes.subarray(start, start + length), offset),
            submit: (lists: (() => void)[][]) => { for (const list of lists) for (const work of list) work(); },
        },
    };
    return { device, counts };
}

/** The first component of every texel in the levels that a draw samples, null for a texture that is not complete. */
export type Sampled = number[][] | null;

export function renderBatch(gpu: ReturnType<typeof textureGpu>, store: TextureStore, textures: ReadonlyMap<number, GLTextureObject>, commands: GLCommandStream): Sampled[] {
    const encoder = gpu.device.createCommandEncoder(), draws: Sampled[] = [], open = () => encoder as never;
    const { list } = commands.textureChanges;
    store.begin(textures, commands.textureChanges);
    for (let c = 0, next = 0; c <= commands.count; c++) {
        while (list[next]?.at === c) store.apply(list[next++], open);
        if (c === commands.count) break;
        const i = c * CMD_I32, I = commands.i32;
        if (I[i + CI_TYPE] === GLDrawCommandType.COPY_TEX_IMAGE) {
            const view = store.target(I[i + CI_COPY_TEX_ID], I[i + CI_COPY_TEX_LEVEL], !!I[i + CI_COPY_TEX_REPLACING], open) as unknown as FakeView | null;
            if (view) encoder.work.push(() => view.texture.levels[view.base].fill(COPIED));
        } else if (I[i + CI_TYPE] === GLDrawCommandType.DRAW) {
            const view = store.texture(I[i + CI_TEX_ID0])?.view as unknown as FakeView | undefined, draw = draws.push(null) - 1;
            if (view) encoder.work.push(() => {
                draws[draw] = view.texture.levels.slice(view.base, view.base + view.count).map(level => [...level].filter((_, at) => at % 4 === 0));
            });
        }
    }
    store.end();
    gpu.device.queue.submit([encoder.finish()]);
    return draws;
}

export const newStore = (gpu: ReturnType<typeof textureGpu>, ownsTexels = false): TextureStore => new TextureStore(gpu.device as never, ownsTexels, () => {});