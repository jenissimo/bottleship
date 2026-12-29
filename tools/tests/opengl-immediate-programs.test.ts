import { afterEach, describe, expect, test } from "bun:test";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import { registerWriteBufferGLFunctions } from "../../src/worker/modules/opengl32/immediate";
import { openGLRig } from "./helpers/opengl-rig";
import { PacketReader, type ProgramDraw } from "./helpers/program-draws";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();
const flags = globalThis as { __gl32Contexts?: boolean; __glPlainPrograms?: boolean };
afterEach(() => { delete flags.__gl32Contexts; delete flags.__glPlainPrograms; });

const VERTEX = 0x8620, FRAGMENT = 0x8804, ASCII = 0x8875, COMPILE = 0x1300, FLOAT = 0x1406, LIGHTING = 0x0B50, LIGHT0 = 0x4000, LINE = 0x1B01, SELECT = 0x1C02;
const POINTS = 0, TRIANGLES = 4, TRIANGLE_STRIP = 5, QUADS = 7, POLYGON = 9;
const INVALID_ENUM = 0x500, INVALID_OPERATION = 0x502;
const SCRATCH = 0x1000, TEXT = 0x2000, DATA = 0x4000;
const bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

/** Everything that a vertex can have goes on: position, colours, coordinates, fog, a normal and a generic attribute. */
const EVERYTHING = `!!ARBvp1.0 MOV result.position, vertex.position; MOV result.color, vertex.color; MOV result.color.secondary, vertex.color.secondary;
MOV result.texcoord[0], vertex.texcoord[0]; MOV result.texcoord[3], vertex.texcoord[3]; MOV result.fogcoord, vertex.fogcoord; MOV result.texcoord[1], vertex.normal;
MOV result.texcoord[2], vertex.attrib[6]; END`;

function makeRig(isPlain = false) {
    const r = openGLRig(openglIcdModule.functions.map(({ name }) => name)), { call, view } = r, reader = new PacketReader();
    if (!isPlain) {
        flags.__gl32Contexts = true;
        [0x2091, 3, 0x2092, 2, 0x9126, 2, 0].forEach((value, i) => view.setInt32(SCRATCH + i * 4, value, true));
        r.makeCurrent(call("wglCreateContext", 0xdc));
        expect(r.makeCurrent(call("wglCreateContextAttribsARB", 0xdc, 0, SCRATCH))).toBe(1);
    }
    const load = (target: number, text: string): void => {
        r.writeText(text, TEXT);
        call("glProgramStringARB", target, ASCII, text.length, TEXT);
        call("glEnable", target);
    };
    /** With floats for the numbers behind `integers` of them. */
    const set = (name: string, integers: number, ...values: number[]) => call(name, ...values.map((value, i) => i < integers ? value : bits(value)));
    const floats = (at: number, ...values: number[]): number => { values.forEach((value, i) => view.setFloat32(at + i * 4, value, true)); return at; };
    return { ...r, load, set, floats, error: () => call("glGetError"), take: (): ProgramDraw[] => reader.take(r.context()) };
}
type Rig = ReturnType<typeof makeRig>;

const CORNERS = [[-1, -1, 0], [1, -1, 0.25], [1, 1, 0.5], [-1, 1, 0.75]] as const;

/** A quad whose corners differ in everything, or in what the vertices of the fixed functions have. */
function quad(r: Rig, mode = QUADS, all = true): void {
    r.call("glBegin", mode);
    CORNERS.forEach(([x, y, z], i) => {
        r.set("glColor4f", 0, i / 4, 1, 0.5, 1);
        r.set("glTexCoord2f", 0, x, i);
        r.set("glNormal3f", 0, 0, i, 1);
        if (all) {
            r.set("glSecondaryColor3f", 0, 0, 0, i / 8);
            r.set("glMultiTexCoord4f", 1, 0x84C3, i, 2, 3, 4);
            r.set("glFogCoordf", 0, i * 2);
            r.set("glVertexAttrib4f", 1, 6, i, 5, 6, 7);
        }
        r.set("glVertex3f", 0, x, y, z);
    });
    r.call("glEnd");
}

/** The inputs of a vertex in the order of their attributes. */
const QUAD_VERTICES = CORNERS.map(([x, y, z], i) => [[x, y, z, 1], [0, i, 1, 1], [i / 4, 1, 0.5, 1], [0, 0, i / 8, 1], [i * 2, 0, 0, 1], [i, 5, 6, 7], [x, i, 0, 1], [i, 2, 3, 4]]);
const byAttributes = ({ vertices, ...draw }: ProgramDraw) => ({ topology: draw.topology, vertices: vertices.map(inputs => inputs.map(values => values.join()).sort()) });
const expected = (indices: readonly number[]) => ({ topology: "triangle-list", vertices: indices.map(i => QUAD_VERTICES[i].map(values => values.join()).sort()) });
const QUAD_ORDER = [0, 1, 2, 0, 2, 3];

describe("glBegin with a program", () => {
    test("gives every vertex the values of its time", () => {
        const r = makeRig();
        r.load(VERTEX, EVERYTHING);
        quad(r);
        expect(r.take().map(byAttributes)).toEqual([expected(QUAD_ORDER)] as never);
        expect(r.error()).toBe(0);
    });

    test("is the same through a display list, called or drawn as it was given", () => {
        const r = makeRig();
        r.load(VERTEX, EVERYTHING);
        r.call("glNewList", 1, COMPILE);
        quad(r);
        r.call("glEndList");
        expect(r.take()).toEqual([]);
        r.call("glCallList", 1);
        expect(r.take().map(byAttributes)).toEqual([expected(QUAD_ORDER)] as never);
        expect([...r.context().currentColor]).toEqual([0.75, 1, 0.5, 1]);
    });

    test("fails inside of another primitive, for no mode at all, and without a program that loaded", () => {
        const r = makeRig(), begin = (mode: number) => { r.call("glBegin", mode); return r.error(); };
        expect(begin(POLYGON + 1)).toBe(INVALID_ENUM);
        r.call("glEnd");
        expect(r.error()).toBe(INVALID_OPERATION);
        expect([begin(TRIANGLES), begin(POINTS)]).toEqual([0, INVALID_OPERATION]);
        r.call("glEnd");
        r.call("glEnable", FRAGMENT);
        expect(begin(TRIANGLES)).toBe(INVALID_OPERATION);
        for (let i = 0; i < 3; i++) r.set("glVertex2f", 0, i, 0);
        r.call("glEnd");
        expect([r.error(), r.take()]).toEqual([INVALID_OPERATION, []]);
    });

    test("does the same from the write buffer", () => {
        const r = makeRig(), handlers = new Map<string, (mem: Uint8Array, words: Uint32Array, at: number) => void>();
        const add = (_dll: string, name: string, _count: number, handler: (mem: Uint8Array, words: Uint32Array, at: number) => void) => { handlers.set(name, handler); };
        registerWriteBufferGLFunctions({ registerWriteBufferFunction: add, registerPtrDerefWriteBufferFunction: add }, r.context());
        const words = new Uint32Array(r.mem.buffer);
        const buffered = (name: string, ...args: number[]) => { words.set(args, DATA >> 2); handlers.get(name)!(r.mem, words, DATA); };
        r.load(VERTEX, "!!ARBvp1.0 MOV result.position, vertex.position; MOV result.color, vertex.color; MOV result.texcoord, vertex.texcoord; END");
        const draw = (call: (name: string, ...args: number[]) => void) => {
            r.set("glColor4f", 0, 0, 0, 0, 0);
            call("glBegin", QUADS);
            CORNERS.forEach(([x, y, z], i) => {
                call("glColor3f", bits(i / 4), bits(0.5), bits(1));
                call("glTexCoord2f", bits(x), bits(y));
                call("glVertex3f", bits(x), bits(y), bits(z));
            });
            r.call("glEnd");
            return r.take().map(byAttributes);
        };
        const called = draw(r.call);
        expect(called[0].vertices).toHaveLength(6);
        expect(draw(buffered)).toEqual(called);
        buffered("glBegin", 77);
        expect(r.error()).toBe(INVALID_ENUM);
    });

    test("has one material for a whole program, and one for each vertex of the fixed functions", () => {
        const colors = (load?: (r: Rig) => void) => {
            const r = makeRig();
            load?.(r);
            for (const name of [LIGHTING, LIGHT0]) r.call("glEnable", name);
            r.call("glBegin", TRIANGLES);
            for (let i = 0; i < 3; i++) {
                r.call("glMaterialfv", 0x0408, 0x1600, r.floats(DATA, i / 40, 0, 0, 1));
                r.set("glVertex3f", 0, i, 0, 0);
            }
            r.call("glEnd");
            const { data, used } = r.context().vertArena, own = Array.from({ length: used / 18 }, (_, i) => data[i * 18 + 4]);
            return { own, draws: r.take().length, error: r.error() };
        };
        const { own, draws, error } = colors();
        expect([own.map(red => Math.round((red - own[0]) * 1000) / 1000), draws, error]).toEqual([[0, 0.025, 0.05], 0, 0]);
        expect(colors(r => r.load(FRAGMENT, "!!ARBfp1.0 MOV result.color, fragment.color; END"))).toEqual({ own: [], draws: 1, error: 0 });
    });

    test("selects without a program", () => {
        const r = makeRig();
        r.load(VERTEX, EVERYTHING);
        r.call("glSelectBuffer", 64, DATA);
        r.call("glRenderMode", SELECT);
        r.call("glInitNames");
        r.call("glPushName", 5);
        quad(r);
        expect([r.call("glRenderMode", 0x1C00), r.view.getUint32(DATA + 12, true), r.take()]).toEqual([1, 5, []]);
    });
});

describe("attribute 0", () => {
    const POSITION = "!!ARBvp1.0 MOV result.position, vertex.position; END";
    const triangle = (r: Rig, close = true) => {
        r.call("glBegin", TRIANGLES);
        r.set("glVertexAttrib2f", 1, 0, 1, 2);
        r.set("glVertexAttrib4f", 1, 0, 3, 4, 5, 6);
        r.call("glVertexAttrib4Nub", 0, 255, 0, 0, 255);
        if (close) r.call("glEnd");
    };
    const POSITIONS = [[1, 2, 0, 1], [3, 4, 5, 6], [1, 0, 0, 1]];

    test("gives a vertex inside of a primitive, and is a value outside of it", () => {
        const r = makeRig();
        r.load(VERTEX, POSITION);
        triangle(r);
        expect(r.take().map(({ vertices }) => vertices)).toEqual([POSITIONS.map(values => [values])]);
        r.set("glVertexAttrib2f", 1, 0, 9, 9);
        r.call("glVertexAttribI4i", 0, 1, 2, 3, 4);
        expect([r.take(), r.error()]).toEqual([[], 0]);
    });

    test("comes from a list, too", () => {
        const r = makeRig();
        r.load(VERTEX, POSITION);
        r.call("glNewList", 1, COMPILE);
        triangle(r);
        r.call("glEndList");
        r.call("glCallList", 1);
        expect(r.take().map(({ vertices }) => vertices)).toEqual([POSITIONS.map(values => [values])]);
    });
});

describe("elements of arrays in a primitive", () => {
    const TINTED = "!!ARBvp1.0 MOV result.position, vertex.position; MOV result.color, vertex.color; MOV result.texcoord, vertex.attrib[6]; END";
    const arrays = (r: Rig) => {
        r.load(VERTEX, TINTED);
        r.call("glVertexPointer", 2, FLOAT, 0, r.floats(DATA, 0, 1, 2, 3, 4, 5, 6, 7));
        r.mem.set([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 0], DATA + 64);
        r.call("glColorPointer", 4, 0x1401, 0, DATA + 64);
        r.view.setInt16(DATA + 128, 7, true); r.view.setInt16(DATA + 130, -7, true);
        r.view.setInt16(DATA + 132, 8, true); r.view.setInt16(DATA + 134, -8, true);
        r.call("glVertexAttribPointer", 6, 1, 0x1402, 0, 2, DATA + 128);
        for (const name of [0x8074, 0x8076]) r.call("glEnableClientState", name);
        r.call("glEnableVertexAttribArray", 6);
    };
    const elements = (r: Rig) => {
        r.call("glBegin", TRIANGLE_STRIP);
        for (const i of [3, 0, 1]) r.call("glArrayElement", i);
        r.call("glEnd");
    };
    const WANT = [[[6, 7, 0, 1], [1, 1, 1, 0], [-8, 0, 0, 1]], [[0, 1, 0, 1], [1, 0, 0, 1], [7, 0, 0, 1]], [[2, 3, 0, 1], [0, 1, 0, 1], [-7, 0, 0, 1]]];
    const vertices = (draws: ProgramDraw[]) => draws.map(({ vertices }) => vertices.map(inputs => inputs.map(values => values.map(value => Math.round(value * 1000) / 1000))));

    test("are the current values, and the last ones stay", () => {
        const r = makeRig();
        arrays(r);
        elements(r);
        expect([vertices(r.take()), r.error(), [...r.context().currentColor]]).toEqual([[WANT], 0, [0, 1, 0, 1]]);
    });

    test("go into a list with their values, and so does a draw", () => {
        const r = makeRig();
        arrays(r);
        r.call("glNewList", 1, COMPILE);
        elements(r);
        r.call("glDrawArrays", TRIANGLES, 1, 3);
        r.call("glEndList");
        r.mem.fill(0, DATA, DATA + 256);
        r.call("glCallList", 1);
        const [first, second] = vertices(r.take());
        expect([first, second, r.error()]).toEqual([WANT, [WANT[2], [[4, 5, 0, 1], [0, 0, 1, 1], [8, 0, 0, 1]], WANT[0]], 0]);
    });

    test("fail in front of guest memory", () => {
        const r = makeRig();
        arrays(r);
        r.call("glVertexPointer", 2, FLOAT, 0, 0);
        r.call("glBegin", POINTS);
        r.call("glArrayElement", -1);
        expect(r.error()).toBe(INVALID_OPERATION);
        r.call("glEnd");
        expect(r.take()).toEqual([]);
    });
});

test("a list goes on with what a primitive without vertices has set, however it is drawn", () => {
    const red = (isPlain: boolean, ...names: number[]) => {
        const r = makeRig(isPlain);
        for (const name of names) r.call("glEnable", name);
        r.call("glNewList", 1, COMPILE);
        r.call("glBegin", TRIANGLES);
        r.set("glColor4f", 0, 0.25, 0, 0, 1);
        r.set("glMultiTexCoord4f", 1, 0x84C0, 0, 0, 0, 1);
        r.call("glEnd");
        r.call("glBegin", TRIANGLES);
        for (let i = 0; i < 3; i++) r.set("glVertex2f", 0, i, 0);
        r.call("glEnd");
        r.call("glEndList");
        r.call("glCallList", 1);
        const own = r.context().vertArena.data[4];
        return r.take().map(({ vertices }) => vertices[0].some(([x]) => x === 0.25))[0] ?? own;
    };
    const COLOR_MATERIAL = 0x0B57;
    expect([red(true), red(false)]).toEqual([0.25, true]);
    expect(red(true, LIGHTING, COLOR_MATERIAL)).toBeCloseTo(0.05);
});

test("outlines of a list are those of its primitives", () => {
    const r = makeRig();
    r.load(VERTEX, "!!ARBvp1.0 MOV result.position, vertex.position; END");
    r.call("glPolygonMode", 0x0408, LINE);
    r.call("glNewList", 1, COMPILE);
    quad(r, QUADS, false);
    r.call("glEndList");
    r.call("glCallList", 1);
    const listed = r.take();
    quad(r, QUADS, false);
    expect(listed.map(byAttributes)).toEqual(r.take().map(byAttributes));
    expect([listed[0].topology, listed[0].vertices.length]).toEqual(["line-list", 8]);
});