/**
 * Textures with depth values. What a sampler reads from them is compared with grey textures of WebGL2, which has
 * neither GL_DEPTH_TEXTURE_MODE nor a filter for them, and comparisons with its own.
 */

import { complete, drawInto, image as emptyImage, painter, start, TILTED, type Four } from "./framebuffers";
import type { Guest, SceneGL } from "./guest-gl";
import { FLAT, type Scene } from "./scenes";
import { SIDES } from "./texture-formats";
import { bothWays, type Page } from "./texture-levels";

const GL_DEPTH_TEXTURE_MODE = 0x884B, FLOAT_WITH_STENCIL = 0x8DAD;
const LUMINANCE = 0x1909, ALPHA = 0x1906, INTENSITY = 0x8049, RED = 0x1903, R8 = 0x8229, RGBA = 0x1908, DEPTH = 0x1902, STENCIL_INDEX = 0x1901;
/** Between the weights of a linear filter in a GPU and those in a shader. */
const WEIGHTS = 3;

const noise = (count: number, seed = 1): Uint8Array => Uint8Array.from({ length: count }, (_, i) => (i * 167 + seed * 91 + (i >> 3) * 59) & 255);

// ---- Read as a colour

/** How one side brings an image with a byte for every texel. */
interface Texels {
    image(level: number, width: number, height: number, values: Uint8Array): void;
    part(x: number, y: number, width: number, height: number, values: Uint8Array): void;
}
type Kind = (page: Page) => Texels;
const texelsOf = (internal: number, format: number, components = 1): Kind => ({ gl }) => {
    const spread = (values: Uint8Array): Uint8Array => Uint8Array.from({ length: values.length * components }, (_, i) => values[Math.floor(i / components)]);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    return {
        image: (level, width, height, values) => gl.texImage2D(gl.TEXTURE_2D, level, internal, width, height, 0, format, gl.UNSIGNED_BYTE, spread(values)),
        part: (x, y, width, height, values) => gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, width, height, format, gl.UNSIGNED_BYTE, spread(values)),
    };
};
const GREY = texelsOf(LUMINANCE, LUMINANCE), DEPTHS = texelsOf(DEPTH, DEPTH);

const STORIES: Readonly<Record<string, (page: Page, texels: Texels) => void>> = {
    "levels, filters and wrapping of depth values"({ gl, draw, filter }, { image }) {
        [8, 4, 2, 1].forEach((size, level) => image(level, size, size, noise(size * size, level)));
        for (const detail of [0, 1, 2, 3]) draw(8, detail);
        filter(gl.NEAREST);
        draw(8, -1, 0.02);
        filter(gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        draw(8, -1, -0.25);
        draw(8, 0, 0.031);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
        draw(8, 0, -0.53);
        draw(8, -2, 0.87);
    },
    "depth values that change between the draws"({ gl, draw, filter, texture }, { image, part }) {
        filter(gl.NEAREST);
        image(0, 8, 8, noise(64));
        draw(8, 0);
        part(2, 1, 5, 4, noise(20, 7));
        draw(8, 0);
        part(0, 0, 8, 8, noise(64, 9));
        draw(8, 0);
        gl.submit();
        part(7, 7, 1, 1, noise(1, 3));
        draw(8, 0);
        image(0, 4, 4, noise(16, 2));
        draw(4, 0);
        // The same program reads colours, which needs another layout.
        texture();
        filter(gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, noise(64, 5));
        draw(4, -1);
        gl.submit();
        image(0, 8, 8, noise(64, 4));
        filter(gl.NEAREST);
        draw(8, 0);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, noise(64, 6));
        draw(4, 0);
    },
    "levels that are made of depth values"({ gl, draw }, { image, part }) {
        image(0, 16, 8, noise(128));
        gl.generateMipmap(gl.TEXTURE_2D);
        for (const detail of [0, 1, 2, 3, 4]) draw(16, detail);
        part(0, 0, 4, 4, noise(16, 8));
        gl.generateMipmap(gl.TEXTURE_2D);
        draw(16, 1);
        gl.submit();
        draw(16, 2);
    },
};
const READ = Object.entries(STORIES).flatMap(([name, story]) =>
    bothWays(name, page => story(page, DEPTHS(page)), page => story(page, GREY(page)), { tolerance: WEIGHTS }));

/** What samples of a depth texture can look like, and a format of WebGL2 for each. */
const MODES: readonly (readonly [mode: number, kind: Kind])[] = [[LUMINANCE, GREY], [ALPHA, texelsOf(ALPHA, ALPHA)], [RED, texelsOf(R8, RED)], [INTENSITY, texelsOf(RGBA, RGBA, 4)]];
const everyMode = (page: Page, begin: (mode: number, kind: Kind) => Texels): void => MODES.forEach(([mode, kind], i) => {
    page.texture();
    page.filter(page.gl.NEAREST);
    begin(mode, kind).image(0, 8, 8, noise(64, i));
    page.draw(8, 0);
    page.draw(8, 1);
});
const AS_FORMATS = bothWays("depth values as every format", page => everyMode(page, mode => {
    page.gl.texParameteri(page.gl.TEXTURE_2D, GL_DEPTH_TEXTURE_MODE, mode);
    return DEPTHS(page);
}), page => everyMode(page, (_, kind) => kind(page)));

/** Values of every type and size, and the bytes that they are on the other side. */
const TYPES: readonly (readonly [internal: number, type: number, values: (byte: number) => number, array: Uint16ArrayConstructor | Uint32ArrayConstructor | Float32ArrayConstructor])[] = [
    [0x81A5, 0x1403, byte => byte * 0x101, Uint16Array], [0x81A6, 0x1405, byte => byte * 0x1010101, Uint32Array], [0x81A7, 0x1406, byte => byte / 255, Float32Array], [0x8CAC, 0x1406, byte => byte / 127 - 0.5, Float32Array],
];
const everyType = (page: Page, bring: (bytes: Uint8Array, type: (typeof TYPES)[number]) => void): void => TYPES.forEach((type, i) => {
    page.texture();
    page.filter(page.gl.NEAREST);
    bring(noise(64, i), type);
    page.draw(8, 0);
});
const OF_TYPES = bothWays("depth values of every type",
    page => everyType(page, (bytes, [internal, type, value, array]) => page.gl.texImage2D(page.gl.TEXTURE_2D, 0, internal, 8, 8, 0, DEPTH, type, new array(Array.from(bytes, value)))),
    page => everyType(page, (bytes, [internal, , value]) => GREY(page).image(0, 8, 8, internal === 0x8CAC ? bytes.map(byte => Math.round(Math.min(1, Math.max(0, value(byte))) * 255)) : bytes)));

// ---- Compared

const PART = "in vec2 position; uniform vec4 place; uniform vec4 part; out vec2 at; void main() { gl_Position = vec4(position * place.xy + place.zw, 0.0, 1.0); at = (position * 0.5 + 0.5) * part.xy + part.zw; }";
const VALUE = "in vec2 at; uniform sampler2D picture; out vec4 result; void main() { result = vec4(texture(picture, at).r, 0.0, 0.0, 1.0); }";
const COMPARED = "in vec2 at; uniform highp sampler2DShadow picture; uniform vec2 wanted; out vec4 result; void main() { result = vec4(texture(picture, vec3(at, mix(wanted.x, wanted.y, at.x))), 0.5, 0.0, 1.0); }";
const ALL: Four = [1, 1, 0, 0];
const at = (gl: SceneGL, program: WebGLProgram, name: string): WebGLUniformLocation => gl.getUniformLocation(program, name)!;

/** Draws of the bound texture. */
function readers(gl: SceneGL) {
    const value = painter(gl, PART, VALUE), compared = painter(gl, PART, COMPARED);
    return {
        value(place: Four, part = ALL): void {
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.NONE);
            value(place, program => gl.uniform4f(at(gl, program, "part"), ...part));
        },
        /** The reference goes from `low` on the left to `high` on the right. */
        compared(place: Four, low: number, high = low, part = ALL): void {
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
            compared(place, program => {
                gl.uniform4f(at(gl, program, "part"), ...part);
                gl.uniform2f(at(gl, program, "wanted"), low, high);
            });
        },
    };
}

function withoutLevels(gl: SceneGL, filter: number = gl.NEAREST, target: number = gl.TEXTURE_2D): void {
    for (const name of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(target, name, filter);
    for (const name of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(target, name, gl.CLAMP_TO_EDGE);
}
const depthAndStencil = (gl: SceneGL, width: number, height: number, values: Uint32Array | null = null, type: number = gl.UNSIGNED_INT_24_8): void =>
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH24_STENCIL8, width, height, 0, gl.DEPTH_STENCIL, type, values);
/** A bound texture with stencil values as well. */
function newDepthAndStencil(gl: SceneGL, width: number, height: number): WebGLTexture {
    const name = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, name);
    depthAndStencil(gl, width, height);
    withoutLevels(gl);
    return name;
}
/** One with values of 16 bits. */
function newDepth(gl: SceneGL, size: number, values: Uint16Array): void {
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT16, size, size, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_SHORT, values);
    withoutLevels(gl);
}
const attach = (gl: SceneGL, depth: WebGLTexture, point: number = gl.DEPTH_STENCIL_ATTACHMENT): void => gl.framebufferTexture2D(gl.FRAMEBUFFER, point, gl.TEXTURE_2D, depth, 0);
const shade = (gl: SceneGL, color: Four) => (program: WebGLProgram): void => gl.uniform4f(at(gl, program, "shade"), ...color);
const WHITE: Four = [1, 1, 1, 1];

/** Puts the depth and stencil values of a rectangle of the drawn buffer into the bound texture, the first time as a new image. */
type Take = (gl: SceneGL, copy: WebGLTexture, drawn: WebGLFramebuffer | null, x: number, y: number, width: number, height: number, toX: number, toY: number, first: boolean) => void | Promise<void>;
const byBlit: Take = (gl, copy, drawn, x, y, width, height, toX, toY, first) => {
    if (first) depthAndStencil(gl, width, height);
    const object = drawInto(gl, null, width, height);
    attach(gl, copy);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, drawn);
    gl.blitFramebuffer(x, y, x + width, y + height, toX, toY, toX + width, toY + height, gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT, gl.NEAREST);
    gl.deleteFramebuffer(object);
};
const byCopy: Take = (gl, _copy, _drawn, x, y, width, height, toX, toY, first) => {
    if (first) gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.DEPTH24_STENCIL8, x, y, width, height, 0);
    else gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, toX, toY, x, y, width, height);
};

/** Through the memory of the program, as glReadPixels gives them: both in one number, or the depth of all pixels and then the stencil values row by row. */
const byRead = ({ call, later, store, words }: Guest, apart: boolean): Take => async (gl, _copy, _drawn, x, y, width, height, toX, toY, first) => {
    let memory = store(new Uint8Array(width * height * 4));
    if (apart) {
        const rows = store(new Uint8Array(width * height));
        await later("glReadPixels", x, y, width, height, DEPTH, gl.UNSIGNED_INT, memory);
        for (let row = 0; row < height; row++) await later("glReadPixels", x, y + row, width, 1, STENCIL_INDEX, gl.UNSIGNED_BYTE, rows + row * width);
        const stencils = new Uint8Array(words(rows, width * height / 4).buffer);
        memory = store(words(memory, width * height).map((depth, i) => (depth & 0xFFFFFF00 | stencils[i]) >>> 0));
    } else await later("glReadPixels", x, y, width, height, gl.DEPTH_STENCIL, gl.UNSIGNED_INT_24_8, memory);
    if (first) call("glTexImage2D", gl.TEXTURE_2D, 0, gl.DEPTH24_STENCIL8, width, height, 0, gl.DEPTH_STENCIL, gl.UNSIGNED_INT_24_8, memory);
    else call("glTexSubImage2D", gl.TEXTURE_2D, 0, toX, toY, width, height, gl.DEPTH_STENCIL, gl.UNSIGNED_INT_24_8, memory);
};

/** Yields what the way may have to wait for. */
function* copies(gl: SceneGL, ofWindow: boolean, take: Take): Generator<void | Promise<void>> {
    const { shape, show, toWindow } = start(gl), tilted = painter(gl, TILTED, FLAT), { value } = readers(gl);
    let drawn: WebGLFramebuffer | null = null;
    if (!ofWindow) {
        const depth = newDepthAndStencil(gl, 64, 64);
        drawn = drawInto(gl, emptyImage(gl, 64, 64), 64, 64);
        attach(gl, depth);
        complete(gl);
    }
    const copy = newDepthAndStencil(gl, 1, 1);
    /** Rectangles of one depth each. */
    const draws = (stencil: number, ...slabs: (readonly [x: number, y: number, width: number, height: number, z: number])[]): void => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, drawn);
        gl.viewport(0, 0, 64, 64);
        for (const test of [gl.DEPTH_TEST, gl.STENCIL_TEST, gl.SCISSOR_TEST]) gl.enable(test);
        gl.stencilFunc(gl.ALWAYS, stencil, 0xFF);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
        for (const [x, y, width, height, z] of slabs) {
            gl.scissor(x, y, width, height);
            tilted([0, 0, z, 0], shade(gl, WHITE));
        }
        for (const test of [gl.DEPTH_TEST, gl.STENCIL_TEST, gl.SCISSOR_TEST]) gl.disable(test);
    };
    gl.bindFramebuffer(gl.FRAMEBUFFER, drawn);
    gl.clearDepth(0.875);
    gl.clearStencil(3);
    gl.clear(gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    draws(0xA5, [10, 8, 20, 12, -0.5], [22, 14, 40, 30, 0.25]);
    yield take(gl, copy, drawn, 8, 4, 32, 32, 0, 0, true);
    draws(0x5A, [0, 0, 16, 40, -0.875]);
    yield take(gl, copy, drawn, 12, 6, 14, 10, 6, 18, false);
    gl.submit();
    draws(0xFF, [0, 0, 64, 64, -1]);
    yield take(gl, copy, drawn, 40, 40, 6, 8, 26, 0, false);

    const picture = emptyImage(gl, 32, 32);
    drawInto(gl, picture, 32, 32);
    attach(gl, copy);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.STENCIL_TEST);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    [[3, 0xFF], [1, 1], [0x20, 0x20], [0x40, 0x40]].forEach(([wanted, mask], i) => {
        gl.colorMask(i === 1, i === 2, i === 3, i === 0);
        gl.stencilFunc(gl.EQUAL, wanted, mask);
        shape([1, 1, 1, 0.5]);
    });
    gl.colorMask(true, true, true, true);
    gl.disable(gl.STENCIL_TEST);
    toWindow();
    gl.clear(gl.COLOR_BUFFER_BIT);
    show(picture, [0.5, 0.5, 0.5, 0.5]);
    gl.bindTexture(gl.TEXTURE_2D, copy);
    value([0.5, 0.5, -0.5, -0.5]);
}

/** 24 bits of depth, the same for 4 x 4 texels, above 8 of stencil. */
const packed = (seed: number, size = 16): Uint32Array => Uint32Array.from({ length: size * size }, (_, i) =>
    (((i % size >> 2) * 5 + (Math.floor(i / size) >> 2) * 3 + seed) % 16 * 0x11111100 | (i * 37 + seed * 11) & 255) >>> 0);
function withFloats(values: Uint32Array): Uint32Array {
    const result = new Uint32Array(values.length * 2), depths = new Float32Array(result.buffer);
    values.forEach((value, i) => {
        depths[i * 2] = (value >>> 8) / 0xFFFFFF;
        result[i * 2 + 1] = 0xABCDEF00 | value & 255;
    });
    return result;
}

function uploads(gl: SceneGL, type: number, pack: (values: Uint32Array) => Uint32Array): void {
    const { shape, show, toWindow } = start(gl), tilted = painter(gl, TILTED, FLAT), { value } = readers(gl);
    const picture = emptyImage(gl, 16, 16), object = drawInto(gl, picture, 16, 16), depth = newDepthAndStencil(gl, 16, 16);
    depthAndStencil(gl, 16, 16, pack(packed(1)), type);
    attach(gl, depth);
    complete(gl);
    gl.clearColor(0, 0, 0, 1);
    let column = 0;
    /** Red is the stencil value, blue where a tilted plane is in front, and below it the depth. */
    const test = (): void => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, object);
        gl.viewport(0, 0, 16, 16);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.STENCIL_TEST);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE);
        for (let bit = 1; bit < 0x100; bit <<= 1) {
            gl.stencilFunc(gl.EQUAL, bit, bit);
            shape([bit / 255, 0, 0, 0]);
        }
        gl.disable(gl.STENCIL_TEST);
        gl.enable(gl.DEPTH_TEST);
        gl.depthMask(false);
        tilted([0.31, 0.47, 0.03, 0], shade(gl, [0, 0, 1, 0]));
        gl.depthMask(true);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.BLEND);
        toWindow();
        show(picture, [0.25, 0.25, column * 0.5 - 0.75, 0.5]);
        gl.bindTexture(gl.TEXTURE_2D, depth);
        value([0.25, 0.25, column++ * 0.5 - 0.75, -0.5]);
    };
    const part = (x: number, y: number, size: number, seed: number): void =>
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, size, size, gl.DEPTH_STENCIL, type, pack(packed(seed, size)));
    test();
    part(4, 2, 8, 5);
    test();
    gl.submit();
    part(0, 0, 16, 9);
    part(13, 15, 1, 6);
    test();
    part(8, 8, 8, 2);
    test();
}

/** Draws into a depth texture, which stays bound, and shows it on the left. The function shows another one like it on the right. */
function readable(gl: SceneGL): (again: WebGLTexture, hasStencil: boolean) => void {
    const { shape, show, toWindow } = start(gl), tilted = painter(gl, TILTED, FLAT), { value } = readers(gl), picture = emptyImage(gl, 32, 32), depth = newDepthAndStencil(gl, 32, 32);
    drawInto(gl, picture, 32, 32);
    attach(gl, depth);
    gl.clear(gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.STENCIL_TEST);
    gl.stencilFunc(gl.ALWAYS, 0xC3, 0xFF);
    gl.stencilOp(gl.KEEP, gl.INVERT, gl.REPLACE);
    tilted([0.61, 0.17, 0.03, 0], shade(gl, WHITE));
    tilted([-0.23, 0.47, 0.13, 0], shade(gl, WHITE));
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    toWindow();
    value([0.5, 0.5, -0.5, -0.5]);
    return (again, hasStencil) => {
        gl.bindTexture(gl.TEXTURE_2D, again);
        value([0.5, 0.5, 0.5, -0.5]);
        if (!hasStencil) return;
        drawInto(gl, picture, 32, 32);
        attach(gl, again);
        gl.enable(gl.STENCIL_TEST);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
        [0xC3, 0x3C, 0].forEach((wanted, part) => {
            gl.stencilFunc(gl.EQUAL, wanted, 0xFF);
            shape([+(part === 0), +(part === 1), +(part === 2), 1]);
        });
        gl.disable(gl.STENCIL_TEST);
        toWindow();
        show(picture, [0.5, 0.5, 0.5, 0.5]);
    };
}
async function broughtAgain({ gl, call, later, store }: Guest, format: number, type: number, bytes: number): Promise<WebGLTexture> {
    const memory = store(new Uint8Array(32 * 32 * bytes));
    await later("glGetTexImage", gl.TEXTURE_2D, 0, format, type, memory);
    const copy = newDepthAndStencil(gl, 1, 1);
    call("glTexImage2D", gl.TEXTURE_2D, 0, format === DEPTH ? gl.DEPTH_COMPONENT24 : gl.DEPTH24_STENCIL8, 32, 32, 0, format, type, memory);
    return copy;
}

const COMPARISONS: readonly Scene[] = [{
    name: "a depth texture that draws have written, read and compared", oneScale: true, tolerance: WEIGHTS,
    draw(gl) {
        const { toWindow } = start(gl), tilted = painter(gl, TILTED, FLAT), { value, compared } = readers(gl), depth = gl.createTexture()!, picture = emptyImage(gl, 32, 32);
        gl.bindTexture(gl.TEXTURE_2D, depth);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, 32, 32, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
        withoutLevels(gl);
        drawInto(gl, picture, 32, 32);
        attach(gl, depth, gl.DEPTH_ATTACHMENT);
        complete(gl);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.enable(gl.DEPTH_TEST);
        tilted([0.61, 0.17, 0.03, 0]);
        tilted([-0.53, 0.31, -0.11, 0]);
        gl.disable(gl.DEPTH_TEST);
        toWindow();
        value([0.5, 0.5, -0.5, -0.5]);
        compared([0.5, 0.5, 0.5, -0.5], 0.317);
        gl.submit();
        withoutLevels(gl, gl.LINEAR);
        compared([0.5, 0.5, -0.5, 0.5], 0.21, 0.63, [0.5, 0.5, 0.25, 0.25]);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.GREATER);
        compared([0.5, 0.5, 0.5, 0.5], 0.21, 0.63, [0.5, 0.5, 0.25, 0.25]);
    },
}, {
    name: "every comparison, with a reference outside of the values", oneScale: true,
    draw(gl) {
        start(gl);
        const { compared } = readers(gl), values = [0, 0x4000, 0xFFFF, 0xC000];
        newDepth(gl, 4, Uint16Array.from({ length: 16 }, (_, i) => values[(i + (i >> 2)) % 4]));
        for (let i = 0; i < 8; i++) {
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.NEVER + i);
            [0, 1, 0.4, i & 1 ? -2 : 3].forEach((reference, k) => compared([0.125, 0.1875, i * 0.25 - 0.875, k * 0.5 - 0.75], reference));
        }
    },
}, {
    name: "comparisons in a cube map", oneScale: true,
    draw(gl) {
        start(gl);
        const TURNED = "in vec2 position; uniform vec4 place; out vec2 at; void main() { gl_Position = vec4(position * place.xy + place.zw, 0.0, 1.0); at = position; }";
        const value = painter(gl, TURNED, "in vec2 at; uniform samplerCube picture; uniform mat3 side; out vec4 result; void main() { result = vec4(texture(picture, side * vec3(at, 1.0)).r, 0.0, 1.0, 1.0); }");
        const compared = painter(gl, TURNED, "in vec2 at; uniform highp samplerCubeShadow picture; uniform mat3 side; out vec4 result; void main() { result = vec4(texture(picture, vec4(side * vec3(at, 1.0), 0.45)), 0.5, 0.0, 1.0); }");
        gl.bindTexture(gl.TEXTURE_CUBE_MAP, gl.createTexture());
        withoutLevels(gl, gl.NEAREST, gl.TEXTURE_CUBE_MAP);
        SIDES.forEach((_, side) => gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + side, 0, gl.DEPTH_COMPONENT16, 4, 4, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_SHORT, Uint16Array.from({ length: 16 }, (_, i) => (i * 4001 + side * 9001) & 0xFFFF)));
        for (const isCompared of [false, true]) SIDES.forEach((matrix, side) => {
            gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_COMPARE_MODE, isCompared ? gl.COMPARE_REF_TO_TEXTURE : gl.NONE);
            (isCompared ? compared : value)([0.1875, 0.1875, (side % 3) * 0.5 - 0.5, (side < 3 ? 0.25 : 0.75) - +isCompared], program => gl.uniformMatrix3fv(at(gl, program, "side"), false, matrix));
        });
    },
}, ...([[true, "the window"], [false, "an image"]] as const).flatMap(([ofWindow, name]) => ([
    ["copies of depth and stencil values", () => byCopy],
    ["depth and stencil values that a program reads", guest => byRead(guest, false)],
    ["depth values that a program reads, and rows of stencil values", guest => byRead(guest, true)],
] as const satisfies readonly (readonly [string, (guest: Guest) => Take])[]).map(([what, way]): Scene => ({
    name: `${what} of ${name}`, oneScale: !ofWindow,
    draw(gl) { for (const _ of copies(gl, false, byBlit)); },
    async guest(guest) { for (const taken of copies(guest.gl, ofWindow, way(guest))) await taken; },
}))), {
    name: "depth and stencil values of a program, whole and in parts",
    draw: gl => uploads(gl, gl.UNSIGNED_INT_24_8, values => values),
}, {
    name: "depth values as floats next to stencil values",
    draw: gl => uploads(gl, gl.UNSIGNED_INT_24_8, values => values), guest: ({ gl }) => uploads(gl, FLOAT_WITH_STENCIL, withFloats),
}, ...([["with their stencil values", 0x84F9, 0x84FA, 4], ["as 16 bits", DEPTH, 0x1403, 2], ["as floats", DEPTH, 0x1406, 4]] as const).map(([name, format, type, bytes]): Scene => ({
    name: `depth values that a program reads back and brings again, ${name}`,
    draw(gl) { readable(gl)(gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture, format !== DEPTH); },
    async guest(guest) { readable(guest.gl)(await broughtAgain(guest, format, type, bytes), format !== DEPTH); },
}))];

// ---- Compared by the fixed functions

/** For each depth mode what a sample has besides the result of the comparison, and where that goes. */
const SAMPLES: readonly (readonly [mode: number, base: Four, scale: Four])[] = [[LUMINANCE, [0, 0, 0, 1], [1, 1, 1, 0]], [INTENSITY, [0, 0, 0, 0], WHITE], [ALPHA, [1, 1, 1, 0], [0, 0, 0, 1]]];
const TINT: Four = [0.75, 0.5, 1, 0.5];
function fixedShadows(gl: SceneGL, square: (place: Four, sample: number, low: number, high: number) => void): void {
    newDepth(gl, 8, Uint16Array.from(noise(64), value => value * 0x101));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    for (const sample of [0, 1, 2]) square([0.25, 0.375, sample * 0.625 - 0.625, -0.5], sample, 0.45, 0.45);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.GREATER);
    for (const sample of [0, 1, 2]) square([0.25, 0.375, sample * 0.625 - 0.625, 0.5], sample, 0.13, 0.91);
}
const FIXED: Scene = {
    name: "a shadow map of the fixed functions", oneScale: true,
    draw(gl) {
        start(gl);
        const compared = painter(gl, PART, "in vec2 at; uniform highp sampler2DShadow picture; uniform vec2 wanted; uniform vec4 base; uniform vec4 scale; uniform vec4 tint; out vec4 result;"
            + "void main() { result = tint * (base + scale * texture(picture, vec3(at, mix(wanted.x, wanted.y, at.x)))); }");
        fixedShadows(gl, (place, sample, low, high) => compared(place, program => {
            const [, base, scale] = SAMPLES[sample];
            for (const [name, value] of Object.entries({ part: ALL, base, scale, tint: TINT })) gl.uniform4f(at(gl, program, name), ...value);
            gl.uniform2f(at(gl, program, "wanted"), low, high);
        }));
    },
    guest({ gl, call }) {
        start(gl);
        const guest = gl as SceneGL & Record<"color4f" | "texCoord4f" | "vertex2f", (...values: number[]) => void>;
        gl.useProgram(null);
        gl.enable(gl.TEXTURE_2D);
        fixedShadows(gl, ([w, h, x, y], sample, low, high) => {
            gl.texParameteri(gl.TEXTURE_2D, GL_DEPTH_TEXTURE_MODE, SAMPLES[sample][0]);
            call("glBegin", 7);
            guest.color4f(...TINT);
            // Twice everything, which the fourth coordinate takes back.
            for (const [s, t] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
                guest.texCoord4f(s * 2, t * 2, (low + (high - low) * s) * 2, 2);
                guest.vertex2f((s * 2 - 1) * w + x, (t * 2 - 1) * h + y);
            }
            call("glEnd");
        });
    },
};

export const DEPTH_TEXTURES: readonly Scene[] = [...READ, ...AS_FORMATS, ...OF_TYPES, ...COMPARISONS, FIXED];
