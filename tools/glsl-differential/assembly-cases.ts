/**
 * ARB assembly programs beside hand-written GLSL of the same meaning, which WebGL2 runs. A fragment
 * program without a vertex program gets `VERTEX`, so the two languages meet in one program there.
 */

import { ES, type DifferentialCase } from "./cases";

const CORNER = "vec2 corner = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0), uv = corner * 0.5 + 0.5; gl_Position = vec4(corner, 0.25, 1.0);";
const VERTEX = `#version 150 compatibility
    void main() { ${CORNER}
        gl_TexCoord[0] = vec4(uv, uv.x - uv.y, 1.5); gl_TexCoord[1] = vec4(uv.yx * 2.0 - 1.0, uv.x, 2.0);
        gl_FrontColor = vec4(uv * 0.5, 0.25, 0.75); gl_FrontSecondaryColor = vec4(uv.yx * 0.5, 0.5, 0.0); gl_FogFragCoord = uv.x * 3.0; }`;
const REFERENCE_VERTEX = `${ES}out vec4 p, q, c, s; out float f;
    void main() { ${CORNER}
        p = vec4(uv, uv.x - uv.y, 1.5); q = vec4(uv.yx * 2.0 - 1.0, uv.x, 2.0);
        c = vec4(uv * 0.5, 0.25, 0.75); s = vec4(uv.yx * 0.5, 0.5, 0.0); f = uv.x * 3.0; }`;

const ENV = [0.5, -1.25, 2, 0.75, 1.5, 0.25, -0.5, 3, -2, 0.125, 1, 0.5, 4, 0.3, -0.6, 0.9];
const LOCAL = ENV.map((value, i) => value * 0.5 + i * 0.1);

const HEAD = "ATTRIB p = fragment.texcoord[0]; ATTRIB q = fragment.texcoord[1]; PARAM e[] = { program.env[0..3] }; OUTPUT o = result.color; TEMP a, b, t, r;";

/** `p` and `q` are the texture coordinates 0 and 1 and `e` the environment parameters, on both sides. */
const fragment = (name: string, program: string, body: string, extra: Partial<DifferentialCase> & { options?: string; head?: string } = {}): DifferentialCase => ({
    name: `ARB: ${name}`, source: `!!ARBfp1.0\n${extra.options ?? ""}${HEAD}\n${program}\nEND`, vertex: VERTEX, referenceVertex: REFERENCE_VERTEX,
    reference: `${ES}in vec4 p, q, c, s; in float f; out vec4 o; uniform vec4 env[4], local[4]; ${extra.head ?? ""}
        void main() { vec4 a = vec4(0), b = vec4(0), t = vec4(0); ${body.replace(/\be\[/g, "env[")} }`,
    uniforms: { env: ENV, local: LOCAL }, ...extra,
});

const FOG = { "fog.params": [0.4, 0.5, 2.5, 0.5], "fog.color": [0.9, 0.1, 0.3, 0.6] };
const fog = (mode: string, factor: string): DifferentialCase => fragment(`fog applied by option, ${mode}`,
    "MUL o, p, 1.5;", `o = clamp(p * 1.5, 0.0, 1.0); o.rgb = mix(vec3(0.9, 0.1, 0.3), o.rgb, clamp(${factor}, 0.0, 1.0));`,
    { options: `OPTION ARB_fog_${mode};\n`, state: FOG });

/** The three vertices are told apart by the first component of `cell`: 1, 5 and 9. */
const PLACE = "TEMP corner; SUB corner, vertex.position.x, { 5, 9 }; ABS corner, corner; SLT corner.xy, corner, 0.5; MAD corner.xy, corner, 4.0, -1.0; MOV corner.zw, { 0, 0, 0.25, 1 };";
const vertex = (name: string, program: string, body: string, options = "", position = `${PLACE} MOV result.position, corner;`): DifferentialCase => ({
    name: `ARB vertex: ${name}`,
    source: `!!ARBfp1.0
        TEMP t; ADD t, fragment.texcoord[0], fragment.texcoord[2]; ADD t, t, fragment.color; ADD t, t, fragment.color.secondary; ADD result.color, t, fragment.fogcoord.x; END`,
    vertex: `!!ARBvp1.0\n${options}OUTPUT o = result.texcoord[0]; OUTPUT z = result.texcoord[2]; TEMP a, b, s, u; ADDRESS A;\n${position}\n${program}\nMOV o, s; MOV z, u; END`,
    referenceVertex: `${ES}in vec4 cell; in vec2 weight; out vec4 o, z, c; uniform vec4 env[4], local[4]; uniform mat4 mvp;
        const vec2 CORNERS[3] = vec2[3](vec2(-1), vec2(3, -1), vec2(-1, 3));
        void main() { int i = int(cell.x) / 4; vec4 a, b; vec4 w = vec4(weight, 0, 1); gl_Position = vec4(CORNERS[i], 0.25, 1.0); z = vec4(0); c = vec4(0); ${body} }`,
    reference: `${ES}in vec4 o, z, c; out vec4 color; void main() { color = o + z + c; }`,
    uniforms: { env: ENV, local: LOCAL, mvp: MATRIX }, tolerance: 1e-3,
});
/** Takes the first three of `cell` to the corners of the triangle. */
const MATRIX = [-5, 11 / 3, -1 / 12, -1 / 3, 2, -1, 0, 0, 0, 0, 0, 0, 2, -5 / 3, 1 / 12, 1 / 3];

export const ASSEMBLY_CASES: readonly DifferentialCase[] = [
    fragment("component by component", `
        ADD a, p, -q.wzyx; SUB b.xz, a, e[1]; MOV b.yw, e[2].y; MUL t, a, b; MAD t, t.x, e[0], t;
        MAX a, t, { 0.3, -0.7 }; MIN b, t, q; ADD t.zw, a, b; ABS a.yzw, -t; MOV a.x, 2; FLR b, a; FRC a, a.yxwz;
        MAD o, a, 3, b; ADD o.y, t.w, program.local[2].z;`, `
        a = p - q.wzyx; b.xz = a.xz - e[1].xz; b.yw = e[2].yy; t = a * b; t = t.x * e[0] + t;
        a = max(t, vec4(0.3, -0.7, 0, 1)); b = min(t, q); t.zw = a.zw + b.zw; a.yzw = abs(t.yzw); a.x = 2.0; b = floor(a); a = fract(a.yxwz);
        o = a * 3.0 + b; o.y = t.w + local[2].z;`),
    fragment("one value for every component", `
        DP3 a, p, q; DP4 b.xy, p, e[0]; DPH b.zw, q, p; ADD t, a, b; RCP a.x, e[1].x; RSQ a.y, -e[3].x; POW a.z, e[0].x, e[1].w; EX2 a.w, p.y; ADD t, t, a;
        LG2 a.x, e[3].x; SIN a.y, q.x; COS a.z, -q.y; MOV a.w, 0; SCS b.xy, p.x; MOV b.zw, 1; MAD o, a, b, t;`, `
        a = vec4(dot(p.xyz, q.xyz)); b.xy = vec2(dot(p, e[0])); b.zw = vec2(dot(q.xyz, p.xyz) + p.w); t = a + b;
        a = vec4(1.0 / e[1].x, inversesqrt(abs(e[3].x)), pow(e[0].x, e[1].w), exp2(p.y)); t += a;
        a = vec4(log2(e[3].x), sin(q.x), cos(-q.y), 0); b = vec4(cos(p.x), sin(p.x), 1, 1); o = a * b + t;`, { tolerance: 1e-3 }),
    fragment("light, distance, cross product and extended swizzle", `
        MOV a, { 0, 0, 0, 3 }; MOV a.xy, q; LIT t, a; LIT b, { 0.5, 0, 0, 0 }; ADD t, t, b; DST b, p, q; ADD t, t, b;
        XPD a.xyz, p, q.zxyw; SWZ a.w, p, 0, 0, 0, -y; ADD t, t, a; SWZ b, p, -w, 1, x, -0; MUL r, t, b.zyxw; SWZ_SAT b.xw, q, y, 0, 0, -1; ADD r.xw, r.wzyx, b; SWZ t, q, -x, y, -z, w; ADD o, r, t;`, `
        t = vec4(1, max(q.x, 0.0), q.x > 0.0 ? pow(max(q.y, 0.0), 3.0) : 0.0, 1) + vec4(1, 0.5, 1, 1); t += vec4(1, p.y * q.y, p.z, q.w);
        a = vec4(cross(p.xyz, q.zxy), -p.y); t += a; b = vec4(-p.w, 1, p.x, 0); o = t * b.zyxw; b.xw = vec2(clamp(q.y, 0.0, 1.0), 0.0); o.xw = o.wx + b.xw; o += q * vec4(-1, 1, -1, 1);`, { tolerance: 1e-3 }),
    fragment("choices and saturation", `
        CMP a, q, p, e[0]; SGE b, p.x, q; SLT t.xz, p, q; MOV t.yw, 0; ADD a, a, b; MAD a, t, 2, a; LRP b, p, q, e[1]; ADD_SAT b.xyz, b, -0.2;
        MUL_SAT t, a, 0.5; ADD r, b, t; CMP r.y, -p.x, r.x, r.z; LRP_SAT r.zw, p.y, 2, r; MOV o, r;`, `
        a = mix(e[0], p, lessThan(q, vec4(0))); b = vec4(greaterThanEqual(vec4(p.x), q)); t.xz = vec2(lessThan(p.xz, q.xz)); a += b; a = t * 2.0 + a;
        b = mix(e[1], q, p); b.xyz = clamp(b.xyz - 0.2, 0.0, 1.0); t = clamp(a * 0.5, 0.0, 1.0); o = b + t; o.y = -p.x < 0.0 ? o.x : o.z;
        o.zw = clamp(mix(o.zw, vec2(2), p.y), 0.0, 1.0);`),
    fragment("colours, fog coordinate, position and the colour letters", `
        ADD a, fragment.color, fragment.color.secondary.grba; MOV b, fragment.fogcoord; MAD a.rga, a, fragment.color.primary.a, b; ADD o, a, fragment.position;`,
    "a = c + s.yxzw; b = vec4(f, 0, 0, 1); a.xyw = a.xyw * c.w + b.xyw; o = a + gl_FragCoord;"),
    fragment("textures of every target", `
        TEX a, p, texture[0], 2D; TXP b, q.xyzw, texture[0], 2D; ADD a, a, b; TEX b, p.yxzw, texture[1], 3D; ADD a, a, b; SWZ b, q, x, y, 1, 0; TEX b, b, texture[2], CUBE; ADD a, a, b;
        MUL t, p, 8; TEX b, t, texture[3], RECT; ADD a, a, b; TEX b, p.y, texture[4], 1D; ADD a, a, b; MOV t, p; MOV t.w, 1; TXB b.yw, t, texture[0], 2D; MOV b.xz, a.w; ADD o, a, b;`, `
        a = texture(image, p.xy) + texture(image, q.xy / q.w) + texture(volume, p.yxz) + texture(cube, vec3(q.xy, 1)) + textureLod(image, p.xy, 0.0) + texture(image, vec2(p.y, 0.5));
        b = texture(image, p.xy, 1.0); b.xz = a.ww; o = a + b;`,
    { head: "uniform sampler2D image; uniform sampler3D volume; uniform samplerCube cube;", tolerance: 0.02 }),
    fragment("shadow targets", "TEX a, p.xyxw, texture[0], SHADOW2D; TXP b, q, texture[0], SHADOW2D; ADD o, a, b.wxyz;",
        "a = vec4(texture(shadow, p.xyx), 0, 0, 1); b = vec4(textureProj(shadow, q), 0, 0, 1); o = a + b.wxyz;",
        { options: "OPTION ARB_fragment_program_shadow;\n", head: "uniform sampler2DShadow shadow;", tolerance: 0.02 }),
    fragment("discarded fragments", "SUB a, p, 0.3; KIL a.xxxx; KIL -q.yyyy; SUB a, p.yyyw, { 0.2, 0.1, 0, 0 }; KIL a; MOV o, p;",
        "if (p.x < 0.3 || q.y > 0.0 || p.y < 0.2) discard; o = p;"),
    fog("linear", "(2.5 - f) * 0.5"), fog("exp", "exp(-(0.4 * f))"), fog("exp2", "exp(-(0.4 * f) * (0.4 * f))"),
    vertex("attributes and results", `
        MUL s, vertex.position, 0.01; ADD s.xy, s, vertex.attrib[6]; MOV u, vertex.normal; ADD u, u, vertex.texcoord[3]; MOV result.color, vertex.attrib[3];
        MOV result.color.secondary, vertex.fogcoord; MAD result.fogcoord.x, vertex.texcoord[3].x, 2.0, vertex.color.secondary.y;`, `
        o = cell * 0.01; o.xy += weight; z = w * 2.0; c = clamp(w, 0.0, 1.0) + clamp(vec4(weight.x, 0, 0, 1), 0.0, 1.0) + weight.x * 2.0 + weight.y;`),
    vertex("address registers", `
        PARAM m[4] = { program.env[0..3] }; PARAM l[] = { program.local[0..2], { 1, 2, 3, 4 }, program.local[3] };
        MUL a.x, vertex.position.x, 0.25; ARL A.x, a.x; MOV s, m[A.x]; MOV u, l[A.x + 2]; ADD u, u, l[A.x]; ADD s, s, m[3]; ADD s, s, l[A.x + 1];
        ARL A.x, -a.x; ADD s, s, m[A.x + 3]; ADD b.x, a.x, 1; ARL A.x, b.x; ADD u, u, m[A.x - 1];`, `
        vec4 l[5] = vec4[5](local[0], local[1], local[2], vec4(1, 2, 3, 4), local[3]); o = env[i] + env[3] + l[i + 1] + env[2 - i]; z = l[i + 2] + l[i] + env[i];`),
    vertex("the approximate functions", `
        MUL b.x, vertex.attrib[6].x, 1.3; EXP s, b.x; LOG u, b.x; EXP a.yz, vertex.attrib[6].y; LOG a.xw, -b.x; ADD s, s, a;
        MOV a, vertex.attrib[6].yxyx; LIT b, a; MAD u.yz, b, { 0, 3, 2 }, u;`, `
        float x = weight.x * 1.3, y = weight.y, e = floor(log2(abs(x))); o = vec4(exp2(floor(x)), fract(x), exp2(x), 1); z = vec4(e, abs(x) / exp2(e), log2(abs(x)), 1);
        o += vec4(e, fract(y), exp2(y), 1); z.y += max(y, 0.0) * 3.0; z.z += 2.0 * (y > 0.0 ? pow(max(weight.x, 0.0), weight.x) : 0.0);`),
    vertex("the position of the fixed-function pipeline", "MUL s, vertex.position, 0.01; MOV u, 0;", "gl_Position = mvp * cell; o = cell * 0.01;",
        "OPTION ARB_position_invariant;\n", ""),
];
