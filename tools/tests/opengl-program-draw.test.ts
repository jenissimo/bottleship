import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import { Logger } from "../../src/worker/core/logger";
import { System } from "../../src/worker/core/system";
import {
    CF_ALPHA_REF, CF_DEPTH_RANGE_FAR, CF_DEPTH_RANGE_NEAR, CI_FLAGS, CI_SCISSOR_H, CI_SCISSOR_W, CI_SCISSOR_X, CI_SCISSOR_Y, CI_VP_H, CI_VP_W, CI_VP_X, CI_VP_Y,
    CI_PROGRAM_DRIVER, CI_TYPE, CMD_F32, CMD_I32, DF_ALPHA_TEST, DF_SCISSOR, GLDrawCommandType,
} from "../../src/worker/modules/opengl32/context";
import { IndexRanges } from "../../src/worker/modules/opengl32/primitive-indices";
import { PipelineFlag, PipelineWord } from "../../src/worker/modules/opengl32/pipeline-key";
import { openGLRig } from "./helpers/opengl-rig";
import { PacketReader, type ProgramDraw } from "./helpers/program-draws";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import { doubleWords } from "./helpers/stack-words";

preserveMemBinding();
beforeEach(() => { spyOn(Logger, "warn").mockImplementation(() => {}); });
const cleanups: (() => void)[] = [];
afterEach(() => {
    (Logger.warn as ReturnType<typeof spyOn>).mockRestore();
    while (cleanups.length) cleanups.pop()!();
});

const ARRAY = 0x8892, ELEMENT = 0x8893, UNIFORM = 0x8A11, STATIC_DRAW = 0x88E4;
const BYTE = 0x1400, UBYTE = 0x1401, SHORT = 0x1402, USHORT = 0x1403, INT = 0x1404, UINT = 0x1405, FLOAT = 0x1406, DOUBLE = 0x140A, HALF = 0x140B;
const BGRA = 0x80E1;
const TRIANGLES = 4, TRIANGLE_STRIP = 5;
const INVALID_ENUM = 0x500, INVALID_OPERATION = 0x502;
const MAP_WRITE = 2, MAP_FLUSH_EXPLICIT = 0x10, MAP_UNSYNCHRONIZED = 0x20;
const SCRATCH = 0x1000, CLIENT = 0x3000;

const bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];
const PLAIN_FRAGMENT = "out vec4 result; void main() { result = vec4(1.0); }";

function makeRig() {
    const r = openGLRig(openglIcdModule.functions.map(({ name }) => name));
    const reader = new PacketReader();
    let client = CLIENT;
    const put = (data: ArrayBufferView, at = SCRATCH): number => { r.mem.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), at); return at; };
    const store = (data: ArrayBufferView, alignment = 16): number => {
        const at = Math.ceil(client / alignment) * alignment;
        client = at + data.byteLength;
        return put(data, at);
    };
    const buffer = (target: number, data: ArrayBufferView | number): number => {
        r.call("glGenBuffers", 1, SCRATCH);
        const name = r.view.getUint32(SCRATCH, true);
        r.call("glBindBuffer", target, name);
        if (typeof data === "number") r.call("glBufferData", target, data, 0, STATIC_DRAW);
        else r.call("glBufferData", target, data.byteLength, put(data), STATIC_DRAW);
        return name;
    };
    const program = (vertex: string, fragment: string | null = PLAIN_FRAGMENT): number => {
        const name = r.call("glCreateProgram");
        for (const [type, text] of [[0x8B31, vertex], [0x8B30, fragment]] as const) {
            if (text === null) continue;
            const shader = r.call("glCreateShader", type);
            r.writeText(`#version 150\n${text}`, SCRATCH + 16);
            r.view.setUint32(SCRATCH, SCRATCH + 16, true);
            r.call("glShaderSource", shader, 1, SCRATCH, 0);
            r.call("glCompileShader", shader);
            r.call("glAttachShader", name, shader);
        }
        r.call("glLinkProgram", name);
        r.call("glGetProgramInfoLog", name, 512, 0, SCRATCH);
        if (r.readText(SCRATCH)) throw new Error(r.readText(SCRATCH)!);
        r.call("glUseProgram", name);
        return name;
    };
    const attribute = (name: number, attributeName: string): number => r.call("glGetAttribLocation", name, r.writeText(attributeName)) | 0;
    const uniform = (name: number, uniformName: string): number => r.call("glGetUniformLocation", name, r.writeText(uniformName)) | 0;
    return { ...r, reader, put, store, buffer, program, attribute, uniform, error: () => r.call("glGetError"), take: () => reader.take(r.context()) };
}
type Rig = ReturnType<typeof makeRig>;

/** A program that reads one vec2 at attribute 0, whose vertices are (number, -number). */
function numbered(count: number): Rig {
    const r = makeRig();
    const program = r.program("in vec2 position; void main() { gl_Position = vec4(position, 0.0, 1.0); }");
    r.buffer(ARRAY, Float32Array.from({ length: count * 2 }, (_, i) => i & 1 ? -(i >> 1) : i >> 1));
    r.call("glVertexAttribPointer", r.attribute(program, "position"), 2, FLOAT, 0, 0, 0);
    r.call("glEnableVertexAttribArray", 0);
    return r;
}
const numbersOf = ({ vertices }: ProgramDraw): number[] => vertices.map(([[x, y]]) => { expect(y).toBe(-x); return x; });

describe("what a shader gets of an array", () => {
    const TYPES: readonly (readonly [type: number, bytes: number, values: readonly number[]])[] = [
        [BYTE, 1, [-128, -127, -1, 0, 1, 100, 127]], [UBYTE, 1, [0, 1, 128, 200, 255]], [SHORT, 2, [-32768, -32767, -2, 0, 5, 32767]],
        [USHORT, 2, [0, 3, 40000, 65535]], [INT, 4, [-2147483648, -5, 0, 7, 2147483647]], [UINT, 4, [0, 9, 3000000000, 4294967295]],
        [FLOAT, 4, [-1.5, 0, 0.25, 1e10]], [HALF, 2, [-2, 0, 0.5, 1024]], [DOUBLE, 8, [-0.75, 0, 3.5, 1e6]],
    ];
    const write = (view: DataView, at: number, type: number, value: number): void => {
        switch (type) {
            case BYTE: view.setInt8(at, value); break;
            case UBYTE: view.setUint8(at, value); break;
            case SHORT: view.setInt16(at, value, true); break;
            case USHORT: view.setUint16(at, value, true); break;
            case INT: view.setInt32(at, value, true); break;
            case UINT: view.setUint32(at, value, true); break;
            case FLOAT: view.setFloat32(at, value, true); break;
            case HALF: (view as DataView & { setFloat16(at: number, value: number, little: boolean): void }).setFloat16(at, value, true); break;
            default: view.setFloat64(at, value, true);
        }
    };
    const isInteger = (type: number): boolean => type < FLOAT;
    const isSigned = (type: number): boolean => type === BYTE || type === SHORT || type === INT;

    test.each(TYPES)("type %i, in every size, place and way to draw", (type, bytes, values) => {
        const COUNT = 6;
        const r = makeRig();
        const programs = { float: r.program("in vec4 value; void main() { gl_Position = value; }"), int: r.program("in ivec4 value; void main() { gl_Position = vec4(value); }"), uint: r.program("in uvec4 value; void main() { gl_Position = vec4(value); }") };
        const ways = isInteger(type) ? ["plain", "normalized", "integer"] as const : ["plain"] as const;
        for (const way of ways) for (let size = 1; size <= 4; size++) for (const [pad, shift] of [[0, 0], [12, 4], [3, 1], [5, 8], [-1, 2]]) for (const client of [false, true]) {
            // -1: the next multiple of four.
            const stride = pad < 0 ? (size * bytes + 4) & ~3 : size * bytes + pad;
            const data = new Uint8Array(shift + COUNT * stride);
            const expected = Array.from({ length: COUNT }, (_, v) => [0, 1, 2, 3].map(k => {
                if (k >= size) return +(k === 3);
                const value = values[(v * size + k) % values.length];
                write(new DataView(data.buffer), shift + v * stride + k * bytes, type, value);
                if (way !== "normalized") return value;
                return isSigned(type) ? Math.max(-1, value / (2 ** (bytes * 8 - 1) - 1)) : value / (2 ** (bytes * 8) - 1);
            }));
            const name = way !== "integer" ? programs.float : isSigned(type) ? programs.int : programs.uint;
            r.call("glUseProgram", name);
            if (client) r.call("glBindBuffer", ARRAY, 0);
            else r.buffer(ARRAY, data);
            const pointer = client ? r.put(data, 0x8000) + shift : shift;
            if (way === "integer") r.call("glVertexAttribIPointer", 0, size, type, pad ? stride : 0, pointer);
            else r.call("glVertexAttribPointer", 0, size, type, +(way === "normalized"), pad ? stride : 0, pointer);
            r.call("glEnableVertexAttribArray", 0);
            r.call("glDrawArrays", TRIANGLES, 0, 6);
            r.call("glDrawArrays", TRIANGLES, 2, 3);
            r.call("glDrawElements", TRIANGLES, 3, USHORT, r.put(Uint16Array.of(5, 1, 4)));
            const what = `${way}, ${size} components, stride ${stride}, ${client ? "client" : "buffer"} at ${shift}`;
            expect([what, r.error()]).toEqual([what, 0]);
            const got = r.take().map(({ vertices }) => vertices.map(([value]) => value.map(Math.fround)));
            const want = [[0, 1, 2, 3, 4, 5], [2, 3, 4], [5, 1, 4]].map(list => list.map(v => expected[v].map(Math.fround)));
            expect([what, got]).toEqual([what, want]);
        }
    });

    test("stays one stream for what lies together, whatever comes between", () => {
        const r = makeRig();
        const program = r.program("in vec3 a; in vec2 b; in vec4 c; in vec4 d; in vec2 e; in float f; void main() { gl_Position = vec4(a, f) + vec4(b, e) + c + d; }");
        const data = new ArrayBuffer(4 * 32), view = new DataView(data);
        for (let v = 0; v < 4; v++) {
            [v, v + 0.5, -v].forEach((value, k) => view.setFloat32(v * 32 + k * 4, value, true));
            [v * 10, v].forEach((value, k) => view.setFloat32(v * 32 + 12 + k * 4, value, true));
            [v, 255, 0, 51].forEach((value, k) => view.setUint8(v * 32 + 20 + k, value));
            [30, 20, 10, 255].forEach((value, k) => view.setUint8(v * 32 + 24 + k, value + v));
        }
        r.buffer(ARRAY, new Uint8Array(data));
        const at = (name: string): number => r.attribute(program, name);
        for (const [name, size, type, normalized, offset] of [["a", 3, FLOAT, 0, 0], ["b", 2, FLOAT, 0, 12], ["c", 4, UBYTE, 1, 20], ["d", BGRA, UBYTE, 1, 24]] as const) {
            r.call("glVertexAttribPointer", at(name), size, type, normalized, 32, offset);
            r.call("glEnableVertexAttribArray", at(name));
        }
        r.call("glBindBuffer", ARRAY, 0);
        r.call("glVertexAttribPointer", at("e"), 2, FLOAT, 0, 0, r.store(Float32Array.of(9, 9, 1, 2, 3, 4, 5, 6)));
        r.call("glEnableVertexAttribArray", at("e"));
        r.call("glVertexAttrib1f", at("f"), bits(7));
        r.call("glDrawArrays", TRIANGLES, 1, 3);
        const [draw] = r.take();
        const order = r.reader.programs.values().next().value!.vertexInputs.map(({ attribute }) => attribute);
        const got = draw.vertices.map(vertex => "abcdef".split("").map(name => vertex[order.indexOf(at(name))].map(Math.fround)));
        expect(got).toEqual([1, 2, 3].map(v => [
            [v, v + 0.5, -v, 1], [v * 10, v, 0, 1], [v / 255, 1, 0, 0.2].map(Math.fround), [10 + v, 20 + v, 30 + v, 255 + v & 255].map(c => Math.fround(c / 255)),
            [v * 2 - 1, v * 2, 0, 1], [7, 0, 0, 1],
        ]));
        // The buffer, client memory, and what is converted or constant.
        expect(draw.key[PipelineWord.STREAMS]).toBe(3);
        expect(r.error()).toBe(0);
    });

    test("can lie behind the other arrays of the same buffer", () => {
        const r = makeRig();
        const program = r.program("in vec2 position; in vec2 other; void main() { gl_Position = vec4(position, other); }");
        r.buffer(ARRAY, Float32Array.from({ length: 24 }, (_, i) => i));
        [r.attribute(program, "position"), r.attribute(program, "other")].forEach((at, i) => { r.call("glVertexAttribPointer", at, 2, FLOAT, 0, 8, i * 48); r.call("glEnableVertexAttribArray", at); });
        r.call("glDrawArrays", TRIANGLES, 3, 3);
        const [{ vertices, key }] = r.take();
        expect(vertices.map(vertex => vertex.map(([x, y]) => [x, y]).sort(([a], [b]) => a - b))).toEqual([[[6, 7], [18, 19]], [[8, 9], [20, 21]], [[10, 11], [22, 23]]]);
        expect(key[PipelineWord.STREAMS]).toBe(2);
    });

    test("that is too short ends in zeros, not in what lies behind the buffer", () => {
        const r = makeRig();
        const program = r.program("in vec2 position; in vec3 cell; void main() { gl_Position = vec4(position, cell.xy) * cell.z; }");
        const [position, cell] = ["position", "cell"].map(name => r.attribute(program, name));
        r.buffer(ARRAY, new Float32Array(12));
        r.call("glVertexAttribPointer", position, 2, FLOAT, 0, 0, 0);
        r.buffer(ARRAY, Int16Array.of(1, 2, 3, 4, 5, 6));
        r.call("glVertexAttribPointer", cell, 3, SHORT, 0, 0, 0);
        r.mem.fill(77, r.context().objects.boundBuffers[0]!.address + 12, r.context().objects.boundBuffers[0]!.address + 64);
        for (const at of [position, cell]) r.call("glEnableVertexAttribArray", at);
        r.call("glDrawElements", TRIANGLES, 3, USHORT, r.store(Uint16Array.of(0, 1, 4)));
        const input = r.context().frame.packet()!.programs[0].vertexInputs.findIndex(({ attribute }) => attribute === cell);
        expect(r.take()[0].vertices.map(vertex => vertex[input])).toEqual([[1, 2, 3, 1], [4, 5, 6, 1], [0, 0, 0, 1]]);
    });

    test("is not taken from the fixed functions for a name of the program's own", () => {
        const r = makeRig();
        const program = r.program("in vec4 position; in vec4 a; in vec4 b; in vec4 mine; void main() { gl_Position = position + a + b + mine; }");
        r.call("glColorPointer", 4, UBYTE, 0, r.store(new Uint8Array(32).fill(255)));
        r.call("glEnableClientState", 0x8076);
        for (let i = 1; i < 4; i++) r.call("glVertexAttrib4f", i, bits(i), 0, 0, 0);
        r.call("glVertexAttribPointer", 0, 4, FLOAT, 0, 0, r.store(new Float32Array(12)));
        r.call("glEnableVertexAttribArray", 0);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        expect(program).toBeGreaterThan(0);
        expect(r.take()[0].vertices[1].map(([x]) => x).sort()).toEqual([0, 1, 2, 3]);
    });

    test("in client memory is copied from the first vertex on, unless the shader counts its vertices", () => {
        const draw = (text: string): [number[], number] => {
            const r = makeRig();
            r.program(text);
            r.call("glVertexAttribPointer", 0, 2, FLOAT, 0, 0, r.put(Float32Array.from({ length: 4000 }, (_, i) => i), 0x4000));
            r.call("glEnableVertexAttribArray", 0);
            r.call("glDrawArrays", TRIANGLES, 1000, 3);
            const { used } = r.context().frame, [{ vertices, numbers }] = r.take();
            expect(vertices.map(([[x]]) => x)).toEqual([2000, 2002, 2004]);
            return [[...numbers], used];
        };
        const [, used] = draw("in vec2 position; void main() { gl_Position = vec4(position, 0.0, 1.0); }");
        // Three vertices and the driver block.
        expect(used).toBeLessThan(400);
        const [numbers] = draw("in vec2 position; void main() { gl_Position = vec4(position, float(gl_VertexID), 1.0); }");
        expect(numbers).toEqual([1000, 1001, 1002]);
    });

    test("is a constant without one, with the type it was given", () => {
        const r = makeRig();
        const program = r.program("in vec2 position; in ivec2 cell; in uvec2 mask; in vec4 color; void main() { gl_Position = vec4(position, cell) + vec4(mask, 0u, 0u) + color; }");
        const at = (name: string): number => r.attribute(program, name);
        r.call("glVertexAttribI4i", at("cell"), -3 >>> 0, 4, 0, 1);
        r.call("glVertexAttribI4ui", at("mask"), 4000000000, 2, 0, 1);
        r.call("glVertexAttrib4f", at("color"), bits(0.5), bits(1), bits(-2), bits(3));
        r.buffer(ARRAY, Float32Array.of(1, 2, 3, 4, 5, 6));
        r.call("glVertexAttribPointer", at("position"), 2, FLOAT, 0, 0, 0);
        r.call("glEnableVertexAttribArray", at("position"));
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        const order = (draw: ProgramDraw, name: string) => draw.vertices.map(vertex => vertex[r.reader.programs.values().next().value!.vertexInputs.findIndex(({ attribute }) => attribute === at(name))]);
        const [draw] = r.take();
        expect(order(draw, "position").map(([x, y]) => [x, y])).toEqual([[1, 2], [3, 4], [5, 6]]);
        expect(order(draw, "cell")).toEqual(Array(3).fill([-3, 4, 0, 1]));
        expect(order(draw, "mask")).toEqual(Array(3).fill([4000000000, 2, 0, 1]));
        expect(order(draw, "color")).toEqual(Array(3).fill([0.5, 1, -2, 3]));
    });

    test("comes from the arrays of the fixed functions for the names that begin with gl_", () => {
        const r = makeRig();
        r.program("void main() { gl_Position = gl_Vertex + gl_Color + vec4(gl_Normal, 0.0) + gl_MultiTexCoord1; }");
        r.buffer(ARRAY, Float32Array.of(1, 2, 3, 4, 5, 6));
        r.call("glVertexPointer", 2, FLOAT, 0, 0);
        r.call("glEnableClientState", 0x8074);
        r.buffer(ARRAY, Uint8Array.of(255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 51));
        r.call("glColorPointer", 4, UBYTE, 0, 0);
        r.call("glEnableClientState", 0x8076);
        r.call("glNormal3f", bits(0), bits(0), bits(-1));
        r.call("glMultiTexCoord2f", 0x84C1, bits(0.25), bits(0.75));
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        const [draw] = r.take(), { vertexInputs } = r.reader.programs.values().next().value!;
        const column = (attribute: number) => draw.vertices.map(vertex => vertex[vertexInputs.findIndex(input => input.attribute === attribute)].map(Math.fround));
        expect(column(0)).toEqual([[1, 2, 0, 1], [3, 4, 0, 1], [5, 6, 0, 1]]);
        expect(column(3)).toEqual([[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, Math.fround(0.2)]]);
        expect(column(2).map(([x, y, z]) => [x, y, z])).toEqual(Array(3).fill([0, 0, -1]));
        expect(column(9)).toEqual(Array(3).fill([0.25, 0.75, 0, 1]));
    });
});

describe("a mode", () => {
    /** Primitives of `count` vertices as the specification lists them, with the winding of each. */
    function primitives(mode: number, count: number): number[][] {
        const all: number[][] = [];
        const until = (step: number, size: number, make: (i: number) => number[]) => { for (let i = 0; i + size <= count; i += step) all.push(make(i)); };
        switch (mode) {
            case 0: until(1, 1, i => [i]); break;
            case 1: until(2, 2, i => [i, i + 1]); break;
            case 2: case 3: until(1, 2, i => [i, i + 1]); if (mode === 2 && count > 1) all.push([count - 1, 0]); break;
            case 4: until(3, 3, i => [i, i + 1, i + 2]); break;
            case 5: until(1, 3, i => i & 1 ? [i + 1, i, i + 2] : [i, i + 1, i + 2]); break;
            case 6: for (let i = 1; i + 1 < count; i++) all.push([0, i, i + 1]); break;
            case 7: until(4, 4, i => [i, i + 1, i + 2, i + 3]); break;
            case 8: until(2, 4, i => [i, i + 1, i + 3, i + 2]); break;
            case 9: if (count > 2) all.push(Array.from({ length: count }, (_, i) => i)); break;
        }
        return all;
    }
    const triangles = (polygon: number[]): number[][] => polygon.slice(2).map((_, i) => [polygon[0], polygon[i + 1], polygon[i + 2]]);
    const edges = (polygon: number[]): number[][] => polygon.map((corner, i) => [corner, polygon[(i + 1) % polygon.length]]);
    /** What WebGPU makes of a topology; a triangle starts with its lowest vertex, which keeps the winding. */
    function assembled({ topology }: ProgramDraw, numbers: number[]): number[][] {
        const mode = { "point-list": 0, "line-list": 1, "line-strip": 3, "triangle-list": 4, "triangle-strip": 5 }[topology];
        return primitives(mode, numbers.length).map(list => normal(list.map(i => numbers[i])));
    }
    const normal = (list: number[]): number[] => { if (list.length < 3) return list; const i = list.indexOf(Math.min(...list)); return [...list.slice(i), ...list.slice(0, i)]; };

    test.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])("%i draws the primitives of the specification, filled and as outlines", mode => {
        for (const outlines of [false, true]) for (const count of [1, 2, 3, 4, 5, 8, 9]) {
            const r = numbered(40);
            if (outlines) r.call("glPolygonMode", 0x408, 0x1B01);
            const order = Array.from({ length: count }, (_, i) => (i * 7 + 3) % 11 + (i > 10 ? 11 : 0));
            r.call("glDrawArrays", mode, 5, count);
            r.call("glDrawElements", mode, count, USHORT, r.store(Uint16Array.from(order)));
            r.buffer(ELEMENT, Uint8Array.from([99, ...order]));
            r.call("glDrawElementsBaseVertex", mode, count, UBYTE, 1, 20);
            r.buffer(ELEMENT, Uint32Array.from([99, 98, ...order.map(i => i + 9)]));
            r.call("glDrawElementsBaseVertex", mode, count, UINT, 8, -9 >>> 0);
            expect(r.error()).toBe(0);
            const lists = primitives(mode, count);
            const expected = (mode < 4 ? lists : lists.flatMap(outlines ? edges : triangles));
            const got = r.take().map(draw => assembled(draw, numbersOf(draw)));
            const numbers = [(i: number) => i + 5, (i: number) => order[i], (i: number) => order[i] + 20, (i: number) => order[i]];
            const want = numbers.map(number => expected.map(list => normal(list.map(number)))).filter(list => list.length);
            expect([outlines, count, got.filter(list => list.length)]).toEqual([outlines, count, want]);
        }
    });

    test("takes indices from any place of a buffer and from client memory at odd addresses", () => {
        const r = numbered(16);
        r.buffer(ELEMENT, Uint8Array.of(0, 1, 0, 2, 0, 3, 0, 4, 0, 0, 0));
        r.call("glDrawElements", TRIANGLES, 3, USHORT, 1);
        r.buffer(ELEMENT, Uint16Array.of(0, 0, 0, 11, 12, 13));
        r.call("glDrawElements", TRIANGLES, 3, USHORT, 6);
        r.call("glBindBuffer", ELEMENT, 0);
        r.call("glDrawElements", TRIANGLES, 3, USHORT, r.store(Uint8Array.of(5, 0, 6, 0, 7, 0)));
        r.call("glDrawElements", TRIANGLES, 3, USHORT, r.put(Uint8Array.of(8, 0, 9, 0, 10, 0), 0x9001));
        expect(r.take().map(numbersOf)).toEqual([[1, 2, 3], [11, 12, 13], [5, 6, 7], [8, 9, 10]]);
    });

    test("leaves out what lies outside of the arrays", () => {
        const r = numbered(6);
        r.call("glDrawArrays", TRIANGLES, 3, 9);
        r.call("glDrawArrays", TRIANGLES, 6, 3);
        r.buffer(ELEMENT, Uint16Array.of(0, 1, 2, 3, 4, 5));
        r.call("glDrawElements", TRIANGLES, 60, USHORT, 6);
        expect(r.take().map(numbersOf)).toEqual([[3, 4, 5], [3, 4, 5]]);
        r.call("glDrawElementsBaseVertex", TRIANGLES, 3, USHORT, 0, -1 >>> 0);
        r.call("glDrawArrays", 10, 0, 3);
        expect(r.error()).toBe(INVALID_ENUM);
        r.call("glDrawElements", TRIANGLES, 3, FLOAT, 0);
        expect(r.error()).toBe(INVALID_ENUM);
        r.call("glDrawArrays", TRIANGLES, 0, 0);
        r.call("glDrawArraysInstanced", TRIANGLES, 0, 3, 0);
        expect(r.context().commands.count).toBeLessThanOrEqual(1);
        expect(r.error()).toBe(0);
    });

    test("fails for client memory that is not there", () => {
        const r = numbered(6);
        const system = System.getInstance(), { process } = system;
        cleanups.push(() => { system.process = process; });
        system.process = { addressSpace: { validateRange: (address: number, size: number) => address + size <= r.mem.length } } as never;
        r.call("glDrawElements", TRIANGLES, 3, USHORT, 0x7FFFFF00);
        expect(r.error()).toBe(INVALID_OPERATION);
        r.call("glBindBuffer", ARRAY, 0);
        r.call("glVertexAttribPointer", 0, 2, FLOAT, 0, 0, 0x7FFFFF00);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        expect(r.error()).toBe(INVALID_OPERATION);
        expect(r.take()).toEqual([]);
    });
});

test("instances are one draw", () => {
    const r = numbered(6);
    r.call("glDrawArraysInstanced", TRIANGLES, 1, 3, 5);
    r.call("glDrawElementsInstancedBaseVertex", TRIANGLES, 3, USHORT, r.store(Uint16Array.of(2, 1, 0)), 7, 3);
    expect(r.take().map(draw => [draw.instances, numbersOf(draw)])).toEqual([[5, [1, 2, 3]], [7, [5, 4, 3]]]);
});

describe("a buffer", () => {
    const PAGE = 4096;
    const corner = (r: Rig, at: number, value: number, write: (offset: number, data: Float32Array) => void): void => {
        write(at, Float32Array.of(value, -value, value + 1, -value - 1, value + 2, -value - 2));
        r.call("glVertexAttribPointer", 0, 2, FLOAT, 0, 0, at);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
    };
    const mapped = (r: Rig, access: number) => (offset: number, data: Float32Array): void => {
        const { size } = r.context().objects.boundBuffers[0]!;
        const at = r.call("glMapBufferRange", ARRAY, 0, size, MAP_WRITE | access);
        r.put(data, at + offset);
        if (access & MAP_FLUSH_EXPLICIT) r.call("glFlushMappedBufferRange", ARRAY, offset, data.byteLength);
        r.call("glUnmapBuffer", ARRAY);
    };

    test("that changes between draws of a batch shows each of them what it held", () => {
        const r = numbered(3);
        const write = (offset: number, data: Float32Array): void => { r.call("glBufferSubData", ARRAY, offset, data.byteLength, r.put(data)); };
        for (const value of [10, 20, 30]) corner(r, 0, value, write);
        expect(r.take().map(numbersOf)).toEqual([[10, 11, 12], [20, 21, 22], [30, 31, 32]]);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        expect(r.take().map(numbersOf)).toEqual([[30, 31, 32]]);
        expect(r.reader.uploaded).toBeGreaterThan(0);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        expect(r.take().map(numbersOf)).toEqual([[30, 31, 32]]);
        expect(r.reader.uploaded).toBe(0);
    });

    test("that is read as a whole keeps what an earlier draw saw", () => {
        const r = numbered(3);
        r.take();
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        r.take();
        // Nothing to bring, so nobody looked which vertices the indices name.
        r.call("glDrawElements", TRIANGLES, 3, USHORT, r.store(Uint16Array.of(2, 1, 0)));
        r.call("glBufferSubData", ARRAY, 0, 8, r.put(Float32Array.of(50, -50)));
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        expect(r.take().map(numbersOf)).toEqual([[2, 1, 0], [50, 1, 2]]);
    });

    test.each([["", MAP_UNSYNCHRONIZED], [" with flushed ranges", MAP_FLUSH_EXPLICIT]])("mapped as a whole every frame%s brings only the pages that are drawn", (_, access) => {
        const r = numbered(3);
        r.buffer(ARRAY, 128 * PAGE);
        for (let frame = 0; frame < 3; frame++) {
            for (let i = 0; i < 8; i++) corner(r, (frame * 40 + i) * PAGE + 32, i * 10 + frame, mapped(r, access));
            expect(r.take().map(numbersOf)).toEqual(Array.from({ length: 8 }, (_, i) => [0, 1, 2].map(v => i * 10 + frame + v)));
            expect(r.reader.uploaded).toBe(8 * PAGE);
        }
    });

    test("that is filled piece by piece inside one page does not lose a piece", () => {
        const r = numbered(3);
        r.buffer(ARRAY, 2 * PAGE);
        for (let i = 0; i < 20; i++) corner(r, i * 32, i * 5, mapped(r, MAP_UNSYNCHRONIZED));
        expect(r.take().map(numbersOf)).toEqual(Array.from({ length: 20 }, (_, i) => [i * 5, i * 5 + 1, i * 5 + 2]));
        for (let i = 0; i < 20; i++) { r.call("glVertexAttribPointer", 0, 2, FLOAT, 0, 0, i * 32); r.call("glDrawArrays", TRIANGLES, 0, 3); }
        expect(r.take().map(numbersOf)).toEqual(Array.from({ length: 20 }, (_, i) => [i * 5, i * 5 + 1, i * 5 + 2]));
    });

    test("that is still mapped shows what was written by then", () => {
        const r = numbered(3);
        const at = r.call("glMapBufferRange", ARRAY, 0, 24, MAP_WRITE);
        for (const value of [4, 7]) {
            r.put(Float32Array.of(value, -value), at);
            r.call("glDrawArrays", TRIANGLES, 0, 3);
            expect(numbersOf(r.take()[0])).toEqual([value, 1, 2]);
        }
    });

    test("brings pages that are far apart to their places", () => {
        const r = numbered(3);
        r.buffer(ARRAY, 16 * PAGE);
        const pages = [3, 9, 4, 0, 15];
        pages.forEach(page => corner(r, page * PAGE, page * 10, (offset, data) => { r.call("glBufferSubData", ARRAY, offset, data.byteLength, r.put(data)); }));
        expect(r.take().map(numbersOf)).toEqual(pages.map(page => [page * 10, page * 10 + 1, page * 10 + 2]));
    });

    test("with less and again more data in the same storage has a copy of its size", () => {
        const r = numbered(3);
        const fill = (count: number, value: number): void => {
            const data = Float32Array.from({ length: count * 2 }, (_, i) => i & 1 ? -value : value);
            r.call("glBufferData", ARRAY, data.byteLength, r.put(data), STATIC_DRAW);
            r.call("glDrawArrays", TRIANGLES, count - 3, 3);
            expect(r.take().map(numbersOf)).toEqual([[value, value, value]]);
        };
        r.call("glBufferData", ARRAY, 1600, 0, STATIC_DRAW);
        const { address } = r.context().objects.boundBuffers[0]!;
        fill(190, 2);
        fill(200, 3);
        expect(r.context().objects.boundBuffers[0]!.address).toBe(address);
    });

    test("whose range the program promises wrongly brings only what the indices name", () => {
        const r = numbered(3);
        r.buffer(ARRAY, 64 * PAGE);
        r.call("glVertexAttribPointer", 0, 2, FLOAT, 0, 0, 0);
        const vertex = 5 * PAGE / 8;
        const indices = r.store(Uint16Array.of(vertex, vertex + 1, vertex + 2));
        r.call("glDrawRangeElements", TRIANGLES, 0, 0xFFFFFF, 3, USHORT, indices);
        r.take();
        expect(r.reader.uploaded).toBe(PAGE);
        r.call("glBufferSubData", ARRAY, 0, 64 * PAGE, 0x20000);
        r.call("glDrawRangeElements", TRIANGLES, vertex, vertex + 2 * PAGE / 8, 3, USHORT, indices);
        r.take();
        expect(r.reader.uploaded).toBe(3 * PAGE);
    });

    test("that the renderer has needs no look at the indices", () => {
        const r = numbered(3);
        r.buffer(ELEMENT, Uint16Array.of(0, 1, 2));
        const draw = (): void => { r.call("glDrawElements", TRIANGLES, 3, USHORT, 0); };
        draw();
        const scan = spyOn(r.context().frame.indexRanges, "scan");
        draw();
        r.take();
        draw();
        expect(scan).not.toHaveBeenCalled();
        r.call("glBufferSubData", ARRAY, 0, 8, r.put(new Float32Array(2)));
        draw();
        expect(scan).toHaveBeenCalledTimes(1);
    });

    test("gives its copy back when it is deleted or gets another size", () => {
        const r = numbered(3);
        const draw = (): number[][] => { r.call("glDrawArrays", TRIANGLES, 0, 3); return r.take().map(numbersOf); };
        draw();
        const before = [...r.reader.buffers.keys()];
        expect(before.length).toBe(1);
        const larger = Float32Array.of(7, -7, 8, -8, 9, -9, 0, 0);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        r.call("glBufferData", ARRAY, larger.byteLength, r.put(larger), STATIC_DRAW);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        expect(r.take().map(numbersOf)).toEqual([[0, 1, 2], [7, 8, 9]]);
        const after = [...r.reader.buffers.keys()];
        expect([after.length, after.includes(before[0])]).toEqual([1, false]);
        r.view.setUint32(SCRATCH, r.context().objects.boundBuffers[0]!.name, true);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        r.call("glDeleteBuffers", 1, SCRATCH);
        expect(r.take().map(numbersOf)).toEqual([[7, 8, 9]]);
        expect(r.reader.buffers.size).toBe(0);
    });

    test("with new indices is looked through again", () => {
        const r = numbered(12);
        r.buffer(ELEMENT, Uint16Array.of(0, 1, 2, 9, 9, 9));
        const touch = (): void => { r.call("glBufferSubData", ARRAY, 0, 8, r.put(Float32Array.of(0, -0))); };
        const draw = (indices?: Uint16Array): number[] => {
            if (indices) r.call("glBufferSubData", ELEMENT, 0, 6, r.put(indices));
            touch();
            r.call("glDrawElements", TRIANGLES, 3, USHORT, 0);
            return numbersOf(r.take()[0]).map(Math.abs);
        };
        expect([draw(), draw(), draw(Uint16Array.of(11, 10, 3)), draw()]).toEqual([[0, 1, 2], [0, 1, 2], [11, 10, 3], [11, 10, 3]]);
    });
});

test("the range of indices is remembered until their buffer changes", () => {
    const mem = new Uint8Array(64);
    const views = { u8: mem, u16: new Uint16Array(mem.buffer), u32: new Uint32Array(mem.buffer), dv: new DataView(mem.buffer) } as never;
    const buffer = { version: 1, mapAccess: 0 } as { version: number; mapAccess: number };
    const ranges = new IndexRanges();
    const scan = (source: object | null, address = 16, count = 3): number[] => { ranges.scan(views, source as never, 1, address, USHORT, count); return [ranges.low, ranges.high]; };
    new Uint16Array(mem.buffer).set([5, 9, 7, 1], 8);
    expect(scan(buffer)).toEqual([5, 9]);
    new Uint16Array(mem.buffer).set([6, 6, 6], 8);
    expect(scan(buffer)).toEqual([5, 9]);
    expect(scan(null)).toEqual([6, 6]);
    expect(scan(buffer, 16, 4)).toEqual([1, 6]);
    buffer.mapAccess = 2;
    expect(scan(buffer)).toEqual([6, 6]);
    buffer.mapAccess = 0;
    buffer.version++;
    expect(scan(buffer)).toEqual([6, 6]);
    // Many more draws than places.
    const long = Uint16Array.from({ length: 4000 }, (_, i) => i), all = { u8: new Uint8Array(long.buffer), u16: long, u32: new Uint32Array(long.buffer), dv: new DataView(long.buffer) } as never;
    for (let pass = 0; pass < 2; pass++) for (let count = 1; count <= 4000; count++) {
        ranges.scan(all, buffer as never, 1, 0, USHORT, count);
        if (ranges.high !== count - 1) throw new Error(`the range of ${count} indices ends at ${ranges.high}`);
    }
});

describe("uniforms", () => {
    test("of the default block go along when they changed", () => {
        const r = numbered(3);
        const program = r.program("in vec2 position; uniform vec4 place; uniform float list[2]; void main() { gl_Position = vec4(position, list[0], list[1]) * place; }");
        const place = r.uniform(program, "place"), list = r.uniform(program, "list");
        const draw = (): void => { r.call("glDrawArrays", TRIANGLES, 0, 3); };
        const set = (x: number): void => { r.call("glUniform4f", place, bits(x), bits(2), bits(3), bits(4)); };
        r.call("glUniform1fv", list, 2, r.put(Float32Array.of(8, 9)));
        set(1); draw(); draw(); set(5); draw(); set(5);
        const used = r.context().frame.used;
        draw();
        const draws = r.take();
        const blocks = draws.map(({ defaultBlock }) => [...new Float32Array(defaultBlock.buffer)]);
        const layout = blocks[0].findIndex((value, i) => value === 1 && blocks[0][i + 3] === 4);
        expect(blocks.map(block => block[layout])).toEqual([1, 1, 5, 5]);
        expect(blocks[3].filter(value => value === 8 || value === 9)).toEqual([8, 9]);
        expect(r.context().frame.used).toBe(0);
        expect(used).toBeGreaterThan(0);
        // The next batch has bytes of its own.
        draw();
        expect(new Float32Array(r.take()[0].defaultBlock.buffer)[layout]).toBe(5);
    });

    test("of blocks come from the bound range as it was at the draw, and from nowhere as zeros", () => {
        const r = numbered(3);
        const program = r.program("in vec2 position; layout(std140) uniform First { vec4 a; vec4 b; }; layout(std140) uniform Second { vec4 c; }; void main() { gl_Position = vec4(position, 0.0, 1.0) + a + b + c; }");
        const index = (name: string): number => r.call("glGetUniformBlockIndex", program, r.writeText(name));
        r.call("glUniformBlockBinding", program, index("First"), 4);
        r.call("glUniformBlockBinding", program, index("Second"), 2);
        const name = r.buffer(UNIFORM, Float32Array.from({ length: 200 }, (_, i) => i));
        const draw = (): void => { r.call("glDrawArrays", TRIANGLES, 0, 3); };
        r.call("glBindBufferRange", UNIFORM, 4, name, 256, 32);
        r.call("glBindBufferRange", UNIFORM, 2, name, 512, 8);
        draw();
        r.call("glBufferSubData", UNIFORM, 256, 4, r.put(Float32Array.of(-1)));
        draw();
        r.call("glBindBufferRange", UNIFORM, 4, name, 768, 32);
        r.call("glBindBufferBase", UNIFORM, 2, 0);
        draw();
        const second = index("First") === 0 ? 1 : 0;
        // Bytes of an earlier batch lie where this one writes.
        r.context().frame.bytes.fill(0xEE, r.context().frame.used);
        r.take();
        r.context().frame.bytes.fill(0xEE);
        r.call("glBindBufferRange", UNIFORM, 4, name, 256, 32);
        r.call("glBindBufferRange", UNIFORM, 2, name, 512, 8);
        r.call("glBufferSubData", UNIFORM, 256, 4, r.put(Float32Array.of(64)));
        draw();
        r.call("glBufferSubData", UNIFORM, 256, 4, r.put(Float32Array.of(-1)));
        draw();
        r.call("glBindBufferRange", UNIFORM, 4, name, 768, 32);
        r.call("glBindBufferBase", UNIFORM, 2, 0);
        draw();
        const got = r.take().map(({ blocks }, i) => [[...new Float32Array(blocks[1 - second].buffer)], [...new Float32Array(blocks[second].buffer)].slice(0, i < 2 ? 2 : 4)]);
        const run = (first: number, count: number): number[] => Array.from({ length: count }, (_, i) => first + i);
        // What a block reads behind the end of its range is open, so only the bound part is compared.
        expect(got).toEqual([[run(64, 8), run(128, 2)], [[-1, ...run(65, 7)], run(128, 2)], [run(192, 8), [0, 0, 0, 0]]]);
        expect(r.error()).toBe(0);
    });
});

describe("the state of a draw", () => {
    const key = (r: Rig, change: () => void = () => {}): Int32Array => { change(); r.call("glDrawArrays", TRIANGLES, 0, 3); return r.take()[0].key; };
    const BLEND = 0xBE2, DEPTH_TEST = 0xB71, STENCIL_TEST = 0xB90, ALPHA_TEST = 0xBC0, OFFSET_FILL = 0x8037;

    test("matters for the pipeline only where it is switched on", () => {
        const r = numbered(3);
        const before = key(r);
        const idle = key(r, () => {
            r.call("glDepthFunc", 0x204); r.call("glBlendFunc", 0x302, 0x303); r.call("glStencilFunc", 0x202, 3, 7); r.call("glCullFace", 0x404);
            r.call("glAlphaFunc", 0x204, bits(0.5)); r.call("glPolygonOffset", bits(1), bits(2)); r.call("glEnable", OFFSET_FILL);
        });
        expect([...idle]).toEqual([...before]);
        const enabled = key(r, () => { for (const cap of [BLEND, DEPTH_TEST, STENCIL_TEST, ALPHA_TEST, 0xB44]) r.call("glEnable", cap); });
        const floats = new Float32Array(enabled.buffer);
        expect([enabled[PipelineWord.DEPTH_FUNC], enabled[PipelineWord.BLEND_SRC_RGB], enabled[PipelineWord.BLEND_DST_ALPHA], enabled[PipelineWord.STENCIL_FUNC_BACK],
            enabled[PipelineWord.STENCIL_READ_MASK], enabled[PipelineWord.ALPHA_FUNC], floats[PipelineWord.OFFSET_FACTOR], floats[PipelineWord.OFFSET_UNITS]])
            .toEqual([0x204, 0x302, 0x303, 0x202, 7, 4, 1, 2]);
        expect(enabled[PipelineWord.FLAGS] & PipelineFlag.CULL_FRONT).toBeTruthy();
    });

    test("finds the pipeline it had", () => {
        const r = numbered(3);
        const draw = (): void => { r.call("glDrawArrays", TRIANGLES, 0, 3); };
        for (let i = 0; i < 4; i++) { r.call(i & 1 ? "glEnable" : "glDisable", BLEND); draw(); r.call("glScissor", i, 0, 5, 5); r.call("glStencilFunc", 0x207, i, 0xFF); draw(); }
        const numbers = r.take().map(({ pipeline }) => pipeline);
        expect(numbers).toEqual([1, 1, 2, 2, 1, 1, 2, 2].map(i => numbers[(i - 1) * 2]));
        expect(r.reader.pipelines.size).toBe(2);
        draw();
        r.take();
        expect(r.reader.pipelines.size).toBe(2);
    });

    test("is what it was at the call", () => {
        const r = numbered(3);
        r.call("glViewport", 1, 2, 30, 40);
        r.call("glScissor", 5, 6, 7, 8);
        r.call("glEnable", 0xC11);
        r.call("glEnable", ALPHA_TEST);
        r.call("glAlphaFunc", 0x206, bits(0.25));
        r.call("glDepthRange", ...doubleWords(0.75), ...doubleWords(0.25));
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        const { commands } = r.context(), I = commands.i32.subarray((commands.count - 1) * CMD_I32), F = commands.f32.subarray((commands.count - 1) * CMD_F32);
        r.call("glViewport", 0, 0, 0, 0);
        r.call("glAlphaFunc", 0x206, 0);
        expect([CI_VP_X, CI_VP_Y, CI_VP_W, CI_VP_H, CI_SCISSOR_X, CI_SCISSOR_Y, CI_SCISSOR_W, CI_SCISSOR_H].map(at => I[at])).toEqual([1, 2, 30, 40, 5, 6, 7, 8]);
        expect([CF_ALPHA_REF, CF_DEPTH_RANGE_NEAR, CF_DEPTH_RANGE_FAR].map(at => F[at])).toEqual([0.25, 0.75, 0.25]);
        expect(I[CI_FLAGS] & (DF_SCISSOR | DF_ALPHA_TEST)).toBe(DF_SCISSOR | DF_ALPHA_TEST);
        expect(r.take()[0].key[PipelineWord.FLAGS] & PipelineFlag.DEPTH_REVERSED).toBeTruthy();
        r.call("glSelectBuffer", 16, 0x8000);
        r.call("glRenderMode", 0x1C02);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        expect(r.take()).toEqual([]);
    });

    test("draws the two faces apart when their stencil values differ", () => {
        const r = numbered(3);
        r.call("glEnable", STENCIL_TEST);
        r.call("glStencilFuncSeparate", 0x404, 0x207, 1, 0xFF);
        r.call("glStencilFuncSeparate", 0x405, 0x207, 2, 0x0F);
        const faces = (mode = TRIANGLES): number[][] => {
            r.call("glDrawArrays", mode, 0, 3);
            return r.take().map(({ key: k }) => [k[PipelineWord.FLAGS] & (PipelineFlag.CULL_FRONT | PipelineFlag.CULL_BACK), k[PipelineWord.STENCIL_READ_MASK]]);
        };
        expect(faces()).toEqual([[PipelineFlag.CULL_BACK, 0xFF], [PipelineFlag.CULL_FRONT, 0x0F]]);
        expect(faces(TRIANGLE_STRIP)).toHaveLength(2);
        expect(faces(1)).toEqual([[0, 0xFF]]);
        r.call("glEnable", 0xB44);
        expect(faces()).toEqual([[PipelineFlag.CULL_BACK, 0xFF]]);
        r.call("glCullFace", 0x404);
        expect(faces()).toEqual([[PipelineFlag.CULL_FRONT, 0x0F]]);
        r.call("glCullFace", 0x408);
        expect(faces()).toEqual([]);
        expect(faces(1)).toEqual([[0, 0xFF]]);
    });

    test("names the textures of the units that the samplers were given", () => {
        const r = numbered(3);
        (globalThis as { __gl32Contexts?: boolean }).__gl32Contexts = true;
        try {
            r.makeCurrent(r.call("wglCreateContext", 0xdc));
            r.makeCurrent(r.call("wglCreateContextAttribsARB", 0xdc, 0, r.put(Int32Array.of(0x2091, 3, 0x2092, 2, 0x9126, 2, 0))));
        } finally { delete (globalThis as { __gl32Contexts?: boolean }).__gl32Contexts; }
        const program = r.program("in vec2 position; void main() { gl_Position = vec4(position, 0.0, 1.0); }",
            "uniform sampler2D a; uniform sampler2D b; out vec4 result; void main() { result = texture(a, vec2(0.0)) + texture(b, vec2(0.0)); }");
        for (const [unit, texture] of [[0, 11], [17, 12]]) { r.call("glActiveTexture", 0x84C0 + unit); r.call("glBindTexture", 0xDE1, texture); }
        r.call("glUniform1i", r.uniform(program, "b"), 17);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        r.call("glUniform1i", r.uniform(program, "a"), 3);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        const [both, one] = r.take().map(({ textures }) => textures);
        expect([...both].sort((x, y) => x - y)).toEqual([11, 12]);
        expect([one.indexOf(12), one.includes(11)]).toEqual([both.indexOf(12), false]);
    });

    test("every sampler reads the binding of its type, and a texture never one of another type", () => {
        const r = makeRig(), OPAQUE = 32 | (0 | 1 << 3 | 2 << 6 | 5 << 9) << 8;
        r.program("in vec2 position; void main() { gl_Position = vec4(position, 0.0, 1.0); }",
            "uniform sampler2D flat_; uniform samplerCube cube; uniform sampler2DShadow shadow; uniform isampler2D whole; out vec4 result;" +
            "void main() { result = texture(flat_, vec2(0.0)) + texture(cube, vec3(1.0)) + texture(shadow, vec3(0.0)) + vec4(texelFetch(whole, ivec2(0), 0)); }");
        const { units, program: { textures } } = r.context().objects.program!.executable!;
        const slot = (dim: string, shadow = false, scalar = "float"): number =>
            textures.findIndex(({ type }) => type.dim === dim && type.shadow === shadow && type.scalar === scalar);
        r.call("glBindTexture", 0xDE1, 11);
        r.call("glBindTexture", 0x8513, 12);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        r.call("glCompressedTexImage2D", 0xDE1, 0, 0x83F0, 4, 4, 0, 8, r.put(new Uint8Array(8)));
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        const draws = r.take(), flags = draws.map(({ key }) => [...key.slice(key.length - units.length)]);
        for (const { textures: bound } of draws) {
            expect([slot("2d"), slot("cube"), slot("2d", true), slot("2d", false, "int")].map(at => bound[at])).toEqual([11, 12, 11, 0]);
        }
        expect(flags).toEqual([[0, 0, 0, 0], textures.map(({ type }) => type.dim === "2d" && type.scalar === "float" ? OPAQUE : 0)]);
    });

    /** Draws that sample a texture at unit 0, in a 3.2 context. */
    const sampling = () => {
        const r = numbered(3);
        (globalThis as { __gl32Contexts?: boolean }).__gl32Contexts = true;
        try {
            r.makeCurrent(r.call("wglCreateContext", 0xdc));
            r.makeCurrent(r.call("wglCreateContextAttribsARB", 0xdc, 0, r.put(Int32Array.of(0x2091, 3, 0x2092, 2, 0x9126, 2, 0))));
        } finally { delete (globalThis as { __gl32Contexts?: boolean }).__gl32Contexts; }
        r.program("in vec2 position; void main() { gl_Position = vec4(position, 0.0, 1.0); }",
            "uniform sampler2D letters; out vec4 result; void main() { result = texture(letters, vec2(0.0)); }");
        r.call("glBindTexture", 0xDE1, 11);
        r.call("glTexImage2D", 0xDE1, 0, 0x1908, 2, 2, 0, 0x1908, 0x1401, 0);
        return { ...r, draw: () => { r.call("glDrawArrays", TRIANGLES, 0, 3); } };
    };

    test("each draw has the swizzle of its moment", () => {
        const r = sampling();
        for (const alpha of [0x1906, 0x1904, 1]) {
            r.call("glTexParameteri", 0xDE1, 0x8E45, alpha);
            r.draw();
        }
        expect(r.take().map(({ key }) => key[key.length - 1])).toEqual([0, 1, 5].map(alpha => alpha && (32 | (0 | 1 << 3 | 2 << 6 | alpha << 9) << 8)));
    });

    test("each draw has the border, the bias and the alpha reference of its moment", () => {
        const r = sampling(), [BORDER_COLOR, WRAP_S, LOD_BIAS, CLAMP_TO_BORDER] = [0x1004, 0x2802, 0x8501, 0x812D];
        r.draw(); r.draw();
        r.call("glTexParameterfv", 0xDE1, BORDER_COLOR, r.put(Float32Array.of(0.25, 2, -1, 0.5)));
        r.draw();
        r.call("glTexParameteri", 0xDE1, WRAP_S, CLAMP_TO_BORDER);
        r.draw(); r.draw();
        r.call("glTexParameterf", 0xDE1, LOD_BIAS, bits(40));
        r.draw();
        r.call("glEnable", 0x0BC0);
        r.call("glAlphaFunc", 0x0204, bits(0.5));
        r.draw();
        const { commands: { i32, count }, frame } = r.context();
        const blocks = Array.from({ length: count }, (_, c) => i32[c * CMD_I32 + CI_PROGRAM_DRIVER]).filter((_, c) => i32[c * CMD_I32 + CI_TYPE] === GLDrawCommandType.PROGRAM_DRAW);
        const own = [...new Set(blocks)];
        expect(blocks.map(at => own.indexOf(at))).toEqual([0, 0, 0, 1, 1, 2, 3]);
        expect(frame.packet()!.driverBlocks).toEqual(own);
        // Alpha reference, border, bias.
        expect(own.map(at => [4, 8, 9, 10, 11, 12].map(k => frame.floats[at / 4 + k]))).toEqual([
            [0, 0, 0, 0, 0, 0], [0, 0.25, 1, 0, 0.5, 0], [0, 0.25, 1, 0, 0.5, 15], [0.5, 0.25, 1, 0, 0.5, 15],
        ]);
    });
});

describe("what the renderer has", () => {
    test("comes once, and all of it again after a loss", () => {
        const r = numbered(3);
        const draw = (): void => { r.call("glDrawArrays", TRIANGLES, 0, 3); };
        const sent = (): number[] => { const p = r.context().frame.packet()!; return [+p.reset, p.programs.length, p.pipelines.length, p.buffers.length / 2, p.uploads.length / 4]; };
        draw();
        expect(sent()).toEqual([1, 1, 1, 1, 1]);
        r.take(); draw();
        expect(sent()).toEqual([0, 0, 0, 0, 0]);
        r.take();
        r.context().frame.forget();
        draw();
        expect(sent()).toEqual([1, 1, 1, 1, 1]);
        expect(r.take().map(numbersOf)).toEqual([[0, 1, 2]]);
        // A loss that is reported in the middle of a batch counts for the next one.
        draw();
        r.context().frame.forget();
        draw();
        expect(sent()).toEqual([0, 0, 0, 0, 0]);
        r.take(); draw();
        expect(sent()).toEqual([1, 1, 1, 1, 1]);
        expect(r.take().map(numbersOf)).toEqual([[0, 1, 2]]);
    });

    test("goes with the program", () => {
        const r = numbered(3);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        r.take();
        const old = r.context().objects.program!.name;
        r.program("in vec2 position; void main() { gl_Position = vec4(position.yx, 0.0, 1.0); }");
        r.call("glDeleteProgram", old);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        r.take();
        expect(r.reader.programs.size).toBe(1);
    });

    test("is told once that a program has no fragment shader", () => {
        const r = makeRig(), warn = Logger.warn as ReturnType<typeof spyOn>;
        warn.mockClear();
        for (let i = 0; i < 3; i++) r.program("void main() { gl_Position = vec4(1.0); }", null);
        r.program("void main() { gl_Position = vec4(1.0); }");
        expect(warn.mock.calls.filter(([, text]: unknown[]) => String(text).includes("no fragment shader"))).toHaveLength(1);
    });

    test("is not touched by draws without a program", () => {
        const r = numbered(3);
        r.call("glUseProgram", 0);
        r.call("glVertexPointer", 2, FLOAT, 0, 0);
        r.call("glEnableClientState", 0x8074);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        expect(r.context().commands.count).toBe(1);
        expect(r.context().frame.packet()).toBeNull();
    });
});
