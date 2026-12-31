import { expect, test } from "bun:test";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import type { FastPathImplementation } from "../../src/worker/core/thunking/thunk-dispatcher";
import { registerFastDraws } from "../../src/worker/modules/opengl32/fast-draw";
import { openGLRig } from "./helpers/opengl-rig";
import { PacketReader } from "./helpers/program-draws";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const TRIANGLES = 4, FLOAT = 0x1406, SHORT = 0x1403, ARRAY = 0x8892, DATA = 0x4000, INDICES = 0x5000, LISTS = 0x5800, STACK = 0x8000;

function setup() {
    const r = openGLRig(openglIcdModule.functions.map(({ name }) => name)), fast = new Map<string, { module: string; run: FastPathImplementation }>();
    r.makeCurrent(r.call("wglCreateContext", 0xdc));
    for (let i = 0; i < 90; i++) r.view.setFloat32(DATA + i * 4, i / 8 - 3, true);
    [0, 1, 2, 5, 4, 3].forEach((value, i) => r.view.setUint16(INDICES + i * 2, value, true));
    [0, 3, 3, 6].forEach((value, i) => r.view.setInt32(LISTS + i * 4, value, true));
    [INDICES, INDICES + 6].forEach((value, i) => r.view.setInt32(LISTS + 16 + i * 4, value, true));
    r.call("glEnableClientState", 0x8074);
    r.call("glVertexPointer", 3, FLOAT, 0, DATA);
    r.call("glNewList", 3, 0x1300);
    r.call("glDrawArrays", TRIANGLES, 0, 3);
    r.call("glEndList");
    registerFastDraws({ registerFastPath: (module, name, run) => { fast.set(name, { module, run }); } }, r.gl.exports, r.context());
    const memory = new Uint32Array(r.mem.buffer);
    const short = (name: string, ...args: number[]): unknown => {
        [0x401000, ...args].forEach((value, i) => r.view.setUint32(STACK + i * 4, value >>> 0, true));
        return fast.get(name)!.run(STACK, r.view, r.mem, memory, null);
    };
    return { ...r, fast, short };
}

const DRAWS: readonly (readonly [string, ...number[]])[] = [
    ["glDrawElements", TRIANGLES, 6, SHORT, INDICES], ["glDrawArrays", TRIANGLES, 3, 6], ["glDrawRangeElements", TRIANGLES, 0, 5, 6, SHORT, INDICES],
    ["glDrawElementsBaseVertex", TRIANGLES, 6, SHORT, INDICES, 4], ["glDrawRangeElementsBaseVertex", TRIANGLES, 0, 5, 3, SHORT, INDICES, 7],
    ["glMultiDrawArrays", TRIANGLES, LISTS, LISTS + 8, 2], ["glMultiDrawElements", TRIANGLES, LISTS + 8, SHORT, LISTS + 16, 1], ["glCallList", 3], ["glUnlockArraysEXT"],
];
const WRONG: typeof DRAWS = [["glDrawElements", TRIANGLES, 3, 0x1234, INDICES], ["glDrawRangeElements", TRIANGLES, 5, 0, 3, SHORT, INDICES], ["glMultiDrawArrays", TRIANGLES, LISTS, LISTS, -1]];

function frame(calls: typeof DRAWS, isShort: boolean) {
    const r = setup(), { commands, vertArena } = r.context(), errors: number[] = [], reader = new PacketReader();
    for (const [name, ...args] of calls) {
        expect([name, isShort ? r.short(name, ...args) : r.call(name, ...args)]).toEqual([name, 0]);
        errors.push(r.call("glGetError"));
    }
    return { count: commands.count, vertices: [...vertArena.data.subarray(0, vertArena.used)], draws: reader.take(r.context()), errors };
}

test("a draw on the short way is the draw of the export table", () => {
    const direct = frame(DRAWS, false);
    expect([direct.count > 0, direct.vertices.length > 0, direct.errors.some(Boolean)]).toEqual([true, true, false]);
    expect(frame(DRAWS, true)).toEqual(direct);
});

test("and reports its errors", () => {
    const direct = frame(WRONG, false);
    expect(direct.errors).toEqual([0x500, 0x501, 0x501]);
    expect(frame(WRONG, true)).toEqual(direct);
});

test("the module of a function is the one that its stub belongs to", () => {
    const { fast } = setup();
    expect([fast.get("glDrawElements")!.module, fast.get("glDrawElementsBaseVertex")!.module]).toEqual(["opengl32", "openglicd"]);
    expect([...fast.keys()].sort()).toEqual(DRAWS.map(([name]) => name).sort());
});

test("arguments beyond the memory go the ordinary way, and an exception does not start the draw again", () => {
    const { fast, view, mem, context } = setup();
    expect(fast.get("glDrawElements")!.run(mem.length - 8, view, mem, null as never, null)).toBeNull();
    let runs = 0;
    const calls: FastPathImplementation[] = [];
    registerFastDraws({ registerFastPath: (_module, _name, run) => { calls.push(run); } }, { glDrawArrays: () => { runs++; throw new Error("test"); } }, context());
    expect([calls.length, calls[0](STACK, view, mem, null as never, null), runs]).toEqual([1, 0, 1]);
});

test("a draw takes the ordinary way as long as pixels are on their way into a buffer", () => {
    const r = setup(), { landing, buffers } = r.context().objects;
    r.call("glBindBuffer", ARRAY, 1);
    r.call("glBufferData", ARRAY, 360, DATA, 0x88E4);
    r.call("glVertexPointer", 3, FLOAT, 0, 0);
    const buffer = buffers.get(1)!, before = r.context().commands.count;
    landing.set(buffer, Promise.resolve(0));
    expect(r.short("glDrawArrays", TRIANGLES, 0, 3)).toBeNull();
    expect(r.context().commands.count).toBe(before);
    landing.delete(buffer);
    expect(r.short("glDrawArrays", TRIANGLES, 0, 3)).toBe(0);
    expect(r.context().commands.count).toBe(before + 1);
});
