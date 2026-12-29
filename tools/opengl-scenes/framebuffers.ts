/** Frame buffer objects. Every scene draws into images and then shows them on the window, texel by pixel. */

import type { SceneGL } from "./guest-gl";
import { buffer, clear, FLAT, floats, FULL, PLACE, POSITION, texture, type Scene } from "./scenes";

export type Four = readonly [number, number, number, number];
const WHOLE: Four = [1, 1, 0, 0];
const SHOW = "in vec2 position; uniform vec4 place; out vec2 at; void main() { gl_Position = vec4(position * place.xy + place.zw, 0.0, 1.0); at = position * 0.5 + 0.5; }";
const PICTURE = "in vec2 at; uniform sampler2D picture; uniform float level; out vec4 result; void main() { result = textureLod(picture, at, level); }";
/** Where a fragment is, and which way its triangle faces. */
const FRAGMENTS = "out vec4 result; void main() { result = vec4(fract(gl_FragCoord.xy / 16.0), gl_FrontFacing ? 1.0 : 0.25, 1.0); }";
export const TILTED = "in vec2 position; uniform vec4 place; void main() { gl_Position = vec4(position, dot(place.xyz, vec3(position, 1.0)), 1.0); }";

/** Draws the square of attribute 0 with a program of its own. */
export function painter(gl: SceneGL, vertex: string, fragment: string): (place: Four, set?: (program: WebGLProgram) => void) => void {
    const program = gl.program(vertex, fragment, POSITION);
    return (place, set) => {
        gl.useProgram(program);
        gl.uniform4f(gl.getUniformLocation(program, "place"), ...place);
        set?.(program);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
    };
}

/** The window cleared, the square in a buffer, and ways to draw. */
export function start(gl: SceneGL) {
    clear(gl);
    buffer(gl, floats(...FULL));
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const shown = painter(gl, SHOW, PICTURE), flat = painter(gl, PLACE, FLAT);
    return {
        shape(color: Four, place: Four = WHOLE): void {
            flat(place, program => gl.uniform4f(gl.getUniformLocation(program, "shade"), ...color));
        },
        show(picture: WebGLTexture, place: Four = WHOLE, level = 0): void {
            gl.bindTexture(gl.TEXTURE_2D, picture);
            shown(place, program => gl.uniform1f(gl.getUniformLocation(program, "level"), level));
        },
        toWindow(): void {
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(0, 0, 64, 64);
        },
    };
}

/** An image without texels, which no draw filters, and more levels of it. */
export function image(gl: SceneGL, width: number, height: number, format: number = gl.RGBA8, levels = 1): WebGLTexture {
    const name = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, name);
    const pixels = format === gl.R8 ? gl.RED : format === gl.RG8 ? gl.RG : format === gl.RGB8 ? gl.RGB : gl.RGBA;
    if (levels > 1) gl.levels(levels, format, width, height);
    else gl.texImage2D(gl.TEXTURE_2D, 0, format, width, height, 0, pixels, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, levels > 1 ? gl.NEAREST_MIPMAP_NEAREST : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, wrap, gl.CLAMP_TO_EDGE);
    return name;
}

export function storage(gl: SceneGL, format: number, width: number, height: number): WebGLRenderbuffer {
    const name = gl.createRenderbuffer()!;
    gl.bindRenderbuffer(gl.RENDERBUFFER, name);
    gl.renderbufferStorage(gl.RENDERBUFFER, format, width, height);
    return name;
}

/** A bound object with an image of a texture. */
export function drawInto(gl: SceneGL, picture: WebGLTexture | null, width: number, height: number, level = 0, target: number = gl.TEXTURE_2D): WebGLFramebuffer {
    const name = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, name);
    if (picture) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, target, picture, level);
    gl.viewport(0, 0, width, height);
    return name;
}
export function complete(gl: SceneGL): void {
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) throw new Error(`the frame buffer is not complete: 0x${status.toString(16)}`);
}

const SCENES: readonly Scene[] = [{
    name: "an image with its lowest row below: viewport, scissor, gl_FragCoord and faces", oneScale: true,
    draw(gl) {
        const { show, toWindow } = start(gl), fragments = painter(gl, PLACE, FRAGMENTS), picture = image(gl, 48, 32);
        drawInto(gl, picture, 48, 32);
        complete(gl);
        gl.clearColor(0.5, 0, 0.25, 0.75);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.SCISSOR_TEST);
        gl.viewport(4, 3, 40, 20);
        gl.scissor(7, 5, 30, 14);
        fragments(WHOLE);
        gl.viewport(0, 0, 48, 32);
        gl.scissor(20, 22, 100, 100);
        fragments([-1, 1, 0, 0]);
        gl.scissor(41, -5, 4, 9);
        gl.clearColor(1, 1, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.disable(gl.SCISSOR_TEST);
        gl.enable(gl.CULL_FACE);
        fragments([-0.125, 0.25, -0.75, 0.5]);
        fragments([0.125, 0.25, 0.75, 0.5]);
        gl.cullFace(gl.FRONT);
        fragments([-0.125, 0.25, 0.25, 0.5]);
        gl.disable(gl.CULL_FACE);
        toWindow();
        show(picture, [0.75, 0.5, 0, 0.25]);
    },
}, {
    name: "depth and stencil of renderbuffers, and tests without a buffer for them",
    draw(gl) {
        const { shape, show, toWindow } = start(gl), tilted = painter(gl, TILTED, FLAT);
        const plane = (color: Four, place: Four): void => tilted(place, program => gl.uniform4f(gl.getUniformLocation(program, "shade"), ...color));
        const pictures = [0, 1, 2].map(() => image(gl, 32, 32)), both = gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT | gl.COLOR_BUFFER_BIT;
        const attachments = [[gl.DEPTH_STENCIL_ATTACHMENT, gl.DEPTH24_STENCIL8], [gl.DEPTH_ATTACHMENT, gl.DEPTH_COMPONENT16], [gl.STENCIL_ATTACHMENT, gl.STENCIL_INDEX8]];
        gl.clearDepth(0.75);
        gl.clearStencil(3);
        attachments.forEach(([point, format], i) => {
            drawInto(gl, pictures[i], 32, 32);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, point, gl.RENDERBUFFER, storage(gl, format, 32, 32));
            complete(gl);
            gl.clear(both);
            gl.enable(gl.DEPTH_TEST);
            plane([1, 0, 0, 1], [0.6, 0.1, 0.03, 0]);
            plane([0, 1, 0, 1], [-0.5, 0.3, 0.01, 0]);
            gl.disable(gl.DEPTH_TEST);
            gl.enable(gl.STENCIL_TEST);
            gl.stencilFunc(gl.ALWAYS, 5, 0xFF);
            gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
            shape([0, 0, 1, 1], [0.25, 0.25, 0.5, -0.5]);
            gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
            gl.stencilFunc(gl.EQUAL, 3, 0xFF);
            shape([1, 1, 0, 1], [0.375, 0.375, 0.375, -0.375]);
            gl.disable(gl.STENCIL_TEST);
        });
        toWindow();
        show(pictures[0], [0.5, 0.5, -0.5, 0.5]);
        show(pictures[1], [0.5, 0.5, 0.5, 0.5]);
        show(pictures[2], [0.5, 0.5, -0.5, -0.5]);
    },
}, {
    name: "a depth buffer alone, and then behind a colour",
    draw(gl) {
        const { shape, show, toWindow } = start(gl), tilted = painter(gl, TILTED, FLAT), picture = image(gl, 64, 64), depth = storage(gl, gl.DEPTH_COMPONENT24, 64, 64);
        drawInto(gl, null, 64, 64);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
        gl.drawNothing();
        complete(gl);
        gl.clear(gl.DEPTH_BUFFER_BIT | gl.COLOR_BUFFER_BIT);
        gl.enable(gl.DEPTH_TEST);
        shape([1, 1, 1, 1], [0.375, 0.25, 0.25, 0.5]);
        drawInto(gl, picture, 64, 64);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
        gl.clear(gl.COLOR_BUFFER_BIT);
        tilted([0.5, 0.25, 0.01, 0], program => gl.uniform4f(gl.getUniformLocation(program, "shade"), 0.25, 0.5, 1, 1));
        gl.disable(gl.DEPTH_TEST);
        toWindow();
        show(picture);
    },
}, {
    name: "images that do not have every component",
    draw(gl) {
        const { shape, show, toWindow } = start(gl), formats = [gl.RGB8, gl.R8, gl.RG8, gl.RGBA8];
        const pictures = formats.map(format => {
            const picture = image(gl, 32, 32, format);
            drawInto(gl, picture, 32, 32);
            gl.clearColor(0.25, 0.5, 0.75, 0.375);
            gl.clear(gl.COLOR_BUFFER_BIT);
            shape([1, 0.75, 0.5, 0.25], [0.5, 0.5, -0.5, -0.5]);
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.DST_ALPHA, gl.ZERO);
            shape([0.5, 0.25, 1, 0.5], [0.5, 0.25, 0.5, 0.5]);
            gl.blendFunc(gl.ONE, gl.DST_COLOR);
            gl.colorMask(true, false, true, false);
            shape([0.25, 0.5, 0.125, 1], [0.25, 0.75, 0, 0.125]);
            gl.colorMask(true, true, true, true);
            gl.disable(gl.BLEND);
            return picture;
        });
        const colors = storage(gl, gl.RGB8, 32, 32), object = drawInto(gl, null, 32, 32), copy = image(gl, 1, 1);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colors);
        gl.clear(gl.COLOR_BUFFER_BIT);
        shape([1, 0, 1, 0], [0.25, 0.5, 0.5, 0]);
        gl.bindTexture(gl.TEXTURE_2D, copy);
        gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGB8, 0, 0, 32, 32, 0);
        gl.deleteFramebuffer(object);
        toWindow();
        pictures.forEach((picture, i) => show(picture, [0.5, 0.5, i & 1 ? 0.5 : -0.5, i & 2 ? 0.5 : -0.5]));
        show(copy, [0.25, 0.25, 0, 0]);
    },
}, {
    name: "every level of an image from the one above it",
    draw(gl) {
        const { shape, show, toWindow } = start(gl), picture = image(gl, 32, 32, gl.RGBA8, 3);
        drawInto(gl, picture, 32, 32);
        gl.clear(gl.COLOR_BUFFER_BIT);
        shape([1, 0.5, 0, 1], [0.5, 0.25, -0.25, 0.5]);
        shape([0, 0.5, 1, 1], [0.25, 0.5, 0.5, -0.25]);
        const limit = (level: number, last = level): void => { gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, level); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, last); };
        for (const level of [1, 2]) {
            limit(level - 1);
            drawInto(gl, picture, 32 >> level, 32 >> level, level);
            complete(gl);
            show(picture);
            shape([level / 2, 1, 0.25, 1], [0.25, 0.25, -0.75, -0.75]);
        }
        limit(0, 2);
        toWindow();
        show(picture, [0.5, 0.5, -0.5, 0.5]);
        show(picture, [0.25, 0.25, 0.25, 0.25], 1);
        show(picture, [0.125, 0.125, 0.75, 0.25], 2);
    },
}, {
    name: "the sides of a cube",
    draw(gl) {
        const { shape, toWindow } = start(gl), cube = gl.createTexture()!;
        const inside = painter(gl, SHOW, "in vec2 at; uniform samplerCube cube; uniform mat3 side; out vec4 result; void main() { result = texture(cube, side * vec3(at * 2.0 - 1.0, 1.0)); }");
        gl.bindTexture(gl.TEXTURE_CUBE_MAP, cube);
        for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_CUBE_MAP, filter, gl.NEAREST);
        const sides = [0, 1, 2, 3, 4, 5].map(i => gl.TEXTURE_CUBE_MAP_POSITIVE_X + i);
        for (const side of sides) gl.texImage2D(side, 0, gl.RGBA, 16, 16, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        sides.forEach((side, i) => {
            drawInto(gl, cube, 16, 16, 0, side);
            gl.clearColor(i / 5, 1 - i / 5, i & 1, 1);
            gl.clear(gl.COLOR_BUFFER_BIT);
            shape([1, 1, i / 5, 1], [0.25, 0.5, -0.5, 0.25]);
        });
        toWindow();
        // Columns: where the picture goes right, up, and what it is in front of.
        const axes = [[0, 0, -1, 0, -1, 0, 1, 0, 0], [0, 0, 1, 0, -1, 0, -1, 0, 0], [1, 0, 0, 0, 0, 1, 0, 1, 0], [1, 0, 0, 0, 0, -1, 0, -1, 0], [1, 0, 0, 0, -1, 0, 0, 0, 1], [-1, 0, 0, 0, -1, 0, 0, 0, -1]];
        axes.forEach((matrix, i) => inside([0.25, 0.25, (i % 3) * 0.625 - 0.625, i < 3 ? 0.5 : -0.5], program => gl.uniformMatrix3fv(gl.getUniformLocation(program, "side"), false, matrix)));
    },
}, {
    name: "images that are drawn to, sampled, changed and made again in turns",
    draw(gl) {
        const { shape, show, toWindow } = start(gl), first = texture(gl, 32, (x, y) => [x * 8, y * 8, 128, 255], gl.NEAREST, gl.CLAMP_TO_EDGE), second = image(gl, 32, 32);
        const patch = Uint8Array.from({ length: 6 * 4 * 4 }, (_, i) => i * 2 | 1);
        const toSecond = drawInto(gl, second, 32, 32);
        gl.clear(gl.COLOR_BUFFER_BIT);
        show(first, [0.5, 0.75, 0.25, 0]);
        gl.bindTexture(gl.TEXTURE_2D, second);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 3, 5, 6, 4, gl.RGBA, gl.UNSIGNED_BYTE, patch);
        shape([1, 0, 0, 1], [0.125, 0.125, -0.5, -0.5]);
        const toFirst = drawInto(gl, first, 32, 32);
        show(second, [0.75, 0.75, -0.25, -0.25]);
        toWindow();
        show(first, [0.5, 0.5, -0.5, -0.5]);
        gl.bindFramebuffer(gl.FRAMEBUFFER, toSecond);
        gl.viewport(0, 0, 32, 32);
        show(first, [0.5, 0.5, 0.5, 0.5]);
        toWindow();
        show(second, [0.5, 0.5, 0.5, -0.5]);
        // Another size, and texels of its own.
        gl.bindFramebuffer(gl.FRAMEBUFFER, toFirst);
        gl.bindTexture(gl.TEXTURE_2D, first);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 16, 8, 0, gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array.from({ length: 16 * 8 * 4 }, (_, i) => i & 3 ? i >> 1 & 0xFF : 200));
        gl.viewport(0, 0, 16, 8);
        complete(gl);
        shape([0, 1, 0, 1], [0.25, 0.5, 0.5, 0]);
        toWindow();
        show(first, [0.25, 0.125, 0, 0.5]);
    },
}, {
    name: "copies out of images, over their edges as well",
    draw(gl) {
        const { shape, show, toWindow } = start(gl), picture = image(gl, 32, 32), colors = storage(gl, gl.RGBA8, 24, 40), copies = [0, 1].map(() => image(gl, 32, 32));
        shape([0.5, 1, 0.5, 1], [0.5, 0.25, 0.25, 0.75]);
        const fromStorage = drawInto(gl, null, 24, 40);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colors);
        complete(gl);
        gl.clearColor(0.75, 0.25, 0, 0.5);
        gl.clear(gl.COLOR_BUFFER_BIT);
        shape([0, 0, 1, 1], [0.5, 0.25, -0.25, 0.625]);
        const fromPicture = drawInto(gl, picture, 32, 32);
        gl.clear(gl.COLOR_BUFFER_BIT);
        shape([1, 1, 0, 0.25], [0.25, 0.5, 0.5, 0.25]);
        gl.bindTexture(gl.TEXTURE_2D, copies[0]);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 2, 3, 6, 10, 26, 22);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fromStorage);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 5, 1, 9, 27, 9, 12);
        gl.bindTexture(gl.TEXTURE_2D, copies[1]);
        gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, -4, 16, 32, 32, 0);
        // The window is read while an image is drawn to, and the other way round.
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        gl.bindTexture(gl.TEXTURE_2D, picture);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 24, 44, 20, 20);
        shape([1, 0, 1, 1], [0.125, 0.125, -0.75, 0.75]);
        toWindow();
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fromPicture);
        gl.bindTexture(gl.TEXTURE_2D, copies[0]);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 20, 20, 0, 20, 12, 12);
        show(copies[0], [0.5, 0.5, -0.5, -0.5]);
        show(copies[1], [0.5, 0.5, 0.5, -0.5]);
        show(picture, [0.5, 0.5, -0.5, 0.5]);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    },
}, {
    name: "objects that go while they are bound or attached",
    draw(gl) {
        const { shape, show, toWindow } = start(gl), picture = image(gl, 32, 32), depth = storage(gl, gl.DEPTH_COMPONENT16, 32, 32);
        const object = drawInto(gl, picture, 32, 32);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        shape([1, 0, 0, 1], [0.5, 0.5, 0, 0.5]);
        // Without its depth buffer the object goes on.
        gl.deleteRenderbuffer(depth);
        complete(gl);
        gl.enable(gl.DEPTH_TEST);
        shape([0, 1, 0, 1], [0.25, 0.5, 0.5, 0]);
        gl.disable(gl.DEPTH_TEST);
        gl.deleteFramebuffer(object);
        gl.viewport(0, 0, 64, 64);
        shape([0, 0, 1, 1], [0.5, 0.25, 0.5, -0.5]);
        const again = drawInto(gl, null, 32, 32), other = image(gl, 32, 32);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, other, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.deleteTexture(other);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, picture, 0);
        shape([1, 1, 0, 1], [0.25, 0.25, -0.75, -0.75]);
        gl.deleteFramebuffer(again);
        toWindow();
        show(picture, [0.5, 0.5, -0.5, 0.5]);
    },
}];

/** Every object that is bound begins a batch, so that nothing of the batch before is known any more. */
export const inBatches = (scene: Scene): Scene => ({
    ...scene, name: `${scene.name}, in batches of their own`,
    guest: ({ gl }) => scene.draw(new Proxy(gl, {
        get: (target, name) => name !== "bindFramebuffer" ? Reflect.get(target, name)
            : (point: number, object: WebGLFramebuffer | null): void => { gl.submit(); gl.bindFramebuffer(point, object); },
    })),
});

const [WIDTH, HEIGHT] = [20, 12], TEXEL = (x: number, y: number): number[] => [x * 12, y * 20, 90, 255];
/** Our side reads the pixels of an image back and draws them. */
const readBack: Scene = {
    name: "glReadPixels from an image, over its edges as well",
    draw(gl) {
        const { show } = start(gl), picture = texture(gl, 32, (x, y) => x >= 2 && y >= 3 && x < WIDTH + 2 && y < HEIGHT + 3 ? TEXEL(x - 2, y - 3) : [0, 0, 0, 0], gl.NEAREST, gl.CLAMP_TO_EDGE);
        show(picture);
    },
    async guest({ gl, read }) {
        const { show, toWindow } = start(gl), source = image(gl, WIDTH, HEIGHT), result = image(gl, 32, 32);
        drawInto(gl, source, WIDTH, HEIGHT);
        painter(gl, PLACE, `out vec4 result; void main() { result = vec4(floor(gl_FragCoord.x) * 12.0, floor(gl_FragCoord.y) * 20.0, 90.0, 255.0) / 255.0; }`)(WHOLE);
        const all = await read(-2, -3, 32, 32), part = await read(4, 5, 3, 2);
        toWindow();
        gl.bindTexture(gl.TEXTURE_2D, result);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 32, 32, 0, gl.RGBA, gl.UNSIGNED_BYTE, all);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 6, 8, 3, 2, gl.RGBA, gl.UNSIGNED_BYTE, part);
        show(result);
    },
};
/** What a draw reads from the image that it writes to is open, but nothing around it may suffer. */
const loop: Scene = {
    name: "a draw that samples its own target",
    draw(gl) {
        const { shape, show, toWindow } = start(gl), picture = image(gl, 32, 32);
        drawInto(gl, picture, 32, 32);
        shape([1, 0.5, 0, 1], [0.5, 1, 0.5, 0]);
        shape([0, 0.5, 1, 1], [0.5, 1, -0.5, 0]);
        toWindow();
        show(picture, [0.5, 0.5, 0, 0]);
    },
    guest({ gl }) {
        const { shape, show, toWindow } = start(gl), picture = image(gl, 32, 32);
        drawInto(gl, picture, 32, 32);
        shape([1, 0.5, 0, 1], [0.5, 1, 0.5, 0]);
        show(picture, [0.5, 1, -0.5, 0]);
        shape([0, 0.5, 1, 1], [0.5, 1, -0.5, 0]);
        toWindow();
        show(picture, [0.5, 0.5, 0, 0]);
    },
};

export const FRAMEBUFFERS: readonly Scene[] = [...SCENES, ...SCENES.map(inBatches), readBack, loop];

/** The scenes with an image in the place of the window: what they show must be the same. */
export const intoImages = (scenes: readonly Scene[]): Scene[] =>
    scenes.filter(({ context, lost }) => !context && !lost).map(scene => ({ ...scene, name: `${scene.name}: into an image`, intoImage: true }));
