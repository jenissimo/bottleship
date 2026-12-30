/**
 * The part of a graphics device that TextureStore uses, on plain arrays: writes of the queue happen at
 * once, commands of an encoder with its submit. `renderBatch` runs a batch as the executor does and
 * tells what every draw sampled.
 */
import { OpenGLMipmaps } from "../../../src/worker/backends/webgpu/opengl/opengl-mipmaps";
import { TextureStore } from "../../../src/worker/backends/webgpu/opengl/texture-store";
import {
    CI_COPY_TEX_DST_Z, CI_COPY_TEX_ID, CI_COPY_TEX_IMAGE, CI_COPY_TEX_FLAGS, CI_TEX_ID0, CI_TYPE, CMD_I32, COPY_REPLACING, GLDrawCommandType, type GLCommandStream,
} from "../../../src/worker/modules/opengl32/context";
import type { GLTextureObject } from "../../../src/worker/modules/opengl32/texture-object";

/** Texels, or blocks of 4x4. */
interface Unit { side: number; bytes: number }
interface FakeTexture { format: string; width: number; height: number; unit: Unit; isVolume: boolean; /** By level, then by layer or slice. */ images: Uint8Array[][]; canBeTarget: boolean; destroyed: boolean }
interface FakeView { texture: FakeTexture; base: number; count: number; layer: number; layers: number; dimension: string }
interface Place { texture: FakeTexture; mipLevel?: number; origin?: { x: number; y: number; z?: number } }
interface Extent { width: number; height: number; depthOrArrayLayers?: number }
interface Rows { bytesPerRow: number; rowsPerImage?: number }

/** Alpha of what a copy of the framebuffer leaves. */
export const COPIED = 200;

const unitOf = (format: string): Unit => format.startsWith("bc") ? { side: 4, bytes: format.startsWith("bc1") ? 8 : 16 } : { side: 1, bytes: 4 };

export function textureGpu() {
    const counts = { textures: 0, live: 0, bytes: 0, written: 0, buffers: [] as number[] };
    const across = ({ width, unit }: FakeTexture, level: number) => Math.ceil(Math.max(1, width >> level) / unit.side);
    const down = ({ height, unit }: FakeTexture, level: number) => Math.ceil(Math.max(1, height >> level) / unit.side);
    const put = ({ texture, mipLevel = 0, origin = { x: 0, y: 0 } }: Place, bytes: Uint8Array, offset: number, { bytesPerRow, rowsPerImage }: Rows, { width, height, depthOrArrayLayers = 1 }: Extent) => {
        if (texture.destroyed) throw new Error("the texture is destroyed");
        const { side, bytes: size } = texture.unit, row = across(texture, mipLevel);
        const [x, y, w, h] = [origin.x, origin.y, width, height].map(value => value / side);
        if (![x, y, w, h].every(Number.isInteger)) throw new Error("a copy of parts of blocks");
        if (x + w > row || y + h > down(texture, mipLevel)) throw new Error("a copy past the edge");
        if (depthOrArrayLayers > 1 && !rowsPerImage) throw new Error("the distance of two slices is missing");
        for (let slice = 0; slice < depthOrArrayLayers; slice++) {
            const image = texture.images[mipLevel][(origin.z ?? 0) + slice];
            if (!image) throw new Error("a copy past the last slice");
            for (let line = 0; line < h; line++) {
                const from = offset + (slice * rowsPerImage! || 0) * bytesPerRow + line * bytesPerRow;
                image.set(bytes.subarray(from, from + w * size), ((y + line) * row + x) * size);
            }
        }
    };
    const device = {
        limits: {},
        createTexture({ size: { width, height, depthOrArrayLayers = 1 }, dimension = "2d", mipLevelCount = 1, format, usage }: {
            size: Extent; dimension?: string; mipLevelCount?: number; format: string; usage: number;
        }) {
            const unit = unitOf(format), isVolume = dimension === "3d";
            if (width % unit.side || height % unit.side) throw new Error("the texture does not begin with whole blocks");
            const texture: FakeTexture = { format, width, height, unit, isVolume, images: [], canBeTarget: (usage & GPUTextureUsage.RENDER_ATTACHMENT) !== 0, destroyed: false };
            if (texture.canBeTarget && unit.side > 1) throw new Error("blocks cannot be drawn to");
            for (let level = 0; level < mipLevelCount; level++) {
                texture.images.push(Array.from({ length: isVolume ? Math.max(1, depthOrArrayLayers >> level) : depthOrArrayLayers }, () => new Uint8Array(across(texture, level) * down(texture, level) * unit.bytes)));
            }
            const bytes = texture.images.flat().reduce((sum, image) => sum + image.length, 0);
            counts.textures++; counts.live++; counts.bytes += bytes;
            return Object.assign(texture, {
                createView: ({ baseMipLevel, mipLevelCount, baseArrayLayer = 0, arrayLayerCount = 1, dimension = "2d" }: GPUTextureViewDescriptor & { baseMipLevel: number; mipLevelCount: number }) =>
                    ({ texture, base: baseMipLevel, count: mipLevelCount, layer: baseArrayLayer, layers: arrayLayerCount, dimension }),
                destroy() { texture.destroyed = true; counts.live--; counts.bytes -= bytes; },
            });
        },
        createBuffer({ size }: { size: number }) { counts.buffers.push(size); return { size, bytes: new Uint8Array(size), destroy() {} }; },
        createSampler: (description: GPUSamplerDescriptor) => description,
        createBindGroupLayout: (description: unknown) => description,
        createPipelineLayout: (description: unknown) => description,
        createShaderModule: () => ({}),
        createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
        createBindGroup: ({ entries: [{ resource }] }: { entries: { resource: FakeView }[] }) => resource,
        createCommandEncoder() {
            const work: (() => void)[] = [];
            return {
                work, finish: () => work,
                // Clears a new image, or makes a level: one more than the first byte of the level above it.
                beginRenderPass: ({ colorAttachments: [color], depthStencilAttachment: depth }: { colorAttachments: { view: FakeView; depthSlice?: number }[]; depthStencilAttachment?: { view: FakeView } }) => {
                    const { texture, base, layer: own } = (color ?? depth!).view, layer = color?.depthSlice ?? own;
                    if (!texture.canBeTarget || texture.isVolume !== (color?.depthSlice !== undefined)) throw new Error("not a view to draw to");
                    work.push(() => texture.images[base][layer].fill(0));
                    let from: FakeView;
                    return {
                        setPipeline() {}, end() {},
                        setBindGroup: (_: number, group: FakeView) => { from = group; },
                        draw: () => work.push(() => texture.images[base][layer].fill(from.texture.images[from.base][from.layer][0] + 1)),
                    };
                },
                copyTextureToTexture: (from: Place, to: Place, size: Extent) => {
                    const { texture, mipLevel = 0, origin: { x, y, z = 0 } = { x: 0, y: 0 } } = from;
                    if (texture.format !== to.texture.format) throw new Error("a copy between formats");
                    for (let slice = 0; slice < (size.depthOrArrayLayers ?? 1); slice++) {
                        const target = { ...to, origin: { x: to.origin?.x ?? x, y: to.origin?.y ?? y, z: (to.origin?.z ?? 0) + slice } };
                        work.push(() => put(target, texture.images[mipLevel][z + slice], 0, { bytesPerRow: across(texture, mipLevel) * texture.unit.bytes }, { ...size, depthOrArrayLayers: 1 }));
                    }
                },
                copyBufferToTexture: ({ buffer, offset = 0, ...rows }: { buffer: { bytes: Uint8Array }; offset?: number } & Rows, to: Place, size: Extent) => {
                    if (rows.bytesPerRow % 256 || offset % to.texture.unit.bytes) throw new Error("the rows are not aligned");
                    work.push(() => put(to, buffer.bytes, offset, rows, size));
                },
            };
        },
        queue: {
            writeTexture: (to: Place, bytes: Uint8Array, rows: Rows, size: Extent) => {
                counts.written += bytes.length;
                put(to, bytes, 0, rows, size);
            },
            writeBuffer: (buffer: { bytes: Uint8Array }, offset: number, bytes: Uint8Array, start = 0, length = bytes.length) =>
                buffer.bytes.set(bytes.subarray(start, start + length), offset),
            submit: (lists: (() => void)[][]) => { for (const list of lists) for (const work of list) work(); },
        },
    };
    return { device, counts };
}

/** The first byte of every texel or block in the images that a draw samples, level by level and side by side or slice by slice; null for a texture that is not complete. */
export type Sampled = number[][] | null;

export function renderBatch(gpu: ReturnType<typeof textureGpu>, store: TextureStore, textures: ReadonlyMap<number, GLTextureObject>, commands: GLCommandStream): Sampled[] {
    const encoder = gpu.device.createCommandEncoder(), draws: Sampled[] = [], open = () => encoder as never, mipmaps = new OpenGLMipmaps(gpu.device as never);
    const { list } = commands.textureChanges;
    store.begin(textures, commands.textureChanges);
    for (let c = 0, next = 0; c <= commands.count; c++) {
        while (list[next]?.at === c) store.apply(list[next++], open);
        if (c === commands.count) break;
        const i = c * CMD_I32, I = commands.i32;
        if (I[i + CI_TYPE] === GLDrawCommandType.COPY_TEX_IMAGE) {
            const view = store.target(I[i + CI_COPY_TEX_ID], I[i + CI_COPY_TEX_IMAGE], (I[i + CI_COPY_TEX_FLAGS] & COPY_REPLACING) !== 0, open)?.view as unknown as FakeView | undefined;
            if (view && (!view.texture.canBeTarget || view.layers !== 1 || view.dimension !== (view.texture.isVolume ? "3d" : "2d"))) throw new Error("not a view to draw to");
            const layer = view?.texture.isVolume ? I[i + CI_COPY_TEX_DST_Z] : view?.layer;
            if (view) encoder.work.push(() => view.texture.images[view.base][layer!].fill(COPIED));
        } else if (I[i + CI_TYPE] === GLDrawCommandType.MIPMAPS) {
            mipmaps.make(store, open, I, i);
        } else if (I[i + CI_TYPE] === GLDrawCommandType.DRAW) {
            const view = store.texture(I[i + CI_TEX_ID0])?.view as unknown as FakeView | undefined, draw = draws.push(null) - 1;
            if (view && (view.dimension === "cube") !== (view.layers === 6)) throw new Error("not a view of all sides");
            if (view) encoder.work.push(() => {
                const { images, unit: { bytes } } = view.texture;
                draws[draw] = images.slice(view.base, view.base + view.count).flat().map(image => [...image].filter((_, at) => at % bytes === 0));
            });
        }
    }
    store.end();
    gpu.device.queue.submit([encoder.finish()]);
    return draws;
}

export const newStore = (gpu: ReturnType<typeof textureGpu>, ownsTexels = false, takesBlocks = true): TextureStore =>
    new TextureStore(gpu.device as never, takesBlocks, ownsTexels, () => {});
