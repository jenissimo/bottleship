/** glGenerateMipmap and GL_GENERATE_MIPMAP: which levels a call asks for. What they look like is in tools/opengl-scenes/mipmaps.ts. */
import { afterEach, describe, expect, test } from "bun:test";
import { mipmapShader } from "../../src/worker/backends/webgpu/opengl/opengl-mipmaps";
import { countGLPasses } from "../../src/worker/harness/cmds/gl";
import * as GL from "../../src/worker/modules/opengl32/constants";
import { CI_MIPMAPS_REPEATED, CMD_I32, GLDrawCommandType } from "../../src/worker/modules/opengl32/context";
import { forgetTextures } from "../../src/worker/modules/opengl32/texture-object";
import { probeOfflineWgslValidator, validateWgslOffline } from "../d3d9-parity/wgsl-validator";
import { COLOR, newerContext, OUT, resetNewerContexts, RGBA, TEXTURE_2D, UNSIGNED_BYTE } from "./helpers/opengl-objects-rig";
import { openGLRig } from "./helpers/opengl-rig";
import { useWebGpuFlags } from "./helpers/scoped-globals";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import { newStore, textureGpu } from "./helpers/texture-gpu";

preserveMemBinding();
useWebGpuFlags("GPUBufferUsage", "GPUTextureUsage");
afterEach(resetNewerContexts);

const CUBE = GL.GL_TEXTURE_CUBE_MAP, SIDE = GL.GL_TEXTURE_CUBE_MAP_POSITIVE_X, TEXELS = 0x4000, DXT1 = GL.GL_COMPRESSED_RGB_S3TC_DXT1_EXT;
const validator = probeOfflineWgslValidator();

function setup() {
    const g = newerContext(), bound = (target = TEXTURE_2D): number => { const id = g.name("Textures"); g.call("glBindTexture", target, id); return id; };
    const image = (width: number, height: number, level = 0, target = TEXTURE_2D, format = RGBA) => g.call("glTexImage2D", target, level, format, width, height, 0, RGBA, UNSIGNED_BYTE, TEXELS);
    return {
        ...g, bound, image,
        parameter: (name: number, value: number, target = TEXTURE_2D) => g.call("glTexParameteri", target, name, value),
        generate: (target = TEXTURE_2D) => g.call("glGenerateMipmap", target),
        sizes: (id: number) => g.ctx.textures.get(id)!.images.map(level => level && [level.width, level.height]),
        /** Texture, images of a level, first side, end of the sides, base level, last level, and whether a later record makes the same. */
        made: () => g.records().filter(({ type }) => type === GLDrawCommandType.MIPMAPS).map(({ I }) => [...I.subarray(1, CI_MIPMAPS_REPEATED + 1)]),
    };
}

describe("glGenerateMipmap", () => {
    test("asks for every level down to a single texel", () => {
        const { bound, ctx, generate, image, made, error, sizes } = setup(), id = bound();
        image(12, 5, 0, TEXTURE_2D, GL.GL_RGB);
        generate();
        expect(sizes(id)).toEqual([[12, 5], [6, 2], [3, 1], [1, 1]]);
        expect(ctx.textures.get(id)!.images.map(level => [level!.internalFormat, level!.data !== null])).toEqual([[GL.GL_RGB, true], [GL.GL_RGB, false], [GL.GL_RGB, false], [GL.GL_RGB, false]]);
        expect([made(), error()]).toEqual([[[id, 1, 0, 1, 0, 3, 0]], 0]);
    });

    test("begins at the base level and ends at the last one", () => {
        const { bound, generate, image, made, parameter, sizes } = setup(), id = bound();
        image(64, 64);
        image(8, 8, 1);
        parameter(GL.GL_TEXTURE_BASE_LEVEL, 1);
        parameter(GL.GL_TEXTURE_MAX_LEVEL, 2);
        generate();
        expect([sizes(id), made()]).toEqual([[[64, 64], [8, 8], [4, 4]], [[id, 1, 0, 1, 1, 2, 0]]]);
        // Nothing is behind the last level.
        parameter(GL.GL_TEXTURE_MAX_LEVEL, 1);
        generate();
        expect(made()).toHaveLength(1);
    });

    test("leaves out a texture without an image or with one texel, and refuses other targets and cube maps without their sides", () => {
        const { bound, call, error, generate, image, made } = setup();
        generate();
        bound();
        generate();
        image(1, 1);
        generate();
        expect([made(), error()]).toEqual([[], 0]);
        generate(SIDE);
        expect(error()).toBe(GL.GL_INVALID_ENUM);
        generate(CUBE);
        expect(error()).toBe(GL.GL_INVALID_OPERATION);
        const cube = bound(CUBE);
        for (let side = 0; side < 6; side++) {
            generate(CUBE);
            expect(error()).toBe(GL.GL_INVALID_OPERATION);
            image(4, 4, 0, SIDE + side);
        }
        generate(CUBE);
        expect([made(), error()]).toEqual([[[cube, 6, 0, 6, 0, 2, 0]], 0]);
        for (const [size, format] of [[2, RGBA], [4, GL.GL_RGB]]) {
            image(size, size, 0, SIDE + 3, format);
            generate(CUBE);
            expect(error()).toBe(GL.GL_INVALID_OPERATION);
        }
        call("glBindTexture", CUBE, 0);
        generate(CUBE);
        expect(error()).toBe(GL.GL_INVALID_OPERATION);
    });

    test("does the work once where nothing reads the levels in between", () => {
        const { bound, call, ctx, generate, image, made, triangle } = setup(), id = bound(), other = bound();
        image(4, 4);
        generate();
        call("glBindTexture", TEXTURE_2D, id);
        image(8, 8);
        const change = () => call("glTexSubImage2D", TEXTURE_2D, 0, 0, 0, 2, 2, RGBA, UNSIGNED_BYTE, TEXELS), repeated = () => made().map(record => record[6]);
        for (let i = 0; i < 3; i++) { change(); generate(); }
        expect([made().map(([texture]) => texture), repeated()]).toEqual([[other, id, id, id], [0, 1, 1, 0]]);
        expect(countGLPasses({ count: ctx.commands.count, i32: ctx.commands.i32, textureChanges: [] }).all).toBe(2 + 3);
        call("glEnable", TEXTURE_2D);
        triangle();
        generate();
        expect(repeated()).toEqual([0, 1, 1, 0, 0]);
        // Fewer levels are not the same.
        call("glTexParameteri", TEXTURE_2D, GL.GL_TEXTURE_MAX_LEVEL, 2);
        generate();
        expect(repeated()).toEqual([0, 1, 1, 0, 0, 0]);
    });

    test("runs while a display list is made", () => {
        const { bound, call, generate, image, made } = setup();
        bound();
        image(4, 4);
        call("glNewList", 1, 0x1300);
        generate();
        expect(made()).toHaveLength(1);
        call("glEndList");
        call("glCallList", 1);
        expect(made()).toHaveLength(1);
    });

    test("is no function of a plain context", () => {
        const r = openGLRig();
        r.makeCurrent(r.call("wglCreateContext", 0xdc));
        expect(r.procAddress("glGenerateMipmap")).toBe(0);
    });
});

describe("GL_GENERATE_MIPMAP", () => {
    const withLevels = () => {
        const g = setup(), id = g.bound();
        // Copies of the window are for a renderer.
        g.ctx.executor = {} as never;
        g.image(8, 8);
        g.parameter(GL.GL_GENERATE_MIPMAP, 1);
        const after = (name: string, ...args: number[]) => { const before = g.made().length; g.call(name, ...args); return g.made().slice(before); };
        return { ...g, id, after };
    };

    test("has every call that changes the base level make the levels behind it", () => {
        const { after, id, made, error } = withLevels(), all = (last: number) => [[id, 1, 0, 1, 0, last, 0]];
        expect(made()).toEqual([]);
        expect(after("glTexImage2D", TEXTURE_2D, 0, RGBA, 16, 4, 0, RGBA, UNSIGNED_BYTE, TEXELS)).toEqual(all(4));
        expect(after("glTexImage2D", TEXTURE_2D, 0, RGBA, 4, 4, 0, RGBA, UNSIGNED_BYTE, 0)).toEqual(all(2));
        expect(after("glTexSubImage2D", TEXTURE_2D, 0, 1, 1, 2, 2, RGBA, UNSIGNED_BYTE, TEXELS)).toEqual(all(2));
        expect(after("glCopyTexSubImage2D", TEXTURE_2D, 0, 0, 0, 0, 0, 2, 2)).toEqual(all(2));
        expect(after("glCopyTexImage2D", TEXTURE_2D, 0, RGBA, 0, 0, 8, 8, 0)).toEqual(all(3));
        expect(after("glCompressedTexImage2D", TEXTURE_2D, 0, DXT1, 4, 4, 0, 8, TEXELS)).toEqual(all(2));
        expect(after("glCompressedTexSubImage2D", TEXTURE_2D, 0, 0, 0, 4, 4, DXT1, 8, TEXELS)).toEqual(all(2));
        expect(error()).toBe(0);
    });

    test("does nothing for other levels, for a drawn image and after it is off", () => {
        const { after, attach, id, image, made, object, parameter, triangle } = withLevels();
        image(4, 4, 1);
        object();
        attach(COLOR, id);
        triangle();
        expect(made()).toEqual([]);
        parameter(GL.GL_TEXTURE_BASE_LEVEL, 1);
        // The last level holds for glGenerateMipmap only.
        parameter(GL.GL_TEXTURE_MAX_LEVEL, 1);
        expect(after("glTexSubImage2D", TEXTURE_2D, 1, 0, 0, 1, 1, RGBA, UNSIGNED_BYTE, TEXELS)).toEqual([[id, 1, 0, 1, 1, 3, 0]]);
        expect(after("glTexSubImage2D", TEXTURE_2D, 0, 0, 0, 1, 1, RGBA, UNSIGNED_BYTE, TEXELS)).toEqual([]);
        parameter(GL.GL_GENERATE_MIPMAP, 0);
        expect(after("glTexSubImage2D", TEXTURE_2D, 1, 0, 0, 1, 1, RGBA, UNSIGNED_BYTE, TEXELS)).toEqual([]);
    });

    test("makes the levels of one side of a cube map", () => {
        const { bound, image, made, parameter } = setup(), id = bound(CUBE);
        parameter(GL.GL_GENERATE_MIPMAP, 1, CUBE);
        image(4, 4, 0, SIDE + 2);
        image(2, 2, 0, SIDE + 5);
        expect(made()).toEqual([[id, 6, 2, 3, 0, 2, 0], [id, 6, 5, 6, 0, 1, 0]]);
    });

    test("is a parameter of the texture that belongs to GL_TEXTURE_BIT", () => {
        const { call, mem, parameter, view } = withLevels(), value = () => { mem.fill(0xEE, OUT, OUT + 4); call("glGetTexParameteriv", TEXTURE_2D, GL.GL_GENERATE_MIPMAP, OUT); return view.getInt32(OUT, true); };
        expect(value()).toBe(1);
        call("glPushAttrib", GL.GL_TEXTURE_BIT);
        parameter(GL.GL_GENERATE_MIPMAP, 0);
        expect(value()).toBe(0);
        call("glPopAttrib");
        expect(value()).toBe(1);
        const r = openGLRig();
        r.makeCurrent(r.call("wglCreateContext", 0xdc));
        r.call("glTexParameteri", TEXTURE_2D, GL.GL_GENERATE_MIPMAP, 1);
        r.call("glTexImage2D", TEXTURE_2D, 0, RGBA, 4, 4, 0, RGBA, UNSIGNED_BYTE, TEXELS);
        r.view.setInt32(OUT, 77, true);
        r.call("glGetTexParameteriv", TEXTURE_2D, GL.GL_GENERATE_MIPMAP, OUT);
        const { i32, count } = r.context().commands;
        expect([r.view.getInt32(OUT, true), Array.from({ length: count }, (_, c) => i32[c * CMD_I32]).includes(GLDrawCommandType.MIPMAPS)]).toEqual([77, false]);
    });
});

describe("made levels in the renderer", () => {
    const encoder = { beginRenderPass: () => ({ end() {} }), copyTextureToTexture() {}, copyBufferToTexture() {} };

    test("are not lost while the texture is drawn to before the record that makes them", () => {
        const { ctx, bound, generate, image, triangle } = setup(), id = bound(), gpu = textureGpu(), store = newStore(gpu), open = () => encoder as never;
        image(4, 4);
        store.begin(ctx.textures, ctx.commands.textureChanges);
        expect(store.target(id, 0, false, open)).not.toBeNull();
        triangle();
        ctx.commands.reset();
        generate();
        store.begin(ctx.textures, ctx.commands.textureChanges);
        expect([store.target(id, 0, false, open) !== null, store.lost]).toEqual([true, false]);
        // A command that reads one of them, or a draw, is another matter.
        store.source(id, 1, open);
        expect(store.lost).toBe(true);
        store.begin(ctx.textures, ctx.commands.textureChanges);
        store.texture(id);
        expect(store.lost).toBe(true);
        store.begin(ctx.textures, ctx.commands.textureChanges);
        expect(store.targets(id, [1, 2], true, open)?.map(({ mipLevel, width }) => [mipLevel, width])).toEqual([[1, 2], [2, 1]]);
        store.texture(id);
        expect(store.lost).toBe(false);
    });

    test("come from the level above them when the renderer lost its copies", () => {
        const { ctx, bound, generate, image, mem } = setup(), id = bound();
        [10, 20, 60, 30, 40, 50].forEach((value, i) => mem.fill(value, TEXELS + i * 4, TEXELS + i * 4 + 4));
        image(3, 2);
        generate();
        const { images } = ctx.textures.get(id)!;
        forgetTextures(ctx.textures.values());
        // The average of all six: every texel has the same part.
        expect(images.map(level => [level!.width, level!.data![0], level!.dirty])).toEqual([[3, 10, true], [1, 35, true]]);
        images[1]!.data = null;
        images[0]!.data = null;
        forgetTextures(ctx.textures.values());
        expect(images.map(level => level!.data![0])).toEqual([0, 0]);
    });

    test("are part of what the executor counts", () => {
        const { ctx, bound, generate, image } = setup();
        bound();
        image(4, 4);
        generate();
        const { count, i32 } = ctx.commands, passes = () => countGLPasses({ count, i32, textureChanges: [] }).all;
        expect(passes()).toBe(2);
        i32[(count - 1) * CMD_I32 + CI_MIPMAPS_REPEATED] = 1;
        expect(passes()).toBe(0);
    });

    test.skipIf(!validator.available)("have a valid shader for colours and one for depth", () => {
        for (const isDepth of [false, true]) expect(validateWgslOffline(mipmapShader(isDepth), validator)).toMatchObject({ status: "passed" });
    });
});
