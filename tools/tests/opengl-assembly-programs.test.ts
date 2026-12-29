import { afterEach, describe, expect, test } from "bun:test";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import { openGLRig } from "./helpers/opengl-rig";
import { PacketReader } from "./helpers/program-draws";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import { doubleWords } from "./helpers/stack-words";

preserveMemBinding();
const flags = globalThis as { __gl32Contexts?: boolean };
afterEach(() => { delete flags.__gl32Contexts; });

const VERTEX = 0x8620, FRAGMENT = 0x8804, ASCII = 0x8875, FLOAT = 0x1406, TRIANGLES = 4, TEXTURE = 0x84C0, COMPILE = 0x1300;
const INVALID_ENUM = 0x500, INVALID_VALUE = 0x501, INVALID_OPERATION = 0x502;
const SCRATCH = 0x1000, TEXT = 0x2000, DATA = 0x4000;
const MODELVIEW = 0x1700, PROJECTION = 0x1701, TEXTURE_MATRIX = 0x1702, MATRIX0 = 0x88C0;
const COMPATIBILITY = 2, CORE = 1;
const bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

const MOVE = "!!ARBvp1.0 MOV result.position, vertex.position; END";
const WHITE = "!!ARBfp1.0 MOV result.color, {1}; END";

/** With a context that has shaders, or with a plain one. */
function makeRig(profile: number | null = COMPATIBILITY) {
    const r = openGLRig(openglIcdModule.functions.map(({ name }) => name));
    if (profile !== null) {
        flags.__gl32Contexts = true;
        [0x2091, 3, 0x2092, 2, 0x9126, profile, 0].forEach((value, i) => r.view.setInt32(SCRATCH + i * 4, value, true));
        r.makeCurrent(r.call("wglCreateContext", 0xdc));
        expect(r.makeCurrent(r.call("wglCreateContextAttribsARB", 0xdc, 0, SCRATCH))).toBe(1);
    }
    const reader = new PacketReader();
    const { call, view } = r;
    const error = () => call("glGetError");
    const generate = (): number => { call("glGenProgramsARB", 1, SCRATCH); return view.getUint32(SCRATCH, true); };
    const load = (target: number, text: string): void => {
        r.writeText(text, TEXT);
        call("glProgramStringARB", target, ASCII, text.length, TEXT);
    };
    /** Binds a program with this text. */
    const use = (target: number, text: string): number => {
        const name = generate();
        call("glBindProgramARB", target, name);
        load(target, text);
        expect([text, error(), r.readText(call("glGetString", 0x8874))]).toEqual([text, 0, ""]);
        call("glEnable", target);
        return name;
    };
    const about = (target: number, pname: number): number => { view.setInt32(SCRATCH, -77, true); call("glGetProgramivARB", target, pname, SCRATCH); return view.getInt32(SCRATCH, true); };
    const integer = (name: number): number => { view.setInt32(SCRATCH, -77, true); call("glGetIntegerv", name, SCRATCH); return view.getInt32(SCRATCH, true); };
    const floats = (at: number, count: number): number[] => Array.from({ length: count }, (_, i) => view.getFloat32(at + i * 4, true));
    const putFloats = (...values: number[]): number => { values.forEach((value, i) => view.setFloat32(DATA + i * 4, value, true)); return DATA; };
    const matrix = (mode: number, ...values: number[]): void => { call("glMatrixMode", mode); call("glLoadMatrixf", putFloats(...values)); };
    const draw = () => { call("glDrawArrays", TRIANGLES, 0, 3); return reader.take(r.context()); };
    /** The first vectors of the default block of a draw. */
    const block = (count: number): number[] => [...new Float32Array(draw()[0].defaultBlock.slice(0, count * 16).buffer)];
    return { ...r, reader, error, generate, load, use, about, integer, floats, putFloats, matrix, draw, block };
}
type Rig = ReturnType<typeof makeRig>;

describe("program objects", () => {
    test("a name becomes an object of the target of its first bind", () => {
        const r = makeRig(), first = r.generate(), second = r.generate();
        expect([first, second, r.call("glIsProgramARB", first)]).toEqual([1, 2, 0]);
        r.call("glBindProgramARB", VERTEX, first);
        r.call("glBindProgramARB", FRAGMENT, 7);
        expect([1, 2, 7, 0].map(name => r.call("glIsProgramARB", name))).toEqual([1, 0, 1, 0]);
        expect([VERTEX, FRAGMENT].map(target => r.about(target, 0x8677))).toEqual([1, 7]);
        r.call("glBindProgramARB", FRAGMENT, first);
        expect([r.error(), r.about(FRAGMENT, 0x8677)]).toEqual([INVALID_OPERATION, 7]);
        r.call("glBindProgramARB", 0x1234, 1);
        expect(r.error()).toBe(INVALID_ENUM);
    });

    test("deleting the bound program brings back the default one, which keeps its text", () => {
        const r = makeRig();
        r.load(VERTEX, MOVE);
        r.use(VERTEX, `${MOVE} # longer`);
        const bound = r.about(VERTEX, 0x8677);
        r.view.setUint32(DATA, 0, true);
        r.view.setUint32(DATA + 4, 99, true);
        r.view.setUint32(DATA + 8, bound, true);
        r.call("glDeleteProgramsARB", 3, DATA);
        expect([r.about(VERTEX, 0x8677), r.about(VERTEX, 0x8627), r.call("glIsProgramARB", bound), r.error()]).toEqual([0, MOVE.length, 0, 0]);
        r.call("glDeleteProgramsARB", -1, DATA);
        expect(r.error()).toBe(INVALID_VALUE);
        r.call("glGenProgramsARB", -1, DATA);
        expect(r.error()).toBe(INVALID_VALUE);
    });

    test("a text that does not load says where and why, and the program keeps the old one", () => {
        const r = makeRig();
        r.use(FRAGMENT, WHITE);
        r.load(FRAGMENT, "!!ARBfp1.0\nMOV result.color, nothing;\nEND");
        expect([r.error(), r.integer(0x864B)]).toEqual([INVALID_OPERATION, 29]);
        expect(r.readText(r.call("glGetString", 0x8874))).toMatch(/^line 2, column 19: error: .*nothing/);
        r.call("glGetProgramStringARB", FRAGMENT, 0x8628, DATA);
        expect([new TextDecoder().decode(r.mem.subarray(DATA, DATA + r.about(FRAGMENT, 0x8627))), r.draw.length]).toEqual([WHITE, 0]);
        r.load(FRAGMENT, WHITE);
        expect([r.error(), r.integer(0x864B), r.readText(r.call("glGetString", 0x8874))]).toEqual([0, -1, ""]);
        for (const [args, error] of [[[0x1234, ASCII, 4, TEXT], INVALID_ENUM], [[FRAGMENT, 0x1234, 4, TEXT], INVALID_ENUM], [[FRAGMENT, ASCII, -1, TEXT], INVALID_VALUE]] as const) {
            r.call("glProgramStringARB", ...args);
            expect(r.error()).toBe(error);
        }
        r.call("glGetProgramStringARB", FRAGMENT, 0x8627, DATA);
        expect(r.error()).toBe(INVALID_ENUM);
    });

    test("tell what they use and what they may use", () => {
        const r = makeRig();
        r.use(VERTEX, "!!ARBvp1.0 PARAM p = program.env[0]; TEMP a, b; ADDRESS x; ARL x.x, vertex.position.x; MOV a, vertex.normal; ADD b, a, p; MOV result.position, b; END");
        r.use(FRAGMENT, "!!ARBfp1.0 TEMP a; TEX a, fragment.texcoord[0], texture[0], 2D; MUL a, a, fragment.color; TEX a, a, texture[1], 2D; MOV result.color, a; END");
        const four = (target: number, from: number) => [0, 1, 2, 3].map(i => r.about(target, from + i));
        expect([0x88A0, 0x88A4, 0x88A8, 0x88AC, 0x88B0].map(from => four(VERTEX, from)))
            .toEqual([[4, 4096, 4, 4096], [2, 256, 2, 256], [1, 1024, 1, 1024], [2, 16, 2, 16], [1, 2, 1, 2]]);
        expect(four(FRAGMENT, 0x88B0)).toEqual([0, 0, 0, 0]);
        expect([0x8805, 0x8806, 0x8807, 0x8808, 0x8809, 0x880A].map(pname => r.about(FRAGMENT, pname))).toEqual([2, 2, 2, 2, 2, 2]);
        expect([0x880B, 0x880C, 0x880D, 0x880E, 0x880F, 0x8810].map(pname => r.about(FRAGMENT, pname))).toEqual(Array(6).fill(4096));
        expect([0x8876, 0x88B4, 0x88B5, 0x88B6].map(pname => r.about(VERTEX, pname))).toEqual([ASCII, 1024, 256, 1]);
        expect(r.error()).toBe(0);
        for (const [target, pname] of [[VERTEX, 0x8805], [VERTEX, 0x8810], [FRAGMENT, 0x8811], [FRAGMENT, 0x8804], [VERTEX, 0x88B7], [VERTEX, 0x889F], [0x1234, 0x8627]]) {
            expect([pname, r.about(target, pname), r.error()]).toEqual([pname, -77, INVALID_ENUM]);
        }
    });
});

describe("parameters", () => {
    const VALUES = [1.5, -2, 0.25, 1000];
    for (const kind of ["Env", "Local"]) test(`glProgram${kind}Parameter4* and the queries, called and from a list`, () => {
        const r = makeRig();
        const forms: readonly (readonly [string, () => number[]])[] = [
            ["4fARB", () => VALUES.map(bits)], ["4dARB", () => doubleWords(...VALUES)], ["4fvARB", () => [r.putFloats(...VALUES)]],
            ["4dvARB", () => { VALUES.forEach((value, i) => r.view.setFloat64(DATA + i * 8, value, true)); return [DATA]; }],
        ];
        const read = (target: number, index: number): number[] => {
            r.call(`glGetProgram${kind}ParameterfvARB`, target, index, SCRATCH);
            r.call(`glGetProgram${kind}ParameterdvARB`, target, index, SCRATCH + 16);
            const single = r.floats(SCRATCH, 4);
            expect([0, 1, 2, 3].map(i => r.view.getFloat64(SCRATCH + 16 + i * 8, true))).toEqual(single);
            return single;
        };
        forms.forEach(([form, values], index) => {
            r.call(`glProgram${kind}Parameter${form}`, VERTEX, index, ...values());
            expect([form, read(VERTEX, index), read(FRAGMENT, index)]).toEqual([form, VALUES, [0, 0, 0, 0]]);
            r.call("glNewList", 1, COMPILE);
            r.call(`glProgram${kind}Parameter${form}`, FRAGMENT, 200 + index, ...values());
            r.call("glEndList");
            expect(read(FRAGMENT, 200 + index)).toEqual([0, 0, 0, 0]);
            r.mem.fill(0xFF, DATA, DATA + 32);
            r.call("glCallList", 1);
            expect([form, read(FRAGMENT, 200 + index)]).toEqual([form, VALUES]);
        });
        const last = kind === "Env" ? 255 : 1023;
        r.call(`glProgram${kind}Parameter4fARB`, VERTEX, last, ...VALUES.map(bits));
        expect([read(VERTEX, last), read(VERTEX, 0), r.error()]).toEqual([VALUES, VALUES, 0]);
        for (const [target, index, error] of [[VERTEX, last + 1, INVALID_VALUE], [VERTEX, -1, INVALID_VALUE], [0x1234, 0, INVALID_ENUM]]) {
            r.call(`glProgram${kind}Parameter4fARB`, target, index, 0, 0, 0, 0);
            expect(r.error()).toBe(error);
            r.call(`glGetProgram${kind}ParameterfvARB`, target, index, SCRATCH);
            expect(r.error()).toBe(error);
        }
    });

    test("those of a program are its own, those of the environment are the target's", () => {
        const r = makeRig();
        const text = "!!ARBvp1.0 PARAM p[2] = { program.local[3], program.env[4] }; ADD result.position, p[0], p[1]; END";
        const first = r.use(VERTEX, text), set = (value: number) => {
            r.call("glProgramLocalParameter4fARB", VERTEX, 3, ...Array(4).fill(bits(value)));
            r.call("glProgramEnvParameter4fARB", VERTEX, 4, ...Array(4).fill(bits(value * 10)));
        };
        r.use(FRAGMENT, WHITE);
        set(1);
        const second = r.use(VERTEX, text);
        set(2);
        const values = (name: number): number[] => { r.call("glBindProgramARB", VERTEX, name); const [local, , , , env] = r.block(2); return [local, env]; };
        expect([values(first), values(second)]).toEqual([[1, 20], [2, 20]]);
    });

    test("a draw brings only what has changed", () => {
        const r = makeRig(), ctx = r.context();
        r.use(VERTEX, "!!ARBvp1.0 PARAM p = program.env[0]; MOV result.position, p; END");
        r.use(FRAGMENT, WHITE);
        const cost = (): number => { const before = ctx.frame.used; r.call("glDrawArrays", TRIANGLES, 0, 3); return ctx.frame.used - before; };
        cost();
        expect(cost()).toBe(0);
        r.call("glProgramEnvParameter4fARB", VERTEX, 0, 0, 0, 0, 0);
        r.call("glProgramEnvParameter4fARB", VERTEX, 1, ...VALUES.map(bits));
        expect(cost()).toBe(0);
        r.call("glProgramEnvParameter4fARB", VERTEX, 0, ...VALUES.map(bits));
        expect(cost()).toBeGreaterThan(0);
    });
});

describe("state", () => {
    /** The value that a program gets for a binding, after `calls`. */
    function bound(binding: string, calls: (r: Rig) => void, vectors = 1): number[] {
        const r = makeRig(), inFragment = /texenv|depth/.test(binding);
        const parameter = `PARAM p[${vectors}] = { ${binding} };`, sum = Array.from({ length: vectors }, (_, i) => `ADD a, a, p[${i}];`).join(" ");
        const body = `${parameter} TEMP a; MOV a, {0}; ${sum}`;
        r.use(VERTEX, inFragment ? MOVE : `!!ARBvp1.0 ${body} MOV result.position, a; END`);
        r.use(FRAGMENT, inFragment ? `!!ARBfp1.0 ${body} MOV result.color, a; END` : WHITE);
        calls(r);
        expect(r.error()).toBe(0);
        return r.block(vectors);
    }
    const near = (values: readonly number[]): number[] => values.map(value => Math.round(value * 1e4) / 1e4 + 0);
    const LIGHT1 = 0x4001, FRONT = 0x404, BACK = 0x405, AMBIENT = 0x1200, DIFFUSE = 0x1201, SPECULAR = 0x1202, POSITION = 0x1203;

    const light = (r: Rig): void => {
        r.call("glLightfv", LIGHT1, AMBIENT, r.putFloats(0.5, 0.25, 1, 0.5));
        r.call("glLightfv", LIGHT1, DIFFUSE, r.putFloats(1, 2, 3, 4));
        r.call("glLightfv", LIGHT1, SPECULAR, r.putFloats(0.1, 0.2, 0.3, 0.4));
        r.call("glLightfv", LIGHT1, POSITION, r.putFloats(3, 0, 4, 1));
        r.call("glLightfv", LIGHT1, 0x1204, r.putFloats(0, 1, 0));
        for (const [pname, value] of [[0x1205, 7], [0x1206, 60], [0x1207, 1.5], [0x1208, 2.5], [0x1209, 3.5]]) r.call("glLightf", LIGHT1, pname, bits(value));
        r.call("glLightModelfv", 0x0B53, r.putFloats(0.5, 0.5, 0.25, 1));
        for (const [face, base] of [[FRONT, 0.25], [BACK, 0.5]]) {
            r.call("glMaterialfv", face, AMBIENT, r.putFloats(base, base, base, 0.125));
            r.call("glMaterialfv", face, DIFFUSE, r.putFloats(base * 2, 0, 0, 0.75));
            r.call("glMaterialfv", face, SPECULAR, r.putFloats(0, base * 2, 0, 0.25));
            r.call("glMaterialfv", face, 0x1600, r.putFloats(0, 0, base / 4, 1));
            r.call("glMaterialf", face, 0x1601, bits(base * 32));
        }
    };
    const planes = (r: Rig): void => {
        r.matrix(MODELVIEW, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1);
        r.call("glTexGenfv", 0x2000, 0x2501, r.putFloats(1, 2, 3, 4));
        r.call("glTexGenfv", 0x2001, 0x2502, r.putFloats(1, 2, 3, 4));
        [1, 2, 3, 4].forEach((value, i) => r.view.setFloat64(DATA + i * 8, value, true));
        r.call("glClipPlane", 0x3002, DATA);
    };
    const others = (r: Rig): void => {
        r.call("glFogfv", 0x0B66, r.putFloats(0.1, 0.2, 0.3, 0.4));
        for (const [pname, value] of [[0x0B62, 0.5], [0x0B63, 2], [0x0B64, 6]]) r.call("glFogf", pname, bits(value));
        r.call("glPointSize", bits(5));
        r.call("glDepthRange", ...doubleWords(0.25, 0.75));
        r.call("glActiveTexture", TEXTURE + 1);
        r.call("glTexEnvfv", 0x2300, 0x2201, r.putFloats(0.5, 0.25, 0.125, 1));
    };
    test.each([
        ["state.material.ambient", light, [0.25, 0.25, 0.25, 0.125]], ["state.material.back.diffuse", light, [1, 0, 0, 0.75]],
        ["state.material.front.specular", light, [0, 0.5, 0, 0.25]], ["state.material.emission", light, [0, 0, 0.0625, 1]],
        ["state.material.back.shininess", light, [16, 0, 0, 1]],
        ["state.light[1].ambient", light, [0.5, 0.25, 1, 0.5]], ["state.light[1].diffuse", light, [1, 2, 3, 4]],
        ["state.light[1].specular", light, [0.1, 0.2, 0.3, 0.4]], ["state.light[1].position", light, [3, 0, 4, 1]],
        ["state.light[1].attenuation", light, [1.5, 2.5, 3.5, 7]], ["state.light[1].spot.direction", light, [0, 1, 0, 0.5]],
        ["state.light[1].half", light, [0.3162, 0, 0.9487, 1]],
        ["state.lightmodel.ambient", light, [0.5, 0.5, 0.25, 1]], ["state.lightmodel.scenecolor", light, [0.125, 0.125, 0.125, 0.75]],
        ["state.lightmodel.back.scenecolor", light, [0.25, 0.25, 0.25, 0.75]],
        ["state.lightprod[1].ambient", light, [0.125, 0.0625, 0.25, 0.125]], ["state.lightprod[1].back.diffuse", light, [1, 0, 0, 0.75]],
        ["state.lightprod[1].front.specular", light, [0, 0.1, 0, 0.25]],
        ["state.texgen.object.s", planes, [1, 2, 3, 4]], ["state.texgen.eye.t", planes, [1, 2, 3, -1]], ["state.clip[2].plane", planes, [1, 2, 3, -1]],
        ["state.fog.color", others, [0.1, 0.2, 0.3, 0.4]], ["state.fog.params", others, [0.5, 2, 6, 0.25]],
        ["state.point.size", others, [5, 0, 1, 1]], ["state.point.attenuation", others, [1, 0, 0, 1]],
        ["state.depth.range", others, [0.25, 0.75, 0.5, 1]], ["state.texenv[1].color", others, [0.5, 0.25, 0.125, 1]],
    ] as const)("%s", (binding, calls, expected) => {
        expect(near(bound(binding, calls))).toEqual(near(expected));
    });

    // By columns, as glLoadMatrixf takes them.
    const A = [2, 0, 0, 0, 0, 4, 0, 0, 1, 0, 1, 0, 3, 5, 7, 1], P = [1, 0, 0, 0, 0, 2, 0, 0, 0, 0, -1, -1, 0, 0, -2, 0];
    const transposed = (m: readonly number[]): number[] => m.map((_, i) => m[(i & 3) * 4 + (i >> 2)]);
    const times = (a: readonly number[], b: readonly number[]): number[] =>
        a.map((_, i) => [0, 1, 2, 3].reduce((sum, k) => sum + a[k * 4 + (i & 3)] * b[(i & ~3) + k], 0));
    const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const matrices = (r: Rig): void => {
        r.matrix(MODELVIEW, ...A);
        r.matrix(PROJECTION, ...P);
        r.call("glActiveTexture", TEXTURE + 3);
        r.matrix(TEXTURE_MATRIX, ...A.map(value => value * 2));
        r.matrix(MATRIX0 + 5, ...P.map(value => value * 3));
    };
    /** By columns like the others. */
    const rows = (binding: string): number[] => transposed(bound(binding, matrices, 4));

    test("a matrix comes by rows", () => {
        expect(bound("state.matrix.modelview", matrices, 4)).toEqual(transposed(A));
        expect(bound("state.matrix.modelview.transpose", matrices, 4)).toEqual(A);
        expect(rows("state.matrix.projection")).toEqual(P);
        expect(rows("state.matrix.mvp")).toEqual(times(P, A));
        expect(rows("state.matrix.texture[3]")).toEqual(A.map(value => value * 2));
        expect(rows("state.matrix.texture")).toEqual(IDENTITY);
        expect(rows("state.matrix.program[5]")).toEqual(P.map(value => value * 3));
        expect(bound("state.matrix.modelview.row[1..2]", matrices, 2)).toEqual(transposed(A).slice(4, 12));
        expect(bound("state.matrix.modelview.transpose.row[3]", matrices)).toEqual(A.slice(12));
    });

    test("an inverse matrix undoes the matrix, and one that cannot is zero", () => {
        const general = [2, 1, 0, 3, -1, 4, 2, 0, 5, 0, 1, -2, 1, 3, 6, 1];
        const set = (r: Rig): void => { matrices(r); r.matrix(MODELVIEW, ...general); };
        const inverse = transposed(bound("state.matrix.modelview.inverse", set, 4));
        expect(near(times(inverse, general))).toEqual(IDENTITY);
        expect(near(times(general, inverse))).toEqual(IDENTITY);
        expect(bound("state.matrix.modelview.invtrans", set, 4)).toEqual(inverse);
        expect(near(times(rows("state.matrix.mvp.inverse"), times(P, A)))).toEqual(IDENTITY);
        expect(bound("state.matrix.modelview.inverse", r => r.matrix(MODELVIEW, ...Array(16).fill(1)), 4)).toEqual(Array(16).fill(0));
    });

    test("shaders in GLSL get the same matrices by their old names", () => {
        const r = makeRig(), name = r.call("glCreateProgram");
        const vertex = "void main() { gl_Position = gl_ModelViewProjectionMatrix * gl_Vertex + gl_TextureMatrix[3] * gl_Vertex"
            + " + gl_ModelViewMatrixInverseTranspose * gl_Vertex + gl_ProjectionMatrixTranspose * gl_Vertex + vec4(gl_NormalMatrix * gl_Normal, 0.0); }";
        for (const [type, text] of [[0x8B31, vertex], [0x8B30, "void main() { gl_FragColor = vec4(1.0); }"]] as const) {
            const shader = r.call("glCreateShader", type);
            r.view.setUint32(SCRATCH, r.writeText(text, TEXT), true);
            r.call("glShaderSource", shader, 1, SCRATCH, 0);
            r.call("glCompileShader", shader);
            r.call("glAttachShader", name, shader);
        }
        r.call("glLinkProgram", name);
        r.call("glUseProgram", name);
        matrices(r);
        const [draw] = r.draw(), values = new Float32Array(draw.defaultBlock.slice().buffer);
        const { executable } = r.context().objects.program!;
        const value = (uniform: string, element = 0): number[] => {
            const { offset, stride, columns } = executable!.byName.get(uniform)!;
            return [...values.subarray(offset + element * stride, offset + element * stride + columns * 4)];
        };
        const inverse = transposed(bound("state.matrix.modelview.inverse", matrices, 4));
        expect(value("gl_ModelViewProjectionMatrix")).toEqual(times(P, A));
        expect(value("gl_TextureMatrix[0]", 3)).toEqual(A.map(entry => entry * 2));
        expect(value("gl_ModelViewMatrixInverseTranspose")).toEqual(transposed(inverse));
        expect(value("gl_ProjectionMatrixTranspose")).toEqual(transposed(P));
        const normal = value("gl_NormalMatrix");
        expect([0, 1, 2].flatMap(column => normal.slice(column * 4, column * 4 + 3))).toEqual([0, 1, 2].flatMap(row => [0, 1, 2].map(column => inverse[column * 4 + row])));
    });
});

describe("the matrices of programs", () => {
    test("have a mode, a stack of one, and queries for the current one", () => {
        const r = makeRig();
        r.matrix(MATRIX0 + 7, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16);
        r.call("glGetFloatv", 0x8641, SCRATCH);
        expect(r.floats(SCRATCH, 5)).toEqual([1, 2, 3, 4, 5]);
        r.call("glGetFloatv", 0x88B7, SCRATCH);
        expect(r.floats(SCRATCH, 5)).toEqual([1, 5, 9, 13, 2]);
        expect([r.integer(0x0BA0), r.integer(0x8640), r.integer(0x862E), r.integer(0x862F), r.error()]).toEqual([MATRIX0 + 7, 1, 1, 8, 0]);
        r.call("glPushMatrix");
        expect(r.error()).toBe(0x503);
        r.call("glMatrixMode", MATRIX0 + 8);
        expect([r.error(), r.integer(0x0BA0)]).toEqual([INVALID_ENUM, MATRIX0 + 7]);
    });
});

describe("a draw", () => {
    const arrays = (r: Rig): void => {
        r.view.setUint32(DATA, 0, true);
        for (let i = 0; i < 12; i++) r.view.setFloat32(DATA + i * 4, i, true);
        r.call("glVertexPointer", 2, FLOAT, 0, DATA);
        r.call("glEnableClientState", 0x8074);
    };

    test("needs a loaded program for each target that is enabled", () => {
        const r = makeRig();
        arrays(r);
        r.call("glEnable", VERTEX);
        expect([r.call("glIsEnabled", VERTEX), r.call("glIsEnabled", FRAGMENT)]).toEqual([1, 0]);
        expect([r.draw().length, r.error()]).toEqual([0, INVALID_OPERATION]);
        r.load(VERTEX, MOVE);
        r.call("glEnable", FRAGMENT);
        expect([r.draw().length, r.error()]).toEqual([0, INVALID_OPERATION]);
        r.load(FRAGMENT, WHITE);
        expect([r.draw().length, r.error()]).toEqual([1, 0]);
        r.call("glDisable", FRAGMENT);
        r.call("glDisable", VERTEX);
        const { commands } = r.context();
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        expect([commands.count, r.reader.take(r.context()).length]).toEqual([1, 0]);
    });

    test("runs a program of glUseProgram first", () => {
        const r = makeRig();
        arrays(r);
        r.use(VERTEX, MOVE);
        r.use(FRAGMENT, WHITE);
        const [first] = r.draw(), name = r.call("glCreateProgram"), shader = r.call("glCreateShader", 0x8B31);
        r.view.setUint32(SCRATCH, r.writeText("void main() { gl_Position = gl_Vertex; }", TEXT), true);
        r.call("glShaderSource", shader, 1, SCRATCH, 0);
        r.call("glCompileShader", shader);
        r.call("glAttachShader", name, shader);
        r.call("glLinkProgram", name);
        r.call("glUseProgram", name);
        const [second] = r.draw();
        r.call("glUseProgram", 0);
        const [third] = r.draw();
        expect([second.pipeline === first.pipeline, third.pipeline === first.pipeline]).toEqual([false, true]);
    });

    test("reads the arrays by their kind: conventional ones and generic ones", () => {
        const r = makeRig();
        arrays(r);
        r.use(VERTEX, "!!ARBvp1.0 ADD result.position, vertex.position, vertex.attrib[3]; MOV result.color, vertex.color; MOV result.texcoord[0], vertex.texcoord[2]; END");
        r.use(FRAGMENT, "!!ARBfp1.0 ADD result.color, fragment.color, fragment.texcoord[0]; END");
        r.call("glColor4f", ...[0.5, 0.25, 0, 1].map(bits));
        r.call("glMultiTexCoord2f", TEXTURE + 2, bits(8), bits(9));
        r.call("glVertexAttribPointer", 3, 1, FLOAT, 0, 4, DATA + 24);
        r.call("glEnableVertexAttribArray", 3);
        const [{ vertices }] = r.draw(), { vertexInputs } = [...r.reader.programs.values()].at(-1)!;
        expect(vertexInputs.map(({ attribute }) => attribute)).toContain(3);
        const of = (attribute: number): number[][] => vertices.map(vertex => vertex[vertexInputs.findIndex(input => input.attribute === attribute)]);
        expect(of(0)).toEqual([[0, 1, 0, 1], [2, 3, 0, 1], [4, 5, 0, 1]]);
        expect(of(10)).toEqual(Array(3).fill([8, 9, 0, 1]));
        // The colour and generic attribute 3 have the same number.
        expect(of(3).map(([x]) => x)).toEqual([6, 7, 8]);
    });

    test("takes its textures from the units that the text names", () => {
        const r = makeRig();
        arrays(r);
        const names = [0, 6].map(unit => {
            r.call("glGenTextures", 1, SCRATCH);
            const name = r.view.getUint32(SCRATCH, true);
            r.call("glActiveTexture", TEXTURE + unit);
            r.call("glBindTexture", 0x0DE1, name);
            r.call("glTexImage2D", 0x0DE1, 0, 0x1908, 1, 1, 0, 0x1908, 0x1401, DATA);
            return name;
        });
        r.use(VERTEX, MOVE);
        r.use(FRAGMENT, "!!ARBfp1.0 TEMP a, b; TEX a, {0}, texture[6], 2D; TEX b, {0}, texture[0], 2D; ADD result.color, a, b; END");
        const [{ textures }] = r.draw();
        expect([...textures].sort()).toEqual([...names].sort());
        const executable = [...r.context().objects.assembly.links.values()].flatMap(pairs => [...pairs.values()])[0]!;
        expect(textures.map((texture, slot) => [texture, executable.units[slot]]).sort()).toEqual([[names[0], 0], [names[1], 6]]);
    });

    test("links a pair once, and again after a new text", () => {
        const r = makeRig();
        arrays(r);
        const vertex = r.use(VERTEX, MOVE), first = r.use(FRAGMENT, WHITE);
        const { links } = r.context().objects.assembly, count = (): number => [...links.values()].reduce((sum, pairs) => sum + pairs.size, 0);
        r.draw();
        const second = r.use(FRAGMENT, "!!ARBfp1.0 MOV result.color, {0.5}; END");
        r.draw();
        r.call("glBindProgramARB", FRAGMENT, first);
        r.draw();
        expect([count(), r.reader.programs.size]).toEqual([2, 2]);
        r.load(FRAGMENT, "!!ARBfp1.0 MOV result.color, {0.25}; END");
        r.draw();
        expect([count(), r.reader.programs.size]).toEqual([2, 2]);
        r.view.setUint32(SCRATCH, second, true);
        r.call("glDeleteProgramsARB", 1, SCRATCH);
        r.draw();
        expect([count(), r.reader.programs.size]).toEqual([1, 1]);
        r.view.setUint32(SCRATCH, vertex, true);
        r.call("glDeleteProgramsARB", 1, SCRATCH);
        r.call("glDisable", VERTEX);
        r.call("glDisable", FRAGMENT);
        r.draw();
        expect(links.size).toBe(0);
    });

    test("puts constants of the text and parameters where the text reads them", () => {
        const r = makeRig();
        r.use(VERTEX, "!!ARBvp1.0 PARAM p[4] = { {1, 2, 3, 4}, program.env[7..8], {5} }; ADDRESS a; ARL a.x, vertex.position.x; MOV result.position, p[a.x]; END");
        r.use(FRAGMENT, WHITE);
        [[7, 10], [8, 20]].forEach(([index, value]) => r.call("glProgramEnvParameter4fARB", VERTEX, index, ...Array(4).fill(bits(value))));
        expect(r.block(4)).toEqual([1, 2, 3, 4, 10, 10, 10, 10, 20, 20, 20, 20, 5, 5, 5, 5]);
    });

    test("with OPTION ARB_position_invariant follows the matrices", () => {
        const r = makeRig();
        r.use(VERTEX, "!!ARBvp1.0 OPTION ARB_position_invariant; MOV result.color, vertex.color; END");
        r.use(FRAGMENT, WHITE);
        r.matrix(MODELVIEW, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1);
        const [{ defaultBlock }] = r.draw();
        expect([...new Float32Array(defaultBlock.slice().buffer)]).toEqual([1, 0, 0, 5, 0, 1, 0, 6, 0, 0, 1, 7, 0, 0, 0, 1]);
    });

    test("comes from a list with the programs that the list binds", () => {
        const r = makeRig();
        arrays(r);
        const vertex = r.use(VERTEX, MOVE), fragment = r.use(FRAGMENT, WHITE);
        [VERTEX, FRAGMENT].forEach(target => r.call("glBindProgramARB", target, 0));
        r.call("glNewList", 1, COMPILE);
        r.call("glBindProgramARB", VERTEX, vertex);
        r.call("glBindProgramARB", FRAGMENT, fragment);
        r.load(FRAGMENT, "!!ARBfp1.0 MOV result.color, {0.5}; END");
        r.call("glEndList");
        r.mem.fill(0, TEXT, TEXT + 64);
        expect([r.about(VERTEX, 0x8677), r.about(FRAGMENT, 0x8677)]).toEqual([0, 0]);
        r.call("glCallList", 1);
        expect([r.about(VERTEX, 0x8677), r.about(FRAGMENT, 0x8677), r.error(), r.draw().length]).toEqual([vertex, fragment, 0, 1]);
        expect(r.about(FRAGMENT, 0x8627)).toBeGreaterThan(WHITE.length);
    });
});

test("a plain context and the core profile know none of it", () => {
    for (const profile of [null, CORE]) {
        const r = makeRig(profile);
        r.load(VERTEX, MOVE);
        r.load(FRAGMENT, WHITE);
        for (const target of [VERTEX, FRAGMENT]) r.call("glEnable", target);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        expect([r.reader.take(r.context()).length, r.error()]).toEqual([0, 0]);
        for (const name of [0x864B, 0x862F, 0x8640, 0x8641]) expect([r.integer(name), r.error()]).toEqual([-77, INVALID_ENUM]);
        expect(r.call("glGetString", 0x8874)).toBe(0);
        r.call("glMatrixMode", MATRIX0);
        expect(r.error()).toBe(INVALID_ENUM);
    }
});
