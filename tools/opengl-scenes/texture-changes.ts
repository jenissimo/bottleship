/**
 * One texture that changes between the draws of a batch: every draw shows it as it was then. Our
 * side makes each picture twice, with a program and with glBegin.
 */

import type { Guest, SceneGL } from "./guest-gl";
import type { Scene } from "./scenes";

const COLUMNS = 8;
const RED = [255, 0, 0, 255], GREEN = [0, 255, 0, 255], BLUE = [0, 0, 255, 255], YELLOW = [255, 255, 0, 255];

interface Page {
    readonly gl: SceneGL;
    readonly texture: WebGLTexture;
    /** Fills the next column with the texel at 1.25, 0.25: the first of its row with GL_REPEAT, the last with GL_CLAMP_TO_EDGE. */
    draw(): void;
    image(width: number, height: number, ...texels: number[][]): void;
    rectangle(x: number, y: number, width: number, height: number, ...texels: number[][]): void;
}

const STORIES: Readonly<Record<string, (page: Page) => void>> = {
    "a copy of the framebuffer, then an image": ({ gl, draw, image }) => {
        gl.clearColor(1, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 0, 0, 2, 2, 0);
        gl.clearColor(0, 0, 1, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        draw();
        image(2, 2, GREEN, GREEN, GREEN, GREEN);
        draw();
    },
    "an image, then a copy of the framebuffer": ({ gl, draw, image }) => {
        gl.clearColor(1, 1, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        image(2, 2, GREEN, GREEN, GREEN, GREEN);
        draw();
        gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 60, 0, 2, 2, 0);
        gl.clearColor(0, 0, 1, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        draw();
    },
    "an image, then larger copies of the framebuffer": ({ gl, draw, image }) => {
        gl.clearColor(1, 1, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        for (const size of [2, 4]) {
            image(1, 1, GREEN);
            draw();
            gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 60 - size, 0, size, size, 0);
            draw();
        }
    },
    "images of one size": ({ draw, image }) => {
        for (const color of [RED, GREEN, BLUE, YELLOW]) {
            image(1, 1, color);
            draw();
        }
    },
    "a rectangle, a parameter and an image of another size": ({ gl, draw, image, rectangle }) => {
        image(2, 2, RED, BLUE, RED, BLUE);
        draw();
        rectangle(0, 0, 1, 1, GREEN);
        draw();
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        draw();
        image(4, 1, YELLOW, YELLOW, YELLOW, RED);
        draw();
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
        draw();
    },
    "rectangles of a texture from an earlier batch": ({ gl, draw, image, rectangle }) => {
        image(2, 2, RED, BLUE, RED, BLUE);
        draw();
        gl.submit();
        draw();
        rectangle(0, 0, 1, 2, GREEN, GREEN);
        draw();
        rectangle(0, 0, 1, 1, YELLOW);
        rectangle(1, 0, 1, 1, RED);
        draw();
        gl.submit();
        draw();
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        draw();
    },
    "a parameter of a texture from an earlier batch": ({ gl, draw, image }) => {
        image(2, 1, RED, BLUE);
        draw();
        gl.submit();
        draw();
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        draw();
        gl.submit();
        draw();
    },
    "a texture that is deleted before the batch ends": ({ gl, texture, draw, image }) => {
        image(1, 1, GREEN);
        draw();
        gl.deleteTexture(texture);
        draw();
    },
};

function clear(gl: SceneGL): void {
    gl.viewport(0, 0, 64, 64);
    gl.clearColor(0.25, 0.25, 0.25, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
}

function play(gl: SceneGL, story: (page: Page) => void, column: (index: number) => void): void {
    clear(gl);
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    let index = 0;
    story({
        gl, texture,
        draw: () => column(index++),
        image: (width, height, ...texels) =>
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array.from(texels.flat())),
        rectangle: (x, y, width, height, ...texels) =>
            gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, width, height, gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array.from(texels.flat())),
    });
}

function withProgram(gl: SceneGL, story: (page: Page) => void): void {
    const program = gl.program(
        `in vec2 corner; uniform float column; void main() { gl_Position = vec4((corner.x + column) * ${2 / COLUMNS} - 1.0, corner.y * 2.0 - 1.0, 0.0, 1.0); }`,
        "uniform sampler2D picture; out vec4 result; void main() { result = texture(picture, vec2(1.25, 0.25)); }", { corner: 0 });
    gl.useProgram(program);
    const at = gl.getUniformLocation(program, "column");
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, Float32Array.of(0, 0, 1, 0, 0, 1, 1, 1), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    play(gl, story, index => {
        gl.uniform1f(at, index);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    });
}

const GL_TEXTURE_ENV = 0x2300, GL_TEXTURE_ENV_MODE = 0x2200, GL_REPLACE = 0x1E01, GL_QUADS = 7;
const word = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

function withFixedFunctions({ gl, call }: Guest, story: (page: Page) => void): void {
    call("glEnable", gl.TEXTURE_2D);
    call("glTexEnvi", GL_TEXTURE_ENV, GL_TEXTURE_ENV_MODE, GL_REPLACE);
    // What a texture without an image reads as in a shader.
    call("glColor3f", 0, 0, 0);
    call("glTexCoord2f", word(1.25), word(0.25));
    play(gl, story, index => {
        const left = index * 2 / COLUMNS - 1, right = left + 2 / COLUMNS;
        call("glBegin", GL_QUADS);
        for (const [x, y] of [[left, -1], [right, -1], [right, 1], [left, 1]]) call("glVertex2f", word(x), word(y));
        call("glEnd");
    });
}

export const TEXTURE_CHANGES: readonly Scene[] = [
    ...Object.entries(STORIES).flatMap(([name, story]): Scene[] => [
        { name, draw: gl => withProgram(gl, story) },
        { name: `${name}, with glBegin`, draw: gl => withProgram(gl, story), guest: guest => withFixedFunctions(guest, story) },
    ]),
    {
        name: "two pictures by glDrawPixels",
        draw(gl) {
            clear(gl);
            gl.enable(gl.SCISSOR_TEST);
            for (const [x, [r, g, b]] of [[0, RED], [32, GREEN]] as const) {
                gl.scissor(x, 0, 16, 16);
                gl.clearColor(r / 255, g / 255, b / 255, 1);
                gl.clear(gl.COLOR_BUFFER_BIT);
            }
        },
        guest({ gl, call, store }) {
            clear(gl);
            for (const [x, color] of [[-1, RED], [0, GREEN]] as const) {
                call("glRasterPos2f", word(x), word(-1));
                call("glDrawPixels", 16, 16, gl.RGBA, gl.UNSIGNED_BYTE, store(Uint8Array.from(Array(256).fill(color).flat())));
            }
        },
    },
];