import { expect, test } from "bun:test";
import { convertSurfaceToRGBACpu } from "../../src/worker/modules/ddraw/gpu-texture-utils";

const format = { flags: 0x40, bpp: 24, rMask: 0xff0000, gMask: 0xff00, bMask: 0xff, aMask: 0 };
const pixels = new Uint8Array([9, 0, 0, 0, 0, 0, 255, 7, 0, 255, 0, 255, 0, 0]);
const rgba = [0, 0, 0, 0, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255];

test("a black key on pitched BGR24 keeps red and green opaque", () => {
    const out = convertSurfaceToRGBACpu(pixels, 1, 2, 2, 7, format, undefined, { low: 0, high: 0 });
    expect(Array.from(out)).toEqual(rgba);
});

test("a BGR24 key range compares the high bytes and preserves RGB", () => {
    const src = new Uint8Array([1, 2, 3, 2, 2, 3, 3, 2, 3, 1, 2, 4]);
    const out = convertSurfaceToRGBACpu(src, 0, 4, 1, 12, format, undefined, { low: 0x030201, high: 0x030202 });
    expect(Array.from(out)).toEqual([3, 2, 1, 0, 3, 2, 2, 0, 3, 2, 3, 255, 4, 2, 1, 255]);
});
