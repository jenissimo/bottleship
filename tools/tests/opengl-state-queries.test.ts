import { describe, expect, spyOn, test } from "bun:test";
import { Logger } from "../../src/worker/core/logger";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const OUT = 0x300, UNTOUCHED = 0xCC;
const LARGEST = 2147483647, SMALLEST = -2147483648;
const bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];
const floats = (...values: number[]): number[] => values.map(bits);

const READERS = {
    glGetIntegerv: [4, (view: DataView, at: number) => view.getInt32(at, true)],
    glGetInteger64v: [8, (view: DataView, at: number) => Number(view.getBigInt64(at, true))],
    glGetFloatv: [4, (view: DataView, at: number) => view.getFloat32(at, true)],
    glGetDoublev: [8, (view: DataView, at: number) => view.getFloat64(at, true)],
    glGetBooleanv: [1, (view: DataView, at: number) => view.getUint8(at)],
} as const;

function makeRig() {
    const r = openGLRig();
    /** What the call writes; `count` values and not a byte more. */
    const get = (name: keyof typeof READERS, pname: number, count = 1): number[] => {
        const [size, read] = READERS[name];
        r.mem.fill(UNTOUCHED, OUT, OUT + (count + 1) * size);
        r.call(name, pname, OUT);
        expect([...r.mem.subarray(OUT + count * size, OUT + (count + 1) * size)]).toEqual(Array(size).fill(UNTOUCHED));
        return Array.from({ length: count }, (_, i) => read(r.view, OUT + i * size));
    };
    const integers = (pname: number, count = 1) => get("glGetIntegerv", pname, count);
    return { ...r, get, integers };
}

describe("an integer query of float state", () => {
    test("makes 1.0 of a colour, a normal or a depth the largest integer", () => {
        const r = makeRig(), half = Math.round(LARGEST / 2);
        r.call("glClearColor", ...floats(1, 0.5, 0, -1));
        expect(r.integers(0x0C22, 4)).toEqual([LARGEST, half, 0, -LARGEST]);
        r.call("glColor4f", ...floats(0, 1, 0.5, 1));
        expect(r.integers(0x0B00, 4)).toEqual([0, LARGEST, half, LARGEST]);
        r.call("glNormal3f", ...floats(0, -1, 1));
        expect(r.integers(0x0B02, 3)).toEqual([0, -LARGEST, LARGEST]);
        Object.assign(r.context(), { depthRangeNear: 0.5, depthRangeFar: 1, clearDepth: 0.5 });
        expect(r.integers(0x0B70, 2)).toEqual([half, LARGEST]);
        expect(r.integers(0x0B73)).toEqual([half]);
        r.call("glAlphaFunc", 0x0204, bits(1));
        expect(r.integers(0x0BC2)).toEqual([LARGEST]);
        expect(r.integers(0x0B66, 4)).toEqual([0, 0, 0, 0]);
        expect(r.get("glGetInteger64v", 0x0C22, 4)).toEqual([LARGEST, half, 0, -LARGEST]);
    });

    test("rounds everything else", () => {
        const r = makeRig();
        for (const [width, rounded] of [[1.4, 1], [2.5, 3], [7.75, 8]]) {
            r.call("glLineWidth", bits(width));
            expect([r.integers(0x0B21), r.get("glGetInteger64v", 0x0B21)]).toEqual([[rounded], [rounded]]);
        }
        r.call("glPointSize", bits(3.6));
        expect(r.integers(0x0B11)).toEqual([4]);
        r.call("glPolygonOffset", ...floats(-1.75, 2));
        expect([r.integers(0x8038), r.integers(0x2A00)]).toEqual([[-2], [2]]);
        r.call("glTranslatef", ...floats(10.6, -3.2, 0));
        expect(r.integers(0x0BA6, 16)).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 11, -3, 0, 1]);
        expect(r.integers(0x84E3, 16)).toEqual([1, 0, 0, 11, 0, 1, 0, -3, 0, 0, 1, 0, 0, 0, 0, 1]);
    });

    test("gives the nearest integer there is for a value beyond them", () => {
        const r = makeRig();
        r.call("glTranslatef", ...floats(1e20, -1e20, 0));
        expect(r.integers(0x0BA6, 16).slice(12, 14)).toEqual([LARGEST, SMALLEST]);
    });
});

describe("a boolean query", () => {
    test("is false for zero only, value by value", () => {
        const r = makeRig(), booleans = (pname: number, count = 1) => r.get("glGetBooleanv", pname, count);
        r.call("glClearColor", ...floats(0.001, 0, -1, 1));
        expect(booleans(0x0C22, 4)).toEqual([1, 0, 1, 1]);
        r.call("glColorMask", 1, 0, 1, 0);
        expect(booleans(0x0C23, 4)).toEqual([1, 0, 1, 0]);
        expect(booleans(0x0D33)).toEqual([1]);
        expect(booleans(0x0BA6, 16)).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
        r.call("glDepthMask", 0);
        expect(booleans(0x0B72)).toEqual([0]);
    });
});

describe("a switch", () => {
    test("has the same answer from every query", () => {
        const r = makeRig(), queries = Object.keys(READERS) as (keyof typeof READERS)[];
        for (const cap of [0x0B71, 0x0BE2, 0x0B90, 0x0C60, 0x4003, 0x3002, 0x8037]) for (const on of [1, 0]) {
            r.call(on ? "glEnable" : "glDisable", cap);
            expect([r.call("glIsEnabled", cap), ...queries.flatMap(name => r.get(name, cap))]).toEqual(Array(6).fill(on));
        }
    });

    test("of texturing belongs to the active unit", () => {
        const r = makeRig();
        r.call("glActiveTexture", 0x84C1);
        r.call("glEnable", 0x0DE1);
        expect([r.call("glIsEnabled", 0x0DE1), ...r.integers(0x0DE1)]).toEqual([1, 1]);
        r.call("glActiveTexture", 0x84C0);
        expect([r.call("glIsEnabled", 0x0DE1), ...r.integers(0x0DE1)]).toEqual([0, 0]);
    });

    test("of dithering and multisampling is on at first", () => {
        const r = makeRig();
        expect([r.call("glIsEnabled", 0x0BD0), r.call("glIsEnabled", 0x809D), r.call("glIsEnabled", 0x0B50)]).toEqual([1, 1, 0]);
    });

    test("of an array is known to glIsEnabled", () => {
        const r = makeRig();
        expect(r.call("glIsEnabled", 0x8074)).toBe(0);
        r.call("glEnableClientState", 0x8074);
        expect(r.call("glIsEnabled", 0x8074)).toBe(1);
    });
});

test("a name nobody knows gives one 0 and one line in the log", () => {
    const r = makeRig(), warn = spyOn(Logger, "warn").mockImplementation(() => {});
    try {
        for (const name of Object.keys(READERS) as (keyof typeof READERS)[]) expect([name, r.get(name, 0x12345), r.get(name, 0x12345)]).toEqual([name, [0], [0]]);
        expect(warn.mock.calls.length).toBe(5);
    } finally { warn.mockRestore(); }
});