/**
 * PatBlt with BLACKNESS, WHITENESS and DSTINVERT, which need no brush, into a DIB section of 16 bits. An app that clears
 * one with BLACKNESS before it draws a string into it, and then reads the bits, otherwise gets the strings before too.
 */
import { expect, test } from "bun:test";
import { guestRigs, type GuestRig } from "./helpers/both-abis";
import { useRasterCanvas } from "./helpers/raster-canvas";

useRasterCanvas();

const WIDTH = 4, HEIGHT = 2, BLACKNESS = 0x42, WHITENESS = 0xff0062, DSTINVERT = 0x550009, BI_BITFIELDS = 3;

/** The PatBlt of a DC with a section full of 0x5555, and the pixels of the section. */
function setup(rig: GuestRig) {
    const header = [40, WIDTH, -HEIGHT, 1 | 16 << 16, BI_BITFIELDS, 0, 0, 0, 0, 0, 0xf800, 0x07e0, 0x001f], out = rig.data(8);
    const bitmap = rig.call("CreateDIBSection", 0, rig.data(new Uint8Array(new Int32Array(header).buffer)), 0, out, 0, 0);
    const dc = rig.call("CreateCompatibleDC", 0), bits = rig.memory.pointer(out);
    for (let i = 0; i < WIDTH * HEIGHT; ++i) rig.memory.data().setUint16(bits + 2 * i, 0x5555, true);
    rig.call("SelectObject", dc, bitmap);
    return {
        patBlt: (...args: number[]) => rig.call("PatBlt", dc, ...args),
        rows: () => Array.from({ length: HEIGHT }, (_, y) => Array.from({ length: WIDTH }, (_, x) => rig.memory.u16(bits + 2 * (y * WIDTH + x)))),
    };
}

const KEPT = 0x5555;

test.each(guestRigs().slice(0, 1))("BLACKNESS clears its rectangle, %s", (_, create) => {
    const { patBlt, rows } = setup(create());
    expect(patBlt(0, 0, 2, 2, BLACKNESS)).toBe(1);
    expect(rows()).toEqual([[0, 0, KEPT, KEPT], [0, 0, KEPT, KEPT]]);
});

test.each(guestRigs().slice(0, 1))("WHITENESS with a negative width goes to the left, %s", (_, create) => {
    const { patBlt, rows } = setup(create());
    expect(patBlt(4, 0, -2, 1, WHITENESS)).toBe(1);
    expect(rows()).toEqual([[KEPT, KEPT, 0xffff, 0xffff], [KEPT, KEPT, KEPT, KEPT]]);
});

test.each(guestRigs().slice(0, 1))("DSTINVERT inverts what is there, %s", (_, create) => {
    const { patBlt, rows } = setup(create());
    expect(patBlt(1, 1, 1, 1, DSTINVERT)).toBe(1);
    expect(rows()).toEqual([[KEPT, KEPT, KEPT, KEPT], [KEPT, 0xaaaa, KEPT, KEPT]]);
});
