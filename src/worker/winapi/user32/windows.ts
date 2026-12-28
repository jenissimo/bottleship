/** Where windows are, and which one is visible, active or has the keyboard. Programs ask this every frame. */
import { ERROR_INVALID_PARAMETER, ERROR_INVALID_WINDOW_HANDLE, ERROR_NOACCESS } from "../../core/thunking/thunk-errors";
import { USER_DEFAULT_SCREEN_DPI } from "../../modules/user32/monitor";
import { clientOrigin, hasVisibleStyle, isWindow, virtualScreenHeight, virtualScreenWidth, windows } from "../../modules/user32/shared-state";
import { getWindowFrameMetrics, windowFrame } from "../../modules/user32/window-geometry";
import { DESKTOP_HWND } from "../../runtime/windowing/window-manager";
import { fail, type GuestMemory, type SharedExports } from "../guest";
import type { UserGuest } from "./user-guest";
import { ICON } from "./window-pos";

const WS_MINIMIZE = 0x20000000;
const RECT_SIZE = 16, POINT_SIZE = 8;

// The same on both ABIs.
const WINDOWINFO_SIZE = 60, RC_WINDOW = 4, RC_CLIENT = 20, STYLE = 36, EX_STYLE = 40, STATUS = 44, BORDERS_X = 48, BORDERS_Y = 52,
    CLASS_ATOM = 56, CREATOR_VERSION = 58;
const WS_ACTIVECAPTION = 1, WINDOWS_4 = 0x400;

// @transient(only during one call)
const from = { x: 0, y: 0 };
// @transient(only during one call)
const to = { x: 0, y: 0 };

function writeRect(memory: GuestMemory, address: number, left: number, top: number, right: number, bottom: number): void {
    const view = memory.data();
    view.setInt32(address, left, true);
    view.setInt32(address + 4, top, true);
    view.setInt32(address + 8, right, true);
    view.setInt32(address + 12, bottom, true);
}

function putRect(guest: UserGuest, address: number, left: number, top: number, right: number, bottom: number): number {
    if (!guest.memory.writable(address, RECT_SIZE)) return fail(guest, ERROR_NOACCESS);
    writeRect(guest.memory, address, left, top, right, bottom);
    return 1;
}

function getClientRect(guest: UserGuest, hwnd: number, rect: number): number {
    // Many programs read the size of the screen from the desktop window. It has no frame.
    if (hwnd === DESKTOP_HWND) return putRect(guest, rect, 0, 0, virtualScreenWidth(), virtualScreenHeight());
    const window = windows.get(hwnd);
    if (!window) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    if ((window.style & WS_MINIMIZE) !== 0) return putRect(guest, rect, 0, 0, 0, 0);
    return putRect(guest, rect, 0, 0, window.width, window.height);
}

function getWindowRect(guest: UserGuest, hwnd: number, rect: number): number {
    if (hwnd === DESKTOP_HWND) return putRect(guest, rect, 0, 0, virtualScreenWidth(), virtualScreenHeight());
    const window = windows.get(hwnd);
    if (!window) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    if ((window.style & WS_MINIMIZE) !== 0) return putRect(guest, rect, ICON.x, ICON.y, ICON.x + ICON.cx, ICON.y + ICON.cy);
    const { x, y } = clientOrigin(window, from), { padSide, padTop, padBottom } = windowFrame(window);
    return putRect(guest, rect, x - padSide, y - padTop, x + window.width + padSide, y + window.height + padBottom);
}

function getWindowInfo(guest: UserGuest, hwnd: number, info: number): number {
    const { memory } = guest;
    if (!memory.writable(info, WINDOWINFO_SIZE)) return fail(guest, ERROR_NOACCESS);
    if (memory.u32(info) < WINDOWINFO_SIZE) return fail(guest, ERROR_INVALID_PARAMETER);
    const window = windows.get(hwnd);
    if (!window) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    const { x, y } = clientOrigin(window, from), { padSide, padTop, padBottom } = windowFrame(window);
    const right = x + window.width, bottom = y + window.height, view = memory.data();
    if ((window.style & WS_MINIMIZE) !== 0) {
        writeRect(memory, info + RC_WINDOW, ICON.x, ICON.y, ICON.x + ICON.cx, ICON.y + ICON.cy);
        writeRect(memory, info + RC_CLIENT, ICON.x, ICON.y, ICON.x, ICON.y);
    } else {
        writeRect(memory, info + RC_WINDOW, x - padSide, y - padTop, right + padSide, bottom + padBottom);
        writeRect(memory, info + RC_CLIENT, x, y, right, bottom);
    }
    view.setUint32(info + STYLE, window.style, true);
    view.setUint32(info + EX_STYLE, window.exStyle ?? 0, true);
    view.setUint32(info + STATUS, guest.windows.getActiveHwnd() === hwnd ? WS_ACTIVECAPTION : 0, true);
    view.setUint32(info + BORDERS_X, padSide, true);
    view.setUint32(info + BORDERS_Y, padBottom, true);
    view.setUint16(info + CLASS_ATOM, window.classId ?? 0, true);
    view.setUint16(info + CREATOR_VERSION, WINDOWS_4, true);
    return 1;
}

/** The screen itself for NULL and the desktop. False for a window that does not exist. */
function originOf(guest: UserGuest, hwnd: number, out: typeof from): boolean {
    out.x = out.y = 0;
    if (hwnd === 0 || hwnd === DESKTOP_HWND) return true;
    const window = windows.get(hwnd);
    if (window) clientOrigin(window, out);
    else fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    return window !== undefined;
}

function movePoints(guest: UserGuest, points: number, count: number, x: number, y: number): boolean {
    if (!guest.memory.writable(points, count * POINT_SIZE)) return fail(guest, ERROR_NOACCESS) !== 0;
    const view = guest.memory.data();
    for (let at = points, end = points + count * POINT_SIZE; at < end; at += POINT_SIZE) {
        view.setInt32(at, view.getInt32(at, true) + x, true);
        view.setInt32(at + 4, view.getInt32(at + 4, true) + y, true);
    }
    return true;
}

function clientToScreen(guest: UserGuest, hwnd: number, point: number): number {
    if (hwnd === 0) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    return +(originOf(guest, hwnd, from) && movePoints(guest, point, 1, from.x, from.y));
}

function screenToClient(guest: UserGuest, hwnd: number, point: number): number {
    if (hwnd === 0) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    return +(originOf(guest, hwnd, from) && movePoints(guest, point, 1, -from.x, -from.y));
}

/** Answers with the distance: x in the low word, y in the high word. */
function mapWindowPoints(guest: UserGuest, source: number, target: number, points: number, count: number): number {
    if (!originOf(guest, source, from) || !originOf(guest, target, to)) return 0;
    const x = from.x - to.x, y = from.y - to.y;
    if (count !== 0 && !movePoints(guest, points, count, x, y)) return 0;
    return ((x & 0xffff) | (y << 16)) >>> 0;
}

function adjustWindowRect(guest: UserGuest, rect: number, style: number, menu: number, exStyle = 0, dpi = USER_DEFAULT_SCREEN_DPI): number {
    if (!guest.memory.writable(rect, RECT_SIZE)) return fail(guest, ERROR_NOACCESS);
    const { padSide, padTop, padBottom } = getWindowFrameMetrics(style, exStyle, menu !== 0, dpi || USER_DEFAULT_SCREEN_DPI);
    const view = guest.memory.data();
    writeRect(guest.memory, rect, view.getInt32(rect, true) - padSide, view.getInt32(rect + 4, true) - padTop,
        view.getInt32(rect + 8, true) + padSide, view.getInt32(rect + 12, true) + padBottom);
    return 1;
}

export const WINDOW_EXPORTS: SharedExports<UserGuest> = {
    IsWindow: ["h:u", (_guest, hwnd) => +isWindow(hwnd)],
    IsWindowVisible: ["h:u", (_guest, hwnd) => +(windows.has(hwnd) && hasVisibleStyle(windows.get(hwnd)))],
    GetClientRect: ["hp:u", getClientRect],
    GetWindowRect: ["hp:u", getWindowRect],
    GetWindowInfo: ["hp:u", getWindowInfo],
    ClientToScreen: ["hp:u", clientToScreen],
    ScreenToClient: ["hp:u", screenToClient],
    MapWindowPoints: ["hhpu:i", mapWindowPoints],
    AdjustWindowRect: ["puu:u", adjustWindowRect],
    AdjustWindowRectEx: ["puuu:u", adjustWindowRect],
    AdjustWindowRectExForDpi: ["puuuu:u", adjustWindowRect],
    GetForegroundWindow: [":h", guest => guest.windows.getForegroundHwnd()],
    GetActiveWindow: [":h", guest => guest.windows.getActiveHwnd()],
    GetFocus: [":h", guest => guest.windows.getFocusHwnd()],
    GetCapture: [":h", guest => guest.windows.getCaptureHwnd()],
};
