/** Textures of one and of three dimensions. tools/opengl-scenes/volume-textures.ts compares their pictures. */
import { describe, expect, test } from "bun:test";
import { OpenGLContext, CMD_I32, CI_TEX_ID0, GLDrawCommandType } from "../../src/worker/modules/opengl32/context";
import * as GL from "../../src/worker/modules/opengl32/constants";
import { scaleTexels, scaleVolume } from "../../src/worker/modules/opengl32/mipmaps";
import { isPatch } from "../../src/worker/modules/opengl32/texture-changes";
import { levelsInUse, mipChainOf, TextureTarget, type GLTextureObject } from "../../src/worker/modules/opengl32/texture-object";
import { Glu32 } from "../../src/worker/modules/glu32";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import { useWebGpuFlags } from "./helpers/scoped-globals";
import { COPIED, newStore, renderBatch, textureGpu } from "./helpers/texture-gpu";

preserveMemBinding();
useWebGpuFlags("GPUBufferUsage", "GPUTextureUsage");

const DATA = 0x1000, OUT = 0x4000, D1 = 0x0DE0, D3 = 0x806F, { GL_RGBA, GL_UNSIGNED_BYTE, GL_TEXTURE_2D } = GL;

function rig() {
    const r = openGLRig(["glGenerateMipmap"]);
    r.makeCurrent(r.call("wglCreateContext", 0xdc));
    const ctx = r.context(), value = (name: string, ...args: number[]): number => { r.call(name, ...args, OUT); return r.view.getInt32(OUT, true); };
    return {
        ...r, ctx, value,
        error: () => r.call("glGetError"),
        texture: (id: number): GLTextureObject => ctx.textures.get(id)!,
        size: (target: number, level = 0) => [GL.GL_TEXTURE_WIDTH, GL.GL_TEXTURE_HEIGHT, 0x8071].map(name => value("glGetTexLevelParameteriv", target, level, name)),
        /** Every texel gets the number of its slice plus `value` in all components. */
        volume(width: number, height: number, depth: number, value: number, level = 0) {
            const slice = width * height * 4;
            for (let z = 0; z < depth; z++) r.mem.fill(value + z, DATA + z * slice, DATA + (z + 1) * slice);
            r.call("glTexImage3D", D3, level, GL_RGBA, width, height, depth, 0, GL_RGBA, GL_UNSIGNED_BYTE, DATA);
        },
        part(x: number, y: number, z: number, width: number, height: number, depth: number, value: number) {
            r.mem.fill(value, DATA, DATA + Math.max(0, width * height * depth) * 4);
            r.call("glTexSubImage3D", D3, 0, x, y, z, width, height, depth, GL_RGBA, GL_UNSIGNED_BYTE, DATA);
        },
        draw: (id: number) => { ctx.commands.i32[ctx.commands.alloc(GLDrawCommandType.DRAW) * CMD_I32 + CI_TEX_ID0] = id; },
    };
}
const first = (data: Uint8Array | null | undefined) => data && Array.from(data).filter((_, i) => i % 4 === 0);
const texels = (texture: GLTextureObject, level = 0) => first(texture.images[level]?.data);
const store = (ctx: OpenGLContext, values: Partial<OpenGLContext>) => Object.assign(ctx, values);

describe("a volume", () => {
    test("keeps its slices, and a part goes through several of them", () => {
        const r = rig();
        r.call("glBindTexture", D3, 5);
        r.volume(2, 1, 3, 10);
        expect(r.texture(5)).toMatchObject({ target: TextureTarget.D3, images: [{ width: 2, height: 1, depth: 3 }] });
        expect(texels(r.texture(5))).toEqual([10, 10, 11, 11, 12, 12]);
        r.part(1, 0, 1, 1, 1, 2, 77);
        expect(texels(r.texture(5))).toEqual([10, 10, 11, 77, 12, 77]);
        expect([r.size(D3), r.error()]).toEqual([[2, 1, 3], 0]);
        // It is the texture of its own target alone.
        expect([r.value("glGetIntegerv", 0x806A), r.value("glGetIntegerv", 0x8069), r.size(GL_TEXTURE_2D)]).toEqual([5, 0, [0, 0, 0]]);
    });

    test("comes from an image with rows and slices around it", () => {
        const r = rig(), all = Uint8Array.from({ length: 4 * 3 * 3 }, (_, i) => i), read = () => first(r.texture(5).images[0]!.data);
        r.call("glBindTexture", D3, 5);
        r.mem.set(all, DATA);
        store(r.ctx, { unpackAlignment: 1, unpackRowLength: 4, unpackImageHeight: 3, unpackSkipPixels: 1, unpackSkipRows: 1, unpackSkipImages: 1 });
        r.call("glTexImage3D", D3, 0, GL.GL_LUMINANCE, 2, 2, 2, 0, GL.GL_LUMINANCE, GL_UNSIGNED_BYTE, DATA);
        const want = [17, 18, 21, 22, 29, 30, 33, 34];
        expect(read()).toEqual(want);
        // The same as the inner part of an image with a border.
        store(r.ctx, { unpackRowLength: 0, unpackImageHeight: 0, unpackSkipPixels: 0, unpackSkipRows: 0, unpackSkipImages: 0 });
        r.mem.set(Uint8Array.from({ length: 4 * 4 * 4 }, (_, i) => i), DATA);
        r.call("glTexImage3D", D3, 0, GL.GL_LUMINANCE, 4, 4, 4, 1, GL.GL_LUMINANCE, GL_UNSIGNED_BYTE, DATA);
        expect([read(), r.size(D3)]).toEqual([[21, 22, 25, 26, 37, 38, 41, 42], [2, 2, 2]]);
        // Images of two dimensions do not know the state of slices.
        store(r.ctx, { unpackImageHeight: 9, unpackSkipImages: 9 });
        r.call("glBindTexture", GL_TEXTURE_2D, 6);
        r.call("glTexImage2D", GL_TEXTURE_2D, 0, GL.GL_LUMINANCE, 2, 2, 0, GL.GL_LUMINANCE, GL_UNSIGNED_BYTE, DATA);
        expect(texels(r.texture(6))).toEqual([0, 1, 2, 3]);
    });

    test("goes back to the program with the state of its slices", () => {
        const r = rig();
        r.call("glBindTexture", D3, 5);
        r.volume(1, 2, 2, 10);
        r.mem.fill(1, OUT, OUT + 64);
        store(r.ctx, { packImageHeight: 3, packSkipImages: 1, packAlignment: 1 });
        r.call("glGetTexImage", D3, 0, GL.GL_LUMINANCE, GL_UNSIGNED_BYTE, OUT);
        expect([[...r.mem.subarray(OUT, OUT + 9)], r.error()]).toEqual([[1, 1, 1, 30, 30, 1, 33, 33, 1], 0]);
        r.call("glGetTexImage", D3, 0, GL.GL_RED, GL_UNSIGNED_BYTE, OUT);
        expect([...r.mem.subarray(OUT, OUT + 9)]).toEqual([1, 1, 1, 10, 10, 1, 11, 11, 1]);
    });

    test("in a list keeps its texels with the state of that moment", () => {
        const r = rig();
        r.mem.set(Uint8Array.from({ length: 24 }, (_, i) => i), DATA);
        store(r.ctx, { unpackAlignment: 1, unpackImageHeight: 3, unpackSkipImages: 1 });
        r.call("glNewList", 1, 0x1300);
        r.call("glTexImage3D", D3, 0, GL.GL_LUMINANCE, 2, 2, 2, 0, GL.GL_LUMINANCE, GL_UNSIGNED_BYTE, DATA);
        r.call("glEndList");
        r.mem.fill(0, DATA, DATA + 24);
        r.call("glBindTexture", D3, 5);
        r.call("glCallList", 1);
        expect([texels(r.texture(5)), r.error()]).toEqual([[6, 7, 8, 9, 12, 13, 14, 15], 0]);
    });

    test("errors", () => {
        const r = rig(), image = (...args: number[]) => { r.call("glTexImage3D", ...args); return r.error(); };
        r.call("glBindTexture", D3, 5);
        expect(image(GL_TEXTURE_2D, 0, GL_RGBA, 1, 1, 1, 0, GL_RGBA, GL_UNSIGNED_BYTE, 0)).toBe(GL.GL_INVALID_ENUM);
        expect(image(D3, -1, GL_RGBA, 1, 1, 1, 0, GL_RGBA, GL_UNSIGNED_BYTE, 0)).toBe(GL.GL_INVALID_VALUE);
        expect(image(D3, 12, GL_RGBA, 1, 1, 1, 0, GL_RGBA, GL_UNSIGNED_BYTE, 0)).toBe(GL.GL_INVALID_VALUE);
        expect(image(D3, 0, GL_RGBA, 1, 1, 4096, 0, GL_RGBA, GL_UNSIGNED_BYTE, 0)).toBe(GL.GL_INVALID_VALUE);
        expect(image(D3, 0, GL_RGBA, 1, 1, -1, 0, GL_RGBA, GL_UNSIGNED_BYTE, 0)).toBe(GL.GL_INVALID_VALUE);
        expect(image(D3, 0, GL_RGBA, 1, 1, 1, 2, GL_RGBA, GL_UNSIGNED_BYTE, 0)).toBe(GL.GL_INVALID_VALUE);
        r.part(0, 0, 0, 1, 1, 1, 1);
        expect(r.error()).toBe(GL.GL_INVALID_OPERATION);
        r.volume(2, 2, 2, 10);
        for (const [z, depth] of [[-1, 1], [1, 2], [0, -1]]) {
            r.part(0, 0, z, 1, 1, depth, 1);
            expect(r.error()).toBe(GL.GL_INVALID_VALUE);
        }
        r.part(0, 0, 2, 1, 1, 0, 1);
        expect([r.error(), texels(r.texture(5))]).toEqual([0, [10, 10, 10, 10, 11, 11, 11, 11]]);
        r.call("glTexImage2D", D3, 0, GL_RGBA, 1, 1, 0, GL_RGBA, GL_UNSIGNED_BYTE, 0);
        expect(r.error()).toBe(GL.GL_INVALID_ENUM);
        r.call("glCompressedTexImage2D", D3, 0, GL.GL_COMPRESSED_RGBA_S3TC_DXT5_EXT, 4, 4, 0, 16, DATA);
        expect(r.error()).toBe(GL.GL_INVALID_ENUM);
    });

    test("a proxy says whether one fits", () => {
        const r = rig(), ask = (target: number, ...sizes: number[]) => {
            r.call(`glTexImage${sizes.length}D`, target, 0, GL_RGBA, ...sizes, 0, GL_RGBA, GL_UNSIGNED_BYTE, 0);
            return [r.size(target), r.error()];
        };
        expect(ask(0x8070, 64, 32, 16)).toEqual([[64, 32, 16], 0]);
        expect(ask(0x8070, 64, 32, 4096)).toEqual([[0, 0, 0], 0]);
        expect(ask(0x8063, 64)).toEqual([[64, 1, 1], 0]);
        expect(ask(0x8064, 64, 32)).toEqual([[64, 32, 1], 0]);
        r.call("glTexImage3D", 0x8064, 0, GL_RGBA, 1, 1, 1, 0, GL_RGBA, GL_UNSIGNED_BYTE, 0);
        expect(r.error()).toBe(GL.GL_INVALID_ENUM);
    });
});

describe("levels of a volume", () => {
    test("are complete with half of the slices on every level", () => {
        const r = rig(), used = () => { const chain = mipChainOf(r.texture(5), true)!; return [chain.count, levelsInUse(r.texture(5), chain)?.count]; };
        r.call("glBindTexture", D3, 5);
        r.volume(1, 1, 5, 0);
        r.volume(1, 1, 2, 0, 1);
        expect(used()).toEqual([2, undefined]);
        r.volume(1, 1, 2, 0, 2);
        expect(used()).toEqual([2, undefined]);
        r.volume(1, 1, 1, 0, 2);
        expect(used()).toEqual([3, 3]);
        r.call("glTexParameteri", D3, GL.GL_TEXTURE_BASE_LEVEL, 1);
        expect(used()).toEqual([3, 2]);
    });

    test("are made slice by slice, and between slices", () => {
        const slice = (value: number) => new Uint8Array(4).fill(value);
        expect(first(scaleVolume(new Uint8Array([...slice(10), ...slice(20), ...slice(60), ...slice(0)]), { width: 1, height: 1, depth: 4 }, { width: 1, height: 1, depth: 2 }))).toEqual([15, 30]);
        // Of five slices the middle one belongs to both.
        expect(first(scaleVolume(new Uint8Array([10, 20, 30, 40, 50].flatMap(value => [...slice(value)])), { width: 1, height: 1, depth: 5 }, { width: 1, height: 1, depth: 2 }))).toEqual([18, 42]);
        const flat = Uint8Array.from({ length: 4 * 4 * 4 }, (_, i) => i * 3);
        expect(scaleVolume(flat, { width: 4, height: 4, depth: 1 }, { width: 2, height: 2, depth: 1 })).toEqual(scaleTexels(flat, 4, 4, 2, 2));
    });
});

describe("a line", () => {
    test("is an image one texel high", () => {
        const r = rig(), bytes = (...values: number[]) => r.mem.set(values.flatMap(value => [value, value, value, value]), DATA);
        r.call("glBindTexture", D1, 7);
        bytes(0, 1, 2, 3, 0);
        r.call("glTexImage1D", D1, 0, GL_RGBA, 5, 1, GL_RGBA, GL_UNSIGNED_BYTE, DATA);
        expect([texels(r.texture(7)), r.size(D1), r.error()]).toEqual([[1, 2, 3], [3, 1, 1], 0]);
        bytes(9);
        r.call("glTexSubImage1D", D1, 0, 2, 1, GL_RGBA, GL_UNSIGNED_BYTE, DATA);
        expect(texels(r.texture(7))).toEqual([1, 2, 9]);
        r.call("glTexSubImage1D", D1, 0, 2, 2, GL_RGBA, GL_UNSIGNED_BYTE, DATA);
        expect(r.error()).toBe(GL.GL_INVALID_VALUE);
        r.call("glTexImage1D", GL_TEXTURE_2D, 0, GL_RGBA, 1, 0, GL_RGBA, GL_UNSIGNED_BYTE, DATA);
        expect(r.error()).toBe(GL.GL_INVALID_ENUM);
    });

    test("gets its levels from gluBuild1DMipmaps", () => {
        const r = rig(), glu = new Glu32(), build = (name: string, ...args: number[]) => glu.exports[name]!(null as never, r.mem, args);
        glu.initialize({ getCurrentMemory: () => r.mem, getModule: () => ({ getContext: () => r.ctx }) } as never);
        r.call("glBindTexture", D1, 7);
        r.mem.set([10, 20, 40, 60], DATA);
        expect(build("gluBuild1DMipmaps", D1, GL.GL_LUMINANCE, 4, GL.GL_LUMINANCE, GL_UNSIGNED_BYTE, DATA)).toBe(0);
        expect([0, 1, 2].map(level => texels(r.texture(7), level))).toEqual([[10, 20, 40, 60], [15, 50], [33]]);
        expect(build("gluBuild1DMipmaps", D1, GL.GL_LUMINANCE, 0, GL.GL_LUMINANCE, GL_UNSIGNED_BYTE, DATA)).toBe(100901);
        build("gluBuild2DMipmaps", D1, GL.GL_LUMINANCE, 1, 1, GL.GL_LUMINANCE, GL_UNSIGNED_BYTE, DATA);
        expect(texels(r.texture(7))).toHaveLength(4);
    });
});

describe("the renderer", () => {
    function rendered() {
        const r = rig(), gpu = textureGpu(), textures = newStore(gpu), run = () => { const drawn = renderBatch(gpu, textures, r.ctx.textures, r.ctx.commands); r.ctx.commands.reset(); return drawn; };
        r.call("glBindTexture", D3, 5);
        r.call("glTexParameteri", D3, GL.GL_TEXTURE_MIN_FILTER, GL.GL_NEAREST);
        return { ...r, gpu, run, executor: () => { r.ctx.executor = {} as never; } };
    }

    test("every draw finds the slices as they were at that draw", () => {
        const r = rendered();
        r.volume(1, 2, 3, 10);
        r.draw(5);
        r.part(0, 1, 1, 1, 1, 2, 50);
        r.draw(5);
        const [change] = r.ctx.commands.textureChanges.list;
        expect(isPatch(change) && [change.z, change.depth]).toEqual([1, 2]);
        r.volume(1, 2, 3, 70);
        r.draw(5);
        expect(r.run()).toEqual([[[10, 10], [11, 11], [12, 12]], [[10, 10], [11, 50], [12, 50]], [[70, 70], [71, 71], [72, 72]]]);
        // Another number of slices is another texture.
        r.volume(1, 2, 2, 90);
        r.draw(5);
        expect(r.run()).toEqual([[[90, 90], [91, 91]]]);
    });

    test("a copy of the framebuffer goes into its slice", () => {
        const r = rendered();
        r.executor();
        r.volume(1, 1, 3, 10);
        r.draw(5);
        r.call("glCopyTexSubImage3D", D3, 0, 0, 0, 2, 0, 0, 1, 1);
        r.draw(5);
        expect([r.run(), r.error()]).toEqual([[[[10], [11], [12]], [[10], [11], [COPIED]]], 0]);
        r.call("glCopyTexSubImage3D", D3, 0, 0, 0, 3, 0, 0, 1, 1);
        expect(r.error()).toBe(GL.GL_INVALID_VALUE);
    });
});
