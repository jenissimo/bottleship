import { beforeEach, expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { createMathExports } from "../../src/worker/modules/d3dx9/math";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

let mem: Uint8Array;
let view: DataView;
const math = createMathExports();
const OUT = 0x100;
const bits = (x: number) => { const v = new DataView(new ArrayBuffer(4)); v.setFloat32(0, x, true); return v.getUint32(0, true); };
const vec = (addr: number, x: number, y: number, z: number) => { view.setFloat32(addr, x, true); view.setFloat32(addr + 4, y, true); view.setFloat32(addr + 8, z, true); };
const matrix = () => Array.from({ length: 16 }, (_, i) => Math.round(view.getFloat32(OUT + i * 4, true) * 1e6) / 1e6 + 0);

beforeEach(() => {
    mem = new Uint8Array(0x1000);
    view = new DataView(mem.buffer);
    Mem.bind(() => mem, (a, s) => a >= 0 && a + s <= mem.length);
});

test("MatrixRotationX and MatrixRotationZ use D3DX row-vector signs", () => {
    expect(math["D3DXMatrixRotationX"]!({} as never, mem, [OUT, bits(Math.PI / 2)])).toBe(OUT);
    expect(matrix()).toEqual([1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1]);
    expect(math["D3DXMatrixRotationZ"]!({} as never, mem, [OUT, bits(Math.PI / 2)])).toBe(OUT);
    expect(matrix()).toEqual([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
});

test("MatrixScaling preserves distinct signed axis scales", () => {
    expect(math["D3DXMatrixScaling"]!({} as never, mem, [OUT, bits(2), bits(-3), bits(4)])).toBe(OUT);
    expect(matrix()).toEqual([2, 0, 0, 0, 0, -3, 0, 0, 0, 0, 4, 0, 0, 0, 0, 1]);
});

test("PlaneNormalize scales the distance in-place and handles a zero normal", () => {
    const plane = () => matrix().slice(0, 4);
    vec(OUT, 0, 3, 4);
    view.setFloat32(OUT + 12, -10, true);
    expect(math["D3DXPlaneNormalize"]!({} as never, mem, [OUT, OUT])).toBe(OUT);
    expect(plane()).toEqual([0, 0.6, 0.8, -2]);
    vec(OUT, 0, 0, 0);
    expect(math["D3DXPlaneNormalize"]!({} as never, mem, [OUT, OUT])).toBe(OUT);
    expect(plane()).toEqual([0, 0, 0, 0]);
});
