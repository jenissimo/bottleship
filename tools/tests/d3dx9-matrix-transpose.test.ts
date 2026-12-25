import { beforeEach, expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { createMathExports } from "../../src/worker/modules/d3dx9/math";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

let mem: Uint8Array;
let view: DataView;
const math = createMathExports();
const OUT = 0x100;
const matrix = () => Array.from({ length: 16 }, (_, i) => view.getFloat32(OUT + i * 4, true));

beforeEach(() => {
    mem = new Uint8Array(0x1000);
    view = new DataView(mem.buffer);
    Mem.bind(() => mem, (a, s) => a >= 0 && a + s <= mem.length);
});

test("MatrixTranspose supports overwriting its input", () => {
    const input = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
    input.forEach((value, i) => view.setFloat32(OUT + i * 4, value, true));

    expect(math["D3DXMatrixTranspose"]!({} as never, mem, [OUT, OUT])).toBe(OUT);
    expect(matrix()).toEqual([1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15, 4, 8, 12, 16]);
});

test("MatrixMultiplyTranspose transposes the ordered product and permits output aliasing", () => {
    const translation = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 3, -2, 5, 1];
    const scale = [2, 0, 0, 0, 0, 4, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1];
    const right = 0x300;
    translation.forEach((value, i) => view.setFloat32(OUT + i * 4, value, true));
    scale.forEach((value, i) => view.setFloat32(right + i * 4, value, true));

    expect(math["D3DXMatrixMultiplyTranspose"]!({} as never, mem, [OUT, OUT, right])).toBe(OUT);
    expect(matrix()).toEqual([2, 0, 0, 6, 0, 4, 0, -8, 0, 0, 3, 15, 0, 0, 0, 1]);
});
