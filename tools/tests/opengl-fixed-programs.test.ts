import { afterEach, describe, expect, test } from "bun:test";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import { assembleProgram } from "../../src/worker/modules/opengl32/arb";
import {
    BACK_TRACKING_SHIFT, COMBINE_ARGUMENTS_SHIFT, COMBINE_ARGUMENT_BITS, COMBINE_SCALE_SHIFT, ENVIRONMENT_SHIFT, fixedFragmentText, fixedVertexText, FragmentWord,
    FRONT_TRACKING_SHIFT, POSITIONAL_SHIFT, SPOT_SHIFT, Texel, UNIT_WORDS, UnitWord, VertexFlag, VertexWord,
} from "../../src/worker/modules/opengl32/fixed-program-text";
import { linkProgram } from "../../src/worker/modules/opengl32/glsl";
import { WordMap } from "../../src/worker/modules/opengl32/word-map";
import { probeOfflineWgslValidator, validateWgslOffline } from "../d3d9-parity/wgsl-validator";
import { openGLRig } from "./helpers/opengl-rig";
import { PacketReader } from "./helpers/program-draws";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();
const flags = globalThis as { __gl32Contexts?: boolean };
afterEach(() => { delete flags.__gl32Contexts; });

const SETS = 8, UNITS = 4;

/** Numbers that are the same in every run. */
function numbers(seed: number): (end: number) => number {
    let state = seed;
    return end => {
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 16) % end;
    };
}

function vertexKey(below: (end: number) => number): Int32Array {
    const key = new Int32Array(VertexWord.GENERATION + SETS), lights = below(4) ? below(256) : 0;
    key[VertexWord.FLAGS] = below(VertexFlag.UNIT_NORMALS * 2) | below(6) << FRONT_TRACKING_SHIFT | below(6) << BACK_TRACKING_SHIFT;
    key[VertexWord.LIGHTS] = lights | (lights & below(256)) << POSITIONAL_SHIFT | (lights & below(256)) << SPOT_SHIFT;
    for (let set = 0; set < SETS; set++) if (below(2)) for (let at = 0; at < 4; at++) key[VertexWord.GENERATION + set] |= below(6) << at * 3;
    return key;
}

function fragmentKey(below: (end: number) => number): Int32Array {
    const key = new Int32Array(FragmentWord.UNITS + UNITS * UNIT_WORDS);
    key[FragmentWord.FLAGS] = below(8);
    const combination = (): number => {
        let word = below(8) | below(3) << COMBINE_SCALE_SHIFT;
        for (let i = 0; i < 3; i++) word |= (below(4 + UNITS) | below(4) << 4) << COMBINE_ARGUMENTS_SHIFT + i * COMBINE_ARGUMENT_BITS;
        return word;
    };
    for (let unit = 0, at = FragmentWord.UNITS as number; unit < UNITS; unit++, at += UNIT_WORDS) {
        if (!below(4)) continue;
        const has = [Texel.HAS_RGB, Texel.HAS_ALPHA, Texel.HAS_RGB | Texel.HAS_ALPHA, Texel.HAS_RGB | Texel.HAS_ALPHA | Texel.IS_INTENSITY][below(4)];
        key[at + UnitWord.TEXTURE] = 1 + below(4) | has | below(6) << ENVIRONMENT_SHIFT;
        key[at + UnitWord.COMBINE_RGB] = combination();
        key[at + UnitWord.COMBINE_ALPHA] = combination();
    }
    return key;
}

describe("texts of the fixed functions", () => {
    const load = (stage: "vertex" | "fragment", text: string) => {
        const { program, log } = assembleProgram(stage, text);
        if (!program || log) throw new Error(`${log}\n${text}`);
        return program;
    };

    test("load and link with any switches", () => {
        const below = numbers(1);
        for (let i = 0; i < 300; i++) {
            const { program, log } = linkProgram([load("vertex", fixedVertexText(vertexKey(below))).unit, load("fragment", fixedFragmentText(fragmentKey(below))).unit], { maxAttributes: 16 });
            expect(program, log).not.toBeNull();
        }
    });

    const validator = probeOfflineWgslValidator();
    test.skipIf(!validator.available)("become valid WGSL", () => {
        const below = numbers(2);
        for (let i = 0; i < 12; i++) {
            const { program } = linkProgram([load("vertex", fixedVertexText(vertexKey(below))).unit, load("fragment", fixedFragmentText(fragmentKey(below))).unit], { maxAttributes: 16 });
            for (const { text } of [program!.vertex, program!.fragment!]) expect(validateWgslOffline(text, validator)).toMatchObject({ status: "passed" });
        }
    });

    test("say which texture coordinates the fragments read", () => {
        const { program } = assembleProgram("fragment", "!!ARBfp1.0 TEMP a; TEX a, fragment.texcoord[5], texture[1], 2D; ADD result.color, a, fragment.texcoord; END");
        expect(program!.coordinates).toBe(1 << 5 | 1);
    });
});

test("a map by words makes a value once for each key", () => {
    const map = new WordMap<string>(), made: string[] = [], make = (key: Int32Array): string => { made.push(key.join()); return key.join(); };
    const get = (...words: number[]): string => map.get(Int32Array.of(...words, 99), words.length, make);
    expect([get(1, 2), get(1, 2), get(1), get(2, 1), get(1, 2)]).toEqual(["1,2", "1,2", "1", "2,1", "1,2"]);
    expect(made).toEqual(["1,2", "1", "2,1"]);
    map.remove(key => key.length === 2);
    expect([[...map.values()], get(1, 2), made.length]).toEqual([["1"], "1,2", 4]);
});

// ---- Draws

const VERTEX = 0x8620, FRAGMENT = 0x8804, TRIANGLES = 4, TEXTURE_2D = 0x0DE1, FOG = 0x0B60, LIGHTING = 0x0B50, ALPHA_TEST = 0x0BC0;
const SCRATCH = 0x1000, TEXT = 0x2000, DATA = 0x4000;
const INVALID_ENUM = 0x500, INVALID_VALUE = 0x501;
const INVARIANT = "!!ARBvp1.0 OPTION ARB_position_invariant; MOV result.color, vertex.color; END";
const bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

function makeRig(hasShaders = true) {
    const r = openGLRig(openglIcdModule.functions.map(({ name }) => name)), { call, view } = r;
    if (hasShaders) {
        flags.__gl32Contexts = true;
        [0x2091, 3, 0x2092, 2, 0x9126, 2, 0].forEach((value, i) => view.setInt32(SCRATCH + i * 4, value, true));
        r.makeCurrent(call("wglCreateContext", 0xdc));
        expect(r.makeCurrent(call("wglCreateContextAttribsARB", 0xdc, 0, SCRATCH))).toBe(1);
    }
    for (let i = 0; i < 12; i++) view.setFloat32(DATA + i * 4, i, true);
    call("glVertexPointer", 2, 0x1406, 0, DATA);
    call("glEnableClientState", 0x8074);
    const reader = new PacketReader();
    reader.take(r.context());
    let name = 1;
    /** Loads a program and leaves its target as it was. */
    const load = (target: number, text: string): number => {
        r.writeText(text, TEXT);
        call("glBindProgramARB", target, name);
        call("glProgramStringARB", target, 0x8875, text.length, TEXT);
        return name++;
    };
    /** How the records of one draw run: with a program, or the old way. */
    const draw = () => {
        call("glDrawArrays", TRIANGLES, 0, 3);
        const records = r.context().commands.count, programs = reader.take(r.context());
        return { programs, old: records - programs.length, error: call("glGetError") };
    };
    const executables = () => [...r.context().objects.assembly.links.values()].flatMap(pairs => [...pairs.values()]);
    return { ...r, reader, load, draw, executables };
}

describe("a draw of the fixed functions", () => {
    test("runs as a program as soon as one of the guest can have the same positions", () => {
        const r = makeRig();
        expect(r.draw()).toEqual({ programs: [], old: 1, error: 0 });
        r.load(VERTEX, "!!ARBvp1.0 MOV result.position, vertex.position; END");
        expect(r.draw()).toEqual({ programs: [], old: 1, error: 0 });
        r.load(VERTEX, INVARIANT);
        const { programs, old, error } = r.draw();
        expect([programs.length, old, error]).toEqual([1, 0, 0]);
        expect(programs[0].vertices.map(([position]) => position)).toEqual([[0, 1, 0, 1], [2, 3, 0, 1], [4, 5, 0, 1]]);
    });

    test("does so for a shader that uses ftransform, too", () => {
        const r = makeRig(), program = r.call("glCreateProgram"), shader = r.call("glCreateShader", 0x8B31);
        r.view.setUint32(SCRATCH, r.writeText("void main() { gl_Position = ftransform(); }", TEXT), true);
        r.call("glShaderSource", shader, 1, SCRATCH, 0);
        r.call("glCompileShader", shader);
        r.call("glAttachShader", program, shader);
        expect(r.draw().programs.length).toBe(0);
        r.call("glLinkProgram", program);
        expect(r.draw().programs.length).toBe(1);
    });

    test("stays the old one for selection", () => {
        const r = makeRig();
        r.load(VERTEX, INVARIANT);
        r.call("glSelectBuffer", 16, SCRATCH);
        r.call("glRenderMode", 0x1C02);
        expect(r.draw().programs.length).toBe(0);
        r.call("glRenderMode", 0x1C00);
        expect(r.draw().programs.length).toBe(1);
    });

    test("fills the place of the target that is not enabled", () => {
        const r = makeRig();
        r.load(FRAGMENT, "!!ARBfp1.0 MOV result.color, fragment.color.secondary; END");
        r.call("glEnable", FRAGMENT);
        r.load(VERTEX, "!!ARBvp1.0 MOV result.position, vertex.position; MOV result.color, {1}; END");
        expect(r.draw().programs[0].vertices[0].length).toBe(2);
        r.call("glDisable", FRAGMENT);
        r.call("glEnable", VERTEX);
        expect(r.draw().programs[0].vertices[0].length).toBe(1);
        expect(r.executables().map(executable => executable?.twoSided)).toEqual([false, null]);
    });

    test("has fragments only for a colour or an alpha test", () => {
        const r = makeRig();
        r.load(VERTEX, INVARIANT);
        r.call("glColorMask", 0, 0, 0, 0);
        expect(r.draw().programs.length).toBe(1);
        r.call("glEnable", ALPHA_TEST);
        expect(r.draw().programs.length).toBe(1);
        expect(r.executables().map(executable => executable!.program.vertex.text.includes("gl_Color"))).toEqual([false, true]);
    });

    test("shares its program with every draw that has the same switches", () => {
        const r = makeRig();
        r.load(VERTEX, INVARIANT);
        const pipeline = (): number => r.draw().programs[0].pipeline, first = pipeline();
        r.call("glFogf", 0x0B62, bits(0.5));
        r.call("glMaterialf", 0x0404, 0x1601, bits(8));
        expect(pipeline()).toBe(first);
        r.call("glEnable", FOG);
        const foggy = pipeline();
        r.call("glFogf", 0x0B62, bits(0.25));
        expect([foggy === first, pipeline() === foggy]).toEqual([false, true]);
        r.call("glEnable", LIGHTING);
        const lit = pipeline();
        r.call("glDisable", LIGHTING);
        r.call("glDisable", FOG);
        expect([lit === foggy, pipeline() === first, r.reader.programs.size]).toEqual([false, true, 3]);
    });

    test("leaves out a unit whose texture is not complete", () => {
        const r = makeRig();
        r.load(VERTEX, INVARIANT);
        r.call("glBindTexture", TEXTURE_2D, 5);
        r.call("glTexImage2D", TEXTURE_2D, 0, 0x1908, 2, 2, 0, 0x1908, 0x1401, DATA);
        r.call("glEnable", TEXTURE_2D);
        expect(r.draw().programs[0].textures).toEqual([]);
        r.call("glTexParameteri", TEXTURE_2D, 0x2801, 0x2600);
        expect(r.draw().programs[0].textures).toEqual([5]);
        r.call("glDisable", TEXTURE_2D);
        expect(r.draw().programs[0].textures).toEqual([]);
    });
});

describe("state that came with OpenGL 1.4", () => {
    const FOG_SOURCE = 0x8450, FOG_COORD = 0x8451, FRAGMENT_DEPTH = 0x8452, FILTER_CONTROL = 0x8500, LOD_BIAS = 0x8501;

    test("the source of the fog coordinate", () => {
        const r = makeRig(), source = (): number => { r.call("glGetIntegerv", FOG_SOURCE, SCRATCH); return r.view.getInt32(SCRATCH, true); };
        expect(source()).toBe(FRAGMENT_DEPTH);
        r.call("glFogi", FOG_SOURCE, FOG_COORD);
        expect(source()).toBe(FOG_COORD);
        for (const [name, args, error] of [
            ["glFogi", [FOG_SOURCE, 1], INVALID_ENUM], ["glFogi", [0x0B65, 1], INVALID_ENUM], ["glFogf", [0x0B62, bits(-1)], INVALID_VALUE], ["glFogi", [0x1234, 1], INVALID_ENUM], ["glFogi", [0x0B61, 1], 0],
        ] as const) {
            r.call(name, ...args);
            expect([name, args, r.call("glGetError")]).toEqual([name, args, error]);
        }
        expect(source()).toBe(FOG_COORD);
    });

    test("the bias of a texture unit", () => {
        const r = makeRig(), bias = (): number => { r.call("glGetTexEnvfv", FILTER_CONTROL, LOD_BIAS, SCRATCH); return r.view.getFloat32(SCRATCH, true); };
        r.call("glActiveTexture", 0x84C1);
        r.call("glTexEnvf", FILTER_CONTROL, LOD_BIAS, bits(-1.5));
        expect(bias()).toBe(-1.5);
        r.call("glActiveTexture", 0x84C0);
        expect(bias()).toBe(0);
    });

    test("is unknown to a plain context", () => {
        const r = makeRig(false);
        r.call("glFogi", FOG_SOURCE, FOG_COORD);
        r.call("glTexEnvf", FILTER_CONTROL, LOD_BIAS, bits(1));
        expect([r.call("glGetError"), r.context().fogCoordSource, r.context().textureUnits[0].lodBias]).toEqual([INVALID_ENUM, FRAGMENT_DEPTH, 0]);
    });
});