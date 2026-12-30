/**
 * DrawState draws an image with the size it has when the caller gives none, and in a state
 * (disabled, mono, union) repaints the image's shape in that state's colours. A splash
 * window that draws its bitmap this way stays blank if the call only answers TRUE.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { registerDrawStateExports } from "../../src/worker/modules/user32/draw-state";

const DST_COMPLEX = 0, DST_TEXT = 1, DST_BITMAP = 4, DSS_UNION = 0x10, DSS_DISABLED = 0x20, DSS_MONO = 0x80;
const WHITE = 0xffffff, BLACK = 0, RED = 0x0000ff, GREY = 0xc0c0c0;
const HDC = 1, TEXT = 0x100, W = 8, H = 4;

interface Surface { w: number; h: number; px: Uint32Array; textColor: number; bkColor: number; bkMode: number; brush: number; bitmap: number }
let surfaces: Map<number, Surface>;
let nextHandle: number;
let callback: { args: number[]; done: (answer: number) => number } | null;
let bitmap: number;
let mem: Uint8Array;
let savedInstance: unknown;
const brushes = new Map<number, number>([[0x80000004, BLACK]]);
const exports: Record<string, (ctx: never, mem: Uint8Array, args: number[]) => any> = {};

const surface = (w: number, h: number, colour: number): Surface =>
    ({ w, h, px: new Uint32Array(w * h).fill(colour), textColor: BLACK, bkColor: WHITE, bkMode: 0, brush: 0, bitmap: 0 });
const add = (s: Surface): number => { surfaces.set(nextHandle, s); return nextHandle++; };
const at = (x: number, y: number): number => surfaces.get(HDC)!.px[y * W + x]!;

/** COLORREF pixels; text is a solid 2x2 block per character. */
const gdi = {
    hdcStates: { get: (dc: number) => surfaces.get(dc) },
    getDC(dc: number) {
        const s = surfaces.get(dc);
        return s && {
            getImageData(_x: number, _y: number, w: number, h: number) {
                const data = new Uint8ClampedArray(w * h * 4);
                for (let i = 0; i < w * h; i++) data.set([s.px[i]! & 255, (s.px[i]! >> 8) & 255, (s.px[i]! >> 16) & 255, 255], i * 4);
                return { data, width: w, height: h };
            },
            putImageData(image: { data: Uint8ClampedArray }) {
                for (let i = 0; i < s.px.length; i++) s.px[i] = image.data[i * 4]! | (image.data[i * 4 + 1]! << 8) | (image.data[i * 4 + 2]! << 16);
            },
        };
    },
    createSizedMemoryDC: (w: number, h: number) => add(surface(w, h, WHITE)),
    createCompatibleDC: () => add(surface(1, 1, WHITE)),
    releaseDC: (dc: number) => surfaces.delete(dc),
    deleteDC: (dc: number) => surfaces.delete(dc),
    getCurrentObjectHandle: () => 0,
    selectObject(dc: number, handle: number) {
        const s = surfaces.get(dc)!;
        if (brushes.has(handle)) { s.brush = handle; return 1; }
        if (handle === bitmap) { Object.assign(s, { ...surfaces.get(bitmap)!, bitmap }); return 1; }
        return 0;
    },
    createSolidBrush(colour: number) { brushes.set(nextHandle, colour); return nextHandle++; },
    deleteObject: () => true,
    getBrushCss: (brush: number) => (brushes.has(brush) ? "#" : null),
    fillRect(dc: number, l: number, t: number, r: number, b: number, css?: string) {
        const s = surfaces.get(dc)!;
        for (let y = t; y < b; y++) for (let x = l; x < r; x++) s.px[y * s.w + x] = css ? WHITE : brushes.get(s.brush)!;
        return true;
    },
    drawText(dc: number, text: string, rect: { left: number; top: number }, format: number) {
        const s = surfaces.get(dc)!, width = text.length * 2, height = 2;
        if (!(format & 0x400)) {
            for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) s.px[(rect.top + y) * s.w + rect.left + x] = s.textColor;
        }
        return { width, height };
    },
    bitBlt(dst: number, x: number, y: number, w: number, h: number, src: number, sx: number, sy: number) {
        const d = surfaces.get(dst)!, s = surfaces.get(src)!;
        for (let row = 0; row < h; row++) for (let col = 0; col < w; col++) {
            if (y + row < d.h && x + col < d.w && sy + row < s.h && sx + col < s.w) d.px[(y + row) * d.w + x + col] = s.px[(sy + row) * s.w + sx + col]!;
        }
        return true;
    },
    getTextColor: (dc: number) => surfaces.get(dc)!.textColor,
    setTextColor: (dc: number, colour: number) => { surfaces.get(dc)!.textColor = colour; },
    getBkColor: (dc: number) => surfaces.get(dc)!.bkColor,
    setBkColor: (dc: number, colour: number) => { surfaces.get(dc)!.bkColor = colour; },
    setBkMode: (dc: number, mode: number) => { surfaces.get(dc)!.bkMode = mode; },
    invalidateImageDataCache() {},
};

beforeEach(() => {
    savedInstance = (System as any).instance;
    surfaces = new Map([[HDC, surface(W, H, GREY)]]);
    nextHandle = 0x1000;
    callback = null;
    mem = new Uint8Array(0x200);
    mem.set(new TextEncoder().encode("ab\0"), TEXT);
    // A 3x2 bitmap: red, with one white pixel in its corner.
    bitmap = System.getInstance().resourceProvider.registerUserObject({ type: "BITMAP", width: 3, height: 2 } as never);
    const picture = surface(3, 2, RED);
    picture.px[0] = WHITE;
    surfaces.set(bitmap, picture);
    const resourceProvider = System.getInstance().resourceProvider;
    (System as any).instance = {
        gdiContext: gdi, resourceProvider,
        process: { dispatcher: { callbackManager: {
            saveSuspendedThunkContext: () => 7,
            abandonSuspendedFrame() {},
            invokeCallback: (_proc: number, args: number[], _cleanup: number, done: (answer: number) => number) => {
                callback = { args, done };
                return { callbackId: 5 };
            },
        } } },
    };
    registerDrawStateExports(exports as never);
});
afterEach(() => { (System as any).instance = savedInstance; });

const draw = (data: number, x: number, y: number, flags: number, brush = 0, proc = 0, cx = 0, cy = 0, count = 0) =>
    exports["DrawStateA"]!({} as never, mem, [HDC, brush, proc, data, count, x, y, cx, cy, flags]);

test("a bitmap is copied at its own size when the caller gives none", () => {
    expect(draw(bitmap, 2, 1, DST_BITMAP)).toBe(1);
    expect([at(1, 1), at(2, 1), at(3, 1), at(4, 2), at(5, 2)]).toEqual([GREY, WHITE, RED, RED, GREY]);
    expect(surfaces.size).toBe(2);
});

test("a handle that is no bitmap fails and leaves the DC alone", () => {
    expect(draw(0xdead, 0, 0, DST_BITMAP)).toBe(0);
    expect(new Set(surfaces.get(HDC)!.px)).toEqual(new Set([GREY]));
});

test("mono lays the caller's brush through the shape and keeps what shows beside it", () => {
    const blue = gdi.createSolidBrush(0xff0000);
    expect(draw(bitmap, 0, 0, DST_BITMAP | DSS_MONO, blue)).toBe(1);
    expect([at(0, 0), at(1, 0), at(0, 1), at(3, 0)]).toEqual([GREY, 0xff0000, 0xff0000, GREY]);
});

test("union drops every other pixel of the shape", () => {
    expect(draw(TEXT, 0, 0, DST_TEXT | DSS_UNION)).toBe(1);
    expect([at(0, 0), at(1, 0), at(0, 1), at(1, 1)]).toEqual([BLACK, GREY, GREY, BLACK]);
});

test("disabled is the shape in the shadow colour over its highlight, one pixel off", () => {
    expect(draw(TEXT, 0, 0, DST_TEXT | DSS_DISABLED, 0, 0, 0, 0, 1)).toBe(1);
    const shadow = at(0, 0), highlight = at(2, 2);
    expect(shadow).not.toBe(highlight);
    expect([at(1, 1), at(2, 1), at(1, 2), at(2, 0), at(3, 2)]).toEqual([shadow, highlight, highlight, GREY, GREY]);
});

test("a complex image is what the callback paints over the window, and its answer is returned", () => {
    surfaces.get(HDC)!.bkMode = 2;
    expect(draw(0x55, 1, 1, DST_COMPLEX)).toBe(0);
    expect(draw(0x55, 1, 1, DST_COMPLEX, 0, 0x401000, 2, 2, 9)).toMatchObject({ callbackId: 5, suspendedForCallback: true, stackCleanup: 40 });
    const [dc, ...rest] = callback!.args;
    expect(rest).toEqual([0x55, 9, 2, 2]);
    expect(surfaces.get(dc!)!.bkMode).toBe(2);
    surfaces.get(dc!)!.px[3] = RED;
    expect(callback!.done(1)).toBe(1);
    expect([at(1, 1), at(2, 2)]).toEqual([GREY, RED]);
    expect(surfaces.has(dc!)).toBe(false);
});

test("GrayString draws text in the gray text colour, and nothing when its proc declines", () => {
    const gray = (proc: number, count: number) => exports["GrayStringA"]!({} as never, mem, [HDC, 0, proc, TEXT, count, 0, 0, 0, 0]);
    expect(gray(0, 0)).toBe(1);
    expect(at(0, 0)).not.toBe(GREY);
    surfaces.set(HDC, surface(W, H, GREY));
    expect(gray(0x401000, 2)).toMatchObject({ stackCleanup: 36 });
    expect(callback!.done(0)).toBe(0);
    expect(at(0, 0)).toBe(GREY);
});
