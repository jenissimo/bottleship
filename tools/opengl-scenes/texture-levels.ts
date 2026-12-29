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
    /** Fills the next square with a texture of `size` texels, 2 ** detail of them to a pixel. */
    draw(size: number, detail: number): void;
    image(level: number, width: number, height: number, color?: number[]): void;
    rectangle(level: number, x: number, y: number, width: number, height: number, color: number[]): void;
    filter(min: number): void;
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

function play(gl: SceneGL, story: (page: Page) => void, square: (index: number, coordinate: number) => void): void {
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
        gl, filter, texture,
        draw: (size, detail) => square(index++, SQUARE * 2 ** detail / size),
        image: (level, width, height, color = COLORS[level]) =>
            gl.texImage2D(gl.TEXTURE_2D, level, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, texels(width * height, color)),
        rectangle: (level, x, y, width, height, color) =>
            gl.texSubImage2D(gl.TEXTURE_2D, level, x, y, width, height, gl.RGBA, gl.UNSIGNED_BYTE, texels(width * height, color)),
    });
    if (index > SQUARES * SQUARES) throw new Error("the story has too many squares");
}

/** Left and bottom edge of a square, counted in squares. */
const place = (index: number): [number, number] => [index % SQUARES, Math.floor(index / SQUARES)];

function withProgram(gl: SceneGL, story: (page: Page) => void): void {
    const program = gl.program(
        `in vec2 corner; uniform vec3 square; out vec2 at; void main() { gl_Position = vec4((corner + square.xy) * ${2 / SQUARES} - 1.0, 0.0, 1.0); at = corner * square.z; }`,
        "in vec2 at; uniform sampler2D picture; out vec4 result; void main() { result = texture(picture, at); }", { corner: 0 });
    gl.useProgram(program);
    const square = gl.getUniformLocation(program, "square");
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, Float32Array.of(0, 0, 1, 0, 0, 1, 1, 1), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    play(gl, story, (index, coordinate) => {
        gl.uniform3f(square, ...place(index), coordinate);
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
    play(gl, story, (index, coordinate) => {
        const [left, bottom] = place(index);
        call("glBegin", GL_QUADS);
        for (const [x, y] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
            call("glTexCoord2f", word(x * coordinate), word(y * coordinate));
            call("glVertex2f", word((left + x) * 2 / SQUARES - 1), word((bottom + y) * 2 / SQUARES - 1));
        }
        call("glEnd");
    });
}

/** Our side tells `story` twice, and WebGL2 `reference`. */
export function bothWays(name: string, story: (page: Page) => void, reference = story, more: Partial<Scene> = {}): Scene[] {
    const draw = (gl: SceneGL): void => withProgram(gl, reference);
    return [
        { ...more, name, oneScale: true, draw, guest: ({ gl }) => withProgram(gl, story) },
        { ...more, name: `${name}, with glBegin`, oneScale: true, draw, guest: guest => withFixedFunctions(guest, story) },
    ];
}

export const TEXTURE_LEVELS: readonly Scene[] = Object.entries(STORIES).flatMap(([name, story]) => bothWays(name, story));