import { afterEach, describe, expect, test } from "bun:test";
import { opengl32Module } from "../../src/worker/api/opengl32.api";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import { doubleWords } from "./helpers/stack-words";

preserveMemBinding();

const flags = globalThis as { __gl32Contexts?: boolean };
afterEach(() => { delete flags.__gl32Contexts; });

const DATA = 0x4000, POINTS = 0, TEXTURE1 = 0x84C1;
type Rig = ReturnType<typeof openGLRig>;

/** Values that no smaller type holds in the dwords of a double. */
const VALUES = [0.1, -0.7, 0.3, 0.9];
const floatBits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];
/** The arguments as the stack has them: one dword for a float, two for a double. */
const onStack = (type: string, values: readonly number[]): number[] =>
    type === "d" ? doubleWords(...values) : values.map(floatBits);

/** What the current attributes and the drawn vertices are after `calls`. */
function outcome(calls: (r: Rig) => void): unknown {
    const r = openGLRig(openglIcdModule.functions.map(({ name }) => name));
    calls(r);
    expect(r.call("glGetError")).toBe(0);
    const ctx = r.context();
    return {
        color: [...ctx.currentColor], normal: [...ctx.currentNormal], coordinates: ctx.currentTexCoord.slice(0, 2).map(value => [...value]),
        raster: [ctx.rasterPosX, ctx.rasterPosY, ctx.rasterPosZ, ctx.rasterPosW].map(Math.fround),
        generic: [...ctx.objects.attributeFloats], drawn: Array.from(ctx.vertArena.data.subarray(0, ctx.vertArena.used)),
    };
}

const FAMILIES: readonly [family: string, sizes: readonly number[], before: readonly number[]][] = [
    ["glVertex", [2, 3, 4], []], ["glColor", [3, 4], []], ["glNormal", [3], []], ["glTexCoord", [1, 2, 3, 4], []],
    ["glMultiTexCoord", [1, 2, 3, 4], [TEXTURE1]], ["glRasterPos", [2, 3, 4], []], ["glVertexAttrib", [1, 2, 3, 4], [3]],
];

describe("doubles", () => {
    test("take two dwords in the declaration, and these are all functions with doubles by value that keep attributes", () => {
        const declared = [...opengl32Module.functions, ...openglIcdModule.functions].filter(({ name }) => /^gl[A-Z][A-Za-z]*[1-4]d$/.test(name) && !/Eval|Grid|Map/.test(name));
        expect(declared.map(({ name }) => name).sort()).toEqual(FAMILIES.flatMap(([family, sizes]) => sizes.map(size => `${family}${size}d`)).sort());
        for (const { name, params } of declared) {
            expect([name, params.filter(({ type }) => type === "f64").length]).toEqual([name, Number(name.at(-2))]);
        }
    });

    for (const [family, sizes, before] of FAMILIES) test(`${family}*d and *dv mean the same as the functions for floats`, () => {
        const draw = (r: Rig, call: () => void): void => {
            if (family === "glVertex") r.call("glBegin", POINTS);
            call();
            if (family === "glVertex") r.call("glEnd");
        };
        for (const size of sizes) {
            const values = VALUES.slice(0, size);
            const expected = outcome(r => draw(r, () => { r.call(`${family}${size}f`, ...before, ...onStack("f", values)); }));
            const byValue = (r: Rig) => draw(r, () => { r.call(`${family}${size}d`, ...before, ...onStack("d", values)); });
            const fromMemory = (r: Rig) => draw(r, () => {
                values.forEach((value, i) => r.view.setFloat64(DATA + i * 8, value, true));
                r.call(`${family}${size}dv`, ...before, DATA);
            });
            for (const calls of [byValue, fromMemory]) {
                expect(outcome(calls)).toEqual(expected);
                expect(outcome(r => {
                    r.call("glNewList", 1, 0x1300);
                    calls(r);
                    r.call("glEndList");
                    r.mem.fill(0xFF, DATA, DATA + 32);
                    r.call("glCallList", 1);
                })).toEqual(expected);
            }
        }
    });
});

test("only the lower half of the dword of a short counts", () => {
    const draw = (type: string, values: readonly number[]) => outcome(r => { r.call("glBegin", POINTS); r.call(`glVertex${values.length}${type}`, ...values); r.call("glEnd"); });
    for (const values of [[-3, 7], [-3, 7, -32768], [-3, 7, 5, 2]]) {
        expect(draw("s", values.map(value => 0x1234_0000 + (value & 0xFFFF)))).toEqual(draw("i", values));
    }
});

test("the mode of texture coordinate generation is a number of the type of the function", () => {
    const S = 0x2000, MODE = 0x2500, SPHERE_MAP = 0x2402;
    const forms: readonly [string, (r: Rig, mode: number) => number[]][] = [
        ["glTexGeni", (_, mode) => [mode]], ["glTexGenf", (_, mode) => onStack("f", [mode])], ["glTexGend", (_, mode) => onStack("d", [mode])],
        ["glTexGeniv", (r, mode) => { r.view.setInt32(DATA, mode, true); return [DATA]; }],
        ["glTexGenfv", (r, mode) => { r.view.setFloat32(DATA, mode, true); return [DATA]; }],
        ["glTexGendv", (r, mode) => { r.view.setFloat64(DATA, mode, true); return [DATA]; }],
    ];
    for (const [name, rest] of forms) {
        const r = openGLRig();
        r.call(name, S, MODE, ...rest(r, SPHERE_MAP));
        expect([name, r.context().texGenS.mode, r.call("glGetError")]).toEqual([name, SPHERE_MAP, 0]);
        r.call(name, S, MODE, ...rest(r, 0x1234));
        expect([name, r.context().texGenS.mode, r.call("glGetError")]).toEqual([name, SPHERE_MAP, 0x500]);
    }
});
