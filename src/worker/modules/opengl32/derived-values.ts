/**
 * Vectors of a program's default block that follow the context: `state.*`, `program.env` and
 * `program.local` of assembly programs, and the matrices that GLSL knows by `gl_` names. A link
 * finds the place and the source of each; a draw brings the values up to date.
 */

import { stateSource, type StateName, type StateSource } from "./arb";
import { mat4Multiply, type OpenGLContext } from "./context";
import type { GLExecutable, GLUniform } from "./uniforms";

/** Vectors that a program reads and a call sets. As bits, so that every value arrives as it was given. */
export interface ParameterVectors { words: Uint32Array; floats: Float32Array }

/** Neighbouring vectors that come from one source. */
export interface DerivedRun {
    /** Place of the first one, in dwords of the default block. */
    readonly at: number;
    readonly count: number;
    /** What holds their current bits, and the place there. */
    readonly read: (ctx: OpenGLContext) => Uint32Array;
    readonly first: number;
}

/** @transient(values of one run, written before every read) */
const values = new Float32Array(16);
/** @transient(the bits of the same values) */
const bits = new Uint32Array(values.buffer);

/** Brings the default block up to date before a draw. */
export function updateDerived(ctx: OpenGLContext, executable: GLExecutable): void {
    const { words, derived } = executable;
    let changed = 0;
    for (let i = 0; i < derived.length; i++) {
        const { at, count, read, first } = derived[i], source = read(ctx);
        for (let k = 0; k < count * 4; k++) {
            changed |= words[at + k] ^ source[first + k];
            words[at + k] = source[first + k];
        }
    }
    if (changed) executable.version++;
}

export const parameterRun = (at: number, count: number, vectors: ParameterVectors, index: number): DerivedRun =>
    ({ at, count, read: () => vectors.words, first: index * 4 });

export function stateRun(at: number, count: number, source: StateSource): DerivedRun {
    const { name, index, back } = source;
    if (isMatrix(name)) return { at, count, read: matrixReader(name, source, count), first: 0 };
    const reader = VECTORS[name];
    return { at, count, first: 0, read: ctx => { reader(ctx, index, back); return bits; } };
}

// ---- Vectors

function put(x: number, y: number, z: number, w: number): void {
    values[0] = x;
    values[1] = y;
    values[2] = z;
    values[3] = w;
}

const copy = (from: ArrayLike<number>, at = 0): void => put(from[at], from[at + 1], from[at + 2], from[at + 3]);
/** Of a light and a material, which gives the alpha. */
const product = (light: Float32Array, material: Float32Array): void =>
    put(light[0] * material[0], light[1] * material[1], light[2] * material[2], material[3]);

const ambientOf = (ctx: OpenGLContext, back: boolean): Float32Array => back ? ctx.materialBackAmbient : ctx.materialFrontAmbient;
const diffuseOf = (ctx: OpenGLContext, back: boolean): Float32Array => back ? ctx.materialBackDiffuse : ctx.materialFrontDiffuse;
const specularOf = (ctx: OpenGLContext, back: boolean): Float32Array => back ? ctx.materialBackSpecular : ctx.materialFrontSpecular;
const emissionOf = (ctx: OpenGLContext, back: boolean): Float32Array => back ? ctx.materialBackEmission : ctx.materialFrontEmission;

/** The half angle of a light and a viewer that are both infinitely far away. */
function halfAngle([x, y, z]: Float32Array): void {
    const toLight = 1 / (Math.hypot(x, y, z) || 1);
    const hx = x * toLight, hy = y * toLight, hz = z * toLight + 1;
    const length = 1 / (Math.hypot(hx, hy, hz) || 1);
    put(hx * length, hy * length, hz * length, 1);
}

type MatrixName = Extract<StateName, `matrix.${string}`>;
const isMatrix = (name: StateName): name is MatrixName => name.startsWith("matrix.");

const VECTORS: Readonly<Record<Exclude<StateName, MatrixName>, (ctx: OpenGLContext, index: number, back: boolean) => void>> = {
    "material.ambient": (ctx, _, back) => copy(ambientOf(ctx, back)),
    "material.diffuse": (ctx, _, back) => copy(diffuseOf(ctx, back)),
    "material.specular": (ctx, _, back) => copy(specularOf(ctx, back)),
    "material.emission": (ctx, _, back) => copy(emissionOf(ctx, back)),
    "material.shininess": (ctx, _, back) => put(back ? ctx.materialBackShininess : ctx.materialFrontShininess, 0, 0, 1),
    "light.ambient": (ctx, index) => copy(ctx.lights[index].ambient),
    "light.diffuse": (ctx, index) => copy(ctx.lights[index].diffuse),
    "light.specular": (ctx, index) => copy(ctx.lights[index].specular),
    "light.position": (ctx, index) => copy(ctx.lights[index].position),
    "light.attenuation": (ctx, index) => {
        const { constantAttenuation, linearAttenuation, quadraticAttenuation, spotExponent } = ctx.lights[index];
        put(constantAttenuation, linearAttenuation, quadraticAttenuation, spotExponent);
    },
    "light.spot": (ctx, index) => {
        const { spotDirection, spotCutoff } = ctx.lights[index];
        put(spotDirection[0], spotDirection[1], spotDirection[2], Math.cos(spotCutoff * Math.PI / 180));
    },
    "light.half": (ctx, index) => halfAngle(ctx.lights[index].position),
    "lightmodel.ambient": ctx => copy(ctx.lightModelAmbient),
    "lightmodel.scenecolor": (ctx, _, back) => {
        const { lightModelAmbient: light } = ctx, ambient = ambientOf(ctx, back), emission = emissionOf(ctx, back);
        put(light[0] * ambient[0] + emission[0], light[1] * ambient[1] + emission[1], light[2] * ambient[2] + emission[2], diffuseOf(ctx, back)[3]);
    },
    "lightprod.ambient": (ctx, index, back) => product(ctx.lights[index].ambient, ambientOf(ctx, back)),
    "lightprod.diffuse": (ctx, index, back) => product(ctx.lights[index].diffuse, diffuseOf(ctx, back)),
    "lightprod.specular": (ctx, index, back) => product(ctx.lights[index].specular, specularOf(ctx, back)),
    "texgen.eye.s": (ctx, index) => copy(ctx.textureGeneration[index].coordinates[0].eyePlane),
    "texgen.eye.t": (ctx, index) => copy(ctx.textureGeneration[index].coordinates[1].eyePlane),
    "texgen.eye.r": (ctx, index) => copy(ctx.textureGeneration[index].coordinates[2].eyePlane),
    "texgen.eye.q": (ctx, index) => copy(ctx.textureGeneration[index].coordinates[3].eyePlane),
    "texgen.object.s": (ctx, index) => copy(ctx.textureGeneration[index].coordinates[0].objectPlane),
    "texgen.object.t": (ctx, index) => copy(ctx.textureGeneration[index].coordinates[1].objectPlane),
    "texgen.object.r": (ctx, index) => copy(ctx.textureGeneration[index].coordinates[2].objectPlane),
    "texgen.object.q": (ctx, index) => copy(ctx.textureGeneration[index].coordinates[3].objectPlane),
    "texenv.color": (ctx, index) => copy(ctx.textureUnits[index].envColor),
    "fog.color": ctx => copy(ctx.fogColor),
    "fog.params": ({ fogDensity, fogStart, fogEnd }) => put(fogDensity, fogStart, fogEnd, 1 / (fogEnd - fogStart)),
    "clip.plane": (ctx, index) => copy(ctx.clipPlanes, index * 4),
    // Without glPointParameter*: from 0 to the one size that is drawn, a fade threshold of 1, no attenuation.
    "point.size": ctx => put(ctx.pointSize, 0, 1, 1),
    "point.attenuation": () => put(1, 0, 0, 1),
    "depth.range": ({ depthRangeNear, depthRangeFar }) => put(depthRangeNear, depthRangeFar, depthRangeFar - depthRangeNear, 1),
};

// ---- Matrices

/** @transient(modelview-projection matrix of one read) */
const combined = new Float32Array(16);
/** @transient(inverse matrix of one read) */
const inverted = new Float32Array(16);

const top = ({ stack, top }: OpenGLContext["modelviewStack"]): Float32Array => stack[top];

const MATRICES: Readonly<Record<MatrixName, (ctx: OpenGLContext, index: number) => Float32Array>> = {
    "matrix.modelview": ctx => top(ctx.modelviewStack),
    "matrix.projection": ctx => top(ctx.projectionStack),
    "matrix.texture": (ctx, index) => top(ctx.textureStacks[index]),
    "matrix.program": (ctx, index) => top(ctx.programStacks[index]),
    "matrix.mvp": ctx => {
        mat4Multiply(combined, top(ctx.projectionStack), top(ctx.modelviewStack));
        return combined;
    },
};

/** The inverse of `m`, or zeros when there is none. */
function invert(m: Float32Array): Float32Array {
    const a = m[0] * m[5] - m[1] * m[4], b = m[0] * m[6] - m[2] * m[4], c = m[0] * m[7] - m[3] * m[4];
    const d = m[1] * m[6] - m[2] * m[5], e = m[1] * m[7] - m[3] * m[5], f = m[2] * m[7] - m[3] * m[6];
    const g = m[8] * m[13] - m[9] * m[12], h = m[8] * m[14] - m[10] * m[12], i = m[8] * m[15] - m[11] * m[12];
    const j = m[9] * m[14] - m[10] * m[13], k = m[9] * m[15] - m[11] * m[13], l = m[10] * m[15] - m[11] * m[14];
    const determinant = a * l - b * k + c * j + d * i - e * h + f * g;
    const s = determinant ? 1 / determinant : 0;
    inverted[0] = (m[5] * l - m[6] * k + m[7] * j) * s;
    inverted[1] = (m[2] * k - m[1] * l - m[3] * j) * s;
    inverted[2] = (m[13] * f - m[14] * e + m[15] * d) * s;
    inverted[3] = (m[10] * e - m[9] * f - m[11] * d) * s;
    inverted[4] = (m[6] * i - m[4] * l - m[7] * h) * s;
    inverted[5] = (m[0] * l - m[2] * i + m[3] * h) * s;
    inverted[6] = (m[14] * c - m[12] * f - m[15] * b) * s;
    inverted[7] = (m[8] * f - m[10] * c + m[11] * b) * s;
    inverted[8] = (m[4] * k - m[5] * i + m[7] * g) * s;
    inverted[9] = (m[1] * i - m[0] * k - m[3] * g) * s;
    inverted[10] = (m[12] * e - m[13] * c + m[15] * a) * s;
    inverted[11] = (m[9] * c - m[8] * e - m[11] * a) * s;
    inverted[12] = (m[5] * h - m[4] * j - m[6] * g) * s;
    inverted[13] = (m[0] * j - m[1] * h + m[2] * g) * s;
    inverted[14] = (m[13] * b - m[12] * d - m[14] * a) * s;
    inverted[15] = (m[8] * d - m[9] * b + m[10] * a) * s;
    return inverted;
}

/** `count` rows of the matrix from `row` on; the matrices of the context are stored by columns. */
function matrixReader(name: MatrixName, { index, modifier, row }: StateSource, count: number): (ctx: OpenGLContext) => Uint32Array {
    const matrix = MATRICES[name];
    const isInverse = modifier === "inverse" || modifier === "invtrans";
    const isTransposed = modifier === "transpose" || modifier === "invtrans";
    return ctx => {
        const m = isInverse ? invert(matrix(ctx, index)) : matrix(ctx, index);
        for (let r = 0; r < count; r++) {
            for (let k = 0; k < 4; k++) values[r * 4 + k] = isTransposed ? m[(row + r) * 4 + k] : m[k * 4 + row + r];
        }
        return bits;
    };
}

const MATRIX_UNIFORM = /^gl_(ModelViewProjection|ModelView|Projection|Texture|Normal)Matrix(Inverse)?(Transpose)?(?:\[0\])?$/;
const MATRIX_NAMES: Readonly<Record<string, MatrixName>> = {
    ModelViewProjection: "matrix.mvp", ModelView: "matrix.modelview", Projection: "matrix.projection", Texture: "matrix.texture", Normal: "matrix.modelview",
};

/** The built-in matrices of GLSL. A column of a matrix is a row of the transposed one. */
export function matrixUniformRuns(uniforms: readonly GLUniform[]): DerivedRun[] {
    return uniforms.flatMap(({ name, block, arraySize, offset, stride, columns }) => {
        const [, matrix, inverse, transpose] = MATRIX_UNIFORM.exec(name) ?? [];
        if (!matrix || block >= 0) return [];
        const modifier = matrix === "Normal" ? "inverse" : inverse ? (transpose ? "inverse" : "invtrans") : transpose ? "" : "transpose";
        return Array.from({ length: arraySize }, (_, i) => stateRun(offset + i * stride, columns, { ...stateSource(MATRIX_NAMES[matrix], i), modifier }));
    });
}
