import { SystemResourceProvider } from "../../core/resources/system-resource-provider";
import type { DcState } from "../../modules/gdi32/context";
import { isStockObject } from "../../modules/gdi32/gdi-objects";
import { getCurrentScreenMode } from "../../modules/user32/system";
import { fail, type SharedExport, type SharedExports } from "../guest";
import { currentGdi } from "./canvas-gdi";
import type { GdiGuest } from "./device-context";

const ERROR_INVALID_HANDLE = 6, ERROR_INVALID_PARAMETER = 87, CLR_INVALID = 0xffffffff;
const LOGPIXELS = 96, BLACKONWHITE = 1;
const OBJ_PEN = 1, OBJ_BRUSH = 2, OBJ_PAL = 5, OBJ_FONT = 6, OBJ_BITMAP = 7, OBJ_EXTPEN = 11;

/** What the display driver of Windows 11 tells, unless the mode decides it. */
const CAPABILITIES: Readonly<Record<number, number>> = {
    0: 0x4000, // DRIVERVERSION
    2: 1, // TECHNOLOGY is DT_RASDISPLAY
    14: 1, // PLANES
    16: -1, // NUMBRUSHES
    18: -1, // NUMPENS
    28: 0x1ff, // CURVECAPS
    30: 0xfe, // LINECAPS
    32: 0xff, // POLYGONALCAPS
    34: 0x7807, // TEXTCAPS
    36: 1, // CLIPCAPS
    38: 0x7e99, // RASTERCAPS
    40: 36, 42: 36, 44: 51, // ASPECTX, ASPECTY and ASPECTXY
    88: LOGPIXELS, 90: LOGPIXELS,
    106: 20, 108: 24, // NUMRESERVED and COLORRES
    119: 1, // BLTALIGNMENT
    121: 2, // COLORMGMTCAPS
};

function capability(index: number): number {
    const { width, height, bpp, refreshRate } = getCurrentScreenMode(), millimetres = (pixels: number) => Math.round(pixels * 25.4 / LOGPIXELS);
    switch (index) {
        case 4: return millimetres(width); // HORZSIZE
        case 6: return millimetres(height); // VERTSIZE
        case 8: case 118: return width; // HORZRES and DESKTOPHORZRES
        case 10: case 117: return height; // VERTRES and DESKTOPVERTRES
        case 12: return bpp; // BITSPIXEL
        case 24: return bpp > 8 ? -1 : 1 << bpp; // NUMCOLORS
        case 116: return refreshRate; // VREFRESH
        default: return CAPABILITIES[index] ?? 0;
    }
}

/** Whether a DC can take the object. Only a bitmap is ever refused, and it is for one memory DC at a time. */
function takes(state: DcState, screen: boolean, object: number): "yes" | "no" | "never" {
    const gdi = currentGdi();
    if (isStockObject(object) || gdi.objects.has(object) || state.hBitmap === object) return "yes";
    const bitmap = SystemResourceProvider.getInstance().getUserObject(object);
    if (bitmap?.type !== "BITMAP") return "no";
    if (screen) return "never";
    return gdi.isBitmapSelected(object) ? "no" : "yes";
}

function deleteContext(guest: GdiGuest, hdc: number): number {
    const gdi = currentGdi();
    const state = gdi.hdcStates.get(hdc);
    if (!state) return fail(guest, ERROR_INVALID_HANDLE);
    // It is as good as ReleaseDC for the DC of the screen.
    if (!state.own && !gdi.deleteDC(hdc)) gdi.releaseDC(hdc);
    return 1;
}

/** Reads an attribute of a DC, or changes one and returns what it was. */
const attribute = (signature: string, bad: number, error: number, access: (hdc: number, value: number) => number): SharedExport<GdiGuest> =>
    [signature, (guest, hdc, value) => {
        if (currentGdi().hdcStates.has(hdc!)) return access(hdc!, value!);
        return error ? fail(guest, error, bad) : bad;
    }];

const stretchMode = (hdc: number): number => currentGdi().hdcStates.get(hdc)!.drawing?.stretchMode ?? BLACKONWHITE;

/**
 * A DC of the screen by its name, or one that only tells about it. Programs measure text with it and make
 * bitmaps for it. TODO: what they draw on it is not on the screen.
 */
const forDisplay: SharedExport<GdiGuest> = ["pppp:h", () => {
    const gdi = currentGdi(), hdc = gdi.createCompatibleDC(0), state = gdi.hdcStates.get(hdc);
    if (state) state.hBitmap = 0;
    return hdc;
}];

export const CONTEXT_EXPORTS: SharedExports<GdiGuest> = {
    CreateDCA: forDisplay, CreateDCW: forDisplay, CreateICA: forDisplay, CreateICW: forDisplay,
    CreateCompatibleDC: ["h:h", (_guest, hdc) => {
        const gdi = currentGdi();
        return hdc && !gdi.hdcStates.has(hdc) ? 0 : gdi.createCompatibleDC(hdc!);
    }],
    DeleteDC: ["h:u", deleteContext],
    SaveDC: ["h:i", (guest, hdc) => currentGdi().saveDcState(hdc!) || fail(guest, ERROR_INVALID_HANDLE)],
    RestoreDC: ["hi:u", (guest, hdc, level) => {
        const gdi = currentGdi();
        if (!gdi.hdcStates.has(hdc!)) return fail(guest, ERROR_INVALID_HANDLE);
        return gdi.restoreDcState(hdc!, level!) ? 1 : fail(guest, ERROR_INVALID_PARAMETER);
    }],
    GetDeviceCaps: ["hi:i", (guest, hdc, index) => (currentGdi().hdcStates.has(hdc!) ? capability(index!) : fail(guest, ERROR_INVALID_HANDLE))],
    SelectObject: ["hh:h", (guest, hdc, object) => {
        const gdi = currentGdi(), state = gdi.hdcStates.get(hdc!);
        if (!state) return hdc ? 0 : fail(guest, ERROR_INVALID_HANDLE);
        switch (takes(state, !state.hBitmap || !!state.hwnd, object!)) {
            case "yes": return gdi.selectObject(hdc!, object!);
            case "never": return fail(guest, ERROR_INVALID_PARAMETER);
            default: return 0;
        }
    }],
    GetCurrentObject: ["hu:h", (guest, hdc, type) => {
        switch (type) {
            case OBJ_PEN: case OBJ_BRUSH: case OBJ_PAL: case OBJ_FONT: case OBJ_BITMAP: return currentGdi().getCurrentObjectHandle(hdc!, type);
            case OBJ_EXTPEN: return currentGdi().getCurrentObjectHandle(hdc!, OBJ_PEN);
            default: return fail(guest, ERROR_INVALID_PARAMETER);
        }
    }],
    // It works for a DC as well.
    DeleteObject: ["h:u", (guest, object) => {
        const gdi = currentGdi();
        return gdi.deleteObject(object!) ? 1 : gdi.hdcStates.has(object!) ? deleteContext(guest, object!) : 0;
    }],
    SetBkMode: attribute("hi:i", 0, ERROR_INVALID_HANDLE, (hdc, mode) => currentGdi().setBkMode(hdc, mode)),
    GetBkMode: attribute("h:i", 0, 0, hdc => currentGdi().getBkMode(hdc)),
    SetBkColor: attribute("hu:u", CLR_INVALID, ERROR_INVALID_HANDLE, (hdc, color) => currentGdi().setBkColor(hdc, color)),
    GetBkColor: attribute("h:u", CLR_INVALID, 0, hdc => currentGdi().getBkColor(hdc)),
    SetTextColor: attribute("hu:u", CLR_INVALID, ERROR_INVALID_HANDLE, (hdc, color) => currentGdi().setTextColor(hdc, color)),
    GetTextColor: attribute("h:u", CLR_INVALID, 0, hdc => currentGdi().getTextColor(hdc)),
    SetStretchBltMode: ["hi:i", (guest, hdc, mode) => {
        const attributes = guest.device(hdc!)?.attributes;
        if (!attributes) return fail(guest, ERROR_INVALID_HANDLE);
        const before = attributes.stretchMode ?? BLACKONWHITE;
        attributes.stretchMode = mode!;
        return before;
    }],
    GetStretchBltMode: attribute("h:i", 0, 0, stretchMode),
};
