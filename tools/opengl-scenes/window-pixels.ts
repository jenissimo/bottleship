/**
 * Drawing whose pixels follow from the specification alone: rectangles, bitmaps and images at the raster position, copies of the
 * window and stippled polygons. WebGL2 has none of it, so its side shows a canvas that the scene fills pixel by pixel.
 */

import { doubleWords } from "../tests/helpers/stack-words";
import { SIZE, type Guest, type SceneGL } from "./guest-gl";
import type { Scene } from "./scenes";

type Color = readonly number[];
const BACKGROUND: Color = [32, 64, 96, 255], RED: Color = [255, 0, 0, 255], GREEN: Color = [0, 255, 0, 255], BLUE: Color = [0, 0, 255, 255], YELLOW: Color = [255, 255, 0, 255], WHITE: Color = [255, 255, 255, 255];

const PROJECTION = 0x1701, COMPILE = 0x1300, QUADS = 7, LINES = 1, REPLACE = 0x1E01, MODULATE = 0x2100, TEXTURE_ENV = 0x2300, TEXTURE_ENV_MODE = 0x2200, ALPHA_TEST = 0x0BC0, POLYGON_STIPPLE = 0x0B42;
const FRONT_AND_BACK = 0x0408, LINE = 0x1B01, FILL = 0x1B02, COLOR = 0x1800, UNPACK_ALIGNMENT = 0x0CF5, UNPACK_LSB_FIRST = 0x0CF1;
const word = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

class Canvas {
    readonly pixels = new Uint8Array(SIZE * SIZE * 4);
    constructor() { this.fill(0, 0, SIZE, SIZE, BACKGROUND); }
    set(x: number, y: number, color: Color): void { if (x >= 0 && y >= 0 && x < SIZE && y < SIZE) this.pixels.set(color, (y * SIZE + x) * 4); }
    get(x: number, y: number): Color { return [...this.pixels.subarray((y * SIZE + x) * 4, (y * SIZE + x + 1) * 4)]; }
    fill(x0: number, y0: number, x1: number, y1: number, color: Color, isDrawn: (x: number, y: number) => boolean = () => true): void {
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (isDrawn(x, y)) this.set(x, y, color);
    }
    /** Every pixel whose centre is in a texel, or on its left or lower edge, takes it. */
    image(left: number, bottom: number, zoomX: number, zoomY: number, width: number, height: number, texel: (x: number, y: number) => Color): void {
        const place = (position: number, zoom: number): number => zoom > 0 ? Math.floor(position / zoom) : Math.ceil(position / zoom) - 1;
        for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
            const column = place(x + 0.5 - left, zoomX), row = place(y + 0.5 - bottom, zoomY);
            if (column >= 0 && row >= 0 && column < width && row < height) this.set(x, y, texel(column, row));
        }
    }
    show(gl: SceneGL): void {
        gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, SIZE, SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.pixels);
        for (const parameter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, parameter, gl.NEAREST);
        gl.useProgram(gl.program("in vec2 position; void main() { gl_Position = vec4(position, 0.0, 1.0); }",
            "uniform sampler2D canvas; out vec4 result; void main() { result = texelFetch(canvas, ivec2(gl_FragCoord.xy), 0); }", { position: 0 }));
        gl.enableVertexAttribArray(0);
        gl.clientPointer(0, 2, gl.FLOAT, false, 0, Float32Array.of(-1, -1, 3, -1, -1, 3));
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
}

/** Positions of the program are those of the window. */
function windowCoordinates({ gl, call }: Guest): void {
    gl.viewport(0, 0, SIZE, SIZE);
    gl.clearColor(...BACKGROUND.map(value => value / 255) as [number, number, number, number]);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    call("glMatrixMode", PROJECTION);
    call("glLoadIdentity");
    call("glOrtho", ...doubleWords(0, SIZE, 0, SIZE, -1, 1));
    call("glPixelStorei", UNPACK_ALIGNMENT, 1);
}
const color = ({ call }: Guest, value: Color): unknown => call("glColor4ub", ...value);
function polygon({ call }: Guest, mode: number, ...corners: number[][]): void {
    call("glBegin", mode);
    for (const [x, y] of corners) call("glVertex2f", word(x), word(y));
    call("glEnd");
}
const block = (guest: Guest, x0: number, y0: number, x1: number, y1: number): void => polygon(guest, QUADS, [x0, y0], [x1, y0], [x1, y1], [x0, y1]);
const rasterAt = ({ call }: Guest, x: number, y: number, z = 0): unknown => call("glRasterPos3f", word(x), word(y), word(z));

function scene(name: string, draw: (canvas: Canvas) => void, guest: (guest: Guest) => void): Scene[] {
    const whole: Scene = {
        name,
        draw(gl) {
            const canvas = new Canvas();
            draw(canvas);
            canvas.show(gl);
        },
        guest(ours) {
            windowCoordinates(ours);
            guest(ours);
        },
    };
    return [whole, { ...whole, name: `${name}, in a plain context`, context: "plain" }];
}

const noise = (seed: number): number => (Math.imul(seed + 17, 0x9E3779B1) >>> 11) & 0xFF;

// ---- bitmaps

const LETTER_WIDTH = 21, LETTER_HEIGHT = 13, PITCH = 3;
const LETTER = Uint8Array.from({ length: PITCH * LETTER_HEIGHT }, (_, i) => noise(i) | (i % 5 === 2 ? 0xFF : 0));
const isInk = (x: number, y: number): boolean => (LETTER[y * PITCH + (x >> 3)] >> (7 - (x & 7)) & 1) !== 0;
const letter = (canvas: Canvas, left: number, bottom: number, ink: Color, isDrawn: (x: number, y: number) => boolean = () => true): void =>
    canvas.fill(left, bottom, left + LETTER_WIDTH, bottom + LETTER_HEIGHT, ink, (x, y) => isInk(x - left, y - bottom) && isDrawn(x, y));
const bitmap = ({ call, store }: Guest, originX: number, originY: number, moveX = 0, moveY = 0, bits = LETTER): unknown =>
    call("glBitmap", LETTER_WIDTH, LETTER_HEIGHT, word(originX), word(originY), word(moveX), word(moveY), store(bits));

// ---- images

const IMAGE_WIDTH = 5, IMAGE_HEIGHT = 4;
const texel = (x: number, y: number): Color => [x * 60, y * 80, 255 - x * 40, 255];
const IMAGE = Uint8Array.from(Array.from({ length: IMAGE_WIDTH * IMAGE_HEIGHT }, (_, i) => texel(i % IMAGE_WIDTH, Math.floor(i / IMAGE_WIDTH))).flat());
const image = ({ gl, call, store }: Guest): unknown => call("glDrawPixels", IMAGE_WIDTH, IMAGE_HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, store(IMAGE));
/** Raster position, zoom. */
const IMAGES = [[3, 3, 1, 1], [12.25, 3, 3, 2], [44, 12, -3, -2], [50.5, 3.75, 2.5, 1.5], [3, 30, 1.5, 5], [30.25, 40, -2.25, 3.5], [40, 60, 4, -7]];

// ---- stipple

/** Blocks with an uneven edge, so that neither turning nor moving the pattern gives the same. */
const patternRow = (seed: number, y: number): number => ((noise(seed + (y >> 2)) * 0x01010101) ^ (y & 3 ? 0 : 0x80000001)) >>> 0;
const inPattern = (seed: number) => (x: number, y: number): boolean => (patternRow(seed, y & 31) >>> (31 - (x & 31)) & 1) !== 0;
const setPattern = ({ call, store }: Guest, seed: number): unknown =>
    call("glPolygonStipple", store(Uint8Array.from({ length: 128 }, (_, i) => patternRow(seed, i >> 2) >>> (24 - (i & 3) * 8))));

const stippled: Scene = {
    name: "stippled polygons with a program",
    draw(gl) {
        const canvas = new Canvas();
        canvas.fill(0, 0, 40, SIZE, RED, inPattern(1));
        canvas.fill(40, 0, SIZE, SIZE, GREEN, inPattern(2));
        canvas.fill(20, 20, 50, 30, BLUE);
        canvas.show(gl);
    },
    guest(guest) {
        const { gl, call } = guest;
        windowCoordinates(guest);
        const program = gl.program(`in vec2 position; void main() { gl_Position = vec4(position / ${SIZE / 2}.0 - 1.0, 0.0, 1.0); }`, "uniform vec4 shade; out vec4 result; void main() { result = shade; }", { position: 0 });
        gl.useProgram(program);
        gl.enableVertexAttribArray(0);
        const shade = gl.getUniformLocation(program, "shade");
        const fill = (x0: number, y0: number, x1: number, y1: number, ink: Color): void => {
            gl.uniform4f(shade, ink[0] / 255, ink[1] / 255, ink[2] / 255, 1);
            gl.clientPointer(0, 2, gl.FLOAT, false, 0, Float32Array.of(x0, y0, x1, y0, x0, y1, x1, y1));
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        };
        call("glEnable", POLYGON_STIPPLE);
        setPattern(guest, 1);
        fill(0, 0, 40, SIZE, RED);
        setPattern(guest, 2);
        fill(40, 0, SIZE, SIZE, GREEN);
        call("glDisable", POLYGON_STIPPLE);
        fill(20, 20, 50, 30, BLUE);
    },
};

const RECT_FORMS = ["s", "i", "f", "d"] as const;
const rectOf = (i: number): number[] => [2 + i * 15, 3 + i * 5, 14 + i * 15, 25 + i * 2];

export const WINDOW_PIXELS: readonly Scene[] = [
    ...scene("glRect in every form", canvas => {
        RECT_FORMS.forEach((_, i) => {
            const [x0, y0, x1, y1] = rectOf(i);
            canvas.fill(x0, y0, x1, y1, RED);
            canvas.fill(x0, y0 + 30, x1, y1 + 30, YELLOW);
        });
    }, guest => {
        const { call, store } = guest;
        RECT_FORMS.forEach((form, i) => {
            const [x0, y0, x1, y1] = rectOf(i), words = (...values: number[]): number[] => form === "f" ? values.map(word) : form === "d" ? doubleWords(...values) : values;
            const array = (...values: number[]) => store(new { s: Int16Array, i: Int32Array, f: Float32Array, d: Float64Array }[form](values));
            color(guest, RED);
            // The corners can come in any order.
            call(`glRect${form}`, ...i & 1 ? words(x0, y0, x1, y1) : words(x1, y1, x0, y0));
            color(guest, YELLOW);
            call(`glRect${form}v`, array(x1, y0 + 30), array(x0, y1 + 30));
        });
    }),
    ...scene("bitmaps at parts of a pixel, over the edges and out of the viewport", canvas => {
        letter(canvas, 3, 4, RED);
        letter(canvas, 25, 2, RED);
        letter(canvas, -6, 20, GREEN);
        letter(canvas, 50, 55, BLUE);
        letter(canvas, 30, 30, YELLOW);
    }, guest => {
        const { gl, call } = guest;
        color(guest, RED);
        rasterAt(guest, 5.75, 4.5);
        // Colours after glRasterPos are for the next one.
        color(guest, GREEN);
        bitmap(guest, 2.25, 0, 20, -1.75);
        bitmap(guest, 0.5, 0);
        rasterAt(guest, 0, 20);
        bitmap(guest, 5.5, 0);
        color(guest, BLUE);
        rasterAt(guest, 50, 60);
        bitmap(guest, 0, 5);
        color(guest, YELLOW);
        gl.viewport(30, 30, 4, 4);
        rasterAt(guest, 0, 0);
        bitmap(guest, 0, 0);
        // A position out of the clip volume draws nothing.
        rasterAt(guest, -1, 0);
        bitmap(guest, 0, 0);
    }),
    ...scene("bitmaps with blending, scissor, depth, a texture and in lists", canvas => {
        canvas.fill(0, 0, SIZE, 32, RED);
        letter(canvas, 4, 4, YELLOW);
        letter(canvas, 9, 9, WHITE, (x, y) => !isInkAt(x - 4, y - 4));
        letter(canvas, 9, 9, YELLOW, (x, y) => isInkAt(x - 4, y - 4));
        letter(canvas, 9, 9, WHITE);
        letter(canvas, 36, 4, GREEN, x => x >= 40 && x < 50);
        letter(canvas, 4, 36, BLUE);
        for (const x of [30, 41]) letter(canvas, x, 45, GREEN);
    }, guest => {
        const { gl, call } = guest;
        color(guest, RED);
        gl.enable(gl.DEPTH_TEST);
        block(guest, 0, 0, SIZE, 32);
        // Red and green are yellow, and with blue white: each pixel is blended once.
        gl.depthFunc(gl.LEQUAL);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE);
        color(guest, GREEN);
        rasterAt(guest, 4, 4);
        bitmap(guest, 0, 0);
        color(guest, [0, 255, 255, 255]);
        rasterAt(guest, 9, 9);
        bitmap(guest, 0, 0);
        gl.disable(gl.BLEND);
        // Behind the block.
        rasterAt(guest, 40, 18, -0.5);
        bitmap(guest, 0, 0);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(40, 0, 10, SIZE);
        color(guest, GREEN);
        rasterAt(guest, 36, 4);
        bitmap(guest, 0, 0);
        gl.disable(gl.SCISSOR_TEST);
        gl.enable(gl.TEXTURE_2D);
        gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array.of(...RED, ...BLUE));
        for (const parameter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, parameter, gl.NEAREST);
        call("glTexEnvi", TEXTURE_ENV, TEXTURE_ENV_MODE, MODULATE);
        color(guest, WHITE);
        call("glTexCoord2f", word(0.75), word(0.5));
        rasterAt(guest, 4, 36);
        bitmap(guest, 0, 0);
        gl.disable(gl.TEXTURE_2D);
        const mirrored = LETTER.map(byte => Number.parseInt([...byte.toString(2).padStart(8, "0")].reverse().join(""), 2));
        call("glNewList", 5, COMPILE);
        call("glPixelStorei", UNPACK_LSB_FIRST, 1);
        bitmap(guest, 0, 0, 11, 0, mirrored);
        call("glPixelStorei", UNPACK_LSB_FIRST, 0);
        call("glEndList");
        color(guest, GREEN);
        rasterAt(guest, 30, 45);
        call("glCallList", 5);
        call("glCallList", 5);
    }),
    ...scene("images with zoom at parts of a pixel", canvas => {
        for (const [x, y, zoomX, zoomY] of IMAGES) canvas.image(x, y, zoomX, zoomY, IMAGE_WIDTH, IMAGE_HEIGHT, texel);
    }, guest => {
        // The state of polygons is not for images.
        guest.call("glCullFace", FRONT_AND_BACK);
        guest.gl.enable(guest.gl.CULL_FACE);
        guest.call("glPolygonMode", FRONT_AND_BACK, LINE);
        for (const [x, y, zoomX, zoomY] of IMAGES) {
            rasterAt(guest, x, y);
            guest.call("glPixelZoom", word(zoomX), word(zoomY));
            image(guest);
        }
    }),
    ...scene("images with a texture, alpha and depth tests, and later draws", canvas => {
        canvas.image(4, 4, 4, 4, IMAGE_WIDTH, IMAGE_HEIGHT, (x, y) => [0, texel(x, y)[1], 0, 255]);
        canvas.image(34, 8, 4, 4, IMAGE_WIDTH, IMAGE_HEIGHT, texel);
        canvas.image(30, 4, 4, 4, IMAGE_WIDTH, IMAGE_HEIGHT, texel);
        canvas.fill(4, 40, 20, 50, YELLOW);
    }, guest => {
        const { gl, call } = guest;
        call("glPixelZoom", word(4), word(4));
        gl.enable(gl.TEXTURE_2D);
        gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array.of(...GREEN));
        for (const parameter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, parameter, gl.NEAREST);
        call("glTexEnvi", TEXTURE_ENV, TEXTURE_ENV_MODE, MODULATE);
        rasterAt(guest, 4, 4);
        image(guest);
        gl.disable(gl.TEXTURE_2D);
        gl.enable(gl.DEPTH_TEST);
        rasterAt(guest, 30, 4, 0.5);
        image(guest);
        rasterAt(guest, 34, 8, -0.5);
        image(guest);
        gl.disable(gl.DEPTH_TEST);
        call("glEnable", ALPHA_TEST);
        call("glAlphaFunc", gl.LESS, word(0.5));
        rasterAt(guest, 30, 30);
        image(guest);
        call("glDisable", ALPHA_TEST);
        gl.enable(gl.TEXTURE_2D);
        call("glTexEnvi", TEXTURE_ENV, TEXTURE_ENV_MODE, REPLACE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array.of(...YELLOW));
        block(guest, 4, 40, 20, 50);
    }),
    ...scene("copies of the window onto itself", canvas => {
        canvas.image(2, 2, 2, 2, IMAGE_WIDTH, IMAGE_HEIGHT, texel);
        for (const [x, y, zoomX, zoomY] of [[6, 4, 1, 1], [30, 30, 3, 2.5], [60, 25, -2, -2]]) {
            const before = canvas.pixels.slice();
            canvas.image(x, y, zoomX, zoomY, 12, 9, (column, row) => [...before.subarray(((row + 2) * SIZE + column + 2) * 4, ((row + 2) * SIZE + column + 3) * 4)]);
        }
    }, guest => {
        guest.call("glPixelZoom", word(2), word(2));
        rasterAt(guest, 2, 2);
        image(guest);
        for (const [x, y, zoomX, zoomY] of [[6, 4, 1, 1], [30, 30, 3, 2.5], [60, 25, -2, -2]]) {
            guest.call("glPixelZoom", word(zoomX), word(zoomY));
            rasterAt(guest, x, y);
            guest.call("glCopyPixels", 2, 2, 12, 9, COLOR);
        }
    }),
    ...scene("stippled polygons, and lines and outlines without the pattern", canvas => {
        canvas.fill(0, 0, 40, 40, RED, inPattern(1));
        canvas.fill(3, 41, 37, 60, GREEN, inPattern(1));
        canvas.fill(41, 0, SIZE, 30, BLUE, inPattern(3));
        canvas.fill(41, 40, SIZE, 41, YELLOW);
        canvas.fill(41, 50, SIZE, 51, WHITE);
        canvas.fill(41, 55, SIZE, SIZE, WHITE);
    }, guest => {
        const { call } = guest;
        call("glEnable", POLYGON_STIPPLE);
        setPattern(guest, 1);
        color(guest, RED);
        block(guest, 0, 0, 40, 40);
        color(guest, GREEN);
        call("glRecti", 3, 41, 37, 60);
        setPattern(guest, 3);
        color(guest, BLUE);
        block(guest, 41, 0, SIZE, 30);
        color(guest, YELLOW);
        polygon(guest, LINES, [41, 40.5], [SIZE, 40.5]);
        color(guest, WHITE);
        call("glPolygonMode", FRONT_AND_BACK, LINE);
        block(guest, 41, 50.5, SIZE + 9, 50.5);
        call("glPolygonMode", FRONT_AND_BACK, FILL);
        call("glDisable", POLYGON_STIPPLE);
        block(guest, 41, 55, SIZE, SIZE);
    }),
    stippled,
    { ...stippled, name: `${stippled.name}, through a frame of its own`, guest: guest => { stippled.guest!(guest); guest.gl.submit(); } },
];

function isInkAt(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x < LETTER_WIDTH && y < LETTER_HEIGHT && isInk(x, y);
}
