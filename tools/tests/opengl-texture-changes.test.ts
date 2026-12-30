/**
 * A texture that changes between the draws of a frame. The guest records the whole frame before
 * the renderer runs it, so each draw has to find the texture as it was at that draw.
 * tools/opengl-scenes checks the same with real pixels.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { OpenGLBackendExecutor } from "../../src/worker/backends/webgpu/opengl/opengl-backend-executor";
import {
    CI_COPY_TEX_ID, CI_PROGRAM_TEXTURE_COUNT, CI_PROGRAM_TEXTURES, CI_TEX_ID0, CMD_I32, createOpenGLContext, GLDrawCommandType,
} from "../../src/worker/modules/opengl32/context";
import { countGLPasses } from "../../src/worker/harness/cmds/gl";
import { createGenerateMipmapExports } from "../../src/worker/modules/opengl32/generate-mipmap";
import { createImmediateExports } from "../../src/worker/modules/opengl32/immediate";
import { Glu32 } from "../../src/worker/modules/glu32";
import { createStateExports } from "../../src/worker/modules/opengl32/state";
import { createTextureExports } from "../../src/worker/modules/opengl32/texture";
import { isPatch, type GLTextureDefinition } from "../../src/worker/modules/opengl32/texture-changes";
import { unpackTexels } from "../../src/worker/modules/opengl32/texel-layout";
import { levelsInUse, mipChainOf, type GLTextureObject } from "../../src/worker/modules/opengl32/texture-object";
import { connectExecutor, OpenGLRemoteExecutor } from "../../src/worker/modules/opengl32/remote-executor";
import { replayOpenGLPacket } from "../../src/worker/modules/opengl32/render-packets";
import * as GL from "../../src/worker/modules/opengl32/constants";
import { useWebGpuFlags } from "./helpers/scoped-globals";
import { COPIED, newStore, renderBatch, textureGpu, type Sampled } from "./helpers/texture-gpu";

useWebGpuFlags("GPUBufferUsage", "GPUTextureUsage");

const POINTER = 0x1000, DXT5 = GL.GL_COMPRESSED_RGBA_S3TC_DXT5_EXT;

function guest() {
    const mem = new Uint8Array(0x8000);
    Mem.bind(() => mem);
    const ctx = createOpenGLContext({ getCurrentMemory: () => mem } as never);
    const api = { ...createStateExports(ctx), ...createImmediateExports(ctx), ...createTextureExports(ctx), ...createGenerateMipmapExports(ctx) };
    const call = (name: string, ...args: number[]) => api[name](null as never, mem, args);
    const parameter = (name: number, value: number) => call("glTexParameteri", GL.GL_TEXTURE_2D, name, value);
    return {
        ctx, call, parameter, changes: ctx.commands.textureChanges,
        bind: (id: number) => call("glBindTexture", GL.GL_TEXTURE_2D, id),
        /** Every texel gets the same value in all four components. */
        image(width: number, height: number, value: number, level = 0) {
            mem.fill(value, POINTER, POINTER + width * height * 4);
            call("glTexImage2D", GL.GL_TEXTURE_2D, level, GL.GL_RGBA, width, height, 0, GL.GL_RGBA, GL.GL_UNSIGNED_BYTE, POINTER);
        },
        patch(x: number, y: number, width: number, height: number, value: number, level = 0) {
            mem.fill(value, POINTER, POINTER + Math.abs(width * height) * 4);
            call("glTexSubImage2D", GL.GL_TEXTURE_2D, level, x, y, width, height, GL.GL_RGBA, GL.GL_UNSIGNED_BYTE, POINTER);
        },
        /** A side of the cube map that is bound. */
        side(side: number, size: number, value: number, level = 0) {
            mem.fill(value, POINTER, POINTER + size * size * 4);
            call("glTexImage2D", GL.GL_TEXTURE_CUBE_MAP_POSITIVE_X + side, level, GL.GL_RGBA, size, size, 0, GL.GL_RGBA, GL.GL_UNSIGNED_BYTE, POINTER);
        },
        /** DXT5 blocks, every byte of them `value`; with `x` a rectangle of the image that is there. */
        blocks(width: number, height: number, value: number, level = 0, x = -1, y = 0) {
            const size = Math.ceil(width / 4) * Math.ceil(height / 4) * 16;
            mem.fill(value, POINTER, POINTER + size);
            if (x < 0) call("glCompressedTexImage2D", GL.GL_TEXTURE_2D, level, DXT5, width, height, 0, size, POINTER);
            else call("glCompressedTexSubImage2D", GL.GL_TEXTURE_2D, level, x, y, width, height, DXT5, size, POINTER);
        },
        remove(id: number) {
            mem.set([id, 0, 0, 0], POINTER);
            call("glDeleteTextures", 1, POINTER);
        },
        copy: (level: number, width: number, height: number) => { call("glCopyTexImage2D", GL.GL_TEXTURE_2D, level, GL.GL_RGBA, 0, 0, width, height, 0); },
        generate: (target: number = GL.GL_TEXTURE_2D) => { call("glGenerateMipmap", target); },
        draw: (id: number) => { ctx.commands.i32[ctx.commands.alloc(GLDrawCommandType.DRAW) * CMD_I32 + CI_TEX_ID0] = id; },
        triangle() {
            call("glBegin", GL.GL_TRIANGLES);
            for (let i = 0; i < 3; i++) call("glVertex2i", i, i & 1);
            call("glEnd");
        },
    };
}
const first = (data: Uint8Array | null | undefined) => data && Array.from(data).filter((_, i) => i % 4 === 0);
const texels = (texture: GLTextureObject | null | undefined, level = 0) => first(texture?.images[level]?.data);

describe("the list of changes", () => {
    test("is empty as long as a texture changes before its first draw", () => {
        const { bind, changes, draw, image, parameter, patch, remove } = guest();
        bind(1);
        image(2, 1, 1);
        patch(1, 0, 1, 1, 2);
        bind(2);
        image(1, 1, 3);
        draw(1);
        parameter(GL.GL_TEXTURE_WRAP_S, GL.GL_CLAMP_TO_EDGE);
        image(1, 1, 4);
        remove(2);
        expect(changes.list).toEqual([]);
        expect(changes.bases.size).toBe(0);
    });

    test("keeps the image of the first draw and what follows it, in order", () => {
        const { bind, changes, ctx, draw, image, parameter, patch, remove } = guest();
        bind(1);
        image(2, 1, 1);
        draw(1);
        patch(1, 0, 1, 1, 2);
        draw(1);
        parameter(GL.GL_TEXTURE_WRAP_S, GL.GL_CLAMP_TO_EDGE);
        draw(1);
        image(1, 1, 3);
        draw(1);
        remove(1);
        expect(texels(changes.bases.get(1))).toEqual([1, 1]);
        expect(changes.list.map(change => isPatch(change)
            ? [change.at, "patch", change.x, change.width, first(change.texels)]
            : [change.at, change.image ? "image" : "parameters", change.object?.wrapS, texels(change.object)])).toEqual([
            [1, "patch", 1, 1, [2]],
            [2, "parameters", GL.GL_CLAMP_TO_EDGE, null],
            [3, "image", GL.GL_CLAMP_TO_EDGE, [3]],
            [4, "image", undefined, undefined],
        ]);
        expect(ctx.textures.has(1)).toBe(false);
        ctx.commands.reset();
        expect(changes.list).toEqual([]);
        expect(changes.bases.size).toBe(0);
    });

    test("joins the parameters and images between two draws", () => {
        const { bind, changes, draw, image, parameter } = guest();
        bind(1);
        image(2, 1, 1);
        draw(1);
        parameter(GL.GL_TEXTURE_MAG_FILTER, GL.GL_NEAREST);
        image(1, 1, 2);
        image(1, 1, 3, 3);
        parameter(GL.GL_TEXTURE_WRAP_T, GL.GL_CLAMP_TO_EDGE);
        expect(changes.list).toHaveLength(1);
        const { at, image: images, object } = changes.list[0] as GLTextureDefinition;
        expect([at, images, object!.magFilter, object!.wrapT]).toEqual([1, true, GL.GL_NEAREST, GL.GL_CLAMP_TO_EDGE]);
        expect([texels(object), texels(object, 3)]).toEqual([[2], [3]]);
        expect(texels(changes.bases.get(1))).toEqual([1, 1]);
    });

    test("leaves the image to the renderer that already has it, and counts copies of the framebuffer as uses", () => {
        const { bind, changes, ctx, draw, image, patch } = guest();
        bind(1);
        image(2, 1, 1);
        const picture = ctx.textures.get(1)!.images[0]!, before = picture.data;
        picture.dirty = false;
        ctx.commands.i32[ctx.commands.alloc(GLDrawCommandType.COPY_TEX_IMAGE) * CMD_I32 + CI_COPY_TEX_ID] = 1;
        patch(0, 0, 1, 1, 2);
        expect(changes.bases.get(1)!.images[0]!.data).toBeNull();
        expect(changes.list).toHaveLength(1);
        expect(picture.data).toBe(before);
        draw(1);
        image(2, 1, 3);
        expect(changes.list[1]).toMatchObject({ at: 2, width: 2, height: 1 });
        expect(first(picture.data)).toEqual([3, 3]);
    });

    test("has a rectangle of an image that the renderer has even before the first draw", () => {
        const { bind, changes, ctx, image, patch } = guest();
        bind(1);
        image(2, 1, 1);
        ctx.textures.get(1)!.images[0]!.dirty = false;
        patch(1, 0, 1, 1, 2);
        expect(changes.list).toMatchObject([{ at: 0, id: 1, x: 1, width: 1 }]);
        expect(ctx.textures.get(1)!.images[0]!.dirty).toBe(false);
    });

    test("counts the textures of a draw with a program as used", () => {
        const { bind, changes, ctx, draw, image, patch } = guest();
        for (const id of [1, 2, 3]) {
            bind(id);
            image(2, 1, id);
        }
        // Two links of buffers, then two textures.
        for (const link of [3, 3, 1, 2]) ctx.frame.link(link);
        const i = ctx.commands.alloc(GLDrawCommandType.PROGRAM_DRAW) * CMD_I32;
        ctx.commands.i32[i + CI_PROGRAM_TEXTURES] = 2;
        ctx.commands.i32[i + CI_PROGRAM_TEXTURE_COUNT] = 2;
        for (const id of [1, 2, 3]) {
            bind(id);
            patch(0, 0, 1, 1, 9);
        }
        draw(1);
        expect(changes.list.map(({ id, at }) => [id, at])).toEqual([[1, 1], [2, 1]]);
        expect(countGLPasses({ count: ctx.commands.count, i32: ctx.commands.i32, textureChanges: [{ at: 1, id: 1, rectangle: true }] }))
            .toEqual({ all: 2, afterRectangles: 1 });
    });

    test("holds the images of gluBuild2DMipmaps as well", () => {
        const { bind, changes, ctx, draw, image } = guest(), glu = new Glu32();
        glu.initialize({ getCurrentMemory: () => ctx.process.getCurrentMemory(), getModule: () => ({ getContext: () => ctx }) } as never);
        bind(1);
        image(1, 1, 1);
        draw(1);
        const build = (width: number, height: number, values: number[]) => {
            ctx.process.getCurrentMemory().set(values.flatMap(value => [value, value, value, value]), POINTER);
            return glu.exports["gluBuild2DMipmaps"]!(null as never, null as never, [GL.GL_TEXTURE_2D, GL.GL_RGBA, width, height, GL.GL_RGBA, GL.GL_UNSIGNED_BYTE, POINTER]);
        };
        build(2, 2, [2, 4, 6, 8]);
        const { at, object } = changes.list[0] as GLTextureDefinition;
        expect([changes.list.length, at, texels(object), texels(object, 1)]).toEqual([1, 1, [2, 4, 6, 8], [5]]);
        expect(texels(changes.bases.get(1))).toEqual([1]);
        // Edges go to the nearest power of two.
        build(3, 1, [10, 20, 40]);
        const { images } = ctx.textures.get(1)!;
        expect(images.map(image => image && [image.width, image.height])).toEqual([[4, 1], [2, 1], [1, 1]]);
        expect(first(images[0]!.data)).toEqual([10, 17, 27, 40]);
        expect(build(0, 4, [1])).toBe(100901);
    });

    test("separates draws that would otherwise become one", () => {
        const { bind, call, changes, ctx, image, triangle } = guest();
        call("glEnable", GL.GL_TEXTURE_2D);
        bind(1);
        image(1, 1, 1);
        triangle();
        triangle();
        expect(ctx.commands.count).toBe(1);
        image(1, 1, 2);
        triangle();
        triangle();
        expect(ctx.commands.count).toBe(2);
        expect(changes.list).toMatchObject([{ at: 1, id: 1 }]);
    });

    test("does not take a rectangle that leaves the image", () => {
        const { bind, changes, ctx, draw, image, patch } = guest();
        bind(1);
        image(2, 2, 1);
        draw(1);
        for (const [x, y, width, height] of [[1, 0, 2, 1], [0, 1, 1, 2], [-1, 0, 1, 1], [0, 0, -1, 1]]) {
            ctx.error = 0;
            patch(x, y, width, height, 9);
            expect(ctx.error).toBe(GL.GL_INVALID_VALUE);
        }
        ctx.error = 0;
        patch(2, 0, 0, 1, 9);
        expect(ctx.error).toBe(0);
        expect(changes.list).toEqual([]);
        ctx.error = 0;
        patch(0, 0, 1, 1, 9, 1);
        expect(ctx.error).toBe(GL.GL_INVALID_OPERATION);
        expect(texels(ctx.textures.get(1))).toEqual([1, 1, 1, 1]);
    });
});

describe("the levels of a texture", () => {
    const chainOf = (texture: GLTextureObject | undefined) => {
        const chain = texture && mipChainOf(texture, true), use = chain && levelsInUse(texture, chain);
        return [chain && [chain.first, chain.count, chain.width, chain.height], use && [use.base, use.count]];
    };

    test("make it complete when the filter reads them", () => {
        const { bind, ctx, image, parameter } = guest();
        bind(1);
        const texture = ctx.textures.get(1)!;
        expect(chainOf(texture)).toEqual([null, null]);
        image(4, 2, 1);
        // The filter of a new texture reads every level.
        expect(chainOf(texture)).toEqual([[0, 1, 4, 2], null]);
        parameter(GL.GL_TEXTURE_MAX_LEVEL, 0);
        expect(chainOf(texture)[1]).toEqual([0, 1]);
        parameter(GL.GL_TEXTURE_MAX_LEVEL, 1000);
        image(2, 1, 2, 1);
        image(1, 1, 3, 2);
        expect(chainOf(texture)).toEqual([[0, 3, 4, 2], [0, 3]]);
        parameter(GL.GL_TEXTURE_MIN_FILTER, GL.GL_LINEAR);
        expect(chainOf(texture)[1]).toEqual([0, 1]);
        image(2, 2, 2, 1);
        parameter(GL.GL_TEXTURE_MIN_FILTER, GL.GL_LINEAR_MIPMAP_LINEAR);
        expect(chainOf(texture)).toEqual([[0, 1, 4, 2], null]);
    });

    test("start at the base level and keep the larger ones in the same storage", () => {
        const { bind, ctx, image, parameter } = guest();
        bind(1);
        for (const [level, size] of [4, 2, 1].entries()) image(size, size, level + 1, level);
        parameter(GL.GL_TEXTURE_BASE_LEVEL, 1);
        expect(chainOf(ctx.textures.get(1))).toEqual([[0, 3, 4, 4], [1, 2]]);
        parameter(GL.GL_TEXTURE_BASE_LEVEL, 3);
        expect(chainOf(ctx.textures.get(1))).toEqual([null, null]);
        parameter(GL.GL_TEXTURE_BASE_LEVEL, 2);
        parameter(GL.GL_TEXTURE_MAX_LEVEL, 1);
        expect(chainOf(ctx.textures.get(1))[1]).toBeNull();
        parameter(GL.GL_TEXTURE_BASE_LEVEL, -1);
        expect([ctx.error, ctx.textures.get(1)!.baseLevel]).toEqual([GL.GL_INVALID_VALUE, 2]);
    });

    test("end with an image of no size, and lose their border", () => {
        const { bind, call, ctx, image } = guest();
        bind(1);
        image(2, 2, 1);
        ctx.process.getCurrentMemory().set(Array.from({ length: 16 * 4 }, (_, i) => i >> 2), POINTER);
        call("glTexImage2D", GL.GL_TEXTURE_2D, 0, GL.GL_RGBA, 4, 4, 1, GL.GL_RGBA, GL.GL_UNSIGNED_BYTE, POINTER);
        expect(texels(ctx.textures.get(1))).toEqual([5, 6, 9, 10]);
        image(0, 0, 1);
        expect(ctx.textures.get(1)!.images).toEqual([null]);
    });
});

/** The same frames with the renderer next to the guest and behind packets. */
describe.each(["here", "in the render worker"])("a renderer %s", place => {
    const spies: { mockRestore(): void }[] = [];
    afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });

    function setup(takesBlocks = true) {
        const game = guest(), gpu = textureGpu(), { ctx } = game, sent: number[] = [];
        const packets = place !== "here", store = newStore(gpu, packets, takesBlocks);
        let shown: Sampled[] = [], behind: ReadonlyMap<number, GLTextureObject> = ctx.textures;
        spies.push(spyOn(OpenGLBackendExecutor.prototype, "executeFrame").mockImplementation(function (this: OpenGLBackendExecutor, { textures, commands }) {
            behind = textures;
            shown = renderBatch(gpu, store, textures, commands);
            if (store.lost) this.onTexturesLost?.();
            return true;
        }));
        const backend = {} as never;
        const client = {
            packet: async (_api: string, at: number, packet: never, transfer: Transferable[]) => {
                sent.push(transfer.reduce<number>((sum, item) => sum + (item as ArrayBuffer).byteLength, 0));
                return (await replayOpenGLPacket(backend, null, at, structuredClone(packet, { transfer }))).value;
            },
        };
        const executor = packets ? new OpenGLRemoteExecutor(backend, Promise.resolve(client as never), () => true) : Object.create(OpenGLBackendExecutor.prototype) as OpenGLBackendExecutor;
        executor.setDrawableSize(4, 4);
        connectExecutor(ctx, executor);
        ctx.executor = executor;
        return {
            ...game, gpu, store, sent, texelsBehind: () => [...behind.values()].flatMap(({ images }) => images).reduce((sum, image) => sum + (image?.data?.length ?? 0), 0),
            /** Runs the batch and returns what its draws saw. */
            async frame(): Promise<Sampled[]> {
                await executor.executeFrame({ commands: ctx.commands, vertArena: ctx.vertArena.data, usedVertices: 0, textures: ctx.textures }, undefined, false);
                ctx.commands.reset();
                return shown;
            },
        };
    }

    test("shows every draw the texture of its moment", async () => {
        const { bind, ctx, draw, frame, image, parameter, patch, remove } = setup();
        bind(1);
        parameter(GL.GL_TEXTURE_MIN_FILTER, GL.GL_LINEAR);
        image(2, 1, 1);
        draw(1);
        patch(0, 0, 1, 1, 2);
        draw(1);
        expect(await frame()).toEqual([[[1, 1]], [[2, 1]]]);
        draw(1);
        patch(1, 0, 1, 1, 3);
        draw(1);
        parameter(GL.GL_TEXTURE_WRAP_S, GL.GL_CLAMP_TO_EDGE);
        draw(1);
        image(1, 1, 4);
        draw(1);
        image(1, 1, 5);
        expect(await frame()).toEqual([[[2, 1]], [[2, 3]], [[2, 3]], [[4]]]);
        expect(texels(ctx.textures.get(1))).toEqual([5]);
        draw(1);
        remove(1);
        draw(1);
        bind(1);
        parameter(GL.GL_TEXTURE_MIN_FILTER, GL.GL_LINEAR);
        image(1, 1, 6);
        draw(1);
        expect(await frame()).toEqual([[[5]], null, [[6]]]);
        draw(1);
        expect(await frame()).toEqual([[[6]]]);
    });

    test("has every level, and keeps the ones that stay when others come or go", async () => {
        const { bind, draw, frame, gpu, image, parameter, patch } = setup();
        bind(1);
        image(4, 4, 1);
        draw(1);
        expect(await frame()).toEqual([null]);
        image(2, 2, 2, 1);
        image(1, 1, 3, 2);
        draw(1);
        patch(0, 0, 1, 1, 7, 1);
        draw(1);
        const full = [Array<number>(16).fill(1), [2, 2, 2, 2], [3]];
        expect(await frame()).toEqual([full, [full[0], [7, 2, 2, 2], [3]]]);
        const before = gpu.counts.written;
        draw(1);
        image(2, 2, 5, 1);
        draw(1);
        parameter(GL.GL_TEXTURE_BASE_LEVEL, 1);
        draw(1);
        expect(await frame()).toEqual([[full[0], [7, 2, 2, 2], [3]], [full[0], [5, 5, 5, 5], [3]], [[5, 5, 5, 5], [3]]]);
        image(3, 3, 9);
        draw(1);
        expect(await frame()).toEqual([[[5, 5, 5, 5], [3]]]);
        // Level 1 went as a rectangle, and level 0 does not fit the others any more.
        expect(gpu.counts.written - before).toBe(0);
        await frame();
        expect([gpu.counts.live, gpu.counts.bytes]).toEqual([1, 5 * 4]);
    });

    test("keeps the levels that do not fit the base image", async () => {
        const { bind, draw, frame, gpu, image, parameter, patch } = setup();
        bind(1);
        for (const [level, size] of [4, 2, 1].entries()) image(size, size, level + 1, level);
        draw(1);
        await frame();
        image(8, 8, 9);
        draw(1);
        patch(0, 0, 1, 1, 7, 1);
        draw(1);
        expect(await frame()).toEqual([null, null]);
        parameter(GL.GL_TEXTURE_BASE_LEVEL, 1);
        draw(1);
        expect(await frame()).toEqual([[[7, 2, 2, 2], [3]]]);
        parameter(GL.GL_TEXTURE_BASE_LEVEL, 0);
        image(4, 4, 4);
        draw(1);
        expect(await frame()).toEqual([[Array<number>(16).fill(4), [7, 2, 2, 2], [3]]]);
        await frame();
        expect([gpu.counts.live, gpu.counts.bytes]).toEqual([1, 21 * 4]);
    });

    test("moves to other levels with what the same batch wrote into them", async () => {
        const { bind, draw, frame, image, parameter, patch } = setup();
        bind(1);
        parameter(GL.GL_TEXTURE_MIN_FILTER, GL.GL_LINEAR);
        for (const [level, size] of [4, 2, 1].entries()) image(size, size, level + 1, level);
        draw(1);
        await frame();
        image(8, 8, 9);
        draw(1);
        await frame();
        patch(0, 0, 1, 1, 7, 1);
        draw(1);
        parameter(GL.GL_TEXTURE_BASE_LEVEL, 1);
        draw(1);
        patch(1, 1, 1, 1, 8, 1);
        draw(1);
        expect(await frame()).toEqual([[Array<number>(64).fill(9)], [[7, 2, 2, 2]], [[7, 2, 2, 8]]]);
    });

    test("keeps the sides of a cube map apart", async () => {
        const { call, ctx, draw, frame, gpu, side } = setup();
        const bindCube = (): void => { call("glBindTexture", GL.GL_TEXTURE_CUBE_MAP, 1); };
        bindCube();
        for (let i = 0; i < 5; i++) { side(i, 2, i + 1); side(i, 1, i + 11, 1); }
        side(5, 2, 6);
        draw(1);
        expect(await frame()).toEqual([null]);
        side(5, 1, 16, 1);
        draw(1);
        call("glTexSubImage2D", GL.GL_TEXTURE_CUBE_MAP_POSITIVE_X + 3, 0, 1, 0, 1, 1, GL.GL_RGBA, GL.GL_UNSIGNED_BYTE, POINTER);
        draw(1);
        call("glCopyTexImage2D", GL.GL_TEXTURE_CUBE_MAP_POSITIVE_X + 2, 1, GL.GL_RGBA, 0, 0, 1, 1, 0);
        draw(1);
        const small = [[11], [12], [13], [14], [15], [16]], large = [1, 2, 3, 4, 5, 6].map(value => Array<number>(4).fill(value));
        const patched = large.map((levels, i) => i === 3 ? [4, 16, 4, 4] : levels), copied = small.map((levels, i) => i === 2 ? [COPIED] : levels);
        expect(await frame()).toEqual([[...large, ...small], [...patched, ...small], [...patched, ...copied]]);
        expect(ctx.textures.get(1)!.images.map(image => image!.data === null)).toEqual(Array.from({ length: 12 }, (_, i) => i === 8));
        // New sides of another size count from the first of them on.
        side(0, 1, 7);
        draw(1);
        for (let i = 1; i < 6; i++) side(i, 1, 7);
        draw(1);
        expect(await frame()).toEqual([null, Array<number[]>(6).fill([7])]);
        await frame();
        // The earlier texture stays for the second level, which fits nothing now.
        expect([gpu.counts.live, gpu.counts.bytes]).toEqual([2, 6 * 4 + 6 * 5 * 4]);
    });

    test("passes blocks on as they are", async () => {
        const { bind, blocks, draw, frame, gpu, image, parameter, texelsBehind } = setup();
        bind(1);
        for (const [level, size] of [8, 4, 2, 1].entries()) blocks(size, size, level + 1, level);
        draw(1);
        expect(await frame()).toEqual([[[1, 1, 1, 1], [2], [3], [4]]]);
        expect([gpu.counts.written, gpu.counts.bytes]).toEqual([7 * 16, 7 * 16]);
        draw(1);
        blocks(4, 8, 5, 0, 4);
        draw(1);
        blocks(2, 2, 6, 2, 0);
        draw(1);
        parameter(GL.GL_TEXTURE_BASE_LEVEL, 1);
        draw(1);
        expect(await frame()).toEqual([[[1, 1, 1, 1], [2], [3], [4]], [[1, 5, 1, 5], [2], [3], [4]], [[1, 5, 1, 5], [2], [6], [4]], [[2], [6], [4]]]);
        expect([gpu.counts.written, gpu.counts.textures]).toEqual([7 * 16, 1]);
        if (place !== "here") expect(texelsBehind()).toBe(0);
        // An image of texels between them does not fit.
        parameter(GL.GL_TEXTURE_BASE_LEVEL, 0);
        image(4, 4, 9, 1);
        draw(1);
        expect(await frame()).toEqual([null]);
    });

    test.each([[false, 8, 4], [true, 6, 3]])("unpacks blocks that the device does not take (has the formats: %p, size %i)", async (takesBlocks, size, half) => {
        const { bind, blocks, ctx, draw, frame, gpu, parameter, store } = setup(takesBlocks);
        const show = async (): Promise<Sampled[]> => {
            const draws = await frame();
            expect(store.lost).toBe(false);
            return draws;
        };
        const expected = (level: number): number[] => {
            const { data, width, height } = ctx.textures.get(1)!.images[level]!;
            return first(unpackTexels(data!, width, height, DXT5))!;
        };
        bind(1);
        parameter(GL.GL_TEXTURE_MAX_LEVEL, 1);
        blocks(size, size, 0x1F);
        blocks(half, half, 0x2E, 1);
        draw(1);
        expect(await show()).toEqual([[expected(0), expected(1)]]);
        const before = expected(0);
        draw(1);
        blocks(4, 4, 0xF1, 0, 0);
        draw(1);
        const [seen, changed] = await show();
        expect(seen).toEqual([before, expected(1)]);
        expect(changed).toEqual([expected(0), expected(1)]);
        expect(changed).not.toEqual(seen);
        expect(gpu.counts.bytes).toBe((size * size + half * half) * 4);
        // The renderer finds the blocks again for a texture of another shape.
        blocks(16, 16, 0x3D);
        draw(1);
        parameter(GL.GL_TEXTURE_BASE_LEVEL, 1);
        draw(1);
        expect(await show()).toEqual([null, [expected(1)]]);
    });

    test("writes texels and copies of the framebuffer into an image of blocks", async () => {
        const { bind, blocks, call, ctx, draw, frame, parameter, patch } = setup();
        bind(1);
        parameter(GL.GL_TEXTURE_MAX_LEVEL, 1);
        blocks(8, 8, 0x1F);
        blocks(4, 4, 0x2E, 1);
        const unpacked = ctx.textures.get(1)!.images.map(image => first(unpackTexels(image!.data!, image!.width, image!.height, DXT5))!);
        draw(1);
        patch(4, 4, 4, 4, 9);
        draw(1);
        const [blocky, mixed] = await frame();
        expect(blocky).toEqual([[0x1F, 0x1F, 0x1F, 0x1F], [0x2E]]);
        expect(mixed).toEqual([unpacked[0].map((value, i) => i % 8 > 3 && i > 31 ? 9 : value), unpacked[1]]);
        blocks(4, 4, 0x2E, 1);
        blocks(8, 8, 0x1F);
        draw(1);
        expect(await frame()).toEqual([blocky]);
        call("glCopyTexSubImage2D", GL.GL_TEXTURE_2D, 1, 0, 0, 0, 0, 4, 4);
        draw(1);
        expect(await frame()).toEqual([[unpacked[0], Array<number>(16).fill(COPIED)]]);
        expect(ctx.error).toBe(0);
    });

    test("keeps a copy of the framebuffer that nobody else has", async () => {
        const { bind, copy, ctx, draw, frame, image, parameter, patch } = setup();
        bind(1);
        parameter(GL.GL_TEXTURE_MIN_FILTER, GL.GL_LINEAR);
        image(2, 1, 1);
        draw(1);
        copy(0, 2, 1);
        draw(1);
        expect(await frame()).toEqual([[[1, 1]], [[COPIED, COPIED]]]);
        expect(ctx.textures.get(1)!.images[0]!.data).toBeNull();
        patch(1, 0, 1, 1, 3);
        draw(1);
        copy(0, 1, 1);
        draw(1);
        expect(await frame()).toEqual([[[COPIED, 3]], [[COPIED]]]);
    });

    test("gets everything again when it lost its textures, black where only it had the image", async () => {
        const { bind, copy, draw, frame, image, parameter, store } = setup();
        for (const id of [1, 2]) {
            bind(id);
            parameter(GL.GL_TEXTURE_MIN_FILTER, GL.GL_LINEAR);
            image(1, 1, id);
        }
        copy(0, 1, 1);
        draw(1);
        draw(2);
        expect(await frame()).toEqual([[[1]], [[COPIED]]]);
        (store as unknown as { stored: Map<number, unknown> }).stored.clear();
        draw(1);
        draw(2);
        await frame();
        draw(1);
        draw(2);
        expect(await frame()).toEqual([[[1]], [[0]]]);
        expect(store.lost).toBe(false);
    });

    test("makes levels out of what the base level is at that moment", async () => {
        const { bind, draw, frame, generate, image, patch, store } = setup(), all = (...values: number[]) => values.map((value, level) => Array<number>(16 >> level * 2).fill(value));
        bind(1);
        image(4, 4, 1);
        generate();
        draw(1);
        patch(0, 0, 4, 4, 5);
        draw(1);
        generate();
        patch(0, 0, 4, 4, 7);
        generate();
        draw(1);
        expect(await frame()).toEqual([all(1, 2, 3), all(5, 2, 3), all(7, 8, 9)]);
        draw(1);
        patch(0, 0, 2, 2, 0, 1);
        generate();
        draw(1);
        expect(await frame()).toEqual([all(7, 8, 9), all(7, 8, 9)]);
        patch(0, 0, 4, 4, 9);
        await frame();
        draw(1);
        expect(await frame()).toEqual([all(9, 8, 9)]);
        expect(store.lost).toBe(false);
    });

    test("makes the levels of a cube map side by side, and those of blocks as texels", async () => {
        const { bind, blocks, call, draw, frame, generate, side } = setup();
        call("glBindTexture", GL.GL_TEXTURE_CUBE_MAP, 1);
        for (let i = 0; i < 6; i++) side(i, 2, i * 10);
        generate(GL.GL_TEXTURE_CUBE_MAP);
        bind(2);
        blocks(8, 8, 40);
        generate();
        draw(1);
        draw(2);
        const [cube, unpacked] = await frame();
        expect(cube).toEqual([...[0, 10, 20, 30, 40, 50].map(value => Array(4).fill(value)), ...[1, 11, 21, 31, 41, 51].map(value => [value])]);
        expect(unpacked!.map(level => level.length)).toEqual([64, 16, 4, 1]);
        const base = unpacked![0][0];
        expect(unpacked!.map(level => level[0])).toEqual([base, base + 1, base + 2, base + 3]);
    });

    test("loses made levels with its textures, and gets them from here again", async () => {
        const { bind, draw, frame, generate, image, store } = setup();
        bind(1);
        image(2, 2, 8);
        generate();
        draw(1);
        expect(await frame()).toEqual([[[8, 8, 8, 8], [9]]]);
        (store as unknown as { stored: Map<number, unknown> }).stored.clear();
        for (let i = 0; i < 2; i++) {
            draw(1);
            await frame();
        }
        draw(1);
        expect([await frame(), store.lost]).toEqual([[[[8, 8, 8, 8], [8]]], false]);
    });

    test("has room for rectangles only as long as they come", async () => {
        const { bind, draw, frame, gpu, image, parameter, patch } = setup();
        bind(1);
        parameter(GL.GL_TEXTURE_MIN_FILTER, GL.GL_LINEAR);
        image(64, 64, 1);
        draw(1);
        await frame();
        const rectangles = async (count: number) => {
            for (let i = 0; i < count; i++) patch(0, 0, 64, 63, i);
            draw(1);
            await frame();
        };
        await rectangles(40);
        await rectangles(39);
        await rectangles(1);
        expect(gpu.counts.buffers).toEqual([1 << 20, 1 << 16]);
        for (let i = 0; i < 240; i++) await frame();
        await rectangles(1);
        expect(gpu.counts.buffers).toHaveLength(3);
    });

    if (place !== "here") {
        test("gets only what is new and keeps no second copy", async () => {
            const { bind, draw, frame, image, parameter, patch, sent, texelsBehind } = setup();
            bind(1);
            image(32, 32, 1);
            for (let level = 1; level < 6; level++) image(32 >> level, 32 >> level, 1, level);
            draw(1);
            await frame();
            const levels = (32 * 32 + 16 * 16 + 8 * 8 + 4 * 4 + 2 * 2 + 1) * 4, commands = sent[0] - levels;
            expect(texelsBehind()).toBe(0);
            draw(1);
            patch(0, 0, 1, 1, 2);
            await frame();
            image(16, 16, 3, 1);
            draw(1);
            await frame();
            parameter(GL.GL_TEXTURE_WRAP_S, GL.GL_CLAMP_TO_EDGE);
            draw(1);
            await frame();
            draw(1);
            await frame();
            expect(sent.slice(1).map(bytes => bytes - commands)).toEqual([4, 16 * 16 * 4, 0, 0]);
            // Nothing draws with the new texture yet, so the renderer has to keep the texels.
            bind(2);
            image(8, 8, 1);
            await frame();
            expect(texelsBehind()).toBe(8 * 8 * 4);
        });
    }
});