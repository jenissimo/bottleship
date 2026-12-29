import { describe, expect, spyOn, test } from "bun:test";
import { Logger } from "../../src/worker/core/logger";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const OUT = 0x300, DATA = 0x4000, UNTOUCHED = 0xCC;
const INVALID_ENUM = 0x0500, INVALID_VALUE = 0x0501, INVALID_OPERATION = 0x0502;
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
        for (const name of [0x8074, 0x8077, 0x8079]) {
            expect(r.call("glIsEnabled", name)).toBe(0);
            r.call("glEnableClientState", name);
            expect(r.call("glIsEnabled", name)).toBe(1);
        }
    });

    test("that there is not is GL_INVALID_ENUM", () => {
        const r = makeRig();
        for (const name of [0x0C40, 0x1234, 0x4008]) expect([r.call("glIsEnabled", name), r.call("glGetError")]).toEqual([0, INVALID_ENUM]);
        for (const name of ["glEnableClientState", "glDisableClientState"]) { r.call(name, 0x1234); expect(r.call("glGetError")).toBe(INVALID_ENUM); }
    });
});

/** Values that a call writes to OUT, and the code of glGetError after it. */
function answer(r: ReturnType<typeof makeRig>, name: string, count: number, integer: boolean, ...args: number[]): number[] {
    r.mem.fill(UNTOUCHED, OUT, OUT + 64);
    r.call(name, ...args, OUT);
    expect([...r.mem.subarray(OUT + count * 4, OUT + count * 4 + 4)]).toEqual(Array(4).fill(UNTOUCHED));
    return [...Array.from({ length: count }, (_, i) => integer ? r.view.getInt32(OUT + i * 4, true) : r.view.getFloat32(OUT + i * 4, true)), r.call("glGetError")];
}
const store = (r: ReturnType<typeof makeRig>, ...values: number[]): number => {
    values.forEach((value, i) => r.view.setFloat32(DATA + i * 4, value, true));
    return DATA;
};

describe("glGetLight and glGetMaterial", () => {
    test("give colours as integers over the whole range, and round the rest", () => {
        const r = makeRig(), half = Math.round(LARGEST / 2);
        for (const [setter, reader, target, names] of [["glLightfv", "glGetLight", 0x4002, [0x1200, 0x1201, 0x1202]], ["glMaterialfv", "glGetMaterial", 0x0404, [0x1200, 0x1201, 0x1202, 0x1600]]] as const) {
            for (const name of names) {
                r.call(setter, target, name, store(r, 0.5, 0, -1, 1));
                expect([answer(r, `${reader}fv`, 4, false, target, name), answer(r, `${reader}iv`, 4, true, target, name)]).toEqual([[0.5, 0, -1, 1, 0], [half, 0, -LARGEST, LARGEST, 0]]);
            }
        }
        r.call("glLightfv", 0x4002, 0x1203, store(r, 1.4, -2.6, 0.5, 1));
        expect(answer(r, "glGetLightiv", 4, true, 0x4002, 0x1203)).toEqual([1, -3, 1, 1, 0]);
        r.call("glMaterialf", 0x0405, 0x1601, bits(12.75));
        expect([answer(r, "glGetMaterialfv", 1, false, 0x0405, 0x1601), answer(r, "glGetMaterialiv", 1, true, 0x0405, 0x1601)]).toEqual([[12.75, 0], [13, 0]]);
        r.call("glMaterialiv", 0x0408, 0x1603, (r.view.setInt32(DATA, 3, true), r.view.setInt32(DATA + 4, 5, true), r.view.setInt32(DATA + 8, 7, true), DATA));
        expect(answer(r, "glGetMaterialfv", 3, false, 0x0405, 0x1603)).toEqual([3, 5, 7, 0]);
    });

    test("answer a position and a direction in eye space", () => {
        const r = makeRig();
        r.call("glTranslatef", ...floats(1, 2, 3));
        r.call("glLightfv", 0x4000, 0x1203, store(r, 0, 0, 0, 1));
        expect(answer(r, "glGetLightfv", 4, false, 0x4000, 0x1203)).toEqual([1, 2, 3, 1, 0]);
        expect(answer(r, "glGetLightfv", 3, false, 0x4000, 0x1204)).toEqual([0, 0, -1, 0]);
    });

    test("write nothing for a name they do not know", () => {
        const r = makeRig();
        for (const [name, ...args] of [["glGetLightfv", 0x4008, 0x1200], ["glGetLightiv", 0x4000, 0x1601], ["glGetMaterialfv", 0x0408, 0x1200], ["glGetMaterialiv", 0x0404, 0x1602]] as const)
            expect([name, answer(r, name, 0, true, ...args)]).toEqual([name, [INVALID_ENUM]]);
    });
});

describe("glGetPointerv and the state of arrays", () => {
    test("know every array, coordinates by the active client unit", () => {
        const r = makeRig(), pointer = (name: number) => answer(r, "glGetPointerv", 1, true, name);
        r.call("glVertexPointer", 2, 0x1402, 12, 0x5000);
        r.call("glNormalPointer", 0x1400, 8, 0x5100);
        r.call("glIndexPointer", 0x140A, 24, 0x5200);
        r.call("glEdgeFlagPointer", 3, 0x5300);
        r.call("glClientActiveTexture", 0x84C1);
        r.call("glTexCoordPointer", 4, 0x140A, 0, 0x5400);
        expect([pointer(0x808E), pointer(0x808F), pointer(0x8091), pointer(0x8093), pointer(0x8092)]).toEqual([[0x5000, 0], [0x5100, 0], [0x5200, 0], [0x5300, 0], [0x5400, 0]]);
        expect([0x807A, 0x807B, 0x807C, 0x807E, 0x807F, 0x8085, 0x8086, 0x808C, 0x8088, 0x8089].map(name => r.integers(name)[0])).toEqual([2, 0x1402, 12, 0x1400, 8, 0x140A, 24, 3, 4, 0x140A]);
        r.call("glClientActiveTexture", 0x84C0);
        expect(pointer(0x8092)).toEqual([0, 0]);
        r.call("glSelectBuffer", 64, 0x6000);
        expect([pointer(0x0DF3), pointer(0x1234)[0], r.integers(0x0DF4)]).toEqual([[0x6000, 0], UNTOUCHED << 24 | UNTOUCHED << 16 | UNTOUCHED << 8 | UNTOUCHED, [64]]);
    });

    test("refuse what an array cannot have, and leave it as it was", () => {
        const r = makeRig();
        r.call("glIndexPointer", 0x1401, 4, 0x5200);
        for (const [error, name, ...args] of [[INVALID_ENUM, "glIndexPointer", 0x1405, 0, 1], [INVALID_VALUE, "glIndexPointer", 0x1401, -1, 1], [INVALID_VALUE, "glEdgeFlagPointer", -1, 1]] as const) {
            r.call(name, ...args);
            expect([name, r.call("glGetError")]).toEqual([name, error]);
        }
        expect([answer(r, "glGetPointerv", 1, true, 0x8091), r.integers(0x8086)]).toEqual([[0x5200, 0], [4]]);
    });
});

describe("state that no draw reads", () => {
    test("is checked and clamped like the rest", () => {
        const r = makeRig(), error = (name: string, ...args: number[]) => { r.call(name, ...args); return r.call("glGetError"); };
        r.call("glClearAccum", ...floats(2, -2, 0.5, 0));
        expect(r.get("glGetFloatv", 0x0B80, 4)).toEqual([1, -1, 0.5, 0]);
        r.call("glSampleCoverage", bits(3), 1);
        expect([r.get("glGetFloatv", 0x80AA), r.integers(0x80AB)]).toEqual([[1], [1]]);
        expect([0x0404, 0x0408, 0x0407, 0x0409, 0x1234].map(name => error("glDrawBuffer", name))).toEqual([0, 0, INVALID_OPERATION, INVALID_OPERATION, INVALID_ENUM]);
        expect([0x0402, 0x0408, 0x0401, 0x1234].map(name => error("glReadBuffer", name))).toEqual([0, INVALID_ENUM, INVALID_OPERATION, INVALID_ENUM]);
        expect([r.integers(0x0C01), r.integers(0x0C02)]).toEqual([[0x0408], [0x0402]]);
        expect([error("glPixelTransferf", 0x0D16, bits(2)), error("glPixelTransferi", 0x0D14, 3), error("glPixelStorei", 0x1234, 1)]).toEqual([INVALID_ENUM, 0, INVALID_ENUM]);
        expect(r.get("glGetFloatv", 0x0D14)).toEqual([3]);
        expect([error("glMapGrid1f", 0, 0, 0), error("glMapGrid2f", 1, 0, 0, 0, 0, 0)]).toEqual([INVALID_VALUE, INVALID_VALUE]);
        expect(r.integers(0x0DD3, 2)).toEqual([1, 1]);
        for (const [name, args, value] of [["glIndexs", [0xFFFF], -1], ["glIndexub", [0x1FF], 255], ["glIndexi", [7], 7], ["glIndexfv", [store(r, 2.5)], 2.5]] as const) {
            r.call(name, ...args);
            expect([name, r.get("glGetFloatv", 0x0B01)]).toEqual([name, [value]]);
        }
    });

    test("has pixel maps in every type", () => {
        const r = makeRig(), error = (...args: number[]) => { r.call("glPixelMapfv", ...args); return r.call("glGetError"); };
        r.call("glPixelMapfv", 0x0C72, 4, store(r, 0, 0.5, 1, 2));
        expect(r.integers(0x0CB2)).toEqual([4]);
        expect(answer(r, "glGetPixelMapfv", 4, false, 0x0C72)).toEqual([0, 0.5, 1, 1, 0]);
        expect(answer(r, "glGetPixelMapuiv", 4, true, 0x0C72).map(value => value >>> 0)).toEqual([0, 0x80000000, 0xFFFFFFFF, 0xFFFFFFFF, 0]);
        r.call("glGetPixelMapusv", 0x0C72, OUT);
        expect([0, 1, 2].map(i => r.view.getUint16(OUT + i * 2, true))).toEqual([0, 0x8000, 0xFFFF]);
        r.call("glPixelMapfv", 0x0C70, 2, store(r, 3, 200));
        expect(answer(r, "glGetPixelMapuiv", 2, true, 0x0C70)).toEqual([3, 200, 0]);
        expect([error(0x0C72, 3, DATA), error(0x0C76, 3, DATA), error(0x0C76, 0, DATA), error(0x0C76, 257, DATA), error(0x0C7A, 1, DATA)])
            .toEqual([INVALID_VALUE, 0, INVALID_VALUE, INVALID_VALUE, INVALID_ENUM]);
    });

    test("has a polygon stipple in the order of the pixel store", () => {
        const r = makeRig(), read = () => { r.mem.fill(0, OUT, OUT + 160); r.call("glGetPolygonStipple", OUT); return [...r.mem.subarray(OUT, OUT + 128)]; };
        expect(read()).toEqual(Array(128).fill(0xFF));
        const pattern = Array.from({ length: 128 }, (_, i) => i * 37 & 0xFF), mirrored = pattern.map(value => parseInt(value.toString(2).padStart(8, "0").split("").reverse().join(""), 2));
        r.mem.set(pattern, DATA);
        r.call("glPolygonStipple", DATA);
        expect(read()).toEqual(pattern);
        r.call("glPixelStorei", 0x0D01, 1);
        expect(read()).toEqual(mirrored);
        r.call("glPixelStorei", 0x0CF1, 1);
        r.call("glPolygonStipple", DATA);
        expect(read()).toEqual(pattern);
        r.call("glPixelStorei", 0x0CF1, 0);
        r.call("glPixelStorei", 0x0D01, 0);
        r.call("glPixelStorei", 0x0CF4, 8);
        r.call("glPolygonStipple", DATA - 1);
        expect(read().slice(0, 3)).toEqual(pattern.slice(0, 3));
    });
});

describe("glRasterPos", () => {
    const RASTER_COLOR = 0x0B04;
    test("takes the current colours and coordinates, lit when lighting is on", () => {
        const r = makeRig();
        r.call("glColor4f", ...floats(0.25, 0.5, 0.75, 1));
        r.call("glTexCoord3f", ...floats(1, 2, 3));
        r.call("glTranslatef", 0, 0, bits(-0.5));
        r.call("glRasterPos2f", 0, 0);
        r.call("glColor4f", 0, 0, 0, 0);
        r.call("glTexCoord1f", 0);
        expect([r.get("glGetFloatv", RASTER_COLOR, 4), r.get("glGetFloatv", 0x0B06, 4), r.get("glGetFloatv", 0x0B09)]).toEqual([[0.25, 0.5, 0.75, 1], [1, 2, 3, 1], [0.5]]);
        r.call("glEnable", 0x0B50);
        r.call("glMaterialfv", 0x0408, 0x1600, store(r, 0.5, 0, 0.25, 1));
        r.call("glLightModelfv", 0x0B53, store(r, 0, 0, 0, 1));
        r.call("glRasterPos2f", 0, 0);
        expect(r.get("glGetFloatv", RASTER_COLOR, 4).slice(0, 3)).toEqual([0.5, 0, 0.25]);
    });

    test("outside of the volume only loses its validity", () => {
        const r = makeRig(), position = () => r.get("glGetFloatv", 0x0B07, 4);
        r.call("glRasterPos2f", bits(0.5), bits(0.5));
        const before = position();
        r.call("glColor3f", 0, 0, 0);
        r.call("glRasterPos2f", bits(1.5), 0);
        expect([r.integers(0x0B08), position(), r.get("glGetFloatv", RASTER_COLOR, 4)]).toEqual([[0], before, [1, 1, 1, 1]]);
        r.call("glBegin", 0);
        r.call("glRasterPos2f", 0, 0);
        r.call("glEnd");
        expect([r.call("glGetError"), r.integers(0x0B08)]).toEqual([INVALID_OPERATION, [0]]);
    });
});

test("the priority of a texture is kept", () => {
    const r = makeRig();
    r.call("glBindTexture", 0x0DE1, 3);
    r.call("glTexParameterf", 0x0DE1, 0x8066, bits(0.25));
    expect([answer(r, "glGetTexParameterfv", 1, false, 0x0DE1, 0x8066), answer(r, "glGetTexParameteriv", 1, true, 0x0DE1, 0x8067)]).toEqual([[0.25, 0], [1, 0]]);
    r.view.setUint32(DATA, 3, true);
    r.view.setFloat32(DATA + 4, 5, true);
    r.call("glPrioritizeTextures", 1, DATA, DATA + 4);
    expect(answer(r, "glGetTexParameterfv", 1, false, 0x0DE1, 0x8066)).toEqual([1, 0]);
});

test("a name nobody knows gives one 0 and one line in the log", () => {
    const r = makeRig(), warn = spyOn(Logger, "warn").mockImplementation(() => {});
    try {
        for (const name of Object.keys(READERS) as (keyof typeof READERS)[]) expect([name, r.get(name, 0x12345), r.get(name, 0x12345)]).toEqual([name, [0], [0]]);
        expect(warn.mock.calls.length).toBe(5);
    } finally { warn.mockRestore(); }
});