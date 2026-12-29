/** glClear with a scissor box and masks, and glClearBuffer. */

import { sampled, SLANTED } from "./blits";
import { oneByOne, outputs, QUARTERS, targets } from "./draw-buffers";
import { drawInto, image, inBatches, painter, start, storage, TILTED, type Four } from "./framebuffers";
import type { SceneGL } from "./guest-gl";
import { FLAT, PLACE, type Scene } from "./scenes";

const shade = (gl: SceneGL, ...color: Four) => (program: WebGLProgram): void => gl.uniform4f(gl.getUniformLocation(program, "shade"), ...color);
type Switches = [boolean, boolean, boolean, boolean];

/** The stencil values as shades of green, and blue where a plane across everything is in front. */
function reveal(gl: SceneGL, values: readonly number[]): void {
    const flat = painter(gl, PLACE, FLAT), tilted = painter(gl, TILTED, FLAT);
    gl.depthMask(false);
    gl.enable(gl.STENCIL_TEST);
    gl.colorMask(false, true, false, true);
    values.forEach((value, i) => {
        gl.stencilFunc(gl.EQUAL, value, 0xFF);
        flat([1, 1, 0, 0], shade(gl, 0, (i + 1) / values.length, 0, 1));
    });
    gl.disable(gl.STENCIL_TEST);
    gl.enable(gl.DEPTH_TEST);
    gl.colorMask(false, false, true, false);
    tilted([0.5, 0.375, 0.013, 0], shade(gl, 1, 1, 1, 1));
    gl.disable(gl.DEPTH_TEST);
    gl.colorMask(true, true, true, true);
    gl.depthMask(true);
}

function depthAndStencil(gl: SceneGL): void {
    const both = gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT;
    const clear = (depth: number, stencil: number, box?: Four): void => {
        gl.clearDepth(depth);
        gl.clearStencil(stencil);
        if (box) {
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(...box);
        }
        gl.clear(both);
        gl.disable(gl.SCISSOR_TEST);
    };
    clear(0.75, 0x5A);
    // Some bits of all pixels, and then of a rectangle.
    gl.stencilMask(0x0F);
    clear(0.75, 0xA5);
    clear(0.25, 0x33, [6, 10, 20, 30]);
    gl.stencilMask(0xFF);
    clear(0.5, 3, [20, 30, 30, 20]);
    // One of the two buffers, without and with a box.
    gl.depthMask(false);
    clear(0, 7, [0, 0, 64, 9]);
    gl.depthMask(true);
    gl.stencilMask(0);
    clear(0.375, 9, [40, 0, 11, 64]);
    gl.stencilMask(0xFF);
    reveal(gl, [0x55, 0x53, 3, 7, 9]);
}

const SCENES: readonly Scene[] = [{
    name: "glClear with colour masks and a scissor box",
    draw(gl) {
        const { show, toWindow } = start(gl), two = painter(gl, PLACE, outputs(0, 2)), { pictures } = targets(gl, [0, 2], [gl.RGB8, gl.RGBA8]);
        const clear = (color: Four, mask: Switches, box?: Four): void => {
            gl.clearColor(...color);
            gl.colorMask(...mask);
            if (box) {
                gl.enable(gl.SCISSOR_TEST);
                gl.scissor(...box);
            }
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.disable(gl.SCISSOR_TEST);
        };
        clear([0.5, 0.25, 0.75, 0.5], [true, true, true, true]);
        two([0.5, 0.5, -0.25, -0.25]);
        clear([0.25, 1, 1, 0.125], [true, false, false, true]);
        clear([1, 0.875, 0, 1], [false, true, true, true], [5, 9, 17, 12]);
        clear([1, 1, 1, 1], [false, false, false, false]);
        clear([0, 0, 0, 0], [true, true, true, true], [-3, -3, 9, 9]);
        // Larger than everything.
        clear([1, 1, 0, 0.75], [false, false, true, false], [-10, -10, 100, 100]);
        toWindow();
        clear([0.875, 0.625, 0.875, 0.75], [false, true, false, true]);
        clear([0.125, 0.75, 1, 0.25], [true, true, true, true], [40, 4, 20, 50]);
        gl.colorMask(true, true, true, true);
        pictures.forEach((picture, i) => show(picture, QUARTERS[i]));
    },
}, {
    name: "glClear of depth and stencil with masks and a scissor box, in the window",
    draw(gl) {
        start(gl);
        depthAndStencil(gl);
    },
}, {
    name: "glClear of depth and stencil with masks and a scissor box, in renderbuffers",
    draw(gl) {
        const { show, toWindow } = start(gl), picture = image(gl, 64, 64);
        drawInto(gl, picture, 64, 64);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, storage(gl, gl.DEPTH24_STENCIL8, 64, 64));
        gl.clear(gl.COLOR_BUFFER_BIT);
        depthAndStencil(gl);
        toWindow();
        show(picture);
    },
}, {
    name: "glClearBuffer of single buffers",
    draw(gl) {
        const { show, toWindow } = start(gl), { pictures } = targets(gl, [0, 1, 3], [gl.RGBA8, gl.RG8, gl.RGBA8]);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, storage(gl, gl.DEPTH24_STENCIL8, 32, 32));
        gl.clearBufferfv(gl.COLOR, 0, [0.5, 0.25, 0.75, 0.5]);
        gl.clearBufferfv(gl.COLOR, 1, [2, 0.5, 1, 0.25]);
        // No buffer is there.
        gl.clearBufferfv(gl.COLOR, 2, [1, 1, 1, 1]);
        gl.clearBufferfv(gl.COLOR, 3, [0, 0.5, -1, 0.75]);
        gl.clearBufferfi(gl.DEPTH_STENCIL, 0, 0.75, 3);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(4, 6, 20, 10);
        gl.clearBufferfv(gl.DEPTH, 0, [0.25]);
        gl.scissor(12, 2, 15, 25);
        gl.clearBufferiv(gl.STENCIL, 0, [7]);
        gl.colorMask(true, false, false, true);
        gl.clearBufferfv(gl.COLOR, 3, [1, 1, 1, 1]);
        gl.disable(gl.SCISSOR_TEST);
        gl.clearBufferfv(gl.COLOR, 0, [0.25, 1, 1, 1]);
        gl.colorMask(true, true, true, true);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
        reveal(gl, [3, 7]);
        toWindow();
        gl.clearBufferfv(gl.COLOR, 0, [0.75, 0.5, 0.25, 1]);
        pictures.forEach((picture, i) => show(picture, QUARTERS[i]));
    },
}, {
    name: "glClear of images with four samples, with masks and a scissor box",
    draw(gl) {
        const { show, toWindow } = start(gl), picture = image(gl, 32, 32), slanted = painter(gl, SLANTED, FLAT), object = sampled(gl, 32, 32);
        gl.clearColor(0.5, 0.25, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.enable(gl.DEPTH_TEST);
        slanted([0.6, 0.3, 0.25, 0], shade(gl, 1, 0.5, 0, 1));
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(8, 5, 17, 20);
        gl.colorMask(false, true, true, true);
        gl.clearColor(0, 0, 1, 0.5);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.disable(gl.SCISSOR_TEST);
        gl.colorMask(true, true, true, true);
        // Behind the first one, except where its depth is gone.
        slanted([0.4, -0.4, 0.5, 0], shade(gl, 1, 1, 0.5, 1));
        gl.disable(gl.DEPTH_TEST);
        const into = drawInto(gl, picture, 32, 32);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, object);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, into);
        gl.blitFramebuffer(0, 0, 32, 32, 0, 0, 32, 32, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        toWindow();
        show(picture);
    },
}];

const MASKS: readonly Switches[] = [[true, true, true, true], [true, false, true, false], [false, false, false, false], [false, true, false, true]];
/** WebGL2 has one mask for all outputs without an extension. */
const eachOutput: Scene = {
    name: "glClear with a colour mask for each output",
    draw(gl) {
        const { show, toWindow } = start(gl);
        const pictures = oneByOne(gl, 4, i => {
            gl.clearColor(0.5, 0.25, 0.75, 0.5);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.colorMask(...MASKS[i]);
            gl.clearColor(0.25, 0.75, 0.125, 1);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(5, 9, 17, 12);
            gl.clearColor(1, 1, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.disable(gl.SCISSOR_TEST);
            gl.colorMask(true, true, true, true);
        });
        toWindow();
        pictures.forEach((picture, i) => show(picture, QUARTERS[i]));
    },
    guest({ gl, call }) {
        const { show, toWindow } = start(gl), { pictures } = targets(gl, [0, 1, 2, 3]);
        gl.clearColor(0.5, 0.25, 0.75, 0.5);
        gl.clear(gl.COLOR_BUFFER_BIT);
        MASKS.forEach((mask, i) => call("glColorMaski", i, ...mask.map(Number)));
        gl.clearColor(0.25, 0.75, 0.125, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(5, 9, 17, 12);
        gl.clearColor(1, 1, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.disable(gl.SCISSOR_TEST);
        gl.colorMask(true, true, true, true);
        toWindow();
        pictures.forEach((picture, i) => show(picture, QUARTERS[i]));
    },
};

export const CLEARS: readonly Scene[] = [...SCENES, ...SCENES.map(inBatches), eachOutput];
