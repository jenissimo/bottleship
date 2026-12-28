/** Showing, hiding, minimizing, maximizing and restoring windows (Wine win32u/window.c, show_window). */
import { takeStartupShowWindow } from "../../core/process-startup-info";
import { ERROR_INVALID_PARAMETER, ERROR_INVALID_WINDOW_HANDLE, ERROR_NOACCESS, ERROR_NOT_ENOUGH_MEMORY } from "../../core/thunking/thunk-errors";
import { WA_ACTIVE, WM_ACTIVATE } from "../../modules/user32/activation-messages";
import { getVirtualScreenRect, hasVisibleStyle, windows, type WindowInfo } from "../../modules/user32/shared-state";
import { getWindowFrameMetrics, windowPlacements, windowRectFromClientRect, type StoredWindowPlacement } from "../../modules/user32/window-geometry";
import { fail } from "../guest";
import { activate, moveFocus, nextActiveWindow } from "./activation";
import { systemMetric } from "./metrics";
import { answering, type Sending, type SendingExports } from "./sending";
import type { WindowGuest } from "./user-guest";
import { ICON, setStyle, setVisible, setWindowPos, SWP, type Place } from "./window-pos";

const WS_POPUP = 0x80000000, WS_CHILD = 0x40000000, WS_MINIMIZE = 0x20000000, WS_VISIBLE = 0x10000000, WS_MAXIMIZE = 0x01000000,
    WS_CAPTION = 0xc00000, WS_BORDER = 0x800000, WS_DLGFRAME = 0x400000, WS_EX_TOOLWINDOW = 0x80;
const WM_MOVE = 3, WM_SIZE = 5, WM_QUERYOPEN = 0x13, WM_SHOWWINDOW = 0x18, WM_GETMINMAXINFO = 0x24;
const SIZE_RESTORED = 0, SIZE_MINIMIZED = 1, SIZE_MAXIMIZED = 2;
const SM_CXMINTRACK = 34, SM_CYMINTRACK = 35, SM_CXMAXTRACK = 59, SM_CYMAXTRACK = 60;
const WPF_SETMINPOSITION = 1, WPF_RESTORETOMAXIMIZED = 2;

const SW = {
    HIDE: 0, SHOWNORMAL: 1, SHOWMINIMIZED: 2, SHOWMAXIMIZED: 3, SHOWNOACTIVATE: 4, SHOW: 5,
    MINIMIZE: 6, SHOWMINNOACTIVE: 7, SHOWNA: 8, RESTORE: 9, SHOWDEFAULT: 10, FORCEMINIMIZE: 11,
} as const;

// WINDOWPLACEMENT and MINMAXINFO hold no pointers.
const WINDOWPLACEMENT_SIZE = 44, MINMAXINFO_SIZE = 40, MAX_SIZE = 8, MAX_POSITION = 16;

const packed = (low: number, high: number): number => ((low & 0xffff) | (high << 16)) >>> 0;

/** The parameters of WM_SIZE and WM_MOVE for the window as it is now. */
export function sizeOf(window: WindowInfo): [state: number, size: number] {
    if ((window.style & WS_MINIMIZE) !== 0) return [SIZE_MINIMIZED, 0];
    return [(window.style & WS_MAXIMIZE) !== 0 ? SIZE_MAXIMIZED : SIZE_RESTORED, packed(window.width, window.height)];
}
export const positionOf = (window: WindowInfo): number =>
    (window.style & WS_MINIMIZE) !== 0 ? packed(ICON.x, ICON.y) : packed(window.x, window.y);

/** What GetWindowPlacement tells. The normal rectangle follows the window while it is neither minimized nor maximized. */
function placementOf(window: WindowInfo): StoredWindowPlacement {
    let placement = windowPlacements.get(window.handle);
    if (placement === undefined) {
        placement = { flags: 0, showCmd: SW.SHOWNORMAL, ptMinX: -1, ptMinY: -1, ptMaxX: -1, ptMaxY: -1,
            normalLeft: 0, normalTop: 0, normalRight: 0, normalBottom: 0 };
        windowPlacements.set(window.handle, placement);
    }
    if ((window.style & (WS_MINIMIZE | WS_MAXIMIZE)) === 0) {
        const { left, top, right, bottom } = windowRectFromClientRect(window, window.x, window.y);
        Object.assign(placement, { normalLeft: left, normalTop: top, normalRight: right, normalBottom: bottom });
    }
    return placement;
}

/** The command that the launcher of the program chose goes to its first main window, in place of an ordinary one. */
function commandFor(window: WindowInfo, command: number): number {
    const kind = window.style & (WS_POPUP | WS_CHILD);
    if (window.parent || (kind !== 0 && (window.style & (WS_POPUP | WS_CHILD | WS_CAPTION)) >>> 0 !== (WS_POPUP | WS_CAPTION) >>> 0)) return command;
    const chosen = takeStartupShowWindow();
    const ordinary = command === SW.SHOW || command === SW.SHOWNORMAL || command === SW.SHOWDEFAULT;
    return chosen !== null && ordinary && chosen >= SW.HIDE && chosen <= SW.FORCEMINIMIZE ? chosen : command;
}

const minimizes = (command: number): boolean =>
    command === SW.SHOWMINIMIZED || command === SW.MINIMIZE || command === SW.SHOWMINNOACTIVE || command === SW.FORCEMINIMIZE;

/** The frame of a maximized window hangs off the edges of the screen, or of its parent's client area. */
function* maximize(guest: WindowGuest, window: WindowInfo, place: Place): Sending {
    const { memory } = guest, placement = placementOf(window), hwnd = window.handle;
    const { style, exStyle = 0 } = window, parent = (style & WS_CHILD) !== 0 ? windows.get(window.parent ?? 0) : undefined;
    const screen = getVirtualScreenRect();
    const frame = getWindowFrameMetrics(style, exStyle, false).padBottom;
    const width = (parent?.width ?? screen.right) + 2 * frame, height = (parent?.height ?? screen.bottom) + 2 * frame;
    const own = placement.ptMaxX !== -1 || placement.ptMaxY !== -1;
    Object.assign(place, { x: own ? placement.ptMaxX : -frame, y: own ? placement.ptMaxY : -frame, cx: width, cy: height });
    if (!guest.receives(hwnd)) return 1;

    const info = guest.allocate(MINMAXINFO_SIZE);
    if (info === 0) return fail(guest, ERROR_NOT_ENOUGH_MEMORY);
    try {
        const tracks = (style & (WS_DLGFRAME | WS_BORDER)) !== 0 && (exStyle & WS_EX_TOOLWINDOW) === 0;
        const { left, top } = windowRectFromClientRect(window, window.x, window.y);
        [left, top, width, height, place.x, place.y,
            tracks ? systemMetric(SM_CXMINTRACK) : 2 * frame, tracks ? systemMetric(SM_CYMINTRACK) : 2 * frame,
            systemMetric(SM_CXMAXTRACK), systemMetric(SM_CYMAXTRACK)].forEach((value, i) => memory.setU32(info + 4 * i, value));
        yield { hwnd, message: WM_GETMINMAXINFO, wParam: 0, lParam: info };
        place.cx = memory.i32(info + MAX_SIZE);
        place.cy = memory.i32(info + MAX_SIZE + 4);
        place.x = memory.i32(info + MAX_POSITION);
        place.y = memory.i32(info + MAX_POSITION + 4);
    } finally {
        guest.release(info);
    }
    return 1;
}

/**
 * Changes the state of the window and finds its new place. The flags of `place` say what of it counts.
 * False when the window is gone.
 */
function* arrange(guest: WindowGuest, window: WindowInfo, command: number, place: Place): Sending<boolean> {
    const manager = guest.windows, hwnd = window.handle, placement = placementOf(window);
    const minimized = (window.style & WS_MINIMIZE) !== 0, maximized = (window.style & WS_MAXIMIZE) !== 0;
    const exists = () => windows.get(hwnd) === window && !window.pendingDestroy;
    const stay = SWP.NOSIZE | SWP.NOMOVE;
    if (minimized) {
        // The program may refuse to be opened.
        if (minimizes(command) || (guest.receives(hwnd) && (yield { hwnd, message: WM_QUERYOPEN, wParam: 0, lParam: 0 }) === 0)) {
            place.flags |= stay;
            return exists();
        }
        if (!exists()) return false;
    }
    if (minimizes(command)) {
        placement.flags = maximized ? WPF_RESTORETOMAXIMIZED : 0;
        if (manager.getFocusHwnd() === hwnd) yield* moveFocus(guest, (window.style & WS_CHILD) !== 0 ? window.parent ?? 0 : 0);
        if (!exists()) return false;
        setStyle(manager, window, WS_MINIMIZE, WS_MAXIMIZE);
        place.flags |= SWP.STATECHANGED | SWP.NOCOPYBITS;
        Object.assign(place, ICON);
        return true;
    }

    const maximizes = command === SW.SHOWMAXIMIZED;
    if (maximizes && maximized && window.visible) {
        place.flags |= stay;
        return true;
    }
    if (maximizes || (minimized && command !== SW.SHOWNOACTIVATE && (placement.flags & WPF_RESTORETOMAXIMIZED) !== 0)) {
        if (!(yield* maximize(guest, window, place)) || !exists()) return false;
        setStyle(manager, window, WS_MAXIMIZE, WS_MINIMIZE);
        placement.flags = minimized ? WPF_RESTORETOMAXIMIZED : placement.flags;
        if (!maximized) place.flags |= SWP.STATECHANGED;
        return true;
    }
    placement.flags &= ~WPF_RESTORETOMAXIMIZED;
    setStyle(manager, window, 0, WS_MINIMIZE | WS_MAXIMIZE);
    place.flags |= SWP.STATECHANGED;
    const { normalLeft: x, normalTop: y, normalRight, normalBottom } = placement;
    Object.assign(place, { x, y, cx: normalRight - x, cy: normalBottom - y });
    return true;
}

function flagsOf(guest: WindowGuest, window: WindowInfo, command: number): number {
    const visible = (window.style & WS_VISIBLE) !== 0, silent = SWP.NOACTIVATE | SWP.NOZORDER;
    const ofChild = (window.style & WS_CHILD) !== 0 ? silent : 0, show = visible ? 0 : SWP.SHOWWINDOW;
    switch (command) {
        // Hiding does not raise a window that lies below the active one.
        case SW.HIDE: return SWP.HIDEWINDOW | ofChild | (guest.windows.getActiveHwnd() === window.handle ? 0 : SWP.NOZORDER);
        case SW.SHOWMINIMIZED: return SWP.SHOWWINDOW | SWP.FRAMECHANGED;
        case SW.MINIMIZE: case SW.SHOWMINNOACTIVE: case SW.FORCEMINIMIZE: return silent | SWP.SHOWWINDOW | SWP.FRAMECHANGED;
        case SW.SHOWMAXIMIZED: return show | SWP.FRAMECHANGED;
        case SW.SHOWNA: return SWP.NOACTIVATE | SWP.SHOWWINDOW | (ofChild & SWP.NOZORDER);
        case SW.SHOW: return show | ofChild;
        case SW.SHOWNOACTIVATE: return show | silent;
        default: return show;
    }
}

function* show(guest: WindowGuest, window: WindowInfo, command: number): Sending {
    const manager = guest.windows, hwnd = window.handle, before = window.style;
    const child = (before & WS_CHILD) !== 0, minimized = (before & WS_MINIMIZE) !== 0, visible = (before & WS_VISIBLE) !== 0;
    const appears = command !== SW.HIDE;
    const exists = () => windows.get(hwnd) === window && !window.pendingDestroy;
    const { left, top, right, bottom } = windowRectFromClientRect(window, window.x, window.y);
    const place: Place = { after: 0, x: left, y: top, cx: right - left, cy: bottom - top, flags: flagsOf(guest, window, command) };

    const opens = command === SW.SHOWNORMAL || command === SW.RESTORE || command === SW.SHOWDEFAULT || command === SW.SHOWNOACTIVATE;
    if (minimizes(command) || command === SW.SHOWMAXIMIZED || (opens && (before & (WS_MINIMIZE | WS_MAXIMIZE)) !== 0)) {
        if (!(yield* arrange(guest, window, command, place))) return +visible;
        if (opens) place.flags |= SWP.FRAMECHANGED;
        const remains = minimizes(command) ? minimized : command === SW.SHOWMAXIMIZED && (before & WS_MAXIMIZE) !== 0;
        if (remains && visible) return +visible;
    } else place.flags |= SWP.NOSIZE | SWP.NOMOVE;
    const changed = (place.flags & SWP.STATECHANGED) !== 0;
    // A child comes to the front only when it opens from an icon or shrinks from its full size.
    if (opens && child && !changed) place.flags |= SWP.NOACTIVATE | SWP.NOZORDER;

    if ((appears !== visible || command === SW.SHOWNA) && command !== SW.SHOWMAXIMIZED && !changed) {
        yield { hwnd, message: WM_SHOWWINDOW, wParam: +appears, lParam: 0 };
        if (!exists()) return +visible;
    }
    const parent = child ? windows.get(window.parent ?? 0) : undefined;
    if (parent && !hasVisibleStyle(parent) && !changed) {
        setVisible(manager, window, appears);
        guest.screen.placed(window, { moved: false, resized: false, shown: appears, hidden: !appears, redraw: false });
    } else yield* setWindowPos(guest, hwnd, place, changed && minimized !== ((window.style & WS_MINIMIZE) !== 0));

    if (!appears || command === SW.MINIMIZE || command === SW.FORCEMINIMIZE) {
        if (manager.getActiveHwnd() === hwnd) yield* activate(guest, nextActiveWindow(guest, hwnd));
        if (!appears && manager.getFocusHwnd() === hwnd) yield* moveFocus(guest, parent?.handle ?? 0);
        if (!appears) return +visible;
    }
    if (!exists()) return +visible;

    // A main window hears of its first size when it is shown first. DefWindowProc has told it already
    // when this call changed the size.
    if (window.sizeMovePending) {
        window.sizeMovePending = false;
        if ((place.flags & SWP.NOCLIENTMOVE) !== 0 && (place.flags & SWP.NOCLIENTSIZE) !== 0) {
            const [state, size] = sizeOf(window);
            yield { hwnd, message: WM_SIZE, wParam: state, lParam: size };
            yield { hwnd, message: WM_MOVE, wParam: 0, lParam: positionOf(window) };
        }
    }
    // A window that was minimized gets the focus itself, and hears WM_ACTIVATE even if it was active all the time.
    if (minimized && (window.style & WS_MINIMIZE) === 0 && !(place.flags & SWP.NOACTIVATE) && exists()) {
        if (manager.getTopLevelAncestor(hwnd) === manager.getActiveHwnd()) yield* moveFocus(guest, hwnd);
        if (!child && exists()) yield { hwnd, message: WM_ACTIVATE, wParam: WA_ACTIVE, lParam: 0, notify: true };
    }
    return +visible;
}

/** ShowWindow. Answers whether the window was visible before. */
export function showWindow(guest: WindowGuest, hwnd: number, asked: number): number | Sending {
    const window = windows.get(hwnd);
    if (window === undefined) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    const command = commandFor(window, asked), visible = (window.style & WS_VISIBLE) !== 0;
    switch (command) {
        case SW.HIDE:
            if (!visible) return 0;
            break;
        case SW.SHOW:
            if (visible) return 1;
            break;
        case SW.SHOWNORMAL: case SW.RESTORE: case SW.SHOWDEFAULT: case SW.SHOWNOACTIVATE:
            if (visible && (window.style & (WS_MINIMIZE | WS_MAXIMIZE)) === 0) return 1;
            break;
        case SW.SHOWMINIMIZED: case SW.SHOWMAXIMIZED: case SW.MINIMIZE: case SW.SHOWMINNOACTIVE: case SW.SHOWNA: case SW.FORCEMINIMIZE:
            break;
        default:
            return +visible;
    }
    return show(guest, window, command);
}

function openIcon(guest: WindowGuest, hwnd: number): number | Sending {
    return windows.has(hwnd) ? answering(showWindow(guest, hwnd, SW.SHOWNORMAL), 1) : fail(guest, ERROR_INVALID_WINDOW_HANDLE);
}

function closeWindow(guest: WindowGuest, hwnd: number): number | Sending {
    const window = windows.get(hwnd);
    if (window === undefined) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    return (window.style & WS_CHILD) !== 0 ? 0 : answering(showWindow(guest, hwnd, SW.MINIMIZE), 1);
}

function getWindowPlacement(guest: WindowGuest, hwnd: number, address: number): number {
    const window = windows.get(hwnd), { memory } = guest;
    if (window === undefined) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    if (!memory.writable(address, WINDOWPLACEMENT_SIZE)) return fail(guest, ERROR_NOACCESS);
    const minimized = (window.style & WS_MINIMIZE) !== 0, maximized = (window.style & WS_MAXIMIZE) !== 0;
    const { flags, ptMinX, ptMinY, ptMaxX, ptMaxY, normalLeft, normalTop, normalRight, normalBottom } = placementOf(window);
    [WINDOWPLACEMENT_SIZE, flags & WPF_RESTORETOMAXIMIZED, minimized ? SW.SHOWMINIMIZED : maximized ? SW.SHOWMAXIMIZED : SW.SHOWNORMAL,
        minimized ? ICON.x : ptMinX, minimized ? ICON.y : ptMinY, ptMaxX, ptMaxY, normalLeft, normalTop, normalRight, normalBottom,
    ].forEach((value, i) => memory.setU32(address + 4 * i, value));
    return 1;
}

function* setPlacement(guest: WindowGuest, window: WindowInfo, given: StoredWindowPlacement): Sending {
    const { flags, showCmd, ptMinX, ptMinY, ptMaxX, ptMaxY, normalLeft, normalTop, normalRight, normalBottom } = given;
    const hwnd = window.handle, placement = placementOf(window), quiet = SWP.NOZORDER | SWP.NOACTIVATE;
    if (flags & WPF_SETMINPOSITION) Object.assign(placement, { ptMinX, ptMinY });
    Object.assign(placement, { ptMaxX, ptMaxY, normalLeft, normalTop, normalRight, normalBottom });
    if ((window.style & (WS_MINIMIZE | WS_MAXIMIZE)) === 0) {
        const cx = normalRight - normalLeft, cy = normalBottom - normalTop;
        yield* setWindowPos(guest, hwnd, { after: 0, x: normalLeft, y: normalTop, cx, cy, flags: quiet });
    } else if ((window.style & WS_MINIMIZE) === 0 && (ptMaxX !== -1 || ptMaxY !== -1)) {
        yield* setWindowPos(guest, hwnd, { after: 0, x: ptMaxX, y: ptMaxY, cx: 0, cy: 0, flags: quiet | SWP.NOSIZE });
    }
    const shown = windows.get(hwnd) === window ? showWindow(guest, hwnd, showCmd) : 0;
    if (typeof shown !== "number") yield* shown;
    if ((window.style & WS_MINIMIZE) !== 0) placement.flags |= flags & WPF_RESTORETOMAXIMIZED;
    return 1;
}

function setWindowPlacement(guest: WindowGuest, hwnd: number, address: number): number | Sending {
    const window = windows.get(hwnd), { memory } = guest;
    if (!memory.readable(address, WINDOWPLACEMENT_SIZE)) return fail(guest, ERROR_NOACCESS);
    if (memory.u32(address) !== WINDOWPLACEMENT_SIZE) return fail(guest, ERROR_INVALID_PARAMETER);
    if (window === undefined) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    const at = (field: number) => memory.i32(address + 4 * field);
    return setPlacement(guest, window, { flags: at(1), showCmd: at(2), ptMinX: at(3), ptMinY: at(4), ptMaxX: at(5), ptMaxY: at(6),
        normalLeft: at(7), normalTop: at(8), normalRight: at(9), normalBottom: at(10) });
}

const hasStyle = (bit: number) => (guest: WindowGuest, hwnd: number): number => {
    const window = windows.get(hwnd);
    return window === undefined ? fail(guest, ERROR_INVALID_WINDOW_HANDLE) : +((window.style & bit) !== 0);
};

export const SHOW_WINDOW_EXPORTS: SendingExports<WindowGuest> = {
    ShowWindow: ["hi:u", showWindow],
    ShowWindowAsync: ["hi:u", showWindow],
    OpenIcon: ["h:u", openIcon],
    CloseWindow: ["h:u", closeWindow],
    IsIconic: ["h:u", hasStyle(WS_MINIMIZE)],
    IsZoomed: ["h:u", hasStyle(WS_MAXIMIZE)],
    GetWindowPlacement: ["hp:u", getWindowPlacement],
    SetWindowPlacement: ["hp:u", setWindowPlacement],
};
