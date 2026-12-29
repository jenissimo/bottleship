/** Programs with several colours, and where glDrawBuffers sends them. */

import { complete, drawInto, image, inBatches, painter, start, storage, TILTED, type Four } from "./framebuffers";
import type { Guest, SceneGL } from "./guest-gl";
import { FLAT, PLACE, type Scene } from "./scenes";

export const QUARTERS: readonly Four[] = [[0.5, 0.5, -0.5, 0.5], [0.5, 0.5, 0.5, 0.5], [0.5, 0.5, -0.5, -0.5], [0.5, 0.5, 0.5, -0.5]];
const BLEND = 0x0BE2, VERTEX_PROGRAM = 0x8620, FRAGMENT_PROGRAM = 0x8804, ASCII = 0x8875;

const colorsOf = (count: number): string => Array.from({ length: count }, (_, i) =>
    `vec4(fract(gl_FragCoord.x / ${8 + i * 4}.0), fract(gl_FragCoord.y / ${16 - i}.0), ${i}.0 / ${count}.0, ${count - i}.0 / ${count + 1}.0)`).join(", ");
/** A colour of its own for each of the outputs at `locations`. */
export const outputs = (...locations: number[]): string =>
    `${locations.map(at => `layout(location = ${at}) out vec4 o${at};`).join(" ")} void main() { vec4 colors[4] = vec4[4](${colorsOf(4)}); ${locations.map(at => `o${at} = colors[${at}];`).join(" ")} }`;
/** The colour of one of those outputs. */
const ONE = `uniform int which; out vec4 result; void main() { vec4 colors[4] = vec4[4](${colorsOf(4)}); result = colors[which]; }`;

/** A bound object with an image at each of its colour attachments that `points` names, all of them written to. */
export function targets(gl: SceneGL, points: readonly number[], formats: readonly number[] = []): { pictures: WebGLTexture[]; object: WebGLFramebuffer } {
    const pictures = points.map((_, i) => image(gl, 32, 32, formats[i])), list = Array.from({ length: Math.max(...points) + 1 }, (_, i) => points.includes(i) ? gl.COLOR_ATTACHMENT0 + i : gl.NONE);
    const object = drawInto(gl, null, 32, 32);
    points.forEach((point, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + point, gl.TEXTURE_2D, pictures[i], 0));
    gl.drawBuffers(list);
    complete(gl);
    return { pictures, object };
}
/** The reference of a scene whose draws write the same to every image: one after the other. */
export function oneByOne(gl: SceneGL, count: number, draw: (output: number) => void): WebGLTexture[] {
    return Array.from({ length: count }, (_, i) => {
        const { pictures: [picture] } = targets(gl, [0]);
        draw(i);
        return picture;
    });
}

const SCENES: readonly Scene[] = [{
    name: "several colours at once, with a gap and with some that go nowhere",
    draw(gl) {
        const { shape, show, toWindow } = start(gl), three = painter(gl, PLACE, outputs(0, 1, 3)), { pictures } = targets(gl, [0, 1, 3]);
        const [first, second, fourth] = [0, 1, 3].map(i => gl.COLOR_ATTACHMENT0 + i), { NONE, COLOR_BUFFER_BIT } = gl;
        gl.clearColor(0.5, 0.25, 0, 0.5);
        gl.clear(COLOR_BUFFER_BIT);
        three([0.75, 0.5, 0.125, 0.25]);
        gl.drawBuffers([first, NONE, NONE, fourth]);
        three([0.25, 0.5, -0.5, -0.5]);
        gl.drawBuffers([NONE, second]);
        gl.clearColor(0, 0, 1, 1);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(2, 20, 9, 7);
        gl.clear(COLOR_BUFFER_BIT);
        gl.disable(gl.SCISSOR_TEST);
        three([0.25, 0.25, 0.5, -0.75]);
        gl.drawBuffers([first]);
        shape([1, 0, 1, 1], [0.125, 0.125, -0.25, 0.5]);
        gl.drawBuffers([NONE]);
        three([1, 1, 0, 0]);
        toWindow();
        pictures.forEach((picture, i) => show(picture, QUARTERS[i]));
    },
}, {
    name: "as many colours as there can be",
    draw(gl) {
        const { show, toWindow } = start(gl), points = [0, 1, 2, 3, 4, 5, 6, 7];
        const all = painter(gl, PLACE, `out vec4 results[8]; void main() { ${points.map(i => `results[${i}] = vec4(${(i / 8).toFixed(3)}, fract(gl_FragCoord.xy / ${i + 5}.0), 1.0);`).join(" ")} }`);
        const { pictures } = targets(gl, points);
        gl.clear(gl.COLOR_BUFFER_BIT);
        all([0.75, 0.75, 0.25, 0]);
        toWindow();
        pictures.forEach((picture, i) => show(picture, [0.25, 0.5, (i & 3) * 0.5 - 0.75, i < 4 ? 0.5 : -0.5]));
    },
}, {
    name: "several images with other components each, blending and one depth buffer",
    draw(gl) {
        const { show, toWindow } = start(gl), four = painter(gl, TILTED, outputs(0, 1, 2, 3)), { pictures } = targets(gl, [0, 1, 2, 3], [gl.RGB8, gl.RGBA8, gl.R8, gl.RG8]);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, storage(gl, gl.DEPTH_COMPONENT24, 32, 32));
        gl.clearColor(0.5, 0.75, 0.25, 0.375);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.enable(gl.DEPTH_TEST);
        four([0.6, 0.1, 0.03, 0]);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.DST_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        four([-0.5, 0.3, 0.01, 0]);
        gl.colorMask(false, true, true, false);
        gl.blendFunc(gl.ONE, gl.ONE);
        four([0.1, -0.6, -0.04, 0]);
        gl.colorMask(true, true, true, true);
        gl.disable(gl.BLEND);
        gl.disable(gl.DEPTH_TEST);
        toWindow();
        pictures.forEach((picture, i) => show(picture, QUARTERS[i]));
    },
}, {
    name: "copies out of one of several images, and into some of them",
    draw(gl) {
        const { show, toWindow } = start(gl), four = painter(gl, PLACE, outputs(0, 1, 2, 3)), into = targets(gl, [0, 2]);
        gl.clear(gl.COLOR_BUFFER_BIT);
        targets(gl, [0, 1, 2, 3]);
        gl.clear(gl.COLOR_BUFFER_BIT);
        four([0.75, 0.875, 0, 0]);
        const copy = image(gl, 32, 32);
        gl.readBuffer(gl.COLOR_ATTACHMENT0 + 3);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, 32, 32);
        gl.readBuffer(gl.COLOR_ATTACHMENT1);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, into.object);
        gl.blitFramebuffer(2, 1, 28, 25, 30, 3, 4, 27, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        toWindow();
        [...into.pictures, copy].forEach((picture, i) => show(picture, QUARTERS[i]));
    },
}];

/** Both sides draw with these colours; the state of an output is what differs. */
const eachOutput: Scene = {
    name: "colour masks and blending of each output",
    draw(gl) {
        const { show, toWindow } = start(gl), one = painter(gl, PLACE, ONE), masks = [[1, 1, 1, 1], [1, 0, 1, 0], [0, 1, 0, 1], [1, 1, 1, 1]], blended = [false, true, true, false];
        const pictures = oneByOne(gl, 4, i => {
            const draw = (place: Four): void => one(place, program => gl.uniform1i(gl.getUniformLocation(program, "which"), i));
            gl.clearColor(0.5, 0.25, 0.75, 0.5);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA);
            gl.colorMask(...masks[i].map(Boolean) as [boolean, boolean, boolean, boolean]);
            if (blended[i]) gl.enable(gl.BLEND);
            draw([0.75, 0.5, 0.125, 0.25]);
            gl.enable(gl.BLEND);
            draw([0.25, 0.5, -0.5, -0.5]);
            gl.disable(gl.BLEND);
            gl.colorMask(true, true, true, true);
            draw([0.25, 0.125, 0.5, -0.75]);
        });
        toWindow();
        pictures.forEach((picture, i) => show(picture, QUARTERS[i]));
    },
    guest({ gl, call }) {
        const { show, toWindow } = start(gl), four = painter(gl, PLACE, outputs(0, 1, 2, 3)), { pictures } = targets(gl, [0, 1, 2, 3]);
        gl.clearColor(0.5, 0.25, 0.75, 0.5);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA);
        call("glColorMaski", 1, 1, 0, 1, 0);
        call("glColorMaski", 2, 0, 1, 0, 1);
        gl.enable(gl.BLEND);
        call("glDisablei", BLEND, 0);
        call("glDisablei", BLEND, 3);
        four([0.75, 0.5, 0.125, 0.25]);
        call("glEnablei", BLEND, 0);
        call("glEnablei", BLEND, 3);
        four([0.25, 0.5, -0.5, -0.5]);
        gl.disable(gl.BLEND);
        gl.colorMask(true, true, true, true);
        four([0.25, 0.125, 0.5, -0.75]);
        toWindow();
        pictures.forEach((picture, i) => show(picture, QUARTERS[i]));
    },
};

const TINT: Four = [1, 0.5, 0.25, 0.75];
function assembled({ call, store }: Guest, target: number, name: number, text: string): void {
    call("glBindProgramARB", target, name);
    call("glProgramStringARB", target, ASCII, text.length, store(new TextEncoder().encode(text)));
    call("glEnable", target);
}
/** The conventional pipeline and gl_FragColor write to every buffer; so does an assembly program without the option. */
const everyBuffer: Scene = {
    name: "one colour for every buffer: gl_FragColor, the fixed functions, assembly programs and pixels",
    draw(gl) {
        const { shape, show, toWindow } = start(gl), one = painter(gl, PLACE, ONE);
        const pictures = oneByOne(gl, 3, i => {
            gl.clear(gl.COLOR_BUFFER_BIT);
            shape(TINT, [0.25, 0.25, -0.75, 0.75]);
            shape([0, 1, 0, 1], [0.25, 0.25, 0, 0.75]);
            shape([0, 0, 1, 1], [0.25, 0.25, 0.75, 0.75]);
            one([0.25, 0.25, 0.75, 0], program => gl.uniform1i(gl.getUniformLocation(program, "which"), 3));
            shape([i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0, 1], [0.25, 0.25, -0.75, 0]);
            shape([1, 1, 0, 1], [0.25, 0.25, 0, 0]);
        });
        toWindow();
        pictures.forEach((picture, i) => show(picture, QUARTERS[i]));
    },
    guest(guest) {
        const { gl, call, store } = guest, { show, toWindow } = start(gl), { pictures } = targets(gl, [0, 1, 2]);
        const flat = painter(gl, PLACE, "uniform vec4 shade; void main() { gl_FragColor = shade; }"), pattern = painter(gl, PLACE, `void main() { vec4 colors[4] = vec4[4](${colorsOf(4)}); gl_FragColor = colors[3]; }`);
        const legacy = gl as unknown as { vertex2f(x: number, y: number): void; color4f(...values: Four): void };
        const square = (x: number, y: number): void => {
            gl.useProgram(null);
            call("glBegin", 7);
            for (const [w, h] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) legacy.vertex2f(x + w / 4, y + h / 4);
            call("glEnd");
        };
        gl.clear(gl.COLOR_BUFFER_BIT);
        flat([0.25, 0.25, -0.75, 0.75], program => gl.uniform4f(gl.getUniformLocation(program, "shade"), ...TINT));
        legacy.color4f(0, 1, 0, 1);
        square(0, 0.75);
        assembled(guest, VERTEX_PROGRAM, 1, "!!ARBvp1.0\nMOV result.position, vertex.position;\nEND");
        assembled(guest, FRAGMENT_PROGRAM, 2, "!!ARBfp1.0\nMOV result.color, { 0, 0, 1, 1 };\nEND");
        square(0.75, 0.75);
        assembled(guest, FRAGMENT_PROGRAM, 3, "!!ARBfp1.0\nOPTION ARB_draw_buffers;\nMOV result.color[0], { 1, 0, 0, 1 };\nMOV result.color[1], { 0, 1, 0, 1 };\nMOV result.color[2], { 0, 0, 1, 1 };\nEND");
        square(-0.75, 0);
        for (const target of [VERTEX_PROGRAM, FRAGMENT_PROGRAM]) gl.disable(target);
        pattern([0.25, 0.25, 0.75, 0]);
        gl.useProgram(null);
        call("glRasterPos2i", 0, 0);
        // Four pixels to the left and down.
        call("glBitmap", 0, 0, 0, 0, 0xC0800000, 0xC0800000, 0);
        call("glDrawPixels", 8, 8, gl.RGBA, gl.UNSIGNED_BYTE, store(Uint8Array.from({ length: 8 * 8 * 4 }, (_, i) => (i & 3) === 2 ? 0 : 255)));
        toWindow();
        pictures.forEach((picture, i) => show(picture, QUARTERS[i]));
    },
};
/** Only the window has GL_BACK. */
const withoutColors: Scene = {
    name: "the window without a draw buffer keeps its colours, and takes the first of several",
    draw(gl) {
        const { shape } = start(gl), three = painter(gl, PLACE, outputs(0, 1, 3)), near = painter(gl, TILTED, FLAT);
        gl.enable(gl.DEPTH_TEST);
        gl.drawBuffers([gl.NONE]);
        near([0.6, 0, 0, 0], program => gl.uniform4f(gl.getUniformLocation(program, "shade"), 1, 1, 1, 1));
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawBuffers([gl.BACK]);
        shape([1, 0.5, 0, 1], [0.75, 0.75, 0, 0]);
        gl.disable(gl.DEPTH_TEST);
        three([0.25, 0.25, 0.75, 0.75]);
    },
};

export const DRAW_BUFFERS: readonly Scene[] = [...SCENES, ...SCENES.map(inBatches), eachOutput, everyBuffer, withoutColors];
