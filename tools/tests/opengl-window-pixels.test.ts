/** Rectangles, bitmaps, images, fonts and stipple patterns as draw records. What they look like is in tools/opengl-scenes/window-pixels.ts. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import {
    BLIT_FROM_WINDOW, CI_BLIT_DEPTH_FUNC, CI_BLIT_FLAGS, CI_BLIT_KEPT_STENCIL, CI_BLIT_MASK, CF_DEPTH_RANGE_FAR, CF_DEPTH_RANGE_NEAR, CI_COPY_TEX_ID, CI_FLAGS, CI_POLYGON_MODE, CI_TEXENV0, CI_TEXENV1, CI_TEX_ID0, CI_TEX_ID1, CI_TYPE, CI_VERT_COUNT, CI_VERT_OFFSET, CI_VP_W, CI_VP_X, CMD_F32,
    CMD_I32, DF_CULL, DF_POLYGON_STIPPLE, GLDrawCommandType, VERT_FLOATS,
} from "../../src/worker/modules/opengl32/context";
import { guestDrawableSize } from "../../src/worker/modules/opengl32/drawable";
import { stippledShader } from "../../src/worker/modules/opengl32/polygon-stipple";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import { doubleWords } from "./helpers/stack-words";

preserveMemBinding();

const DATA = 0x4000, OTHER = 0x6000, GL_FLOAT_BITS = new DataView(new ArrayBuffer(4));
const GL_COMPILE = 0x1300, GL_PROJECTION = 0x1701, GL_RGBA = 0x1908, GL_UNSIGNED_BYTE = 0x1401, GL_POLYGON_STIPPLE = 0x0B42, GL_TEXTURE_2D = 0x0DE1, GL_CULL_FACE = 0x0B44, GL_REPLACE = 0x1E01, GL_MODULATE = 0x2100;
const GL_INVALID_ENUM = 0x500, GL_INVALID_VALUE = 0x501, GL_INVALID_OPERATION = 0x502, GL_SELECT = 0x1C02, GL_RENDER = 0x1C00, GL_COLOR = 0x1800, GL_FRONT_AND_BACK = 0x408, GL_LINE = 0x1B01, GL_FILL = 0x1B02;
const bits = (value: number): number => { GL_FLOAT_BITS.setFloat32(0, value); return GL_FLOAT_BITS.getUint32(0); };
type Rig = ReturnType<typeof openGLRig>;

/** A rig whose positions are those of the window. */
function rig(): Rig {
    const r = openGLRig(), { width, height } = guestDrawableSize(r.context().drawableDC);
    r.call("glViewport", 0, 0, width, height);
    r.call("glMatrixMode", GL_PROJECTION);
    r.call("glOrtho", ...doubleWords(0, width, 0, height, -1, 1));
    r.call("glPixelStorei", 0x0CF5, 1);
    return r;
}
const rasterAt = (r: Rig, x: number, y: number): number => r.call("glRasterPos2f", bits(x), bits(y));
const position = (r: Rig): number[] => [r.context().rasterPosX, r.context().rasterPosY];

interface Draw { readonly i: Int32Array; readonly f: Float32Array; readonly points: number[][] }
/** The draws so far, with their vertices in the window. */
function draws(r: Rig): Draw[] {
    const { commands: { i32, f32, count }, vertArena: { data }, drawableDC } = r.context(), { width, height } = guestDrawableSize(drawableDC);
    return Array.from({ length: count }, (_, c) => ({ i: i32.subarray(c * CMD_I32, (c + 1) * CMD_I32), f: f32.subarray(c * CMD_F32, (c + 1) * CMD_F32) }))
        .filter(({ i }) => i[CI_TYPE] === GLDrawCommandType.DRAW)
        .map(({ i, f }) => ({
            i, f, points: Array.from({ length: i[CI_VERT_COUNT] }, (_, v) => i[CI_VERT_OFFSET] + v * VERT_FLOATS).map(at =>
                [(data[at] / data[at + 3] + 1) / 2 * width, (data[at + 1] / data[at + 3] + 1) / 2 * height].map(value => Math.round(value * 64) / 64)),
        }));
}
/** How often the rectangles of a draw cover each pixel. Every six vertices are one. */
function covered({ points }: Draw): Map<string, number> {
    const pixels = new Map<string, number>();
    for (let at = 0; at < points.length; at += 6) {
        const xs = points.slice(at, at + 6).map(([x]) => x), ys = points.slice(at, at + 6).map(([, y]) => y);
        for (let y = Math.min(...ys); y < Math.max(...ys); y++) for (let x = Math.min(...xs); x < Math.max(...xs); x++) pixels.set(`${x},${y}`, (pixels.get(`${x},${y}`) ?? 0) + 1);
    }
    return pixels;
}
const bitmap = (r: Rig, width: number, height: number, originX: number, originY: number, moveX: number, moveY: number, address = DATA): number =>
    r.call("glBitmap", width, height, bits(originX), bits(originY), bits(moveX), bits(moveY), address);

describe("glBitmap", () => {
    test("covers every set pixel once, and equal rows with one rectangle", () => {
        const width = 27, height = 19, pitch = 4, image = Uint8Array.from({ length: pitch * height }, (_, i) => Math.imul(i + 3, 0x9E3779B1) >>> 24);
        const r = rig(), expected = new Map<string, number>();
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (image[y * pitch + (x >> 3)] & 0x80 >> (x & 7)) expected.set(`${x + 40},${y + 30}`, 1);
        r.mem.set(image, DATA);
        rasterAt(r, 40, 30);
        bitmap(r, width, height, 0, 0, 0, 0);
        const [draw] = draws(r), sorted = (map: Map<string, number>) => [...map].sort();
        expect(sorted(covered(draw))).toEqual(sorted(expected));
        r.mem.fill(0x3C, DATA, DATA + 16);
        bitmap(r, 8, 16, 0, 0, 0, 0);
        expect(draws(r).at(-1)!.points.slice(-6)).toEqual([[42, 30], [46, 30], [46, 46], [42, 30], [46, 46], [42, 46]]);
    });

    test("lies at the pixel of its origin and moves the raster position", () => {
        const r = rig();
        r.mem.fill(0xFF, DATA, DATA + 8);
        rasterAt(r, 10.75, 20.5);
        bitmap(r, 8, 8, 2.25, 0.75, 9.5, -1.25);
        expect(position(r)).toEqual([20.25, 19.25]);
        bitmap(r, 8, 8, 0, 0, 0, 0);
        const points = draws(r).flatMap(draw => draw.points);
        expect([points[0], points[2], points[6]]).toEqual([[8, 19], [16, 27], [20, 19]]);
    });

    test("without pixels, or while selecting, only moves", () => {
        const r = rig();
        rasterAt(r, 5, 5);
        bitmap(r, 0, 0, 0, 0, 3, 4, 0);
        r.call("glSelectBuffer", 16, OTHER);
        r.call("glRenderMode", GL_SELECT);
        bitmap(r, 8, 8, 0, 0, 1, 1);
        r.call("glRenderMode", GL_RENDER);
        expect(position(r)).toEqual([9, 10]);
        expect(draws(r)).toEqual([]);
        // A position out of the clip volume makes everything a no-op until the next one.
        rasterAt(r, -1, 5);
        bitmap(r, 8, 8, 0, 0, 1, 1);
        expect([position(r), draws(r), r.call("glGetError")]).toEqual([[9, 10], [], 0]);
    });

    test("has the errors of the specification", () => {
        const r = rig();
        bitmap(r, -1, 8, 0, 0, 1, 1);
        expect([r.call("glGetError"), position(r)]).toEqual([GL_INVALID_VALUE, [0, 0]]);
        r.call("glBegin", 0);
        bitmap(r, 8, 8, 0, 0, 1, 1);
        r.call("glEnd");
        expect([r.call("glGetError"), position(r)]).toEqual([GL_INVALID_OPERATION, [0, 0]]);
    });
});

describe("images at the raster position", () => {
    test("are one rectangle in front of the first texture unit, whatever the state of polygons is", () => {
        const r = rig(), ctx = r.context();
        r.call("glBindTexture", GL_TEXTURE_2D, 9);
        r.call("glTexImage2D", GL_TEXTURE_2D, 0, GL_RGBA, 1, 1, 0, GL_RGBA, GL_UNSIGNED_BYTE, DATA);
        for (const state of [GL_TEXTURE_2D, GL_CULL_FACE, GL_POLYGON_STIPPLE]) r.call("glEnable", state);
        r.call("glPolygonMode", GL_FRONT_AND_BACK, GL_LINE);
        r.call("glDepthRange", ...doubleWords(0.25, 0.5));
        r.call("glViewport", 3, 4, 5, 6);
        r.call("glPixelZoom", bits(2), bits(3));
        ctx.rasterPosX = 10;
        ctx.rasterPosY = 20;
        r.call("glDrawPixels", 4, 5, GL_RGBA, GL_UNSIGNED_BYTE, DATA);
        const [{ i, f, points }] = draws(r);
        expect([points[0], points[2]]).toEqual([[10, 20], [18, 35]]);
        expect([i[CI_FLAGS] & (DF_CULL | DF_POLYGON_STIPPLE), i[CI_POLYGON_MODE], i[CI_VP_X], i[CI_VP_W], f[CF_DEPTH_RANGE_NEAR], f[CF_DEPTH_RANGE_FAR]])
            .toEqual([0, GL_FILL, 0, guestDrawableSize(ctx.drawableDC).width, 0, 1]);
        expect([i[CI_TEXENV0], i[CI_TEX_ID1], i[CI_TEXENV1]]).toEqual([GL_REPLACE, 9, GL_MODULATE]);
        expect(ctx.textures.get(i[CI_TEX_ID0])!.images[0]).toMatchObject({ width: 4, height: 5 });
    });

    test("without texels or place are not drawn", () => {
        const r = rig();
        r.call("glPixelZoom", bits(0.125), bits(1));
        r.call("glDrawPixels", 2, 2, GL_RGBA, GL_UNSIGNED_BYTE, DATA);
        r.call("glPixelZoom", bits(1), bits(1));
        r.call("glDrawPixels", 0, 2, GL_RGBA, GL_UNSIGNED_BYTE, DATA);
        expect([draws(r), r.call("glGetError")]).toEqual([[], 0]);
        for (const [args, error] of [[[-1, 2, GL_RGBA, GL_UNSIGNED_BYTE, DATA], GL_INVALID_VALUE], [[2, 2, 7, GL_UNSIGNED_BYTE, DATA], GL_INVALID_ENUM]] as const) {
            r.call("glDrawPixels", ...args);
            expect(r.call("glGetError")).toBe(error);
        }
    });

    test("of the window are copied between the draws", () => {
        const r = rig(), ctx = r.context();
        ctx.executor = {} as never;
        r.call("glRecti", 0, 0, 8, 8);
        r.call("glCopyPixels", 0, 0, 4, 4, GL_COLOR);
        r.call("glCopyPixels", 1, 1, 4, 4, GL_COLOR);
        const { commands: { i32, count } } = ctx, types = Array.from({ length: count }, (_, c) => i32[c * CMD_I32 + CI_TYPE]);
        const { VIEWPORT, DRAW, COPY_TEX_IMAGE } = GLDrawCommandType;
        expect(types).toEqual([VIEWPORT, DRAW, COPY_TEX_IMAGE, DRAW, COPY_TEX_IMAGE, DRAW]);
        expect(i32[3 * CMD_I32 + CI_TEX_ID0]).toBe(i32[2 * CMD_I32 + CI_COPY_TEX_ID]);
        for (const [args, error] of [[[0, 0, 4, 4, 5], GL_INVALID_ENUM], [[0, 0, 4, -4, GL_COLOR], GL_INVALID_VALUE]] as const) {
            r.call("glCopyPixels", ...args);
            expect(r.call("glGetError")).toBe(error);
        }
    });
});

describe("depth and stencil values at the raster position", () => {
    const DEPTH = 0x1902, STENCIL = 0x1901, BOTH = 0x84F9, PACKED = 0x84FA, UINT = 0x1405, DEPTH_BIT = 0x100, STENCIL_BIT = 0x400, GL_LESS = 0x201, GL_ALWAYS = 0x207, DEPTH_TEST = 0x0B71;
    const { DRAW, BLIT } = GLDrawCommandType;
    function setup() {
        const r = rig(), ctx = r.context();
        ctx.executor = {} as never;
        new Uint32Array(r.mem.buffer, DATA, 2).set([0x123456FF, 0xFFFFFFFF]);
        const blits = (): number[][] => Array.from({ length: ctx.commands.count }, (_, c) => ctx.commands.i32.subarray(c * CMD_I32, (c + 1) * CMD_I32)).filter(I => I[CI_TYPE] === BLIT)
            .map(I => [I[CI_BLIT_MASK], I[CI_BLIT_DEPTH_FUNC], I[CI_BLIT_KEPT_STENCIL], I[CI_BLIT_FLAGS] & BLIT_FROM_WINDOW]);
        const types = (): number[] => Array.from({ length: ctx.commands.count }, (_, c) => ctx.commands.typeAt(c)).filter(type => type === DRAW || type === BLIT);
        return { ...r, r, ctx, blits, types, draw: (format: number, type = UINT) => r.call("glDrawPixels", 1, 1, format, type, DATA) };
    }

    test("are fragments when they are depth values alone", () => {
        const { r, ctx, draw, blits, types } = setup();
        // Without the test the depth buffer stays as it is.
        draw(DEPTH);
        expect(types()).toEqual([DRAW]);
        r.call("glEnable", DEPTH_TEST);
        r.call("glDepthFunc", GL_ALWAYS);
        draw(DEPTH);
        expect([types(), blits()]).toEqual([[DRAW, DRAW, BLIT], [[DEPTH_BIT, GL_ALWAYS, 0, 0]]]);
        r.call("glDepthFunc", GL_LESS);
        r.call("glColorMask", 0, 0, 0, 0);
        draw(DEPTH);
        expect([types().at(-1), blits()[1]]).toEqual([BLIT, [DEPTH_BIT, GL_LESS, 0, 0]]);
        r.call("glDepthMask", 0);
        draw(DEPTH);
        expect([types().length, r.call("glGetError")]).toEqual([4, 0]);
        expect([...ctx.textures.values()].flatMap(texture => texture.images).map(image => image && new Uint32Array(image.data!.slice().buffer)[0] >>> 8)).toEqual([0x123457]);
    });

    test("are only masked when stencil values are among them", () => {
        const { r, draw, blits, types } = setup();
        r.call("glEnable", DEPTH_TEST);
        r.call("glStencilMask", 0x0F);
        draw(STENCIL);
        r.call("glCopyPixels", 0, 0, 4, 4, 0x1801);
        r.call("glCopyPixels", 0, 0, 4, 4, 0x1802);
        expect(blits()).toEqual([[STENCIL_BIT, GL_ALWAYS, 0xF0, 0], [DEPTH_BIT, GL_LESS, 0xF0, BLIT_FROM_WINDOW], [STENCIL_BIT, GL_ALWAYS, 0xF0, BLIT_FROM_WINDOW]]);
        expect([types(), r.call("glGetError")]).toEqual([[BLIT, BLIT, BLIT], 0]);
        // A plain context has no formats with both.
        for (const call of [() => draw(BOTH, PACKED), () => r.call("glCopyPixels", 0, 0, 4, 4, BOTH)]) {
            call();
            expect(r.call("glGetError")).toBe(GL_INVALID_ENUM);
        }
        expect(types().length).toBe(3);
    });

    test("are kept in a list", () => {
        const { r, blits } = setup();
        r.call("glNewList", 3, GL_COMPILE);
        r.call("glDrawPixels", 2, 1, STENCIL, UINT, DATA);
        r.call("glEndList");
        r.mem.fill(0, DATA, DATA + 8);
        expect(blits()).toEqual([]);
        r.call("glCallList", 3);
        expect([blits(), r.call("glGetError")]).toEqual([[[STENCIL_BIT, GL_ALWAYS, 0, 0]], 0]);
        expect([...r.context().textures.values()].flatMap(texture => texture.images).map(image => image && [...image.data!].filter((_, i) => (i & 3) === 0))).toEqual([[0xFF, 0xFF]]);
    });
});

test("glRect is a polygon that a list keeps as one call", () => {
    const r = rig();
    r.call("glBegin", 0);
    r.call("glRectf", 0, 0, 0, 0);
    r.call("glEnd");
    expect(r.call("glGetError")).toBe(GL_INVALID_OPERATION);
    new Int32Array(r.mem.buffer, DATA, 4).set([1, 2, 5, 7]);
    r.call("glNewList", 3, GL_COMPILE);
    r.call("glRectiv", DATA, DATA + 8);
    r.call("glEndList");
    r.mem.fill(0, DATA, DATA + 16);
    expect(draws(r).length).toBe(0);
    r.call("glCallList", 3);
    r.call("glRectd", ...doubleWords(1, 2, 5, 7));
    const points = draws(r).flatMap(draw => draw.points);
    expect(points.length).toBe(12);
    expect(points.slice(0, 6)).toEqual(points.slice(6));
    expect([Math.min(...points.map(([x]) => x)), Math.max(...points.map(([, y]) => y))]).toEqual([1, 7]);
});

describe("glPolygonStipple", () => {
    const pattern = (r: Rig, value: number): void => {
        r.mem.fill(value, DATA, DATA + 128);
        r.call("glPolygonStipple", DATA);
    };

    test("goes with the draw that it was set for", () => {
        const r = rig(), { vertArena } = r.context();
        const lastRow = ({ i }: Draw): number => new Int32Array(vertArena.data.buffer, vertArena.data.byteOffset + (i[CI_VERT_OFFSET] + i[CI_VERT_COUNT] * VERT_FLOATS) * 4, 32)[31];
        r.call("glEnable", GL_POLYGON_STIPPLE);
        for (const value of [0x11, 0x22]) {
            pattern(r, value);
            r.call("glRecti", 0, 0, 4, 4);
        }
        r.call("glPolygonMode", GL_FRONT_AND_BACK, GL_LINE);
        r.call("glRecti", 0, 0, 4, 4);
        r.call("glPolygonMode", GL_FRONT_AND_BACK, GL_FILL);
        r.call("glDisable", GL_POLYGON_STIPPLE);
        r.call("glRecti", 0, 0, 4, 4);
        const drawn = draws(r);
        expect(drawn.map(({ i }) => (i[CI_FLAGS] & DF_POLYGON_STIPPLE) !== 0)).toEqual([true, true, false, false]);
        expect(drawn.slice(0, 2).map(lastRow)).toEqual([0x11111111, 0x22222222]);
    });

    test("discards at the start of either kind of fragment function", () => {
        const rows = new Int32Array(32).fill(-2);
        const named = stippledShader("@fragment\nfn main(input: Vary) -> @location(0) vec4f {\n    return x;\n}\n", rows, 2, 600);
        expect(named).toMatch(/fn main\(input: Vary\) -> @location\(0\) vec4f \{\s+if \(.*input\.position\.x.*discard; \}\s+return x;/);
        const bare = stippledShader("@fragment fn main() {\n}\n", rows, 1, 600);
        expect(bare).toMatch(/fn main\(@builtin\(position\) bsPlace: vec4f\) \{\s+if \(.*bsPlace\.x.*discard; \}/);
        expect(bare).toContain("4294967294u");
    });
});

describe("wglUseFontBitmaps", () => {
    const { gdiContext: gdi } = System.getInstance(), HDC = 0xF0F1;
    const undo: (() => void)[] = [];
    afterEach(() => { for (const step of undo.splice(0)) step(); });

    function font(): string[] {
        const asked: string[] = [];
        gdi.hdcStates.set(HDC, {} as never);
        // Rows from the top in four bytes each: a glyph of 9 by 2 pixels whose upper row is full.
        const glyph = { bitmap: Uint8Array.of(0xFF, 0x80, 0, 0, 0x80, 0, 0, 0), blackBoxX: 9, blackBoxY: 2, originX: 1, originY: 5, cellIncX: 11, cellIncY: 0 };
        const outline = spyOn(gdi, "getGlyphOutline").mockImplementation(((_dc: number, char: string) => {
            asked.push(char);
            return char === " " ? { ...glyph, bitmap: undefined, blackBoxX: 0, blackBoxY: 0, cellIncX: 6 } : glyph;
        }) as never);
        undo.push(() => outline.mockRestore(), () => gdi.hdcStates.delete(HDC));
        return asked;
    }

    test("makes a list for each glyph, which draws it at its origin and moves on", () => {
        const r = rig(), asked = font();
        expect(r.call("wglUseFontBitmapsA", HDC, 32, 3, 1000)).toBe(1);
        expect(asked).toEqual([" ", "!", "\""]);
        rasterAt(r, 20, 30);
        for (const list of [1000, 1001]) r.call("glCallList", list);
        expect(position(r)).toEqual([37, 30]);
        // The lower row of the glyph is 3 pixels above the base line, and it begins one pixel to the right.
        expect([...covered(draws(r)[0]).keys()].sort()).toEqual(["27,33", ...Array.from({ length: 9 }, (_, x) => `${x + 27},34`)].sort());
        expect(r.call("glGenLists", 1)).toBe(1003);
    });

    test("fails without a device context, and between glNewList and glEndList", () => {
        const r = rig();
        expect(r.call("wglUseFontBitmapsW", HDC, 32, 1, 1000)).toBe(0);
        font();
        r.call("glNewList", 5, GL_COMPILE);
        r.call("wglUseFontBitmapsW", HDC, 32, 1, 1000);
        r.call("glEndList");
        expect([r.call("glGetError"), r.call("glIsList", 1000)]).toEqual([GL_INVALID_OPERATION, 0]);
    });
});
