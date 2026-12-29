/**
 * Which levels of a texture a draw reads. Every level has a colour of its own, and every square of
 * the picture asks for one level of detail. Our side makes each picture twice, with a program and
 * with glBegin.
 */

import type { Guest, SceneGL } from "./guest-gl";
import type { Scene } from "./scenes";

const SQUARE = 16, SQUARES = 64 / SQUARE;
const COLORS = [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [255, 255, 0, 255]];
const WHITE = [255, 255, 255, 255];

export interface Page {
    readonly gl: SceneGL;
    /** Fills the next square with a texture of `size` texels, 2 ** detail of them to a pixel, from the coordinate `start` on. */
    draw(size: number, detail: number, start?: number): void;
    image(level: number, width: number, height: number, color?: number[]): void;
    rectangle(level: number, x: number, y: number, width: number, height: number, color: number[]): void;
    filter(min: number): void;
    /** GL_TEXTURE_LOD_BIAS, which WebGL2 has only in the shader. */
    bias(levels: number): void;
    /** Goes on with a new texture. */
    texture(): void;
}

/** An image of 8 x 8 and every level below it. */
const whole = ({ image }: Page): void => [8, 4, 2, 1].forEach((size, level) => image(level, size, size));
const everyDetail = ({ draw }: Page): void => [0, 1, 2, 3].forEach(detail => draw(8, detail));

const STORIES: Readonly<Record<string, (page: Page) => void>> = {
    "one level for every size"(page) {
        whole(page);
        everyDetail(page);
        page.filter(page.gl.LINEAR);
        everyDetail(page);
    },
    "between two levels"(page) {
        whole(page);
        page.filter(page.gl.LINEAR_MIPMAP_LINEAR);
        for (const detail of [0.25, 0.5, 1.5, 2.75]) page.draw(8, detail);
    },
    "levels of an image that is not square"({ image, draw }) {
        [[8, 3], [4, 1], [2, 1], [1, 1]].forEach(([width, height], level) => image(level, width, height));
        for (const detail of [0, 1, 2, 3]) draw(8, detail);
    },
    "a level that is not there yet"(page) {
        const { gl, image, draw, filter } = page;
        image(0, 8, 8);
        image(1, 4, 4);
        image(3, 1, 1);
        draw(8, 0);
        filter(gl.NEAREST);
        draw(8, 0);
        filter(gl.NEAREST_MIPMAP_NEAREST);
        image(2, 2, 2);
        everyDetail(page);
        image(2, 2, 1);
        draw(8, 0);
    },
    "the first and the last level"(page) {
        const { gl } = page;
        whole(page);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 1);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 2);
        everyDetail(page);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
        gl.submit();
        everyDetail(page);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 2);
        everyDetail(page);
    },
    "a last level instead of the missing ones"(page) {
        const { gl, image, draw } = page;
        image(0, 8, 8);
        image(1, 4, 4);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 1);
        everyDetail(page);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 2);
        draw(8, 0);
    },
    "limits of the level of detail"(page) {
        const { gl } = page;
        whole(page);
        gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MIN_LOD, 2);
        everyDetail(page);
        gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MIN_LOD, -1000);
        gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MAX_LOD, 1);
        everyDetail(page);
        gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MAX_LOD, 0);
        everyDetail(page);
    },
    "a bias of the level"(page) {
        const { gl } = page;
        whole(page);
        page.bias(1);
        everyDetail(page);
        page.bias(-1);
        everyDetail(page);
        page.filter(gl.LINEAR_MIPMAP_LINEAR);
        page.bias(0.5);
        everyDetail(page);
        page.bias(0);
        page.draw(8, 0.5);
    },
    "coordinates that are mirrored"({ gl, draw, filter }) {
        filter(gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 8, 8, 0, gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array.from({ length: 256 }, (_, i) => [(i >> 2 & 7) * 32, (i >> 5) * 32, 128, 255][i & 3]));
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
        for (const start of [-1.5, 0.5]) draw(8, 0, start);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        for (const start of [-1.5, 0.5]) draw(8, -1, start);
    },
    "levels that change between the draws"(page) {
        const { gl, image, rectangle, draw } = page;
        whole(page);
        draw(8, 1);
        rectangle(1, 0, 0, 2, 4, WHITE);
        draw(8, 1);
        image(1, 4, 4, COLORS[3]);
        draw(8, 1);
        gl.submit();
        rectangle(1, 2, 0, 2, 2, WHITE);
        everyDetail(page);
        gl.submit();
        rectangle(2, 0, 0, 2, 1, COLORS[0]);
        everyDetail(page);
    },
    "an image that gets its levels later"(page) {
        const { gl, image, draw, filter } = page;
        filter(gl.NEAREST);
        image(0, 8, 8);
        draw(8, 0);
        gl.submit();
        draw(8, 0);
        [4, 2, 1].forEach((size, i) => image(i + 1, size, size));
        filter(gl.NEAREST_MIPMAP_NEAREST);
        everyDetail(page);
        // The levels stay, and the base level is another one.
        gl.submit();
        image(0, 4, 4, WHITE);
        draw(8, 0);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 1);
        draw(4, 0);
    },
    "copies of the framebuffer into a level"(page) {
        const { gl, draw } = page;
        gl.clearColor(1, 1, 1, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        whole(page);
        draw(8, 1);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 1, 0, 0, 40, 40, 2, 4);
        draw(8, 1);
        gl.copyTexImage2D(gl.TEXTURE_2D, 2, gl.RGBA, 40, 40, 2, 2, 0);
        gl.submit();
        everyDetail(page);
    },
    "a copy of the framebuffer that needs no level"({ gl, draw, filter }) {
        gl.clearColor(1, 1, 1, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 40, 40, 8, 8, 0);
        draw(8, 0);
        filter(gl.NEAREST);
        draw(8, 0);
    },
};

function play(gl: SceneGL, story: (page: Page) => void, bias: (levels: number) => void, square: (index: number, length: number, start: number) => void): void {
    gl.viewport(0, 0, 64, 64);
    gl.clearColor(0.25, 0.25, 0.25, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const texels = (count: number, color: number[]): Uint8Array => Uint8Array.from(Array(count).fill(color).flat());
    const filter = (min: number): void => gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, min);
    const texture = (): void => {
        gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        filter(gl.NEAREST_MIPMAP_NEAREST);
    };
    texture();
    let index = 0;
    story({
        gl, filter, texture, bias,
        draw: (size, detail, start = 0) => square(index++, SQUARE * 2 ** detail / size, start),
        image: (level, width, height, color = COLORS[level]) =>
            gl.texImage2D(gl.TEXTURE_2D, level, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, texels(width * height, color)),
        rectangle: (level, x, y, width, height, color) =>
            gl.texSubImage2D(gl.TEXTURE_2D, level, x, y, width, height, gl.RGBA, gl.UNSIGNED_BYTE, texels(width * height, color)),
    });
    if (index > SQUARES * SQUARES) throw new Error("the story has too many squares");
}

/** Left and bottom edge of a square, counted in squares. */
const place = (index: number): [number, number] => [index % SQUARES, Math.floor(index / SQUARES)];

const textureBias = (gl: SceneGL) => (levels: number): void => gl.texParameterf(gl.TEXTURE_2D, 0x8501, levels);
/** A bias of the unit that the one of the texture takes back in part. */
const sharedBias = ({ gl, call }: Guest) => (levels: number): void => {
    call("glTexEnvf", 0x8500, 0x8501, word(levels * 1.5));
    textureBias(gl)(levels * -0.5);
};

/** `lookup` may have the bias of the page as `shift`. */
function withProgram(gl: SceneGL, story: (page: Page) => void, lookup: string, ownBias = textureBias(gl)): void {
    const program = gl.program(
        `in vec2 corner; uniform vec4 square; out vec2 at; void main() { gl_Position = vec4((corner + square.xy) * ${2 / SQUARES} - 1.0, 0.0, 1.0); at = corner * square.z + square.w; }`,
        `in vec2 at; uniform sampler2D picture; uniform float shift; out vec4 result; void main() { result = ${lookup}; }`, { corner: 0 });
    gl.useProgram(program);
    const square = gl.getUniformLocation(program, "square");
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, Float32Array.of(0, 0, 1, 0, 0, 1, 1, 1), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const shift = gl.getUniformLocation(program, "shift");
    play(gl, story, lookup.includes("shift") ? levels => gl.uniform1f(shift, levels) : ownBias, (index, length, start) => {
        gl.uniform4f(square, ...place(index), length, start);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    });
}

const GL_TEXTURE_ENV = 0x2300, GL_TEXTURE_ENV_MODE = 0x2200, GL_REPLACE = 0x1E01, GL_QUADS = 7;
const word = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

function withFixedFunctions({ gl, call }: Guest, story: (page: Page) => void): void {
    call("glEnable", gl.TEXTURE_2D);
    call("glTexEnvi", GL_TEXTURE_ENV, GL_TEXTURE_ENV_MODE, GL_REPLACE);
    // What a texture that is not complete reads as in a shader.
    call("glColor3f", 0, 0, 0);
    play(gl, story, textureBias(gl), (index, length, start) => {
        const [left, bottom] = place(index);
        call("glBegin", GL_QUADS);
        for (const [x, y] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
            call("glTexCoord2f", word(x * length + start), word(y * length + start));
            call("glVertex2f", word((left + x) * 2 / SQUARES - 1), word((bottom + y) * 2 / SQUARES - 1));
        }
        call("glEnd");
    });
}

/** Our side tells `story` twice, and WebGL2 `reference`. */
export function bothWays(name: string, story: (page: Page) => void, reference = story, more: Partial<Scene> = {}): Scene[] {
    const draw = (gl: SceneGL): void => withProgram(gl, reference, "texture(picture, at, shift)");
    return [
        { ...more, name, oneScale: true, draw, guest: ({ gl }) => withProgram(gl, story, "texture(picture, at)") },
        { ...more, name: `${name}, with glBegin`, oneScale: true, draw, guest: guest => withFixedFunctions(guest, story) },
    ];
}

/** Ways to ask for a level, and each with the bias in the shader. */
const LOOKUPS = {
    "a level that the shader gives": ["textureLod(picture, at, 1.0)", "textureLod(picture, at, 1.0 + shift)"],
    "gradients that the shader gives": ["textureGrad(picture, at, dFdx(at), dFdy(at))", "texture(picture, at, shift)"],
    "a bias of the shader": ["texture(picture, at, 0.5)", "texture(picture, at, 0.5 + shift)"],
};
const biased = Object.entries(LOOKUPS).map(([name, [ours, reference]]): Scene => ({
    name: `the bias of a texture and ${name}`, oneScale: true,
    draw: gl => withProgram(gl, STORIES["a bias of the level"], reference), guest: ({ gl }) => withProgram(gl, STORIES["a bias of the level"], ours),
}));
const BIAS_OF_BOTH: Scene = {
    name: "a bias of the texture unit and one of its texture", oneScale: true,
    draw: gl => withProgram(gl, STORIES["a bias of the level"], "texture(picture, at, shift)"),
    guest: guest => withProgram(guest.gl, STORIES["a bias of the level"], "texture(picture, at)", sharedBias(guest)),
};

export const TEXTURE_LEVELS: readonly Scene[] = [...Object.entries(STORIES).flatMap(([name, story]) => bothWays(name, story)), ...biased, BIAS_OF_BOTH];