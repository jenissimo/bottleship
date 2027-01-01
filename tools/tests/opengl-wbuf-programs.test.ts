import { expect, test } from "bun:test";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import type { WriteBufHandler } from "../../src/worker/core/thunking/thunk-dispatcher";
import { registerWriteBufferGLStateFunctions } from "../../src/worker/modules/opengl32/wbuf-state";
import { openGLRig } from "./helpers/opengl-rig";
import { PacketReader } from "./helpers/program-draws";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const VERTEX = 0x8620, FRAGMENT = 0x8804, FLOAT = 0x1406, ARRAY = 0x8892, TEXT = 0x2000, DATA = 0x4000, SOURCE = 0x6000, ENTRY = 0x8000;
const MOVE = `!!ARBvp1.0 PARAM m[4] = { state.matrix.mvp }; TEMP t; ADD t, vertex.position, program.env[3]; ADD t, t, program.local[2];
    ADD t, t, vertex.attrib[9]; DP4 result.position.x, t, m[0]; DP4 result.position.y, t, m[1]; DP4 result.position.z, t, m[2]; DP4 result.position.w, t, m[3]; END`;

function compatibleContext() {
    const r = openGLRig(openglIcdModule.functions.map(({ name }) => name));
    r.makeCurrent(r.call("wglCreateContext", 0xdc));
    // Version 3.2, compatible.
    [0x2091, 3, 0x2092, 2, 0x9126, 2, 0].forEach((value, i) => r.view.setInt32(SOURCE + i * 4, value, true));
    expect(r.makeCurrent(r.call("wglCreateContextAttribsARB", 0xdc, 0, SOURCE))).toBe(1);
    for (const [name, text] of [[7, MOVE], [8, "!!ARBvp1.0 MOV result.position, vertex.position; END"]] as const) {
        r.call("glBindProgramARB", VERTEX, name);
        r.writeText(text, TEXT);
        r.call("glProgramStringARB", VERTEX, 0x8875, text.length, TEXT);
    }
    r.call("glEnable", VERTEX);
    for (let i = 0; i < 200; i++) r.view.setFloat32(DATA + i * 4, i / 4, true);
    r.call("glBindBuffer", ARRAY, 1);
    r.call("glBufferData", ARRAY, 800, DATA, 0x88E4);
    r.call("glBindBuffer", ARRAY, 0);
    r.call("glEnableClientState", 0x8074);
    const handlers = new Map<string, { module: string; handler: WriteBufHandler; values: number }>();
    const add = (module: string, name: string, values: number, handler: WriteBufHandler) => { handlers.set(name, { module, handler, values }); };
    registerWriteBufferGLStateFunctions({
        registerWriteBufferFunction: (module: string, name: string, _count: number, handler: WriteBufHandler) => add(module, name, 0, handler),
        registerStructCaptureWriteBufferFunction: (module: string, name: string, _count: number, _pointer: number, values: number, handler: WriteBufHandler) => add(module, name, values, handler),
    }, r.gl.exports);
    return { ...r, handlers, reader: new PacketReader() };
}

const bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];
const vector = (...values: number[]): number[] => values.map(bits);
const matrix = (scale: number): number[] => vector(scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, scale, 0, 1, 2, 3, 1);

/** Name, arguments without the pointer, and the values behind it. */
const CALLS: readonly (readonly [string, readonly number[], (readonly number[])?])[] = [
    ["glBindProgramARB", [VERTEX, 7]], ["glLoadMatrixf", [], matrix(2)], ["glMultMatrixf", [], matrix(3)],
    ["glProgramEnvParameter4fvARB", [VERTEX, 3], vector(1, 2, 3, 0)], ["glProgramLocalParameter4fvARB", [VERTEX, 2], vector(-1, 5, 7, 0)],
    ["glBindBuffer", [ARRAY, 1]], ["glVertexPointer", [3, FLOAT, 20, 0]], ["glVertexAttribPointer", [9, 2, FLOAT, 0xABCDEF00, 20, 12]], ["glEnableVertexAttribArray", [9]],
    ["glDrawArrays", [4, 1, 6]],
    ["glProgramEnvParameter4fvARB", [VERTEX, 3], [0x7FC00001, 0x80000000, 1, 0]], ["glDisableVertexAttribArray", [9]], ["glDrawArrays", [4, 0, 3]],
        ["glBindProgramARB", [VERTEX, 8]], ["glBindProgramARB", [FRAGMENT, 9]], ["glDrawArrays", [4, 2, 3]],
];
const ERRORS: typeof CALLS = [
    ["glBindProgramARB", [0x1234, 1]], ["glBindProgramARB", [FRAGMENT, 7]], ["glProgramEnvParameter4fvARB", [0x1234, 0], vector(1, 1, 1, 1)],
    ["glProgramLocalParameter4fvARB", [VERTEX, 0xFFFFFFFF], vector(1, 1, 1, 1)], ["glEnableVertexAttribArray", [4096]], ["glVertexAttribPointer", [99, 4, FLOAT, 0, 0, 0]],
    ["glBindBuffer", [0x1234, 1]],
];

function run(buffered: boolean, calls: typeof CALLS, list = 0) {
    const r = compatibleContext(), words = new Uint32Array(r.mem.buffer), draws: unknown[] = [], errors: number[] = [];
    // Word 0 of a pipeline is the number of its program, which counts on from one context to the next.
    const take = (): void => { for (const draw of r.reader.take(r.context())) draws.push({ ...draw, key: draw.key.slice(1) }); };
    if (list) r.call("glNewList", 1, list);
    for (const [name, args, values] of calls) {
        const entry = buffered ? r.handlers.get(name) : undefined;
        words.fill(0xDEADBEEF, SOURCE >> 2, (SOURCE >> 2) + 16);
        if (entry) {
            expect([name, entry.values]).toEqual([name, values?.length ?? 0]);
            words.set([...args, ...values ? [SOURCE, ...values] : []], ENTRY >> 2);
            entry.handler(r.mem, words, ENTRY);
            words.fill(0xDEADBEEF, ENTRY >> 2, (ENTRY >> 2) + 24);
        } else {
            if (values) words.set(values, SOURCE >> 2);
            r.call(name, ...args, ...values ? [SOURCE] : []);
        }
        if (name.startsWith("glDraw") && !list) take();
        errors.push(r.call("glGetError"));
    }
    if (list) {
        r.call("glEndList");
        r.call("glCallList", 1);
        take();
    }
    const { objects: { assembly: { vertex, fragment }, vertexArray }, fogColor, textureUnits, textureGeneration } = r.context();
    return { draws, errors, programs: [vertex, fragment].map(({ program, environment }) => [program.name, [...environment.words], [...program.locals.words]]), enabled: vertexArray.enabled, fogColor, textureUnits, textureGeneration };
}

test("the functions of the driver are buffered under its module, those of opengl32 under theirs", () => {
    const { handlers } = compatibleContext();
    for (const name of ["glBindBuffer", "glBindProgramARB", "glVertexAttribPointer", "glProgramEnvParameter4fvARB", "glProgramLocalParameter4fvARB"]) expect([name, handlers.get(name)?.module]).toEqual([name, "openglicd"]);
    for (const name of ["glLoadMatrixf", "glMultMatrixf", "glEnable"]) expect([name, handlers.get(name)?.module]).toEqual([name, "opengl32"]);
});

test("buffered calls draw and leave what trapped ones do, also when the guest has reused its vector", () => {
    const direct = run(false, CALLS);
    expect([direct.draws.length, direct.errors.filter(error => error)]).toEqual([3, []]);
    expect(run(true, CALLS)).toEqual(direct);
});

test("and in a display list", () => {
    for (const mode of [0x1300, 0x1301]) {
        const direct = run(false, CALLS, mode);
        expect(direct.draws.length).toBeGreaterThan(2);
        expect(run(true, CALLS, mode)).toEqual(direct);
    }
});

test("and report the same errors", () => {
    const direct = run(false, ERRORS);
    expect(direct.errors.every(error => error !== 0)).toBe(true);
    expect(run(true, ERRORS)).toEqual(direct);
});

test("a draw waits for pixels on their way into a buffer that it could read", async () => {
    for (const target of [ARRAY, 0x8893]) {
        const r = compatibleContext(), { landing, buffers } = r.context().objects;
        r.call("glBindProgramARB", VERTEX, 8);
        r.call("glVertexPointer", 3, FLOAT, 0, DATA);
        r.call("glBindBuffer", target, 1);
        const buffer = buffers.get(1)!;
        let land = (_: number): void => {};
        landing.set(buffer, new Promise<number>(resolve => { land = resolve; }).then(value => { landing.delete(buffer); return value; }));
        r.reader.take(r.context());
        const waits = r.gl.exports.glDrawArrays!(null as never, r.mem, [4, 0, 3]);
        expect([typeof waits, r.reader.take(r.context()).length]).toEqual(["object", 0]);
        land(0);
        await waits;
        expect(r.reader.take(r.context()).length).toBe(1);
    }
});
