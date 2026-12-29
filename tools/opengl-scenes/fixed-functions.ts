/**
 * Draws without a program, next to what the specification of the fixed functions says as GLSL. Most
 * scenes are 64 small pictures, each with a state of its own. They run as generated programs, and as
 * far as it can in a plain context, where the CPU places the vertices.
 */

import type { Guest, SceneGL } from "./guest-gl";
import type { Scene } from "./scenes";

const MODELVIEW = 0x1700, PROJECTION = 0x1701, TEXTURE = 0x1702, TEXTURE_ENV = 0x2300, TEXTURE_ENV_MODE = 0x2200, TEXTURE_ENV_COLOR = 0x2201;
const TEXTURE_GEN_S = 0x0C60, TEXTURE_GEN_T = 0x0C61, TEXTURE_GEN_MODE = 0x2500, OBJECT_PLANE = 0x2501, EYE_PLANE = 0x2502;
const S = 0x2000, T = 0x2001, OBJECT_LINEAR = 0x2401, EYE_LINEAR = 0x2400, SPHERE_MAP = 0x2402, NORMAL_MAP = 0x8511, REFLECTION_MAP = 0x8512;
const COMPILE = 0x1300;
const MODULATE = 0x2100, DECAL = 0x2101, BLEND = 0x0BE2, REPLACE = 0x1E01, ADD = 0x0104, COMBINE = 0x8570;
const ALPHA = 0x1906, RGB = 0x1907, RGBA = 0x1908, LUMINANCE = 0x1909, LUMINANCE_ALPHA = 0x190A, INTENSITY = 0x8049;
const VERTEX_ARRAY = 0x8074, NORMAL_ARRAY = 0x8075, COLOR_ARRAY = 0x8076, TEXTURE_COORD_ARRAY = 0x8078, FOG_COORD_ARRAY = 0x8457, SECONDARY_COLOR_ARRAY = 0x845E;
const LIGHTING = 0x0B50, LIGHT0 = 0x4000, COLOR_MATERIAL = 0x0B57, NORMALIZE = 0x0BA1, RESCALE_NORMAL = 0x803A, FOG = 0x0B60, COLOR_SUM = 0x8458;
const LIGHT_MODEL_LOCAL_VIEWER = 0x0B51, LIGHT_MODEL_TWO_SIDE = 0x0B52, LIGHT_MODEL_AMBIENT = 0x0B53, LIGHT_MODEL_COLOR_CONTROL = 0x81F8;
const FRONT = 0x0404, BACK = 0x0405, FRONT_AND_BACK = 0x0408;
const AMBIENT = 0x1200, DIFFUSE = 0x1201, SPECULAR = 0x1202, POSITION = 0x1203, SPOT_DIRECTION = 0x1204, SPOT_EXPONENT = 0x1205, SPOT_CUTOFF = 0x1206;
const EMISSION = 0x1600, SHININESS = 0x1601, AMBIENT_AND_DIFFUSE = 0x1602;
const FOG_DENSITY = 0x0B62, FOG_START = 0x0B63, FOG_END = 0x0B64, FOG_MODE = 0x0B65, FOG_COLOR = 0x0B66, FOG_COORD_SRC = 0x8450, FOG_COORD = 0x8451, FRAGMENT_DEPTH = 0x8452;
const VERTEX_PROGRAM = 0x8620, FRAGMENT_PROGRAM = 0x8804, PROGRAM_FORMAT_ASCII = 0x8875;
const word = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

const CORNERS = [[-0.75, -0.75], [0.75, -0.75], [-0.75, 0.75], [0.75, 0.75]];

function clear(gl: SceneGL): void {
    gl.clearColor(0.125, 0.25, 0.375, 1);
    gl.viewport(0, 0, 64, 64);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
}

/** A texture of 4 by 4 texels at a unit. */
function texture(gl: SceneGL, unit: number, texel: (x: number, y: number) => readonly number[]): void {
    image(gl, unit, Uint8Array.from(Array.from({ length: 16 }, (_, i) => texel(i & 3, i >> 2)).flat()));
}
function image(gl: SceneGL, unit: number, texels: Uint8Array, internalFormat = RGBA): void {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, texels);
    for (const parameter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, parameter, gl.NEAREST);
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

/** Names that a program picks itself work as well as generated ones. */
let nextProgram = 1;
function loadProgram({ call, store }: Guest, target: number, text: string): void {
    call("glBindProgramARB", target, nextProgram++);
    call("glProgramStringARB", target, PROGRAM_FORMAT_ASCII, text.length, store(new TextEncoder().encode(text)));
}

const bothWays = (scene: Scene): Scene[] => [scene, { ...scene, name: `${scene.name}, on the CPU`, context: "plain" }];

// ---- 64 pictures in one

const PICTURES = 64;
const place = (gl: SceneGL, i: number): void => gl.viewport((i & 7) * 8, (i >> 3) * 8, 8, 8);

/** Numbers that are the same in every run. */
class Random {
    constructor(private state: number) {}
    number(from = 0, to = 1): number {
        this.state = (Math.imul(this.state, 1103515245) + 12345) >>> 0;
        return Math.fround(from + (this.state >>> 16) / 65536 * (to - from));
    }
    numbers(count: number, from = 0, to = 1): number[] { return Array.from({ length: count }, () => this.number(from, to)); }
    pick<T>(values: readonly T[]): T { return values[Math.floor(this.number() * values.length)]; }
    chance(part = 0.5): boolean { return this.number() < part; }
    direction(): number[] {
        const [x, y, z] = this.numbers(3, -1, 1), length = Math.hypot(x, y, z) || 1;
        return [x / length, y / length, z / length].map(Math.fround);
    }
    texels(): Uint8Array { return Uint8Array.from({ length: 64 }, () => this.number(0, 256)); }
}

const glsl = (value: number): string => Number.isInteger(value) ? `${value}.0` : value.toFixed(12);
const vec = (values: readonly number[]): string => `vec${values.length}(${values.map(glsl).join(", ")})`;
/** Columns, as GL has them. */
const mat = (values: readonly number[]): string => `mat4(${values.map(glsl).join(", ")})`;

interface Vertices { readonly positions: number[]; readonly normals: number[]; readonly colors: number[]; readonly coordinates: number[]; readonly secondary: number[]; readonly fog: number[] }

/** Four vertices for each picture, with random values for everything but the place. */
function vertices(random: Random, clockwise: (i: number) => boolean = () => false): Vertices {
    const result: Vertices = { positions: [], normals: [], colors: [], coordinates: [], secondary: [], fog: [] };
    for (let i = 0; i < PICTURES; i++) for (let k = 0; k < 4; k++) {
        const [x, y] = CORNERS[clockwise(i) ? k ^ 1 : k];
        result.positions.push(x, y, random.number(-0.25, 0.25));
        result.normals.push(...random.direction());
        result.colors.push(...random.numbers(4));
        result.coordinates.push(...random.numbers(2, -0.5, 1.5));
        result.secondary.push(...random.numbers(3, 0, 0.5));
        result.fog.push(random.number(0, 4));
    }
    return result;
}

const ATTRIBUTES = { position: 0, normal: 1, color: 2, coordinates: 3, secondary: 4, fogCoordinate: 5 };
const INPUTS = "in vec3 position; in vec3 normal; in vec4 color; in vec2 coordinates; in vec3 secondary; in float fogCoordinate;";

/** Every picture with a program of its own. */
function drawReference(gl: SceneGL, { positions, normals, colors, coordinates, secondary, fog }: Vertices, shaders: (i: number) => readonly [vertex: string, fragment: string], prepare?: (i: number) => void): void {
    ([[3, positions], [3, normals], [4, colors], [2, coordinates], [3, secondary], [1, fog]] as const).forEach(([size, data], location) => {
        gl.clientPointer(location, size, gl.FLOAT, false, 0, Float32Array.from(data));
        gl.enableVertexAttribArray(location);
    });
    for (let i = 0; i < PICTURES; i++) {
        const [vertex, fragment] = shaders(i), program = gl.program(vertex, fragment, ATTRIBUTES);
        gl.useProgram(program);
        for (let unit = 0; unit < 4; unit++) {
            const location = gl.getUniformLocation(program, `texture${unit}`);
            if (location) gl.uniform1i(location, unit);
        }
        prepare?.(i);
        place(gl, i);
        gl.drawArrays(gl.TRIANGLE_STRIP, i * 4, 4);
    }
}

function useArrays({ gl, call, store }: Guest, { positions, normals, colors, coordinates, secondary, fog }: Vertices): void {
    const data = (values: number[]): number => store(Float32Array.from(values));
    call("glVertexPointer", 3, gl.FLOAT, 0, data(positions));
    call("glNormalPointer", gl.FLOAT, 0, data(normals));
    call("glColorPointer", 4, gl.FLOAT, 0, data(colors));
    call("glSecondaryColorPointer", 3, gl.FLOAT, 0, data(secondary));
    call("glFogCoordPointer", gl.FLOAT, 0, data(fog));
    for (const array of [VERTEX_ARRAY, NORMAL_ARRAY, COLOR_ARRAY, SECONDARY_COLOR_ARRAY, FOG_COORD_ARRAY]) call("glEnableClientState", array);
    const at = data(coordinates);
    for (let set = 0; set < 4; set++) {
        call("glClientActiveTexture", gl.TEXTURE0 + set);
        call("glTexCoordPointer", 2, gl.FLOAT, 0, at);
        call("glEnableClientState", TEXTURE_COORD_ARRAY);
    }
}

const floats = ({ lend }: Guest, values: readonly number[]): number => lend(Float32Array.from(values));
function loadMatrix(guest: Guest, mode: number, matrix: readonly number[]): void {
    guest.call("glMatrixMode", mode);
    guest.call("glLoadMatrixf", floats(guest, matrix));
}
const toggle = ({ gl }: Guest, name: number, on: boolean): void => { if (on) gl.enable(name); else gl.disable(name); };

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** Turned around y, scaled and moved away from the eye. */
function turned(angle: number, scale: number): number[] {
    const [c, s] = [Math.cos(angle) * scale, Math.sin(angle) * scale];
    return [c, 0, -s, 0, 0, scale, 0, 0, s, 0, c, 0, 0, 0, -2, 1].map(Math.fround);
}
const FRUSTUM = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, -1.5, -1, 0, 0, -2.5, 0];

// ---- Blending

/** Factors and equations that came after version 1.3, over a clear colour with alpha. WebGL refuses the colour and the alpha of
 *  the constant in one equation, so every picture has one of them. */
function laterBlending(): Scene {
    const random = new Random(77), shape = vertices(random), FACTORS = [0, 1, 0x0300, 0x0301, 0x0302, 0x0303, 0x0304, 0x0305, 0x0306, 0x0307], CONSTANTS = [[0x8001, 0x8002], [0x8003, 0x8004]];
    const EQUATIONS = [0x8006, 0x8007, 0x8008, 0x800A, 0x800B];
    const states = Array.from({ length: PICTURES }, (_, i) => {
        const factor = (): number => random.pick([...FACTORS, ...CONSTANTS[i & 1]]);
        return { color: random.numbers(4), factors: [factor(), factor(), factor(), factor()] as const, equations: [random.pick(EQUATIONS), random.pick(EQUATIONS)] as const };
    });
    const start = (gl: SceneGL): void => {
        gl.clearColor(0.25, 0.5, 0.75, 0.625);
        gl.viewport(0, 0, 64, 64);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.BLEND);
    };
    const blend = (gl: SceneGL, i: number): void => {
        const { color: [r, g, b, a], factors, equations } = states[i];
        gl.blendColor(r, g, b, a);
        gl.blendFuncSeparate(...factors);
        gl.blendEquationSeparate(...equations);
    };
    return {
        name: "fixed functions: blending with a constant colour, separate factors and other equations", tolerance: 2,
        draw(gl) {
            start(gl);
            drawReference(gl, shape, () => [PASS, "in vec4 tint; out vec4 result; void main() { result = tint; }"], i => blend(gl, i));
        },
        guest(guest) {
            const { gl } = guest;
            start(gl);
            useArrays(guest, shape);
            for (let i = 0; i < PICTURES; i++) {
                blend(gl, i);
                place(gl, i);
                gl.drawArrays(gl.TRIANGLE_STRIP, i * 4, 4);
            }
        },
    };
}

// ---- Texture environments

const PASS = `${INPUTS} out vec4 tint; out vec2 at; void main() { gl_Position = vec4(position, 1.0); tint = color; at = coordinates; }`;

/** What a texture of each base format has after an upload of RGBA. */
const STORED: Readonly<Record<number, string>> = {
    [ALPHA]: "vec4(0.0, 0.0, 0.0, t.a)", [LUMINANCE]: "vec4(t.rrr, 1.0)", [LUMINANCE_ALPHA]: "vec4(t.rrr, t.a)", [INTENSITY]: "t.rrrr", [RGB]: "vec4(t.rgb, 1.0)", [RGBA]: "t",
};
const FORMATS = Object.keys(STORED).map(Number);

/** Tables 3.21 and 3.22 of OpenGL 1.3: f is the fragment so far, s the texture, c the constant. */
function environment(mode: number, format: number): string {
    const hasColor = format !== ALPHA, hasAlpha = [ALPHA, LUMINANCE_ALPHA, INTENSITY, RGBA].includes(format), product = hasAlpha ? "f.a * s.a" : "f.a";
    switch (mode) {
        case REPLACE: return `vec4(${hasColor ? "s.rgb" : "f.rgb"}, ${hasAlpha ? "s.a" : "f.a"})`;
        case MODULATE: return `vec4(${hasColor ? "f.rgb * s.rgb" : "f.rgb"}, ${product})`;
        case DECAL: return format === RGB ? "vec4(s.rgb, f.a)" : "vec4(f.rgb * (1.0 - s.a) + s.rgb * s.a, f.a)";
        case BLEND: return `vec4(${hasColor ? "f.rgb * (1.0 - s.rgb) + c.rgb * s.rgb" : "f.rgb"}, ${format === INTENSITY ? "f.a * (1.0 - s.a) + c.a * s.a" : product})`;
        default: return `min(vec4(${hasColor ? "f.rgb + s.rgb" : "f.rgb"}, ${format === INTENSITY ? "f.a + s.a" : product}), 1.0)`;
    }
}

interface PlainUnit { readonly mode: number; readonly format: number; readonly constant: number[]; readonly texels: Uint8Array }

/** Every mode with every format that it has, in the first units of the pictures. */
function plainUnits(random: Random, count: number): PlainUnit[][] {
    const pairs = [REPLACE, MODULATE, DECAL, BLEND, ADD].flatMap(mode => FORMATS.filter(format => mode !== DECAL || format === RGB || format === RGBA).map(format => ({ mode, format })));
    return Array.from({ length: PICTURES }, (_, i) => Array.from({ length: count }, (_, unit) =>
        ({ ...(unit ? random.pick(pairs) : pairs[i % pairs.length]), constant: random.numbers(4), texels: random.texels() })));
}

function plainEnvironments(count: number): GuestScene {
    const random = new Random(count), units = plainUnits(random, count), shape = vertices(random);
    return {
        name: `fixed functions: ${count === 1 ? "every texture environment with every format" : `${count} texture environments in a row`}`,
        tolerance: 1 + count,
        draw(gl) {
            clear(gl);
            drawReference(gl, shape, i => [PASS, [
                "in vec4 tint; in vec2 at; out vec4 result;", ...units[i].map((_, unit) => `uniform sampler2D texture${unit};`), "void main() { vec4 f = tint, s, c, t;",
                ...units[i].map(({ mode, format, constant }, unit) => `t = texture(texture${unit}, at); s = ${STORED[format]}; c = ${vec(constant)}; f = ${environment(mode, format)};`),
                "result = f; }",
            ].join("\n")], i => units[i].forEach(({ texels }, unit) => image(gl, unit, texels)));
        },
        guest(guest) {
            const { gl, call } = guest;
            clear(gl);
            useArrays(guest, shape);
            units.forEach((states, i) => {
                states.forEach(({ mode, format, constant, texels }, unit) => {
                    image(gl, unit, texels, format);
                    gl.enable(gl.TEXTURE_2D);
                    call("glTexEnvi", TEXTURE_ENV, TEXTURE_ENV_MODE, mode);
                    call("glTexEnvfv", TEXTURE_ENV, TEXTURE_ENV_COLOR, floats(guest, constant));
                });
                place(gl, i);
                gl.drawArrays(gl.TRIANGLE_STRIP, i * 4, 4);
            });
        },
    };
}

// ---- GL_COMBINE

const CONSTANT = 0x8576, PRIMARY_COLOR = 0x8577, PREVIOUS = 0x8578, SRC_COLOR = 0x0300, SRC_ALPHA = 0x0302, FIRST_UNIT = 0x84C0;
const ADD_SIGNED = 0x8574, INTERPOLATE = 0x8575, SUBTRACT = 0x84E7, DOT3_RGB = 0x86AE, DOT3_RGBA = 0x86AF;
/** The functions of two or three arguments a, b and c. */
const COMBINATIONS: Readonly<Record<number, string>> = {
    [REPLACE]: "a", [MODULATE]: "a * b", [ADD]: "a + b", [ADD_SIGNED]: "a + b - 0.5", [INTERPOLATE]: "a * c + b * (1.0 - c)", [SUBTRACT]: "a - b",
    [DOT3_RGB]: "vec3(4.0 * dot(a - 0.5, b - 0.5))", [DOT3_RGBA]: "vec3(4.0 * dot(a - 0.5, b - 0.5))",
};
const COLOR_FUNCTIONS = [REPLACE, MODULATE, ADD, ADD_SIGNED, INTERPOLATE, SUBTRACT, DOT3_RGB, DOT3_RGBA], ALPHA_FUNCTIONS = COLOR_FUNCTIONS.slice(0, 6);

interface Combination { readonly operation: number; readonly sources: number[]; readonly operands: number[]; readonly scale: number }
interface CombineUnit { readonly format: number; readonly constant: number[]; readonly texels: Uint8Array; readonly color: Combination; readonly alpha: Combination }

function combineUnits(random: Random, count: number, crossbar: boolean): CombineUnit[][] {
    const sources = [TEXTURE, CONSTANT, PRIMARY_COLOR, PREVIOUS, ...(crossbar ? Array.from({ length: count }, (_, unit) => FIRST_UNIT + unit) : [])];
    const combination = (operations: readonly number[], operands: readonly number[]): Combination => ({
        operation: random.pick(operations), sources: [0, 1, 2].map(() => random.pick(sources)), operands: [0, 1, 2].map(() => random.pick(operands)), scale: random.pick([1, 2, 4]),
    });
    return Array.from({ length: PICTURES }, () => Array.from({ length: count }, () => ({
        format: random.pick(FORMATS), constant: random.numbers(4), texels: random.texels(),
        color: combination(COLOR_FUNCTIONS, [SRC_COLOR, SRC_COLOR + 1, SRC_ALPHA, SRC_ALPHA + 1]), alpha: combination(ALPHA_FUNCTIONS, [SRC_ALPHA, SRC_ALPHA + 1]),
    })));
}

/** One unit as GLSL: every argument is spelled out, then the function, the scale and the limits. */
function combinationText({ operation, sources, operands, scale }: Combination, unit: number): string {
    const lines = sources.map((source, i) => {
        const from = source === TEXTURE ? `s[${unit}]` : source === CONSTANT ? "k" : source === PRIMARY_COLOR ? "tint" : source === PREVIOUS ? "f" : `s[${source - FIRST_UNIT}]`;
        const value = operands[i] >= SRC_ALPHA ? `${from}.aaa` : `${from}.rgb`;
        return `${"abc"[i]} = ${operands[i] & 1 ? `1.0 - ${value}` : value};`;
    });
    return `${lines.join(" ")} r = clamp(${glsl(scale)} * (${COMBINATIONS[operation]}), 0.0, 1.0);`;
}

function combinations(count: number, crossbar: boolean): GuestScene {
    const random = new Random(crossbar ? 80 : 90 + count), units = combineUnits(random, count, crossbar), shape = vertices(random);
    return {
        name: `fixed functions: combinations of ${count} texture${count > 1 ? "s" : ""}${crossbar ? ", each unit with those of all" : ""}`,
        // A scale of 4 in every unit makes a difference of rounding larger, and the average of limited samples is another one.
        tolerance: 4 ** count, oneScale: true,
        draw(gl) {
            clear(gl);
            drawReference(gl, shape, i => [PASS, [
                "in vec4 tint; in vec2 at; out vec4 result;", ...units[i].map((_, unit) => `uniform sampler2D texture${unit};`),
                `void main() { vec4 f = tint, k, t; vec3 a, b, c, r; float kept; vec4 s[${count}];`,
                ...units[i].map(({ format }, unit) => `t = texture(texture${unit}, at); s[${unit}] = ${STORED[format]};`),
                ...units[i].map(({ constant, color, alpha }, unit) => `k = ${vec(constant)}; ${combinationText(alpha, unit)} kept = r.x; ${combinationText(color, unit)}`
                    + ` f = vec4(r, ${color.operation === DOT3_RGBA ? "r.x" : "kept"});`),
                "result = f; }",
            ].join("\n")], i => units[i].forEach(({ texels }, unit) => image(gl, unit, texels)));
        },
        guest(guest) {
            const { gl, call } = guest;
            clear(gl);
            useArrays(guest, shape);
            units.forEach((states, i) => {
                states.forEach(({ format, constant, texels, color, alpha }, unit) => {
                    image(gl, unit, texels, format);
                    gl.enable(gl.TEXTURE_2D);
                    const set = (name: number, value: number): number => call("glTexEnvi", TEXTURE_ENV, name, value);
                    set(TEXTURE_ENV_MODE, COMBINE);
                    call("glTexEnvfv", TEXTURE_ENV, TEXTURE_ENV_COLOR, floats(guest, constant));
                    [color, alpha].forEach(({ operation, sources, operands, scale }, isAlpha) => {
                        set(0x8571 + isAlpha, operation);
                        sources.forEach((source, k) => set(0x8580 + isAlpha * 8 + k, source));
                        operands.forEach((operand, k) => set(0x8590 + isAlpha * 8 + k, operand));
                        call("glTexEnvf", TEXTURE_ENV, isAlpha ? 0x0D1C : 0x8573, word(scale));
                    });
                });
                place(gl, i);
                gl.drawArrays(gl.TRIANGLE_STRIP, i * 4, 4);
            });
        },
    };
}

// ---- Lighting

interface Light {
    readonly ambient: number[]; readonly diffuse: number[]; readonly specular: number[]; readonly position: number[]; readonly direction: number[];
    readonly exponent: number; readonly cutoff: number; readonly attenuation: number[];
}
interface Material { readonly ambient: number[]; readonly diffuse: number[]; readonly specular: number[]; readonly emission: number[]; readonly shininess: number }
interface Lit {
    readonly lights: Light[]; readonly first: number; readonly materials: readonly [front: Material, back: Material]; readonly scene: number[];
    readonly twoSided: boolean; readonly localViewer: boolean; readonly separate: boolean; readonly unit: number;
    /** The face and the parameter of glColorMaterial. */
    readonly tracking: readonly [face: number, parameter: number] | null;
    readonly modelview: number[];
}

function litState(random: Random, i: number): Lit {
    const color = (to = 1): number[] => random.numbers(4, 0, to);
    const material = (): Material => ({ ambient: color(), diffuse: color(), specular: color(), emission: color(0.25), shininess: random.number(1, 20) });
    const light = (): Light => {
        const isPositional = random.chance(), isSpot = isPositional && random.chance();
        return {
            ambient: color(0.25), diffuse: color(0.75), specular: color(0.75),
            position: isPositional ? [...random.numbers(2, -1.5, 1.5), random.number(-1, 1), random.pick([1, 0.5, 2])] : [...random.direction(), 0],
            direction: [random.number(-0.5, 0.5), random.number(-0.5, 0.5), -random.number(0.5, 2)], exponent: random.number(1, 8), cutoff: isSpot ? random.number(20, 80) : 180,
            attenuation: [random.number(0.5, 1), random.number(0, 0.5), random.number(0, 0.25)],
        };
    };
    return {
        lights: Array.from({ length: i % 4 }, light), first: random.pick([0, 3, 5]), materials: [material(), material()], scene: color(0.5),
        twoSided: random.chance(), localViewer: random.chance(), separate: random.chance(), unit: random.pick([0, NORMALIZE, RESCALE_NORMAL]),
        tracking: random.chance() ? [random.pick([FRONT, BACK, FRONT_AND_BACK]), random.pick([AMBIENT, DIFFUSE, SPECULAR, EMISSION, AMBIENT_AND_DIFFUSE])] : null,
        modelview: turned(random.number(-1, 1), random.pick([1, 0.75, 1.25])),
    };
}

/** Section 2.14.1 of the specification. */
const LIGHT_SIDE = `
struct Light { vec4 ambient, diffuse, specular, position; vec3 direction; float exponent, cutoff; vec3 attenuation; };
struct Material { vec4 ambient, diffuse, specular, emission; float shininess; };
void light(Light l, Material m, vec3 n, vec3 v, bool isLocal, inout vec3 base, inout vec3 gloss) {
    vec3 toLight = l.position.xyz; float fade = 1.0;
    if (l.position.w != 0.0) {
        toLight = l.position.xyz / l.position.w - v;
        float d = length(toLight);
        fade = 1.0 / (l.attenuation.x + l.attenuation.y * d + l.attenuation.z * d * d);
    }
    toLight = normalize(toLight);
    if (l.cutoff != 180.0) {
        float inside = dot(-toLight, normalize(l.direction));
        fade *= inside >= cos(radians(l.cutoff)) ? pow(max(inside, 0.0), l.exponent) : 0.0;
    }
    vec3 middle = normalize(toLight + (isLocal ? normalize(-v) : vec3(0.0, 0.0, 1.0)));
    float facing = max(dot(n, toLight), 0.0);
    base += fade * (m.ambient.rgb * l.ambient.rgb + facing * m.diffuse.rgb * l.diffuse.rgb);
    if (facing > 0.0) gloss += fade * pow(max(dot(n, middle), 0.0), m.shininess) * m.specular.rgb * l.specular.rgb;
}`;

function litVertexText({ lights, materials, scene, localViewer, separate, unit, tracking, modelview, twoSided }: Lit): string {
    const lightTexts = lights.map(({ ambient, diffuse, specular, position, direction, exponent, cutoff, attenuation }) =>
        `Light(${[ambient, diffuse, specular, position, direction].map(vec).join(", ")}, ${glsl(exponent)}, ${glsl(cutoff)}, ${vec(attenuation)})`);
    const side = (index: number, name: string): string[] => {
        const { ambient, diffuse, specular, emission, shininess } = materials[index];
        const tracked = tracking && tracking[0] !== (index ? FRONT : BACK) ? tracking[1] === AMBIENT_AND_DIFFUSE ? [AMBIENT, DIFFUSE] : [tracking[1]] : [];
        const value = (parameter: number, own: number[]): string => tracked.includes(parameter) ? "color" : vec(own);
        return [
            `m = Material(${value(AMBIENT, ambient)}, ${value(DIFFUSE, diffuse)}, ${value(SPECULAR, specular)}, ${value(EMISSION, emission)}, ${glsl(shininess)});`,
            `base = m.emission.rgb + m.ambient.rgb * ${vec(scene.slice(0, 3))}; gloss = vec3(0.0);`,
            ...lightTexts.map(text => `light(${text}, m, ${index ? "-n" : "n"}, v, ${localViewer}, base, gloss);`),
            separate ? "" : "base += gloss; gloss = vec3(0.0);",
            `${name} = clamp(vec4(base, m.diffuse.a), 0.0, 1.0); ${name}Gloss = clamp(gloss, 0.0, 1.0);`,
        ];
    };
    return [
        INPUTS, "out vec4 front; out vec3 frontGloss; out vec4 back; out vec3 backGloss; out vec2 at;", LIGHT_SIDE, "void main() {",
        `mat4 modelview = ${mat(modelview)}; vec4 eye = modelview * vec4(position, 1.0); vec3 v = eye.xyz; vec3 n = transpose(inverse(mat3(modelview))) * normal;`,
        unit ? "n = normalize(n);" : "", "Material m; vec3 base, gloss;", ...side(0, "front"),
        ...(twoSided ? side(1, "back") : ["back = front; backGloss = frontGloss;"]), `gl_Position = ${mat(FRUSTUM)} * eye; at = coordinates; }`,
    ].join("\n");
}

function lighting(): GuestScene {
    const random = new Random(5), states = Array.from({ length: PICTURES }, (_, i) => litState(random, i)), shape = vertices(random, i => (i & 8) !== 0), texels = random.texels();
    return {
        name: "fixed functions: lights, materials and both sides", tolerance: 2,
        draw(gl) {
            clear(gl);
            image(gl, 0, texels);
            drawReference(gl, shape, i => [litVertexText(states[i]),
                "in vec4 front; in vec3 frontGloss; in vec4 back; in vec3 backGloss; in vec2 at; uniform sampler2D texture0; out vec4 result;"
                    + " void main() { result = (gl_FrontFacing ? front : back) * texture(texture0, at); result.rgb = min(result.rgb + (gl_FrontFacing ? frontGloss : backGloss), 1.0); }"]);
        },
        guest(guest) {
            const { gl, call } = guest;
            clear(gl);
            image(gl, 0, texels);
            gl.enable(gl.TEXTURE_2D);
            useArrays(guest, shape);
            loadMatrix(guest, PROJECTION, FRUSTUM);
            gl.enable(LIGHTING);
            states.forEach(({ lights, first, materials, scene, twoSided, localViewer, separate, unit, tracking, modelview }, i) => {
                gl.disable(COLOR_MATERIAL);
                materials.forEach(({ ambient, diffuse, specular, emission, shininess }, side) => {
                    for (const [name, values] of [[AMBIENT, ambient], [DIFFUSE, diffuse], [SPECULAR, specular], [EMISSION, emission], [SHININESS, [shininess]]] as const) {
                        call("glMaterialfv", side ? BACK : FRONT, name, floats(guest, values));
                    }
                });
                if (tracking) {
                    call("glColorMaterial", ...tracking);
                    gl.enable(COLOR_MATERIAL);
                }
                for (let light = 0; light < 8; light++) gl.disable(LIGHT0 + light);
                loadMatrix(guest, MODELVIEW, IDENTITY);
                lights.forEach(({ ambient, diffuse, specular, position, direction, exponent, cutoff, attenuation }, light) => {
                    const name = LIGHT0 + first + light, [constant, linear, quadratic] = attenuation;
                    gl.enable(name);
                    for (const [parameter, values] of [
                        [AMBIENT, ambient], [DIFFUSE, diffuse], [SPECULAR, specular], [POSITION, position], [SPOT_DIRECTION, direction], [SPOT_EXPONENT, [exponent]],
                        [SPOT_CUTOFF, [cutoff]], [0x1207, [constant]], [0x1208, [linear]], [0x1209, [quadratic]],
                    ] as const) call("glLightfv", name, parameter, floats(guest, values));
                });
                call("glLightModelfv", LIGHT_MODEL_AMBIENT, floats(guest, scene));
                call("glLightModeli", LIGHT_MODEL_TWO_SIDE, +twoSided);
                call("glLightModeli", LIGHT_MODEL_LOCAL_VIEWER, +localViewer);
                call("glLightModeli", LIGHT_MODEL_COLOR_CONTROL, separate ? 0x81FA : 0x81F9);
                for (const name of [NORMALIZE, RESCALE_NORMAL]) toggle(guest, name, unit === name);
                loadMatrix(guest, MODELVIEW, modelview);
                place(gl, i);
                gl.drawArrays(gl.TRIANGLE_STRIP, i * 4, 4);
            });
        },
    };
}

// ---- Generated coordinates, fog and the second colour

const GENERATIONS = [0, OBJECT_LINEAR, EYE_LINEAR, SPHERE_MAP, REFLECTION_MAP, NORMAL_MAP], [EXP, EXP2, LINEAR] = [0x0800, 0x0801, 0x2601];
interface Placed {
    readonly modelview: number[]; readonly normalize: boolean; readonly fog: number; readonly fogValues: number[]; readonly fogColor: number[]; readonly givenFog: boolean; readonly sum: boolean;
    /** A 2D texture and a cube, with a mode and a plane for each of s, t, r and q. */
    readonly units: readonly { readonly modes: number[]; readonly planes: number[][]; readonly matrix: number[] }[];
}

function placedState(random: Random, i: number): Placed {
    const planes = (): number[][] => [0, 1, 2, 3].map(at => at === 3 ? [...random.numbers(3, -0.125, 0.125), 1.5] : random.numbers(4, -1, 1));
    const matrix = (): number[] => random.chance() ? IDENTITY : [...random.numbers(3, 0.5, 1), 0, ...random.numbers(3, -1, 1), random.number(0, 0.125), ...random.numbers(3, -1, 1), 0, ...random.numbers(3), 1];
    const first = GENERATIONS[i % GENERATIONS.length], second = random.pick([REFLECTION_MAP, NORMAL_MAP, OBJECT_LINEAR, EYE_LINEAR]);
    return {
        modelview: turned(random.number(-1, 1), 1), normalize: random.chance(), fog: random.pick([0, EXP, EXP2, LINEAR]), fogValues: [random.number(0.2, 0.6), random.number(0, 1), random.number(2, 4)],
        fogColor: random.numbers(4), givenFog: random.chance(), sum: random.chance(),
        units: [
            { modes: [first, first, 0, first === OBJECT_LINEAR || first === EYE_LINEAR ? first : 0], planes: planes(), matrix: matrix() },
            { modes: [second, second, second, 0], planes: planes(), matrix: matrix() },
        ],
    };
}

function placedVertexText({ modelview, normalize, units, givenFog }: Placed): string {
    const coordinate = ({ modes, planes }: Placed["units"][number], at: number): string => {
        const axis = "xyzw"[at];
        switch (modes[at]) {
            case OBJECT_LINEAR: return `dot(${vec(planes[at])}, object)`;
            case EYE_LINEAR: return `dot(${vec(planes[at])}, eye)`;
            case SPHERE_MAP: return `(r.${axis} / (2.0 * sqrt(r.x * r.x + r.y * r.y + (r.z + 1.0) * (r.z + 1.0))) + 0.5)`;
            case REFLECTION_MAP: return `r.${axis}`;
            case NORMAL_MAP: return `n.${axis}`;
            default: return at < 2 ? `coordinates.${axis}` : at === 3 ? "1.0" : "0.0";
        }
    };
    return [
        INPUTS, "out vec4 tint; out vec3 gloss; out vec4 at0; out vec4 at1; out float depth; void main() {",
        `mat4 modelview = ${mat(modelview)}; vec4 object = vec4(position, 1.0), eye = modelview * object; vec3 n = transpose(inverse(mat3(modelview))) * normal;`,
        normalize ? "n = normalize(n);" : "", "vec3 u = normalize(eye.xyz), r = u - 2.0 * n * dot(n, u);",
        ...units.map((unit, i) => `at${i} = ${mat(unit.matrix)} * vec4(${[0, 1, 2, 3].map(at => coordinate(unit, at)).join(", ")});`),
        `tint = color; gloss = secondary; depth = ${givenFog ? "fogCoordinate" : "eye.z"}; gl_Position = ${mat(FRUSTUM)} * eye; }`,
    ].join("\n");
}

function placedFragmentText({ fog, fogValues, fogColor, sum }: Placed): string {
    const [density, start, end] = fogValues.map(glsl);
    const factor = fog === EXP ? `exp(-${density} * z)` : fog === EXP2 ? `exp(-${density} * z * ${density} * z)` : `(${end} - z) / (${end} - ${start})`;
    return [
        "in vec4 tint; in vec3 gloss; in vec4 at0; in vec4 at1; in float depth; uniform sampler2D texture0; uniform samplerCube texture1; out vec4 result; void main() {",
        "result = tint * texture(texture0, at0.xy / at0.w); vec4 s = texture(texture1, at1.xyz); result = vec4(min(result.rgb + s.rgb, 1.0), result.a * s.a);",
        sum ? "result.rgb = min(result.rgb + gloss, 1.0);" : "",
        fog ? `float z = abs(depth); result.rgb = mix(${vec(fogColor.slice(0, 3))}, result.rgb, clamp(${factor}, 0.0, 1.0));` : "", "}",
    ].join("\n");
}

function cube(gl: SceneGL, unit: number, faces: readonly Uint8Array[]): void {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, gl.createTexture());
    faces.forEach((texels, face) => gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, 0, gl.RGBA, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, texels));
    for (const parameter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_CUBE_MAP, parameter, gl.NEAREST);
}

function placedTextures(): GuestScene {
    const random = new Random(9), states = Array.from({ length: PICTURES }, (_, i) => placedState(random, i)), shape = vertices(random);
    const flat = random.texels(), faces = Array.from({ length: 6 }, () => random.texels().map(value => value >> 1));
    return {
        name: "fixed functions: generated coordinates, a cube, fog and a second colour", tolerance: 3,
        draw(gl) {
            clear(gl);
            image(gl, 0, flat);
            cube(gl, 1, faces);
            drawReference(gl, shape, i => [placedVertexText(states[i]), placedFragmentText(states[i])]);
        },
        guest(guest) {
            const { gl, call } = guest;
            clear(gl);
            image(gl, 0, flat);
            gl.enable(gl.TEXTURE_2D);
            cube(gl, 1, faces);
            // The cube comes before a 2D texture that is on as well.
            for (const target of [gl.TEXTURE_CUBE_MAP, gl.TEXTURE_2D]) gl.enable(target);
            call("glTexEnvi", TEXTURE_ENV, TEXTURE_ENV_MODE, ADD);
            useArrays(guest, shape);
            loadMatrix(guest, PROJECTION, FRUSTUM);
            states.forEach(({ modelview, normalize, fog, fogValues, fogColor, givenFog, sum, units }, i) => {
                loadMatrix(guest, MODELVIEW, IDENTITY);
                units.forEach(({ modes, planes, matrix }, unit) => {
                    gl.activeTexture(gl.TEXTURE0 + unit);
                    modes.forEach((mode, at) => {
                        toggle(guest, TEXTURE_GEN_S + at, mode !== 0);
                        if (mode) call("glTexGeni", S + at, TEXTURE_GEN_MODE, mode);
                        if (mode === OBJECT_LINEAR || mode === EYE_LINEAR) call("glTexGenfv", S + at, mode === OBJECT_LINEAR ? OBJECT_PLANE : EYE_PLANE, floats(guest, planes[at]));
                    });
                    loadMatrix(guest, TEXTURE, matrix);
                });
                loadMatrix(guest, MODELVIEW, modelview);
                for (const [name, on] of [[NORMALIZE, normalize], [COLOR_SUM, sum], [FOG, fog !== 0]] as const) toggle(guest, name, on);
                if (fog) call("glFogi", FOG_MODE, fog);
                call("glFogi", FOG_COORD_SRC, givenFog ? FOG_COORD : FRAGMENT_DEPTH);
                [FOG_DENSITY, FOG_START, FOG_END].forEach((name, k) => call("glFogf", name, word(fogValues[k])));
                call("glFogfv", FOG_COLOR, floats(guest, fogColor));
                place(gl, i);
                gl.drawArrays(gl.TRIANGLE_STRIP, i * 4, 4);
            });
        },
    };
}

// ---- Together with programs of the guest

function halfFixed(isVertex: boolean): Scene {
    const random = new Random(21), shape = vertices(random), texels = random.texels(), modelview = turned(0.5, 1);
    const text = [`${INPUTS} out vec4 tint; out vec2 at; void main() { gl_Position = ${mat(FRUSTUM)} * (${mat(modelview)} * vec4(position, 1.0)); tint = ${isVertex ? "color.gbra" : "color"}; at = coordinates; }`,
        `in vec4 tint; in vec2 at; uniform sampler2D texture0; out vec4 result; void main() { result = tint * texture(texture0, at)${isVertex ? "" : ".bgra"}; }`] as const;
    return {
        name: isVertex ? "a vertex program in front of the fixed fragment functions" : "a fragment program behind the fixed vertex functions", tolerance: 2,
        draw(gl) {
            clear(gl);
            image(gl, 0, texels);
            drawReference(gl, shape, () => text);
        },
        guest(guest) {
            const { gl } = guest, target = isVertex ? VERTEX_PROGRAM : FRAGMENT_PROGRAM;
            clear(gl);
            image(gl, 0, texels);
            gl.enable(gl.TEXTURE_2D);
            useArrays(guest, shape);
            loadMatrix(guest, PROJECTION, FRUSTUM);
            loadMatrix(guest, MODELVIEW, modelview);
            loadProgram(guest, target, isVertex ? "!!ARBvp1.0 OPTION ARB_position_invariant; MOV result.color, vertex.color.yzxw; MOV result.texcoord, vertex.texcoord; END"
                : "!!ARBfp1.0 TEMP t; TEX t, fragment.texcoord, texture, 2D; MUL result.color, fragment.color, t.zyxw; END");
            gl.enable(target);
            for (let i = 0; i < PICTURES; i++) {
                place(gl, i);
                gl.drawArrays(gl.TRIANGLE_STRIP, i * 4, 4);
            }
        },
    };
}

/** The first pass writes depth, the others draw only where their own depth is equal. */
function sameDepth(): Scene {
    const random = new Random(33), shape = vertices(random), views = Array.from({ length: PICTURES }, () => turned(random.number(-1.2, 1.2), random.number(0.6, 1.1)));
    return {
        name: "a pass of a program meets the depth of the fixed functions, and the other way round", oneScale: true,
        draw(gl) {
            clear(gl);
            drawReference(gl, shape, i => [`${INPUTS} void main() { gl_Position = ${mat(FRUSTUM)} * (${mat(views[i])} * vec4(position, 1.0)); }`, "out vec4 result; void main() { result = vec4(0.75, 0.75, 0.25, 1.0); }"]);
        },
        guest(guest) {
            const { gl, call } = guest;
            clear(gl);
            useArrays(guest, shape);
            call("glDisableClientState", COLOR_ARRAY);
            loadProgram(guest, VERTEX_PROGRAM, "!!ARBvp1.0 OPTION ARB_position_invariant; MOV result.color, vertex.color; END");
            loadMatrix(guest, PROJECTION, FRUSTUM);
            gl.enable(gl.DEPTH_TEST);
            gl.depthFunc(gl.LEQUAL);
            for (const pass of [0, 1, 2]) {
                toggle(guest, VERTEX_PROGRAM, pass === 1);
                if (pass) {
                    gl.depthFunc(gl.EQUAL);
                    gl.enable(gl.BLEND);
                    gl.blendFunc(gl.ONE, gl.ONE);
                }
                call("glColor4f", ...(pass ? [0.25, 0.25, 0, 0] : [0.25, 0.25, 0.25, 1]).map(word));
                for (let i = 0; i < PICTURES; i++) {
                    loadMatrix(guest, MODELVIEW, views[i]);
                    place(gl, i);
                    gl.drawArrays(gl.TRIANGLE_STRIP, i * 4, 4);
                }
            }
        },
    };
}

/** Two triangles, two lines and two points, and which of them GL_FRONT_AND_BACK leaves. */
function withoutFaces(): Scene {
    const pixel = (at: number): number => (at + 0.5) / 32 - 1;
    const figures = [
        [4, [-0.75, -0.75, 0, -0.75, -0.75, 0, 0.75, 0.75, 0, 0.75, 0.75, 0]],
        [1, [pixel(4), pixel(40), pixel(60), pixel(40), pixel(50), pixel(2), pixel(50), pixel(30)]],
        [0, [pixel(8), pixel(52), pixel(20), pixel(9)]],
    ] as const;
    return {
        name: "fixed functions: lines and points have no faces to cull",
        draw(gl) {
            clear(gl);
            gl.useProgram(gl.program("in vec2 position; void main() { gl_Position = vec4(position, 0.0, 1.0); gl_PointSize = 1.0; }", "out vec4 result; void main() { result = vec4(1.0, 0.5, 0.25, 1.0); }", { position: 0 }));
            gl.enableVertexAttribArray(0);
            for (const [mode, positions] of figures.slice(1)) {
                gl.clientPointer(0, 2, gl.FLOAT, false, 0, Float32Array.from(positions));
                gl.drawArrays(mode, 0, positions.length / 2);
            }
        },
        guest({ gl, call }) {
            clear(gl);
            gl.enable(gl.CULL_FACE);
            gl.cullFace(gl.FRONT_AND_BACK);
            call("glColor3f", word(1), word(0.5), word(0.25));
            for (const [mode, positions] of figures) {
                call("glBegin", mode);
                for (let i = 0; i < positions.length; i += 2) call("glVertex2f", word(positions[i]), word(positions[i + 1]));
                call("glEnd");
            }
        },
    };
}

export const FIXED_FUNCTIONS: readonly Scene[] = [    ...bothWays({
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
            const { gl, call } = guest;
            clear(gl);
            texture(gl, 0, RAMP);
            texture(gl, 1, STRIPES);
            const plane = (coordinate: number, name: number, ...values: number[]): number => call("glTexGenfv", coordinate, name, floats(guest, values));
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
    }),
    ...bothWays({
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
    }),
    ...bothWays(plainEnvironments(1)), ...bothWays(plainEnvironments(2)),
    ...bothWays(combinations(1, false)), ...bothWays(combinations(2, false)), combinations(2, true),
    ...bothWays(withoutFaces()), ...bothWays(lighting()), placedTextures(), laterBlending(),
    halfFixed(true), halfFixed(false), sameDepth(),
];
