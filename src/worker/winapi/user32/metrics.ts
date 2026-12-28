/** GetSystemMetrics of a classic desktop with one monitor, and the DPI awareness of the process. */
import { Logger, LogCategory } from "../../core/logger";
import { getAnsiCodePage } from "../../modules/codepage-utils";
import { CONTEXT_SYSTEM_AWARE, isDpiAware, setProcessDpiContext } from "../../modules/user32/dpi-awareness";
import { systemMetricForDpi } from "../../modules/user32/dpi-metrics";
import { USER_DEFAULT_SCREEN_DPI } from "../../modules/user32/monitor";
import { getVirtualScreenRect } from "../../modules/user32/shared-state";
import type { SharedExports } from "../guest";

export const SM_SWAPBUTTON = 23;

/** SM_SWAPBUTTON is 0 here: only i386 programs have SwapMouseButton, and their handler knows its state. */
export function systemMetric(index: number): number {
    const metric = systemMetricForDpi(index, USER_DEFAULT_SCREEN_DPI);
    if (metric !== null) return metric;
    switch (index) {
        // The screen follows the display mode that the program set.
        case 0: case 16: case 78: return getVirtualScreenRect().right;     // SM_CXSCREEN, SM_CXFULLSCREEN, SM_CXVIRTUALSCREEN
        case 1: case 17: case 79: return getVirtualScreenRect().bottom;    // SM_CYSCREEN, SM_CYFULLSCREEN, SM_CYVIRTUALSCREEN
        // The frame of a maximized window hangs off the screen. There is no taskbar.
        case 59: return getVirtualScreenRect().right + 4 + 2 * 4;          // SM_CXMAXTRACK
        case 60: return getVirtualScreenRect().bottom + 4 + 2 * 4;         // SM_CYMAXTRACK
        case 61: return getVirtualScreenRect().right + 2 * 4;              // SM_CXMAXIMIZED: + 2 * SM_CXFRAME
        case 62: return getVirtualScreenRect().bottom + 2 * 19;            // SM_CYMAXIMIZED: + 2 * SM_CYCAPTION
        case 5: case 6: return 1;                                          // SM_CXBORDER, SM_CYBORDER
        case 7: case 8: return 3;                                          // SM_CXDLGFRAME, SM_CYDLGFRAME
        case 45: case 46: return 2;                                        // SM_CXEDGE, SM_CYEDGE: a border and a highlight
        case 83: case 84: return 1;                                        // SM_CXFOCUSBORDER, SM_CYFOCUSBORDER
        case 28: case 34: return 112;                                      // SM_CXMIN, SM_CXMINTRACK
        case 29: case 35: return 27;                                       // SM_CYMIN, SM_CYMINTRACK
        case 36: case 37: return 4;                                        // SM_CXDOUBLECLK, SM_CYDOUBLECLK
        case 68: case 69: return 4;                                        // SM_CXDRAG, SM_CYDRAG
        case 47: case 57: return 160;                                      // SM_CXMINSPACING, SM_CXMINIMIZED
        case 48: case 58: return 24;                                       // SM_CYMINSPACING, SM_CYMINIMIZED
        case 56: return 8;                                                 // SM_ARRANGE: ARW_HIDE
        case 19: return 1;                                                 // SM_MOUSEPRESENT
        case 43: return 3;                                                 // SM_CMOUSEBUTTONS
        // The host publishes wheel deltas. Without this metric some engines ignore WM_MOUSEWHEEL.
        case 75: return 1;                                                 // SM_MOUSEWHEELPRESENT
        case 80: case 81: return 1;                                        // SM_CMONITORS, SM_SAMEDISPLAYFORMAT
        // Bit 0: a network is present. Programs disable their multiplayer menus without it.
        case 63: return 3;                                                 // SM_NETWORK
        case 42: return +[932, 936, 949, 950, 1361].includes(getAnsiCodePage()); // SM_DBCSENABLED
        case 18:   // SM_CYKANJIWINDOW
        case 22:   // SM_DEBUG
        case SM_SWAPBUTTON:
        case 40:   // SM_MENUDROPALIGNMENT: left
        case 41:   // SM_PENWINDOWS
        case 44:   // SM_SECURE
        case 67:   // SM_CLEANBOOT: a normal start
        case 70:   // SM_SHOWSOUNDS
        case 73:   // SM_SLOWMACHINE
        case 74:   // SM_MIDEASTENABLED
        case 76: case 77: // SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN
        case 82:   // SM_IMMENABLED
        case 86: case 87: case 88: case 89: // SM_TABLETPC, SM_MEDIACENTER, SM_STARTER, SM_SERVERR2
        case 91:   // SM_MOUSEHORIZONTALWHEELPRESENT: there is no WM_MOUSEHWHEEL
        case 92:   // SM_CXPADDEDBORDER: classic frames have none
        case 94: case 95: // SM_DIGITIZER, SM_MAXIMUMTOUCHES: no WM_TOUCH comes
        case 0x1000: case 0x2000: case 0x2001: // SM_REMOTESESSION, SM_SHUTTINGDOWN, SM_REMOTECONTROL
            return 0;
        default:
            Logger.warn(LogCategory.USER32, `GetSystemMetrics: unknown index ${index}`);
            return 0;
    }
}

export const METRIC_EXPORTS: SharedExports = {
    GetSystemMetrics: ["i:i", (_guest, index) => systemMetric(index)],
    GetSystemMetricsForDpi: ["iu:i", (_guest, index, dpi) => systemMetricForDpi(index, dpi) ?? systemMetric(index)],
};

export const DPI_AWARENESS_EXPORTS: SharedExports = {
    // Succeeds also when the awareness was set before.
    SetProcessDPIAware: [":u", () => { setProcessDpiContext(CONTEXT_SYSTEM_AWARE); return 1; }],
    IsProcessDPIAware: [":u", ({ kernel }) => +isDpiAware(kernel.getCurrentThreadId())],
};
