/** Draws without a program, next to what the specification of the fixed functions says as GLSL. */

import type { Guest, SceneGL } from "./guest-gl";
import type { Scene } from "./scenes";

const MODELVIEW = 0x1700, TEXTURE = 0x1702, TEXTURE_ENV = 0x2300, TEXTURE_ENV_MODE = 0x2200, ADD = 0x0104;
const TEXTURE_GEN_S = 0x0C60, TEXTURE_GEN_T = 0x0C61, TEXTURE_GEN_MODE = 0x2500, OBJECT_PLANE = 0x2501, EYE_PLANE = 0x2502;
const S = 0x2000, T = 0x2001, OBJECT_LINEAR = 0x2401, EYE_LINEAR = 0x2400;
const COMPILE = 0x1300;
const word = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

const CORNERS = [[-0.75, -0.75], [0.75, -0.75], [-0.75, 0.75], [0.75, 0.75]];

function clear(gl: SceneGL): void {
    gl.clearColor(0.125, 0.25, 0.375, 1);
    gl.viewport(0, 0, 64, 64);
    gl.clear(gl.COLOR_BUFFER_BIT);
}

/** A texture of 4 by 4 texels at a unit. */
function texture(gl: SceneGL, unit: number, texel: (x: number, y: number) => readonly number[]): void {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    const texels = Uint8Array.from(Array.from({ length: 16 }, (_, i) => texel(i & 3, i >> 2)).flat());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, texels);
    for (const name of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, name, gl.NEAREST);
}
const RAMP = (x: number, y: number): readonly number[] => [x * 80, y * 80, 160, 255];
const STRIPES = (x: number): readonly number[] => x & 1 ? [80, 40, 0, 255] : [0, 0, 40, 255];

function quad({ call }: Guest): void {
    call("glBegin", 5);
    for (const [x, y] of CORNERS) {
        call("glTexCoord2f", word(x + 0.75), word(y + 0.75));
        call("glVertex2f", word(x), word(y));
    }
    call("glEnd");
}

export const FIXED_FUNCTIONS: readonly Scene[] = [
    {
        name: "fixed functions: a texture matrix on one unit, generated coordinates and a matrix on the other",
        tolerance: 1,
        draw(gl) {
            clear(gl);
            texture(gl, 0, RAMP);
            texture(gl, 1, STRIPES);
            const program = gl.program(
                "in vec2 position; out vec4 at; void main() { gl_Position = vec4(position * 0.5 + vec2(0.25, 0.0), 0.0, 1.0);"
                    + " vec2 first = (position + 0.75) * vec2(0.5, 1.5) + vec2(0.25, 0.125); vec2 eye = position * 0.5 + vec2(0.25, 0.0);"
                    + " at = vec4(first, 2.0 * (position.x + 0.5 * position.y) + 0.0625, eye.y); }",
                "in vec4 at; uniform sampler2D first; uniform sampler2D second; out vec4 result; void main() { result = min(texture(first, at.xy) + texture(second, at.zw), 1.0); }",
                { position: 0 });
            gl.useProgram(program);
            gl.uniform1i(gl.getUniformLocation(program, "second"), 1);
            gl.clientPointer(0, 2, gl.FLOAT, false, 0, Float32Array.from(CORNERS.flat()));
            gl.enableVertexAttribArray(0);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        },
        guest(guest) {
            const { gl, call, store } = guest;
            clear(gl);
            texture(gl, 0, RAMP);
            texture(gl, 1, STRIPES);
            const plane = (coordinate: number, name: number, ...values: number[]): number => call("glTexGenfv", coordinate, name, store(Float32Array.from(values)));
            for (const unit of [0, 1]) {
                gl.activeTexture(gl.TEXTURE0 + unit);
                gl.enable(gl.TEXTURE_2D);
            }
            call("glTexEnvi", TEXTURE_ENV, TEXTURE_ENV_MODE, ADD);
            for (const name of [TEXTURE_GEN_S, TEXTURE_GEN_T]) gl.enable(name);
            call("glTexGeni", S, TEXTURE_GEN_MODE, OBJECT_LINEAR);
            call("glTexGeni", T, TEXTURE_GEN_MODE, EYE_LINEAR);
            plane(S, OBJECT_PLANE, 1, 0.5, 0, 0);
            plane(T, EYE_PLANE, 0, 1, 0, 0);
            call("glMatrixMode", TEXTURE);
            call("glTranslatef", word(0.0625), 0, 0);
            call("glScalef", word(2), word(1), word(1));
            gl.activeTexture(gl.TEXTURE0);
            call("glTranslatef", word(0.25), word(0.125), 0);
            call("glScalef", word(0.5), word(1.5), word(1));
            call("glMatrixMode", MODELVIEW);
            call("glTranslatef", word(0.25), 0, 0);
            call("glScalef", word(0.5), word(0.5), word(1));
            quad(guest);
        },
    },
    {
        name: "fixed functions: a draw in a list between glPushAttrib and glPopAttrib leaves the next one as it was",
        tolerance: 1,
        draw(gl) {
            clear(gl);
            texture(gl, 0, RAMP);
            const program = gl.program(
                "uniform vec2 offset; in vec2 position; out vec2 at; void main() { gl_Position = vec4(position * 0.375 + offset, 0.0, 1.0); at = position + 0.75; }",
                "uniform vec4 color; in vec2 at; uniform sampler2D image; out vec4 result; void main() { result = texture(image, at) * color; }", { position: 0 });
            gl.useProgram(program);
            gl.clientPointer(0, 2, gl.FLOAT, false, 0, Float32Array.from(CORNERS.flat()));
            gl.enableVertexAttribArray(0);
            const draw = (x: number, y: number, ...color: number[]): void => {
                gl.uniform2f(gl.getUniformLocation(program, "offset"), x, y);
                gl.uniform4fv(gl.getUniformLocation(program, "color"), Float32Array.from(color));
                gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
            };
            draw(-0.5, -0.5, 1, 0.5, 1, 1);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.viewport(8, 0, 48, 64);
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(0, 0, 40, 64);
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.ONE, gl.ONE);
            draw(0.25, 0, 0.25, 1, 0.5, 1);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.viewport(0, 0, 64, 64);
            gl.disable(gl.SCISSOR_TEST);
            gl.disable(gl.BLEND);
            draw(0.5, 0.5, 1, 0.5, 1, 1);
        },
        guest(guest) {
            const { gl, call } = guest;
            const at = (x: number, y: number): void => {
                call("glLoadIdentity");
                call("glTranslatef", word(x), word(y), 0);
                call("glScalef", word(0.375), word(0.375), word(1));
                quad(guest);
            };
            clear(gl);
            texture(gl, 0, RAMP);
            call("glNewList", 1, COMPILE);
            call("glPushAttrib", 0xFFFFF);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.viewport(8, 0, 48, 64);
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(0, 0, 40, 64);
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.ONE, gl.ONE);
            call("glColor4f", word(0.25), word(1), word(0.5), word(1));
            at(0.25, 0);
            call("glPopAttrib");
            call("glEndList");
            gl.enable(gl.TEXTURE_2D);
            call("glColor4f", word(1), word(0.5), word(1), word(1));
            at(-0.5, -0.5);
            call("glCallList", 1);
            at(0.5, 0.5);
        },
    },
];
