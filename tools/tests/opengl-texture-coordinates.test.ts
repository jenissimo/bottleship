import { describe, expect, test } from "bun:test";
import { VERT_FLOATS } from "../../src/worker/modules/opengl32/context";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const DATA = 0x4000, OUT = 0x5000, S = 0x2000, T = 0x2001, MODE = 0x2500, OBJECT_PLANE = 0x2501, EYE_PLANE = 0x2502, EYE_LINEAR = 0x2400;
const bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];
type Rig = ReturnType<typeof openGLRig>;

const FORMS = [
    ["iv", 4, (view: DataView, at: number, value: number) => view.setInt32(at, value, true), (view: DataView, at: number) => view.getInt32(at, true)],
    ["fv", 4, (view: DataView, at: number, value: number) => view.setFloat32(at, value, true), (view: DataView, at: number) => view.getFloat32(at, true)],
    ["dv", 8, (view: DataView, at: number, value: number) => view.setFloat64(at, value, true), (view: DataView, at: number) => view.getFloat64(at, true)],
] as const;

/** What a draw makes of one vertex: s and t of both units. */
function coordinatesOf(r: Rig, vertex: readonly number[] = [7, 8, 9]): number[] {
    const { vertArena } = r.context();
    vertArena.reset();
    r.call("glBegin", 0);
    r.call("glVertex3f", ...vertex.map(bits));
    r.call("glEnd");
    expect(vertArena.used).toBe(VERT_FLOATS);
    return [...vertArena.data.slice(11, 15)].map(value => Math.round(value * 1e4) / 1e4);
}
const activate = (r: Rig, unit: number): void => { r.call("glActiveTexture", 0x84C0 + unit); };
const plane = (r: Rig, coordinate: number, pname: number, ...values: number[]): void => {
    values.forEach((value, i) => r.view.setFloat32(DATA + i * 4, value, true));
    r.call("glTexGenfv", coordinate, pname, DATA);
};

describe("a texture unit", () => {
    test("has its own switches", () => {
        const r = openGLRig();
        const names = [0x0DE0, 0x0DE1, 0x806F, 0x8513, 0x0C60, 0x0C61, 0x0C62, 0x0C63];
        const state = (): number[] => names.map(name => r.call("glIsEnabled", name));
        activate(r, 1);
        for (const name of names) {
            r.call("glEnable", name);
            expect(state()).toEqual(names.map(other => +(other === name)));
            activate(r, 0);
            expect(state()).toEqual(names.map(() => 0));
            activate(r, 1);
            r.call("glDisable", name);
            expect(state()).toEqual(names.map(() => 0));
        }
        expect(r.call("glGetError")).toBe(0);
    });

    test("has its own matrix and its own generation of coordinates", () => {
        const r = openGLRig();
        r.call("glMultiTexCoord2f", 0x84C0, bits(2), bits(3));
        r.call("glMultiTexCoord2f", 0x84C1, bits(4), bits(5));
        for (const unit of [0, 1]) {
            activate(r, unit);
            r.call("glEnable", 0x0DE1);
        }
        r.call("glMatrixMode", 0x1702);
        r.call("glTranslatef", bits(10), bits(20), 0);
        expect(coordinatesOf(r)).toEqual([2, 3, 14, 25]);
        r.call("glEnable", 0x0C60);
        r.call("glTexGeni", S, MODE, 0x2401);
        plane(r, S, OBJECT_PLANE, 1, 0, 2, 3);
        expect(coordinatesOf(r)).toEqual([2, 3, 7 + 18 + 3 + 10, 25]);
        activate(r, 0);
        r.call("glScalef", bits(0.5), bits(0.5), bits(1));
        r.call("glEnable", 0x0C61);
        r.call("glTexGeni", T, MODE, 0x2401);
        expect(coordinatesOf(r)).toEqual([1, 4, 38, 25]);
        r.call("glDisable", 0x0DE1);
        expect(coordinatesOf(r)).toEqual([2, 3, 38, 25]);
    });

    test("projects by q, from the matrix or from a generated coordinate", () => {
        const r = openGLRig();
        r.call("glTexCoord2f", bits(6), bits(8));
        r.call("glEnable", 0x0DE1);
        r.call("glMatrixMode", 0x1702);
        [1, 0, 0, 0, 0, 1, 0, 0.5, 0, 0, 1, 0, 0, 0, 0, 0].forEach((value, i) => r.view.setFloat32(DATA + i * 4, value, true));
        r.call("glLoadMatrixf", DATA);
        expect(coordinatesOf(r)).toEqual([1.5, 2, 0, 0]);
        r.call("glLoadIdentity");
        r.call("glEnable", 0x0C63);
        r.call("glTexGeni", S + 3, MODE, 0x2401);
        plane(r, S + 3, OBJECT_PLANE, 0, 0, 0, 4);
        expect(coordinatesOf(r)).toEqual([1.5, 2, 0, 0]);
    });

    test("generates from the reflection at the surface, whatever the scale of the matrix", () => {
        const r = openGLRig();
        r.call("glEnable", 0x0DE1);
        r.call("glNormal3f", bits(0), bits(1), bits(1));
        r.call("glScalef", bits(3), bits(3), bits(3));
        for (const name of [0x0C60, 0x0C61]) r.call("glEnable", name);
        const modes = (mode: number): void => { for (const coordinate of [S, T]) r.call("glTexGeni", coordinate, MODE, mode); };
        const half = Math.SQRT1_2, eye = [1 / 3, -2 / 3, -2 / 3], dot = (eye[1] + eye[2]) * half;
        const mirrored = [eye[0], eye[1] - 2 * dot * half, eye[2] - 2 * dot * half], round = (value: number): number => Math.round(value * 1e4) / 1e4;
        modes(0x8512);
        expect(coordinatesOf(r, [1, -2, -2]).slice(0, 2)).toEqual([round(mirrored[0]), round(mirrored[1])]);
        modes(0x8511);
        expect(coordinatesOf(r, [1, -2, -2]).slice(0, 2)).toEqual([0, round(half)]);
        modes(0x2402);
        const m = 2 * Math.hypot(mirrored[0], mirrored[1], mirrored[2] + 1);
        expect(coordinatesOf(r, [1, -2, -2]).slice(0, 2)).toEqual([round(mirrored[0] / m + 0.5), round(mirrored[1] / m + 0.5)]);
    });

    test("follows the formulas of the specification in every mode", () => {
        const OBJECT_LINEAR = 0x2401, SPHERE = 0x2402, NORMAL = 0x8511, REFLECTION = 0x8512;
        let seed = 5;
        const next = (): number => { seed = Math.imul(seed, 1103515245) + 12345 >>> 0; return Math.fround(seed / 2147483648 - 1); };
        const dot = (a: readonly number[], b: readonly number[]): number => a.reduce((sum, value, i) => sum + value * b[i], 0);
        const unit = (v: readonly number[]): number[] => v.map(value => value / Math.hypot(...v));
        for (let round = 0; round < 300; round++) {
            const r = openGLRig(), place = [next() * 4, next() * 4, next() * 4], shift = [next(), next(), next() - 6], scale = 0.5 + Math.abs(next());
            const normal = [next(), next(), next()], modes = [0, 1].map(k => [OBJECT_LINEAR, EYE_LINEAR, SPHERE, NORMAL, REFLECTION][(round * (k + 1) + k) % 5]);
            const planes = [0, 1].map(() => [next(), next(), next(), next()]);
            r.call("glEnable", 0x0DE1);
            [S, T].forEach((coordinate, k) => {
                r.call("glTexGeni", coordinate, MODE, modes[k]);
                plane(r, coordinate, OBJECT_PLANE, ...planes[k]);
                plane(r, coordinate, EYE_PLANE, ...planes[k]);
                r.call("glEnable", 0x0C60 + k);
            });
            r.call("glTranslatef", ...shift.map(bits));
            r.call("glScalef", bits(scale), bits(scale), bits(scale));
            r.call("glNormal3f", ...normal.map(bits));
            const eye = place.map((value, i) => value * scale + shift[i]), toward = unit(eye), n = unit(normal);
            const mirrored = toward.map((value, i) => value - 2 * n[i] * dot(n, toward)), m = 2 * Math.hypot(mirrored[0], mirrored[1], mirrored[2] + 1);
            const expected = modes.map((mode, k) => mode === OBJECT_LINEAR ? dot([...place, 1], planes[k]) : mode === EYE_LINEAR ? dot([...eye, 1], planes[k])
                : mode === SPHERE ? mirrored[k] / m + 0.5 : mode === NORMAL ? n[k] : mirrored[k]);
            coordinatesOf(r, place).slice(0, 2).forEach((value, k) => { expect(Math.abs(value - expected[k])).toBeLessThan(2e-4 * Math.max(1, Math.abs(expected[k]))); });
        }
    });

    test("moves the coordinates of lists and of locked arrays too", () => {
        const r = openGLRig();
        r.call("glEnable", 0x0DE1);
        r.call("glNewList", 1, 0x1300);
        r.call("glBegin", 0);
        r.call("glTexCoord2f", bits(1), bits(2));
        r.call("glVertex2f", 0, 0);
        r.call("glEnd");
        r.call("glEndList");
        [3, 4].forEach((value, i) => r.view.setFloat32(DATA + i * 4, value, true));
        r.call("glVertexPointer", 2, 0x1406, 0, DATA);
        r.call("glTexCoordPointer", 2, 0x1406, 0, DATA);
        for (const array of [0x8074, 0x8078]) r.call("glEnableClientState", array);
        r.call("glMatrixMode", 0x1702);
        r.call("glTranslatef", bits(10), 0, 0);
        const { vertArena } = r.context();
        r.call("glCallList", 1);
        r.call("glLockArraysEXT", 0, 1);
        for (let i = 0; i < 2; i++) r.call("glDrawArrays", 0, 0, 1);
        expect([0, 1, 2].map(i => [...vertArena.data.slice(i * VERT_FLOATS + 11, i * VERT_FLOATS + 13)])).toEqual([[11, 2], [13, 4], [13, 4]]);
    });
});

describe("a plane of glTexGen*", () => {
    test.each(FORMS)("%s: an eye plane goes through the inverse of the modelview matrix, an object plane does not", (form, size, write, read) => {
        const r = openGLRig();
        const set = (pname: number): void => { [2, 4, 6, 8].forEach((value, i) => write(r.view, DATA + i * size, value)); r.call(`glTexGen${form}`, S, pname, DATA); };
        const get = (pname: number): number[] => { r.call(`glGetTexGen${form}`, S, pname, OUT); return [0, 1, 2, 3].map(i => read(r.view, OUT + i * size)); };
        r.call("glTranslatef", bits(10), bits(20), bits(30));
        r.call("glScalef", bits(2), bits(1), bits(-1));
        set(OBJECT_PLANE);
        set(EYE_PLANE);
        r.call("glLoadIdentity");
        // x / 2, y, -z and what the translation takes from the last coefficient
        expect([get(OBJECT_PLANE), get(EYE_PLANE)]).toEqual([[2, 4, 6, 8], [1, 4, -6, 8 - 10 - 80 + 180]]);
        r.call(`glGetTexGen${form}`, S, MODE, OUT);
        expect([read(r.view, OUT), r.call("glGetError")]).toEqual([EYE_LINEAR, 0]);
        for (const [coordinate, pname] of [[0x1234, MODE], [S, 0x1234]]) for (const name of [`glTexGen${form}`, `glGetTexGen${form}`]) {
            r.call(name, coordinate, pname, DATA);
            expect([name, r.call("glGetError")]).toEqual([name, 0x500]);
        }
    });

    test("stays where it was in the world while the view moves", () => {
        const view = (r: Rig): void => { r.call("glLoadIdentity"); r.call("glRotatef", bits(90), 0, 0, bits(1)); r.call("glTranslatef", bits(5), bits(-3), 0); };
        const r = openGLRig();
        view(r);
        [[1, 0, 0, 0.5], [0, 1, 0, 0.25]].forEach((plane, i) => {
            plane.forEach((value, k) => r.view.setFloat32(DATA + k * 4, value, true));
            r.call("glTexGenfv", S + i, EYE_PLANE, DATA);
            r.call("glEnable", 0x0C60 + i);
        });
        r.call("glTranslatef", bits(100), 0, 0);
        r.call("glEnable", 0x0DE1);
        expect(coordinatesOf(r)).toEqual([107.5, 8.25, 0, 0]);
    });
});
