/** Programs in the assembly language of GL_ARB_vertex_program and GL_ARB_fragment_program, next to the same in GLSL. */

import type { Guest, SceneGL } from "./guest-gl";
import type { Scene } from "./scenes";

const VERTEX = 0x8620, FRAGMENT = 0x8804, ASCII = 0x8875;
const VERTEX_ARRAY = 0x8074, COLOR_ARRAY = 0x8076, TEXTURE_COORD_ARRAY = 0x8078, MODELVIEW = 0x1700, PROJECTION = 0x1701;
const word = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

/** Position, colour and texture coordinates of a quad as a triangle strip. */
const POSITIONS = Float32Array.of(-0.75, -0.75, 0.75, -0.75, -0.75, 0.75, 0.75, 0.75);
const COLORS = Float32Array.of(1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1, 1, 1, 1, 1);
const COORDINATES = Float32Array.of(0, 0, 2, 0, 0, 2, 2, 2);

function clear(gl: SceneGL): void {
    gl.clearColor(0.125, 0.25, 0.375, 1);
    gl.viewport(0, 0, 64, 64);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
}

/** Names that a program picks itself work as well as generated ones. */
let nextName = 1;

function use({ call, store }: Guest, target: number, text: string): void {
    call("glBindProgramARB", target, nextName++);
    call("glProgramStringARB", target, ASCII, text.length, store(new TextEncoder().encode(text)));
    call("glEnable", target);
}

const vector = ({ call }: Guest, kind: "Env" | "Local", target: number, index: number, ...values: number[]): number =>
    call(`glProgram${kind}Parameter4fARB`, target, index, ...values.map(word));

/** The quad in the conventional arrays. */
function quad({ call, store }: Guest): void {
    call("glVertexPointer", 2, 0x1406, 0, store(POSITIONS));
    call("glColorPointer", 4, 0x1406, 0, store(COLORS));
    call("glTexCoordPointer", 2, 0x1406, 0, store(COORDINATES));
    for (const array of [VERTEX_ARRAY, COLOR_ARRAY, TEXTURE_COORD_ARRAY]) call("glEnableClientState", array);
}

function referenceQuad(gl: SceneGL, vertex: string, fragment: string): WebGLProgram {
    const program = gl.program(vertex, fragment, { position: 0, color: 1, coordinates: 2 });
    gl.useProgram(program);
    for (const [location, size, data] of [[0, 2, POSITIONS], [1, 4, COLORS], [2, 2, COORDINATES]] as const) {
        gl.clientPointer(location, size, gl.FLOAT, false, 0, data);
        gl.enableVertexAttribArray(location);
    }
    return program;
}

/** A texture of 2 by 2 texels at a unit. */
function texture(gl: SceneGL, unit: number, texels: readonly number[]): void {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array.from(texels));
    for (const name of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, name, gl.NEAREST);
}
const CHECKERS = [255, 255, 255, 255, 64, 64, 64, 255, 64, 64, 64, 255, 255, 255, 255, 255];
const HOLES = [255, 0, 0, 0, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 0];

/** By columns: turned and moved, and a frustum. */
const TURNED = [0.8, 0.6, 0, 0, -0.6, 0.8, 0, 0, 0, 0, 1, 0, 0.1, -0.2, -2, 1];
const FRUSTUM = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, -1.5, -1, 0, 0, -2.5, 0];

const SHADES = [[1, 0.5, 0], [0, 1, 0.5], [0.5, 0, 1], [1, 1, 0]];

export const ASSEMBLY_PROGRAMS: readonly Scene[] = [
    {
        name: "assembly programs with two textures, a colour and a parameter of each kind",
        draw(gl) {
            clear(gl);
            texture(gl, 0, CHECKERS);
            texture(gl, 3, HOLES);
            const program = referenceQuad(gl,
                "in vec2 position; in vec4 color; in vec2 coordinates; out vec4 tint; out vec2 at; void main() { gl_Position = vec4(position, 0.0, 1.0); tint = color; at = coordinates; }",
                "in vec4 tint; in vec2 at; uniform sampler2D checkers; uniform sampler2D holes; out vec4 result; void main() {"
                    + " vec4 hole = texture(holes, at * 0.5); if (hole.a < 0.5) discard; result = texture(checkers, at) * tint * vec4(0.5, 0.75, 1.0, 1.0) + hole * 0.25; }");
            gl.uniform1i(gl.getUniformLocation(program, "holes"), 3);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        },
        guest(guest) {
            const { gl } = guest;
            clear(gl);
            texture(gl, 0, CHECKERS);
            texture(gl, 3, HOLES);
            quad(guest);
            use(guest, VERTEX, "!!ARBvp1.0 MOV result.position, vertex.position; MOV result.color, vertex.color; MOV result.texcoord[5], vertex.texcoord; END");
            use(guest, FRAGMENT, "!!ARBfp1.0 PARAM scale = program.local[2]; TEMP at, hole, texel; MUL at, fragment.texcoord[5], program.env[7]; TEX hole, at, texture[3], 2D;"
                + " SUB texel, hole.a, {0.5}.x; KIL texel; TEX texel, fragment.texcoord[5], texture[0], 2D; MUL texel, texel, fragment.color;"
                + " MUL hole, hole, {0.25, 0.25, 0.25, 0.25}; MAD result.color, texel, scale, hole; END");
            vector(guest, "Local", FRAGMENT, 2, 0.5, 0.75, 1, 1);
            vector(guest, "Env", FRAGMENT, 7, 0.5, 0.5, 0, 1);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        },
    },
    {
        name: "a position that follows the matrices, by itself and by rows",
        tolerance: 2,
        draw(gl) {
            clear(gl);
            const program = referenceQuad(gl,
                "in vec2 position; in vec4 color; out vec4 tint; uniform mat4 projection; uniform mat4 modelview; uniform float lift;"
                    + " void main() { gl_Position = projection * (modelview * vec4(position, lift, 1.0)); tint = color; }",
                "in vec4 tint; uniform float shade; out vec4 result; void main() { result = tint * shade; }");
            gl.enable(gl.DEPTH_TEST);
            gl.uniformMatrix4fv(gl.getUniformLocation(program, "projection"), false, FRUSTUM);
            gl.uniformMatrix4fv(gl.getUniformLocation(program, "modelview"), false, TURNED);
            for (const [lift, shade] of [[0, 1], [-1, 0.5]]) {
                gl.uniform1f(gl.getUniformLocation(program, "lift"), lift);
                gl.uniform1f(gl.getUniformLocation(program, "shade"), shade);
                gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
            }
        },
        guest(guest) {
            const { gl, call, store } = guest;
            clear(gl);
            gl.enable(gl.DEPTH_TEST);
            quad(guest);
            for (const [mode, matrix] of [[PROJECTION, FRUSTUM], [MODELVIEW, TURNED]] as const) {
                call("glMatrixMode", mode);
                call("glLoadMatrixf", store(Float32Array.from(matrix)));
            }
            use(guest, FRAGMENT, "!!ARBfp1.0 MUL result.color, fragment.color, program.env[0].x; END");
            vector(guest, "Env", FRAGMENT, 0, 1, 0, 0, 0);
            use(guest, VERTEX, "!!ARBvp1.0 OPTION ARB_position_invariant; MOV result.color, vertex.color; END");
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
            vector(guest, "Env", FRAGMENT, 0, 0.5, 0, 0, 0);
            use(guest, VERTEX, "!!ARBvp1.0 PARAM m[4] = { state.matrix.mvp }; TEMP p; ADD p, vertex.position, {0, 0, -1}; MOV p.w, {1}.x;"
                + " DP4 result.position.x, m[0], p; DP4 result.position.y, m[1], p; DP4 result.position.z, m[2], p; DP4 result.position.w, m[3], p;"
                + " MOV result.color, vertex.color; END");
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        },
    },
    {
        name: "parameters that change between the draws of a batch",
        draw(gl) {
            clear(gl);
            const program = referenceQuad(gl, "in vec2 position; uniform vec4 place; void main() { gl_Position = vec4(position * place.xy + place.zw, 0.0, 1.0); }",
                "uniform vec4 shade; out vec4 result; void main() { result = shade; }");
            SHADES.forEach(([r, g, b], i) => {
                gl.uniform4f(gl.getUniformLocation(program, "place"), 0.5, 0.5, i & 1 ? 0.5 : -0.5, i & 2 ? 0.5 : -0.5);
                gl.uniform4f(gl.getUniformLocation(program, "shade"), r, g, b, 1);
                gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
            });
        },
        guest(guest) {
            const { gl } = guest;
            clear(gl);
            quad(guest);
            use(guest, VERTEX, "!!ARBvp1.0 PARAM place = program.local[0]; TEMP p; MUL p, vertex.position, place; ADD p, p, place.zwyy; MOV p.zw, {0, 0, 0, 1}; MOV result.position, p; END");
            use(guest, FRAGMENT, "!!ARBfp1.0 PARAM shades[4] = { program.env[0..3] }; MOV result.color, shades[1]; END");
            SHADES.forEach(([r, g, b], i) => {
                vector(guest, "Local", VERTEX, 0, 0.5, 0.5, i & 1 ? 0.5 : -0.5, i & 2 ? 0.5 : -0.5);
                vector(guest, "Env", FRAGMENT, 1, r, g, b, 1);
                gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
            });
        },
    },
    {
        name: "a vertex program alone writes the stencil, and generic attributes draw where it did",
        draw(gl) {
            clear(gl);
            referenceQuad(gl, "in vec2 position; in vec4 color; out vec4 tint; void main() { gl_Position = vec4(position, 0.0, 1.0); tint = color; }",
                "in vec4 tint; out vec4 result; void main() { result = tint; }");
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        },
        guest(guest) {
            const { gl, call, store } = guest;
            clear(gl);
            quad(guest);
            gl.enable(gl.STENCIL_TEST);
            gl.stencilFunc(gl.ALWAYS, 1, 0xFF);
            gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
            gl.colorMask(false, false, false, false);
            use(guest, VERTEX, "!!ARBvp1.0 MOV result.position, vertex.position; END");
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            gl.colorMask(true, true, true, true);
            gl.stencilFunc(gl.EQUAL, 1, 0xFF);
            call("glDisableClientState", VERTEX_ARRAY);
            for (const [location, size, data] of [[0, 2, POSITIONS], [9, 4, COLORS]] as const) {
                gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, store(data));
                gl.enableVertexAttribArray(location);
            }
            use(guest, VERTEX, "!!ARBvp1.0 ATTRIB tint = vertex.attrib[9]; MOV result.position, vertex.attrib[0]; MOV result.color, tint; END");
            use(guest, FRAGMENT, "!!ARBfp1.0 MOV result.color, fragment.color; END");
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        },
    },
];
