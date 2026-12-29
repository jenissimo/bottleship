import { afterEach, describe, expect, test } from "bun:test";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import { openGLRig } from "./helpers/opengl-rig";
import { PacketReader } from "./helpers/program-draws";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import { doubleWords } from "./helpers/stack-words";

preserveMemBinding();
const flags = globalThis as { __gl32Contexts?: boolean };
afterEach(() => { delete flags.__gl32Contexts; });

const FLOAT = 0x1406, DOUBLE = 0x140A, UBYTE = 0x1401, TRIANGLES = 4, ARRAY = 0x8892;
const TEXTURE = 0x84C0, TEXTURE_COORD_ARRAY = 0x8078, SECONDARY_COLOR_ARRAY = 0x845E, FOG_COORD_ARRAY = 0x8457;
const INVALID_ENUM = 0x500, INVALID_VALUE = 0x501;
const SCRATCH = 0x1000, DATA = 0x4000;
const bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

/** With a context that has shaders, or with a plain one. */
function makeRig(newer = true) {
    const r = openGLRig(openglIcdModule.functions.map(({ name }) => name));
    if (newer) {
        flags.__gl32Contexts = true;
        [0x2091, 3, 0x2092, 2, 0x9126, 2, 0].forEach((value, i) => r.view.setInt32(SCRATCH + i * 4, value, true));
        r.makeCurrent(r.call("wglCreateContext", 0xdc));
        expect(r.makeCurrent(r.call("wglCreateContextAttribsARB", 0xdc, 0, SCRATCH))).toBe(1);
    }
    const reader = new PacketReader();
    const program = (vertex: string): void => {
        const name = r.call("glCreateProgram");
        for (const [type, text] of [[0x8B31, vertex], [0x8B30, "void main() { gl_FragColor = vec4(1.0); }"]] as const) {
            const shader = r.call("glCreateShader", type);
            r.view.setUint32(SCRATCH, r.writeText(text, SCRATCH + 16), true);
            r.call("glShaderSource", shader, 1, SCRATCH, 0);
            r.call("glCompileShader", shader);
            r.call("glAttachShader", name, shader);
        }
        r.call("glLinkProgram", name);
        r.call("glUseProgram", name);
    };
    /** What each vertex of the one draw gets for an attribute. */
    const drawn = (attribute: number): number[][] => {
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        const [draw] = reader.take(r.context()), { vertexInputs } = [...reader.programs.values()].at(-1)!;
        return draw.vertices.map(vertex => vertex[vertexInputs.findIndex(input => input.attribute === attribute)].map(Math.fround));
    };
    const buffer = (data: ArrayBufferView): void => {
        r.call("glGenBuffers", 1, SCRATCH);
        r.call("glBindBuffer", ARRAY, r.view.getUint32(SCRATCH, true));
        r.mem.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), SCRATCH);
        r.call("glBufferData", ARRAY, data.byteLength, SCRATCH, 0x88E4);
    };
    const integer = (name: number): number => { r.call("glGetIntegerv", name, SCRATCH); return r.view.getInt32(SCRATCH, true); };
    const floats = (name: number, count: number): number[] => { r.call("glGetFloatv", name, SCRATCH); return Array.from({ length: count }, (_, i) => r.view.getFloat32(SCRATCH + i * 4, true)); };
    return { ...r, program, drawn, buffer, integer, floats, error: () => r.call("glGetError") };
}
type Rig = ReturnType<typeof makeRig>;

describe("a value without an array", () => {
    const COLORS: readonly (readonly [type: string, words: readonly number[], expected: readonly number[], write: (view: DataView, at: number, value: number) => number, values: readonly number[]])[] = [
        ["b", [127, -127 >>> 0, 0], [1, -1, 0], (view, at, value) => { view.setInt8(at, value); return 1; }, [127, -127, 0]],
        ["ub", [255, 51, 0x100], [1, 0.2, 0], (view, at, value) => { view.setUint8(at, value); return 1; }, [255, 51, 0]],
        ["s", [32767, 0x8001, 0], [1, -1, 0], (view, at, value) => { view.setInt16(at, value, true); return 2; }, [32767, -32767, 0]],
        ["us", [65535, 13107, 0], [1, 0.2, 0], (view, at, value) => { view.setUint16(at, value, true); return 2; }, [65535, 13107, 0]],
        ["i", [2147483647, 0x80000001, 0], [1, -1, 0], (view, at, value) => { view.setInt32(at, value, true); return 4; }, [2147483647, -2147483647, 0]],
        ["ui", [4294967295, 858993459, 0], [1, 0.2, 0], (view, at, value) => { view.setUint32(at, value, true); return 4; }, [4294967295, 858993459, 0]],
        ["f", [2, -0.5, 0.25].map(bits), [2, -0.5, 0.25], (view, at, value) => { view.setFloat32(at, value, true); return 4; }, [2, -0.5, 0.25]],
        ["d", doubleWords(2, -0.5, 0.25), [2, -0.5, 0.25], (view, at, value) => { view.setFloat64(at, value, true); return 8; }, [2, -0.5, 0.25]],
    ];
    const near = (values: Iterable<number>): number[] => [...values].map(value => Math.round(value * 1e6) / 1e6 + 0);

    test.each(COLORS)("glSecondaryColor3%s and its vector form, called and from a list", (type, words, expected, write, values) => {
        const r = makeRig();
        const color = () => near(r.context().currentSecondaryColor);
        const put = (): void => { let at = DATA; for (const value of values) at += write(r.view, at, value); };
        for (const call of [() => r.call(`glSecondaryColor3${type}`, ...words), () => { put(); r.call(`glSecondaryColor3${type}v`, DATA); }]) {
            r.context().currentSecondaryColor.fill(9, 0, 3);
            call();
            expect(color()).toEqual([...expected, 1]);
            r.context().currentSecondaryColor.fill(9, 0, 3);
            r.call("glNewList", 1, 0x1300);
            call();
            r.call("glEndList");
            expect(color()).toEqual([9, 9, 9, 1]);
            r.mem.fill(0xFF, DATA, DATA + 32);
            r.call("glCallList", 1);
            expect(color()).toEqual([...expected, 1]);
        }
        expect(r.error()).toBe(0);
    });

    test("glFogCoord*", () => {
        const r = makeRig();
        r.view.setFloat32(DATA, 3.5, true);
        r.view.setFloat64(DATA + 8, -4.5, true);
        for (const [name, args, expected] of [["f", [bits(1.5)], 1.5], ["d", doubleWords(-2.5), -2.5], ["fv", [DATA], 3.5], ["dv", [DATA + 8], -4.5]] as [string, number[], number][]) {
            r.call(`glFogCoord${name}`, ...args);
            expect([name, r.context().currentFogCoord, ...r.floats(0x8453, 1)]).toEqual([name, expected, expected]);
        }
    });

    test("reaches a program, and so do eight sets of coordinates", () => {
        const r = makeRig();
        r.program("void main() { gl_Position = gl_Vertex + gl_SecondaryColor + vec4(gl_FogCoord) + gl_MultiTexCoord7; }");
        r.buffer(new Float32Array(6));
        r.call("glVertexPointer", 2, FLOAT, 0, 0);
        r.call("glEnableClientState", 0x8074);
        r.call("glSecondaryColor3f", bits(0.25), bits(0.5), bits(0.75));
        r.call("glFogCoordf", bits(12));
        r.call("glMultiTexCoord3f", TEXTURE + 7, bits(1), bits(2), bits(3));
        expect(r.drawn(4)).toEqual(Array(3).fill([0.25, 0.5, 0.75, 1]));
        expect(r.drawn(5).map(([x]) => x)).toEqual([12, 12, 12]);
        expect(r.drawn(15)).toEqual(Array(3).fill([1, 2, 3, 1]));
        expect(r.floats(0x8459, 4)).toEqual([0.25, 0.5, 0.75, 1]);
    });
});

describe("an array", () => {
    test("of secondary colours, fog coordinates or the last set of texture coordinates reaches a program", () => {
        const r = makeRig();
        r.program("void main() { gl_Position = gl_Vertex + gl_SecondaryColor + vec4(gl_FogCoord) + gl_MultiTexCoord7; }");
        r.buffer(new Float32Array(6));
        r.call("glVertexPointer", 2, FLOAT, 0, 0);
        r.call("glEnableClientState", 0x8074);
        r.buffer(Uint8Array.of(255, 0, 51, 9, 0, 255, 0, 9, 51, 51, 255, 9));
        r.call("glSecondaryColorPointer", 3, UBYTE, 4, 0);
        r.call("glEnableClientState", SECONDARY_COLOR_ARRAY);
        r.buffer(Float64Array.of(1.5, -2, 40));
        r.call("glFogCoordPointer", DOUBLE, 0, 0);
        r.call("glEnableClientState", FOG_COORD_ARRAY);
        r.buffer(Float32Array.of(1, 2, 3, 4, 5, 6));
        r.call("glClientActiveTexture", TEXTURE + 7);
        r.call("glTexCoordPointer", 2, FLOAT, 0, 0);
        r.call("glEnableClientState", TEXTURE_COORD_ARRAY);
        const fifth = Math.fround(0.2);
        expect(r.drawn(4)).toEqual([[1, 0, fifth, 1], [0, 1, 0, 1], [fifth, fifth, 1, 1]]);
        expect(r.drawn(5).map(([x]) => x)).toEqual([1.5, -2, 40]);
        expect(r.drawn(15)).toEqual([[1, 2, 0, 1], [3, 4, 0, 1], [5, 6, 0, 1]]);
        r.call("glDisableClientState", SECONDARY_COLOR_ARRAY);
        expect(r.drawn(4)).toEqual(Array(3).fill([0, 0, 0, 1]));
        expect(r.error()).toBe(0);
    });

    test("has a switch, a buffer and rules for its pointer", () => {
        const r = makeRig();
        r.buffer(new Float32Array(4));
        const name = r.integer(0x8894);
        for (const [cap, binding, set] of [[SECONDARY_COLOR_ARRAY, 0x889C, () => r.call("glSecondaryColorPointer", 3, FLOAT, 0, 0)], [FOG_COORD_ARRAY, 0x889D, () => r.call("glFogCoordPointer", FLOAT, 0, 0)]] as const) {
            expect([r.call("glIsEnabled", cap), r.integer(binding)]).toEqual([0, 0]);
            r.call("glEnableClientState", cap);
            set();
            expect([r.call("glIsEnabled", cap), r.integer(binding)]).toEqual([1, name]);
        }
        const failing: [string, number[], number][] = [
            ["glSecondaryColorPointer", [4, FLOAT, 0, 0], INVALID_VALUE], ["glSecondaryColorPointer", [3, 0x1234, 0, 0], INVALID_ENUM],
            ["glSecondaryColorPointer", [3, FLOAT, -4, 0], INVALID_VALUE], ["glFogCoordPointer", [UBYTE, 0, 0], INVALID_ENUM], ["glFogCoordPointer", [FLOAT, -4, 0], INVALID_VALUE],
        ];
        for (const [call, args, error] of failing) {
            r.call(call, ...args);
            expect([call, args, r.error()]).toEqual([call, args, error]);
        }
    });

    test("loses a deleted buffer", () => {
        const r = makeRig();
        r.buffer(new Float32Array(4));
        r.call("glSecondaryColorPointer", 3, FLOAT, 0, 0);
        r.call("glFogCoordPointer", FLOAT, 0, 0);
        r.view.setUint32(SCRATCH, r.integer(0x8894), true);
        r.call("glDeleteBuffers", 1, SCRATCH);
        expect([r.integer(0x889C), r.integer(0x889D)]).toEqual([0, 0]);
    });
});

test("a plain context has two sets of texture coordinates, one with shaders eight", () => {
    const last = (r: Rig): (number | boolean)[] => {
        r.call("glMultiTexCoord2f", TEXTURE + 2, bits(5), bits(6));
        r.call("glClientActiveTexture", TEXTURE + 2);
        r.call("glEnableClientState", TEXTURE_COORD_ARRAY);
        return [...r.context().currentTexCoord[2], r.context().clientActiveTextureUnit, r.context().texCoordArrays[2].enabled];
    };
    expect(last(makeRig(false))).toEqual([0, 0, 0, 1, 0, false]);
    expect(last(makeRig())).toEqual([5, 6, 0, 1, 2, true]);
});

test("every texture unit has its own matrix", () => {
    const r = makeRig();
    r.call("glMatrixMode", 0x1702);
    for (const unit of [0, 1, 9]) {
        r.call("glActiveTexture", TEXTURE + unit);
        r.call("glPushMatrix");
        r.call("glTranslatef", bits(unit + 1), 0, 0);
    }
    const seen = [0, 1, 2, 9].map(unit => { r.call("glActiveTexture", TEXTURE + unit); return [r.floats(0x0BA8, 16)[12], r.integer(0x0BA5)]; });
    expect(seen).toEqual([[1, 2], [2, 2], [0, 1], [10, 2]]);
    expect(r.error()).toBe(0);
});
