import type { DcState } from "../../modules/gdi32/context";
import { windowClassOf } from "../../modules/user32/class";
import { getWindowByHandle, isWindowUpdateLocked } from "../../modules/user32/shared-state";
import { getCurrentScreenMode } from "../../modules/user32/system";
import { createWindowClientDC, ownWindowDC, publishWindowDC } from "../../modules/user32/window-dcs";
import { DESKTOP_HWND } from "../../runtime/windowing/window-manager";
import { currentGdi } from "../gdi32/canvas-gdi";
import type { GdiGuest } from "../gdi32/device-context";
import { fail, type SharedExports } from "../guest";

const ERROR_INVALID_WINDOW_HANDLE = 1400, ERROR_DC_NOT_FOUND = 1425;
const CS_OWNDC = 0x20, DCX_CACHE = 2;

/** Every other DC without a window is one of the memory, and has a bitmap. */
const isScreen = ({ hwnd, hBitmap }: DcState): boolean => !hwnd && !hBitmap;

/** `cached` asks for a DC that is new, also where the window has one of its own. */
function windowContext(guest: GdiGuest, hwnd: number, cached: boolean): number {
    const gdi = currentGdi();
    if (!gdi.getOverlayCtx()) {
        const { width, height } = getCurrentScreenMode();
        gdi.resizeOverlay(width, height);
    }
    if (!hwnd || hwnd === DESKTOP_HWND) return gdi.createDC();
    const window = getWindowByHandle(hwnd);
    if (!window) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    return !cached && (windowClassOf(window)?.style ?? 0) & CS_OWNDC ? ownWindowDC(gdi, window) : createWindowClientDC(gdi, hwnd);
}

export const WINDOW_DC_EXPORTS: SharedExports<GdiGuest> = {
    GetDC: ["h:h", (guest, hwnd) => windowContext(guest, hwnd!, false)],
    // TODO: it begins at the client area and not at the frame, for GetDCEx with DCX_WINDOW too.
    GetWindowDC: ["h:h", (guest, hwnd) => windowContext(guest, hwnd!, true)],
    GetDCEx: ["hhu:h", (guest, hwnd, _region, flags) => windowContext(guest, hwnd!, !!(flags! & DCX_CACHE))],
    ReleaseDC: ["hh:i", (guest, _hwnd, hdc) => {
        const gdi = currentGdi(), state = gdi.hdcStates.get(hdc!);
        if (!hdc) return 0;
        if (!state || !state.hwnd && !isScreen(state)) return fail(guest, ERROR_DC_NOT_FOUND);
        const { hwnd, own } = state;
        // What is drawn while LockWindowUpdate holds never appears, not even after it.
        if (hwnd && isWindowUpdateLocked(hwnd)) gdi.clearDirty(hdc);
        else if (hwnd) publishWindowDC(hwnd, hdc);
        if (!own) gdi.releaseDC(hdc);
        return 1;
    }],
    // A renderer gets its window from the DC, and gives up when there is none.
    WindowFromDC: ["h:h", (_guest, hdc) => {
        const state = currentGdi().hdcStates.get(hdc!);
        return !state ? 0 : getWindowByHandle(state.hwnd ?? 0) ? state.hwnd! : isScreen(state) ? DESKTOP_HWND : 0;
    }],
};
