import { afterEach, describe, expect, test } from "bun:test";
import { OPENGL_FUNCTIONS, openglIcdModule } from "../../src/worker/api/openglicd.api";
import { decodeValue, encodeValue, type SaveValue } from "../../src/worker/savestate/value-codec";
import { newObjectGraph, restoreObjectGraph } from "../../src/worker/savestate/object-codecs";
import { savestateParticipants, type Participant } from "../../src/worker/savestate/participant";
import { AttributeClass } from "../../src/worker/modules/opengl32/objects";
import {
    GL_BUFFER_FIELDS, GL_EXECUTABLE_FIELDS, GL_OBJECTS_FIELDS, GL_PROGRAM_FIELDS, GL_SHADER_FIELDS, GL_VERTEX_ARRAY_FIELDS,
} from "../../src/worker/modules/opengl32/savestate-objects";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import { doubleWords } from "./helpers/stack-words";

preserveMemBinding();

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const DATA = 0x4000, OUT = 0x300, NAMES = 0x400;
const ARRAY = 0x8892, ELEMENT = 0x8893, UNIFORM = 0x8A11, COPY_READ = 0x8F36, COPY_WRITE = 0x8F37;
const STATIC_DRAW = 0x88E4, WRITE_ONLY = 0x88B9;
const UBYTE = 0x1401, SHORT = 0x1402, USHORT = 0x1403, FLOAT = 0x1406;
const VERTEX_SHADER = 0x8B31, FRAGMENT_SHADER = 0x8B30;
const NO_ERROR = 0, INVALID_ENUM = 0x500, INVALID_VALUE = 0x501, INVALID_OPERATION = 0x502;
const NONE = 0xFFFFFFFF;

const bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

function makeRig() {
    const r = openGLRig(openglIcdModule.functions.map(({ name }) => name));
    const floats = (values: readonly number[], at = DATA): number => { values.forEach((v, i) => r.view.setFloat32(at + i * 4, v, true)); return at; };
    const ints = (values: readonly number[], at = DATA): number => { values.forEach((v, i) => r.view.setInt32(at + i * 4, v, true)); return at; };
    const readFloats = (at: number, count: number): number[] => Array.from({ length: count }, (_, i) => r.view.getFloat32(at + i * 4, true));
    const readInts = (at: number, count: number): number[] => Array.from({ length: count }, (_, i) => r.view.getInt32(at + i * 4, true));
    const error = (): number => r.call("glGetError");
    const integer = (name: number): number => { r.call("glGetIntegerv", name, OUT); return r.view.getInt32(OUT, true); };
    const generate = (kind: "Buffers" | "VertexArrays"): number => { r.call(`glGen${kind}`, 1, OUT); return r.view.getUint32(OUT, true); };
    const buffer = (target: number, data: readonly number[]): number => {
        const name = generate("Buffers");
        r.call("glBindBuffer", target, name);
        r.call("glBufferData", target, data.length * 4, floats(data), STATIC_DRAW);
        return name;
    };
    const shader = (type: number, source: string): number => {
        const name = r.call("glCreateShader", type);
        // In two pieces, the first one with a length and garbage behind it.
        const half = source.length >> 1;
        r.writeText(`${source.slice(0, half)}garbage`, 0x6000);
        r.writeText(source.slice(half), 0x9000);
        r.call("glShaderSource", name, 2, ints([0x6000, 0x9000], NAMES), ints([half, -1], NAMES + 8));
        r.call("glCompileShader", name);
        return name;
    };
    const program = (vertex: string, fragment: string, before: (name: number) => void = () => {}): number => {
        const name = r.call("glCreateProgram");
        r.call("glAttachShader", name, shader(VERTEX_SHADER, vertex));
        r.call("glAttachShader", name, shader(FRAGMENT_SHADER, fragment));
        before(name);
        r.call("glLinkProgram", name);
        return name;
    };
    const query = (name: string, object: number, pname: number): number => { r.call(name, object, pname, OUT); return r.view.getInt32(OUT, true); };
    const location = (name: number, uniform: string): number => r.call("glGetUniformLocation", name, r.writeText(uniform)) | 0;
    return { ...r, floats, ints, readFloats, readInts, error, integer, generate, buffer, shader, program, query, location };
}
type Rig = ReturnType<typeof makeRig>;

test("a handler stands behind every function the driver declares, once", () => {
    const { gl } = makeRig();
    const names = Object.values(OPENGL_FUNCTIONS).flatMap(functions => Object.values(functions).flatMap(list => list.split(" ")));
    expect(names.filter(name => !gl.exports[name])).toEqual([]);
    expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([]);
});

describe("buffer objects", () => {
    test("keep their contents in guest memory and hand that out as the mapping", () => {
        const r = makeRig();
        const name = r.buffer(ARRAY, [1, 2, 3, 4]);
        expect(r.integer(0x8894)).toBe(name);
        const buffer = r.context().objects.buffers.get(name)!;
        expect(r.readFloats(buffer.address, 4)).toEqual([1, 2, 3, 4]);
        expect(buffer.address % 64).toBe(0);

        const { version } = buffer;
        const at = r.call("glMapBufferRange", ARRAY, 4, 8, 2);
        expect(at).toBe(buffer.address + 4);
        r.floats([7, 8], at);
        r.call("glGetBufferPointerv", ARRAY, 0x88BD, OUT);
        expect(r.view.getUint32(OUT, true)).toBe(at);
        expect(buffer.version).toBe(version);
        expect(r.call("glUnmapBuffer", ARRAY)).toBe(1);
        expect(buffer.version).toBe(version + 1);
        r.call("glGetBufferSubData", ARRAY, 0, 16, OUT);
        expect(r.readFloats(OUT, 4)).toEqual([1, 7, 8, 4]);
        expect(r.error()).toBe(NO_ERROR);
    });

    test("change with every way to write them, and with no way to read them", () => {
        const r = makeRig();
        const target = r.context().objects.buffers.get(r.buffer(COPY_WRITE, [0, 0, 0, 0]))!;
        r.buffer(COPY_READ, [5, 6, 7, 8]);
        const changes = (body: () => void): number => { const before = target.version; body(); return target.version - before; };
        expect(changes(() => r.call("glBufferSubData", COPY_WRITE, 4, 4, r.floats([9])))).toBe(1);
        expect(changes(() => r.call("glCopyBufferSubData", COPY_READ, COPY_WRITE, 0, 8, 8))).toBe(1);
        expect(changes(() => { r.call("glMapBuffer", COPY_WRITE, WRITE_ONLY); r.call("glUnmapBuffer", COPY_WRITE); })).toBe(1);
        expect(changes(() => { r.call("glMapBufferRange", COPY_WRITE, 0, 16, 1); r.call("glUnmapBuffer", COPY_WRITE); })).toBe(0);
        // GL_MAP_FLUSH_EXPLICIT_BIT: what is not flushed is not promised to be written.
        expect(changes(() => { r.call("glMapBufferRange", COPY_WRITE, 4, 8, 0x12); r.call("glUnmapBuffer", COPY_WRITE); })).toBe(0);
        expect(changes(() => {
            r.call("glMapBufferRange", COPY_WRITE, 4, 8, 0x12);
            r.call("glFlushMappedBufferRange", COPY_WRITE, 0, 4);
            r.call("glFlushMappedBufferRange", COPY_WRITE, 4, 4);
            r.call("glUnmapBuffer", COPY_WRITE);
        })).toBe(2);
        expect(r.readFloats(target.address, 4)).toEqual([0, 9, 5, 6]);
        expect(r.error()).toBe(NO_ERROR);
    });

    test("reuse their storage for a new one of about the same size", () => {
        const r = makeRig();
        const buffer = r.context().objects.buffers.get(r.buffer(ARRAY, Array(64).fill(1)))!;
        const { address } = buffer;
        r.call("glBufferData", ARRAY, 200, 0, STATIC_DRAW);
        expect([buffer.address, buffer.size, buffer.capacity]).toEqual([address, 200, 256]);
        r.call("glBufferData", ARRAY, 300, 0, STATIC_DRAW);
        expect(r.freed).toEqual([address]);
        expect(buffer.size).toBe(300);
        r.call("glBufferData", ARRAY, 0, 0, STATIC_DRAW);
        expect([buffer.address, buffer.size]).toEqual([0, 0]);
        expect(r.freed.length).toBe(2);
    });

    test.each<[number, string, (r: Rig) => unknown]>([
        [INVALID_ENUM, "an unknown target", r => r.call("glBindBuffer", 0x1234, 1)],
        [INVALID_OPERATION, "no buffer at the target", r => r.call("glBufferData", UNIFORM, 4, 0, STATIC_DRAW)],
        [INVALID_VALUE, "a negative size", r => r.call("glBufferData", ARRAY, -1, 0, STATIC_DRAW)],
        [INVALID_ENUM, "an unknown usage", r => r.call("glBufferData", ARRAY, 4, 0, 0x88E3)],
        [INVALID_VALUE, "a range past the end", r => r.call("glBufferSubData", ARRAY, 12, 8, DATA)],
        [INVALID_OPERATION, "a write while it is mapped", r => { r.call("glMapBuffer", ARRAY, WRITE_ONLY); r.call("glBufferSubData", ARRAY, 0, 4, DATA); }],
        [INVALID_OPERATION, "a second mapping", r => { r.call("glMapBuffer", ARRAY, WRITE_ONLY); r.call("glMapBuffer", ARRAY, WRITE_ONLY); }],
        [INVALID_OPERATION, "an unmap without a mapping", r => r.call("glUnmapBuffer", ARRAY)],
        [INVALID_OPERATION, "a mapping that neither reads nor writes", r => r.call("glMapBufferRange", ARRAY, 0, 4, 0x20)],
        [INVALID_OPERATION, "reading what it throws away", r => r.call("glMapBufferRange", ARRAY, 0, 4, 9)],
        [INVALID_VALUE, "a uniform buffer offset off the alignment", r => r.call("glBindBufferRange", UNIFORM, 0, 1, 16, 16)],
        [INVALID_VALUE, "a uniform buffer index past the last", r => r.call("glBindBufferBase", UNIFORM, 36, 1)],
        [INVALID_VALUE, "an overlapping copy inside one buffer", r => {
            r.call("glBindBuffer", COPY_READ, 1);
            r.call("glCopyBufferSubData", COPY_READ, ARRAY, 0, 4, 8);
        }],
    ])("answer error %i to %s", (code, _what, body) => {
        const r = makeRig();
        r.buffer(ARRAY, [1, 2, 3, 4]);
        body(r);
        expect(r.error()).toBe(code);
    });

    test("leave every binding when deleted, but stay for a vertex array that is not bound", () => {
        const r = makeRig();
        const array = r.generate("VertexArrays");
        r.call("glBindVertexArray", array);
        const name = r.buffer(ARRAY, [1, 2, 3, 4]);
        const buffer = r.context().objects.buffers.get(name)!;
        r.call("glVertexAttribPointer", 0, 4, FLOAT, 0, 0, 0);
        r.call("glBindBufferBase", UNIFORM, 3, name);
        r.call("glBindVertexArray", 0);
        r.call("glVertexPointer", 4, FLOAT, 0, 0);
        r.call("glDeleteBuffers", 1, r.ints([name], NAMES));

        expect([r.integer(0x8894), r.integer(0x8896), r.integer(0x8A28)]).toEqual([0, 0, 0]);
        expect(r.call("glIsBuffer", name)).toBe(0);
        expect(r.context().objects.uniformBuffers[3].buffer).toBeNull();
        expect(r.freed).toEqual([]);
        expect(r.readFloats(buffer.address, 4)).toEqual([1, 2, 3, 4]);
        r.call("glDeleteVertexArrays", 1, r.ints([array], NAMES));
        expect(r.freed.length).toBe(1);

        const other = r.buffer(ARRAY, [1]);
        r.call("glVertexPointer", 4, FLOAT, 0, 0);
        r.call("glBindVertexArray", r.generate("VertexArrays"));
        r.call("glDeleteBuffers", 1, r.ints([other], NAMES));
        expect(r.freed.length).toBe(1);
        r.call("glBindVertexArray", 0);
        r.call("glVertexPointer", 4, FLOAT, 0, DATA);
        expect(r.freed.length).toBe(2);

        const indices = r.buffer(ELEMENT, [1]);
        const { address } = r.context().objects.buffers.get(indices)!;
        r.call("glBindVertexArray", r.generate("VertexArrays"));
        r.call("glDeleteBuffers", 1, r.ints([indices], NAMES));
        r.call("glBindVertexArray", 0);
        r.call("glBindBuffer", ELEMENT, 0);
        expect(r.freed.slice(2)).toEqual([address]);
    });

    test("end with the last context, and their guest memory goes back", () => {
        const r = makeRig();
        const contexts = [r.call("wglCreateContext", 0xdc), r.call("wglCreateContext", 0xdc)];
        expect(r.call("wglShareLists", contexts[0], contexts[1])).toBe(1);
        expect(r.call("wglShareLists", contexts[0], 77)).toBe(0);
        r.makeCurrent(contexts[0]);
        r.call("glBindVertexArray", r.generate("VertexArrays"));
        const addresses = [r.buffer(ARRAY, [1]), r.buffer(ELEMENT, [2])].map(name => r.context().objects.buffers.get(name)!.address);
        // Held by the vertex array alone.
        r.call("glVertexPointer", 4, FLOAT, 0, 0);
        r.call("glBindVertexArray", 0);
        r.call("glDeleteBuffers", 1, r.ints([1], NAMES));

        r.call("wglDeleteContext", contexts[0]);
        expect(r.freed).toEqual([]);
        r.call("wglDeleteContext", contexts[1]);
        expect(r.freed.toSorted()).toEqual(addresses);
        expect([...r.context().objects.buffers, ...r.context().objects.vertexArrays]).toEqual([]);
        expect(r.context().vertexArray).toBe(r.context().objects.defaultVertexArray.fixed.vertex);
    });

    test("report the ranges bound for uniform blocks", () => {
        const r = makeRig();
        const name = r.buffer(UNIFORM, Array(256).fill(0));
        r.call("glBindBufferRange", UNIFORM, 2, name, 256, 128);
        const at = (field: number): number => { r.call("glGetIntegeri_v", 0x8A28 + field, 2, OUT); return r.view.getInt32(OUT, true); };
        expect([at(0), at(1), at(2)]).toEqual([name, 256, 128]);
        expect(r.integer(0x8A28)).toBe(name);
    });
});

describe("the fixed-function arrays", () => {
    const CORNERS = [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0];

    /** The vertices that a draw put into the arena. */
    const drawn = (r: Rig, body: () => void): number[] => {
        const arena = r.context().vertArena;
        const before = arena.used;
        body();
        return [...arena.data.subarray(before, arena.used)];
    };

    test("read a buffer like client memory, also after it moved", () => {
        const r = makeRig();
        r.call("glEnableClientState", 0x8074);
        r.call("glVertexPointer", 3, FLOAT, 0, r.floats(CORNERS));
        r.view.setUint32(NAMES, 0x02_01_00, true);
        const fromClient = drawn(r, () => r.call("glDrawElements", 4, 3, UBYTE, NAMES));
        expect(fromClient.length).toBeGreaterThan(0);

        r.buffer(ARRAY, [9, 9, 9, ...CORNERS]);
        r.call("glVertexPointer", 3, FLOAT, 0, 12);
        r.buffer(ELEMENT, []);
        r.view.setUint32(NAMES, 0x0201_00FF, true);
        r.call("glBufferData", ELEMENT, 4, NAMES, STATIC_DRAW);
        // Unlike a null pointer, an offset of 0 is an address.
        expect(drawn(r, () => r.call("glDrawElements", 4, 3, UBYTE, 1))).toEqual(fromClient);

        r.call("glBufferData", ARRAY, 400, 0, STATIC_DRAW);
        r.call("glBufferSubData", ARRAY, 12, 48, r.floats(CORNERS));
        r.call("glBindBuffer", ARRAY, 0);
        expect(drawn(r, () => r.call("glDrawArrays", 4, 0, 3))).toEqual(fromClient);
        expect(r.error()).toBe(NO_ERROR);
    });

    test("belong to the vertex array object", () => {
        const r = makeRig();
        r.call("glVertexPointer", 3, FLOAT, 0, 0x4000);
        r.call("glEnableClientState", 0x8074);
        const array = r.generate("VertexArrays");
        expect(r.call("glIsVertexArray", array)).toBe(0);
        r.call("glBindVertexArray", array);
        expect(r.call("glIsVertexArray", array)).toBe(1);
        expect(r.integer(0x85B5)).toBe(array);
        expect(r.context().vertexArray).toMatchObject({ enabled: false, pointer: 0 });
        const elements = r.buffer(ELEMENT, [1]);
        r.call("glVertexPointer", 2, SHORT, 8, 0x5000);
        r.call("glBindVertexArray", 0);
        expect(r.context().vertexArray).toMatchObject({ enabled: true, pointer: 0x4000, size: 3 });
        expect(r.integer(0x8895)).toBe(0);
        r.call("glBindVertexArray", array);
        expect(r.context().vertexArray).toMatchObject({ enabled: false, pointer: 0x5000, size: 2 });
        expect(r.integer(0x8895)).toBe(elements);
        r.call("glBindVertexArray", 77);
        expect(r.error()).toBe(INVALID_OPERATION);
    });
});

describe("generic attributes", () => {
    const current = (r: Rig, index: number): number[] => {
        r.call("glGetVertexAttribfv", index, 0x8626, OUT);
        return r.readFloats(OUT, 4);
    };

    test("take their value in every type, with and without scaling", () => {
        const r = makeRig();
        expect(current(r, 3)).toEqual([0, 0, 0, 1]);
        r.call("glVertexAttrib2f", 3, bits(0.5), bits(-2));
        expect(current(r, 3)).toEqual([0.5, -2, 0, 1]);
        r.call("glVertexAttrib3d", 3, ...doubleWords(0.25, 4, 8));
        expect(current(r, 3)).toEqual([0.25, 4, 8, 1]);
        r.call("glVertexAttrib1s", 3, 0xFFFF_FFFE);
        expect(current(r, 3)).toEqual([-2, 0, 0, 1]);
        r.call("glVertexAttrib4Nub", 3, 255, 0, 51, 255);
        expect(current(r, 3)[0]).toBe(1);
        expect(current(r, 3)[2]).toBeCloseTo(0.2, 6);
        r.mem.set([1, 0x80, 0xFF, 2], DATA);
        r.call("glVertexAttrib4bv", 3, DATA);
        expect(current(r, 3)).toEqual([1, -128, -1, 2]);
        r.view.setUint16(DATA + 2, 65535, true);
        r.call("glVertexAttrib4Nusv", 3, DATA);
        expect(current(r, 3)[1]).toBe(1);
        for (let k = 0; k < 4; k++) r.view.setFloat64(DATA + k * 8, k + 0.5, true);
        r.call("glVertexAttrib4dv", 3, DATA);
        expect(current(r, 3)).toEqual([0.5, 1.5, 2.5, 3.5]);
        expect(r.context().objects.attributeClasses[3]).toBe(AttributeClass.FLOAT);
    });

    test("keep integers as integers", () => {
        const r = makeRig();
        const { objects } = r.context();
        r.call("glVertexAttribI2i", 5, -7, 9);
        r.call("glGetVertexAttribIiv", 5, 0x8626, OUT);
        expect(r.readInts(OUT, 4)).toEqual([-7, 9, 0, 1]);
        expect(objects.attributeClasses[5]).toBe(AttributeClass.INT);
        r.view.setUint32(DATA, 0xFFFFFFFF, true);
        r.call("glVertexAttribI1uiv", 5, DATA);
        expect(objects.attributeBits[20]).toBe(0xFFFFFFFF);
        expect(objects.attributeClasses[5]).toBe(AttributeClass.UINT);
        r.call("glVertexAttribI4i", 16, 0, 0, 0, 0);
        expect(r.error()).toBe(INVALID_VALUE);
    });

    test("remember pointer, format and buffer", () => {
        const r = makeRig();
        const name = r.buffer(ARRAY, [1]);
        r.call("glVertexAttribPointer", 2, 0x80E1, UBYTE, 1, 32, 20);
        r.call("glVertexAttribIPointer", 4, 2, USHORT, 32, 24);
        r.call("glEnableVertexAttribArray", 2);
        const parameter = (index: number, pname: number): number => { r.call("glGetVertexAttribiv", index, pname, OUT); return r.view.getInt32(OUT, true); };
        expect([0x8622, 0x8623, 0x8624, 0x8625, 0x886A, 0x889F, 0x88FD].map(pname => parameter(2, pname))).toEqual([1, 0x80E1, 32, UBYTE, 1, name, 0]);
        expect([0x8622, 0x8623, 0x8624, 0x8625, 0x886A, 0x889F, 0x88FD].map(pname => parameter(4, pname))).toEqual([0, 2, 32, USHORT, 0, name, 1]);
        r.call("glGetVertexAttribPointerv", 2, 0x8645, OUT);
        expect(r.view.getUint32(OUT, true)).toBe(20);
        r.call("glVertexAttribPointer", 2, 3, FLOAT, 0, 0, 0);
        expect([0x8623, 0x886A].map(pname => parameter(2, pname))).toEqual([3, 0]);
        r.call("glDisableVertexAttribArray", 2);
        expect(parameter(2, 0x8622)).toBe(0);
        expect(r.error()).toBe(NO_ERROR);
    });

    test.each<[number, string, readonly number[]]>([
        [INVALID_VALUE, "an index past the last", [16, 4, FLOAT, 0, 0, 0]],
        [INVALID_VALUE, "five components", [0, 5, FLOAT, 0, 0, 0]],
        [INVALID_ENUM, "an unknown type", [0, 4, 0x1234, 0, 0, 0]],
        [INVALID_OPERATION, "BGRA without scaling", [0, 0x80E1, UBYTE, 0, 0, 0]],
        [INVALID_VALUE, "a negative stride", [0, 4, FLOAT, 0, -4, 0]],
    ])("answer error %i to %s", (code, _what, args) => {
        const r = makeRig();
        r.call("glVertexAttribPointer", ...args);
        expect(r.error()).toBe(code);
    });
});

const VERTEX = `#version 150
in vec4 position; in vec2 st; in ivec2 bones;
uniform mat4 mvp; uniform mat2x3 skew; uniform vec4 offsets[3]; uniform vec4 last; uniform bool flip;
layout(std140) uniform Matrices { vec4 rows[4]; float scale; };
out vec2 uv;
void main() {
    uv = st * scale + (skew * st).xy;
    gl_Position = mvp * (flip ? position.wzyx : position) + offsets[bones.x] + last + rows[bones.y];
}`;
const FRAGMENT = `#version 150
in vec2 uv; uniform sampler2D diffuse; uniform sampler2D light; uniform int mode; uniform uint mask; uniform float gain = 1.5;
out vec4 colour;
void main() { colour = texture(diffuse, uv) * gain + texture(light, uv) * float(mode) + vec4(float(mask)); }`;

describe("programs", () => {
    test("link, and name what is active in them", () => {
        const r = makeRig();
        const name = r.program(VERTEX, FRAGMENT, program => {
            r.call("glBindAttribLocation", program, 7, r.writeText("st"));
            r.call("glBindFragDataLocation", program, 0, r.writeText("colour"));
        });
        expect(r.query("glGetProgramiv", name, 0x8B82)).toBe(1);
        expect(r.query("glGetProgramiv", name, 0x8B84)).toBe(0);
        expect(r.query("glGetProgramiv", name, 0x8B85)).toBe(2);
        expect(r.query("glGetProgramiv", name, 0x8B89)).toBe(3);
        expect(r.call("glGetAttribLocation", name, r.writeText("st"))).toBe(7);
        expect(r.call("glGetAttribLocation", name, r.writeText("nothing"))).toBe(NONE);
        expect(r.call("glGetFragDataLocation", name, r.writeText("colour"))).toBe(0);

        const uniforms = new Map<string, number[]>();
        for (let i = 0; i < r.query("glGetProgramiv", name, 0x8B86); i++) {
            r.call("glGetActiveUniform", name, i, 64, OUT, OUT + 4, OUT + 8, OUT + 16);
            uniforms.set(r.readText(OUT + 16)!, r.readInts(OUT, 3));
        }
        expect(uniforms.get("mvp")).toEqual([3, 1, 0x8B5C]);
        expect(uniforms.get("skew")).toEqual([4, 1, 0x8B65]);
        expect(uniforms.get("offsets[0]")).toEqual([10, 3, 0x8B52]);
        expect(uniforms.get("diffuse")).toEqual([7, 1, 0x8B5E]);
        expect(uniforms.get("flip")).toEqual([4, 1, 0x8B56]);
        expect(uniforms.get("rows[0]")).toEqual([7, 4, 0x8B52]);
        expect(r.query("glGetProgramiv", name, 0x8B87)).toBe("offsets[0]".length + 1);
        expect(r.location(name, "rows[0]")).toBe(-1);
        expect(r.location(name, "offsets[2]")).toBe(r.location(name, "offsets") + 2);
        expect(r.location(name, "offsets[3]")).toBe(-1);
        expect(r.error()).toBe(NO_ERROR);
    });

    test("describe their uniform blocks", () => {
        const r = makeRig();
        const name = r.program(VERTEX, FRAGMENT);
        const block = r.call("glGetUniformBlockIndex", name, r.writeText("Matrices"));
        expect(r.call("glGetUniformBlockIndex", name, r.writeText("None"))).toBe(NONE);
        const parameter = (pname: number): number => { r.call("glGetActiveUniformBlockiv", name, block, pname, OUT); return r.view.getInt32(OUT, true); };
        expect([0x8A3F, 0x8A40, 0x8A41, 0x8A42, 0x8A44, 0x8A46].map(parameter)).toEqual([0, 80, 9, 2, 1, 0]);
        r.call("glUniformBlockBinding", name, block, 5);
        expect(parameter(0x8A3F)).toBe(5);

        r.writeText("scale", 0x900);
        r.call("glGetUniformIndices", name, 2, r.ints([r.writeText("rows"), 0x900], NAMES), OUT);
        r.mem.copyWithin(DATA, OUT, OUT + 8);
        const offsets = (pname: number): number[] => { r.call("glGetActiveUniformsiv", name, 2, DATA, pname, OUT); return r.readInts(OUT, 2); };
        expect([0x8A37, 0x8A38, 0x8A3A, 0x8A3B, 0x8A3C].map(offsets)).toEqual([[0x8B52, FLOAT], [4, 1], [0, 0], [0, 64], [16, 0]]);
        expect(r.error()).toBe(NO_ERROR);
    });

    test("keep uniform values, converted and laid out", () => {
        const r = makeRig();
        const name = r.program(VERTEX, FRAGMENT);
        r.call("glUseProgram", name);
        const back = (uniform: string, count: number): number[] => { r.call("glGetUniformfv", name, r.location(name, uniform), OUT); return r.readFloats(OUT, count); };
        expect(back("gain", 1)).toEqual([1.5]);

        const matrix = Array.from({ length: 16 }, (_, i) => i + 1);
        r.call("glUniformMatrix4fv", r.location(name, "mvp"), 1, 0, r.floats(matrix));
        expect(back("mvp", 16)).toEqual(matrix);
        r.call("glUniformMatrix4fv", r.location(name, "mvp"), 1, 1, r.floats(matrix));
        expect(back("mvp", 16)).toEqual([1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15, 4, 8, 12, 16]);
        r.call("glUniformMatrix2x3fv", r.location(name, "skew"), 1, 1, r.floats([1, 2, 3, 4, 5, 6]));
        expect(back("skew", 6)).toEqual([1, 3, 5, 2, 4, 6]);

        // More elements than the array has left are ignored; an odd address is as good as any.
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].forEach((value, i) => r.view.setFloat32(DATA + 1 + i * 4, value, true));
        r.call("glUniform4fv", r.location(name, "offsets[1]"), 3, DATA + 1);
        expect(back("offsets[0]", 4)).toEqual([0, 0, 0, 0]);
        expect(back("offsets[2]", 4)).toEqual([5, 6, 7, 8]);
        // The next one in memory.
        expect(back("last", 4)).toEqual([0, 0, 0, 0]);

        for (const [setter, value, expected] of [["glUniform1f", bits(-0), 0], ["glUniform1f", bits(0.5), 1], ["glUniform1i", 0, 0], ["glUniform1ui", 4, 1]] as const) {
            r.call(setter, r.location(name, "flip"), value);
            expect([setter, ...back("flip", 1)]).toEqual([setter, expected]);
        }
        r.call("glUniform1i", r.location(name, "mode"), -3);
        r.call("glGetUniformiv", name, r.location(name, "mode"), OUT);
        expect(r.view.getInt32(OUT, true)).toBe(-3);
        r.call("glUniform1i", r.location(name, "light"), 6);
        r.call("glGetUniformiv", name, r.location(name, "light"), OUT);
        expect(r.view.getInt32(OUT, true)).toBe(6);
        r.call("glUniform1f", -1, bits(1));
        expect(r.error()).toBe(NO_ERROR);
    });

    test("say when a value changed, and only then", () => {
        const r = makeRig();
        const name = r.program(VERTEX, FRAGMENT);
        r.call("glUseProgram", name);
        const { executable } = r.context().objects.program!;
        const { version, bindingVersion } = executable!;
        const gain = r.location(name, "gain"), diffuse = r.location(name, "diffuse");
        r.call("glUniform1f", gain, bits(1.5));
        r.call("glUniform1i", diffuse, 0);
        expect([executable!.version, executable!.bindingVersion]).toEqual([version, bindingVersion]);
        r.call("glUniform1f", gain, bits(2));
        r.call("glUniform1i", diffuse, 3);
        expect([executable!.version, executable!.bindingVersion]).toEqual([version + 1, bindingVersion + 1]);
    });

    test.each<[number, string, (r: Rig, name: number) => unknown]>([
        [INVALID_OPERATION, "a value of the wrong size", (r, name) => r.call("glUniform2f", r.location(name, "gain"), 0, 0)],
        [INVALID_OPERATION, "a value of the wrong type", (r, name) => r.call("glUniform1i", r.location(name, "gain"), 1)],
        [INVALID_OPERATION, "a float for a sampler", (r, name) => r.call("glUniform1f", r.location(name, "diffuse"), 0)],
        [INVALID_VALUE, "a texture unit past the last", (r, name) => r.call("glUniform1i", r.location(name, "diffuse"), 32)],
        [INVALID_OPERATION, "an array for a single value", (r, name) => r.call("glUniform1fv", r.location(name, "gain"), 2, DATA)],
        [INVALID_OPERATION, "a location nobody has", r => r.call("glUniform1f", 500, 0)],
        [INVALID_OPERATION, "a uniform without a program", (r, name) => { const at = r.location(name, "gain"); r.call("glUseProgram", 0); r.call("glUniform1f", at, 0); }],
        [INVALID_OPERATION, "a shader where a program belongs", (r, name) => {
            r.call("glGetAttachedShaders", name, 1, 0, OUT);
            r.call("glLinkProgram", r.view.getUint32(OUT, true));
        }],
        [INVALID_VALUE, "a name nobody has", r => r.call("glLinkProgram", 999)],
        [INVALID_ENUM, "an unknown kind of shader", r => r.call("glCreateShader", 0x1234)],
        [INVALID_OPERATION, "a program that is not linked", r => r.call("glUseProgram", r.call("glCreateProgram"))],
    ])("answer error %i to %s", (code, _what, body) => {
        const r = makeRig();
        const name = r.program(VERTEX, FRAGMENT);
        r.call("glUseProgram", name);
        body(r, name);
        expect(r.error()).toBe(code);
    });

    test("report what is wrong with a shader, cut to the size of the buffer", () => {
        const r = makeRig();
        const name = r.shader(FRAGMENT_SHADER, "void main() { gl_FragColor = missing; }");
        expect(r.query("glGetShaderiv", name, 0x8B81)).toBe(0);
        const length = r.query("glGetShaderiv", name, 0x8B84);
        r.call("glGetShaderInfoLog", name, 200, OUT, OUT + 4);
        expect(r.readText(OUT + 4)).toContain("missing");
        expect(r.view.getInt32(OUT, true)).toBe(length - 1);
        r.call("glGetShaderInfoLog", name, 6, OUT, OUT + 4);
        expect([r.view.getInt32(OUT, true), r.readText(OUT + 4)!.length]).toEqual([5, 5]);
        r.call("glGetShaderSource", name, 200, 0, OUT);
        expect(r.readText(OUT)).toBe("void main() { gl_FragColor = missing; }");
    });

    test("stay in use when a later link fails, and take new values with a later one that works", () => {
        const r = makeRig();
        const name = r.program(VERTEX, FRAGMENT);
        r.call("glUseProgram", name);
        r.call("glGetAttachedShaders", name, 2, 0, OUT);
        const fragment = r.view.getUint32(OUT + 4, true);
        const before = r.context().objects.program!.executable!;
        const source = (text: string): void => {
            r.writeText(text, 0x6000);
            r.call("glShaderSource", fragment, 1, r.ints([0x6000], NAMES), 0);
            r.call("glCompileShader", fragment);
            r.call("glLinkProgram", name);
        };
        // One that does not compile, and one that does not fit the vertex shader.
        for (const text of ["void main() { broken }", FRAGMENT.replace("in vec2 uv", "in vec3 uv").replaceAll("uv)", "uv.xy)")]) {
            source(text);
            expect(r.query("glGetProgramiv", name, 0x8B82)).toBe(0);
            expect(r.query("glGetProgramiv", name, 0x8B84)).toBeGreaterThan(1);
            expect(r.context().objects.program!.executable).toBe(before);
        }
        expect(r.query("glGetShaderiv", fragment, 0x8B81)).toBe(1);
        r.call("glUniform1f", before.byName.get("gain")!.location, bits(3));
        expect(r.error()).toBe(NO_ERROR);
        source(FRAGMENT);
        const after = r.context().objects.program!.executable!;
        expect(after.id).not.toBe(before.id);
        r.call("glGetUniformfv", name, r.location(name, "gain"), OUT);
        expect(r.readFloats(OUT, 1)).toEqual([1.5]);
    });

    test("and their shaders live until nobody uses them", () => {
        const r = makeRig();
        const name = r.program(VERTEX, FRAGMENT);
        r.call("glGetAttachedShaders", name, 2, 0, OUT);
        const [vertex, fragment] = r.readInts(OUT, 2);
        r.call("glUseProgram", name);
        r.call("glDeleteShader", vertex);
        r.call("glDeleteProgram", name);
        expect([name, vertex].map(object => r.query(object === name ? "glGetProgramiv" : "glGetShaderiv", object, 0x8B80))).toEqual([1, 1]);
        r.call("glUseProgram", 0);
        expect([r.call("glIsProgram", name), r.call("glIsShader", vertex), r.call("glIsShader", fragment)]).toEqual([0, 0, 1]);
        r.call("glDeleteShader", fragment);
        expect(r.call("glIsShader", fragment)).toBe(0);
        expect(r.error()).toBe(NO_ERROR);
    });
});

test("a display list records uniforms and attribute values, and runs the object calls at once", () => {
    const r = makeRig();
    const name = r.program(VERTEX, FRAGMENT);
    const gain = r.location(name, "gain");
    r.call("glNewList", 1, 0x1300);
    r.call("glUseProgram", name);
    r.call("glUniform1f", gain, bits(4));
    r.call("glVertexAttrib2fv", 3, r.floats([5, 6]));
    const buffer = r.buffer(ARRAY, [1, 2]);
    r.call("glEndList");
    r.floats([0, 0]);
    const { objects } = r.context();
    expect(objects.program).toBeNull();
    expect(objects.buffers.get(buffer)!.size).toBe(8);
    r.call("glCallList", 1);
    expect(objects.program!.name).toBe(name);
    r.call("glGetUniformfv", name, gain, OUT);
    expect(r.readFloats(OUT, 1)).toEqual([4]);
    expect([...objects.attributeFloats.subarray(12, 16)]).toEqual([5, 6, 0, 1]);
});

describe("a saved state", () => {
    const throughCodec = (value: SaveValue): SaveValue => decodeValue(encodeValue(value));
    const participant = (r: Rig): Participant => {
        const off = r.gl.registerSavestate();
        cleanups.push(off);
        return savestateParticipants.all().find(({ id }) => id === "opengl32")!;
    };
    /** A second rig that starts from the saved first one, guest memory included. */
    const resume = (r: Rig): Rig => {
        const graph = newObjectGraph();
        const saved = throughCodec(participant(r).capture(graph as never));
        cleanups.pop()!();
        const resumed = makeRig();
        resumed.mem.set(r.mem);
        void participant(resumed).restore(saved, restoreObjectGraph([], graph.blobs));
        return resumed;
    };

    test("goes on with the same buffers, arrays, programs and values", () => {
        const r = makeRig();
        const name = r.program(VERTEX, FRAGMENT, program => r.call("glBindAttribLocation", program, 7, r.writeText("st")));
        r.call("glUseProgram", name);
        r.call("glUniform4fv", r.location(name, "offsets"), 3, r.floats([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]));
        r.call("glUniform1i", r.location(name, "light"), 9);
        r.call("glUniformBlockBinding", name, 0, 4);
        r.call("glGetAttachedShaders", name, 2, 0, OUT);
        // Text that was given but not compiled, and a shader that only the program still holds.
        const [vertex, fragment] = r.readInts(OUT, 2);
        r.call("glShaderSource", fragment, 1, r.ints([r.writeText("later")], NAMES), 0);
        r.call("glDeleteShader", vertex);
        const array = r.generate("VertexArrays"), reserved = r.generate("Buffers"), fence = r.call("glFenceSync", 0x9117, 0);
        r.call("glBindVertexArray", array);
        const buffer = r.buffer(ARRAY, [1, 2, 3, 4]);
        r.call("glVertexAttribPointer", 2, 0x80E1, UBYTE, 1, 32, 20);
        r.call("glVertexPointer", 3, FLOAT, 0, 4);
        r.call("glVertexAttribI2i", 5, -7, 9);
        r.call("glBindBufferRange", UNIFORM, 2, buffer, 0, 16);
        r.call("glBindVertexArray", 0);
        // Deleted, but the vertex array keeps it.
        r.call("glDeleteBuffers", 1, r.ints([buffer], NAMES));

        const now = resume(r);
        const { objects } = now.context();
        const value = (uniform: string, count: number): number[] => { now.call("glGetUniformfv", name, now.location(name, uniform), OUT); return now.readFloats(OUT, count); };
        expect(objects.program!.name).toBe(name);
        expect(now.query("glGetProgramiv", name, 0x8B82)).toBe(1);
        expect(now.call("glGetAttribLocation", name, now.writeText("st"))).toBe(7);
        expect(value("offsets[2]", 4)).toEqual([9, 10, 11, 12]);
        expect(value("gain", 1)).toEqual([1.5]);
        expect(value("light", 1)).toEqual([9]);
        expect([...objects.program!.executable!.blockBindings]).toEqual([4]);
        expect(now.query("glGetShaderiv", vertex, 0x8B80)).toBe(1);
        now.call("glGetShaderSource", fragment, 64, 0, OUT);
        expect(now.readText(OUT)).toBe("later");
        now.call("glLinkProgram", name);
        expect(now.query("glGetProgramiv", name, 0x8B82)).toBe(1);

        expect(now.call("glIsBuffer", buffer)).toBe(0);
        expect(now.generate("Buffers")).not.toBe(reserved);
        expect(now.call("glIsSync", fence)).toBe(1);
        expect(now.call("glFenceSync", 0x9117, 0)).not.toBe(fence);
        now.call("glBindVertexArray", array);
        const held = objects.vertexArray.buffers[2]!;
        expect(now.readFloats(held.address, 4)).toEqual([1, 2, 3, 4]);
        expect(now.context().vertexArray.buffer).toBe(held);
        expect(objects.vertexArray).toMatchObject({ bgra: 4, normalized: 4, enabled: 0 });
        expect([...objects.attributeBits.subarray(20, 22)]).toEqual([-7 >>> 0, 9]);
        expect(objects.attributeClasses[5]).toBe(AttributeClass.INT);
        expect(now.freed).toEqual([]);
        const { address } = held;
        now.call("glDeleteVertexArrays", 1, now.ints([array], NAMES));
        expect(now.freed).toEqual([address]);
    });

    test("of a state saved again is the same", () => {
        const r = makeRig();
        r.call("glUseProgram", r.program(VERTEX, FRAGMENT));
        r.buffer(ARRAY, [1, 2]);
        const save = (rig: Rig): string => {
            const { json, blobs } = encodeValue(participant(rig).capture(newObjectGraph() as never));
            cleanups.pop()!();
            return JSON.stringify([json, blobs.map(blob => [...blob])]);
        };
        const now = resume(r);
        cleanups.pop()!();
        expect(save(now)).toBe(save(r));
    });

    test("has a policy for every field of the objects", () => {
        const r = makeRig();
        r.program(VERTEX, FRAGMENT);
        r.buffer(ARRAY, [1]);
        const { objects } = r.context();
        const keys = (value: object): string[] => Object.keys(value).sort();
        expect(keys(objects)).toEqual(keys(GL_OBJECTS_FIELDS));
        expect(keys([...objects.buffers][0])).toEqual(keys(GL_BUFFER_FIELDS));
        expect(keys(objects.vertexArray)).toEqual(keys(GL_VERTEX_ARRAY_FIELDS));
        for (const object of objects.shaders) {
            expect(keys(object)).toEqual(keys(object.kind === "shader" ? GL_SHADER_FIELDS : GL_PROGRAM_FIELDS));
            if (object.kind === "program") expect(keys(object.executable!)).toEqual(keys(GL_EXECUTABLE_FIELDS));
        }
    });
});
