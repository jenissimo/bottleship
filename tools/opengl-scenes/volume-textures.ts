/** Textures of three dimensions and of one. WebGL2 has none of one, so there a picture that is one texel high stands for it. */

import type { Guest, SceneGL } from "./guest-gl";
import { noise } from "./mipmaps";
import type { Scene } from "./scenes";

const SQUARE = 16, SQUARES = 64 / SQUARE;
const ROUNDING = 3;
const GL_TEXTURE_1D = 0x0DE0;
const PLACE_IN_SQUARE = "in vec2 corner; uniform vec2 square; out vec2 at; void main() { gl_Position = vec4((corner + square) * 0.5 - 1.0, 0.0, 1.0); at = corner; }";

/** Fills one square after the other; `set` gets the program. */
function squares(gl: SceneGL, fragment: string): (set: (program: WebGLProgram) => void) => void {
    const program = gl.program(PLACE_IN_SQUARE, fragment, { corner: 0 }), square = gl.getUniformLocation(program, "square");
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, Float32Array.of(0, 0, 1, 0, 0, 1, 1, 1), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.viewport(0, 0, 64, 64);
    gl.clearColor(0.25, 0.25, 0.25, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    let index = 0;
    return set => {
        gl.useProgram(program);
        gl.uniform2f(square, index % SQUARES, Math.floor(index++ / SQUARES));
        set(program);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };
}

// ---- Three dimensions

type Size = readonly [width: number, height: number, depth: number];

interface Volume {
    readonly gl: SceneGL;
    /** Fills the next square with what lies at the depth `z`, 0 to 1. */
    draw(z: number, level?: number): void;
    image(level: number, size: Size, texels?: Uint8Array): void;
    /** Goes on with a new texture. */
    texture(): void;
    filter(min: number, mag?: number): void;
}

/** Every texel has a colour of its own; `shade` tells images apart. */
const texels = ([width, height, depth]: Size, shade = 0): Uint8Array => Uint8Array.from({ length: width * height * depth * 4 }, (_, i) => {
    const at = i >> 2;
    return [at % width * 30 + shade, Math.floor(at / width) % height * 30, Math.floor(at / width / height) * 60, 255][i & 3];
});
const slope = ([width, height, depth]: Size): Uint8Array => Uint8Array.from({ length: width * height * depth * 4 }, (_, i) => {
    const at = i >> 2;
    return [200 * (at % width) / width, 200 * (Math.floor(at / width) % height) / height, 200 * Math.floor(at / width / height) / depth, 255][i & 3];
});
const everySlice = ({ draw }: Volume, slices: number, level = 0): void => { for (let k = 0; k < slices; k++) draw((k + 0.5) / slices, level); };

function drawVolumes(gl: SceneGL, story: (volume: Volume) => void): void {
    const next = squares(gl, "in vec2 at; uniform sampler3D picture; uniform vec2 slice; out vec4 result; void main() { result = textureLod(picture, vec3(at, slice.x), slice.y); }");
    const filter = (min: number, mag: number = gl.NEAREST): void => {
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, min);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, mag);
    };
    const texture = (): void => {
        gl.bindTexture(gl.TEXTURE_3D, gl.createTexture());
        filter(gl.NEAREST);
        for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, wrap, gl.CLAMP_TO_EDGE);
    };
    texture();
    story({
        gl, texture, filter,
        draw: (z, level = 0) => next(program => gl.uniform2f(gl.getUniformLocation(program, "slice"), z, level)),
        image: (level, size, data = texels(size)) => gl.texImage3D(gl.TEXTURE_3D, level, gl.RGBA, ...size, 0, gl.RGBA, gl.UNSIGNED_BYTE, data),
    });
}

const VOLUMES: Readonly<Record<string, readonly [story: (volume: Volume) => void, tolerance?: number]>> = {
    "slices of a volume, and between them": [volume => {
        const { gl, image, draw, filter } = volume;
        image(0, [4, 8, 3]);
        everySlice(volume, 3);
        filter(gl.LINEAR, gl.LINEAR);
        for (const z of [0, 0.25, 0.5, 0.6, 1]) draw(z);
        filter(gl.NEAREST);
        for (const wrap of [gl.REPEAT, gl.MIRRORED_REPEAT, gl.CLAMP_TO_EDGE]) {
            gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, wrap);
            draw(1.2);
            draw(-0.4);
        }
    }, 2],
    "a part of a volume that changes between the draws": [volume => {
        const { gl, image, draw } = volume, part = (x: number, y: number, z: number, size: Size, shade: number): void =>
            gl.texSubImage3D(gl.TEXTURE_3D, 0, x, y, z, ...size, gl.RGBA, gl.UNSIGNED_BYTE, texels(size, shade));
        image(0, [4, 4, 4]);
        draw(0.4);
        part(1, 2, 1, [2, 1, 2], 90);
        everySlice(volume, 4);
        gl.submit();
        part(0, 0, 3, [4, 4, 1], 120);
        everySlice(volume, 4);
        part(3, 0, 0, [1, 4, 4], 60);
        everySlice(volume, 4);
    }],
    "levels of a volume": [volume => {
        const { gl, image, draw, filter } = volume;
        ([[8, 4, 4], [4, 2, 2], [2, 1, 1], [1, 1, 1]] as const).forEach((size, level) => image(level, size, texels(size, level * 40)));
        filter(gl.NEAREST_MIPMAP_NEAREST);
        everySlice(volume, 4);
        everySlice(volume, 2, 1);
        draw(0.5, 2);
        draw(0.5, 3);
        filter(gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR);
        for (const level of [0.5, 1.25, 2.5]) draw(0.4, level);
    }, 2],
    "a volume without one of its levels": [({ gl, image, draw, filter }) => {
        image(0, [4, 4, 4]);
        image(1, [2, 2, 2]);
        filter(gl.NEAREST_MIPMAP_NEAREST);
        draw(0.4);
        gl.submit();
        image(2, [1, 1, 2]);
        draw(0.4);
        image(2, [1, 1, 1], texels([1, 1, 1], 200));
        draw(0.4);
        draw(0.4, 2);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_BASE_LEVEL, 1);
        draw(0.4);
    }],
    "a volume with another number of slices": [volume => {
        const { gl, image } = volume;
        image(0, [4, 4, 2]);
        everySlice(volume, 2);
        image(0, [4, 4, 4], texels([4, 4, 4], 80));
        everySlice(volume, 4);
        gl.submit();
        image(0, [4, 4, 1], texels([4, 4, 1], 120));
        everySlice(volume, 1);
    }],
    "levels made of a volume": [volume => {
        const { gl, image, filter, texture } = volume;
        image(0, [8, 8, 8], noise(8 * 8 * 8 * 4));
        gl.generateMipmap(gl.TEXTURE_3D);
        filter(gl.NEAREST_MIPMAP_NEAREST);
        everySlice(volume, 4, 1);
        everySlice(volume, 2, 2);
        everySlice(volume, 1, 3);
        gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 4, 8, 8, 4, gl.RGBA, gl.UNSIGNED_BYTE, texels([8, 8, 4]));
        gl.generateMipmap(gl.TEXTURE_3D);
        everySlice(volume, 4, 1);
        texture();
        filter(gl.NEAREST_MIPMAP_NEAREST);
        image(0, [2, 1, 6], noise(2 * 6 * 4, 3));
        gl.generateMipmap(gl.TEXTURE_3D);
        everySlice(volume, 3, 1);
        everySlice(volume, 1, 2);
    }, ROUNDING],
    "levels of a volume whose sizes are not powers of two": [volume => {
        const { gl, image, filter } = volume, size = [12, 6, 10] as const;
        image(0, size, slope(size));
        gl.generateMipmap(gl.TEXTURE_3D);
        filter(gl.NEAREST_MIPMAP_NEAREST);
        everySlice(volume, 5, 1);
        everySlice(volume, 2, 2);
        everySlice(volume, 1, 3);
    }, 12],
    "rows and slices that are left out": [volume => {
        const { gl } = volume, all = texels([7, 6, 5]), store = (row: number, rows: number, x: number, y: number, z: number): void => {
            const names = [gl.UNPACK_ROW_LENGTH, gl.UNPACK_IMAGE_HEIGHT, gl.UNPACK_SKIP_PIXELS, gl.UNPACK_SKIP_ROWS, gl.UNPACK_SKIP_IMAGES];
            [row, rows, x, y, z].forEach((value, i) => gl.pixelStorei(names[i], value));
        };
        store(7, 6, 2, 1, 1);
        gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA, 4, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, all);
        everySlice(volume, 4);
        store(7, 6, 0, 2, 3);
        gl.texSubImage3D(gl.TEXTURE_3D, 0, 1, 0, 1, 3, 4, 2, gl.RGBA, gl.UNSIGNED_BYTE, all);
        everySlice(volume, 4);
        // In rows of three bytes, which end at a multiple of four.
        store(0, 0, 0, 0, 0);
        gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB, 3, 2, 2, 0, gl.RGB, gl.UNSIGNED_BYTE, noise(48));
        everySlice(volume, 2);
    }],
    "volumes without all components": [volume => {
        const { gl, texture } = volume;
        for (const [format, components] of [[gl.RGB, 3], [gl.LUMINANCE, 1], [gl.LUMINANCE_ALPHA, 2], [gl.ALPHA, 1]] as const) {
            texture();
            gl.texImage3D(gl.TEXTURE_3D, 0, format, 4, 2, 2, 0, format, gl.UNSIGNED_BYTE, noise((components === 3 ? 12 : 4 * components) * 4));
            everySlice(volume, 2);
        }
    }],
    "texels of a volume from a buffer": [volume => {
        const { gl } = volume, all = texels([4, 4, 6]);
        gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, gl.createBuffer());
        gl.bufferData(gl.PIXEL_UNPACK_BUFFER, all, gl.STATIC_DRAW);
        gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA, 4, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, 128);
        everySlice(volume, 4);
        gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 2, 4, 4, 2, gl.RGBA, gl.UNSIGNED_BYTE, 0);
        everySlice(volume, 4);
        gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    }],
    "copies of the framebuffer into slices": [volume => {
        const { gl, image } = volume;
        gl.clearColor(1, 0.5, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        image(0, [4, 4, 3]);
        everySlice(volume, 3);
        gl.copyTexSubImage3D(gl.TEXTURE_3D, 0, 0, 1, 2, 14, 2, 4, 3);
        everySlice(volume, 3);
        gl.submit();
        gl.copyTexSubImage3D(gl.TEXTURE_3D, 0, 2, 0, 0, 40, 40, 2, 2);
        everySlice(volume, 3);
    }],
};

/** What the program reads of level 1 after glGetTexImage brought it back. */
const READ_BACK: Scene = {
    name: "a level of a volume that the program reads", tolerance: ROUNDING, oneScale: true,
    draw: gl => drawVolumes(gl, volume => { made(volume); everySlice(volume, 2, 1); }),
    async guest({ gl, later, store }: Guest) {
        let shown: Volume | null = null;
        drawVolumes(gl, volume => { made(volume); shown = volume; });
        const at = store(new Uint8Array(4 * 5 * 3 * 4));
        gl.pixelStorei(gl.PACK_ROW_LENGTH, 4);
        gl.pixelStorei(0x806C, 5); // GL_PACK_IMAGE_HEIGHT
        gl.pixelStorei(0x806B, 1); // GL_PACK_SKIP_IMAGES
        await later("glGetTexImage", gl.TEXTURE_3D, 1, gl.RGBA, gl.UNSIGNED_BYTE, at);
        const { texture, draw } = shown!;
        texture();
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 4);
        gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 5);
        gl.pixelStorei(gl.UNPACK_SKIP_IMAGES, 1);
        (gl.texImage3D as unknown as (...args: number[]) => void)(gl.TEXTURE_3D, 0, gl.RGBA, 4, 4, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, at);
        draw(0.25);
        draw(0.75);
    },
};
function made({ gl, image, filter }: Volume): void {
    image(0, [8, 8, 4], noise(8 * 8 * 4 * 4, 9));
    filter(gl.NEAREST_MIPMAP_NEAREST);
    gl.generateMipmap(gl.TEXTURE_3D);
}

// ---- One dimension

interface Line {
    readonly gl: SceneGL;
    readonly target: number;
    /** Fills the next square; `at` is where it begins, `length` how much of the line it shows. */
    draw(level?: number, at?: number, length?: number): void;
    image(level: number, width: number, texels?: Uint8Array): void;
    part(level: number, x: number, width: number, texels: Uint8Array): void;
    copy(level: number, x: number, fromX: number, fromY: number, width: number, replaces?: boolean): void;
}

const LINES: Readonly<Record<string, readonly [story: (line: Line) => void, tolerance?: number]>> = {
    "a line of texels and its levels": [({ gl, target, image, draw }) => {
        image(0, 8);
        draw();
        gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_NEAREST);
        draw();
        [4, 2, 1].forEach((width, i) => image(i + 1, width, texels([width, 1, 1], 60 + i * 40)));
        for (const level of [0, 1, 2, 3]) draw(level);
        gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        draw(1.5);
        gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.REPEAT);
        draw(0, 0.5, 2);
    }, 2],
    "a line that changes between the draws": [({ gl, image, part, draw }) => {
        image(0, 8);
        draw();
        part(0, 2, 3, texels([3, 1, 1], 150));
        draw();
        gl.submit();
        part(0, 7, 1, texels([1, 1, 1], 255));
        draw();
        image(0, 3, texels([3, 1, 1], 90));
        draw();
    }],
    "levels made of a line": [({ gl, target, image, draw }) => {
        image(0, 16, noise(64));
        gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_NEAREST);
        gl.generateMipmap(target);
        for (const level of [0, 1, 2, 3, 4]) draw(level);
    }, ROUNDING],
    "copies of the framebuffer into a line": [({ gl, image, copy, draw }) => {
        gl.clearColor(0, 0.5, 1, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        image(0, 8);
        draw();
        copy(0, 2, 14, 3, 4);
        draw();
        copy(0, 0, 0, 5, 24, true);
        draw();
    }],
};

function drawLines(gl: SceneGL, isLine: boolean, story: (line: Line) => void): void {
    const target = isLine ? GL_TEXTURE_1D : gl.TEXTURE_2D, { RGBA, UNSIGNED_BYTE } = gl;
    const next = squares(gl, `in vec2 at; uniform ${isLine ? "sampler1D" : "sampler2D"} line; uniform vec3 part; out vec4 result;` +
        `void main() { float s = part.y + at.x * part.z; result = textureLod(line, ${isLine ? "s" : "vec2(s, 0.5)"}, part.x); }`);
    const ours = gl as unknown as Record<"texImage1D" | "texSubImage1D" | "copyTexImage1D" | "copyTexSubImage1D", (...args: (number | Uint8Array)[]) => void>;
    gl.bindTexture(target, gl.createTexture());
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    story({
        gl, target,
        draw: (level = 0, at = 0, length = 1) => next(program => gl.uniform3f(gl.getUniformLocation(program, "part"), level, at, length)),
        image(level, width, data = texels([width, 1, 1])) {
            if (isLine) ours.texImage1D(target, level, RGBA, width, 0, RGBA, UNSIGNED_BYTE, data);
            else gl.texImage2D(target, level, RGBA, width, 1, 0, RGBA, UNSIGNED_BYTE, data);
        },
        part(level, x, width, data) {
            if (isLine) ours.texSubImage1D(target, level, x, width, RGBA, UNSIGNED_BYTE, data);
            else gl.texSubImage2D(target, level, x, 0, width, 1, RGBA, UNSIGNED_BYTE, data);
        },
        copy(level, x, fromX, fromY, width, replaces = false) {
            if (replaces && isLine) ours.copyTexImage1D(target, level, RGBA, fromX, fromY, width, 0);
            else if (replaces) gl.copyTexImage2D(target, level, RGBA, fromX, fromY, width, 1, 0);
            else if (isLine) ours.copyTexSubImage1D(target, level, x, fromX, fromY, width);
            else gl.copyTexSubImage2D(target, level, x, 0, fromX, fromY, width, 1);
        },
    });
}

// ---- Without a program

const floatWord = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

/** The left half shows a slice of a volume, the right one a line; the units of the fixed functions have both. */
const FIXED: Scene = {
    name: "a volume and a line without a program", oneScale: true,
    draw(gl) {
        drawVolumes(gl, volume => {
            volume.image(0, [4, 4, 4]);
            volume.draw(0.4);
            volume.draw(0.9);
        });
        drawLinesAfter(gl);
    },
    guest({ gl, call }) {
        const bind = (target: number): void => {
            gl.bindTexture(target, gl.createTexture());
            for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(target, filter, gl.NEAREST);
            for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(target, wrap, gl.CLAMP_TO_EDGE);
        };
        const square = (index: number, z: number): void => {
            const x = index * 0.5 - 1;
            call("glBegin", 7);
            for (const [s, t] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
                call("glTexCoord3f", ...[s, t, z].map(floatWord));
                call("glVertex2f", ...[x + s * 0.5, t * 0.5 - 1].map(floatWord));
            }
            call("glEnd");
        };
        gl.viewport(0, 0, 64, 64);
        gl.clearColor(0.25, 0.25, 0.25, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        bind(gl.TEXTURE_3D);
        gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA, 4, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, texels([4, 4, 4]));
        call("glEnable", gl.TEXTURE_3D);
        square(0, 0.4);
        square(1, 0.9);
        bind(GL_TEXTURE_1D);
        (gl as unknown as { texImage1D(...args: (number | Uint8Array)[]): void }).texImage1D(GL_TEXTURE_1D, 0, gl.RGBA, 8, 0, gl.RGBA, gl.UNSIGNED_BYTE, texels([8, 1, 1]));
        call("glDisable", gl.TEXTURE_3D);
        call("glEnable", GL_TEXTURE_1D);
        square(2, 0);
    },
};
function drawLinesAfter(gl: SceneGL): void {
    const program = gl.program("in vec2 corner; out vec2 at; void main() { gl_Position = vec4(corner * 0.5 + vec2(0.0, -1.0), 0.0, 1.0); at = corner; }",
        "in vec2 at; uniform sampler2D line; out vec4 result; void main() { result = texture(line, vec2(at.x, 0.5)); }", { corner: 0 });
    gl.useProgram(program);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, filter, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 8, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, texels([8, 1, 1]));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

export const VOLUME_TEXTURES: readonly Scene[] = [
    ...Object.entries(VOLUMES).map(([name, [story, tolerance]]): Scene => ({ name, tolerance, oneScale: true, draw: gl => drawVolumes(gl, story) })),
    READ_BACK,
    ...Object.entries(LINES).map(([name, [story, tolerance]]): Scene => ({ name, tolerance, oneScale: true, draw: gl => drawLines(gl, false, story), guest: ({ gl }) => drawLines(gl, true, story) })),
    FIXED,
];
