import { describe, expect, test } from "bun:test";
import { VERT_FLOATS } from "../../src/worker/modules/opengl32/context";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const DATA = 0x4000, OUT = 0x5000, S = 0x2000, MODE = 0x2500, OBJECT_PLANE = 0x2501, EYE_PLANE = 0x2502, EYE_LINEAR = 0x2400;
const bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];
type Rig = ReturnType<typeof openGLRig>;

const FORMS = [
    ["iv", 4, (view: DataView, at: number, value: number) => view.setInt32(at, value, true), (view: DataView, at: number) => view.getInt32(at, true)],
    ["fv", 4, (view: DataView, at: number, value: number) => view.setFloat32(at, value, true), (view: DataView, at: number) => view.getFloat32(at, true)],
    ["dv", 8, (view: DataView, at: number, value: number) => view.setFloat64(at, value, true), (view: DataView, at: number) => view.getFloat64(at, true)],
] as const;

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
        r.call("glBegin", 0);
        r.call("glVertex2f", bits(7), bits(8));
        r.call("glEnd");
        const { data, used } = r.context().vertArena;
        expect(used).toBe(VERT_FLOATS);
        expect([data[11], data[12]].map(value => Math.round(value * 1000) / 1000)).toEqual([107.5, 8.25]);
    });
});
