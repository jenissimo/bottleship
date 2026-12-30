/** The DCs of windows and of the memory: when a drawing gets to the screen, how long a DC lives, and what the functions tell. */
import { describe, expect, test } from "bun:test";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { System } from "../../src/worker/core/system";
import { flushHeldWindowDCs } from "../../src/worker/modules/user32/window-dcs";
import { DESKTOP_HWND } from "../../src/worker/runtime/windowing/window-manager";
import { guestRigs, type GuestRig } from "./helpers/both-abis";
import { useRasterCanvas } from "./helpers/raster-canvas";

useRasterCanvas();

const VISIBLE = 0x90000000, CHILD = 0x50000000, CS_OWNDC = 0x20, DCX_CACHE = 2, RED = 0xff, GREEN = 0xff00, CLR_INVALID = 0xffffffff;
const OBJ_BITMAP = 7, SRCCOPY = 0xcc0020, BLACKNESS = 0x42, BITSPIXEL = 12, NUMCOLORS = 24, LOGPIXELSX = 88;
const words = (...values: number[]) => new Uint8Array(new Int32Array(values).buffer);
const procedure = () => {};

/** A COLORREF, or undefined where nothing is. */
function onScreen(x: number, y: number): number | undefined {
    const pixel = System.getInstance().gdiContext.getOverlayCtx()?.getImageData(x, y, 1, 1).data;
    return pixel?.[3] ? pixel[0]! | pixel[1]! << 8 | pixel[2]! << 16 : undefined;
}

/** Where the client area of a window begins on the screen. */
function origin(rig: GuestRig, hwnd: number): [x: number, y: number] {
    const point = rig.data(8);
    rig.call("ClientToScreen", hwnd, point);
    return [rig.memory.i32(point), rig.memory.i32(point + 4)];
}

function fill(rig: GuestRig, dc: number, color: number, ...rect: [number, number, number, number]): void {
    const brush = rig.call("CreateSolidBrush", color);
    expect(rig.call("FillRect", dc, rig.data(words(...rect)), brush)).toBe(1);
    rig.call("DeleteObject", brush);
}

/** The result and the last error. */
function attempt(rig: GuestRig, name: string, ...args: number[]): [number, number] {
    rig.call("SetLastError", 0);
    const result = rig.call(name, ...args);
    return [result, rig.lastError()];
}

describe.each(guestRigs())("DCs on %s", (abi, create) => {
    test("show a drawing where the window is, at the latest with the next frame", () => {
        const rig = create(), parent = rig.window({ procedure, style: VISIBLE, x: 32, y: 16, width: 64, height: 48 });
        const child = rig.window({ procedure, style: CHILD, parent, x: 8, y: 4, width: 16, height: 16 }), dc = rig.call("GetDC", child);
        const [x, y] = origin(rig, child), colors = (...places: [number, number][]) => places.map(place => onScreen(x + place[0], y + place[1]));
        fill(rig, dc, RED, 1, 2, 4, 5);
        expect(colors([1, 2])).toEqual([undefined]);
        expect(rig.call("ReleaseDC", child, dc)).toBe(1);
        expect(colors([1, 2], [3, 4], [4, 2], [1, 5], [0, 2])).toEqual([RED, RED, undefined, undefined, undefined]);
        const held = rig.call("GetDC", child);
        fill(rig, held, GREEN, 1, 2, 2, 3);
        flushHeldWindowDCs();
        expect(colors([1, 2], [2, 2])).toEqual([GREEN, RED]);
        rig.call("ReleaseDC", child, held);
        rig.closeWindow(parent);
    });

    test("begin with what the window shows", () => {
        const rig = create(), hwnd = rig.window({ procedure, style: VISIBLE, x: 4, y: 4 }), first = rig.call("GetDC", hwnd);
        fill(rig, first, RED, 0, 0, 10, 10);
        rig.call("ReleaseDC", hwnd, first);
        const second = rig.call("GetDC", hwnd);
        expect(rig.call("GetPixel", second, 3, 3)).toBe(RED);
        expect(rig.call("GetTextColor", second)).toBe(0);
        rig.call("ReleaseDC", hwnd, second);
        rig.closeWindow(hwnd);
    });

    test("belong to the window where its class says so", () => {
        const rig = create(), hwnd = rig.window({ procedure, classStyle: CS_OWNDC, style: VISIBLE, x: 4, y: 4 }), own = rig.call("GetDC", hwnd);
        rig.call("SetTextColor", own, 0x123456);
        fill(rig, own, RED, 0, 0, 1, 1);
        expect(rig.call("ReleaseDC", hwnd, own)).toBe(1);
        expect(onScreen(...origin(rig, hwnd))).toBe(RED);
        const others = [rig.call("GetWindowDC", hwnd), rig.call("GetDCEx", hwnd, 0, DCX_CACHE)];
        expect(others).not.toContain(own);
        expect(others.map(dc => rig.call("GetTextColor", dc))).toEqual([0, 0]);
        fill(rig, others[0]!, GREEN, 1, 0, 2, 1);
        for (const dc of others) rig.call("ReleaseDC", hwnd, dc);
        expect([rig.call("GetDC", hwnd), rig.call("GetDCEx", hwnd, 0, 0)]).toEqual([own, own]);
        expect(rig.call("GetTextColor", own)).toBe(0x123456);
        expect([0, 1].map(x => rig.call("GetPixel", own, x, 0))).toEqual([RED, GREEN]);
        // It cannot be deleted.
        expect(rig.call("DeleteDC", own)).toBe(1);
        expect(rig.call("GetDC", hwnd)).toBe(own);
        // A drawing that is not on the screen yet stays where it is.
        fill(rig, own, GREEN, 0, 0, 1, 1);
        rig.call("GetDC", hwnd);
        expect(rig.call("GetPixel", own, 0, 0)).toBe(GREEN);
        rig.closeWindow(hwnd);
        expect(rig.call("GetTextColor", own)).toBe(CLR_INVALID);
        expect(rig.call("WindowFromDC", own)).toBe(0);
    });

    test("end with their window", () => {
        const rig = create(), hwnd = rig.window({ procedure, style: VISIBLE }), dc = rig.call("GetDC", hwnd), memory = rig.call("CreateCompatibleDC", dc);
        expect(rig.call("WindowFromDC", dc)).toBe(hwnd);
        rig.closeWindow(hwnd);
        expect(rig.call("WindowFromDC", dc)).toBe(0);
        expect(rig.call("GetTextColor", dc)).toBe(CLR_INVALID);
        expect(rig.call("GetTextColor", memory)).toBe(0);
        expect(attempt(rig, "GetDC", hwnd)).toEqual([0, 1400]);
        expect(attempt(rig, "GetWindowDC", hwnd)).toEqual([0, 1400]);
    });

    test("of the screen are those of the desktop window", () => {
        const rig = create();
        for (const hwnd of [0, DESKTOP_HWND]) {
            const dc = rig.call("GetDC", hwnd);
            expect(rig.call("WindowFromDC", dc)).toBe(DESKTOP_HWND);
            expect([rig.call("ReleaseDC", hwnd, dc), rig.call("GetTextColor", dc)]).toEqual([1, CLR_INVALID]);
        }
    });

    test("tell what is wrong as Windows does", () => {
        const rig = create(), dc = rig.call("CreateCompatibleDC", 0), bad = 0x7f1234, gone = rig.call("CreateCompatibleDC", 0);
        expect([attempt(rig, "DeleteDC", gone), attempt(rig, "DeleteDC", gone), attempt(rig, "DeleteDC", 0)]).toEqual([[1, 0], [0, 6], [0, 6]]);
        expect(rig.call("WindowFromDC", dc)).toBe(0);
        expect([dc, bad, 0].map(each => attempt(rig, "ReleaseDC", 0, each))).toEqual([[0, 1425], [0, 1425], [0, 0]]);
        expect([bad, 0].map(each => attempt(rig, "GetDeviceCaps", each, BITSPIXEL))).toEqual([[0, 6], [0, 6]]);
        expect(attempt(rig, "SetBkMode", bad, 1)).toEqual([0, 6]);
        expect([attempt(rig, "SetTextColor", bad, 1), attempt(rig, "GetTextColor", bad)]).toEqual([[CLR_INVALID, 6], [CLR_INVALID, 0]]);
        expect([attempt(rig, "SaveDC", bad), attempt(rig, "RestoreDC", bad, -1)]).toEqual([[0, 6], [0, 6]]);
        expect(attempt(rig, "BitBlt", bad, 0, 0, 1, 1, dc, 0, 0, SRCCOPY)).toEqual([0, 6]);
        expect(attempt(rig, "BitBlt", dc, 0, 0, 1, 1, bad, 0, 0, SRCCOPY)).toEqual([0, 0]);
        expect(attempt(rig, "BitBlt", dc, 0, 0, 1, 1, bad, 0, 0, BLACKNESS)).toEqual([1, 0]);
        expect([attempt(rig, "SetPixel", bad, 0, 0, 0), attempt(rig, "SetPixelV", bad, 0, 0, 0), attempt(rig, "GetPixel", bad, 0, 0)])
            .toEqual([[CLR_INVALID, 6], [0, 6], [CLR_INVALID, 0]]);
    });

    test("are like the screen in the memory, too", () => {
        const rig = create(), dc = rig.call("CreateCompatibleDC", 0), screen = rig.call("GetDC", 0);
        for (const index of [BITSPIXEL, NUMCOLORS, LOGPIXELSX]) expect(rig.call("GetDeviceCaps", dc, index)).toBe(rig.call("GetDeviceCaps", screen, index));
        expect(rig.call("GetDeviceCaps", dc, LOGPIXELSX)).toBe(96);
        rig.call("ReleaseDC", 0, screen);
    });

    // TODO: AMD64 has no functions for units and origins yet.
    test.skipIf(abi !== "i386")("begin without the origin that the last program gave to a DC of the same number", () => {
        const rig = create(), dc = rig.call("CreateCompatibleDC", 0), point = rig.data(8);
        rig.call("SetViewportOrgEx", dc, 2, 1, 0);
        System.getInstance().gdiContext.reset();
        expect(rig.call("CreateCompatibleDC", 0)).toBe(dc);
        expect(rig.call("GetViewportOrgEx", dc, point)).toBe(1);
        expect([rig.memory.i32(point), rig.memory.i32(point + 4)]).toEqual([0, 0]);
    });

    test("go back to a state that was saved", () => {
        const rig = create(), dc = rig.call("CreateCompatibleDC", 0), save = (color: number) => { rig.call("SetTextColor", dc, color); return rig.call("SaveDC", dc); };
        expect([save(1), save(2), save(3)]).toEqual([1, 2, 3]);
        expect([rig.call("RestoreDC", dc, 0), rig.call("RestoreDC", dc, 4), rig.call("RestoreDC", dc, -4)]).toEqual([0, 0, 0]);
        expect([rig.call("RestoreDC", dc, -1), rig.call("GetTextColor", dc)]).toEqual([1, 3]);
        expect([rig.call("RestoreDC", dc, 1), rig.call("GetTextColor", dc)]).toEqual([1, 1]);
        expect(rig.call("RestoreDC", dc, -1)).toBe(0);
    });
});

describe.each(guestRigs())("Bitmaps on %s", (_, create) => {
    /** The pixels of a bitmap as the DC tells them. */
    function pixels(rig: GuestRig, bitmap: number, width: number, height: number): number[] {
        const dc = rig.call("CreateCompatibleDC", 0), old = rig.call("SelectObject", dc, bitmap);
        const colors = Array.from({ length: width * height }, (_, i) => rig.call("GetPixel", dc, i % width, Math.floor(i / width)));
        rig.call("SelectObject", dc, old);
        rig.call("DeleteDC", dc);
        return colors;
    }

    test("have the colors that the program gave them", () => {
        const rig = create(), counting = rig.data(Array.from({ length: 24 }, (_, i) => i * 7 + 1));
        const hex = (bitmap: number) => pixels(rig, bitmap, 3, 2).map(color => color.toString(16).padStart(6, "0"));
        expect(hex(rig.call("CreateBitmap", 3, 2, 1, 32, counting)).slice(0, 3)).toEqual(["01080f", "1d242b", "394047"]);
        expect(hex(rig.call("CreateBitmap", 3, 2, 1, 32, 0))).toEqual(Array(6).fill("000000"));
        // The rows of a bitmap with one bit for each pixel are words.
        expect(pixels(rig, rig.call("CreateBitmap", 3, 2, 1, 1, rig.data([0b01000000, 0, 0b10100000, 0])), 3, 2)).toEqual([0, 0xffffff, 0, 0xffffff, 0, 0xffffff]);
        const wide = rig.memory.pointerSize === 8, info = rig.data(wide ? 32 : 24);
        words(0, 3, 2, 12, 1 | 32 << 16).forEach((byte, i) => { rig.memory.bytes(info + i, 1)[0] = byte; });
        rig.memory.setPointer(info + (wide ? 24 : 20), counting);
        expect(hex(rig.call("CreateBitmapIndirect", info))[2]).toBe("394047");
    });

    test("without a size are the one of a new DC", () => {
        const rig = create(), dc = rig.call("CreateCompatibleDC", 0), first = rig.call("GetCurrentObject", dc, OBJ_BITMAP), screen = rig.call("GetDC", 0);
        expect([rig.call("CreateBitmap", 0, 5, 1, 1, 0), rig.call("CreateCompatibleBitmap", screen, 0, 5)]).toEqual([first, first]);
        expect([attempt(rig, "CreateBitmap", -1, 5, 1, 1, 0), attempt(rig, "CreateBitmap", 5, 5, 2, 32, 0)]).toEqual([[0, 87], [0, 87]]);
        expect([rig.call("CreateCompatibleBitmap", 0, 5, 5), rig.call("CreateCompatibleBitmap", screen, -5, 5)]).toEqual([0, 0]);
        rig.call("ReleaseDC", 0, screen);
    });

    // As one bit a back buffer would be slow to copy, and as more than one the mask of a sprite would be wrong.
    test("are as deep as what the DC draws on", () => {
        const rig = create(), { gdiContext } = System.getInstance(), window = rig.window({ width: 20, height: 10 }), memory = rig.call("CreateCompatibleDC", 0);
        const depth = (dc: number) => SystemResourceProvider.getInstance().getUserObject(rig.call("CreateCompatibleBitmap", dc, 4, 4))!.bmBpp;
        const screens = [rig.call("GetDC", window), rig.call("GetWindowDC", window), rig.call("GetDC", 0), gdiContext.createSurfaceDC(8, 8)];
        expect(screens.map(depth)).toEqual([32, 32, 32, 32]);
        expect(depth(memory)).toBe(1);
        rig.call("SelectObject", memory, rig.call("CreateCompatibleBitmap", screens[0]!, 4, 4));
        expect(depth(memory)).toBe(32);
        screens.slice(0, 3).forEach((dc, i) => rig.call("ReleaseDC", i < 2 ? window : 0, dc));
    });

    test("are in one DC at a time, and never in one of the screen", () => {
        const rig = create(), [a, b] = [rig.call("CreateCompatibleDC", 0), rig.call("CreateCompatibleDC", 0)], screen = rig.call("GetDC", 0);
        const bitmap = rig.call("CreateCompatibleBitmap", screen, 4, 4), first = rig.call("SelectObject", a, bitmap);
        expect(attempt(rig, "SelectObject", b, bitmap)).toEqual([0, 0]);
        expect(attempt(rig, "SelectObject", screen, bitmap)).toEqual([0, 87]);
        expect([attempt(rig, "SelectObject", 0, bitmap), attempt(rig, "SelectObject", a, 0)]).toEqual([[0, 6], [0, 0]]);
        expect(rig.call("SelectObject", a, first)).toBe(bitmap);
        expect(rig.call("SelectObject", b, bitmap)).toBe(first);
        rig.call("ReleaseDC", 0, screen);
    });

    test("with a section have the bits where the pointer says", () => {
        const rig = create(), out = rig.data(8), info = rig.data(words(40, 2, 2, 1 | 24 << 16, 0, 0, 0, 0, 0, 0));
        const bitmap = rig.call("CreateDIBSection", 0, info, 0, out, 0, 0), bits = rig.memory.pointer(out), dc = rig.call("CreateCompatibleDC", 0);
        expect(bits & 15).toBe(0);
        rig.call("SelectObject", dc, bitmap);
        rig.call("SetPixel", dc, 1, 0, 0x332211);
        // The lower row comes first, and each is a whole number of double words.
        expect([...rig.memory.bytes(bits, 16)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x33, 0x22, 0x11, 0, 0]);
        rig.memory.bytes(bits, 3).set([1, 2, 3]);
        expect(rig.call("GetPixel", dc, 0, 1)).toBe(0x010203);
        const bad = (...numbers: number[]) => {
            rig.memory.setPointer(out, 1);
            return [rig.call("CreateDIBSection", 0, rig.data(words(...numbers)), 0, out, 0, 0), rig.memory.pointer(out)];
        };
        expect(bad(40, 0, 2, 1 | 24 << 16, 0, 0, 0, 0, 0, 0)).toEqual([0, 0]);
        expect(bad(40, 2, 2, 2 | 24 << 16, 0, 0, 0, 0, 0, 0)).toEqual([0, 0]);
    });
});
