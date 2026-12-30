import { fail, type SharedExports } from "../guest";
import { R2_COPYPEN, R2_NOT, deviceX, deviceY, paint, paintOf, type DrawingContext, type GdiGuest } from "../gdi32/device-context";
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

/** A frame that is one unit wide, or undefined when the rectangle is turned around. */
function frameOf(dc: DrawingContext, [left, top, right, bottom]: readonly [number, number, number, number]): Area | undefined {
    if (right < left || bottom < top || deviceX(dc, right) < deviceX(dc, left) || deviceY(dc, bottom) < deviceY(dc, top)) return undefined;
    // The sides end where the lines above and below begin, because what is inverted twice does not show.
    const [l, t, r, b] = pixels(dc, left, top, right, bottom) as [number, number, number, number];
    const innerL = Math.min(deviceX(dc, left + 1), r), innerR = Math.max(deviceX(dc, right - 1), innerL), innerT = Math.min(deviceY(dc, top + 1), b), innerB = Math.max(deviceY(dc, bottom - 1), innerT);
    return [l, t, r, innerT, l, innerT, innerL, innerB, innerR, innerT, r, innerB, l, innerB, r, b];
}

/** Every second pixel, which leaves the others as they are. */
const DOTS = { width: 2, height: 2, colors: [-1, 0, 0, -1] };

/** The mixing mode of the device context does not matter for these. */
export const RECTANGLE_EXPORTS: SharedExports<GdiGuest> = {
    FillRect: ["hph:u", (guest, hdc, rect, brush) => {
        const dc = guest.device(hdc!), corners = rectAt(guest, rect!);
        if (!dc) return fail(guest, ERROR_INVALID_HANDLE);
        if (!corners) return 0;
        const filling = brushFor(guest, dc, brush!);
        if (filling) paint(dc, pixels(dc, ...corners), paintOf(dc, filling), R2_COPYPEN);
        return 1;
    }],
    FrameRect: ["hph:u", (guest, hdc, rect, brush) => {
        const dc = guest.device(hdc!), corners = rectAt(guest, rect!), frame = dc && corners && frameOf(dc, corners);
        if (!dc || !frame) return 0;
        const filling = brushFor(guest, dc, brush!);
        if (filling) paint(dc, frame, paintOf(dc, filling), R2_COPYPEN);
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
        paint(dc, frame, DOTS, R2_NOT);
        return 1;
    }],
};
