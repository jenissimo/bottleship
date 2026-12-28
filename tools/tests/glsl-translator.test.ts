import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
    compileShader, componentOffsets, linkProgram, vertexModuleText, type LinkedProgram, type LinkOptions, type ShaderStage,
} from "../../src/worker/modules/opengl32/glsl";
import { probeOfflineWgslValidator, validateWgslOffline } from "../d3d9-parity/wgsl-validator";
import { GLSL_PROGRAMS } from "./fixtures/glsl-programs";
import { useProcessTestTimeout } from "./helpers/process-test-timeout";
useProcessTestTimeout();

const capability = probeOfflineWgslValidator();
const EXTENSIONS = ["GL_ARB_shader_texture_lod", "GL_ARB_texture_rectangle"];

const unitOf = (stage: ShaderStage, source: string) => {
    const { unit, log } = compileShader(stage, source, { extensions: EXTENSIONS });
    if (!unit) throw new Error(log);
    return unit;
};

function programOf(vertex: string, fragment: string, options?: LinkOptions): LinkedProgram {
    const { program, log } = linkProgram([unitOf("vertex", vertex), unitOf("fragment", fragment)], options);
    if (!program) throw new Error(log);
    return program;
}

function accept(name: string, text: string): void {
    const result = validateWgslOffline(text, capability);
    expect(result.status, `${name}: ${result.diagnostics ?? result.reason}\n${text}`).toBe("passed");
}

const VERTEX = "#version 150\nin vec4 position; void main() { gl_Position = position; }";
const errorOf = (source: string, stage: ShaderStage = "fragment"): string => {
    const { unit, log } = compileShader(stage, source);
    expect(unit, source).toBeNull();
    return log;
};
const mainBody = (body: string, head = ""): string => `#version 150\n${head}\nout vec4 color;\nvoid main() {\n${body}\n}`;
/** Text of the translated main() of a fragment shader. */
const bodyOf = (body: string, head = ""): string => {
    const { text } = programOf(VERTEX, mainBody(body, head)).fragment;
    return /fn f_main\(\) \{\n([^]*?)\n\}/.exec(text)![1].replace(/^ {4}/gm, "");
};

describe.skipIf(!capability.available)("GLSL programs become valid WGSL", () => {
    for (const { name, vertex, fragment } of GLSL_PROGRAMS) {
        test(name, () => {
            const program = programOf(vertex, fragment);
            accept(`${name} vertex`, vertexModuleText(program, []));
            accept(`${name} fragment`, program.fragment.text);
        });
    }

    test("arrays of plain integers feed float attributes through a conversion", () => {
        const program = programOf("#version 150\nin vec4 a; in float b; in mat2 c; void main() { gl_Position = a * b + c[1].xyxy; }", mainBody("color = vec4(1);"));
        expect(program.vertexInputs.map(input => input.components)).toEqual([4, 1, 2, 2]);
        const text = vertexModuleText(program, ["int", "uint", "float", "int"]);
        expect(text).toContain("@location(0) a0: vec4i, @location(1) a1: u32, @location(2) a2: vec2f, @location(3) a3: vec2i");
        expect(text).toContain("v_a = vec4f(bsIn.a0);");
        expect(text).toContain("v_c[1] = vec2f(bsIn.a3);");
        accept("converted", text);
    });

    // A directory of name_vertex.glsl and name_fragment.glsl files, for shaders that cannot be in the repository.
    const corpus = process.env.BS_GLSL_CORPUS;
    test.skipIf(!corpus)("shaders of a local directory", () => {
        const files = readdirSync(corpus!).filter(file => file.endsWith("_vertex.glsl"));
        expect(files.length).toBeGreaterThan(0);
        for (const file of files) {
            const fragmentFile = join(corpus!, file.replace("_vertex", "_fragment"));
            let fragment = mainBody("color = vec4(1);");
            try { fragment = readFileSync(fragmentFile, "utf8"); } catch { /* depth-only programs have one stage */ }
            const program = programOf(readFileSync(join(corpus!, file), "utf8"), fragment);
            accept(file, vertexModuleText(program, []));
            accept(fragmentFile, program.fragment.text);
        }
    });
});

describe("preprocessor", () => {
    const colorOf = (source: string): string => {
        const { text } = programOf(VERTEX, source).fragment;
        return /v_color = (.*);/.exec(text)![1];
    };
    const check = (head: string, value: string, expected: string): void =>
        expect(colorOf(`${head}\nout vec4 color; void main() { color = vec4(${value}); }`)).toBe(expected);

    test("macros nest, take arguments, paste and do not recurse", () => {
        check("#version 150\n#define A 2.0\n#define TWICE(x) ((x) * A)\n#define APPLY(f, x) f(x)", "APPLY(TWICE, 1.0 + A)", "vec4f(6.0f)");
        check("#version 150\n#define PASTE(a, b) a ## b\n#define NAME 7.0", "PASTE(NA, ME)", "vec4f(7.0f)");
        check("#version 150\n#define F (3.0)\n#define G(x, y) x", "G(F, (1.0, 2.0))", "vec4f(3.0f)");
        check("#version 150\n#define EMPTY\n#define LONG 1.0 \\\n + 1.0", "EMPTY LONG EMPTY", "vec4f(2.0f)");
        const loop = compileShader("fragment", mainBody("color = vec4(self);", "#define self self\nuniform float self;"));
        expect(loop.log).toBe("");
    });

    test("conditions", () => {
        check("#version 150\n#if __VERSION__ >= 150 && defined(GL_core_profile) && !defined FOO\n#define V 1.0\n#else\n#define V 2.0\n#endif", "V", "vec4f(1.0f)");
        check("#version 150\n#ifdef FOO\n#error no\n#elif (1 << 3) == 8 || UNKNOWN / 0\n#define V 4.0\n#elif 1\n#define V 5.0\n#endif", "V", "vec4f(4.0f)");
        check("#version 150\n#if 0\n#if 1\n#define V 1.0\n#endif\n' anything `\n#else\n#define V 8.0\n#endif", "V", "vec4f(8.0f)");
    });

    test("the version defaults to 1.10 and extensions answer for themselves", () => {
        check("#if __VERSION__ == 110\n#define V 1.0\n#endif", "V", "vec4f(1.0f)");
        const { log, unit } = compileShader("fragment", "#extension GL_NOT_THERE : enable\nvoid main() {}");
        expect(unit).not.toBeNull();
        expect(log).toBe("0(1) : warning: extension 'GL_NOT_THERE' is not supported\n");
        expect(errorOf("#extension GL_NOT_THERE : require\nvoid main() {}")).toBe("0(1) : error: extension 'GL_NOT_THERE' is not supported\n");
        const known = compileShader("fragment", "#ifndef GL_YES\n#error missing\n#endif\n#extension GL_YES : require\nvoid main() {}", { extensions: ["GL_YES"] });
        expect(known.log).toBe("");
    });
});

describe("errors name their line", () => {
    const cases: readonly (readonly [string, string, string])[] = [
        ["undefined variable", "color = vec4(1.0);\ncolor.x = missing;", '0(6) : error: undefined variable "missing"'],
        ["undefined function", "color = nothing(1.0);", '0(5) : error: undefined function "nothing"'],
        ["wrong argument types", "color = texture(1.0, vec2(0));", '0(5) : error: no version of "texture" takes (float, vec2)'],
        ["narrowing", "int i = 1.5;", "0(5) : error: cannot convert float to int"],
        ["operand types", "color = vec4(1) + vec3(1);", "0(5) : error: operator + does not take vec4 and vec3"],
        ["swizzle", "color.xq = vec2(1);", '0(5) : error: "xq" is not a component selection of vec4'],
        ["component twice", "color.xx = vec2(1);", "0(5) : error: a component is assigned twice"],
        ["constant index", "float a[2]; a[2] = 1.0;", "0(5) : error: index 2 is out of range"],
        ["assignment to a constant", "const float a = 1.0; a = 2.0;", "0(5) : error: the left side cannot be assigned"],
        ["condition", "if (1) { }", "0(5) : error: a condition must be bool, not int"],
        ["constructor", "color = vec4(vec2(1), 1.0);", "0(5) : error: too few values for vec4"],
        ["redeclaration", "float a; float a;", '0(5) : error: "a" is already declared in this scope'],
        ["missing semicolon", "color = vec4(1)\n;", ""],
        ["syntax", "color = ;", "0(5) : error: syntax error, unexpected ';'"],
    ];
    for (const [name, body, expected] of cases) {
        test(name, () => {
            const { log } = compileShader("fragment", mainBody(body));
            expect(log).toBe(expected && `${expected}\n`);
        });
    }

    test("of the whole shader", () => {
        expect(errorOf("#version 150\nuniform float a;\nvoid main() { a = 1.0; }")).toBe('0(3) : error: "a" cannot be assigned\n');
        expect(errorOf("#version 150\nvoid f(int a) {}\nvoid f(int b) {}\nvoid main() {}")).toBe('0(3) : error: "f" already has a body\n');
        expect(errorOf("#version 150\n#if 1\nvoid main() {}")).toBe("0(3) : error: #if without #endif\n");
        expect(errorOf("#version 150\n/* two\nlines */\nvoid main() { discard; }", "vertex")).toBe("0(4) : error: 'discard' is for fragment shaders only\n");
        expect(errorOf("#version 150\nvoid main() {")).toContain("missing '}'");
        expect(errorOf("#version 990\nvoid main() {}")).toBe("0(1) : error: #version 990 is not supported\n");
    });

    test("drivers accept int for uint and warn", () => {
        const { log, unit } = compileShader("fragment", mainBody("uint a = 1; color = vec4(a);"));
        expect(unit).not.toBeNull();
        expect(log).toBe("0(5) : warning: implicit conversion of int to uint\n");
    });
});

describe("order of evaluation", () => {
    test("operands before a side effect are saved first", () => {
        expect(bodyOf("int i = 1; int j = i + i++; color = vec4(i, j, 0, 0);")).toBe([
            "var v_i: i32 = 1i;",
            "let t0 = v_i;",
            "let t1 = v_i;",
            "v_i = (t1 + 1i);",
            "let v_j = (t0 + t1);",
            "v_color = vec4f(f32(v_i), f32(v_j), 0.0f, 0.0f);",
        ].join("\n"));
    });

    test("the right side of && runs only when the left one holds", () => {
        expect(bodyOf("int i = 1; bool b = color.x > 0.0 && i++ > 0; color.y = float(b);")).toBe([
            "var v_i: i32 = 1i;",
            "var t0 = (v_color.x > 0.0f);",
            "if (t0) {",
            "    let t1 = v_i;",
            "    v_i = (t1 + 1i);",
            "    t0 = (t1 > 0i);",
            "}",
            "let v_b = t0;",
            "v_color.y = f32(v_b);",
        ].join("\n"));
    });

    test("an out argument with a swizzle is copied back", () => {
        expect(bodyOf("split(color.zw);", "void split(out vec2 a) { a = vec2(1.0); }")).toBe([
            "var t0: vec2f;",
            "f_split(&t0);",
            "let t1 = t0;",
            "v_color.z = t1.x;",
            "v_color.w = t1.y;",
        ].join("\n"));
    });

    test("continue still runs the loop's step", () => {
        expect(bodyOf("for (int i = 0; i < 4; i++) { if (i == 2) continue; color.x += 1.0; }")).toBe([
            "var v_i: i32 = 0i;",
            "loop {",
            "    if (!(v_i < 4i)) { break; }",
            "    if ((v_i == 2i)) {",
            "        continue;",
            "    }",
            "    v_color.x = (v_color.x + 1.0f);",
            "    continuing {",
            "        v_i = (v_i + 1i);",
            "    }",
            "}",
        ].join("\n"));
    });
});

describe("what a linked program reports", () => {
    test("std140 offsets", () => {
        const program = programOf(`#version 150
            struct S { float a; vec3 b; };
            layout(std140) uniform Block {
                float f; vec2 v2; vec3 v3; float tail; float list[2]; mat3 m; S s[2]; layout(row_major) mat2x3 r; int last;
            };
            void main() { gl_Position = vec4(f + float(last)); }`, mainBody("color = vec4(1);"));
        const [block] = program.blocks;
        expect(block.size).toBe(240);
        expect(Object.fromEntries(block.entries.map(entry => [entry.name, entry.offset]))).toEqual({
            f: 0, v2: 8, v3: 16, tail: 28, "list[0]": 32, m: 64, "s[0].a": 112, "s[0].b": 128, "s[1].a": 144, "s[1].b": 160,
            r: 176, last: 224,
        });
        const row = block.entries.find(entry => entry.name === "r")!;
        expect([row.matrixStride, row.rowMajor, componentOffsets(row)]).toEqual([16, true, [0, 4, 8, 1, 5, 9]]);
        expect(block.entries.find(entry => entry.name === "list[0]")).toMatchObject({ arraySize: 2, arrayStride: 16 });
    });

    test("only uniforms that are read count, and both stages share one block", () => {
        const program = programOf(
            "#version 150\nuniform vec4 a; uniform vec4 unused; uniform float both; in vec4 p; void main() { gl_Position = p * a * both; }",
            mainBody("color = vec4(both) + b + texture(image[1], vec2(0));", "uniform float both = 2.0; uniform vec4 b; uniform vec4 other; uniform sampler2D image[2];"),
        );
        expect(program.uniforms.map(({ name, offset }) => [name, offset])).toEqual([["both", 0], ["b", 16], ["a", 32]]);
        expect(program.initialValues).toEqual([{ name: "both", values: [2] }]);
        expect(program.samplers.map(({ name, slots }) => [name, slots])).toEqual([["image[0]", [-1, 0]]]);
        expect(program.defaultBlockSize).toBe(48);
    });

    test("attribute locations: bound, declared, automatic and legacy", () => {
        const program = programOf(
            "#version 330\nlayout(location = 1) in vec4 one; in vec4 automatic; in mat2 wide; in vec4 bound; void main() { gl_Position = one + automatic + bound + wide[0].xyxy; }",
            mainBody("color = vec4(1);"), { attributeLocations: new Map([["bound", 0], ["absent", 5]]) },
        );
        expect(program.attributes.map(({ name, location }) => [name, location])).toEqual([["bound", 0], ["one", 1], ["automatic", 2], ["wide", 3]]);
        expect(program.vertexInputs.map(({ attribute }) => attribute)).toEqual([0, 1, 2, 3, 4]);
        const legacy = programOf("void main() { gl_Position = gl_Vertex + gl_MultiTexCoord1; gl_FrontColor = gl_Color; }", "void main() { gl_FragColor = gl_Color; }");
        expect(legacy.attributes.map(({ name, location }) => [name, location])).toEqual([["gl_Vertex", 0], ["gl_Color", 3], ["gl_MultiTexCoord1", 9]]);
    });

    test("a stage lists exactly the constants it declares", () => {
        for (const { vertex, fragment } of GLSL_PROGRAMS) {
            const program = programOf(vertex, fragment);
            for (const { text, overrides } of [program.vertex, program.fragment]) {
                expect([...text.matchAll(/^override (\w+)/gm)].map(match => match[1])).toEqual([...overrides]);
            }
        }
    });

    test("the same source gives the same program", () => {
        for (const { vertex, fragment } of GLSL_PROGRAMS) {
            expect(JSON.stringify(programOf(vertex, fragment))).toBe(JSON.stringify(programOf(vertex, fragment)));
        }
    });

    test("link errors", () => {
        const linkLog = (vertex: string, fragment: string): string => {
            const { program, log } = linkProgram([unitOf("vertex", vertex), unitOf("fragment", fragment)]);
            expect(program).toBeNull();
            return log;
        };
        expect(linkLog("#version 150\nout vec3 n; void main() { n = vec3(0); gl_Position = vec4(0); }", mainBody("color = n;", "in vec4 n;")))
            .toBe('error: "n" is vec3 in the vertex shader and vec4 in the fragment shader\n');
        expect(linkLog("#version 150\nuniform vec3 u; void main() { gl_Position = u.xyzz; }", mainBody("color = u;", "uniform vec4 u;")))
            .toContain('uniform "u" is vec4 in one shader and vec3 in another');
        expect(linkLog(VERTEX, mainBody("color = vec4(f());", "float f();"))).toContain('function "f" has no body');
        expect(linkLog(VERTEX, mainBody("color = vec4(f(1.0));", "float f(float x) { return x > 9.0 ? x : f(x); }"))).toContain('"f" calls itself');
        expect(linkProgram([unitOf("fragment", mainBody("color = vec4(1);"))]).log).toBe("error: the program has no vertex shader\n");
    });

    test("a program without a fragment shader has a fragment stage without outputs", () => {
        const { program, log } = linkProgram([unitOf("vertex", "#version 150\nin vec4 at; uniform mat4 m; out vec4 unread; void main() { gl_Position = m * at; unread = at; }")]);
        expect(log).toBe("");
        expect(program!.outputs).toEqual([]);
        expect(program!.fragment.overrides).toEqual([]);
        expect(program!.fragment.text).toMatch(/@fragment fn fragmentMain\(\) \{\}\s*$/);
        expect(program!.vertex.text).not.toContain("l0");
        expect(program!.uniforms.map(({ name }) => name)).toEqual(["m"]);
    });

    test("an input without an output reads zero and is reported", () => {
        const { program, log } = linkProgram([unitOf("vertex", VERTEX), unitOf("fragment", mainBody("color = n;", "in vec4 n;"))]);
        expect(program).not.toBeNull();
        expect(log).toBe('warning: the vertex shader does not write "n"\n');
    });

    test("a name without its effect is reported", () => {
        const vertex = unitOf("vertex", "void main() { gl_Position = gl_Vertex; gl_ClipVertex = gl_Vertex; }");
        const { program, log } = linkProgram([vertex, unitOf("fragment", mainBody("color = vec4(1);"))]);
        expect(program).not.toBeNull();
        expect(log).toBe("warning: gl_ClipVertex has no effect\n");
    });

    test("functions of a second shader object of the stage are found", () => {
        const helper = unitOf("fragment", "#version 150\nuniform float scale; float helper(float x) { return x * scale; }");
        const main = unitOf("fragment", mainBody("color = vec4(helper(2.0)) * scale;", "uniform float scale; float helper(float x);"));
        const { program, log } = linkProgram([unitOf("vertex", VERTEX), main, helper]);
        expect(log).toBe("");
        expect(program!.uniforms.map(uniform => uniform.name)).toEqual(["scale"]);
    });
});
