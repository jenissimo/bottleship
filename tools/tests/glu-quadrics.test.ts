/** Quadrics, gluScaleImage and the matrices of GLU. The numbers are those of glu32.dll. */
import { afterEach, describe, expect, test } from "bun:test";
import { Glu32 } from "../../src/worker/modules/glu32";
import { VERT_FLOATS } from "../../src/worker/modules/opengl32/context";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import { doubleWords } from "./helpers/stack-words";

preserveMemBinding();

const SMOOTH = 100000, FLAT = 100001, NONE = 100002, POINT = 100010, LINE = 100011, FILL = 100012, SILHOUETTE = 100013, OUTSIDE = 100020, INSIDE = 100021;
const GL_COMPILE = 0x1300, GL_POINTS = 0, GL_LINE_STRIP = 3, GL_QUAD_STRIP = 8;
const FROM = 0x4000, TO = 0x5000;

function rig() {
    const r = openGLRig(), glu = new Glu32();
    glu.initialize(r.context().process);
    const call = (name: string, ...args: number[]): number => Number(glu.exports[name]!({ esp: 0 } as never, r.mem, args as never)) >>> 0;
    return { ...r, glu: call, quadric: call("gluNewQuadric") };
}
type Rig = ReturnType<typeof rig>;
afterEach(() => new Glu32().reset());

interface Vertex { readonly at: number[]; readonly normal: number[]; readonly texture: number[] }
interface Primitive { readonly mode: number; readonly vertices: Vertex[] }
/** The primitives that a call of GLU makes, from a list that records them. */
function primitives(r: Rig, draw: () => void): Primitive[] {
    r.call("glNewList", 9, GL_COMPILE);
    draw();
    r.call("glEndList");
    const made: Primitive[] = [], view = new DataView(new ArrayBuffer(4));
    const floats = (words: readonly number[]): number[] => words.map(word => { view.setUint32(0, word); return Math.round(view.getFloat32(0) * 1e5) / 1e5 || 0; });
    let normal: number[] = [], texture: number[] = [];
    for (const { fn, args } of r.context().displayLists.get(9)!.commands) {
        if (fn === "glBegin") made.push({ mode: args[0], vertices: [] });
        else if (fn === "glNormal3f") normal = floats(args);
        else if (fn === "glTexCoord2f") texture = floats(args);
        else if (fn === "glVertex3f") made.at(-1)!.vertices.push({ at: floats(args), normal, texture });
    }
    return made;
}
const shape = (made: readonly Primitive[]): number[][] => made.map(({ mode, vertices }) => [mode, vertices.length]);

const SHAPES: readonly [name: string, args: number[], outward: (at: number[]) => number[]][] = [
    ["gluSphere", [...doubleWords(2), 7, 5], at => at],
    ["gluCylinder", [...doubleWords(1, 0.25, 3), 6, 4], ([x, y]) => [x, y, 0]],
    ["gluDisk", [...doubleWords(0.5, 2), 8, 3], () => [0, 0, 1]],
    ["gluPartialDisk", [...doubleWords(0, 2), 5, 2, ...doubleWords(20, 130)], () => [0, 0, 1]],
];
const dot = (a: number[], b: number[]): number => a.reduce((sum, value, i) => sum + value * b[i], 0);
/** Twice the area of the triangle, along its normal. */
function facing(a: number[], b: number[], c: number[]): number[] {
    const [p, q] = [b, c].map(to => to.map((value, k) => value - a[k]));
    return [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
}

describe("quadrics", () => {
    test.each(SHAPES)("%s turns its faces and normals to the side of its orientation", (name, args, outward) => {
        const r = rig();
        for (const [orientation, side] of [[OUTSIDE, 1], [INSIDE, -1]]) for (const normals of [SMOOTH, FLAT]) {
            r.glu("gluQuadricOrientation", r.quadric, orientation);
            r.glu("gluQuadricNormals", r.quadric, normals);
            for (const { mode, vertices } of primitives(r, () => r.glu(name, r.quadric, ...args))) {
                expect(mode).toBe(GL_QUAD_STRIP);
                for (let i = 0; i + 3 < vertices.length; i += 2) {
                    const [a, b, d, c] = vertices.slice(i, i + 4), middle = a.at.map((value, k) => (value + c.at[k]) / 2);
                    // At a pole one of the two triangles has no area.
                    for (const face of [facing(a.at, b.at, c.at), facing(a.at, c.at, d.at)]) if (Math.hypot(...face) > 1e-6) expect(dot(face, outward(middle)) * side).toBeGreaterThan(0);
                    expect(dot(c.normal, outward(middle)) * side).toBeGreaterThan(0);
                    expect(Math.hypot(...c.normal)).toBeCloseTo(1, 4);
                }
            }
        }
    });

    test("have rows and slices in every style", () => {
        const r = rig(), styled = (style: number, name: string, ...args: number[]) => {
            r.glu("gluQuadricDrawStyle", r.quadric, style);
            return shape(primitives(r, () => r.glu(name, r.quadric, ...args)));
        };
        const [sphere, cylinder, disk, partial] = SHAPES.map(([name, args]) => [name, ...args] as [string, ...number[]]);
        const lines = (count: number, points: number) => Array(count).fill([GL_LINE_STRIP, points]);
        expect(styled(FILL, ...sphere)).toEqual(Array(5).fill([GL_QUAD_STRIP, 16]));
        expect(styled(LINE, ...sphere)).toEqual([...lines(4, 8), ...lines(7, 6)]);
        expect(styled(SILHOUETTE, ...sphere)).toEqual(styled(LINE, ...sphere));
        expect(styled(POINT, ...sphere)).toEqual([[GL_POINTS, 42]]);
        expect(styled(LINE, ...cylinder)).toEqual([...lines(5, 7), ...lines(6, 5)]);
        expect(styled(SILHOUETTE, ...cylinder)).toEqual([...lines(2, 7), ...lines(6, 5)]);
        expect(styled(SILHOUETTE, ...disk)).toEqual(lines(2, 9));
        expect(styled(LINE, ...partial)).toEqual([...lines(3, 6), ...lines(6, 3)]);
        expect(styled(SILHOUETTE, ...partial)).toEqual([...lines(2, 6), ...lines(2, 3)]);
    });

    test("have the points, normals and texture coordinates of GLU", () => {
        const r = rig();
        r.glu("gluQuadricTexture", r.quadric, 1);
        const [band] = primitives(r, () => r.glu("gluCylinder", r.quadric, ...doubleWords(1, 0.5, 2), 4, 1));
        expect(band.vertices.slice(0, 4)).toEqual([
            { at: [0, 1, 0], normal: [0, 0.97014, 0.24254], texture: [1, 0] }, { at: [0, 0.5, 2], normal: [0, 0.97014, 0.24254], texture: [1, 1] },
            { at: [1, 0, 0], normal: [0.97014, 0, 0.24254], texture: [0.75, 0] }, { at: [0.5, 0, 2], normal: [0.97014, 0, 0.24254], texture: [0.75, 1] },
        ]);
        expect(band.vertices[8]).toEqual({ ...band.vertices[0], texture: [0, 0] });
        const [ring] = primitives(r, () => r.glu("gluPartialDisk", r.quadric, ...doubleWords(0, 2), 2, 1, ...doubleWords(0, -90)));
        // A sweep the other way ends at the start angle.
        expect(ring.vertices.map(({ at, texture }) => [...at, ...texture])).toEqual([
            [-2, 0, 0, 0, 0.5], [0, 0, 0, 0.5, 0.5], [-1.41421, 1.41421, 0, 0.14645, 0.85355], [0, 0, 0, 0.5, 0.5], [0, 2, 0, 0.5, 1], [0, 0, 0, 0.5, 0.5],
        ]);
        r.glu("gluQuadricNormals", r.quadric, NONE);
        r.glu("gluQuadricTexture", r.quadric, 0);
        primitives(r, () => r.glu("gluSphere", r.quadric, ...doubleWords(1), 3, 2));
        expect(new Set(r.context().displayLists.get(9)!.commands.map(({ fn }) => fn))).toEqual(new Set(["glBegin", "glVertex3f", "glEnd"]));
    });

    test("draw at once as well", () => {
        const r = rig();
        r.glu("gluSphere", r.quadric, ...doubleWords(0.5), 6, 4);
        expect(r.context().vertArena.used).toBeGreaterThanOrEqual(6 * 4 * 4 * VERT_FLOATS);
        expect(r.call("glGetError")).toBe(0);
    });

    test("draw nothing with sizes that make no surface", () => {
        const r = rig(), count = (name: string, ...args: number[]) => primitives(r, () => r.glu(name, r.quadric, ...args)).length;
        expect([count("gluSphere", ...doubleWords(1), 1, 4), count("gluSphere", ...doubleWords(1), 4, 0), count("gluSphere", ...doubleWords(-1), 4, 4)]).toEqual([0, 0, 0]);
        expect([count("gluCylinder", ...doubleWords(1, 1, 0), 4, 4), count("gluCylinder", ...doubleWords(1, 0, -1), 4, 4)]).toEqual([0, 0]);
        expect([count("gluDisk", ...doubleWords(2, 1), 4, 4), count("gluDisk", ...doubleWords(0, 0), 4, 4)]).toEqual([0, 0]);
        r.glu("gluDeleteQuadric", r.quadric);
        expect(count("gluSphere", ...doubleWords(1), 4, 4)).toBe(0);
    });

    test("keep their state after a value that GLU does not know", () => {
        const r = rig();
        for (const name of ["gluQuadricDrawStyle", "gluQuadricNormals", "gluQuadricOrientation"]) r.glu(name, r.quadric, 5);
        const [{ mode, vertices }] = primitives(r, () => r.glu("gluDisk", r.quadric, ...doubleWords(0, 1), 3, 2));
        expect([mode, vertices[0].normal]).toEqual([GL_QUAD_STRIP, [0, 0, 1]]);
    });
});

describe("gluScaleImage", () => {
    const GL_LUMINANCE = 0x1909, GL_RGB = 0x1907, UBYTE = 0x1401, USHORT = 0x1403, FLOAT = 0x1406;
    const scale = (r: Rig, format: number, from: [number, number, number], to: [number, number, number]): number => r.glu("gluScaleImage", format, ...from, FROM, ...to, TO);

    test("averages what a new pixel covers, at least one old pixel wide and around the edges", () => {
        const r = rig(), line = (values: number[], count: number): number[] => {
            new Float32Array(r.mem.buffer, FROM, values.length).set(values);
            expect(scale(r, GL_LUMINANCE, [values.length, 1, FLOAT], [count, 1, FLOAT])).toBe(0);
            return [...new Float32Array(r.mem.buffer, TO, count)].map(value => Math.round(value * 1000) / 1000);
        };
        expect(line([0, 0.1, 0.4, 1], 2)).toEqual([0.05, 0.7]);
        expect(line([0, 0.1, 0.4, 1], 3)).toEqual([0.025, 0.25, 0.85]);
        expect(line([0, 0.1], 3)).toEqual([0.017, 0.05, 0.083]);
        expect(line([0, 0.1], 4)).toEqual([0.025, 0.025, 0.075, 0.075]);
        expect(line([0.3], 3)).toEqual([0.3, 0.3, 0.3]);
    });

    test("follows both pixel stores and leaves what is between the rows", () => {
        const r = rig();
        r.mem.fill(0xEE, TO, TO + 64);
        r.mem.set([10, 20, 30, 50, 60, 70, 0, 0, 90, 100, 110, 130, 140, 150, 0, 0], FROM);
        expect(scale(r, GL_RGB, [2, 2, UBYTE], [1, 1, UBYTE])).toBe(0);
        expect([...r.mem.subarray(TO, TO + 4)]).toEqual([70, 80, 90, 0xEE]);
        r.mem.fill(0xEE, TO, TO + 64);
        r.call("glPixelStorei", 0x0D05, 1);
        r.call("glPixelStorei", 0x0D02, 3);
        expect(scale(r, GL_LUMINANCE, [2, 1, UBYTE], [2, 2, USHORT])).toBe(0);
        expect([...r.mem.subarray(TO, TO + 11)]).toEqual([10, 10, 20, 20, 0xEE, 0xEE, 10, 10, 20, 20, 0xEE]);
    });

    test("answers with the errors of GLU", () => {
        const r = rig();
        expect(scale(r, GL_LUMINANCE, [-1, 1, UBYTE], [1, 1, UBYTE])).toBe(100901);
        expect(scale(r, 5, [1, 1, UBYTE], [1, 1, UBYTE])).toBe(100900);
        expect(scale(r, GL_LUMINANCE, [1, 1, UBYTE], [1, 1, 5])).toBe(100900);
        expect(scale(r, GL_LUMINANCE, [1, 1, UBYTE], [0, 1, UBYTE])).toBe(0);
    });
});

describe("the matrices of GLU", () => {
    const matrix = (r: Rig): number[] => [...r.context().currentMatrix()];

    test("go into a list", () => {
        const r = rig(), before = matrix(r), calls = () => {
            r.glu("gluPerspective", ...doubleWords(60, 1.5, 1, 100));
            r.glu("gluLookAt", ...doubleWords(1, 2, 3, 0, 0, 0, 0, 1, 0));
        };
        r.call("glNewList", 4, GL_COMPILE);
        calls();
        r.call("glEndList");
        expect(matrix(r)).toEqual(before);
        r.call("glCallList", 4);
        const listed = matrix(r);
        r.call("glLoadIdentity");
        calls();
        expect(listed).toEqual(matrix(r));
        expect(listed).not.toEqual(before);
    });

    test("stay as they are without a frustum, and between glBegin and glEnd", () => {
        const r = rig(), before = matrix(r);
        for (const args of [[0, 1, 1, 2], [60, 0, 1, 2], [60, 1, 2, 2]]) r.glu("gluPerspective", ...doubleWords(...args));
        expect(r.call("glGetError")).toBe(0);
        r.call("glBegin", 0);
        r.glu("gluPerspective", ...doubleWords(60, 1, 1, 2));
        r.call("glEnd");
        expect([matrix(r), r.call("glGetError")]).toEqual([before, 0x502]);
    });
});

test("GLU has texts for its own errors and none for unknown ones", () => {
    const r = rig();
    expect([0, 0x500, 0x505, 100900, 100901].map(error => r.readText(r.glu("gluErrorString", error)))).toEqual(["no error", "invalid enumerant", "out of memory", "invalid enumerant", "invalid value"]);
    expect([r.glu("gluErrorString", 7), r.glu("gluGetString", 7), r.readText(r.glu("gluGetString", 100801))]).toEqual([0, 0, ""]);
    expect(r.readText(r.glu("gluGetString", 100800))).toMatch(/^1\.\d/);
});
