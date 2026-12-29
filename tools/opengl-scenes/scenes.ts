/**
 * Pictures that need the whole way from a GL call to the pixel. `draw` runs on WebGL2 and on ours;
 * with `guest` the two sides make the same picture by different calls. Edges lie between pixel
 * centres, so that no rule about ties decides anything.
 */

import type { Guest, SceneGL } from "./guest-gl";

export interface Scene {
    readonly name: string;
    draw(gl: SceneGL): void;
    /** The context of our side, one of version 3.2 if it is left out. */
    readonly context?: "plain" | "plain with programs";
    /** Our side of the scene, for what WebGL2 does not have. */
    guest?(guest: Guest): void | Promise<void>;
    /** Largest difference of a colour value, 0 to 255. */
    readonly tolerance?: number;
    /** The picture depends on the resolution, so that twice as many pixels show something else. */
    readonly oneScale?: boolean;
    /** Has S3TC images, so our side runs without GPU formats for them as well. */
    readonly blocks?: boolean;
    /** Frames that the renderer could not draw as a whole. */
    readonly lost?: number;
    /** Our side draws into the image of a frame buffer object, which takes the place of the window. */
    readonly intoImage?: boolean;
}

export const POSITION = { position: 0 };
const COLORED = { position: 0, color: 1 };
const PASS_COLOR = "in vec2 position; in vec4 color; out vec4 tint; void main() { gl_Position = vec4(position, 0.0, 1.0); tint = color; }";
const SHOW_COLOR = "in vec4 tint; out vec4 result; void main() { result = tint; }";
export const PLACE = "in vec2 position; uniform vec4 place; void main() { gl_Position = vec4(position * place.xy + place.zw, 0.0, 1.0); }";
export const FLAT = "uniform vec4 shade; out vec4 result; void main() { result = shade; }";

/** Both triangles of a rectangle, counterclockwise. */
const rectangle = (x0: number, y0: number, x1: number, y1: number): number[] => [x0, y0, x1, y0, x1, y1, x0, y0, x1, y1, x0, y1];
export const FULL = rectangle(-1, -1, 1, 1);
export const floats = (...values: number[]): Float32Array => Float32Array.from(values);

export function clear(gl: SceneGL, r = 0.125, g = 0.25, b = 0.375, a = 1): void {
    gl.clearColor(r, g, b, a);
    gl.clearDepth(1);
    gl.clearStencil(0);
    gl.viewport(0, 0, 64, 64);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
}

export function buffer(gl: SceneGL, data: ArrayBufferView | number, target: number = gl.ARRAY_BUFFER): WebGLBuffer {
    const name = gl.createBuffer()!;
    gl.bindBuffer(target, name);
    gl.bufferData(target, data as Float32Array, gl.STATIC_DRAW);
    return name;
}

/** Positions in a buffer at attribute 0. */
function positions(gl: SceneGL, values: readonly number[]): void {
    buffer(gl, Float32Array.from(values));
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
}

/** A program that draws one shade over a scaled and moved shape, and a function that sets both. */
function shapes(gl: SceneGL): (shade: readonly number[], place?: readonly number[]) => void {
    const program = gl.program(PLACE, FLAT, POSITION);
    gl.useProgram(program);
    const shadeAt = gl.getUniformLocation(program, "shade"), placeAt = gl.getUniformLocation(program, "place");
    return ([r, g, b, a], [w, h, x, y] = [1, 1, 0, 0]) => {
        gl.uniform4f(shadeAt, r, g, b, a);
        gl.uniform4f(placeAt, w, h, x, y);
    };
}

/** A texture of `size` squared texels without levels. */
export function texture(gl: SceneGL, size: number, texel: (x: number, y: number) => number[], filter: number, wrap: number): WebGLTexture {
    const name = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, name);
    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) data.set(texel(x, y), (y * size + x) * 4);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    return name;
}

const TEXTURED = "in vec2 position; out vec2 at; void main() { gl_Position = vec4(position, 0.0, 1.0); at = position * 1.5; }";
const TWO_TEXTURES = "in vec2 at; uniform sampler2D first; uniform sampler2D second; out vec4 result;"
    + " void main() { result = at.x < 0.0 ? texture(first, at) : texture(second, at.yx); }";

const GL_QUADS = 7, GL_QUAD_STRIP = 8, GL_POLYGON = 9, GL_DOUBLE = 0x140A, GL_ALPHA_TEST = 0xBC0, GL_BGRA = 0x80E1;

/** Interleaved position and colour of an octagon, its centre first. */
function octagon(): { data: ArrayBuffer; indices: number[] } {
    const data = new ArrayBuffer(9 * 12), view = new DataView(data);
    for (let i = 0; i < 9; i++) {
        const angle = i * Math.PI / 4 + 0.13;
        view.setFloat32(i * 12, i ? Math.cos(angle) * 0.83 : 0.02, true);
        view.setFloat32(i * 12 + 4, i ? Math.sin(angle) * 0.83 : 0.03, true);
        [i * 30, 255 - i * 25, i & 1 ? 200 : 60, 255].forEach((value, k) => view.setUint8(i * 12 + 8 + k, value));
    }
    return { data, indices: Array.from({ length: 8 }, (_, i) => [0, i + 1, (i + 1) % 8 + 1]).flat() };
}

function drawOctagon(gl: SceneGL, indices: Uint8Array | Uint16Array | Uint32Array, type: number, at = 0): void {
    const { data } = octagon();
    clear(gl);
    gl.useProgram(gl.program(PASS_COLOR, SHOW_COLOR, COLORED));
    buffer(gl, new Uint8Array(data));
    gl.enableVertexAttribArray(0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 12, 0);
    gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, 12, 8);
    buffer(gl, indices, gl.ELEMENT_ARRAY_BUFFER);
    gl.drawElements(gl.TRIANGLES, indices.length - at, type, at * indices.BYTES_PER_ELEMENT);
}

/** Volumes counted in the stencil buffer and a depth-only draw, both without a fragment shader; `state` is what may be on besides. */
function depthAndStencilOnly(gl: SceneGL, state: () => void): void {
    clear(gl);
    const plane = "in vec2 position; uniform vec4 plane; void main() { gl_Position = vec4(position, dot(plane.xyz, vec3(position, 1.0)), 1.0); }";
    const shaded = gl.program(plane, FLAT, POSITION), silent = gl.program(plane, null, POSITION);
    const use = (program: WebGLProgram, a: number, b: number, c: number): void => {
        gl.useProgram(program);
        gl.uniform4f(gl.getUniformLocation(program, "plane"), a, b, c, 0);
    };
    const shade = (r: number, g: number, b: number): void => gl.uniform4f(gl.getUniformLocation(shaded, "shade"), r, g, b, 1);
    positions(gl, [...FULL, ...rectangle(-0.8, -0.7, 0.3, 0.6), ...rectangle(-0.2, -0.4, 0.9, 0.8)]);
    gl.enable(gl.DEPTH_TEST);
    use(shaded, 0.707, 0.113, 0.017);
    shade(0.2, 0.4, 0.6);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    gl.enable(gl.STENCIL_TEST);
    gl.colorMask(false, false, false, false);
    gl.depthMask(false);
    gl.stencilFunc(gl.ALWAYS, 0, 0xFF);
    gl.stencilOp(gl.KEEP, gl.INCR_WRAP, gl.KEEP);
    use(silent, -0.571, 0.203, 0.031);
    gl.drawArrays(gl.TRIANGLES, 6, 12);
    gl.disable(gl.STENCIL_TEST);
    gl.depthMask(true);
    state();
    use(silent, 0.1, -0.3, -0.45);
    gl.drawArrays(gl.TRIANGLES, 12, 6);

    gl.colorMask(true, true, true, true);
    gl.disable(gl.BLEND);
    gl.depthMask(false);
    use(shaded, 0.311, 0.207, 0.137);
    shade(0.9, 0.8, 0.1);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.STENCIL_TEST);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    [[1, 0.7, 0, 0], [2, 0, 0.7, 0]].forEach(([count, r, g, b]) => {
        gl.stencilFunc(gl.EQUAL, count, 0xFF);
        shade(r, g, b);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
    });
}

export const SCENES: readonly Scene[] = [
    { name: "interleaved buffer, 16-bit indices", draw: gl => drawOctagon(gl, Uint16Array.from(octagon().indices), gl.UNSIGNED_SHORT) },
    { name: "8-bit indices from the middle of their buffer", draw: gl => drawOctagon(gl, Uint8Array.from(octagon().indices), gl.UNSIGNED_BYTE, 3) },
    { name: "32-bit indices", draw: gl => drawOctagon(gl, Uint32Array.from(octagon().indices), gl.UNSIGNED_INT, 6) },
    {
        name: "strip, fan and loop",
        draw(gl) {
            clear(gl);
            const set = shapes(gl);
            positions(gl, [-0.9, -0.77, -0.9, 0.1, -0.31, -0.8, -0.28, 0.2, 0.3, -0.83, 0.33, 0.12]);
            set([1, 0.5, 0, 1]);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 6);
            positions(gl, [0, 0.3, 0.9, 0.33, 0.71, 0.9, 0.1, 0.93, -0.6, 0.8]);
            set([0, 1, 0.5, 1]);
            gl.drawArrays(gl.TRIANGLE_FAN, 0, 5);
            // Along pixel centres.
            positions(gl, [-61, 21, -31, 21, -31, 51, -61, 51].map(v => v / 64));
            set([1, 1, 1, 1]);
            gl.drawArrays(gl.LINE_LOOP, 0, 4);
        },
    },
    {
        name: "strips and fans with indices",
        draw(gl) {
            clear(gl);
            const set = shapes(gl);
            positions(gl, [-0.9, -0.77, -0.9, 0.1, -0.31, -0.8, -0.28, 0.2, 0.3, -0.83, 0.33, 0.12, 0.9, 0.4]);
            buffer(gl, Uint16Array.of(5, 4, 3, 2, 1, 0, 6, 5, 3, 1), gl.ELEMENT_ARRAY_BUFFER);
            set([1, 0.5, 0, 1]);
            gl.drawElements(gl.TRIANGLE_STRIP, 4, gl.UNSIGNED_SHORT, 4);
            set([0.2, 0.5, 1, 1]);
            gl.drawElements(gl.TRIANGLE_FAN, 4, gl.UNSIGNED_SHORT, 12);
        },
    },
    {
        name: "quads and polygons",
        draw(gl) {
            clear(gl);
            const set = shapes(gl);
            positions(gl, [...rectangle(-0.9, -0.9, -0.4, -0.35), ...rectangle(-0.2, -0.9, 0.3, -0.35), ...rectangle(-0.9, 0.1, -0.4, 0.6), ...rectangle(-0.4, 0.1, 0.1, 0.6), ...rectangle(0.3, 0.2, 0.9, 0.9)]);
            set([1, 0.5, 0, 1]);
            gl.drawArrays(gl.TRIANGLES, 0, 30);
        },
        guest({ gl }) {
            clear(gl);
            const set = shapes(gl);
            const corners = (x0: number, y0: number, x1: number, y1: number): number[] => [x0, y0, x1, y0, x1, y1, x0, y1];
            positions(gl, [...corners(-0.9, -0.9, -0.4, -0.35), ...corners(-0.2, -0.9, 0.3, -0.35),
                -0.9, 0.1, -0.9, 0.6, -0.4, 0.1, -0.4, 0.6, 0.1, 0.1, 0.1, 0.6, ...corners(0.3, 0.2, 0.9, 0.9)]);
            set([1, 0.5, 0, 1]);
            gl.drawArrays(GL_QUADS, 0, 8);
            gl.drawArrays(GL_QUAD_STRIP, 8, 6);
            gl.drawArrays(GL_POLYGON, 14, 4);
        },
    },
    {
        name: "base vertex and a promised range",
        draw(gl) {
            clear(gl);
            const set = shapes(gl);
            positions(gl, [...rectangle(-0.9, -0.9, -0.1, -0.1), ...rectangle(0.1, 0.1, 0.9, 0.9)]);
            set([0.3, 1, 0.1, 1]);
            gl.drawArrays(gl.TRIANGLES, 0, 12);
        },
        guest({ gl, call }) {
            clear(gl);
            const set = shapes(gl);
            positions(gl, [7, 7, -0.9, -0.9, -0.1, -0.9, -0.1, -0.1, -0.9, -0.1, 0.1, 0.1, 0.9, 0.1, 0.9, 0.9, 0.1, 0.9]);
            buffer(gl, Uint16Array.of(0, 1, 2, 0, 2, 3), gl.ELEMENT_ARRAY_BUFFER);
            set([0.3, 1, 0.1, 1]);
            call("glDrawElementsBaseVertex", gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0, 1);
            call("glDrawRangeElementsBaseVertex", gl.TRIANGLES, 0, 3, 6, gl.UNSIGNED_SHORT, 0, 5);
        },
    },
    {
        name: "arrays and indices in client memory",
        draw(gl) {
            clear(gl);
            gl.useProgram(gl.program(PASS_COLOR, SHOW_COLOR, COLORED));
            gl.enableVertexAttribArray(0);
            gl.enableVertexAttribArray(1);
            gl.clientPointer(0, 2, gl.FLOAT, false, 0, floats(-0.9, -0.83, 0.91, -0.71, 0.13, 0.87));
            gl.clientPointer(1, 4, gl.UNSIGNED_BYTE, true, 0, Uint8Array.of(255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255));
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        },
        guest({ gl, store }) {
            clear(gl);
            gl.useProgram(gl.program(PASS_COLOR, SHOW_COLOR, COLORED));
            gl.enableVertexAttribArray(0);
            gl.enableVertexAttribArray(1);
            gl.clientPointer(0, 2, gl.FLOAT, false, 0, floats(5, 5, 5, 5, -0.9, -0.83, 0.91, -0.71, 0.13, 0.87));
            gl.clientPointer(1, 4, gl.UNSIGNED_BYTE, true, 0, Uint8Array.of(1, 1, 1, 1, 2, 2, 2, 2, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255));
            gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, store(Uint16Array.of(2, 3, 4)));
        },
    },
    {
        name: "formats that WebGPU does not have",
        draw(gl) {
            clear(gl);
            gl.useProgram(gl.program(PASS_COLOR, SHOW_COLOR, COLORED));
            gl.enableVertexAttribArray(0);
            gl.enableVertexAttribArray(1);
            // Three shorts, and three bytes in a row of three.
            buffer(gl, Int16Array.of(9, -30000, -29000, 0, 29000, -31000, 0, 3000, 30000, 0));
            gl.vertexAttribPointer(0, 2, gl.SHORT, true, 6, 2);
            buffer(gl, Uint8Array.of(255, 0, 40, 0, 255, 90, 70, 0, 255));
            gl.vertexAttribPointer(1, 3, gl.UNSIGNED_BYTE, true, 3, 0);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        },
    },
    {
        name: "doubles and colours with red and blue exchanged",
        draw(gl) {
            clear(gl);
            gl.useProgram(gl.program(PASS_COLOR, SHOW_COLOR, COLORED));
            gl.enableVertexAttribArray(0);
            gl.enableVertexAttribArray(1);
            gl.clientPointer(0, 2, gl.FLOAT, false, 0, floats(-0.9, -0.83, 0.91, -0.71, 0.13, 0.87));
            gl.clientPointer(1, 4, gl.UNSIGNED_BYTE, true, 0, Uint8Array.of(30, 20, 250, 255, 0, 255, 10, 255, 255, 0, 128, 255));
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        },
        guest({ gl }) {
            clear(gl);
            gl.useProgram(gl.program(PASS_COLOR, SHOW_COLOR, COLORED));
            gl.enableVertexAttribArray(0);
            gl.enableVertexAttribArray(1);
            buffer(gl, Float64Array.of(-0.9, -0.83, 0.91, -0.71, 0.13, 0.87));
            gl.vertexAttribPointer(0, 2, GL_DOUBLE, false, 0, 0);
            buffer(gl, Uint8Array.of(250, 20, 30, 255, 10, 255, 0, 255, 128, 0, 255, 255));
            gl.vertexAttribPointer(1, GL_BGRA, gl.UNSIGNED_BYTE, true, 0, 0);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        },
    },
    {
        name: "values without an array, integers, and missing components",
        draw(gl) {
            clear(gl);
            gl.useProgram(gl.program(
                "in vec4 position; in vec4 color; in ivec2 cell; in uvec2 mask; flat out vec4 tint;"
                + " void main() { gl_Position = position; tint = color * vec4(float(cell.x) / 100.0, float(cell.y) / -200.0, float(mask.x) / 70000.0, float(mask.y)); }",
                "flat in vec4 tint; out vec4 result; void main() { result = tint; }", { position: 0, color: 1, cell: 2, mask: 3 }));
            positions(gl, FULL);
            gl.vertexAttrib4f(1, 0.5, 0.75, 1, 1);
            gl.enableVertexAttribArray(2);
            buffer(gl, Int16Array.from({ length: 12 }, (_, i) => i & 1 ? -100 : i < 6 ? 60 : 90));
            gl.vertexAttribIPointer(2, 2, gl.SHORT, 0, 0);
            gl.vertexAttribI4ui(3, 65000, 1, 0, 0);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
        },
    },
    {
        name: "a buffer that changes between draws of one frame",
        draw(gl) {
            clear(gl);
            const set = shapes(gl);
            positions(gl, rectangle(-0.9, -0.9, -0.5, -0.5));
            set([1, 0, 0, 1]);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, Float32Array.from(rectangle(-0.2, -0.2, 0.2, 0.2)));
            set([0, 1, 0, 1]);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            gl.write(gl.ARRAY_BUFFER, 0, Float32Array.from(rectangle(0.4, 0.4, 0.9, 0.9)));
            set([0, 0, 1, 1]);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            gl.submit();
            set([1, 1, 0, 1], [0.5, 0.5, -0.8, 0.5]);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
        },
    },
    {
        name: "parts of a large buffer over several frames",
        draw(gl) {
            clear(gl);
            const set = shapes(gl);
            buffer(gl, 40000);
            gl.enableVertexAttribArray(0);
            for (let i = 0; i < 5; i++) {
                const at = i * 8000, left = -0.95 + i * 0.38;
                gl.write(gl.ARRAY_BUFFER, at, Float32Array.from(rectangle(left, -0.5, left + 0.3, 0.5)));
                gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, at);
                set([i / 4, 1 - i / 4, 0.5, 1]);
                gl.drawArrays(gl.TRIANGLES, 0, 6);
                if (i & 1) gl.submit();
            }
            set([1, 1, 1, 1], [1, 0.25, 0, 0.7]);
            for (let i = 0; i < 5; i++) {
                gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, i * 8000);
                gl.drawArrays(gl.TRIANGLES, 0, 3);
            }
        },
    },
    {
        name: "indices that change between draws",
        draw(gl) {
            clear(gl);
            const set = shapes(gl);
            positions(gl, [-0.9, -0.9, -0.1, -0.9, -0.1, -0.1, -0.9, -0.1, 0.1, 0.1, 0.9, 0.1, 0.9, 0.9]);
            buffer(gl, Uint16Array.of(0, 1, 2, 0, 2, 3), gl.ELEMENT_ARRAY_BUFFER);
            set([1, 0, 0.5, 1]);
            gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
            gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, Uint16Array.of(4, 5, 6));
            set([0, 0.5, 1, 1]);
            gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 0);
        },
    },
    {
        name: "uniforms that change between draws",
        draw(gl) {
            clear(gl);
            const program = gl.program(
                "in vec2 position; uniform mat3 turn; uniform vec2 steps[3]; uniform int which; void main() { gl_Position = vec4((turn * vec3(position, 1.0)).xy + steps[which], 0.0, 1.0); }",
                "uniform vec3 shade; uniform float alpha; out vec4 result; void main() { result = vec4(shade, alpha); }", POSITION);
            gl.useProgram(program);
            const at = (name: string) => gl.getUniformLocation(program, name);
            positions(gl, rectangle(-0.25, -0.2, 0.25, 0.2));
            gl.uniform1f(at("alpha"), 1);
            gl.uniform2fv(at("steps"), floats(-0.6, -0.6, 0, 0, 0.6, 0.55));
            for (let i = 0; i < 3; i++) {
                gl.uniformMatrix3fv(at("turn"), false, [1 - i * 0.2, i * 0.3, 0, i * -0.3, 1, 0, 0.05, 0.07, 1]);
                gl.uniform1i(at("which"), i);
                gl.uniform3f(at("shade"), i / 2, 0.5, 1 - i / 2);
                gl.drawArrays(gl.TRIANGLES, 0, 6);
            }
        },
    },
    {
        name: "ranges of uniform buffers",
        draw(gl) {
            clear(gl);
            const program = gl.program(
                "in vec2 position; layout(std140) uniform Places { vec4 place[2]; float rows[3]; }; void main() { gl_Position = vec4(position * place[0].xy + place[1].xy + vec2(0.0, rows[2]), 0.0, 1.0); }",
                "layout(std140) uniform Shades { vec4 shade; mat2 mixed; }; out vec4 result; void main() { result = vec4(mixed * shade.xy, shade.zw); }", POSITION);
            gl.useProgram(program);
            gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, "Places"), 3);
            gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, "Shades"), 1);
            positions(gl, FULL);
            const data = new Float32Array(256);
            data.set([0.2, 0.3, 0, 0, -0.6, -0.5, 0, 0, 9, 0, 0, 0, 9, 0, 0, 0, 0.1], 0);
            data.set([0.3, 0.2, 0, 0, 0.5, 0.4, 0, 0, 9, 0, 0, 0, 9, 0, 0, 0, 0.2], 64);
            data.set([1, 0.5, 0.25, 1, 0.5, 0.5, 0, 0, 0, 1], 128);
            data.set([0.25, 1, 0.75, 1, 1, 0, 0, 0, 0, 0.5], 192);
            const uniforms = buffer(gl, data, gl.UNIFORM_BUFFER);
            for (let i = 0; i < 2; i++) {
                gl.bindBufferRange(gl.UNIFORM_BUFFER, 3, uniforms, i * 256, 80);
                gl.bindBufferRange(gl.UNIFORM_BUFFER, 1, uniforms, 512 + i * 256, 48);
                gl.drawArrays(gl.TRIANGLES, 0, 6);
            }
            // The block of the first draw changes while the frame still needs the old one.
            gl.bufferSubData(gl.UNIFORM_BUFFER, 512, floats(1, 1, 1, 1));
            gl.bindBufferRange(gl.UNIFORM_BUFFER, 1, uniforms, 512, 48);
            gl.bufferSubData(gl.UNIFORM_BUFFER, 256, floats(0.1, 0.1, 0, 0, -0.8, 0.5));
            gl.drawArrays(gl.TRIANGLES, 0, 6);
        },
    },
    {
        name: "two textures, filters and wrapping",
        tolerance: 3,
        draw(gl) {
            clear(gl);
            const program = gl.program(TEXTURED, TWO_TEXTURES, POSITION);
            gl.useProgram(program);
            positions(gl, FULL);
            gl.activeTexture(gl.TEXTURE5);
            texture(gl, 4, (x, y) => [x * 80, y * 80, (x ^ y) & 1 ? 255 : 0, 255], gl.NEAREST, gl.REPEAT);
            gl.activeTexture(gl.TEXTURE0);
            texture(gl, 4, (x, y) => [x * 60 + 20, 0, y * 60 + 40, 255], gl.LINEAR, gl.CLAMP_TO_EDGE);
            gl.uniform1i(gl.getUniformLocation(program, "first"), 5);
            gl.uniform1i(gl.getUniformLocation(program, "second"), 0);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
        },
    },
    {
        name: "textures that change between draws, and a slot without one",
        draw(gl) {
            clear(gl);
            const program = gl.program(PLACE.replace("void main() {", "out vec2 at; void main() { at = position;"),
                "in vec2 at; uniform sampler2D first; uniform sampler2D missing; out vec4 result; void main() { result = texture(first, at) + texture(missing, at) * 0.5; }", POSITION);
            gl.useProgram(program);
            positions(gl, FULL);
            gl.uniform1i(gl.getUniformLocation(program, "missing"), 9);
            const place = gl.getUniformLocation(program, "place");
            const red = texture(gl, 2, () => [200, 0, 0, 255], gl.NEAREST, gl.REPEAT);
            gl.uniform4f(place, 0.25, 0.25, -0.5, -0.5);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            texture(gl, 2, () => [0, 200, 0, 255], gl.NEAREST, gl.REPEAT);
            gl.uniform4f(place, 0.25, 0.25, 0.5, -0.5);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            gl.bindTexture(gl.TEXTURE_2D, red);
            gl.uniform4f(place, 0.25, 0.25, -0.5, 0.5);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            gl.submit();
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array.of(0, 60, 220, 255));
            gl.uniform4f(place, 0.25, 0.25, 0.5, 0.5);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
        },
    },
    {
        name: "blending: separate factors, equations, constant colour",
        tolerance: 2,
        draw(gl) {
            clear(gl, 0.5, 0.25, 0.75, 0.5);
            const set = shapes(gl);
            positions(gl, FULL);
            gl.enable(gl.BLEND);
            const cell = (i: number): number[] => [0.22, 0.22, -0.75 + (i % 4) * 0.5, -0.75 + (i >> 2) * 0.5];
            const cases: (() => void)[] = [
                () => gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA),
                () => gl.blendFuncSeparate(gl.DST_COLOR, gl.ZERO, gl.ONE, gl.ONE),
                () => gl.blendFuncSeparate(gl.SRC_ALPHA_SATURATE, gl.ONE_MINUS_SRC_COLOR, gl.ZERO, gl.DST_ALPHA),
                () => { gl.blendFunc(gl.ONE, gl.ONE); gl.blendEquation(gl.FUNC_REVERSE_SUBTRACT); },
                () => gl.blendEquationSeparate(gl.MIN, gl.MAX),
                () => { gl.blendEquation(gl.FUNC_SUBTRACT); gl.blendFunc(gl.ONE, gl.ONE_MINUS_DST_COLOR); },
                () => { gl.blendEquation(gl.FUNC_ADD); gl.blendColor(0.2, 0.9, 0.4, 0.3); gl.blendFunc(gl.CONSTANT_COLOR, gl.ONE_MINUS_CONSTANT_COLOR); },
                () => gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA),
                () => { gl.blendFunc(gl.ONE, gl.ZERO); gl.colorMask(true, false, true, false); },
                () => { gl.colorMask(false, true, false, true); },
                () => { gl.colorMask(true, true, true, true); gl.disable(gl.BLEND); },
            ];
            cases.forEach((state, i) => {
                state();
                set([0.75, 0.5, 0.125, 0.625], cell(i));
                gl.drawArrays(gl.TRIANGLES, 0, 6);
            });
        },
    },
    {
        name: "depth test, mask, range and polygon offset",
        draw(gl) {
            clear(gl);
            const program = gl.program("in vec2 position; uniform vec4 plane; void main() { gl_Position = vec4(position, dot(plane.xyz, vec3(position, 1.0)), 1.0); }", FLAT, POSITION);
            gl.useProgram(program);
            const plane = gl.getUniformLocation(program, "plane"), shade = gl.getUniformLocation(program, "shade");
            const draw = (color: number[], a: number, b: number, c: number): void => {
                gl.uniform4f(plane, a, b, c, 0);
                gl.uniform4f(shade, color[0], color[1], color[2], 1);
                gl.drawArrays(gl.TRIANGLES, 0, 6);
            };
            positions(gl, FULL);
            gl.enable(gl.DEPTH_TEST);
            draw([1, 0, 0], 0.707, 0.113, 0.017);
            draw([0, 1, 0], -0.571, 0.203, 0.031);
            gl.depthFunc(gl.GEQUAL);
            gl.depthMask(false);
            draw([0, 0, 1], 0.311, 0.807, 0.237);
            gl.depthFunc(gl.LESS);
            gl.depthMask(true);
            gl.depthRange(0, 0.31);
            draw([1, 1, 0], 0.093, -0.707, 0.513);
            gl.depthRange(0, 1);
            gl.depthFunc(gl.EQUAL);
            gl.enable(gl.POLYGON_OFFSET_FILL);
            gl.polygonOffset(0, -64);
            draw([1, 1, 1], 0.707, 0.113, 0.017);
        },
    },
    {
        name: "a depth range that runs backwards",
        draw(gl) {
            clear(gl);
            const program = gl.program("in vec2 position; uniform vec4 plane; void main() { gl_Position = vec4(position, dot(plane.xyz, vec3(position, 1.0)), 1.0); }", FLAT, POSITION);
            gl.useProgram(program);
            positions(gl, FULL);
            gl.enable(gl.DEPTH_TEST);
            gl.uniform4f(gl.getUniformLocation(program, "plane"), 0.707, 0.113, 0.017, 0);
            gl.uniform4f(gl.getUniformLocation(program, "shade"), 1, 0, 0, 1);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            gl.uniform4f(gl.getUniformLocation(program, "plane"), 0.571, -0.203, -0.031, 0);
            gl.uniform4f(gl.getUniformLocation(program, "shade"), 0, 1, 0, 1);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
        },
        guest({ gl }) {
            clear(gl);
            const program = gl.program("in vec2 position; uniform vec4 plane; void main() { gl_Position = vec4(position, dot(plane.xyz, vec3(position, 1.0)), 1.0); }", FLAT, POSITION);
            gl.useProgram(program);
            positions(gl, FULL);
            gl.enable(gl.DEPTH_TEST);
            gl.depthRange(1, 0);
            gl.uniform4f(gl.getUniformLocation(program, "plane"), -0.707, -0.113, -0.017, 0);
            gl.uniform4f(gl.getUniformLocation(program, "shade"), 1, 0, 0, 1);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            gl.uniform4f(gl.getUniformLocation(program, "plane"), -0.571, 0.203, 0.031, 0);
            gl.uniform4f(gl.getUniformLocation(program, "shade"), 0, 1, 0, 1);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
        },
    },
    {
        name: "stencil: both faces with operations, references and masks of their own",
        draw(gl) {
            clear(gl);
            const set = shapes(gl);
            const front = rectangle(-0.9, -0.9, 0.1, 0.3), back = rectangle(-0.4, -0.5, 0.7, 0.8);
            positions(gl, [...front, ...Array.from({ length: 6 }, (_, i) => back.slice((5 - i) * 2, (5 - i) * 2 + 2)).flat()]);
            gl.enable(gl.STENCIL_TEST);
            gl.colorMask(false, false, false, false);
            gl.stencilFunc(gl.ALWAYS, 5, 0xFF);
            gl.stencilOpSeparate(gl.FRONT, gl.KEEP, gl.KEEP, gl.REPLACE);
            gl.stencilOpSeparate(gl.BACK, gl.KEEP, gl.KEEP, gl.INCR_WRAP);
            set([0, 0, 0, 0]);
            gl.drawArrays(gl.TRIANGLES, 0, 12);
            gl.colorMask(true, true, true, true);
            gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
            [[1, [1, 0, 0, 1]], [5, [0, 1, 0, 1]], [6, [0, 0, 1, 1]]].forEach(([reference, shade]) => {
                gl.stencilFunc(gl.EQUAL, reference as number, 0xFF);
                set(shade as number[]);
                gl.drawArrays(gl.TRIANGLES, 0, 12);
            });
        },
    },
    {
        name: "depth and stencil from a program without a fragment shader",
        draw: gl => depthAndStencilOnly(gl, () => {}),
        // The colour of such a draw is open: ours leaves the target alone, whatever is switched on.
        guest: ({ gl }) => depthAndStencilOnly(gl, () => {
            gl.colorMask(true, true, true, true);
            gl.enable(gl.BLEND);
            gl.enable(GL_ALPHA_TEST);
            (gl as unknown as { alphaFunc(func: number, reference: number): void }).alphaFunc(gl.GREATER, 0.5);
        }),
    },
    {
        name: "stencil: references that differ need two draws",
        draw(gl) {
            clear(gl);
            const set = shapes(gl);
            const [left, right] = [rectangle(-0.8, -0.8, 0, 0.8), rectangle(0, -0.8, 0.8, 0.8)];
            const turned = Array.from({ length: 6 }, (_, i) => right.slice((5 - i) * 2, (5 - i) * 2 + 2)).flat();
            positions(gl, [...left, ...turned]);
            // What WebGL2 refuses in one draw, in two.
            for (const [first, reference] of [[0, 3], [6, 9]]) {
                gl.enable(gl.STENCIL_TEST);
                gl.stencilFunc(gl.ALWAYS, reference, 0xFF);
                gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
                set([1, 0, 1, 1]);
                gl.drawArrays(gl.TRIANGLES, first, 6);
            }
            gl.stencilFunc(gl.LESS, 4, 0xFF);
            gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
            set([0, 1, 0, 1], [0.7, 0.7, 0, 0]);
            gl.drawArrays(gl.TRIANGLES, 0, 12);
        },
        guest({ gl }) {
            clear(gl);
            const set = shapes(gl);
            const [left, right] = [rectangle(-0.8, -0.8, 0, 0.8), rectangle(0, -0.8, 0.8, 0.8)];
            const turned = Array.from({ length: 6 }, (_, i) => right.slice((5 - i) * 2, (5 - i) * 2 + 2)).flat();
            positions(gl, [...left, ...turned]);
            gl.enable(gl.STENCIL_TEST);
            gl.stencilFuncSeparate(gl.FRONT, gl.ALWAYS, 3, 0xFF);
            gl.stencilFuncSeparate(gl.BACK, gl.ALWAYS, 9, 0xFF);
            gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
            set([1, 0, 1, 1]);
            gl.drawArrays(gl.TRIANGLES, 0, 12);
            gl.stencilFunc(gl.LESS, 4, 0xFF);
            gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
            set([0, 1, 0, 1], [0.7, 0.7, 0, 0]);
            gl.drawArrays(gl.TRIANGLES, 0, 12);
        },
    },
    {
        name: "culling, scissor and a viewport off the corner",
        draw(gl) {
            clear(gl);
            const set = shapes(gl);
            const front = rectangle(-0.9, -0.9, 0.5, 0.5), back = Array.from({ length: 6 }, (_, i) => rectangle(-0.3, -0.3, 0.9, 0.9).slice((5 - i) * 2, (5 - i) * 2 + 2)).flat();
            positions(gl, [...front, ...back]);
            gl.enable(gl.CULL_FACE);
            const draw = (shade: number[]): void => { set(shade); gl.drawArrays(gl.TRIANGLES, 0, 12); };
            gl.viewport(2, 3, 28, 24);
            draw([1, 0, 0, 1]);
            gl.viewport(34, 3, 28, 24);
            gl.cullFace(gl.FRONT);
            draw([0, 1, 0, 1]);
            gl.viewport(2, 35, 28, 24);
            gl.frontFace(gl.CW);
            draw([0, 0, 1, 1]);
            gl.viewport(34, 35, 28, 24);
            gl.disable(gl.CULL_FACE);
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(40, 41, 15, 9);
            draw([1, 1, 0, 1]);
        },
    },
    {
        name: "gl_FragCoord, gl_FrontFacing and derivatives",
        draw(gl) {
            clear(gl);
            gl.useProgram(gl.program("in vec2 position; void main() { gl_Position = vec4(position, 0.25, 1.0); }",
                "out vec4 result; void main() { result = vec4(gl_FragCoord.x / 64.0, gl_FragCoord.y / 64.0, gl_FrontFacing ? 1.0 : 0.25, 1.0) * (dFdy(gl_FragCoord.y) > 0.0 ? 1.0 : 0.5); }", POSITION));
            positions(gl, [-0.9, -0.9, 0.5, -0.83, -0.1, 0.87, 0.95, 0.9, 0.93, -0.8, 0.1, 0.77]);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
        },
    },
    {
        name: "gl_VertexID and gl_InstanceID",
        draw(gl) {
            clear(gl);
            const program = gl.program(
                "uniform vec2 origin; flat out vec4 tint; void main() { vec2 corner = vec2(gl_VertexID & 1, (gl_VertexID >> 1) & 1); tint = vec4(float(gl_InstanceID) / 4.0, float(gl_VertexID >> 2), 0.5, 1.0);"
                + " gl_Position = vec4(origin + corner * 0.25 + vec2(float(gl_InstanceID) * 0.375, float(gl_VertexID >> 2) * 0.5), 0.0, 1.0); }",
                "flat in vec4 tint; out vec4 result; void main() { result = tint; }");
            gl.useProgram(program);
            gl.uniform2f(gl.getUniformLocation(program, "origin"), -0.9375, -0.875);
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 4, 4, 5);
            buffer(gl, Uint16Array.of(0, 1, 2, 2, 1, 3), gl.ELEMENT_ARRAY_BUFFER);
            gl.drawElementsInstanced(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0, 3);
        },
    },
    {
        name: "vertex numbers stay with arrays in client memory",
        draw(gl) {
            clear(gl);
            gl.useProgram(gl.program("in vec2 position; flat out vec4 tint; void main() { gl_Position = vec4(position, 0.0, 1.0); tint = vec4(float(gl_VertexID) / 8.0, 1.0, 0.0, 1.0); }",
                "flat in vec4 tint; out vec4 result; void main() { result = tint; }", POSITION));
            gl.enableVertexAttribArray(0);
            gl.clientPointer(0, 2, gl.FLOAT, false, 0, floats(3, 3, 3, 3, 3, 3, ...rectangle(-0.5, -0.5, 0.75, 0.75)));
            gl.drawArrays(gl.TRIANGLES, 3, 6);
        },
        guest({ gl }) {
            clear(gl);
            // The provoking vertex is another one, so the numbers of a triangle must not matter.
            gl.useProgram(gl.program("in vec2 position; flat out vec4 tint; void main() { gl_Position = vec4(position, 0.0, 1.0); int last = gl_VertexID / 3 * 3 + 2; tint = vec4(float(last) / 8.0, 1.0, 0.0, 1.0); }",
                "flat in vec4 tint; out vec4 result; void main() { result = tint; }", POSITION));
            gl.enableVertexAttribArray(0);
            gl.clientPointer(0, 2, gl.FLOAT, false, 0, floats(3, 3, 3, 3, 3, 3, ...rectangle(-0.5, -0.5, 0.75, 0.75)));
            gl.drawArrays(gl.TRIANGLES, 3, 6);
        },
    },
    {
        name: "points",
        draw(gl) {
            clear(gl);
            gl.useProgram(gl.program("in vec2 position; in vec4 color; out vec4 tint; void main() { gl_Position = vec4(position, 0.0, 1.0); gl_PointSize = 1.0; tint = color; }", SHOW_COLOR, COLORED));
            positions(gl, Array.from({ length: 40 }, (_, i) => [(i % 8 * 14 - 49) / 64, ((i >> 3) * 20 - 41) / 64]).flat());
            gl.vertexAttrib4f(1, 1, 0.5, 0.25, 1);
            gl.drawArrays(gl.POINTS, 0, 40);
        },
    },
    {
        name: "outlines of polygons",
        draw(gl) {
            clear(gl);
            const set = shapes(gl);
            set([1, 1, 0.5, 1]);
            // Along pixel centres.
            positions(gl, [[-51, -51], [-11, -51], [-11, 29], [-51, 29], [9, -31], [49, -31], [49, 49], [9, 49]].flat().map(v => v / 64));
            gl.drawArrays(gl.LINE_LOOP, 0, 4);
            gl.drawArrays(gl.LINE_LOOP, 4, 4);
        },
        guest({ gl, call }) {
            clear(gl);
            const set = shapes(gl);
            set([1, 1, 0.5, 1]);
            positions(gl, [[-51, -51], [-11, -51], [-11, 29], [-51, 29], [9, -31], [49, -31], [49, 49], [9, 49]].flat().map(v => v / 64));
            call("glPolygonMode", gl.FRONT_AND_BACK, 0x1B01);
            gl.drawArrays(GL_QUADS, 0, 8);
        },
    },
    {
        name: "alpha test",
        draw(gl) {
            clear(gl);
            gl.useProgram(gl.program(TEXTURED, "in vec2 at; out vec4 result; void main() { result = vec4(at.x, at.y, 1.0, fract(at.x * 3.0 + 0.01)); if (at.y > 0.0 ? result.a < 0.4 : result.a > 0.7) discard; }", POSITION));
            positions(gl, FULL);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
        },
        guest({ gl }) {
            clear(gl);
            gl.useProgram(gl.program(TEXTURED, "in vec2 at; out vec4 result; void main() { result = vec4(at.x, at.y, 1.0, fract(at.x * 3.0 + 0.01)); }", POSITION));
            positions(gl, [...rectangle(-1, 0, 1, 1), ...rectangle(-1, -1, 1, 0)]);
            gl.enable(GL_ALPHA_TEST);
            const alphaFunc = (gl as unknown as { alphaFunc(func: number, reference: number): void }).alphaFunc;
            alphaFunc(gl.GEQUAL, 0.4);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            alphaFunc(gl.LEQUAL, 0.7);
            gl.drawArrays(gl.TRIANGLES, 6, 6);
        },
    },
    {
        name: "fixed functions and programs in one frame",
        draw(gl) {
            clear(gl);
            const set = shapes(gl);
            positions(gl, FULL);
            [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1], [1, 1, 0, 1]].forEach((shade, i) => {
                set(shade, [0.4, 0.4, i & 1 ? 0.5 : -0.5, i & 2 ? 0.5 : -0.5]);
                gl.drawArrays(gl.TRIANGLES, 0, 6);
            });
        },
        guest({ gl, call }) {
            clear(gl);
            const legacy = gl as unknown as Record<"color4f" | "vertex2f", (...values: number[]) => void>;
            const fixed = (shade: number[], x: number, y: number): void => {
                gl.useProgram(null);
                call("glBegin", GL_QUADS);
                legacy.color4f(...shade);
                for (const [dx, dy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) legacy.vertex2f(x + dx * 0.4, y + dy * 0.4);
                call("glEnd");
            };
            const program = gl.program(PLACE, FLAT, POSITION);
            const set = (shade: number[], x: number, y: number): void => {
                gl.useProgram(program);
                gl.uniform4f(gl.getUniformLocation(program, "shade"), shade[0], shade[1], shade[2], shade[3]);
                gl.uniform4f(gl.getUniformLocation(program, "place"), 0.4, 0.4, x, y);
                gl.drawArrays(gl.TRIANGLES, 0, 6);
            };
            positions(gl, FULL);
            fixed([1, 0, 0, 1], -0.5, -0.5);
            set([0, 1, 0, 1], 0.5, -0.5);
            fixed([0, 0, 1, 1], -0.5, 0.5);
            set([1, 1, 0, 1], 0.5, 0.5);
        },
    },
    {
        name: "what is deleted right after its draw",
        draw(gl) {
            clear(gl);
            const program = gl.program(PLACE, FLAT, POSITION);
            gl.useProgram(program);
            gl.uniform4f(gl.getUniformLocation(program, "shade"), 1, 0.5, 0, 1);
            gl.uniform4f(gl.getUniformLocation(program, "place"), 0.5, 0.5, -0.25, -0.25);
            const first = buffer(gl, Float32Array.from(FULL));
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            gl.deleteBuffer(first);
            gl.deleteProgram(program);
            const set = shapes(gl);
            positions(gl, FULL);
            set([0, 0.5, 1, 1], [0.25, 0.25, 0.625, 0.625]);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            gl.submit();
            set([0, 1, 0, 1], [0.125, 0.125, 0.625, -0.625]);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
        },
    },
    ...[true, false].map((told): Scene => ({
        name: told ? "a new renderer gets every object again" : "a renderer without its objects asks for them",
        lost: told ? 0 : 1,
        draw(gl) {
            clear(gl);
            const set = shapes(gl);
            positions(gl, FULL);
            set([0, 0.5, 1, 1], [0.5, 0.25, 0, 0]);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
        },
        async guest({ gl, lose, answered }) {
            clear(gl);
            const set = shapes(gl);
            positions(gl, FULL);
            set([1, 0, 0, 1]);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            gl.submit();
            lose(told);
            for (let frame = told ? 1 : 0; frame < 2; frame++) {
                clear(gl);
                set([0, 0.5, 1, 1], [0.5, 0.25, 0, 0]);
                gl.drawArrays(gl.TRIANGLES, 0, 6);
                gl.submit();
                await answered();
            }
        },
    })),
];
