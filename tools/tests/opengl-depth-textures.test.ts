/** Textures with depth values. What draws make of them is in tools/opengl-scenes/depth-textures.ts. */
import { afterEach, describe, expect, test } from "bun:test";
import { DEPTH_READER, DEPTH_WRITER } from "../../src/worker/backends/webgpu/opengl/opengl-depth-texels";
import * as GL from "../../src/worker/modules/opengl32/constants";
import { CI_COPY_TEX_FLAGS, CI_COPY_TEX_SOURCE_ID, COPY_DEPTH, COPY_FROM_IMAGE, COPY_REPLACING, GLDrawCommandType } from "../../src/worker/modules/opengl32/context";
import { decodeDepth, encodeDepth } from "../../src/worker/modules/opengl32/depth-pixels";
import { TEXTURE_FLAG } from "../../src/worker/modules/opengl32/glsl/helpers";
import { DEPTH_LAYOUT } from "../../src/worker/modules/opengl32/texel-layout";
import { createTexture, samplingFlags, TextureTarget } from "../../src/worker/modules/opengl32/texture-object";
import { probeOfflineWgslValidator, validateWgslOffline } from "../d3d9-parity/wgsl-validator";
import { FRAMEBUFFER, newerContext, OUT, RENDERBUFFER, resetNewerContexts, RGBA, TEXTURE_2D, UNSIGNED_BYTE } from "./helpers/opengl-objects-rig";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();
afterEach(resetNewerContexts);

const { GL_DEPTH_COMPONENT: DEPTH, GL_DEPTH_STENCIL: BOTH, GL_FLOAT: FLOAT, GL_UNSIGNED_INT: UINT, GL_UNSIGNED_SHORT: USHORT, GL_INVALID_ENUM: INVALID_ENUM, GL_INVALID_OPERATION: INVALID_OPERATION } = GL;
const PACKED = 0x84FA, WITH_FLOAT = 0x8DAD, DEPTH16 = 0x81A5, DEPTH24 = 0x81A6, DEPTH24_STENCIL8 = 0x88F0, DEPTH_ATTACHMENT = 0x8D00;
const TEXELS = 0x4000, RESULT = 0x5000;
const STORE = { alignment: 1, rowLength: 0, skipRows: 0, skipPixels: 0, swapBytes: false };
const validator = probeOfflineWgslValidator();

const words = (values: Uint8Array): number[] => [...new Uint32Array(values.buffer, values.byteOffset, values.length / 4)];

describe("depth values in memory", () => {
    test("become 24 bits of depth above 8 of stencil", () => {
        const mem = new Uint8Array(64), view = new DataView(mem.buffer);
        const decoded = (format: number, type: number, count: number, store = STORE) => words(decodeDepth(mem, 0, count, 1, format, type, store));
        view.setUint16(0, 0xFFFF, true);
        view.setUint16(2, 0x8000, true);
        expect(decoded(DEPTH, USHORT, 3)).toEqual([0xFFFFFF00, 0x80008000, 0]);
        view.setUint32(0, 0xFFFFFFFF, true);
        view.setUint32(4, 0x80000000, true);
        expect(decoded(DEPTH, UINT, 2)).toEqual([0xFFFFFF00, 0x80000000]);
        [1.5, -1, 0.5].forEach((value, i) => view.setFloat32(i * 4, value, true));
        expect(decoded(DEPTH, FLOAT, 3)).toEqual([0xFFFFFF00, 0, 0x80000000]);
        view.setUint32(0, 0x12345678, true);
        expect(decoded(BOTH, PACKED, 1)).toEqual([0x12345678]);
        expect(decoded(BOTH, PACKED, 1, { ...STORE, swapBytes: true })).toEqual([0x78563412]);
        view.setFloat32(0, 1, true);
        view.setUint32(4, 0xFFFFFFA5, true);
        expect(decoded(BOTH, WITH_FLOAT, 1)).toEqual([0xFFFFFFA5]);
    });

    test("come back to the rows where the program wants them", () => {
        const mem = new Uint8Array(256), view = new DataView(mem.buffer), store = { ...STORE, alignment: 8, rowLength: 3, skipRows: 1, skipPixels: 1 };
        for (const [format, type, size] of [[DEPTH, USHORT, 2], [DEPTH, UNSIGNED_BYTE, 1], [BOTH, PACKED, 4], [BOTH, WITH_FLOAT, 8]] as const) {
            const stride = Math.ceil(3 * size / 8) * 8, first = stride + size;
            mem.fill(0);
            for (const [i, at] of [first, first + size, first + stride, first + stride + size].entries()) {
                if (size === 2) view.setUint16(at, i * 0x3FFF + 1, true);
                else if (size === 1) view.setUint8(at, i * 80 + 3);
                else if (size === 4) view.setUint32(at, i * 0x33333333 + 0x1234567, true);
                else {
                    view.setFloat32(at, +(i & 1), true);
                    view.setUint32(at + 4, i * 50, true);
                }
            }
            const before = mem.slice(), values = decodeDepth(mem, 0, 2, 2, format, type, store);
            mem.fill(0);
            encodeDepth(values, mem, 0, 2, 2, format, type, store);
            expect(mem).toEqual(before);
        }
    });

    test("of 16 bits survive the 24 of an image", () => {
        const mem = new Uint8Array(1 << 17), numbers = new Uint16Array(mem.buffer);
        for (let i = 0; i < 1 << 16; i++) numbers[i] = i;
        const values = decodeDepth(mem, 0, 256, 256, DEPTH, USHORT, STORE);
        mem.fill(0);
        encodeDepth(values, mem, 0, 256, 256, DEPTH, USHORT, STORE);
        expect(numbers.every((value, i) => value === i)).toBe(true);
    });

    test("are zero where the memory ends before the image", () => {
        expect(words(decodeDepth(new Uint8Array(15).fill(255), 0, 2, 2, BOTH, PACKED, STORE))).toEqual([0, 0, 0, 0]);
    });
});

/** A context with a bound texture, and four values of depth and stencil in memory. */
function setup() {
    const g = newerContext(), id = g.name("Textures");
    g.call("glBindTexture", TEXTURE_2D, id);
    // Copies of the window are for a renderer.
    g.ctx.executor = {} as never;
    [1, 2, 3, 4].forEach((value, i) => g.view.setUint32(TEXELS + i * 4, value * 0x11111111, true));
    return {
        ...g, id,
        image: (internal: number, format: number, type: number, pixels = TEXELS) => g.call("glTexImage2D", TEXTURE_2D, 0, internal, 2, 2, 0, format, type, pixels),
        texels: () => { const { layout, data } = g.ctx.textures.get(id)!.images[0]!; return [layout, data && words(data)]; },
        copies: () => g.records().filter(({ type }) => type === GLDrawCommandType.COPY_TEX_IMAGE).map(({ I }) => [I[CI_COPY_TEX_FLAGS], I[CI_COPY_TEX_SOURCE_ID]]),
    };
}
const GIVEN = [0x11111111, 0x22222222, 0x33333333, 0x44444444];

describe("images with depth", () => {
    test("take depth pixels and no others", () => {
        const { image, error, texels, call } = setup();
        image(DEPTH24_STENCIL8, BOTH, PACKED);
        expect([texels(), error()]).toEqual([[DEPTH_LAYOUT, GIVEN], 0]);
        call("glTexSubImage2D", TEXTURE_2D, 0, 1, 1, 1, 1, BOTH, PACKED, TEXELS);
        expect([texels(), error()]).toEqual([[DEPTH_LAYOUT, [...GIVEN.slice(0, 3), GIVEN[0]]], 0]);
        for (const [internal, format, type] of [[DEPTH24, RGBA, UNSIGNED_BYTE], [RGBA, DEPTH, UINT], [RGBA, BOTH, PACKED]]) {
            image(internal, format, type);
            expect(error()).toBe(INVALID_OPERATION);
        }
        call("glTexSubImage2D", TEXTURE_2D, 0, 0, 0, 1, 1, RGBA, UNSIGNED_BYTE, TEXELS + 4);
        expect([error(), (texels()[1] as number[])[0]]).toEqual([INVALID_OPERATION, GIVEN[0]]);
        image(DEPTH24, DEPTH, UINT, 0);
        expect([texels(), error()]).toEqual([[DEPTH_LAYOUT, null], 0]);
    });

    test("give them back", () => {
        const { image, error, call, view, mem } = setup();
        const read = (format: number, type: number): number[] => {
            mem.fill(0, RESULT, RESULT + 32);
            call("glGetTexImage", TEXTURE_2D, 0, format, type, RESULT);
            return [0, 4, 8, 12].map(at => view.getUint32(RESULT + at, true));
        };
        image(DEPTH24_STENCIL8, BOTH, PACKED);
        expect([read(BOTH, PACKED), error()]).toEqual([GIVEN, 0]);
        expect([read(DEPTH, USHORT), error()]).toEqual([[0x22221111, 0x44443333, 0, 0], 0]);
        expect([read(RGBA, UNSIGNED_BYTE), error()]).toEqual([[0, 0, 0, 0], INVALID_OPERATION]);
        image(DEPTH24, DEPTH, UINT);
        expect([read(BOTH, PACKED), error()]).toEqual([[0, 0, 0, 0], INVALID_OPERATION]);
        image(RGBA, RGBA, UNSIGNED_BYTE);
        expect([read(DEPTH, UINT), error()]).toEqual([[0, 0, 0, 0], INVALID_OPERATION]);
    });

    test("tell how many bits they have", () => {
        const { image, call, view } = setup();
        const sizes = () => [GL.GL_TEXTURE_DEPTH_SIZE, GL.GL_TEXTURE_STENCIL_SIZE, GL.GL_TEXTURE_DEPTH_TYPE, GL.GL_TEXTURE_RED_SIZE, GL.GL_TEXTURE_ALPHA_SIZE]
            .map(name => { call("glGetTexLevelParameteriv", TEXTURE_2D, 0, name, OUT); return view.getInt32(OUT, true); });
        image(DEPTH24_STENCIL8, BOTH, PACKED);
        expect(sizes()).toEqual([24, 8, 0x8C17, 0, 0]);
        image(DEPTH16, DEPTH, USHORT);
        expect(sizes()).toEqual([24, 0, 0x8C17, 0, 0]);
        image(RGBA, RGBA, UNSIGNED_BYTE);
        expect(sizes()).toEqual([0, 0, 0, 8, 8]);
    });

    test("keep their pixels in a display list", () => {
        const { image, call, texels, mem } = setup();
        call("glNewList", 1, 0x1300);
        image(DEPTH24_STENCIL8, BOTH, PACKED);
        call("glEndList");
        mem.fill(0, TEXELS, TEXELS + 16);
        call("glCallList", 1);
        expect(texels()).toEqual([DEPTH_LAYOUT, GIVEN]);
    });

    test("are nothing that a plain context knows", () => {
        const r = openGLRig();
        r.makeCurrent(r.call("wglCreateContext", 0xdc));
        r.call("glBindTexture", TEXTURE_2D, 5);
        r.call("glTexImage2D", TEXTURE_2D, 0, DEPTH24, 2, 2, 0, DEPTH, UNSIGNED_BYTE, TEXELS);
        r.call("glTexParameteri", TEXTURE_2D, GL.GL_TEXTURE_COMPARE_MODE, GL.GL_COMPARE_REF_TO_TEXTURE);
        const texture = r.context().textures.get(5)!;
        expect([texture.images[0]!.layout, texture.compareMode, samplingFlags(texture)]).toEqual(["rgba8unorm", 0, 0]);
    });
});

describe("copies of depth values", () => {
    test("come from the frame buffer that is read", () => {
        const { call, copies, error, object, attachStorage, storage, texels } = setup(), depth = storage(DEPTH24, 8, 8);
        call("glCopyTexImage2D", TEXTURE_2D, 0, DEPTH24_STENCIL8, 0, 0, 4, 4, 0);
        call("glCopyTexSubImage2D", TEXTURE_2D, 0, 1, 1, 0, 0, 2, 2);
        expect([copies(), texels(), error()]).toEqual([[[COPY_DEPTH | COPY_REPLACING, 0], [COPY_DEPTH, 0]], [DEPTH_LAYOUT, null], 0]);
        object();
        attachStorage(DEPTH_ATTACHMENT, depth);
        call("glReadBuffer", 0);
        call("glDrawBuffer", 0);
        // The image wants stencil values, and the frame buffer has none.
        call("glCopyTexSubImage2D", TEXTURE_2D, 0, 0, 0, 0, 0, 2, 2);
        expect([copies().length, error()]).toEqual([2, INVALID_OPERATION]);
        call("glCopyTexImage2D", TEXTURE_2D, 0, DEPTH24, 0, 0, 4, 4, 0);
        expect([copies()[2], error()]).toEqual([[COPY_DEPTH | COPY_REPLACING | COPY_FROM_IMAGE, -depth], 0]);
        // Nor has it colours.
        call("glCopyTexImage2D", TEXTURE_2D, 0, RGBA, 0, 0, 4, 4, 0);
        expect([copies().length, error()]).toEqual([3, INVALID_OPERATION]);
    });

    test("need a depth buffer", () => {
        const { call, copies, error, object, attach, texture } = setup(), picture = texture(4, 4);
        object();
        attach(0x8CE0, picture);
        texture(4, 4);
        call("glCopyTexImage2D", TEXTURE_2D, 0, DEPTH24, 0, 0, 4, 4, 0);
        expect([copies(), error()]).toEqual([[], INVALID_OPERATION]);
    });
});

describe("the parameters of depth textures", () => {
    const { GL_DEPTH_TEXTURE_MODE: MODE, GL_TEXTURE_COMPARE_MODE: COMPARE, GL_TEXTURE_COMPARE_FUNC: FUNCTION } = GL;

    test("are names, and belong to GL_TEXTURE_BIT", () => {
        const { call, error, view } = setup(), all = () => [MODE, COMPARE, FUNCTION].map(name => { call("glGetTexParameteriv", TEXTURE_2D, name, OUT); return view.getInt32(OUT, true); });
        const given = [[MODE, GL.GL_INTENSITY], [COMPARE, GL.GL_COMPARE_REF_TO_TEXTURE], [FUNCTION, GL.GL_GREATER]], first = [GL.GL_LUMINANCE, GL.GL_NONE, GL.GL_LEQUAL];
        expect(all()).toEqual(first);
        call("glPushAttrib", GL.GL_TEXTURE_BIT);
        for (const [name, value] of given) call("glTexParameteri", TEXTURE_2D, name, value);
        expect([all(), error()]).toEqual([given.map(([, value]) => value), 0]);
        for (const [name, value] of [[MODE, RGBA], [COMPARE, 1], [FUNCTION, 0x208]]) {
            call("glTexParameteri", TEXTURE_2D, name, value);
            expect(error()).toBe(INVALID_ENUM);
        }
        call("glPopAttrib");
        expect(all()).toEqual(first);
    });

    test("tell the shader what a sample is", () => {
        const texture = createTexture(7, TextureTarget.D2), { depth, linearDepth, swizzle, swizzleShift, borderS, compareShift } = TEXTURE_FLAG;
        texture.images = [{ width: 4, height: 4, internalFormat: DEPTH24, layout: DEPTH_LAYOUT, samples: 0, data: null, dirty: false, version: 1 }];
        const flags = (parameters: object): number => samplingFlags(Object.assign(texture, parameters));
        const order = (...selectors: number[]): number => selectors.reduce((sum, selector, i) => sum | selector << i * 3 + swizzleShift, swizzle);
        expect(flags({ depthMode: GL.GL_LUMINANCE, minFilter: GL.GL_NEAREST })).toBe(depth | order(0, 0, 0, 5));
        expect(flags({ depthMode: GL.GL_INTENSITY, minFilter: GL.GL_LINEAR })).toBe(depth | linearDepth | order(0, 0, 0, 0));
        expect(flags({ depthMode: GL.GL_ALPHA, compareMode: GL.GL_COMPARE_REF_TO_TEXTURE })).toBe(depth | order(4, 4, 4, 0));
        expect(flags({ depthMode: GL.GL_RED, swizzle: 3 | 0 << 3 | 1 << 6 | 5 << 9 })).toBe(depth | order(5, 0, 4, 5));
        expect(flags({ wrapS: GL.GL_CLAMP_TO_BORDER, compareFunc: GL.GL_ALWAYS })).toBe(depth | borderS | 7 << compareShift | order(5, 0, 4, 5));
    });
});

test("the fixed functions compare a flat depth texture that asks for it", () => {
    const { call, ctx, image, triangle } = setup();
    call("glTexParameteri", TEXTURE_2D, GL.GL_TEXTURE_MIN_FILTER, GL.GL_NEAREST);
    call("glEnable", TEXTURE_2D);
    const samplers = (): boolean[] => {
        ctx.commands.reset();
        ctx.frame.next();
        triangle();
        return ctx.frame.packet()!.programs.flatMap(({ textures }) => textures.map(({ shadow }) => shadow));
    };
    image(DEPTH24, DEPTH, UINT);
    expect(samplers()).toEqual([false]);
    call("glTexParameteri", TEXTURE_2D, GL.GL_TEXTURE_COMPARE_MODE, GL.GL_COMPARE_REF_TO_TEXTURE);
    expect(samplers()).toEqual([true]);
    // Colours have nothing to compare.
    image(RGBA, RGBA, UNSIGNED_BYTE);
    expect(samplers()).toEqual([false]);
});

describe("the functions of GL_EXT_framebuffer_object", () => {
    test("make objects of names that nobody generated", () => {
        const { call, error, ctx } = setup();
        call("glBindFramebuffer", FRAMEBUFFER, 77);
        expect(error()).toBe(INVALID_OPERATION);
        call("glBindFramebufferEXT", FRAMEBUFFER, 77);
        expect([error(), ctx.objects.drawFramebuffer.name, call("glIsFramebuffer", 77)]).toEqual([0, 77, 1]);
        call("glBindRenderbuffer", RENDERBUFFER, 78);
        expect(error()).toBe(INVALID_OPERATION);
        call("glBindRenderbufferEXT", RENDERBUFFER, 78);
        call("glRenderbufferStorage", RENDERBUFFER, DEPTH24, 4, 4);
        call("glFramebufferRenderbuffer", FRAMEBUFFER, DEPTH_ATTACHMENT, RENDERBUFFER, 78);
        expect([error(), call("glIsRenderbuffer", 78), ctx.objects.drawFramebuffer.depth?.texture.id]).toEqual([0, 1, -78]);
    });

    test("attach layers, which no texture has yet", () => {
        const { call, error, id, status } = setup();
        call("glBindFramebufferEXT", FRAMEBUFFER, 1);
        call("glFramebufferTextureLayer", FRAMEBUFFER, 0x8CE0, id, 0, 0);
        expect(error()).toBe(INVALID_OPERATION);
        call("glFramebufferTexture3D", FRAMEBUFFER, 0x8CE0, TEXTURE_2D, id, 0, 0);
        expect(error()).toBe(INVALID_ENUM);
        call("glFramebufferTextureLayer", FRAMEBUFFER, 0x8CE0, 0, 0, 0);
        expect([error(), status()]).toEqual([0, 0x8CD7]);
    });
});

test.skipIf(!validator.available)("the shaders that write and read depth images are valid", () => {
    for (const shader of [DEPTH_WRITER, DEPTH_READER]) expect(validateWgslOffline(shader, validator)).toMatchObject({ status: "passed" });
});
