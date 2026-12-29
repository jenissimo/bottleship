/**
 * Shaders whose results the browser's own GLSL compiler (WebGL2) decides. `source` goes through our
 * translator, GLSL or ARB assembly; `reference` is the GLSL ES 3.00 text for WebGL2 where the two have to differ.
 */

import type { StateName } from "../../src/worker/modules/opengl32/arb";

export type UniformValue = readonly number[];

export interface DifferentialCase {
    readonly name: string;
    readonly source: string;
    readonly reference?: string;
    readonly vertex?: string;
    readonly referenceVertex?: string;
    readonly uniforms?: Readonly<Record<string, UniformValue>>;
    /** std140 bytes of a block as floats, or integers where `ints` lists the index. */
    readonly blocks?: Readonly<Record<string, readonly number[]>>;
    /** State bits of a sampler's constant, by uniform name, for the translated program only. */
    readonly flags?: Readonly<Record<string, number>>;
    /** GL state an assembly program reads, by the name of its source. */
    readonly state?: Readonly<Partial<Record<StateName, UniformValue>>>;
    readonly border?: readonly number[];
    readonly lodBias?: number;
    readonly nearest?: boolean;
    readonly tolerance?: number;
}

export const ES = "#version 300 es\nprecision highp float; precision highp int; precision highp sampler2D; precision highp sampler3D;"
    + " precision highp samplerCube; precision highp sampler2DArray; precision highp sampler2DShadow; precision highp samplerCubeShadow;\n";

export const FULLSCREEN = `${ES}
out vec2 uv;
void main() {
    vec2 corner = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
    uv = corner * 0.5 + 0.5;
    gl_Position = vec4(corner, 0.25, 1.0);
}`;

/** `head` is global scope, `body` sets `color`; both compilers get the same text. */
const both = (name: string, body: string, head = "", extra: Partial<DifferentialCase> = {}): DifferentialCase => ({
    name, source: `${ES}in vec2 uv; out vec4 color;\n${head}\nvoid main() {\n${body}\n}`, ...extra,
});

/** Desktop GLSL for us, the ES spelling of the same for WebGL2. */
const desktop = (name: string, source: string, body: string, head = "", extra: Partial<DifferentialCase> = {}): DifferentialCase => ({
    name, source, reference: `${ES}in vec2 uv; out vec4 color;\n${head}\nvoid main() {\n${body}\n}`, ...extra,
});

const MAT4 = [0.5, 1, -2, 3, 0.25, 2, 1, -1, 4, 0.5, 1.5, 2, -1, 3, 0.75, 1];

export const DIFFERENTIAL_CASES: readonly DifferentialCase[] = [
    both("interpolation", "color = vec4(uv, uv.x * uv.y, 1.0);"),
    both("side effects keep their order", `
        int i = 1;
        float list[4] = float[4](uv.x, 2.0, 3.0, 4.0);
        float a = list[i++] + list[i] * float(i++);
        list[i] = list[i - 1] += 10.0;
        float b = float(i--) - float(--i);
        color = vec4(a, b, list[2], list[3] + float(i));`),
    both("short circuit and ?: with effects", `
        float n = 0.0;
        bool a = uv.x > 0.5 && (n += 1.0) > 0.0;
        bool b = uv.y > 0.5 || (n += 10.0) > 0.0;
        float c = a ? (n += 100.0) : b ? (n -= 100.0) : (n *= 2.0);
        color = vec4(n, c, a, b);`),
    both("comma, nested assignment and swizzle targets", `
        vec4 v = vec4(uv, 1.0, 2.0), w;
        v.wz = v.xy = (v.x += 0.5, v.yx * 2.0);
        w = v; w.xyz *= v.zyx; w.zx += 1.0; w[1] -= v.w;
        color = w;`),
    both("out and inout arguments", "vec4 v = vec4(uv, 3.0, 4.0); float k = 2.0; twist(v.zx, v, k); spread(k, k, v[1]); color = v + k;", `
        void twist(inout vec2 a, in vec4 b, out float c) { a = a.yx + b.xy; c = a.x; a.x *= 2.0; }
        void spread(in float a, out float b, inout float c) { b = a + 1.0; c += a * b; }`),
    both("globals written by calls inside expressions", "color = vec4(state + bump(1.0) * state, bump(2.0) - bump(3.0), state, uv.x);",
        "float state = 1.0; float bump(float by) { state += by; return state * 2.0; }"),
    both("loops with break, continue and nested scopes", `
        float s = 0.0;
        for (int i = 0; i < 10; i++) { if (i == 3) continue; if (float(i) > uv.x * 9.0) break; for (int i = 0; i < 2; ++i) s += float(i) + 0.5; s += float(i); }
        int n = 0; do { n += 2; if (n == 4) continue; s += 0.25; } while (n < 7);
        while (n > 0) { n -= 3; s *= 1.5; }
        color = vec4(s, n, 0, 1);`),
    both("switch with fall through", `
        float s = 0.0;
        for (int i = 0; i < 6; i++) {
            switch (i) { case 0: s += 1.0; case 1: s += 2.0; break; case 3: if (uv.x > 0.5) break; s += 4.0; default: s *= 2.0; case 5: s += 0.5; }
        }
        color = vec4(s);`),
    both("early returns", "color = vec4(f(uv.x), f(uv.y * 3.0), g(4), g(9));", `
        float f(float x) { if (x > 2.0) return 1.0; else if (x > 0.5) { for (;;) { x *= 1.5; if (x > 4.0) return x; } } return -x; }
        int g(int n) { while (true) { if (n % 5 == 0) return n; n++; } return 0; }`),
    both("matrix arithmetic", `
        mat3 a = mat3(m), b = transpose(a);
        mat2 c = mat2(1.0, uv.x, uv.y, 4.0);
        a += b; b = a * b; b -= 1.5; a /= 2.0; a = 1.0 / a; c++; c = -c * c;
        color = vec4(b * vec3(uv, 1.0), 1.0) * m + (m * vec4(a[1], c[0][1])) + vec4(c * uv, determinant(b), float(a == b) + 2.0 * float(a != b));`,
    "uniform mat4 m;", { uniforms: { m: MAT4 }, tolerance: 1e-3 }),
    both("matrix constructors and element writes", `
        mat4 a = mat4(uv.x); a[2] = vec4(uv, 1, 2); a[3][1] = 5.0; a[1].zw = uv; int i = int(uv.x * 3.99); a[i][3 - i] += 7.0;
        mat3x2 b = mat3x2(uv, 1.0, 2.0, vec2(3.0)); mat2x4 c = mat2x4(vec3(uv, 1.0), vec4(2.0), uv.y); mat4 d = mat4(mat2(b));
        color = a * vec4(1.0, 2.0, 3.0, 4.0) + vec4(b * vec3(1, 2, 3), c[1].zw) + d * vec4(uv, 1.0, 1.0) + vec4(c[0]);`),
    both("inverse", "mat4 i = inverse(m); color = i[0] + i[1] * 2.0 + i[2] * 3.0 + i[3] * 4.0 + vec4(inverse(mat3(m))[1], inverse(mat2(m))[1][0]) + m * i * vec4(uv, 1.0, 1.0);",
        "uniform mat4 m;", { uniforms: { m: MAT4 }, tolerance: 1e-3 }),
    both("outer product and component product", "mat3x2 o = outerProduct(uv, vec3(1, 2, 3)); mat2 p = matrixCompMult(mat2(o), mat2(1, 2, 3, 4)); color = vec4(o[2], p[1]) + p[0].xyxy;"),
    both("integers", `
        int a = int(uv.x * 100.0) - 50; uint b = uint(uv.y * 1000.0) + 4000000000u; ivec3 c = ivec3(a, 7, -9);
        a = (a << 3) ^ (a >> 1) | 5; b = b >> 4u & 0xffffu; c %= 4; c = ~c + c / 2; b += uint(-1);
        color = vec4(a, b % 1000u, c.x * c.y, c.z) + vec4(uvec4(ivec4(-2)) >> 30u);`),
    both("vectors of bool", `
        bvec4 a = lessThan(vec4(uv, uv.yx), vec4(0.5)); bvec4 b = not(a); bvec2 c = equal(a.xy, b.zw);
        color = vec4(a) + vec4(b) * 2.0 + vec4(any(c), all(a.xz), a == b, a.x ^^ c.y) + mix(vec4(1), vec4(2), a);`),
    both("scalar and vector functions", `
        vec4 v = vec4(uv, uv * 2.0) - 0.7;
        color = mod(v, 0.3) + mod(v, vec4(0.2, 0.3, -0.4, 0.5)) + sign(v) + fract(v) + floor(v * 3.0) + ceil(v) + trunc(v * 2.0);
        color += min(v, 0.1) + max(v, v.yxwz) + clamp(v, -0.2, 0.3) + step(0.1, v) + smoothstep(-0.5, 0.5, v) + smoothstep(vec4(0.5), vec4(-0.5), v);
        color += mix(v, v.wzyx, 0.25) + mix(v, v.wzyx, abs(v)) + roundEven(v * 5.0) + inversesqrt(abs(v) + 1.0) + exp2(v) + log(abs(v) + 0.5);`, "", { tolerance: 1e-3 }),
    both("geometric functions", `
        vec3 a = vec3(uv, 1.0) - 0.4, b = normalize(vec3(uv.y, -1.0, uv.x));
        float whole; float part = modf(a.x * 7.0, whole);
        color = vec4(cross(a, b) + reflect(a, b) + refract(normalize(a), b, 0.8) + faceforward(a, b, a), dot(a, b) + length(a) + distance(a, b));
        color += vec4(part, whole, atan(a.x, b.y), atan(a.z) + reflect(a.x, 1.0) + dot(a.x, a.y) + length(a.x) + normalize(a.y) + refract(1.0, -1.0, 0.5));`),
    both("trigonometry", "vec2 v = uv * 2.0 - 1.0; color = vec4(sin(v), cos(v)) + vec4(tan(v), asin(v)) + vec4(acos(v), sinh(v)) + vec4(tanh(v), radians(v)) + vec4(degrees(v), acosh(v + 3.0));", "", { tolerance: 1e-3 }),
    both("bits of floats", "int i = floatBitsToInt(uv.x + 1.0); color = vec4(intBitsToFloat(i ^ 0x400000), float(isnan(0.0 / uv.x * 0.0)), float(isinf(uv.x)), uintBitsToFloat(0x3fc00000u));"),
    both("constants", "color = vec4(LIST[int(uv.x * 2.99)], NESTED[1].v, float(COUNT)) * SCALE;", `
        struct S { vec2 v; int k; };
        const float LIST[3] = float[3](1.5, -2.0, 1.0 / 3.0); const S NESTED[2] = S[2](S(vec2(1), 1), S(vec2(5, 6), 2));
        const int COUNT = LIST.length() * NESTED[1].k + (7 >> 1); const float SCALE = max(0.5, float(COUNT) * 0.01) + sin(0.5) * dot(vec2(1, 2), vec2(3, 4));`),
    both("structs and arrays by value", `
        S a = S(uv, float[3](1.0, 2.0, 3.0), mat2(1.0)); S b = change(a); S list[2]; list[0] = a; list[1] = b; int i = int(uv.y * 1.99); list[i].k[1] = 9.0;
        color = vec4(a.v, b.v) + vec4(list[0].k[1], list[1].k[1], a == b, list[0] != a) + b.m[0].xyxy;`, `
        struct S { vec2 v; float k[3]; mat2 m; };
        S change(S s) { s.v *= 2.0; s.k[2] = s.k[0]; s.m[0][0] = 6.0; return s; }`),
    both("uniforms of every shape", `
        int i = int(uv.x * 1.99);
        color = v4 + vec4(f, v2, v3.z) + vec4(list[i], pairs[i], list[2]) + vec4(m2 * uv, m3[1].z, m43[3][2]) + vec4(m2s[i][1], m24[1].zw);
        S copy = things[i]; color += vec4(copy.a, copy.b[1].x, copy.c.y, copy.on ? 1.0 : 2.0) + vec4(flags[i], mask) + vec4(whole(list), n, counts[1], 0);`, `
        struct S { float a; vec2 b[2]; vec3 c; bool on; };
        uniform float f; uniform vec2 v2; uniform vec3 v3; uniform vec4 v4; uniform float list[3]; uniform vec2 pairs[2]; uniform mat2 m2; uniform mat3 m3;
        uniform mat4x3 m43; uniform mat2 m2s[2]; uniform mat2x4 m24; uniform S things[2]; uniform bool flags[2]; uniform bvec3 mask; uniform int n; uniform uint counts[2];
        float whole(float l[3]) { return l[0] + l[1] * 10.0 + l[2] * 100.0; }`, {
        uniforms: {
            f: [1.5], v2: [2, 3], v3: [4, 5, 6], v4: [7, 8, 9, 10], list: [1, 2, 3], pairs: [1, 2, 3, 4], m2: [1, 2, 3, 4],
            m3: [1, 2, 3, 4, 5, 6, 7, 8, 9], m43: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], m2s: [1, 2, 3, 4, 5, 6, 7, 8],
            m24: [1, 2, 3, 4, 5, 6, 7, 8], "things[0].a": [1], "things[0].b": [2, 3, 4, 5], "things[0].c": [6, 7, 8], "things[0].on": [1],
            "things[1].a": [11], "things[1].b": [12, 13, 14, 15], "things[1].c": [16, 17, 18], "things[1].on": [0],
            flags: [0, 1], mask: [1, 0, 1], n: [-5], counts: [3, 4],
        },
    }),
    both("std140 block", `
        int i = int(uv.x * 1.99);
        color = vec4(a, b.y, c.z, d[i]) + vec4(e * uv, f[1], float(h)) + vec4(j[i].p.z, j[1].q, k[2].y, k[i].w) + vec4(row * vec3(1, 2, 3), row[2].x, tail);
        color += vec4(row[i], square[1].x, square[i][0]);`, `
        struct T { vec3 p; float q; };
        layout(std140) uniform Data { float a; vec2 b; vec3 c; float d[2]; mat2 e; float f[3]; int h; T j[2]; vec4 k[3];
            layout(row_major) mat3x2 row; float tail; layout(row_major) mat2 square; };`, {
        blocks: { Data: Array.from({ length: 128 }, (_, i) => i * 0.5 - 3) },
    }),
    both("gl_FragCoord, derivatives and facing", `
        color = vec4(gl_FragCoord.xy, dFdx(uv.x * uv.x), dFdy(uv.y * uv.y)) + vec4(fwidth(uv), gl_FragCoord.z, gl_FragCoord.w) + (gl_FrontFacing ? 10.0 : 20.0);`),
    both("texture lookups", `
        vec2 p = uv * 2.0 - 0.3;
        color = texture(image, p) + texture(image, p, 1.5) + textureLod(image, p, 1.0) + textureProj(image, vec3(p, 2.0)) + textureProj(image, vec4(p, 9.0, 0.5));
        color += textureGrad(image, p, vec2(0.3, 0.0), vec2(0.0, 0.2)) + textureOffset(image, p, ivec2(1, -2)) + texelFetch(image, ivec2(uv * 7.9), 0) + texelFetchOffset(image, ivec2(uv * 1.9), 1, ivec2(1, 0));
        color += vec4(textureSize(image, 0), textureSize(image, 2)) + textureProjLod(image, vec3(p, 1.5), 0.5) + textureLodOffset(image, p, 0.0, ivec2(2, 1));`,
    "uniform sampler2D image;", { tolerance: 0.02 }),
    both("cube, volume and layers", `
        vec3 d = vec3(uv * 2.0 - 1.0, 0.6);
        color = texture(cube, d) + textureLod(cube, d.zxy, 1.0) + texture(volume, vec3(uv, 0.4)) + textureLod(volume, d, 0.0) + texelFetch(volume, ivec3(1, 2, 3), 0);
        color += texture(layers, vec3(uv, 1.4)) + texture(layers, vec3(uv, 1.6)) + texelFetch(layers, ivec3(uv * 7.9, 2), 0) + vec4(textureSize(volume, 0), textureSize(layers, 0).z) + vec4(textureSize(cube, 0), 0, 0);`,
    "uniform samplerCube cube; uniform sampler3D volume; uniform sampler2DArray layers;", { tolerance: 0.02 }),
    both("shadow lookups", "color = vec4(texture(shadow, vec3(uv, 0.5)), textureProj(shadow, vec4(uv * 2.0, 0.9, 2.0)), textureLod(shadow, vec3(uv, uv.x), 0.0), texture(cubeShadow, vec4(uv * 2.0 - 1.0, 0.7, 0.4)));",
        "uniform sampler2DShadow shadow; uniform samplerCubeShadow cubeShadow;", { tolerance: 0.02 }),
    both("samplers as arguments, and sampler arrays", "color = blend(stack[0], stack[1], uv) + blend(stack[1], image, uv.yx) * 0.5;",
        "uniform sampler2D stack[2]; uniform sampler2D image; vec4 one(sampler2D s, vec2 p) { return texture(s, p); } vec4 blend(sampler2D a, sampler2D b, vec2 p) { return one(a, p) - one(b, p * 0.5); }", { tolerance: 0.02 }),
    desktop("desktop: implicit conversions, legacy names", `#version 120
        varying vec2 uv; uniform sampler2D image; uniform float scale;
        void main() { float a = 2; vec3 v = vec3(1, 2, 3) * 2; gl_FragColor = texture2D(image, uv) * a + vec4(v * scale, 255.1 * 3) + texture2DProj(image, vec3(uv, 2)); }`,
    "color = texture(image, uv) * 2.0 + vec4(vec3(2, 4, 6) * scale, 765.3) + texture(image, uv * 0.5);", "uniform sampler2D image; uniform float scale;",
    { uniforms: { scale: [0.5] }, tolerance: 0.02 }),
    desktop("desktop: 1D and rectangle textures use the 2D image", `#version 150
        in vec2 uv; out vec4 color; uniform sampler2DRect image; uniform sampler2D plain;
        void main() { color = texture(image, uv * 8.0) + texelFetch(image, ivec2(3, 5)) + vec4(textureSize(image), 0, 0) + texture(plain, uv); }`,
    "color = textureLod(image, uv, 0.0) + texelFetch(image, ivec2(3, 5), 0) + vec4(8, 8, 0, 0) + texture(plain, uv);", "uniform sampler2D image; uniform sampler2D plain;",
    { tolerance: 0.02 }),
    desktop("desktop: sampler array with a computed index", `#version 150
        in vec2 uv; out vec4 color; uniform sampler2D stack[3];
        void main() { color = vec4(0); for (int i = 0; i < 3; i++) color += texture(stack[i], uv) * float(i + 1); }`,
    "color = texture(stack[0], uv) + texture(stack[1], uv) * 2.0 + texture(stack[2], uv) * 3.0;", "uniform sampler2D stack[3];", { tolerance: 0.02 }),
    desktop("state: border colour while magnifying", `#version 150
        in vec2 uv; out vec4 color; uniform sampler2D image; void main() { color = texture(image, uv * 0.9 + vec2(-0.4, 0.5)); }`,
    `vec2 p = (uv * 0.9 + vec2(-0.4, 0.5)) * 8.0 - 0.5; vec2 f = fract(p); ivec2 i = ivec2(floor(p));
        color = mix(mix(at(i), at(i + ivec2(1, 0)), f.x), mix(at(i + ivec2(0, 1)), at(i + 1), f.x), f.y);`,
    "uniform sampler2D image; vec4 at(ivec2 p) { return any(lessThan(p, ivec2(0))) || any(greaterThan(p, ivec2(7))) ? vec4(0.25, 0.5, 1.0, 0.75) : texelFetch(image, p, 0); }",
    { flags: { image: 1 | 2 }, border: [0.25, 0.5, 1, 0.75], tolerance: 0.02 }),
    desktop("state: border colour with the nearest filter", `#version 150
        in vec2 uv; out vec4 color; uniform sampler2D image; void main() { color = texture(image, uv * 0.9 + vec2(-0.4, 0.5)); }`,
    "ivec2 p = ivec2(floor((uv * 0.9 + vec2(-0.4, 0.5)) * 8.0)); color = any(lessThan(p, ivec2(0))) || any(greaterThan(p, ivec2(7))) ? vec4(0.25, 0.5, 1.0, 0.75) : texelFetch(image, p, 0);",
    "uniform sampler2D image;", { flags: { image: 1 | 2 | 16 }, border: [0.25, 0.5, 1, 0.75], nearest: true }),
    desktop("state: swizzle and LOD bias", `#version 150
        in vec2 uv; out vec4 color; uniform sampler2D image; void main() { color = texture(image, uv); }`,
    "color = vec4(texture(image, uv, 1.0).ga, 0.0, 1.0);", "uniform sampler2D image;",
    { flags: { image: 8 | 32 | 1 << 8 | 3 << 11 | 4 << 14 | 5 << 17 }, lodBias: 1, tolerance: 0.02 }),
    {
        name: "vertex stage: attributes of plain integers, matrices and textures",
        source: `${ES}in vec4 v; in mat2 m; flat in ivec2 i; out vec4 color; void main() { color = v + vec4(m[0], m[1]) + vec4(i, i); }`,
        vertex: `${ES}in vec4 cell; in vec2 weight; uniform sampler2D image; out vec4 v; out mat2 m; flat out ivec2 i;
            void main() {
                v = cell * weight.x + texelFetch(image, ivec2(gl_VertexID, 1), 0) + textureLod(image, weight, 1.0);
                m = mat2(cell.xy, weight); i = ivec2(3, -4);
                gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0);
            }`,
        tolerance: 0.02,
    },
];
