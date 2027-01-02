import { expect, test } from "bun:test";
import { type OpenGLContext, CI_VERT_OFFSET, CI_VERT_COUNT, CMD_I32, CI_FLAGS, CI_MODE, CI_POLYGON_MODE, DF_CULL, VERT_FLOATS as V } from "../../src/worker/modules/opengl32/context";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

function bits(n: number): number { return new Uint32Array(new Float32Array([n]).buffer)[0]; }

function rig() {
    const r = openGLRig();
    r.call("glViewport", 0, 0, 200, 100);
    return r;
}

function drawnVertices({ commands, vertArena }: OpenGLContext): number[] {
    const i = (commands.count - 1) * CMD_I32;
    const start = commands.i32[i + CI_VERT_OFFSET], count = commands.i32[i + CI_VERT_COUNT];
    return [...vertArena.data.subarray(start, start + count * V)];
}

function draw(r: ReturnType<typeof rig>, mode: number, ...vertices: number[][]): number[][] {
    r.call("glBegin", mode);
    for (const [x, y, z = 0, w = 1] of vertices) r.call("glVertex4f", bits(x), bits(y), bits(z), bits(w));
    r.call("glEnd");
    const a = drawnVertices(r.context());
    return Array.from({ length: a.length / V }, (_, i) => a.slice(i * V, (i + 1) * V));
}

test("wide points keep their pixel diameter after division by W and have no polygon state", () => {
    const r = rig();
    r.call("glPointSize", bits(12));
    r.call("glEnable", 0x0B44);
    r.call("glCullFace", 0x0408);
    r.call("glPolygonMode", 0x0408, 0x1B01);
    const v = draw(r, 0, [0, 0, 0.5, 2], [1.01, 0]);
    expect(v.length).toBe(6);
    for (const [x,y,z,w] of v) {
        expect(Math.abs(x / w * 100)).toBeCloseTo(6);
        expect(Math.abs(y / w * 50)).toBeCloseTo(6);
        expect([z,w]).toEqual([0.5,2]);
    }
    const { commands } = r.context();
    const a = commands.i32.subarray((commands.count - 1) * CMD_I32);
    expect([a[CI_MODE], a[CI_FLAGS] & DF_CULL, a[CI_POLYGON_MODE]]).toEqual([4, 0, 0x1B02]);
});

test("smooth points have round outlines", () => {
    const r = rig();
    r.call("glEnable", 0x0B10);
    r.call("glPointSize", bits(10));
    const v = draw(r, 0, [0, 0]);
    expect(v.length).toBeGreaterThan(6);
    for (const [x, y] of v) expect(Math.hypot(x * 100, y * 50)).toBeCloseTo(5);
});

test("line pairs stop at a dangling vertex, strips join neighbours, loops close", () => {
    for (const [mode, segments] of [[1,1], [3,2], [2,3]]) {
        const r = rig();
        r.call("glLineWidth", bits(4));
        const v = draw(r, mode, [-0.5, 0], [1, 0, 0, 2], [0.5, 0.5]);
        expect(v.length).toBe(6 * segments);
        for (const [x, y, , w] of v.slice(0, 6)) {
            expect(Math.abs(y / w * 50)).toBeCloseTo(2);
            expect(Math.abs(x / w)).toBeCloseTo(0.5);
        }
    }
});

test("invalid sizes keep the current value and one-pixel paths stay native", () => {
    for (const [name, mode] of [["glPointSize", 0], ["glLineWidth", 1]] as const) {
        const r = rig();
        r.call(name, bits(-1));
        expect(r.call("glGetError")).toBe(0x501);
        expect(draw(r, mode, [0, 0], [1, 0]).length).toBe(2);
        expect(r.context().commands.i32[(r.context().commands.count - 1) * CMD_I32 + CI_MODE]).toBe(mode);
    }
});

test("array draws expand smooth slanted lines in window coordinates", () => {
    const r = rig();
    r.call("glLineWidth", bits(8));
    r.call("glEnable", 0x0B20);
    new Float32Array(r.mem.buffer, 0x4000, 4).set([0, 0, 0.3, 0.8]);
    r.call("glVertexPointer", 2, 0x1406, 0, 0x4000);
    r.call("glEnableClientState", 0x8074);
    r.call("glDrawArrays", 1, 0, 2);
    const v = drawnVertices(r.context());
    expect(v.length).toBe(6 * V);
    expect(v[0] * 100).toBeCloseTo(-3.2);
    expect(v[1] * 50).toBeCloseTo(2.4);
});

test("advertised widths agree with the limit and the stored size is not clamped", () => {
    const r = rig();
    for (const range of [0x0B12, 0x0B22, 0x846D, 0x846E]) {
        r.call("glGetFloatv", range, 0x4000);
        expect([...new Float32Array(r.mem.buffer, 0x4000, 2)]).toEqual([1, 64]);
    }
    r.call("glPointSize", bits(80));
    r.call("glPointSize", bits(0));
    expect(r.call("glGetError")).toBe(0x501);
    const v = draw(r, 0, [0, 0]);
    expect(Math.abs(v[0][0] * 100)).toBeCloseTo(32);
    expect(r.context().pointSize).toBe(80);
});
