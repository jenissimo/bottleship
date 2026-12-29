import { afterEach, describe, expect, test } from "bun:test";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import {
    CF_CLEAR_R, CI_CLEAR_MASK, CI_COPY_TEX_FLAGS, CI_COPY_TEX_ID, CI_COPY_TEX_SOURCE_ID, CI_COPY_TEX_SOURCE_IMAGE, CI_FLAGS, CI_TARGET_COMPONENTS, CI_TARGET_DEPTH_ID,
    CI_TARGET_HEIGHT, CI_TARGET_OUTPUTS, CI_TARGET_OUTPUT_COUNT, CI_TARGET_WIDTH, CI_TYPE, CI_BLIT_MASK, CI_PROGRAM_PIPELINE, CI_SCISSOR_H, CI_SCISSOR_X, BLIT_FROM_WINDOW, BLIT_LINEAR, BLIT_SCISSOR, CMD_F32, CMD_I32, COPY_FROM_IMAGE, COPY_REPLACING, DF_COLOR_MASK_A, DF_COLOR_MASK_R,
    DF_COVERAGE_SHIFT, DF_DEPTH_TEST, DF_STENCIL_TEST, GLDrawCommandType,
} from "../../src/worker/modules/opengl32/context";
import type { GLPipelinePacket } from "../../src/worker/modules/opengl32/frame-data";
import { PipelineWord } from "../../src/worker/modules/opengl32/pipeline-key";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const flags = globalThis as { __gl32Contexts?: boolean };
afterEach(() => { delete flags.__gl32Contexts; });

const FRAMEBUFFER = 0x8D40, READ = 0x8CA8, DRAW = 0x8CA9, RENDERBUFFER = 0x8D41, COLOR = 0x8CE0, DEPTH = 0x8D00, STENCIL = 0x8D20, DEPTH_STENCIL = 0x821A;
const TEXTURE_2D = 0x0DE1, CUBE_SIDE = 0x8515, RGBA = 0x1908, UNSIGNED_BYTE = 0x1401;
const COMPLETE = 0x8CD5, INCOMPLETE = 0x8CD6, MISSING = 0x8CD7, NO_DRAW_BUFFER = 0x8CDB, NO_READ_BUFFER = 0x8CDC, UNSUPPORTED = 0x8CDD;
const INVALID_ENUM = 0x0500, INVALID_VALUE = 0x0501, INVALID_OPERATION = 0x0502, INVALID_FRAMEBUFFER = 0x0506;
const DEPTH24_STENCIL8 = 0x88F0, DEPTH16 = 0x81A5, STENCIL8 = 0x8D48, RGBA8 = 0x8058, RGB8 = 0x8051;
const OUT = 0x1000, PIXELS = 0x4000;
const bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

function newerContext() {
    const r = openGLRig(openglIcdModule.functions.map(({ name }) => name));
    flags.__gl32Contexts = true;
    [0x2091, 3, 0x2092, 2, 0x9126, 2, 0].forEach((value, i) => r.view.setInt32(OUT + i * 4, value, true));
    r.makeCurrent(r.call("wglCreateContextAttribsARB", 0xdc, 0, OUT));
    const { call, view } = r, ctx = r.context();
    ctx.commands.reset();
    const name = (kind: string): number => { call(`glGen${kind}`, 1, OUT); return view.getUint32(OUT, true); };
    const remove = (kind: string, ...names: number[]): void => { names.forEach((value, i) => view.setUint32(OUT + i * 4, value, true)); call(`glDelete${kind}`, names.length, OUT); };
    const texture = (width: number, height: number, format = RGBA, level = 0): number => {
        const id = name("Textures");
        call("glBindTexture", TEXTURE_2D, id);
        call("glTexImage2D", TEXTURE_2D, level, format, width, height, 0, RGBA, UNSIGNED_BYTE, 0);
        return id;
    };
    const storage = (format: number, width: number, height: number): number => {
        const id = name("Renderbuffers");
        call("glBindRenderbuffer", RENDERBUFFER, id);
        call("glRenderbufferStorage", RENDERBUFFER, format, width, height);
        return id;
    };
    const object = (): number => { const id = name("Framebuffers"); call("glBindFramebuffer", FRAMEBUFFER, id); return id; };
    const attach = (point: number, id: number, level = 0): number => call("glFramebufferTexture2D", FRAMEBUFFER, point, TEXTURE_2D, id, level);
    const attachStorage = (point: number, id: number): number => call("glFramebufferRenderbuffer", FRAMEBUFFER, point, RENDERBUFFER, id);
    const integer = (pname: number): number => { call("glGetIntegerv", pname, OUT); return view.getInt32(OUT, true); };
    const attachment = (target: number, point: number, pname: number): number => {
        view.setInt32(OUT, -7, true);
        call("glGetFramebufferAttachmentParameteriv", target, point, pname, OUT);
        return view.getInt32(OUT, true);
    };
    const renderbuffer = (pname: number): number => { call("glGetRenderbufferParameteriv", RENDERBUFFER, pname, OUT); return view.getInt32(OUT, true); };
    const records = (): { type: GLDrawCommandType; I: Int32Array; F: Float32Array }[] => Array.from({ length: ctx.commands.count }, (_, c) => {
        const I = ctx.commands.i32.slice(c * CMD_I32, (c + 1) * CMD_I32);
        return { type: I[CI_TYPE], I, F: ctx.commands.f32.slice(c * CMD_F32, (c + 1) * CMD_F32) };
    });
    const types = (): GLDrawCommandType[] => records().map(({ type }) => type);
    const error = (): number => call("glGetError");
    const status = (target = FRAMEBUFFER): number => call("glCheckFramebufferStatus", target);
    const triangle = (): void => { call("glBegin", 4); for (let i = 0; i < 3; i++) call("glVertex2f", bits(i), bits(i & 1)); call("glEnd"); };
    return { ...r, ctx, name, remove, texture, storage, object, attach, attachStorage, integer, attachment, renderbuffer, records, types, error, status, triangle };
}

describe("names of frame buffer objects and renderbuffers", () => {
    test("name an object from their first bind on, and are of the program's choice only in old contexts", () => {
        const g = newerContext();
        const object = g.name("Framebuffers"), storage = g.name("Renderbuffers");
        expect([g.call("glIsFramebuffer", object), g.call("glIsRenderbuffer", storage)]).toEqual([0, 0]);
        g.call("glBindFramebuffer", FRAMEBUFFER, object);
        g.call("glBindRenderbuffer", RENDERBUFFER, storage);
        expect([g.call("glIsFramebuffer", object), g.call("glIsRenderbuffer", storage), g.error()]).toEqual([1, 1, 0]);
        g.call("glBindFramebuffer", FRAMEBUFFER, 77);
        expect(g.error()).toBe(INVALID_OPERATION);
        g.call("glBindRenderbuffer", RENDERBUFFER, 77);
        expect(g.error()).toBe(INVALID_OPERATION);
        g.call("glBindFramebuffer", TEXTURE_2D, object);
        expect(g.error()).toBe(INVALID_ENUM);
        expect([g.integer(0x8CA6), g.integer(0x8CAA), g.integer(0x8CA7)]).toEqual([object, object, storage]);
    });

    test("deleting what is bound leaves the window and no renderbuffer", () => {
        const g = newerContext(), object = g.object(), storage = g.storage(RGBA8, 4, 4);
        g.call("glBindFramebuffer", READ, 0);
        g.remove("Framebuffers", 0, object, 99);
        g.remove("Renderbuffers", 0, storage, 99);
        expect([g.integer(0x8CA6), g.integer(0x8CAA), g.integer(0x8CA7), g.error()]).toEqual([0, 0, 0, 0]);
        expect(g.ctx.textures.has(-storage)).toBe(false);
    });

    test("a deleted renderbuffer keeps its storage and its name for as long as an object has it", () => {
        const g = newerContext(), storage = g.storage(RGBA8, 4, 4), object = g.object();
        g.attachStorage(COLOR, storage);
        g.call("glBindFramebuffer", FRAMEBUFFER, 0);
        g.remove("Renderbuffers", storage);
        expect(g.ctx.textures.has(-storage)).toBe(true);
        expect(g.name("Renderbuffers")).not.toBe(storage);
        g.call("glBindFramebuffer", FRAMEBUFFER, object);
        expect(g.status()).toBe(COMPLETE);
        g.attachStorage(COLOR, 0);
        expect(g.ctx.textures.has(-storage)).toBe(false);
        expect([g.status(), g.error()]).toEqual([MISSING, 0]);
    });
});

describe("glCheckFramebufferStatus", () => {
    test("says what is missing", () => {
        const g = newerContext();
        expect(g.status()).toBe(COMPLETE);
        g.object();
        expect(g.status()).toBe(MISSING);
        const depth = g.storage(DEPTH24_STENCIL8, 8, 8);
        g.attachStorage(DEPTH, depth);
        expect(g.status()).toBe(NO_DRAW_BUFFER);
        g.call("glDrawBuffer", 0);
        expect(g.status()).toBe(NO_READ_BUFFER);
        g.call("glReadBuffer", 0);
        expect(g.status()).toBe(COMPLETE);
        g.call("glDrawBuffer", COLOR);
        g.call("glReadBuffer", COLOR);
        g.attach(COLOR, g.texture(8, 8));
        expect([g.status(), g.status(READ), g.status(DRAW), g.error()]).toEqual([COMPLETE, COMPLETE, COMPLETE, 0]);
        g.status(TEXTURE_2D);
        expect(g.error()).toBe(INVALID_ENUM);
    });

    test("tells images that no draw can write to from those that this renderer cannot", () => {
        const g = newerContext(), ofColor = (format: number): number => { g.attach(COLOR, g.texture(8, 8, format)); return g.status(); };
        g.object();
        // GL_LUMINANCE, GL_INTENSITY; then RGB8, ALPHA8, RED8; then RGBA16F, sRGB.
        expect([0x1909, 0x8049].map(ofColor)).toEqual([INCOMPLETE, INCOMPLETE]);
        const compressed = g.texture(8, 8);
        g.call("glCompressedTexImage2D", TEXTURE_2D, 0, 0x83F1, 8, 8, 0, 32, PIXELS);
        g.attach(COLOR, compressed);
        expect(g.status()).toBe(INCOMPLETE);
        expect([RGB8, 0x803C, 0x8229].map(ofColor)).toEqual([COMPLETE, COMPLETE, COMPLETE]);
        for (const format of [0x881A, 0x8C43]) {
            g.attachStorage(COLOR, g.storage(format, 8, 8));
            expect(g.status()).toBe(UNSUPPORTED);
        }
        // An image without texels, a level that is not there, and a depth buffer in the place of a colour.
        g.attach(COLOR, g.texture(0, 0));
        expect(g.status()).toBe(INCOMPLETE);
        g.attach(COLOR, g.texture(8, 8), 2);
        expect(g.status()).toBe(INCOMPLETE);
        g.attachStorage(COLOR, g.storage(DEPTH16, 8, 8));
        expect(g.status()).toBe(INCOMPLETE);
        expect(g.error()).toBe(0);
    });

    test("follows the images: another size, another format, and their end", () => {
        const g = newerContext(), color = g.texture(8, 8);
        const object = g.object();
        g.attach(COLOR, color);
        g.attachStorage(DEPTH_STENCIL, g.storage(DEPTH24_STENCIL8, 8, 8));
        expect(g.status()).toBe(COMPLETE);
        g.call("glTexImage2D", TEXTURE_2D, 0, RGBA, 16, 8, 0, RGBA, UNSIGNED_BYTE, 0);
        expect(g.status()).toBe(UNSUPPORTED);
        g.call("glRenderbufferStorage", RENDERBUFFER, DEPTH24_STENCIL8, 16, 8);
        expect(g.status()).toBe(COMPLETE);
        g.attachStorage(STENCIL, g.storage(STENCIL8, 16, 8));
        expect(g.status()).toBe(UNSUPPORTED);
        g.attachStorage(STENCIL, 0);
        expect(g.status()).toBe(COMPLETE);
        // A bound object loses the texture, any other one keeps an attachment without an image.
        g.call("glBindFramebuffer", FRAMEBUFFER, 0);
        g.remove("Textures", color);
        g.call("glBindFramebuffer", FRAMEBUFFER, object);
        expect([g.status(), g.attachment(FRAMEBUFFER, COLOR, 0x8CD0)]).toEqual([INCOMPLETE, 0x1702]);
        const other = g.texture(16, 8);
        g.attach(COLOR, other);
        expect(g.status()).toBe(COMPLETE);
        g.remove("Textures", other);
        expect([g.status(), g.attachment(FRAMEBUFFER, COLOR, 0x8CD0), g.error()]).toEqual([NO_DRAW_BUFFER, 0, 0]);
    });
});

describe("attachments", () => {
    test("refuse what does not fit", () => {
        const g = newerContext(), color = g.texture(8, 8), storage = g.storage(RGBA8, 8, 8);
        g.attach(COLOR, color);
        expect(g.error()).toBe(INVALID_OPERATION);
        g.object();
        for (const [expected, act] of [
            [INVALID_ENUM, () => g.attach(TEXTURE_2D, color)],
            [INVALID_OPERATION, () => g.attach(COLOR + 15, color)],
            [INVALID_ENUM, () => g.attach(COLOR + 16, color)],
            [INVALID_OPERATION, () => g.attach(COLOR, 99)],
            [INVALID_OPERATION, () => g.call("glFramebufferTexture2D", FRAMEBUFFER, COLOR, CUBE_SIDE, color, 0)],
            [INVALID_ENUM, () => g.call("glFramebufferTexture2D", FRAMEBUFFER, COLOR, RGBA, color, 0)],
            [INVALID_VALUE, () => g.attach(COLOR, color, -1)],
            [INVALID_VALUE, () => g.attach(COLOR, color, 20)],
            [INVALID_OPERATION, () => g.attachStorage(COLOR, 99)],
            [INVALID_ENUM, () => g.call("glFramebufferRenderbuffer", FRAMEBUFFER, COLOR, TEXTURE_2D, storage)],
            [INVALID_ENUM, () => g.call("glRenderbufferStorage", RENDERBUFFER, 0x1909, 8, 8)],
            [INVALID_ENUM, () => g.call("glRenderbufferStorage", RENDERBUFFER, 4, 8, 8)],
            [INVALID_VALUE, () => g.call("glRenderbufferStorage", RENDERBUFFER, RGBA8, -1, 8)],
        ] as const) {
            act();
            expect(g.error()).toBe(expected);
        }
        expect(g.ctx.objects.drawFramebuffer.color.every(attachment => !attachment)).toBe(true);
    });

    test("describe themselves", () => {
        const g = newerContext(), color = g.texture(8, 8, RGB8), depth = g.storage(DEPTH24_STENCIL8, 8, 8), TYPE = 0x8CD0, NAME = 0x8CD1, LEVEL = 0x8CD2;
        expect([0x0402, 0x1801, 0x1802].map(point => g.attachment(FRAMEBUFFER, point, TYPE))).toEqual([0x8218, 0x8218, 0x8218]);
        g.object();
        g.attach(COLOR + 1, color, 0);
        g.attachStorage(DEPTH_STENCIL, depth);
        expect([TYPE, NAME, LEVEL].map(pname => g.attachment(FRAMEBUFFER, COLOR + 1, pname))).toEqual([0x1702, color, 0]);
        // Bits from red to stencil.
        expect([0, 1, 2, 3, 4, 5].map(i => g.attachment(FRAMEBUFFER, COLOR + 1, 0x8212 + i))).toEqual([8, 8, 8, 0, 0, 0]);
        expect([TYPE, NAME, 0x8216, 0x8217].map(pname => g.attachment(FRAMEBUFFER, DEPTH_STENCIL, pname))).toEqual([RENDERBUFFER, depth, 24, 8]);
        expect([g.attachment(FRAMEBUFFER, COLOR, TYPE), g.error()]).toEqual([0, 0]);
        g.attachment(FRAMEBUFFER, COLOR, LEVEL);
        expect(g.error()).toBe(INVALID_OPERATION);
        g.attachment(FRAMEBUFFER, DEPTH, LEVEL);
        expect(g.error()).toBe(INVALID_ENUM);
        expect([0x8D42, 0x8D43, 0x8D44, 0x8D50, 0x8D54, 0x8D55].map(g.renderbuffer)).toEqual([8, 8, DEPTH24_STENCIL8, 0, 24, 8]);
        g.call("glDrawBuffer", COLOR + 1);
        // GL_RED_BITS, GL_ALPHA_BITS, GL_DEPTH_BITS, GL_STENCIL_BITS
        expect([0x0D52, 0x0D55, 0x0D56, 0x0D57].map(g.integer)).toEqual([8, 0, 24, 8]);
        g.call("glBindFramebuffer", FRAMEBUFFER, 0);
        expect([g.integer(0x0D55), g.error()]).toEqual([8, 0]);
    });

    test("have draw and read buffers of their own, which glPopAttrib gives back", () => {
        const g = newerContext(), DRAW_BUFFER = 0x0C01, READ_BUFFER = 0x0C02, buffers = () => [g.integer(DRAW_BUFFER), g.integer(READ_BUFFER)];
        g.call("glDrawBuffer", 0x0404);
        const object = g.object();
        expect(buffers()).toEqual([COLOR, COLOR]);
        g.call("glDrawBuffer", 0x0405);
        expect(g.error()).toBe(INVALID_OPERATION);
        g.call("glPushAttrib", 0x4020);
        g.call("glDrawBuffer", COLOR + 2);
        g.call("glReadBuffer", 0);
        expect(buffers()).toEqual([COLOR + 2, 0]);
        g.call("glPopAttrib");
        expect(buffers()).toEqual([COLOR, COLOR]);
        g.call("glBindFramebuffer", FRAMEBUFFER, 0);
        expect(buffers()).toEqual([0x0404, 0x0405]);
        g.call("glPushAttrib", 0x4020);
        g.call("glBindFramebuffer", FRAMEBUFFER, object);
        g.call("glPopAttrib");
        // Those of the window are nothing for an object.
        expect([...buffers(), g.error()]).toEqual([COLOR, COLOR, 0]);
    });
});

describe("what is drawn into an object", () => {
    test("follows a record of its images, one for all draws until something else is bound", () => {
        const g = newerContext(), color = g.texture(16, 8), depth = g.storage(DEPTH24_STENCIL8, 16, 8);
        g.triangle();
        const object = g.object();
        g.attach(COLOR, color);
        g.attachStorage(DEPTH_STENCIL, depth);
        expect(g.types()).toEqual([GLDrawCommandType.PROGRAM_DRAW]);
        g.call("glClear", 0x4100);
        g.triangle();
        g.triangle();
        g.call("glBindFramebuffer", FRAMEBUFFER, 0);
        g.call("glBindFramebuffer", FRAMEBUFFER, object);
        g.triangle();
        g.call("glBindFramebuffer", FRAMEBUFFER, 0);
        g.triangle();
        const { PROGRAM_DRAW, TARGET, CLEAR } = { PROGRAM_DRAW: GLDrawCommandType.PROGRAM_DRAW, TARGET: GLDrawCommandType.TARGET, CLEAR: GLDrawCommandType.CLEAR };
        expect(g.types()).toEqual([PROGRAM_DRAW, TARGET, CLEAR, PROGRAM_DRAW, PROGRAM_DRAW, PROGRAM_DRAW, TARGET, PROGRAM_DRAW]);
        const [, { I }] = g.records(), window = g.records()[6].I;
        expect([CI_TARGET_WIDTH, CI_TARGET_HEIGHT, CI_TARGET_DEPTH_ID, CI_TARGET_COMPONENTS, CI_TARGET_OUTPUT_COUNT, CI_TARGET_OUTPUTS].map(k => I[k])).toEqual([16, 8, -depth, 15, 1, color]);
        expect(window[CI_TARGET_WIDTH]).toBe(0);
        // The next batch begins with the window.
        g.ctx.commands.reset();
        g.triangle();
        expect(g.types()).toEqual([PROGRAM_DRAW]);
        g.call("glBindFramebuffer", FRAMEBUFFER, object);
        g.triangle();
        expect(g.types()).toEqual([PROGRAM_DRAW, TARGET, PROGRAM_DRAW]);
        expect(g.error()).toBe(0);
    });

    test("is nothing while the object is not complete, and an error", () => {
        const g = newerContext();
        g.object();
        for (const act of [g.triangle, () => g.call("glClear", 0x4000), () => g.call("glCopyTexImage2D", TEXTURE_2D, 0, RGBA, 0, 0, 4, 4, 0), () => g.call("glReadPixels", 0, 0, 1, 1, RGBA, UNSIGNED_BYTE, PIXELS)]) {
            g.texture(4, 4);
            act();
            expect(g.error()).toBe(INVALID_FRAMEBUFFER);
        }
        expect(g.types()).toEqual([]);
    });

    test("goes nowhere without a draw buffer and a depth buffer, and that is no error", () => {
        const g = newerContext();
        g.object();
        g.attach(COLOR, g.texture(4, 4));
        g.call("glDrawBuffer", 0);
        g.triangle();
        expect(g.error()).toBe(0);
        expect(g.types()).not.toContain(GLDrawCommandType.PROGRAM_DRAW);
    });

    test("leaves out the components and the tests that the images do not have", () => {
        const g = newerContext(), draw = (): Int32Array => { g.call("glDrawPixels", 1, 1, RGBA, UNSIGNED_BYTE, PIXELS); return g.records().at(-1)!.I; };
        const known = DF_COLOR_MASK_R | DF_COLOR_MASK_A | DF_DEPTH_TEST | DF_STENCIL_TEST;
        g.call("glRasterPos2f", 0, 0);
        g.call("glEnable", 0x0B71);
        g.call("glEnable", 0x0B90);
        expect(draw()[CI_FLAGS] & known).toBe(known);
        g.object();
        g.attach(COLOR, g.texture(8, 8, RGB8));
        expect(draw()[CI_FLAGS] & known).toBe(DF_COLOR_MASK_R);
        g.attachStorage(DEPTH, g.storage(DEPTH24_STENCIL8, 8, 8));
        expect(draw()[CI_FLAGS] & known).toBe(DF_COLOR_MASK_R | DF_DEPTH_TEST);
    });

    test("a clear has the colour of the program, and the target that knows its components", () => {
        const g = newerContext();
        g.object();
        g.attach(COLOR, g.texture(8, 8, RGB8));
        g.call("glClearColor", bits(0.25), 0, 0, 0);
        g.call("glClear", 0x4000);
        const [target, clear] = g.records();
        expect([target.I[CI_TARGET_COMPONENTS], clear.I[CI_CLEAR_MASK], clear.F[CF_CLEAR_R]]).toEqual([7, 0x4000, 0.25]);
    });
});

test("copies come out of the object that is bound for reading, and not from an image onto itself", () => {
    const g = newerContext(), source = g.texture(8, 8), copy = g.texture(8, 8);
    g.ctx.executor = {} as never;
    const object = g.object();
    g.attach(COLOR, source);
    g.call("glBindFramebuffer", DRAW, 0);
    g.call("glCopyTexSubImage2D", TEXTURE_2D, 0, 0, 0, 1, 1, 4, 4);
    g.call("glCopyTexImage2D", TEXTURE_2D, 0, RGBA, 0, 0, 4, 4, 0);
    g.call("glBindFramebuffer", READ, 0);
    g.call("glCopyTexImage2D", TEXTURE_2D, 0, RGBA, 0, 0, 4, 4, 0);
    const copies = g.records().map(({ I }) => [CI_COPY_TEX_ID, CI_COPY_TEX_FLAGS, CI_COPY_TEX_SOURCE_ID, CI_COPY_TEX_SOURCE_IMAGE].map(k => I[k]));
    expect(copies).toEqual([[copy, COPY_FROM_IMAGE, source, 0], [copy, COPY_FROM_IMAGE | COPY_REPLACING, source, 0], [copy, COPY_REPLACING, 0, 0]]);
    g.call("glBindFramebuffer", READ, object);
    g.call("glBindTexture", TEXTURE_2D, source);
    g.call("glCopyTexSubImage2D", TEXTURE_2D, 0, 0, 0, 1, 1, 4, 4);
    expect([g.records().length, g.error()]).toEqual([3, 0]);
    g.call("glReadBuffer", 0);
    g.call("glCopyTexSubImage2D", TEXTURE_2D, 0, 0, 0, 1, 1, 4, 4);
    expect(g.error()).toBe(INVALID_OPERATION);
});

describe("images with samples", () => {
    const samplesOf = (g: ReturnType<typeof newerContext>, format: number, count: number, size = 8): number => {
        const id = g.name("Renderbuffers");
        g.call("glBindRenderbuffer", RENDERBUFFER, id);
        g.call("glRenderbufferStorageMultisample", RENDERBUFFER, count, format, size, size);
        return id;
    };

    test("have four of them or one, whatever a program asks for", () => {
        const g = newerContext();
        expect(g.integer(0x8D57)).toBe(4);
        for (const [asked, given] of [[0, 0], [1, 4], [3, 4], [4, 4]]) {
            samplesOf(g, RGBA8, asked);
            expect([g.renderbuffer(0x8CAB), g.error()]).toEqual([given, 0]);
        }
        const { renderbuffer } = g.ctx.objects, before = renderbuffer!.images[0];
        for (const count of [-1, 5]) {
            g.call("glRenderbufferStorageMultisample", RENDERBUFFER, count, RGBA8, 8, 8);
            expect(g.error()).toBe(INVALID_VALUE);
        }
        g.call("glRenderbufferStorageMultisample", RENDERBUFFER, 2, RGBA8, 8, 8);
        expect(renderbuffer!.images[0]).toBe(before);
        g.call("glRenderbufferStorage", RENDERBUFFER, RGBA8, 8, 8);
        expect(renderbuffer!.images[0]!.samples).toBe(0);
    });

    test("make an object that nothing but glBlitFramebuffer reads, and only with images of their kind", async () => {
        const g = newerContext(), colors = samplesOf(g, RGBA8, 4), depth = samplesOf(g, DEPTH24_STENCIL8, 4), single = g.storage(DEPTH24_STENCIL8, 8, 8);
        expect([g.integer(0x80A8), g.integer(0x80A9)]).toEqual([0, 0]);
        g.object();
        g.attachStorage(COLOR, colors);
        g.attachStorage(DEPTH_STENCIL, single);
        expect([g.status(), g.integer(0x80A9)]).toEqual([0x8D56, 0]);
        g.attachStorage(DEPTH_STENCIL, depth);
        expect([g.status(), g.integer(0x80A8), g.integer(0x80A9), g.error()]).toEqual([COMPLETE, 1, 4, 0]);
        await g.call("glReadPixels", 0, 0, 1, 1, RGBA, UNSIGNED_BYTE, PIXELS);
        expect(g.error()).toBe(INVALID_OPERATION);
        g.texture(8, 8);
        g.call("glCopyTexSubImage2D", TEXTURE_2D, 0, 0, 0, 0, 0, 4, 4);
        expect(g.error()).toBe(INVALID_OPERATION);
    });

    test("lose what glSampleCoverage and alpha take away, which the window has nothing of", () => {
        const g = newerContext(), colors = samplesOf(g, RGBA8, 4);
        // The two ways that draws take, with a program and without one.
        const coverage = (): number => {
            g.triangle();
            const { pipelines } = g.ctx.frame as unknown as { pipelines: readonly GLPipelinePacket[] }, used = g.records().at(-1)!.I[CI_PROGRAM_PIPELINE];
            const byProgram = pipelines.find(({ id }) => id === used)!.key[PipelineWord.COVERAGE];
            g.call("glDrawPixels", 1, 1, RGBA, UNSIGNED_BYTE, PIXELS);
            expect(g.records().at(-1)!.I[CI_FLAGS] >>> DF_COVERAGE_SHIFT).toBe(byProgram);
            return byProgram;
        };
        g.call("glRasterPos2f", 0, 0);
        g.call("glEnable", 0x80A0);
        g.call("glSampleCoverage", bits(0.5), 0);
        g.call("glEnable", 0x809E);
        expect(coverage()).toBe(0);
        g.object();
        g.attachStorage(COLOR, colors);
        expect(coverage()).toBe(1 | 0b1100 << 1);
        g.call("glSampleCoverage", bits(0.25), 1);
        g.call("glDisable", 0x809E);
        expect(coverage()).toBe(0b0001 << 1);
        g.call("glDisable", 0x809D);
        expect(coverage()).toBe(0);
    });
});

describe("glBlitFramebuffer", () => {
    const BITS = 0x4000, DEPTH_BIT = 0x0100, STENCIL_BIT = 0x0400, NEAREST = 0x2600, LINEAR = 0x2601, SAME = [0, 0, 8, 8, 0, 0, 8, 8];
    /** Reads an object with colour and depth, draws to one with colour alone. */
    function pair() {
        const g = newerContext(), colors = g.texture(8, 8), depth = g.storage(DEPTH24_STENCIL8, 8, 8), other = g.texture(8, 8), from = g.object();
        g.attach(COLOR, colors);
        g.attachStorage(DEPTH_STENCIL, depth);
        const to = g.object();
        g.attach(COLOR, other);
        g.call("glBindFramebuffer", READ, from);
        const blit = (mask: number, filter = NEAREST, places: readonly number[] = SAME): number => { g.call("glBlitFramebuffer", ...places, mask, filter); return g.error(); };
        return { ...g, colors, depth, from, to, blit };
    }

    test("refuses what does not fit, in the order of the specification", () => {
        const g = pair();
        expect([g.blit(BITS | 1), g.blit(BITS, 0x2700), g.blit(BITS | DEPTH_BIT, LINEAR)]).toEqual([INVALID_VALUE, INVALID_ENUM, INVALID_OPERATION]);
        g.call("glBegin", 4);
        g.call("glBlitFramebuffer", ...SAME, BITS, NEAREST);
        g.call("glEnd");
        expect(g.error()).toBe(INVALID_OPERATION);
        const incomplete = g.name("Framebuffers");
        g.call("glBindFramebuffer", DRAW, incomplete);
        expect(g.blit(BITS)).toBe(INVALID_FRAMEBUFFER);
        g.call("glBindRenderbuffer", RENDERBUFFER, g.name("Renderbuffers"));
        g.call("glRenderbufferStorageMultisample", RENDERBUFFER, 4, RGBA8, 8, 8);
        g.attachStorage(COLOR, g.integer(0x8CA7));
        // Samples can be joined, but not in another size. The direction does not matter.
        expect([g.blit(BITS, NEAREST, [0, 0, 8, 8, 0, 0, 8, 4]), g.blit(BITS, NEAREST, [0, 0, 4, 8, 8, 8, 4, 0])]).toEqual([INVALID_OPERATION, 0]);
        expect(g.types()).toEqual([GLDrawCommandType.TARGET, GLDrawCommandType.BLIT]);
    });

    test("is one record behind that of its target, with the buffers that both sides have", () => {
        const g = pair();
        g.call("glScissor", 1, 2, 3, 4);
        expect(g.blit(BITS, LINEAR, [1, 2, 3, 4, 8, 7, 6, 5])).toBe(0);
        g.call("glEnable", 0x0C11);
        // Nothing to write the depth to.
        expect([g.blit(DEPTH_BIT), g.blit(BITS | DEPTH_BIT | STENCIL_BIT)]).toEqual([0, 0]);
        expect(g.types()).toEqual([GLDrawCommandType.TARGET, GLDrawCommandType.BLIT, GLDrawCommandType.BLIT]);
        const [, { I: first }, { I: second }] = g.records();
        expect([...first.subarray(CI_BLIT_MASK, CI_BLIT_MASK + 14)]).toEqual([BITS, BLIT_LINEAR, 1, 2, 3, 4, 8, 7, 6, 5, g.colors, 0, 0, 0]);
        expect([...second.subarray(CI_BLIT_MASK, CI_BLIT_MASK + 14)]).toEqual([BITS, BLIT_SCISSOR, ...SAME, g.colors, 0, 0, 0]);
        expect([...second.subarray(CI_SCISSOR_X, CI_SCISSOR_H + 1)]).toEqual([1, 2, 3, 4]);
    });

    test("takes everything to the window and back, and nothing where one side has no buffer or no pixels", () => {
        const g = pair(), all = BITS | DEPTH_BIT | STENCIL_BIT;
        g.call("glBindFramebuffer", DRAW, 0);
        expect(g.blit(all)).toBe(0);
        const { I: out } = g.records().at(-1)!;
        expect([...out.subarray(CI_BLIT_MASK + 10, CI_BLIT_MASK + 14), out[CI_BLIT_MASK]]).toEqual([g.colors, 0, -g.depth, 0, all]);
        g.call("glBindFramebuffer", READ, 0);
        g.call("glBindFramebuffer", DRAW, g.from);
        expect(g.blit(all)).toBe(0);
        const { I: back } = g.records().at(-1)!, count = g.ctx.commands.count;
        expect([...back.subarray(CI_BLIT_MASK, CI_BLIT_MASK + 2), ...back.subarray(CI_BLIT_MASK + 10, CI_BLIT_MASK + 14)]).toEqual([all, BLIT_FROM_WINDOW, 0, 0, 0, 0]);
        g.call("glDrawBuffer", 0);
        expect([g.blit(BITS), g.blit(DEPTH_BIT, NEAREST, [0, 0, 0, 8, 0, 0, 8, 8]), g.blit(0)]).toEqual([0, 0, 0]);
        g.call("glDrawBuffer", COLOR);
        g.call("glReadBuffer", 0);
        expect([g.blit(BITS), g.ctx.commands.count]).toEqual([0, count]);
    });

    test("runs at once while a list is compiled", () => {
        const g = pair();
        g.call("glNewList", 1, 0x1300);
        expect(g.blit(BITS)).toBe(0);
        g.call("glEndList");
        const { count } = g.ctx.commands;
        g.call("glCallList", 1);
        expect([g.types().at(-1), g.ctx.commands.count]).toEqual([GLDrawCommandType.BLIT, count]);
    });
});

test("glReadPixels asks the renderer for the part of an image that is there", async () => {
    const g = newerContext(), asked: unknown[] = [];
    g.object();
    g.attachStorage(COLOR, g.storage(RGBA8, 8, 8));
    g.call("glClear", 0x4000);
    g.ctx.executor = { setDrawableSize() {}, executeFrame() {}, readTexture: async (id: number, index: number, part: { width: number; height: number }) => { asked.push([id, index, part]); return new Uint8Array(part.width * part.height * 4).fill(9); } } as never;
    g.mem.fill(1, PIXELS, PIXELS + 64);
    await g.gl.exports.glReadPixels!({ esp: 0 } as never, g.mem, [-1, 6, 3, 4, RGBA, UNSIGNED_BYTE, PIXELS] as never);
    expect(asked).toEqual([[-1, 0, { x: 0, y: 6, width: 2, height: 2 }]]);
    const row = [0, 0, 0, 0, 9, 9, 9, 9, 9, 9, 9, 9];
    expect([...g.mem.subarray(PIXELS, PIXELS + 48)]).toEqual([...row, ...row, ...new Array<number>(24).fill(0)]);
});

test("a context of version 1.3 knows nothing of it", () => {
    const r = openGLRig(openglIcdModule.functions.map(({ name }) => name));
    r.makeCurrent(r.call("wglCreateContext", 0xdc));
    expect(["glGenFramebuffers", "glBindFramebuffer", "glCheckFramebufferStatus", "glRenderbufferStorage"].map(r.procAddress)).toEqual([0, 0, 0, 0]);
    for (const [name, call] of [[COLOR, "glDrawBuffer"], [COLOR, "glReadBuffer"], [0x8CA6, "glGetIntegerv"], [0x8CDF, "glGetIntegerv"]] as const) {
        r.call(call, name, OUT);
        if (call !== "glGetIntegerv") expect(r.call("glGetError")).toBe(INVALID_ENUM);
    }
});
