/**
 * A fullscreen mode-set resizes the window it owns — one implementation for every API
 * that can perform one (DirectDraw SetDisplayMode, D3D8/D3D9 CreateDevice and Reset).
 *
 * Faithful to real Windows: taking a window fullscreen puts its CLIENT area at the mode's
 * resolution and the app is then entitled to read that back. Engines do exactly that —
 * GTA III's RenderWare camera raster refuses a camera larger than GetClientRect(hwnd), so
 * a device created (or Reset) at a resolution the tracked window never learned about makes
 * RwCameraCreate return NULL, and the game's next rsCAMERASIZE dereferences it.
 *
 * The window rect lives in TWO places — WindowManager's WindowObject (hit-testing, Z-order)
 * and user32's WindowInfo (what GetClientRect/GetWindowRect answer) — so both move here, in
 * one place, rather than in one API's module and not another's.
 */

import { System } from "../../core/system";
import { Logger, LogCategory } from "../../core/logger";
import { getAbsoluteWindowPosition, windows as sharedWindows } from "../../modules/user32/shared-state";
import { activateTopLevelWindow } from "../../modules/user32/activation-messages";

const WM_SIZE = 0x0005;
const WM_SHOWWINDOW = 0x0018;
const SIZE_RESTORED = 0;
const WS_VISIBLE = 0x10000000;
const WS_CHILD = 0x40000000;
const HWND_TOP = 0;

/**
 * Put `hwnd`'s client area at `width`x`height` and tell the guest about it.
 *
 * No-op for a window neither map knows — a mode-set for a window we never tracked has
 * nothing to resize, and posting WM_SIZE at it would invent a message no window can handle.
 * `source` names the caller in the log so the three mode-set paths stay distinguishable.
 */
export function resizeFullscreenWindowToMode(
    hwnd: number,
    width: number,
    height: number,
    source: string,
): void {
    if (!hwnd || width <= 0 || height <= 0) return;
    const system = System.getInstance();

    const winObj = system.windowManager?.getWindow(hwnd);
    const sharedWin = sharedWindows.get(hwnd);
    const sizeChanged = sharedWin
        ? sharedWin.width !== width || sharedWin.height !== height
        : !!winObj && (winObj.rect.w !== width || winObj.rect.h !== height);
    const wasVisible = sharedWin ? sharedWin.visible : winObj?.visible;

    if (winObj) {
        winObj.rect.x = 0;
        winObj.rect.y = 0;
        winObj.rect.w = width;
        winObj.rect.h = height;
    }

    if (sharedWin) {
        sharedWin.x = 0;
        sharedWin.y = 0;
        sharedWin.width = width;
        sharedWin.height = height;
    }

    if (!winObj && !sharedWin) return;

    showFullscreenWindow(hwnd, source);

    // The app updates its viewport/projection from this, exactly as it does for a real
    // fullscreen switch. A mode-set that leaves the client area at the size it already
    // had sends none: SetWindowPos to an unchanged client rect carries SWP_NOCLIENTSIZE
    // and DefWindowProc then has no WM_SIZE to send. Engines that answer WM_SIZE with a
    // device Reset would otherwise Reset, hear WM_SIZE, and Reset again without end.
    if (sizeChanged || !wasVisible) {
        system.windowManager?.postMessage(hwnd, WM_SIZE, SIZE_RESTORED,
            ((width & 0xFFFF) | ((height & 0xFFFF) << 16)) >>> 0);
    }
    Logger.log(LogCategory.SYSTEM,
        `${source}: fullscreen window resize hwnd=0x${hwnd.toString(16)} -> ${width}x${height}`);
}

/**
 * The CLIENT extent a device window gives a WINDOWED device whose present parameters
 * declare a zero back-buffer size.
 *
 * Zero is not "no size" in D3D9: it is legal only for a windowed device, and the runtime
 * fills BackBufferWidth/Height from the client area of the device window (else the focus
 * window) and writes the values back into the caller's struct. Reading zero as "the app
 * declared nothing" leaves the GUEST space undefined for the entire windowed regime, and
 * everything derived from it — the viewport, the XYZRHW divisor, the pointer inverse —
 * then falls back to the host canvas, which is two coordinate spaces conflated again.
 *
 * Null when neither window map knows the handle: inventing an extent for a window we never
 * tracked would be a guess, and the caller's own fallback is at least visible.
 */
export function deviceWindowClientExtent(hwnd: number): { width: number; height: number } | null {
    if (!hwnd) return null;
    const shared = sharedWindows.get(hwnd >>> 0);
    if (shared && shared.width > 0 && shared.height > 0) {
        return { width: shared.width | 0, height: shared.height | 0 };
    }
    const winObj = System.getInstance().windowManager?.getWindow(hwnd >>> 0);
    if (winObj && winObj.rect.w > 0 && winObj.rect.h > 0) {
        return { width: winObj.rect.w | 0, height: winObj.rect.h | 0 };
    }
    return null;
}

/**
 * A WINDOWED device's back buffer is shown where its device window's client area is: the
 * host view gets the back-buffer size at that window's screen origin, so the pointer,
 * which is reported as a screen position, lands on the picture. A fullscreen device is a
 * mode set and goes through System.requestHostResize instead.
 */
// @transient(the window the last windowed device presented into; the next present sets it again)
let windowedDeviceWindow = 0;

/** The window a windowed device presented into last, 0 when none or when a device owns the screen. */
export function presentingDeviceWindow(): number {
    return windowedDeviceWindow;
}

export function notePresentingDeviceWindow(hwnd: number): void {
    windowedDeviceWindow = hwnd >>> 0;
}

export function requestWindowedDeviceHostView(hwnd: number, width: number, height: number): void {
    notePresentingDeviceWindow(hwnd);
    const origin = deviceWindowClientOrigin(hwnd);
    System.getInstance().requestHostViewAt(origin?.x ?? 0, origin?.y ?? 0, width, height);
}

/** Screen position where a windowed device's picture is shown — also where it sits in
 *  the desktop-sized image GetFrontBuffer returns. Null for a window we never tracked. */
export function deviceWindowClientOrigin(hwnd: number): { x: number; y: number } | null {
    const win = hwnd ? sharedWindows.get(hwnd >>> 0) : undefined;
    return win ? getAbsoluteWindowPosition(win) : null;
}

/**
 * A fullscreen mode-set also SHOWS the window it takes over.
 *
 * The runtime does this itself — an app is entitled to create its window without
 * WS_VISIBLE, never call ShowWindow, and go straight to a fullscreen device; the
 * mode-set is what puts the window on screen, activates it and brings it to the
 * front (wined3d's setup_fullscreen_window does exactly this via SetWindowPos with
 * SWP_SHOWWINDOW). The Bard's Tale does precisely that.
 *
 * Leaving it hidden is not cosmetic: an invisible window cannot be the target of
 * WindowFromPoint, so mouse routing finds nothing and every click is dropped while
 * the game renders normally — dead input with a perfectly live frame.
 *
 * Visibility lives in the same two maps the rect does, and user32 owns the
 * authoritative copy, so both are written here rather than in one API's module.
 */
function showFullscreenWindow(hwnd: number, source: string): void {
    const system = System.getInstance();
    const sharedWin = sharedWindows.get(hwnd);
    const winObj = system.windowManager?.getWindow(hwnd);

    const alreadyVisible = sharedWin ? sharedWin.visible : winObj?.visible;
    if (alreadyVisible) return;

    // A child window is never the fullscreen target; showing one here would be inventing
    // a state change no mode-set performs.
    const style = sharedWin?.style ?? winObj?.style ?? 0;
    if ((style & WS_CHILD) !== 0) return;

    if (sharedWin) {
        sharedWin.visible = true;
        sharedWin.style |= WS_VISIBLE;
    }
    if (winObj) {
        winObj.visible = true;
        winObj.style |= WS_VISIBLE;
    }

    system.windowManager?.setWindowZOrder(hwnd, HWND_TOP);
    activateTopLevelWindow(hwnd);

    // A mode-set brings the device window up through ShowWindow, and ShowWindow is what
    // sends WM_SHOWWINDOW(TRUE) on a hidden->visible transition (SetWindowPos's
    // SWP_SHOWWINDOW does not — see tools/tests/setwindowpos-showwindow.test.ts). Apps hang
    // real work off it: HL's launcher loads the menu's background DIB and button strip in
    // OnShowWindow(bShow=TRUE), and without the message the menu paints on bare black.
    system.windowManager?.postMessage(hwnd, WM_SHOWWINDOW, 1, 0);

    Logger.log(LogCategory.SYSTEM,
        `${source}: fullscreen mode-set shows hwnd=0x${hwnd.toString(16)}`);
}
