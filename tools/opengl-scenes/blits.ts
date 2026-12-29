/** glBlitFramebuffer, and renderbuffers with several samples, which only it can read. */

import type { SceneGL } from "./guest-gl";
import { drawInto, complete, image, inBatches, painter, start, storage, TILTED, type Four } from "./framebuffers";
import { FLAT, PLACE, type Scene } from "./scenes";

/** Every pixel has a colour of its own. */
const PATTERN = "out vec4 result; void main() { result = vec4(gl_FragCoord.xy / 48.0, fract((gl_FragCoord.x + gl_FragCoord.y * 3.0) / 8.0), fract(gl_FragCoord.x / 5.0)); }";
/** Edges that cross pixels, in front of what is at 0.5. */
export const SLANTED = "in vec2 position; uniform vec4 place; void main() { gl_Position = vec4(position.x * place.x + position.y * place.y, position.y * place.x - position.x * place.y, place.z, 1.0); }";

function patterned(gl: SceneGL, width: number, height: number): { picture: WebGLTexture; object: WebGLFramebuffer } {
    const picture = image(gl, width, height), object = drawInto(gl, picture, width, height);
    painter(gl, PLACE, PATTERN)([1, 1, 0, 0]);
    return { picture, object };
}
function between(gl: SceneGL, from: WebGLFramebuffer | null, to: WebGLFramebuffer | null): void {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, from);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, to);
}
function samples(gl: SceneGL, format: number, width: number, height: number, count = 4): WebGLRenderbuffer {
    const name = gl.createRenderbuffer()!;
    gl.bindRenderbuffer(gl.RENDERBUFFER, name);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, count, format, width, height);
    return name;
}
/** A bound object whose images have four samples. */
export function sampled(gl: SceneGL, width: number, height: number, format: number = gl.RGBA8, depth = true): WebGLFramebuffer {
    const object = drawInto(gl, null, width, height);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, samples(gl, format, width, height));
    if (depth) gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, samples(gl, gl.DEPTH24_STENCIL8, width, height));
    complete(gl);
    return object;
}
const shade = (gl: SceneGL, color: Four) => (program: WebGLProgram): void => gl.uniform4f(gl.getUniformLocation(program, "shade"), ...color);

const SCENES: readonly Scene[] = [{
    name: "glBlitFramebuffer of colours: sizes, directions and edges",
    draw(gl) {
        const { toWindow } = start(gl);
        const { object } = patterned(gl, 24, 16);
        gl.clearColor(0.5, 0.25, 0.75, 0.5);
        between(gl, object, null);
        gl.clear(gl.COLOR_BUFFER_BIT);
        const copy = (from: Four, to: Four, filter: number = gl.NEAREST): void => gl.blitFramebuffer(...from, ...to, gl.COLOR_BUFFER_BIT, filter);
        copy([0, 0, 24, 16], [0, 0, 24, 16]);
        copy([0, 0, 24, 16], [56, 0, 32, 16]);
        copy([4, 2, 12, 8], [0, 40, 16, 20]);
        copy([12, 8, 4, 2], [40, 20, 24, 40]);
        // Every third texel.
        copy([0, 0, 24, 15], [44, 20, 52, 25]);
        copy([0, 0, 24, 16], [0, 44, 30, 64], gl.LINEAR);
        // Both ends reach over the edges, and the corners stay where they belong.
        copy([-6, -4, 30, 20], [32, 44, 68, 68]);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(46, 28, 11, 9);
        copy([0, 0, 24, 16], [42, 26, 66, 42]);
        gl.disable(gl.SCISSOR_TEST);
        toWindow();
    },
}, {
    name: "glBlitFramebuffer from the window, between images and into components that are there",
    draw(gl) {
        const { shape, show, toWindow } = start(gl), { object } = patterned(gl, 32, 32), formats = [gl.RGBA8, gl.RGB8, gl.RG8];
        toWindow();
        shape([1, 0.5, 0, 0.25], [0.5, 0.25, 0.25, 0.5]);
        shape([0, 0.5, 1, 0.75], [0.25, 0.5, -0.5, -0.25]);
        const pictures = formats.map(format => {
            const picture = image(gl, 32, 32, format), into = drawInto(gl, picture, 32, 32);
            gl.clearColor(0.25, 0.75, 0.25, 0.5);
            gl.clear(gl.COLOR_BUFFER_BIT);
            // No mask applies.
            gl.colorMask(false, true, false, true);
            between(gl, null, into);
            // No centre of a pixel falls between two texels.
            gl.blitFramebuffer(0, 0, 63, 63, 2, 30, 30, 2, gl.COLOR_BUFFER_BIT, gl.NEAREST);
            between(gl, object, into);
            gl.blitFramebuffer(4, 4, 12, 12, 20, 20, 28, 28, gl.COLOR_BUFFER_BIT, gl.LINEAR);
            gl.colorMask(true, true, true, true);
            return picture;
        });
        toWindow();
        gl.clear(gl.COLOR_BUFFER_BIT);
        pictures.forEach((picture, i) => show(picture, [0.5, 0.5, i & 1 ? 0.5 : -0.5, i & 2 ? 0.5 : -0.5]));
    },
}, {
    name: "every level of an image by glBlitFramebuffer from the one above it",
    draw(gl) {
        const { show, toWindow } = start(gl), picture = image(gl, 32, 32, gl.RGBA8, 3), read = gl.createFramebuffer()!;
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 2);
        drawInto(gl, picture, 32, 32);
        painter(gl, PLACE, PATTERN)([1, 1, 0, 0]);
        for (const level of [1, 2]) {
            const into = drawInto(gl, picture, 32 >> level, 32 >> level, level);
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
            gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, picture, level - 1);
            between(gl, read, into);
            gl.blitFramebuffer(0, 0, 64 >> level, 64 >> level, 0, 0, 32 >> level, 32 >> level, gl.COLOR_BUFFER_BIT, gl.LINEAR);
        }
        toWindow();
        show(picture, [0.5, 0.5, -0.5, 0.5]);
        show(picture, [0.25, 0.25, 0.25, 0.25], 1);
        show(picture, [0.125, 0.125, 0.75, 0.25], 2);
    },
}, {
    name: "images with four samples: edges, and the average that glBlitFramebuffer makes of them",
    draw(gl) {
        const { show, toWindow } = start(gl), slanted = painter(gl, SLANTED, FLAT), formats = [gl.RGBA8, gl.RGB8, gl.R8];
        const pictures = formats.map((format, i) => {
            const object = sampled(gl, 32, 32, format);
            gl.clearColor(0.25, 0.5, 0.75, 0.5);
            gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
            gl.enable(gl.DEPTH_TEST);
            slanted([0.6, 0.2, 0.25, 0], shade(gl, [1, 0.5, 0, 1]));
            slanted([0.3, -0.7, 0.5, 0], shade(gl, [0, 1, 0.5, 0.25]));
            gl.disable(gl.DEPTH_TEST);
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(3, 4, 7, 5);
            gl.clearColor(1, 0, 1, 1);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.disable(gl.SCISSOR_TEST);
            const picture = image(gl, 32, 32, format), into = drawInto(gl, picture, 32, 32);
            between(gl, object, into);
            gl.blitFramebuffer(0, 0, 32, 32, 0, 0, 32, 32, gl.COLOR_BUFFER_BIT, i ? gl.LINEAR : gl.NEAREST);
            return picture;
        });
        toWindow();
        pictures.forEach((picture, i) => show(picture, [0.5, 0.5, i & 1 ? 0.5 : -0.5, i & 2 ? 0.5 : -0.5]));
    },
}, {
    // Which samples a half is, every implementation decides for itself. That shows at edges inside of a pixel only.
    name: "glSampleCoverage",
    draw(gl) {
        const { shape, show, toWindow } = start(gl), object = sampled(gl, 32, 32, gl.RGBA8, false), picture = image(gl, 32, 32);
        gl.bindFramebuffer(gl.FRAMEBUFFER, object);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.SAMPLE_COVERAGE);
        gl.sampleCoverage(0.5, false);
        shape([1, 0, 0, 1], [0.75, 0.5, 0, 0]);
        // The other half.
        gl.sampleCoverage(0.5, true);
        shape([0, 1, 0, 1], [0.5, 0.75, 0.25, 0]);
        gl.sampleCoverage(0, false);
        shape([0, 0, 1, 1], [0.25, 0.25, 0, 0]);
        gl.disable(gl.SAMPLE_COVERAGE);
        const into = drawInto(gl, picture, 32, 32);
        between(gl, object, into);
        gl.blitFramebuffer(0, 0, 32, 32, 0, 0, 32, 32, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        toWindow();
        show(picture);
    },
}];

/** Mirrored values can be a row off in the reference, so it draws them that way in the first place. */
const values: Scene = {
    name: "glBlitFramebuffer of depth and stencil values",
    draw(gl) { depthAndStencil(gl, false); },
    guest({ gl }) { depthAndStencil(gl, true); },
};
function depthAndStencil(gl: SceneGL, byBlit: boolean): void {
    const { shape, show, toWindow } = start(gl), tilted = painter(gl, TILTED, FLAT), both = gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT;
    const objects = [0, 1].map(() => {
        const picture = image(gl, 32, 32), object = drawInto(gl, picture, 32, 32);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, storage(gl, gl.DEPTH24_STENCIL8, 32, 32));
        complete(gl);
        gl.clear(gl.COLOR_BUFFER_BIT | both);
        return { picture, object };
    });
    const [first, second] = objects;
    // A plane, and stencil values in steps.
    gl.bindFramebuffer(gl.FRAMEBUFFER, byBlit ? first.object : second.object);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.STENCIL_TEST);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
    gl.colorMask(false, false, false, false);
    [0, 1, 0x5A, 0xA5, 0xFF].forEach((value, i) => {
        gl.stencilFunc(gl.ALWAYS, value, 0xFF);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(i * 6, byBlit ? 0 : 6, 6, 26);
        tilted([0.5, byBlit ? 0.25 : -0.25, 0.013, 0], shade(gl, [1, 1, 1, 1]));
        gl.disable(gl.SCISSOR_TEST);
    });
    gl.colorMask(true, true, true, true);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    // No mask applies to these either.
    gl.stencilMask(0);
    gl.depthMask(false);
    if (byBlit) {
        between(gl, first.object, second.object);
        gl.blitFramebuffer(0, 0, 32, 32, 0, 32, 32, 0, both, gl.NEAREST);
    }
    between(gl, second.object, null);
    gl.blitFramebuffer(0, 0, 32, 32, 0, 0, 64, 32, both, gl.NEAREST);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 40, 64, 20);
    gl.blitFramebuffer(0, 0, 32, 32, 0, 32, 32, 64, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    gl.blitFramebuffer(0, 0, 32, 32, 32, 32, 64, 64, gl.STENCIL_BUFFER_BIT, gl.NEAREST);
    gl.disable(gl.SCISSOR_TEST);
    gl.stencilMask(0xFF);
    const test = (): void => {
        [1, 0x5A, 0xA5, 0xFF].forEach((value, i) => {
            gl.stencilFunc(gl.EQUAL, value, 0xFF);
            gl.disable(gl.DEPTH_TEST);
            shape([i / 4, 1 - i / 4, 0, 1]);
            gl.enable(gl.DEPTH_TEST);
            shape([i / 4, 1 - i / 4, 1, 1]);
        });
        gl.stencilFunc(gl.EQUAL, 0, 0xFF);
        shape([0.75, 0.75, 0.75, 1]);
    };
    gl.bindFramebuffer(gl.FRAMEBUFFER, second.object);
    test();
    toWindow();
    test();
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.depthMask(true);
    show(second.picture, [0.25, 0.25, 0.75, 0.75]);
}

/** WebGL2 has no blit into an image with samples, so the reference draws there what the blits bring. */
const intoSamples: Scene = {
    name: "images with four samples take what is there, and give each other every sample",
    draw(gl) { bySample(gl, false); },
    guest({ gl }) { bySample(gl, true); },
};
function bySample(gl: SceneGL, byBlit: boolean): void {
    const { show, toWindow } = start(gl), slanted = painter(gl, SLANTED, FLAT), { object: from } = patterned(gl, 32, 32), picture = image(gl, 32, 32);
    const first = sampled(gl, 32, 32), all = gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT;
    gl.clear(all);
    if (byBlit) {
        between(gl, from, first);
        gl.blitFramebuffer(0, 0, 32, 32, 0, 0, 32, 32, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, first);
    } else painter(gl, PLACE, PATTERN)([1, 1, 0, 0]);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.STENCIL_TEST);
    gl.stencilFunc(gl.ALWAYS, 9, 0xFF);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
    slanted([0.6, 0.3, 0.25, 0], shade(gl, [1, 0.5, 0, 1]));
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    const second = byBlit ? sampled(gl, 32, 32) : first;
    if (byBlit) {
        between(gl, first, second);
        gl.blitFramebuffer(0, 0, 32, 32, 0, 0, 32, 32, all, gl.NEAREST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, second);
    }
    // Behind it, and then in front of it, only where the value is.
    slanted([0.9, 0, 0.5, 0], shade(gl, [0, 0, 1, 1]));
    gl.stencilFunc(gl.EQUAL, 9, 0xFF);
    slanted([0.4, -0.4, 0, 0], shade(gl, [0, 1, 0, 1]));
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    const into = drawInto(gl, picture, 32, 32);
    between(gl, second, into);
    gl.blitFramebuffer(0, 0, 32, 32, 0, 0, 32, 32, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    toWindow();
    show(picture);
}

/** WebGL2 refuses a blit inside one image, so the reference goes through another one. */
const ontoItself: Scene = {
    name: "glBlitFramebuffer inside the window and inside an image",
    draw(gl) { insideOne(gl, true); },
    guest({ gl }) { insideOne(gl, false); },
};
function insideOne(gl: SceneGL, byWay: boolean): void {
    const { shape, show, toWindow } = start(gl), { picture, object } = patterned(gl, 32, 32), copy = drawInto(gl, image(gl, 64, 64), 64, 64);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, storage(gl, gl.DEPTH24_STENCIL8, 64, 64));
    const blit = (place: WebGLFramebuffer | null, from: Four, to: Four, mask: number = gl.COLOR_BUFFER_BIT): void => {
        if (byWay) {
            between(gl, place, copy);
            gl.blitFramebuffer(...from, ...from, mask, gl.NEAREST);
        }
        between(gl, byWay ? copy : place, place);
        gl.blitFramebuffer(...from, ...to, mask, gl.NEAREST);
    };
    blit(object, [0, 0, 12, 8], [18, 30, 30, 22]);
    toWindow();
    show(picture, [0.5, 0.5, -0.5, -0.5]);
    gl.enable(gl.DEPTH_TEST);
    shape([1, 1, 0, 1], [0.25, 0.25, 0.5, -0.5]);
    blit(null, [0, 0, 64, 32], [0, 64, 64, 32], gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.depthFunc(gl.LESS);
    painter(gl, TILTED, FLAT)([0, 0, 0.5, 0], shade(gl, [0, 0.25, 0.5, 1]));
    gl.disable(gl.DEPTH_TEST);
}

export const BLITS: readonly Scene[] = [...SCENES, values, intoSamples, ontoItself, ...SCENES.map(inBatches)];
