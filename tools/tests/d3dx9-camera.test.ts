import { beforeEach, expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { createMathExports } from "../../src/worker/modules/d3dx9/math";
import { d3dx9Module } from "../../src/worker/api/d3dx9.api";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const math = createMathExports();
const out = 0x100, eye = 0x200, at = 0x210, up = 0x220;
let mem: Uint8Array;

beforeEach(() => {
    mem = new Uint8Array(0x1000);
    Mem.bind(() => mem, (a, s) => a >= 0 && a + s <= mem.length);
});

function matrix(name: string, ...args: number[]) {
    const fn = "D3DXMatrix" + name;
    expect(d3dx9Module.functions.find(f => f.name === fn)?.params.length).toBe(args.length + 1);
    expect(math[fn]!({} as never, mem, [out, ...args])).toBe(out);
    return new Float32Array(mem.buffer, out, 16);
}

function floats(...values: number[]) {
    return [...new Uint32Array(Float32Array.from(values).buffer)];
}

for (const hand of ["LH", "RH"]) {
    const direction = hand === "LH" ? 1 : -1;
    test("LookAt" + hand + " puts the camera at the origin and the target on its viewing axis", () => {
        new Float32Array(mem.buffer, eye, 3).set([2, 3, -5 * direction]);
        new Float32Array(mem.buffer, at, 3).set([2, 3, 0]);
        new Float32Array(mem.buffer, up, 3).set([0, 1, 0]);
        const m = matrix("LookAt" + hand, eye, at, up);
        expect(Array.from(m, x => x + 0)).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2, -3, 5 * direction, 1]);
    });

    test("PerspectiveFov" + hand + " projects near and far to zero and one", () => {
        const m = matrix("PerspectiveFov" + hand, ...floats(Math.PI / 2, 2, 1, 4));
        expect(m[0]).toBeCloseTo(0.5);
        expect(m[5]).toBeCloseTo(1);
        expect(m[11]).toBe(direction);
        for (const z of [1, 4]) {
            const depth = (m[10] * z * direction + m[14]) / (m[11] * z * direction + m[15]);
            expect(depth).toBeCloseTo(z === 1 ? 0 : 1);
        }
    });

    test("Ortho" + hand + " maps centered and offset rectangles into clip space", () => {
        const centered = matrix("Ortho" + hand, ...floats(4, 2, 1, 3));
        expect(Array.from(centered, x => x + 0)).toEqual([0.5, 0, 0, 0, 0, 1, 0, 0, 0, 0, direction / 2, 0, 0, 0, -0.5, 1]);
        const offset = matrix("OrthoOffCenter" + hand, ...floats(2, 6, 3, 1, 1, 3));
        expect([2, 6].map(x => x * offset[0] + offset[12])).toEqual([-1, 1]);
        expect([3, 1].map(y => y * offset[5] + offset[13])).toEqual([-1, 1]);
        expect([1, 3].map(z => direction * z * offset[10] + offset[14])).toEqual([0, 1]);
    });
}
