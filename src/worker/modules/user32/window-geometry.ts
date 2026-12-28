/**
 * User32 window geometry: frame-metric math, hit testing and the WINDOWPLACEMENT store. The
 * rect and coordinate queries are in winapi/user32/windows.ts.
 * Z-order / focus / capture / SetWindowPos core stays in window.ts.
 */
import { MENU_BAR_HEIGHT } from './menu';
import { ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import { Logger, LogCategory } from '../../core/logger';
import { System } from '../../core/system';
import { Mem } from '../../core/memory/mem-accessor';
import { WindowInfo, windows, getAbsoluteWindowPosition } from './shared-state';
import { invalidateWindow } from './paint-region';
import { syncWindowDCsToGeometry } from './window-dc-geometry';
import { repaintDialogOverlayIfVisible } from './dialog-paint';
import { applyComboBoxClosedHeight } from './controls';
import { USER_DEFAULT_SCREEN_DPI } from './monitor';
import { systemMetricForDpi, SM_CXFRAME_INDEX, SM_CYCAPTION_INDEX, SM_CYMENU_INDEX } from './dpi-metrics';

/** Callbacks back into window.ts (avoids an import cycle). */
export interface WindowGeometryHost {
    /** Repaint dialog overlay when a system child (static/logo) moves or resizes. */
    repaintParentDialogIfSystemControlGeometryChanged(
        window: WindowInfo,
        moved: boolean,
        resized: boolean,
    ): void;
    applyWindowPlacement(
        ctx: any,
        mem: Uint8Array,
        hWnd: number,
        showCmd: number,
        normalRect: { left: number; top: number; right: number; bottom: number } | null,
    ): any;
}

const WM_PAINT = 0x000F;

const SIZEOF_WINDOWPLACEMENT = 44;
const SW_HIDE = 0;
const SW_SHOWNORMAL = 1;
const SW_SHOW = 5;
const SW_RESTORE = 9;

export interface StoredWindowPlacement {
    flags: number;
    showCmd: number;
    ptMinX: number;
    ptMinY: number;
    ptMaxX: number;
    ptMaxY: number;
    normalLeft: number;
    normalTop: number;
    normalRight: number;
    normalBottom: number;
}
// @participant(user32)
const windowPlacements = new Map<number, StoredWindowPlacement>();

/** Drop a window's stored placement (called from window.ts finalizeDestroy). */
export function removeWindowPlacement(hWnd: number): void {
    windowPlacements.delete(hWnd);
}

function writeInt32(address: number, value: number): boolean {
    return Mem.writeUint32(address, value >>> 0);
}

function writeRect(address: number, left: number, top: number, right: number, bottom: number): boolean {
    return (
        writeInt32(address + 0, left) &&
        writeInt32(address + 4, top) &&
        writeInt32(address + 8, right) &&
        writeInt32(address + 12, bottom)
    );
}

/** What a window has around its client area. `padSide` is on the left and on the right. */
export interface WindowFrame { padTop: number; padSide: number; padBottom: number; borderX: number; borderY: number }

const NO_FRAME: WindowFrame = Object.freeze({ padTop: 0, padSide: 0, padBottom: 0, borderX: 0, borderY: 0 });

/** `frame` is what the owner of the window kept of its last layout. Without it the style tells. */
export type FramedWindow = WindowInfo & { frame?: WindowFrame };

/** A child's stored rectangle is the one it was given (see clientSizeFromCreateWindow), so it has no frame. */
export function windowFrame(window: FramedWindow): WindowFrame {
    const style = window.style >>> 0;
    if ((style & 0x40000000) !== 0) return NO_FRAME;
    return window.frame ?? getWindowFrameMetrics(style, (window.exStyle ?? 0) >>> 0, !!window.hMenu);
}

/**
 * Only what SystemParametersInfo derives from the DPI follows it: the sizing frame, the caption and
 * the menu bar. The border of one pixel and the 3D edges do not (win32u adjust_window_rect).
 */
export function getWindowFrameMetrics(dwStyle: number, dwExStyle: number, hasMenu: boolean, dpi = USER_DEFAULT_SCREEN_DPI): WindowFrame {
    const WS_POPUP_STYLE = 0x80000000;
    const WS_CAPTION_STYLE = 0x00C00000;
    const WS_THICKFRAME_STYLE = 0x00040000;
    const WS_BORDER_STYLE = 0x00800000;
    const WS_DLGFRAME_STYLE = 0x00400000;

    const WS_EX_DLGMODALFRAME = 0x00000001;
    const WS_EX_WINDOWEDGE = 0x00000100;
    const WS_EX_CLIENTEDGE = 0x00000200;
    const WS_EX_STATICEDGE = 0x00020000;

    const hasExEdge = (dwExStyle & (WS_EX_DLGMODALFRAME | WS_EX_WINDOWEDGE | WS_EX_CLIENTEDGE | WS_EX_STATICEDGE)) !== 0;
    if ((dwStyle & WS_POPUP_STYLE) !== 0 && !hasExEdge) {
        return NO_FRAME;
    }
    const grown = (index: number): number => dpi === USER_DEFAULT_SCREEN_DPI ? 0
        : (systemMetricForDpi(index, dpi) ?? 0) - (systemMetricForDpi(index, USER_DEFAULT_SCREEN_DPI) ?? 0);

    // WS_CAPTION is WS_BORDER | WS_DLGFRAME: a title bar needs both bits. One alone is a plain border
    // or a dialog frame, which frames the top edge like the other three.
    const hasCaption = (dwStyle & WS_CAPTION_STYLE) === WS_CAPTION_STYLE;
    const borderWidth = (dwStyle & WS_THICKFRAME_STYLE) ? 4 + grown(SM_CXFRAME_INDEX)
        : hasCaption ? 1
        : (dwStyle & WS_DLGFRAME_STYLE) ? 3
        : (dwStyle & WS_BORDER_STYLE) ? 1 : 0;
    const captionHeight = hasCaption ? 23 + grown(SM_CYCAPTION_INDEX) : borderWidth;
    const menuHeight = hasMenu ? MENU_BAR_HEIGHT + grown(SM_CYMENU_INDEX) : 0;
    const exBorder =
        ((dwExStyle & WS_EX_CLIENTEDGE) ? 2 : 0) +
        ((dwExStyle & WS_EX_WINDOWEDGE) ? 1 : 0) +
        ((dwExStyle & WS_EX_DLGMODALFRAME) ? 1 : 0) +
        ((dwExStyle & WS_EX_STATICEDGE) ? 1 : 0);

    const padTop = captionHeight + menuHeight + exBorder;
    const padSide = borderWidth + exBorder;
    const padBottom = borderWidth + exBorder;

    return {
        padTop,
        padSide,
        padBottom,
        borderX: padSide,
        borderY: borderWidth + exBorder,
    };
}

/**
 * The client size inside a window of the given OUTER size — the exact inverse of what
 * AdjustWindowRect adds, computed from the same frame metrics so the two cannot drift.
 *
 * CreateWindowEx is handed the outer size while WindowInfo.width/height is the client size
 * (GetWindowInfo adds the frame back; SetWindowPos converts outer→client on every move), so
 * this is the conversion that boundary owes. An app that does the correct thing — expand an
 * exact client rect with AdjustWindowRect, create the window, then size its backbuffer and
 * projection aspect from GetClientRect — must get back the client area it asked for.
 */
export function clientSizeFromWindowSize(
    dwStyle: number,
    dwExStyle: number,
    hasMenu: boolean,
    width: number,
    height: number,
): { width: number; height: number } {
    const frame = getWindowFrameMetrics(dwStyle >>> 0, dwExStyle >>> 0, hasMenu);
    return {
        width: Math.max(1, width - frame.padSide * 2),
        height: Math.max(1, height - frame.padTop - frame.padBottom),
    };
}

/** SetWindowPos speaks in WINDOW rectangles; WindowInfo holds the client origin and size. */
export function clientRectFromWindowPos(
    window: WindowInfo, x: number, y: number, cx: number, cy: number,
): { x: number; y: number; width: number; height: number } {
    if ((window.style & 0x40000000) !== 0) return { x, y, width: cx, height: cy };
    const frame = windowFrame(window);
    return {
        x: x + frame.padSide,
        y: y + frame.padTop,
        width: Math.max(0, cx - frame.padSide * 2),
        height: Math.max(0, cy - frame.padTop - frame.padBottom),
    };
}

/** Inverse of clientRectFromWindowPos: the window rectangle around a stored client rect. */
export function windowRectFromClientRect(
    window: WindowInfo, x: number, y: number,
): { left: number; top: number; right: number; bottom: number } {
    const frame = windowFrame(window);
    return {
        left: x - frame.padSide,
        top: y - frame.padTop,
        right: x + window.width + frame.padSide,
        bottom: y + window.height + frame.padBottom,
    };
}

// Win32 WM_NCHITTEST hit-test result codes (WinUser.h).
const HTTRANSPARENT = -1;
const HTNOWHERE = 0;
const HTCLIENT = 1;
const HTCAPTION = 2;
const HTMENU = 5;
const HTLEFT = 10;
const HTRIGHT = 11;
const HTTOP = 12;
const HTTOPLEFT = 13;
const HTTOPRIGHT = 14;
const HTBOTTOM = 15;
const HTBOTTOMLEFT = 16;
const HTBOTTOMRIGHT = 17;
const HTBORDER = 18;

/**
 * DefWindowProc's WM_NCHITTEST (WinUser.h / MSDN WM_NCHITTEST contract).
 *
 * lParam packs signed 16-bit screen coordinates (GET_X_LPARAM / GET_Y_LPARAM).
 * Uses the same windowRectFromClientRect / getWindowFrameMetrics geometry as
 * GetWindowRect and AdjustWindowRectEx so hit zones and drawn frames agree.
 * System-control transparent classes (Static without SS_NOTIFY, Button with
 * BS_GROUPBOX) return HTTRANSPARENT, matching WindowManager.isHitTransparent.
 */
export function defWindowProcNcHitTest(win: WindowInfo | undefined, lParam: number): number {
    if (!win) return HTNOWHERE;
    const ptX = (lParam << 16) >> 16;
    const ptY = lParam >> 16;

    const abs = getAbsoluteWindowPosition(win);
    const cLeft = abs.x;
    const cTop = abs.y;
    const cRight = abs.x + win.width;
    const cBottom = abs.y + win.height;
    const wRect = windowRectFromClientRect(win, abs.x, abs.y);

    if (ptX < wRect.left || ptX >= wRect.right || ptY < wRect.top || ptY >= wRect.bottom) {
        return HTNOWHERE;
    }

    const style = win.style >>> 0;
    if (win.isSystemControl) {
        const cls = (win.systemControlClass ?? '').trim().toLowerCase();
        if (cls === 'static' && (style & 0x0100 /* SS_NOTIFY */) === 0) return HTTRANSPARENT;
        if (cls === 'button' && (style & 0x000F /* BS_TYPEMASK */) === 0x0007 /* BS_GROUPBOX */) {
            return HTTRANSPARENT;
        }
    }

    if (ptX >= cLeft && ptX < cRight && ptY >= cTop && ptY < cBottom) {
        return HTCLIENT;
    }

    const exStyle = (win.exStyle ?? 0) >>> 0;
    const frame = getWindowFrameMetrics(style, exStyle, !!win.hMenu);
    const onLeft = ptX < wRect.left + frame.padSide;
    const onRight = ptX >= wRect.right - frame.padSide;
    const onTop = ptY < wRect.top + frame.borderY;
    const onBottom = ptY >= wRect.bottom - frame.padBottom;

    if (onLeft || onRight || onTop || onBottom) {
        const canSize = (style & 0x00040000 /* WS_THICKFRAME */) !== 0
            && (style & 0x01000000 /* WS_MAXIMIZE */) === 0
            && (style & 0x20000000 /* WS_MINIMIZE */) === 0;
        if (!canSize) return HTBORDER;
        const cornerX = Math.max(frame.padSide, 18);
        const cornerY = Math.max(frame.borderY, 18);
        if (onTop) {
            if (ptX < wRect.left + cornerX) return HTTOPLEFT;
            if (ptX >= wRect.right - cornerX) return HTTOPRIGHT;
            return HTTOP;
        }
        if (onBottom) {
            if (ptX < wRect.left + cornerX) return HTBOTTOMLEFT;
            if (ptX >= wRect.right - cornerX) return HTBOTTOMRIGHT;
            return HTBOTTOM;
        }
        if (onLeft) {
            if (ptY < wRect.top + cornerY) return HTTOPLEFT;
            if (ptY >= wRect.bottom - cornerY) return HTBOTTOMLEFT;
            return HTLEFT;
        }
        if (ptY < wRect.top + cornerY) return HTTOPRIGHT;
        if (ptY >= wRect.bottom - cornerY) return HTBOTTOMRIGHT;
        return HTRIGHT;
    }

    if (win.hMenu && ptY >= cTop - MENU_BAR_HEIGHT && ptY < cTop) {
        return HTMENU;
    }
    if ((style & 0x00C00000 /* WS_CAPTION */) === 0x00C00000) {
        return HTCAPTION;
    }
    return HTBORDER;
}

function windowRectOnScreen(window: WindowInfo): { left: number; top: number; right: number; bottom: number } {
    const { x, y } = getAbsoluteWindowPosition(window);
    return windowRectFromClientRect(window, x, y);
}

function writeWindowPlacement(
    lpwndpl: number,
    length: number,
    flags: number,
    showCmd: number,
    ptMinX: number,
    ptMinY: number,
    ptMaxX: number,
    ptMaxY: number,
    normalLeft: number,
    normalTop: number,
    normalRight: number,
    normalBottom: number,
): boolean {
    return (
        Mem.writeUint32(lpwndpl + 0, length) &&
        Mem.writeUint32(lpwndpl + 4, flags >>> 0) &&
        Mem.writeUint32(lpwndpl + 8, showCmd >>> 0) &&
        Mem.writeUint32(lpwndpl + 12, ptMinX >>> 0) &&
        Mem.writeUint32(lpwndpl + 16, ptMinY >>> 0) &&
        Mem.writeUint32(lpwndpl + 20, ptMaxX >>> 0) &&
        Mem.writeUint32(lpwndpl + 24, ptMaxY >>> 0) &&
        writeRect(lpwndpl + 28, normalLeft, normalTop, normalRight, normalBottom)
    );
}

export function registerWindowGeometryExports(
    exports: Record<string, ThunkImplementation>,
    host: WindowGeometryHost,
): void {
    const ERROR_INVALID_PARAMETER = 87;
    const ERROR_INVALID_WINDOW_HANDLE = 1400;

    function applyOuterRectScreenToWindow(
        hWnd: number,
        window: WindowInfo,
        outerLeft: number,
        outerTop: number,
        outerRight: number,
        outerBottom: number,
        bRepaint: boolean,
    ): void {
        const style = window.style >>> 0;
        const exStyle = (window.exStyle ?? 0) >>> 0;
        const hasMenu = ((style & 0x40000000) === 0) && !!window.hMenu;
        const frame = getWindowFrameMetrics(style, exStyle, hasMenu);
        const clientW = Math.max(1, (outerRight - outerLeft) - frame.padSide * 2);
        const clientH = Math.max(1, (outerBottom - outerTop) - frame.padTop - frame.padBottom);
        const clientScreenX = outerLeft + frame.padSide;
        const clientScreenY = outerTop + frame.padTop;

        const oldOrigin = getAbsoluteWindowPosition(window);
        const moving = clientScreenX !== oldOrigin.x || clientScreenY !== oldOrigin.y;
        const resizing = clientW !== window.width || clientH !== window.height;

        const WS_CHILD = 0x40000000;
        if ((style & WS_CHILD) !== 0 && window.parent) {
            const parentOrigin = getAbsoluteWindowPosition(windows.get(window.parent)!);
            window.x = clientScreenX - parentOrigin.x;
            window.y = clientScreenY - parentOrigin.y;
        } else {
            window.x = clientScreenX;
            window.y = clientScreenY;
        }
        window.width = clientW;
        window.height = clientH;
        // The combobox class proc answers a size change by shrinking back to its closed
        // height, so a MoveWindow that budgets room for the dropped list must not leave
        // a full-height sunken box behind (see applyComboBoxClosedHeight).
        applyComboBoxClosedHeight(window);

        const wmWin = System.getInstance().windowManager.getWindow(hWnd);
        if (wmWin) {
            wmWin.rect.x = window.x;
            wmWin.rect.y = window.y;
            wmWin.rect.w = window.width;
            wmWin.rect.h = window.height;
        }

        if (moving || resizing) syncWindowDCsToGeometry(hWnd);

        if (bRepaint && window.visible) {
            invalidateWindow(hWnd, null, true);
            System.getInstance().windowManager.postMessage(hWnd, WM_PAINT, 0, 0);
        }

        if (moving || resizing) {
            host.repaintParentDialogIfSystemControlGeometryChanged(window, moving, resizing);
            if (window.visible && window.nativeClassName === '#32770') {
                repaintDialogOverlayIfVisible(hWnd);
            }
        }
    }

    exports['GetWindowPlacement'] = (ctx, mem, args) => {
        const hWnd = args[0] >>> 0;
        const lpwndpl = args[1] >>> 0;
        const system = System.getInstance();

        Logger.verbose(LogCategory.USER32, `GetWindowPlacement(0x${hWnd.toString(16)}, 0x${lpwndpl.toString(16)})`);

        if (!lpwndpl) {
            system.scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        const length = Mem.readUint32(lpwndpl);
        if (length === null || length < SIZEOF_WINDOWPLACEMENT) {
            system.scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        const window = windows.get(hWnd);
        if (!window) {
            system.scheduler.setLastError(ERROR_INVALID_WINDOW_HANDLE);
            return 0;
        }

        const stored = windowPlacements.get(hWnd);
        const outer = stored
            ? {
                left: stored.normalLeft,
                top: stored.normalTop,
                right: stored.normalRight,
                bottom: stored.normalBottom,
            }
            : windowRectOnScreen(window);

        const showCmd = stored?.showCmd ?? (window.visible ? SW_SHOWNORMAL : SW_HIDE);
        const flags = stored?.flags ?? 0;
        const ptMinX = stored?.ptMinX ?? -1;
        const ptMinY = stored?.ptMinY ?? -1;
        const ptMaxX = stored?.ptMaxX ?? -1;
        const ptMaxY = stored?.ptMaxY ?? -1;

        const ok = writeWindowPlacement(
            lpwndpl,
            SIZEOF_WINDOWPLACEMENT,
            flags,
            showCmd,
            ptMinX,
            ptMinY,
            ptMaxX,
            ptMaxY,
            outer.left,
            outer.top,
            outer.right,
            outer.bottom,
        );
        system.scheduler.setLastError(ok ? 0 : ERROR_INVALID_PARAMETER);
        return ok ? 1 : 0;
    };

    exports['SetWindowPlacement'] = (ctx, mem, args) => {
        const hWnd = args[0] >>> 0;
        const lpwndpl = args[1] >>> 0;
        const system = System.getInstance();

        Logger.verbose(LogCategory.USER32, `SetWindowPlacement(0x${hWnd.toString(16)}, 0x${lpwndpl.toString(16)})`);

        if (!lpwndpl) {
            system.scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        const length = Mem.readUint32(lpwndpl);
        if (length === null || length < SIZEOF_WINDOWPLACEMENT) {
            system.scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        const window = windows.get(hWnd);
        if (!window) {
            system.scheduler.setLastError(ERROR_INVALID_WINDOW_HANDLE);
            return 0;
        }

        const flags = Mem.readUint32(lpwndpl + 4) ?? 0;
        const showCmd = Mem.readUint32(lpwndpl + 8) ?? SW_SHOWNORMAL;
        const ptMinX = Mem.readInt32(lpwndpl + 12) ?? -1;
        const ptMinY = Mem.readInt32(lpwndpl + 16) ?? -1;
        const ptMaxX = Mem.readInt32(lpwndpl + 20) ?? -1;
        const ptMaxY = Mem.readInt32(lpwndpl + 24) ?? -1;
        const normalLeft = Mem.readInt32(lpwndpl + 28);
        const normalTop = Mem.readInt32(lpwndpl + 32);
        const normalRight = Mem.readInt32(lpwndpl + 36);
        const normalBottom = Mem.readInt32(lpwndpl + 40);
        if (normalLeft === null || normalTop === null || normalRight === null || normalBottom === null) {
            system.scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        windowPlacements.set(hWnd, {
            flags,
            showCmd,
            ptMinX,
            ptMinY,
            ptMaxX,
            ptMaxY,
            normalLeft,
            normalTop,
            normalRight,
            normalBottom,
        });

        const applyNormalPosition =
            showCmd === SW_SHOWNORMAL ||
            showCmd === SW_RESTORE ||
            showCmd === SW_SHOW;

        return host.applyWindowPlacement(
            ctx,
            mem,
            hWnd,
            showCmd,
            applyNormalPosition
                ? { left: normalLeft, top: normalTop, right: normalRight, bottom: normalBottom }
                : null,
        );
    };
}

export type SavedWindowPlacement = [hwnd: number, placement: StoredWindowPlacement];

export function captureWindowPlacements(): SavedWindowPlacement[] {
    return [...windowPlacements].map(([h, p]) => [h, { ...p }]);
}

export function restoreWindowPlacements(rows: readonly SavedWindowPlacement[]): void {
    windowPlacements.clear();
    for (const [h, p] of rows) windowPlacements.set(h, { ...p });
}
