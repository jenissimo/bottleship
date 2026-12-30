import { fail, type SharedExports } from "../guest";
import { R2_COPYPEN, R2_NOT, R2_XORPEN, deviceX, deviceY, paint, paintOf, type DrawingContext, type GdiGuest } from "../gdi32/device-context";
import type { Area } from "../gdi32/rasterizer";

const ERROR_INVALID_HANDLE = 6, COLOR_MENUBAR = 30;

/** A brush, or one more than the index of a system color. The brush of the device context stands in for anything else. */
function brushFor(guest: GdiGuest, dc: DrawingContext, handle: number) {
    if (handle > 0 && handle <= COLOR_MENUBAR + 1) return { color: guest.systemColor(handle - 1) };
    return guest.isObject(handle) ? guest.brush(handle, dc) : dc.brush;
}

/** A rectangle in pixels from logical coordinates, whichever way they run. */
function pixels(dc: DrawingContext, left: number, top: number, right: number, bottom: number): Area {
    const x0 = deviceX(dc, left), y0 = deviceY(dc, top), x1 = deviceX(dc, right), y1 = deviceY(dc, bottom);
    return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
}

function rectAt({ memory }: GdiGuest, address: number): readonly [left: number, top: number, right: number, bottom: number] | undefined {
    if (!memory.readable(address, 16)) return undefined;
    return [memory.i32(address), memory.i32(address + 4), memory.i32(address + 8), memory.i32(address + 12)];
}

/** The four sides of a frame that is one unit wide, or undefined when the rectangle is turned around. The left and the right one lie between the others. */
function frameOf(dc: DrawingContext, [x0, top, x1, bottom]: readonly [number, number, number, number]): Area | undefined {
    // Where the x axis runs to the left, as in a window for Arabic, the left side is the one with the larger number.
    const mirrored = dc.mapping.vportExtX / dc.mapping.wndExtX < 0, left = mirrored ? x1 : x0, right = mirrored ? x0 : x1;
    if (right < left || mirrored && right === left || bottom < top || deviceY(dc, bottom) < deviceY(dc, top)) return undefined;
    return [...pixels(dc, left, top, right, top + 1), ...pixels(dc, left, bottom - 1, right, bottom),
        ...pixels(dc, left, top + 1, left + 1, bottom - 1), ...pixels(dc, right - 1, top + 1, right, bottom - 1)];
}

/** The mixing mode of the device context does not matter for these. */
export const RECTANGLE_EXPORTS: SharedExports<GdiGuest> = {
    FillRect: ["hph:u", (guest, hdc, rect, brush) => {
        const dc = guest.device(hdc!), corners = rectAt(guest, rect!);
        if (!dc) return fail(guest, ERROR_INVALID_HANDLE);
        if (!corners) return 0;
        const filling = brushFor(guest, dc, brush!);
        if (filling) paint(dc, pixels(dc, ...corners), paintOf(dc, filling, true), R2_COPYPEN);
        return 1;
    }],
    FrameRect: ["hph:u", (guest, hdc, rect, brush) => {
        const dc = guest.device(hdc!), corners = rectAt(guest, rect!), frame = dc && corners && frameOf(dc, corners);
        if (!dc || !frame) return 0;
        const filling = brushFor(guest, dc, brush!);
        if (filling) paint(dc, frame, paintOf(dc, filling, true), R2_COPYPEN);
        return 1;
    }],
    InvertRect: ["hp:u", (guest, hdc, rect) => {
        const dc = guest.device(hdc!), corners = rectAt(guest, rect!);
        if (!dc || !corners) return 0;
        paint(dc, pixels(dc, ...corners), { width: 1, height: 1, colors: [0] }, R2_NOT);
        return 1;
    }],
    DrawFocusRect: ["hp:u", (guest, hdc, rect) => {
        const dc = guest.device(hdc!), corners = rectAt(guest, rect!), frame = dc && corners && frameOf(dc, corners);
        if (!dc || !frame) return 0;
        // Every second pixel is inverted with the usual colors, black and white.
        paint(dc, frame, { width: 2, height: 2, colors: [dc.textColor, dc.backgroundColor, dc.backgroundColor, dc.textColor] }, R2_XORPEN);
        return 1;
    }],
};
