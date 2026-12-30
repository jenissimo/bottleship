/** DeleteObject for what a device context has: it goes on drawing with it, and the object goes when no context has it. */
import { describe, expect, test } from "bun:test";
import { guestRigs, type GuestRig } from "./helpers/both-abis";
import { useRasterCanvas } from "./helpers/raster-canvas";

useRasterCanvas();

const OBJ_BRUSH = 2, OBJ_BITMAP = 7, WHITENESS = 0xff0062, RED = 0xff, BLUE = 0xff0000;
const words = (...values: number[]) => new Uint8Array(new Int32Array(values).buffer);

/** A memory DC with a white DIB section of 4 by 4 pixels, and what Rectangle makes of them: its edge and its inside. */
function canvas(rig: GuestRig) {
    const out = rig.data(8), dc = rig.call("CreateCompatibleDC", 0);
    const bitmap = rig.call("CreateDIBSection", 0, rig.data(words(40, 4, -4, 1 | 32 << 16, 0, 0, 0, 0, 0, 0)), 0, out, 0, 0), bits = rig.memory.pointer(out);
    const first = rig.call("SelectObject", dc, bitmap);
    const color = (at: number) => { const v = rig.memory.u32(bits + 4 * at); return v >> 16 & 0xff | v & 0xff00 | (v & 0xff) << 16; };
    return { dc, bitmap, first, drawn: () => {
        rig.call("PatBlt", dc, 0, 0, 4, 4, WHITENESS);
        rig.call("Rectangle", dc, 0, 0, 4, 4);
        return [color(0), color(5)];
    } };
}

/** A DC can take it, or a brush can be made of it. */
function exists(rig: GuestRig, object: number): boolean {
    const dc = rig.call("CreateCompatibleDC", 0), old = rig.call("SelectObject", dc, object), brush = rig.call("CreatePatternBrush", object);
    if (old) rig.call("SelectObject", dc, old);
    if (brush) rig.call("DeleteObject", brush);
    rig.call("DeleteDC", dc);
    return !!(old || brush);
}

const rigs = guestRigs();

describe.each(rigs)("DeleteObject on %s", (_, create) => {
    test("leaves a DC its brush and its pen", () => {
        const rig = create(), { dc, drawn } = canvas(rig), other = rig.call("CreateCompatibleDC", 0);
        const brush = rig.call("CreateSolidBrush", RED), pen = rig.call("CreatePen", 0, 1, BLUE);
        const oldBrush = rig.call("SelectObject", dc, brush), oldPen = rig.call("SelectObject", dc, pen);
        expect(rig.call("DeleteObject", brush)).toBe(1);
        expect(rig.call("DeleteObject", pen)).toBe(1);
        expect(drawn()).toEqual([BLUE, RED]);
        expect(rig.call("DeleteObject", brush)).toBe(1);
        // Another DC can have it as well.
        rig.call("SelectObject", other, brush);
        expect(rig.call("SelectObject", dc, oldBrush)).toBe(brush);
        expect(exists(rig, brush)).toBe(true);
        rig.call("DeleteDC", other);
        expect(exists(rig, brush)).toBe(false);
        expect(rig.call("SelectObject", dc, oldPen)).toBe(pen);
        expect(exists(rig, pen)).toBe(false);
        expect(rig.call("SelectObject", dc, brush)).toBe(0);
        expect(rig.call("DeleteObject", brush)).toBe(0);
    });

    test("leaves a saved state its brush", () => {
        const rig = create(), { dc, drawn } = canvas(rig), brush = rig.call("CreateSolidBrush", RED);
        const old = rig.call("SelectObject", dc, brush);
        rig.call("SaveDC", dc);
        rig.call("SelectObject", dc, old);
        expect(rig.call("DeleteObject", brush)).toBe(1);
        expect(exists(rig, brush)).toBe(true);
        rig.call("RestoreDC", dc, -1);
        expect(rig.call("GetCurrentObject", dc, OBJ_BRUSH)).toBe(brush);
        expect(drawn()[1]).toBe(RED);
        rig.call("SelectObject", dc, old);
        expect(exists(rig, brush)).toBe(false);
        const second = rig.call("CreateSolidBrush", RED);
        rig.call("SaveDC", dc);
        rig.call("SelectObject", dc, second);
        rig.call("DeleteObject", second);
        rig.call("RestoreDC", dc, -1);
        expect(exists(rig, second)).toBe(false);
    });

    test("leaves a DC its bitmap, but not for another time", () => {
        const rig = create(), { dc, bitmap, first, drawn } = canvas(rig), brush = rig.call("CreateSolidBrush", RED);
        rig.call("SelectObject", dc, brush);
        expect(rig.call("DeleteObject", bitmap)).toBe(1);
        expect(drawn()[1]).toBe(RED);
        // Windows tells of the first bitmap, not of the one that goes.
        expect(rig.call("SelectObject", dc, first)).toBe(first);
        expect(exists(rig, bitmap)).toBe(false);
        expect(rig.call("SelectObject", dc, bitmap)).toBe(0);
        expect(rig.call("GetCurrentObject", dc, OBJ_BITMAP)).toBe(first);
        expect(rig.call("DeleteObject", bitmap)).toBe(0);
    });

    test("ends a bitmap that no DC has any more", () => {
        const rig = create(), { dc, bitmap, first } = canvas(rig);
        expect(rig.call("SelectObject", dc, first)).toBe(bitmap);
        expect(rig.call("GetCurrentObject", dc, OBJ_BITMAP)).toBe(first);
        expect(rig.call("DeleteObject", bitmap)).toBe(1);
        expect(exists(rig, bitmap)).toBe(false);
    });

    test("ends a bitmap with its DC", () => {
        const rig = create(), { dc, bitmap } = canvas(rig);
        rig.call("DeleteObject", bitmap);
        expect(exists(rig, bitmap)).toBe(true);
        rig.call("DeleteDC", dc);
        expect(exists(rig, bitmap)).toBe(false);
        const next = canvas(rig);
        rig.call("DeleteDC", next.dc);
        expect(exists(rig, next.bitmap)).toBe(true);
        expect(rig.call("DeleteObject", next.bitmap)).toBe(1);
        expect(exists(rig, next.bitmap)).toBe(false);
    });
});

// TODO: AMD64 has no fonts yet.
describe.each(rigs.slice(0, 1))("DeleteObject on %s", (_, create) => {
    test("does not give a deleted font to the next CreateFont", () => {
        const rig = create(), { dc } = canvas(rig), name = rig.data([...Buffer.from("Arial\0")]);
        const font = () => rig.call("CreateFontA", 20, 0, 0, 0, 400, 0, 0, 0, 0, 0, 0, 0, 0, name), first = font(), old = rig.call("SelectObject", dc, first);
        expect(rig.call("DeleteObject", first)).toBe(1);
        expect(font()).not.toBe(first);
        expect(rig.call("SelectObject", dc, old)).toBe(first);
        expect(exists(rig, first)).toBe(false);
    });
});
