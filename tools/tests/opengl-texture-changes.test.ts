/**
 * A texture that changes between the draws of a frame. The guest records the whole frame before
 * the renderer runs it, so each draw has to find the texture as it was at that draw.
 * tools/opengl-scenes checks the same with real pixels.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { OpenGLBackendExecutor } from "../../src/worker/backends/webgpu/opengl/opengl-backend-executor";
import {
    CI_COPY_TEX_ID, CI_PROGRAM_TEXTURE_COUNT, CI_PROGRAM_TEXTURES, CI_TEX_ID0, CMD_I32, createOpenGLContext, GLDrawCommandType, type GLTextureObject,
} from "../../src/worker/modules/opengl32/context";
import { countGLPasses } from "../../src/worker/harness/cmds/gl";
import { createImmediateExports } from "../../src/worker/modules/opengl32/immediate";
import { Glu32 } from "../../src/worker/modules/glu32";
import { createStateExports } from "../../src/worker/modules/opengl32/state";
import { createTextureExports } from "../../src/worker/modules/opengl32/texture";
import { isPatch, latestImages } from "../../src/worker/modules/opengl32/texture-changes";
import { OpenGLRemoteExecutor } from "../../src/worker/modules/opengl32/remote-executor";
import { replayOpenGLPacket } from "../../src/worker/modules/opengl32/render-packets";
import * as GL from "../../src/worker/modules/opengl32/constants";

const POINTER = 0x1000;

function guest() {
    const mem = new Uint8Array(0x8000);
    Mem.bind(() => mem);
    const ctx = createOpenGLContext({ getCurrentMemory: () => mem } as never);
    const api = { ...createStateExports(ctx), ...createImmediateExports(ctx), ...createTextureExports(ctx) };
    const call = (name: string, ...args: number[]) => api[name](null as never, mem, args);
    const parameter = (name: number, value: number) => call("glTexParameteri", GL.GL_TEXTURE_2D, name, value);
    return {
        ctx, call, parameter, changes: ctx.commands.textureChanges,
        bind: (id: number) => call("glBindTexture", GL.GL_TEXTURE_2D, id),
        /** Every texel gets the same value in all four components. */
        image(width: number, height: number, value: number) {
            mem.fill(value, POINTER, POINTER + width * height * 4);
            call("glTexImage2D", GL.GL_TEXTURE_2D, 0, GL.GL_RGBA, width, height, 0, GL.GL_RGBA, GL.GL_UNSIGNED_BYTE, POINTER);
        },
        patch(x: number, y: number, width: number, height: number, value: number) {
            mem.fill(value, POINTER, POINTER + Math.abs(width * height) * 4);
            call("glTexSubImage2D", GL.GL_TEXTURE_2D, 0, x, y, width, height, GL.GL_RGBA, GL.GL_UNSIGNED_BYTE, POINTER);
        },
        remove(id: number) {
            mem.set([id, 0, 0, 0], POINTER);
            call("glDeleteTextures", 1, POINTER);
        },
        draw: (id: number) => { ctx.commands.i32[ctx.commands.alloc(GLDrawCommandType.DRAW) * CMD_I32 + CI_TEX_ID0] = id; },
        triangle() {
            call("glBegin", GL.GL_TRIANGLES);
            for (let i = 0; i < 3; i++) call("glVertex2i", i, i & 1);
            call("glEnd");
        },
    };
}
const texels = (data: Uint8Array | null | undefined) => data && Array.from(data).filter((_, i) => i % 4 === 0);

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
        expect(texels(changes.bases.get(1)!.data)).toEqual([1, 1]);
        expect(changes.list.map(change => isPatch(change)
            ? [change.at, "patch", change.x, change.width, texels(change.rgba)]
            : [change.at, change.image ? "image" : "parameters", change.object?.wrapS, texels(change.object?.data)])).toEqual([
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

    test("joins the changes between two draws", () => {
        const { bind, changes, draw, image, parameter, patch } = guest();
        bind(1);
        image(2, 1, 1);
        draw(1);
        parameter(GL.GL_TEXTURE_MAG_FILTER, GL.GL_NEAREST);
        image(2, 1, 2);
        patch(0, 0, 1, 1, 3);
        parameter(GL.GL_TEXTURE_WRAP_T, GL.GL_CLAMP_TO_EDGE);
        parameter(GL.GL_TEXTURE_WRAP_T, GL.GL_CLAMP_TO_EDGE);
        expect(changes.list).toHaveLength(1);
        expect(changes.list[0]).toMatchObject({ at: 1, image: true, object: { magFilter: GL.GL_NEAREST, wrapT: GL.GL_CLAMP_TO_EDGE, gpuVersion: 3 } });
        expect(texels((changes.list[0] as { object: GLTextureObject }).object.data)).toEqual([3, 2]);
        expect(texels(changes.bases.get(1)!.data)).toEqual([1, 1]);
    });

    test("leaves the image to the renderer that already has it, and counts copies of the framebuffer as uses", () => {
        const { bind, changes, ctx, draw, image, patch } = guest();
        bind(1);
        image(2, 1, 1);
        const texture = ctx.textures.get(1)!, before = texture.data;
        texture.dirty = false;
        ctx.commands.i32[ctx.commands.alloc(GLDrawCommandType.COPY_TEX_IMAGE) * CMD_I32 + CI_COPY_TEX_ID] = 1;
        patch(0, 0, 1, 1, 2);
        expect(changes.bases.get(1)!.data).toBeNull();
        expect(changes.list).toHaveLength(1);
        expect(texture.data).toBe(before);
        draw(1);
        patch(0, 0, 2, 1, 3);
        expect(changes.list[1]).toMatchObject({ at: 2, image: true });
        expect([...latestImages(changes)].map(([id, data]) => [id, texels(data)])).toEqual([[1, [3, 3]]]);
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
        ctx.process.getCurrentMemory().fill(2, POINTER, POINTER + 4);
        glu.exports["gluBuild2DMipmaps"]!(null as never, null as never, [GL.GL_TEXTURE_2D, GL.GL_RGBA, 1, 1, GL.GL_RGBA, GL.GL_UNSIGNED_BYTE, POINTER]);
        expect(changes.list).toMatchObject([{ at: 1, image: true, object: { data: new Uint8Array(4).fill(2) } }]);
        expect(texels(changes.bases.get(1)!.data)).toEqual([1]);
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
        expect(texels(ctx.textures.get(1)!.data)).toEqual([1, 1, 1, 1]);
    });
});

describe("the changes in a packet", () => {
    const spies: { mockRestore(): void }[] = [];
    afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });

    /** A render worker without a graphics card: it keeps what executeFrame finds. */
    function split() {
        const game = guest();
        const sent: number[] = [], seen: { textures: Map<number, GLTextureObject>; bases: Map<number, GLTextureObject> }[] = [];
        spies.push(spyOn(OpenGLBackendExecutor.prototype, "executeFrame").mockImplementation(({ textures, commands }) => {
            seen.push({ textures, bases: structuredClone(commands.textureChanges.bases) as Map<number, GLTextureObject> });
            return true;
        }));
        const backend = {} as never;
        const client = {
            packet: async (_api: string, at: number, packet: never, transfer: Transferable[]) => {
                sent.push(transfer.reduce<number>((sum, item) => sum + (item as ArrayBuffer).byteLength, 0));
                return (await replayOpenGLPacket(backend, null, at, structuredClone(packet, { transfer }))).value;
            },
        };
        const executor = new OpenGLRemoteExecutor(backend, Promise.resolve(client as never), () => true);
        executor.setDrawableSize(4, 4);
        return {
            ...game, sent, seen,
            async frame() {
                const { ctx } = game;
                await executor.executeFrame({ commands: ctx.commands, vertArena: ctx.vertArena.data, usedVertices: 0, textures: ctx.textures }, undefined, false);
                ctx.commands.reset();
            },
        };
    }

    test("leave both sides with the same image", async () => {
        const { bind, ctx, draw, frame, image, parameter, patch, seen } = split();
        bind(1);
        image(2, 1, 1);
        draw(1);
        patch(0, 0, 1, 1, 2);
        await frame();
        expect(texels(seen[0].textures.get(1)!.data)).toEqual([2, 1]);

        draw(1);
        patch(1, 0, 1, 1, 3);
        draw(1);
        parameter(GL.GL_TEXTURE_WRAP_S, GL.GL_CLAMP_TO_EDGE);
        await frame();
        expect(texels(seen[1].bases.get(1)!.data)).toEqual([2, 1]);
        expect(seen[1].textures.get(1)).toMatchObject({ wrapS: GL.GL_CLAMP_TO_EDGE, gpuVersion: 3 });

        draw(1);
        image(1, 1, 4);
        await frame();
        for (const [i, expected] of [[1, [4]], [2, [4]]] as const) expect(texels(seen[i].textures.get(1)!.data)).toEqual([...expected]);
        expect(texels(ctx.textures.get(1)!.data)).toEqual([4]);
        expect(ctx.textures.get(1)!.dirty).toBe(false);
    });

    test("send only the rectangle of an image that the worker has", async () => {
        const { bind, draw, frame, image, patch, seen, sent } = split();
        bind(1);
        image(32, 32, 1);
        draw(1);
        await frame();
        const commands = sent[0] - 32 * 32 * 4;
        draw(1);
        patch(0, 0, 1, 1, 2);
        await frame();
        expect(sent[1]).toBe(commands + 4);
        expect(texels(seen[1].textures.get(1)!.data)!.slice(0, 2)).toEqual([2, 1]);
    });
});