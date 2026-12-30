/**
 * Occlusion queries. WebGL2 only tells whether a sample passed, so every scene knows how many there are; the picture,
 * which WebGL2 draws without queries, shows that counting changes nothing.
 */

import { sampled } from "./blits";
import { outputs, QUARTERS, targets } from "./draw-buffers";
import { drawInto, image, painter, start, storage, TILTED, type Four } from "./framebuffers";
import { SIZE, type Guest, type SceneGL } from "./guest-gl";
import { FLAT, type Scene } from "./scenes";

const SAMPLES_PASSED = 0x8914, RESULT = 0x8866, RESULT_AVAILABLE = 0x8867, CURRENT_QUERY = 0x8865, COUNTER_BITS = 0x8864;
const QUADS = 7, COMPILE = 0x1300, POLYGON_STIPPLE = 0x0B42;
const word = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

/** Draws inside a query, which has to count `want` samples. */
type Count = (want: number, draw: () => void) => void;

/** Queries of our side, and what each of them has to count. */
function queries({ call, later, store, words }: Guest) {
    const wants: number[] = [];
    return {
        count: ((want, draw) => {
            wants.push(want);
            call("glBeginQuery", SAMPLES_PASSED, wants.length);
            draw();
            call("glEndQuery", SAMPLES_PASSED);
        }) as Count,
        async check(): Promise<void> {
            const at = store(new Uint32Array(wants.length));
            // The last one first, so that the others need no wait.
            for (let i = wants.length - 1; i >= 0; i--) await later("glGetQueryObjectuiv", i + 1, RESULT, at + i * 4);
            const wrong = [...words(at, wants.length)].flatMap((got, i) => got === wants[i] ? [] : [`query ${i + 1} counts ${got}, want ${wants[i]}`]);
            if (wrong.length) throw new Error(wrong.slice(0, 5).join("; "));
        },
    };
}

const counted = (name: string, story: (gl: SceneGL, count: Count) => void, more: Partial<Scene> = {}): Scene => ({
    name, ...more,
    draw: gl => story(gl, (_, draw) => draw()),
    async guest(guest) {
        const { count, check } = queries(guest);
        story(guest.gl, count);
        await check();
    },
});

/** A rectangle of pixels of the window as `place`. */
const pixels = (x0: number, y0: number, x1: number, y1: number): Four => [(x1 - x0) / SIZE, (y1 - y0) / SIZE, (x0 + x1) / SIZE - 1, (y0 + y1) / SIZE - 1];
const DEEP = "in vec2 position; uniform vec4 place; uniform float depth; void main() { gl_Position = vec4(position * place.xy + place.zw, depth, 1.0); }";
const HOLES = "uniform vec4 shade; out vec4 result; void main() { if (mod(floor(gl_FragCoord.x), 2.0) == 0.0) discard; result = shade; }";

function rectangles(gl: SceneGL) {
    const { show, toWindow } = start(gl), flat = painter(gl, DEEP, FLAT), holes = painter(gl, DEEP, HOLES);
    let shade = 0;
    const fill = (paint: typeof flat) => (place: Four, depth = 0): void => {
        shade = (shade + 5) % 16;
        paint(place, program => {
            gl.uniform4f(gl.getUniformLocation(program, "shade"), shade / 16, 1 - shade / 16, (shade & 3) / 4, 1);
            gl.uniform1f(gl.getUniformLocation(program, "depth"), depth);
        });
    };
    return { rect: fill(flat), perforated: fill(holes), show, toWindow };
}

const TESTS = (gl: SceneGL, count: Count): void => {
    const { rect, perforated } = rectangles(gl);
    gl.enable(gl.DEPTH_TEST);
    count(256, () => rect(pixels(0, 0, 16, 16)));
    count(128, () => rect(pixels(8, 0, 24, 16), 0.5));
    rect(pixels(0, 0, 4, 4), -0.75);
    count(256 - 16, () => rect(pixels(0, 0, 16, 16), -0.5));
    gl.disable(gl.DEPTH_TEST);
    count(3 * 64, () => { for (let i = 0; i < 3; i++) rect(pixels(32, 0, 40, 8)); });
    count(32, () => perforated(pixels(40, 0, 48, 8)));
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(48, 0, 4, 64);
    count(32, () => rect(pixels(40, 8, 64, 16)));
    gl.disable(gl.SCISSOR_TEST);
    gl.enable(gl.STENCIL_TEST);
    gl.stencilFunc(gl.ALWAYS, 1, 255);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
    rect(pixels(0, 32, 16, 48));
    gl.stencilFunc(gl.EQUAL, 1, 255);
    count(64, () => rect(pixels(8, 40, 24, 56)));
    gl.disable(gl.STENCIL_TEST);
    count(0, () => {});
    gl.enable(gl.DEPTH_TEST);
    count(0, () => rect(pixels(0, 0, 4, 4), 0.25));
    // What a program does with the box around an object.
    gl.colorMask(false, false, false, false);
    gl.depthMask(false);
    count(4096 - 16 - 240 - 128, () => rect([1, 1, 0, 0], 0.75));
    gl.colorMask(true, true, true, true);
    gl.depthMask(true);
    gl.disable(gl.DEPTH_TEST);
    count(32 * 16, () => {
        gl.viewport(32, 32, 32, 32);
        rect([1, 0.5, 0, 0]);
        gl.viewport(0, 0, SIZE, SIZE);
    });
};

const SCENES: readonly Scene[] = [
    counted("samples that pass every test", TESTS),
    counted("samples that pass every test, in an image", TESTS, { intoImage: true }),
    counted("hundreds of queries in a row", (gl, count) => {
        const { rect } = rectangles(gl);
        for (let i = 0; i < 300; i++) {
            const [x, y, width, height] = [(i * 13) % 56, (i * 29) % 56, i % 7, i % 5 + 1], place = pixels(x, y, x + width, y + height);
            count(width * height, () => rect(place));
            if (i % 10 === 0) rect(pixels(y, x, y + 3, x + 3));
            if (i % 16 === 0) gl.viewport(0, 0, SIZE, SIZE);
            if (i === 150) count(40 * 12, () => { for (let k = 0; k < 40; k++) rect(pixels(k, 60, k + 4, 63)); });
        }
    }),
    counted("a query over clears, images and batches", (gl, count) => {
        const { rect, show, toWindow } = rectangles(gl), picture = image(gl, 32, 32), object = drawInto(gl, picture, 32, 32);
        gl.clearColor(0.5, 0.25, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        toWindow();
        count(256 + 256 + 64 + 1024 + 1024 + 256, () => {
            rect(pixels(0, 0, 16, 16));
            gl.clear(gl.DEPTH_BUFFER_BIT);
            rect(pixels(16, 0, 32, 16));
            // Of a part, which is a draw of the renderer.
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(20, 4, 4, 4);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.disable(gl.SCISSOR_TEST);
            rect(pixels(32, 0, 40, 8));
            gl.bindFramebuffer(gl.FRAMEBUFFER, object);
            gl.viewport(0, 0, 32, 32);
            rect([1, 1, 0, 0]);
            gl.submit();
            toWindow();
            rect(pixels(32, 32, 64, 64));
            gl.submit();
            gl.submit();
            rect(pixels(48, 0, 64, 16));
        });
        count(16 * 16, () => { gl.submit(); show(picture, pixels(0, 32, 16, 48)); gl.submit(); });
        show(picture, pixels(24, 24, 56, 56));
    }),
    counted("every sample of a pixel", (gl, count) => {
        const { rect, show, toWindow } = rectangles(gl), picture = image(gl, 32, 32), resolved = drawInto(gl, picture, 32, 32), object = sampled(gl, 32, 32);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        gl.enable(gl.DEPTH_TEST);
        count(4 * 256, () => rect([0.5, 0.5, -0.5, -0.5]));
        count(4 * 128, () => rect([0.5, 0.5, 0, -0.5], 0.5));
        gl.disable(gl.DEPTH_TEST);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, object);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, resolved);
        count(64, () => {
            gl.blitFramebuffer(0, 0, 32, 32, 0, 0, 32, 32, gl.COLOR_BUFFER_BIT, gl.NEAREST);
            toWindow();
            rect(pixels(40, 40, 48, 48));
        });
        show(picture, pixels(0, 0, 32, 32));
    }),
    counted("images without colours, and as many as there can be", (gl, count) => {
        const { rect, show, toWindow } = rectangles(gl), four = painter(gl, TILTED, outputs(0, 1, 2, 3));
        const depth = drawInto(gl, null, 32, 32);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, storage(gl, gl.DEPTH_COMPONENT24, 32, 32));
        gl.drawNothing();
        gl.clear(gl.DEPTH_BUFFER_BIT);
        gl.enable(gl.DEPTH_TEST);
        count(512, () => rect([1, 0.5, 0, 0.5]));
        count(512, () => rect([1, 1, 0, 0], 0.5));
        gl.disable(gl.DEPTH_TEST);
        const { pictures } = targets(gl, [0, 1, 2, 3]);
        gl.clear(gl.COLOR_BUFFER_BIT);
        count(1024, () => four([0, 0, 0, 0]));
        // Outputs without a place, where the counters lie.
        gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
        count(1024, () => four([0, 0, 0, 0]));
        gl.deleteFramebuffer(depth);
        toWindow();
        count(4096, () => four([0, 0, 0, 0]));
        pictures.forEach((picture, i) => show(picture, QUARTERS[i]));
    }),
];

const RED: Four = [1, 0, 0, 1], GREEN: Four = [0, 1, 0, 1];
/** Every second column of the pattern is empty. */
const fixed: Scene = {
    name: "queries around fixed functions, stippled polygons and calls of a list",
    draw(gl) {
        const { shape } = start(gl);
        for (let x = 0; x < 16; x += 2) shape(RED, pixels(x, 0, x + 1, 16));
        shape(GREEN, pixels(16, 0, 32, 16));
        shape(RED, pixels(32, 0, 48, 16));
    },
    async guest(guest) {
        const { gl, call, store, words } = guest, { count, check } = queries(guest);
        start(gl);
        const quad = (color: Four, [w, h, x, y]: Four): void => {
            call("glColor4f", ...color.map(word));
            call("glBegin", QUADS);
            for (const [i, k] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) call("glVertex2f", word(x + i * w), word(y + k * h));
            call("glEnd");
        };
        gl.disableVertexAttribArray(0);
        gl.useProgram(null);
        call("glPolygonStipple", store(new Uint8Array(128).fill(0xAA)));
        count(128, () => {
            call("glEnable", POLYGON_STIPPLE);
            quad(RED, pixels(0, 0, 16, 16));
            call("glDisable", POLYGON_STIPPLE);
        });
        count(256, () => quad(GREEN, pixels(16, 0, 32, 16)));
        call("glNewList", 5, COMPILE);
        count(256, () => quad(RED, pixels(32, 0, 48, 16)));
        call("glEndList");
        call("glCallList", 5);
        const at = store(new Uint32Array(3));
        call("glGetQueryiv", SAMPLES_PASSED, CURRENT_QUERY, at);
        call("glGetQueryiv", SAMPLES_PASSED, COUNTER_BITS, at + 4);
        for (let i = 0; i < 1000 && !words(at + 8, 1)[0]; i++) {
            await guest.later("glGetQueryObjectiv", 3, RESULT_AVAILABLE, at + 8);
            await new Promise(resolve => setTimeout(resolve, 1));
        }
        if (words(at, 3).join() !== "0,32,1") throw new Error(`no query, 32 bits and an answer: ${words(at, 3).join()}`);
        await check();
    },
};

export const OCCLUSION_QUERIES: readonly Scene[] = [...SCENES, fixed];
