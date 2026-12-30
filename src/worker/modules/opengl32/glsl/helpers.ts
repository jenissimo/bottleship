/** WGSL functions for what GLSL has and WGSL lacks. Each is added to a module when something calls it. */

import type { WgslTypes } from "./layout";
import { vectorType, type GlslType, type MatrixType } from "./types";

const COLUMNS = [0, 1, 2, 3];
const times = <T>(count: number, make: (i: number) => T): T[] => COLUMNS.slice(0, count).map(make);

/** Bits of a sampler's `bsTex…` constant, which the pipeline sets from the texture's state. */
export const TEXTURE_FLAG = {
    /** `GL_CLAMP_TO_BORDER` along s, t, r; the GPU sampler clamps to the edge there. */
    borderS: 1, borderT: 2, borderR: 4,
    lodBias: 8,
    nearest: 16,
    /** The swizzle bits hold something other than red, green, blue, alpha. */
    swizzle: 32,
    /** The texture has depth values. The GPU does not filter them for a sampler that does not compare. */
    depth: 64,
    /** The texture asks for it: the shader filters. */
    linearDepth: 128,
    /** Four selectors of 3 bits: 0 to 3 a component, 4 zero, 5 one. */
    swizzleShift: 8,
    /** Compare function of a depth texture, in the order of the GL enumerants. */
    compareShift: 20,
} as const;

/** Gives a sample the order that the swizzle bits of `f` describe. */
export const SWIZZLE_FUNCTION = "fn bsSwizzle(c: vec4f, f: u32) -> vec4f {\n    let s = array<f32, 8>(c.x, c.y, c.z, c.w, 0.0f, 1.0f, 0.0f, 1.0f);\n"
    + `    return vec4f(${COLUMNS.map(i => `s[(f >> ${TEXTURE_FLAG.swizzleShift + i * 3}u) & 7u]`).join(", ")});\n}`;

/**
 * How much of a sample is texture and not border. With an edge-clamped sampler this is what
 * filtering across a real border gives: exact while magnifying, one pixel wide when minifying.
 */
export function borderFunction(dims: 2 | 3): string {
    const t = `vec${dims}f`;
    return `fn bsInside${dims}(uv: ${t}, size: ${t}, footprint: ${t}, f: u32) -> f32 {\n`
        + `    let d = (0.5f - abs(uv - 0.5f)) * size / max(footprint, ${t}(1.0f));\n`
        + `    let soft = clamp(d + 0.5f, ${t}(0.0f), ${t}(1.0f));\n`
        + `    let w = select(soft, step(${t}(0.0f), d), (f & ${TEXTURE_FLAG.nearest}u) != 0u);\n`
        + `    let axis = select(${t}(1.0f), w, (vec${dims}u(f) & vec${dims}u(1u, 2u${dims === 3 ? ", 4u" : ""})) != vec${dims}u());\n`
        + `    return axis.x * axis.y${dims === 3 ? " * axis.z" : ""};\n}`;
}

/** Four depth values, taken from the middle between them so that rounding cannot choose others, and mixed as a linear filter does. */
export const LINEAR_DEPTH_FUNCTION = "fn bsLinearDepth(t: texture_2d<f32>, s: sampler, uv: vec2f) -> vec4f {\n"
    + "    let size = vec2f(textureDimensions(t));\n    let place = uv * size - 0.5f;\n    let first = floor(place);\n    let part = place - first;\n"
    + "    let near = textureGather(0, t, s, (first + 1.0f) / size);\n"
    + "    return vec4f(mix(mix(near.w, near.z, part.x), mix(near.x, near.y, part.x), part.y), 0.0f, 0.0f, 1.0f);\n}";

export class HelperLibrary {
    private readonly functions = new Map<string, string>();

    constructor(private readonly types: WgslTypes) {}

    get text(): string {
        return [...this.functions.values()].join("\n");
    }

    add(name: string, make: () => string): string {
        if (!this.functions.has(name)) {
            // Reserves the place first: a helper's text can ask for other helpers.
            this.functions.set(name, "");
            this.functions.set(name, make());
        }
        return name;
    }

    private overFloats(base: string, type: GlslType, make: (name: string, wgsl: string, size: number) => string): string {
        const size = type.kind === "vector" ? type.size : 1;
        const name = `${base}${size}`;
        return this.add(name, () => make(name, this.types.value(vectorType("float", size)), size));
    }

    mod(type: GlslType): string {
        return this.overFloats("bsMod", type, (name, t) =>
            `fn ${name}(x: ${t}, y: ${t}) -> ${t} { return x - y * floor(x / y); }`);
    }

    /** WGSL's own rejects constant edges that are not ascending. */
    smoothstep(type: GlslType): string {
        return this.overFloats("bsSmoothstep", type, (name, t) =>
            `fn ${name}(a: ${t}, b: ${t}, x: ${t}) -> ${t} {\n`
            + `    let t = clamp((x - a) / (b - a), ${t}(0.0f), ${t}(1.0f));\n    return t * t * (3.0f - 2.0f * t);\n}`);
    }

    /** `isnan` for ">" and `isinf` for "==": the exponent is full in both. */
    floatClass(type: GlslType, compare: ">" | "=="): string {
        return this.overFloats(compare === ">" ? "bsIsNan" : "bsIsInf", type, (name, t, size) => {
            const [bits, result] = size === 1 ? ["u32", "bool"] : [`vec${size}u`, `vec${size}<bool>`];
            return `fn ${name}(x: ${t}) -> ${result} { return (bitcast<${bits}>(x) & ${bits}(0x7fffffffu)) ${compare} ${bits}(0x7f800000u); }`;
        });
    }

    /** An infinity or a NaN; WGSL refuses them in constant expressions. */
    floatFromBits(): string {
        return this.add("bsFloat", () =>
            "var<private> bsZero: u32 = 0u;\nfn bsFloat(bits: u32) -> f32 { return bitcast<f32>(bits ^ bsZero); }");
    }

    fillMatrix({ cols, rows }: MatrixType): string {
        const name = `bsFill${cols}${rows}`;
        return this.add(name, () => `fn ${name}(s: f32) -> mat${cols}x${rows}f {\n    let c = vec${rows}f(s);\n`
            + `    return mat${cols}x${rows}f(${times(cols, () => "c").join(", ")});\n}`);
    }

    /** `*` and `/` component by component. */
    matrixEach({ cols, rows }: MatrixType, operator: "*" | "/"): string {
        const name = `bs${operator === "*" ? "Mul" : "Div"}Each${cols}${rows}`;
        const t = `mat${cols}x${rows}f`;
        return this.add(name, () =>
            `fn ${name}(a: ${t}, b: ${t}) -> ${t} { return ${t}(${times(cols, i => `a[${i}] ${operator} b[${i}]`).join(", ")}); }`);
    }

    /** Columns are the first argument scaled by the components of the second. */
    outerProduct({ cols, rows }: MatrixType): string {
        const name = `bsOuter${cols}${rows}`;
        return this.add(name, () => `fn ${name}(c: vec${rows}f, r: vec${cols}f) -> mat${cols}x${rows}f {`
            + ` return mat${cols}x${rows}f(${times(cols, i => `c * r[${i}]`).join(", ")}); }`);
    }

    inverse({ cols: size }: MatrixType): string {
        const name = `bsInverse${size}`;
        return this.add(name, () => {
            const t = `mat${size}x${size}f`;
            const head = `fn ${name}(m: ${t}) -> ${t} {\n`;
            if (size === 2) return `${head}    return mat2x2f(m[1][1], -m[0][1], -m[1][0], m[0][0]) * (1.0f / determinant(m));\n}`;
            if (size === 3) {
                return `${head}    let a = cross(m[1], m[2]);\n    let b = cross(m[2], m[0]);\n    let c = cross(m[0], m[1]);\n`
                    + "    return transpose(mat3x3f(a, b, c)) * (1.0f / dot(m[0], a));\n}";
            }
            // Pairs of 2x2 minors, as in the Laplace expansion over the first two and last two columns.
            const minor = (a: number, b: number, i: number, j: number): string => `m[${a}][${i}] * m[${b}][${j}] - m[${a}][${j}] * m[${b}][${i}]`;
            const pairs = [[0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 3]] as const;
            const s = pairs.map(([i, j], k) => `    let s${k} = ${minor(0, 1, i, j)};\n    let c${k} = ${minor(2, 3, i, j)};\n`).join("");
            const row = (sign: number, a: string, b: string, c: string): string => `${sign < 0 ? "-" : ""}(${a} - ${b} + ${c})`;
            const entries: string[] = [];
            const pairOf = (i: number, j: number): number => pairs.findIndex(([a, b]) => a === i && b === j);
            for (let column = 0; column < 4; column++) for (let r = 0; r < 4; r++) {
                // Entry (column, r) of the inverse is the cofactor of (r, column).
                const [x, y, z] = COLUMNS.filter(i => i !== column);
                const other = r ^ 1;
                const letter = r < 2 ? "c" : "s";
                const sign = ((r + column) & 1 ? -1 : 1);
                entries.push(row(sign,
                    `m[${other}][${x}] * ${letter}${pairOf(y, z)}`,
                    `m[${other}][${y}] * ${letter}${pairOf(x, z)}`,
                    `m[${other}][${z}] * ${letter}${pairOf(x, y)}`));
            }
            return `${head}${s}    let d = s0 * c5 - s1 * c4 + s2 * c3 + s3 * c2 - s4 * c1 + s5 * c0;\n`
                + `    return mat4x4f(\n        ${entries.join(",\n        ")}\n    ) * (1.0f / d);\n}`;
        });
    }

    /** Equality of matrices, arrays and structs. */
    equal(type: GlslType, key: string): string {
        const name = `bsEqual_${key}`;
        return this.add(name, () => {
            const t = this.types.value(type);
            const parts = type.kind === "matrix" ? times(type.cols, i => [`[${i}]`, vectorType("float", type.rows)] as const)
                : type.kind === "array" ? Array.from({ length: type.length ?? 0 }, (_, i) => [`[${i}]`, type.element] as const)
                    : type.kind === "struct" ? type.fields.map(field => [`.m_${field.name}`, field.type] as const) : [];
            const tests = parts.map(([suffix, part], i) => this.equality(part, `a${suffix}`, `b${suffix}`, `${key}_${i}`));
            return `fn ${name}(a: ${t}, b: ${t}) -> bool { return ${tests.join(" && ")}; }`;
        });
    }

    equality(type: GlslType, a: string, b: string, key: string): string {
        if (type.kind === "scalar") return `(${a} == ${b})`;
        if (type.kind === "vector") return `all(${a} == ${b})`;
        return `${this.equal(type, key)}(${a}, ${b})`;
    }

    /** `glAlphaFunc` and `GL_TEXTURE_COMPARE_FUNC` numbering: 0 never to 7 always. */
    compare(): string {
        return this.add("bsCompare", () =>
            "fn bsCompare(a: f32, b: f32, f: u32) -> bool {\n    switch f {\n"
            + ["false", "a < b", "a == b", "a <= b", "a > b", "a != b", "a >= b"]
                .map((test, i) => `        case ${i}u: { return ${test}; }\n`).join("")
            + "        default: { return true; }\n    }\n}");
    }

    swizzle(): string {
        return this.add("bsSwizzle", () => SWIZZLE_FUNCTION);
    }

    linearDepth(): string {
        return this.add("bsLinearDepth", () => LINEAR_DEPTH_FUNCTION);
    }

    borderWeight(dims: 2 | 3): string {
        return this.add(`bsInside${dims}`, () => borderFunction(dims));
    }
}
