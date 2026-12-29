import { describe, expect, test } from "bun:test";
import { assembleProgram, PROGRAM_LIMITS, type AssembledProgram, type ProgramLimits } from "../../src/worker/modules/opengl32/arb";
import { broadcastText, compileShader, linkProgram, vertexModuleText, type ShaderStage, type ShaderUnit } from "../../src/worker/modules/opengl32/glsl";
import { probeOfflineWgslValidator, validateWgslOffline } from "../d3d9-parity/wgsl-validator";
import { ASSEMBLY_CASES } from "../glsl-differential/assembly-cases";
import { useProcessTestTimeout } from "./helpers/process-test-timeout";
useProcessTestTimeout();

const capability = probeOfflineWgslValidator();

const HEADER = { vertex: "!!ARBvp1.0", fragment: "!!ARBfp1.0" };
function assemble(stage: ShaderStage, text: string): AssembledProgram {
    const { program, log, errorPosition } = assembleProgram(stage, `${HEADER[stage]}\n${text}\nEND`);
    if (!program) throw new Error(log);
    expect(errorPosition).toBe(-1);
    return program;
}
const vertex = (text: string): AssembledProgram => assemble("vertex", text);
const fragment = (text: string): AssembledProgram => assemble("fragment", text);

const unitOf = (stage: ShaderStage, text: string): ShaderUnit => {
    if (text.startsWith("!!")) return assembleProgram(stage, text).program!.unit;
    const { unit, log } = compileShader(stage, text);
    if (!unit) throw new Error(log);
    return unit;
};
const PLAIN_VERTEX = "void main() { gl_Position = gl_Vertex; }";
/** Text of the translated main() of a fragment program. */
const bodyOf = (text: string): string => {
    const { program } = linkProgram([unitOf("vertex", PLAIN_VERTEX), fragment(text).unit]);
    return /fn f_main\(\) \{\n([^]*?)\n\}/.exec(program!.fragment.text)![1].replace(/^ {4}/gm, "");
};

/** `^` in the text marks where the error has to be reported. */
function errorOf(stage: ShaderStage, marked: string, limits?: ProgramLimits): string {
    const text = `${HEADER[stage]}\n${marked.replace("^", "")}`;
    const { program, errorPosition, log } = assembleProgram(stage, text, limits);
    expect(program, text).toBeNull();
    expect(errorPosition, `${log}${text}`).toBe(HEADER[stage].length + 1 + (marked.includes("^") ? marked.indexOf("^") : marked.length));
    return /: error: (.*)\n$/.exec(log)![1];
}

describe.skipIf(!capability.available)("ARB assembly programs become valid WGSL", () => {
    for (const { name, source, vertex: vertexText } of ASSEMBLY_CASES) test(name, () => {
        const { program, log } = linkProgram([unitOf("vertex", vertexText!), unitOf("fragment", source)]);
        expect(program, log).not.toBeNull();
        for (const text of [vertexModuleText(program!, []), program!.fragment.text, broadcastText(program!.fragment, 8)]) {
            const result = validateWgslOffline(text, capability);
            expect(result.status, `${result.diagnostics ?? result.reason}\n${text}`).toBe("passed");
        }
    });
});

describe("reading the text", () => {
    test("spaces, comments, line ends and what follows the program do not count", () => {
        const { program } = assembleProgram("fragment", "!!ARBfp1.0 # no line of its own\r\nTEMP\ta$_1;#x\rMOV a$_1,1;\n\n MOV result.color,a$_1;END MOV nothing \x00 {");
        expect(program!.resources).toMatchObject({ instructions: 2, temporaries: 1 });
    });

    test("every spelling of a number", () => {
        expect(bodyOf("MOV result.color, { 1., .5, -2e-1, +3E2 };")).toContain("vec4f(1.0f, 0.5f, -0.2f, 300.0f)");
        expect(bodyOf("MOV result.color, { 1, 2 };")).toContain("vec4f(1.0f, 2.0f, 0.0f, 1.0f)");
        expect(bodyOf("MOV result.color, -2;")).toContain("vec4f(-2.0f)");
        expect(bodyOf("PARAM half = 0.5; MOV result.color, -half;")).toContain("vec4f(-0.5f)");
    });

    test("an alias is another name of the same register", () => {
        expect(bodyOf("TEMP a; ALIAS b = a; MOV b, 1; MOV result.color, a;")).toContain("v_r0 = vec4f(1.0f);\nv_gl_FragColor = v_r0;");
    });

    test("a name may be a word that only the other kind of program reserves", () => {
        expect(vertex("TEMP texture, KIL; MOV texture, 1; MOV KIL, texture; MOV result.position, KIL;").resources.temporaries).toBe(2);
        expect(fragment("TEMP ARL, vertex; MOV ARL, 1; MOV vertex, ARL; MOV result.color, vertex;").resources.temporaries).toBe(2);
    });
});

describe("errors name their place", () => {
    const cases: readonly (readonly [ShaderStage, string, string])[] = [
        ["vertex", "MOV result.position, ^nothing; END", '"nothing" is not declared'],
        ["vertex", "TEMP a; ^FOO a, a; END", 'unknown instruction "FOO"'],
        ["vertex", "TEMP a; ^LRP a, a, a, a; END", 'unknown instruction "LRP"'],
        ["vertex", "TEMP a; ^MOV_SAT a, 1; END", 'unknown instruction "MOV_SAT"'],
        ["fragment", "TEMP a; ^ARL a.x, a.x; END", 'unknown instruction "ARL"'],
        ["fragment", "TEMP a; ^constructor a, a; END", 'unknown instruction "constructor"'],
        ["fragment", "TEMP a; MOV a, 1 ^MOV a, 1; END", 'expected ";", found "MOV"'],
        ["fragment", "TEMP a; MOV a, 1;^", 'expected a statement, found the end of the text'],
        ["fragment", "TEMP a; MOV a ^! 1; END", 'unexpected character "!"'],
        ["fragment", "TEMP a, ^a; END", '"a" is declared twice'],
        ["fragment", "TEMP ^MUL_SAT; END", '"MUL_SAT" is a reserved word'],
        ["fragment", "TEMP a; RCP a, a^; END", 'expected ".", found ";"'],
        ["fragment", "TEMP a; RCP a, a.^xy; END", '"xy" is not one component'],
        ["fragment", "TEMP a; MOV a, a.^xyz; END", '"xyz" is not a swizzle'],
        ["fragment", "TEMP a; MOV a, a.^xyzg; END", '"xyzg" is not a swizzle'],
        ["fragment", "TEMP a; MOV a.^yx, a; END", '"yx" is not a write mask'],
        ["vertex", "TEMP a; MOV a.^rgb, a; END", '"rgb" is not a write mask'],
        ["fragment", "TEMP a; SWZ a, a, x, 0, ^g, 1; END", '"xg" is not a swizzle'],
        ["fragment", "MOV ^fragment.color, 1; END", '"fragment" is not declared'],
        ["fragment", "ATTRIB c = fragment.color; MOV ^c, 1; END", '"c" cannot be written'],
        ["fragment", "OUTPUT o = result.color; MOV o, ^o; END", '"o" cannot be read'],
        ["fragment", "MOV result.color, fragment.^normal; END", 'expected "position" or "color" or "fogcoord" or "texcoord", found "normal"'],
        ["fragment", "MOV result.color, fragment.texcoord[^8]; END", "texture unit 8 is out of range, the highest is 7"],
        ["vertex", "MOV result.position, vertex.attrib[^16]; END", "attribute 16 is out of range, the highest is 15"],
        ["vertex", "MOV result.position, vertex.position; ADD result.color, 1, ^vertex.attrib[0]; END",
            "vertex.attrib[0] and the named attribute in its place exclude each other"],
        ["vertex", "ATTRIB a = vertex.attrib[9]; ATTRIB b = ^vertex.texcoord[1]; END", "vertex.attrib[9] and the named attribute in its place exclude each other"],
        ["vertex", "PARAM a[^3] = { 1, 2 }; END", "the array has 2 entries, not 3"],
        ["vertex", "PARAM a[] = { program.env[^3..1] }; END", "the range 3..1 runs backwards"],
        ["vertex", "PARAM a = program.env[1^..3]; END", 'expected "]", found ".."'],
        ["vertex", "PARAM a = program.env[^256]; END", "parameter 256 is out of range, the highest is 255"],
        ["vertex", "PARAM a = state.matrix.mvp^; END", 'expected ".", found ";"'],
        ["vertex", "PARAM a = state.^texenv.color; END",
            'expected "material" or "light" or "lightmodel" or "lightprod" or "fog" or "matrix" or "texgen" or "clip" or "point", found "texenv"'],
        ["vertex", "PARAM a[] = { 1, 2 }; MOV result.position, a[^2]; END", "array index 2 is out of range, the highest is 1"],
        ["vertex", "PARAM a[] = { 1, 2 }; TEMP t; MOV result.position, a[^t.x]; END", '"t" is not an address register'],
        ["vertex", "PARAM a[] = { 1, 2 }; ADDRESS t; MOV result.position, a[t.x + ^64]; END", "offset 64 is out of range, the highest is 63"],
        ["vertex", "PARAM a[] = { 1, 2 }; ADDRESS t; MOV result.position, a[t.x - ^65]; END", "offset 65 is out of range, the highest is 64"],
        ["fragment", "TEMP t; TEX t, t, texture[0], 2D; TEX t, t, texture[0], ^3D; END", "texture[0] is read as 2D and as 3D"],
        ["fragment", "TEMP t; TEX t, t, texture[^16], 2D; END", "texture unit 16 is out of range, the highest is 15"],
        ["fragment", "TEMP t; TEX t, t, texture[0], ^SHADOW2D; END", '"SHADOW2D" is not a texture target'],
        ["fragment", "OPTION ^NV_fragment_program2; END", "option NV_fragment_program2 is not supported"],
        ["fragment", "MOV result.color^[1], 1; END", 'expected ",", found "["'],
        ["fragment", "OPTION ARB_draw_buffers; MOV result.color[^8], 1; END", "draw buffer 8 is out of range, the highest is 7"],
        ["fragment", "OPTION ARB_fog_exp; OPTION ^ARB_fog_linear; END", "options ARB_fog_exp and ARB_fog_linear exclude each other"],
        ["fragment", "TEMP t; ^OPTION ARB_fog_exp; END", 'unknown instruction "OPTION"'],
        ["vertex", "OPTION ARB_position_invariant; MOV result.^position, 1; END",
            'expected "color" or "fogcoord" or "pointsize" or "texcoord", found "position"'],
    ];
    for (const [stage, text, message] of cases) test(`${text.replace("^", "")} is "${message}"`, () => { expect(errorOf(stage, text)).toBe(message); });

    test("a program of another kind", () => {
        for (const text of ["", " !!ARBvp1.0 END", "!!ARBfp1.0 END", "!!VP1.0 END"]) {
            expect(assembleProgram("vertex", text)).toEqual({ program: null, errorPosition: 0, log: "line 1, column 1: error: the program does not begin with !!ARBvp1.0\n" });
        }
    });

    test("a limit is checked at the end of the text", () => {
        const limits: ProgramLimits = { ...PROGRAM_LIMITS.vertex, instructions: 5, temporaries: 1, parameters: 2, addressRegisters: 0 };
        expect(errorOf("vertex", "TEMP a, b; END", limits)).toBe("the program needs 2 temporaries, the limit is 1");
        expect(errorOf("vertex", "ADDRESS a; END", limits)).toBe("the program needs 1 address registers, the limit is 0");
        expect(errorOf("vertex", "PARAM a[] = { 1, 2, 3, 1 }; END", limits)).toBe("the program needs 3 parameters, the limit is 2");
        const two = "MOV result.color, 1; MOV result.fogcoord, 1;";
        expect(assembleProgram("vertex", `!!ARBvp1.0 ${two} END`, limits).errorPosition).toBe(-1);
        expect(errorOf("vertex", `OPTION ARB_position_invariant; ${two} END`, limits)).toBe("the program needs 6 instructions, the limit is 5");
    });
});

describe("what a program needs", () => {
    test("vectors that stand together in their source come as one run", () => {
        const { parameters, resources } = vertex(`PARAM m[] = { state.matrix.mvp }; PARAM l = program.local[7]; ADDRESS A; PARAM all[] = { program.env[2..5], 9, program.env[0] };
            ARL A.x, l.x; DP4 result.position.x, m[0], vertex.position; DP4 result.position.y, m[1], vertex.position; DP4 result.position.z, state.matrix.mvp.row[2], vertex.position;
            MOV result.color, all[A.x]; ADD result.color, m[1], 9; MOV result.texcoord, program.env[0];`);
        const matrix = { kind: "state", name: "matrix.mvp", index: 0, back: false, modifier: "", row: 0 };
        expect(parameters as readonly unknown[]).toEqual([
            { at: 0, count: 1, source: { kind: "local", index: 7 } }, { at: 1, count: 3, source: matrix },
            { at: 4, count: 4, source: { kind: "env", index: 2 } }, { at: 8, count: 1, source: { kind: "constant", value: [9, 9, 9, 9] } },
            { at: 9, count: 1, source: { kind: "env", index: 0 } }, { at: 10, count: 1, source: { kind: "env", index: 0 } },
        ]);
        expect(resources).toEqual({
            instructions: 7, aluInstructions: 7, textureInstructions: 0, textureIndirections: 1, temporaries: 0, parameters: 11, attributes: 1, addressRegisters: 1,
        });
    });

    const sourceOf = (stage: ShaderStage, text: string): unknown => {
        const [{ source }] = assemble(stage, stage === "vertex" ? `MOV result.position, ${text};` : `MOV result.color, ${text};`).parameters;
        return source.kind === "state" ? [source.name, source.index, source.back, source.modifier, source.row] : source;
    };
    test("every binding of GL state", () => {
        const vertexState: Record<string, unknown[]> = {
            "state.material.shininess": ["material.shininess", 0, false, "", 0], "state.material.back.emission.x": ["material.emission", 0, true, "", 0],
            "state.light[3].spot.direction": ["light.spot", 3, false, "", 0], "state.light[0].half.xyzz": ["light.half", 0, false, "", 0],
            "state.lightmodel.ambient": ["lightmodel.ambient", 0, false, "", 0], "state.lightmodel.back.scenecolor": ["lightmodel.scenecolor", 0, true, "", 0],
            "state.lightprod[7].front.diffuse": ["lightprod.diffuse", 7, false, "", 0], "state.lightprod[1].back.specular": ["lightprod.specular", 1, true, "", 0],
            "state.texgen[2].eye.q": ["texgen.eye.q", 2, false, "", 0], "state.texgen.object.s": ["texgen.object.s", 0, false, "", 0],
            "state.fog.params.w": ["fog.params", 0, false, "", 0], "state.clip[5].plane": ["clip.plane", 5, false, "", 0],
            "state.point.attenuation": ["point.attenuation", 0, false, "", 0], "state.matrix.modelview[0].row[3]": ["matrix.modelview", 0, false, "", 3],
            "state.matrix.texture[4].transpose.row[1].x": ["matrix.texture", 4, false, "transpose", 1],
            "state.matrix.program[7].invtrans.row[0]": ["matrix.program", 7, false, "invtrans", 0],
            "state.matrix.projection.inverse.row[2]": ["matrix.projection", 0, false, "inverse", 2],
        };
        for (const [text, want] of Object.entries(vertexState)) expect(sourceOf("vertex", text), text).toEqual(want);
        expect(sourceOf("fragment", "state.texenv[1].color")).toEqual(["texenv.color", 1, false, "", 0]);
        expect(sourceOf("fragment", "state.depth.range")).toEqual(["depth.range", 0, false, "", 0]);
        expect(sourceOf("fragment", "-program.local[1023].x")).toEqual({ kind: "local", index: 1023 });
    });

    test("texture indirections, by the examples of the specification", () => {
        const count = (text: string): number => fragment(text).resources.textureIndirections;
        expect(count("MOV result.color, fragment.color;")).toBe(1);
        expect(count("TEMP a; MUL a, fragment.texcoord[0], fragment.texcoord[1]; TEX result.color, a, texture[0], 2D;")).toBe(2);
        expect(count(`TEMP a, b; TEX a, fragment.texcoord[0], texture[0], 2D; MUL a, a, a; TEX b, fragment.texcoord[1], texture[1], 2D;
            TEX b, a, texture[2], 2D; TEX result.color, b, texture[3], 2D;`)).toBe(3);
        expect(count("TEMP a, b; MOV a, b; TEX b, fragment.texcoord[0], texture[0], 2D; KIL b;")).toBe(3);
        expect(count("TEMP a, b; MOV a, 1; TEX b, fragment.texcoord[0], texture[0], 2D; MOV result.color, b;")).toBe(1);
    });

    test("samplers keep the unit of the text", () => {
        const { textures, resources } = fragment("TEMP t; TEX t, fragment.texcoord[0], texture[5], CUBE; TXP result.color, t, texture, 2D;");
        expect(textures.map(({ unit, type }) => [unit, type.name])).toEqual([[5, "samplerCube"], [0, "sampler2D"]]);
        expect(resources).toMatchObject({ textureInstructions: 2, aluInstructions: 0 });
    });

    test("attributes keep the place both names share", () => {
        const { unit, resources } = vertex("MOV result.position, vertex.attrib[0]; ADD result.color, vertex.attrib[7], vertex.normal; MOV result.texcoord, vertex.texcoord[2];");
        const { program } = linkProgram([unit]);
        expect(program!.attributes.map(({ name, location }) => [name, location])).toEqual([
            ["gl_Vertex", 0], ["gl_Normal", 2], ["gl_arbAttribute7", 7], ["gl_MultiTexCoord2", 10],
        ]);
        expect(resources.attributes).toBe(4);
    });
});

describe("what is written", () => {
    test("a result that is one number takes its own component only", () => {
        expect(bodyOf("MOV result.depth, { 1, 2, 3, 4 };")).toBe("v_gl_FragDepth = 3.0f;");
        expect(bodyOf("TEMP a; MOV a, 1; MOV result.depth.xyw, a; MOV result.color, a;")).not.toContain("v_gl_FragDepth");
        const { program } = linkProgram([vertex("MOV result.position, 1; MOV result.fogcoord.yzw, 5; RSQ result.pointsize, vertex.position.x;").unit]);
        expect(program!.vertex.text).not.toContain("v_gl_FogFragCoord");
        expect(program!.writesPointSize).toBe(true);
    });

    test("components a cross product or SCS leaves undefined stay as they were", () => {
        expect(bodyOf("TEMP a; MOV a, 7; SCS a, 0.0; XPD a.w, a, a; MOV result.color, a;")).toBe(
            "var v_r0: vec4f;\nv_r0 = vec4f(7.0f);\nlet t0 = vec2f(1.0f, 0.0f);\nv_r0.x = t0.x;\nv_r0.y = t0.y;\nv_gl_FragColor = v_r0;");
    });

    test("operations on constants alone fold, also where WGSL refuses the result", () => {
        expect(bodyOf("RCP result.color, 0.0;")).toContain("bsFloat(0x7f800000u)");
        expect(bodyOf("PARAM k = { 2, 0, 0, 0 }; MAD_SAT result.color, k, 3, -k.x;")).toContain("vec4f(1.0f, 0.0f, 0.0f, 0.0f)");
    });
});
