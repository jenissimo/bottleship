/** Where a window is, how large it is and what lies above it (Wine win32u/window.c). */
import { isWindowInitInProgress } from "../../modules/user32/activation-messages";
import { invalidateWindow } from "../../modules/user32/paint-region";
import {
    clientOrigin, getZOrderWindow, isEffectivelyVisible, isWindowPosZOrderRequestValid, reorderChildInParent, windows, type WindowInfo,
} from "../../modules/user32/shared-state";
import { clientRectFromWindowPos, getWindowFrameMetrics, windowRectFromClientRect, type FramedWindow } from "../../modules/user32/window-geometry";
import { ERROR_INVALID_PARAMETER, ERROR_INVALID_WINDOW_HANDLE, ERROR_NOT_ENOUGH_MEMORY } from "../../core/thunking/thunk-errors";
import type { WindowManager } from "../../runtime/windowing/window-manager";
import { fail, readHandle, type GuestMemory } from "../guest";
import { struct } from "../struct";
import { activate } from "./activation";
import type { Sending, SendingExports } from "./sending";
import type { WindowGuest } from "./user-guest";

export const SWP = {
    NOSIZE: 1, NOMOVE: 2, NOZORDER: 4, NOREDRAW: 8, NOACTIVATE: 0x10, FRAMECHANGED: 0x20, SHOWWINDOW: 0x40, HIDEWINDOW: 0x80,
    NOCOPYBITS: 0x100, NOOWNERZORDER: 0x200, NOSENDCHANGING: 0x400,
    // Only Windows itself sets these three.
    NOCLIENTSIZE: 0x800, NOCLIENTMOVE: 0x1000, STATECHANGED: 0x8000,
} as const;
const NO_CLIENT_CHANGE = SWP.NOCLIENTSIZE | SWP.NOCLIENTMOVE;

const WS_CHILD = 0x40000000, WS_MINIMIZE = 0x20000000, WS_VISIBLE = 0x10000000, WS_EX_TOPMOST = 8;
const HWND_TOP = 0, HWND_BOTTOM = 1, HWND_TOPMOST = -1, HWND_NOTOPMOST = -2;
const WM_CHILDACTIVATE = 0x22, WM_WINDOWPOSCHANGING = 0x46, WM_WINDOWPOSCHANGED = 0x47;
const ERROR_INVALID_DWP_HANDLE = 1405;

export const WINDOWPOS = struct({ hwnd: "ptr", after: "ptr", x: "i32", y: "i32", cx: "i32", cy: "i32", flags: "u32" });

/** A request to SetWindowPos. The rectangle is the one of the whole window, relative to the parent for a child. */
export interface Place { after: number; x: number; y: number; cx: number; cy: number; flags: number }

/** Where a minimized window is: SM_CXMINIMIZED by SM_CYMINIMIZED, far from the screen. */
export const ICON = Object.freeze({ x: -32000, y: -32000, cx: 160, cy: 24 });

const within = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value));

function limit(place: Place): void {
    place.x = within(place.x, -32768, 32767);
    place.y = within(place.y, -32768, 32767);
    place.cx = within(place.cx, 0, 32767);
    place.cy = within(place.cy, 0, 32767);
}

function write(memory: GuestMemory, address: number, hwnd: number, place: Place): void {
    const at = WINDOWPOS[memory.pointerSize];
    memory.setPointer(address + at.hwnd, hwnd);
    memory.setPointer(address + at.after, place.after | 0);
    memory.setU32(address + at.x, place.x);
    memory.setU32(address + at.y, place.y);
    memory.setU32(address + at.cx, place.cx);
    memory.setU32(address + at.cy, place.cy);
    memory.setU32(address + at.flags, place.flags);
}

function read(memory: GuestMemory, address: number, place: Place): void {
    const at = WINDOWPOS[memory.pointerSize];
    place.after = readHandle(memory, address + at.after);
    place.x = memory.i32(address + at.x);
    place.y = memory.i32(address + at.y);
    place.cx = memory.i32(address + at.cx);
    place.cy = memory.i32(address + at.cy);
    place.flags = memory.u32(address + at.flags);
    limit(place);
}

/** The window manager keeps the styles of an i386 window a second time. */
export function setStyle(manager: WindowManager, window: WindowInfo, set: number, clear: number): void {
    const object = manager.getWindow(window.handle);
    window.style = ((window.style | set) & ~clear) >>> 0;
    if (object) object.style = ((object.style | set) & ~clear) >>> 0;
}

export function setVisible(manager: WindowManager, window: WindowInfo, visible: boolean): void {
    const object = manager.getWindow(window.handle);
    setStyle(manager, window, visible ? WS_VISIBLE : 0, visible ? 0 : WS_VISIBLE);
    window.visible = visible;
    if (object) object.visible = visible;
    // Hidden again before WM_INITDIALOG has returned: the dialog owes nobody an activation.
    if (!visible && window.dialogInitInProgress === "activate") window.dialogInitInProgress = "modeless";
}

function setClient(manager: WindowManager, window: WindowInfo, x: number, y: number, width: number, height: number): void {
    const object = manager.getWindow(window.handle);
    window.x = x;
    window.y = y;
    window.width = width;
    window.height = height;
    if (!object) return;
    object.rect.x = x;
    object.rect.y = y;
    object.rect.w = width;
    object.rect.h = height;
}

/** Whether the window already is where `after` asks it to be. Children are not looked at. */
function isInPlace(manager: WindowManager, hwnd: number, after: number): boolean {
    const topmost = ((manager.getWindow(hwnd)?.exStyle ?? 0) & WS_EX_TOPMOST) !== 0;
    switch (after | 0) {
        case HWND_TOP: return getZOrderWindow(hwnd, "first") === hwnd;
        case HWND_BOTTOM: return !topmost && getZOrderWindow(hwnd, "last") === hwnd;
        case HWND_TOPMOST: return topmost && getZOrderWindow(hwnd, "first") === hwnd;
        case HWND_NOTOPMOST: return !topmost;
        default: return after === hwnd || getZOrderWindow(hwnd, "prev") === after;
    }
}

function order(manager: WindowManager, window: WindowInfo, place: Place, activates: boolean): void {
    const hwnd = window.handle, child = (window.style & WS_CHILD) !== 0;
    if (!isWindowPosZOrderRequestValid(window, place.after, place.flags)) {
        // HWND_TOPMOST belongs to the order of the desktop. Programs that ask for it with a child give
        // desktop coordinates too.
        const parent = child && place.after >>> 0 >= HWND_NOTOPMOST >>> 0 ? windows.get(window.parent ?? 0) : undefined;
        if (parent && !(place.flags & SWP.NOMOVE)) {
            const { x, y } = clientOrigin(parent, { x: 0, y: 0 });
            place.x -= x;
            place.y -= y;
        }
        place.flags |= SWP.NOZORDER;
    }
    if (activates && ((place.flags & SWP.NOZORDER) || (place.after | 0) >= 0)) {
        place.after = HWND_TOP;
        place.flags &= ~SWP.NOZORDER;
    }
    if (place.flags & SWP.NOZORDER) return;
    if (child) reorderChildInParent(hwnd, place.after | 0);
    else if (isInPlace(manager, hwnd, place.after)) place.flags |= SWP.NOZORDER;
    else {
        manager.setWindowZOrder(hwnd, place.after | 0);
        const topmost = (manager.getWindow(hwnd)?.exStyle ?? 0) & WS_EX_TOPMOST;
        window.exStyle = (((window.exStyle ?? 0) & ~WS_EX_TOPMOST) | topmost) >>> 0;
    }
}

/**
 * Carries the request out, and leaves in `place` what WM_WINDOWPOSCHANGED tells. A minimized window
 * keeps the rectangle that it goes back to. `iconic` says that it becomes minimized or stops being so:
 * that is a new place and a new size to the program, whatever the rectangle.
 */
function apply(guest: WindowGuest, window: FramedWindow, place: Place, iconic: boolean): void {
    const manager = guest.windows, { screen } = guest, hwnd = window.handle;
    const child = (window.style & WS_CHILD) !== 0, minimized = (window.style & WS_MINIMIZE) !== 0, visible = (window.style & WS_VISIBLE) !== 0;
    if (visible) place.flags &= ~SWP.SHOWWINDOW;
    else {
        place.flags &= ~SWP.HIDEWINDOW;
        if (!(place.flags & SWP.SHOWWINDOW)) place.flags |= SWP.NOREDRAW;
    }
    const shown = (place.flags & SWP.SHOWWINDOW) !== 0, hidden = (place.flags & SWP.HIDEWINDOW) !== 0;
    order(manager, window, place, !child && !minimized && (visible || shown) && !(place.flags & (SWP.NOACTIVATE | SWP.HIDEWINDOW)));

    const { x, y, width, height } = window, old = windowRectFromClientRect(window, x, y);
    // Another style changes the frame here, and the window keeps its outer rectangle.
    if (window.frame && (place.flags & SWP.FRAMECHANGED)) {
        window.frame = getWindowFrameMetrics(window.style, window.exStyle ?? 0, !!window.hMenu);
    }
    const stays = minimized || (place.flags & SWP.NOMOVE) !== 0, keeps = minimized || (place.flags & SWP.NOSIZE) !== 0;
    const client = clientRectFromWindowPos(window, stays ? old.left : place.x, stays ? old.top : place.y,
        keeps ? old.right - old.left : place.cx, keeps ? old.bottom - old.top : place.cy);
    const moved = client.x !== x || client.y !== y, resized = client.width !== width || client.height !== height;
    const redraw = !(place.flags & SWP.NOREDRAW);

    // Hidden first: what lies below is painted again at once, and would bring the window back.
    if (hidden) setVisible(manager, window, false);
    if (hidden || (minimized && iconic)) screen.uncover(window, false);
    else if ((moved || resized) && redraw && isEffectivelyVisible(window)) screen.uncover(window, true);
    setClient(manager, window, client.x, client.y, client.width, client.height);
    if (shown) setVisible(manager, window, true);

    const now = windowRectFromClientRect(window, client.x, client.y);
    if (!iconic) {
        if (!moved) place.flags |= SWP.NOCLIENTMOVE;
        if (!resized) place.flags |= SWP.NOCLIENTSIZE;
        if (now.left === old.left && now.top === old.top) place.flags |= SWP.NOMOVE;
        if (now.right - now.left === old.right - old.left && now.bottom - now.top === old.bottom - old.top) place.flags |= SWP.NOSIZE;
    }
    if (minimized) Object.assign(place, ICON);
    else Object.assign(place, { x: now.left, y: now.top, cx: now.right - now.left, cy: now.bottom - now.top });

    screen.placed(window, { moved, resized, shown, hidden, redraw });
    if (!child && (moved || resized || shown || hidden || iconic)) screen.refresh();
    const reordered = !(place.flags & SWP.NOZORDER);
    if (redraw && window.parent && visible && (hidden || moved || resized || reordered)) {
        invalidateWindow(window.parent, { left: x, top: y, right: x + width, bottom: y + height }, true);
    }
    if (redraw && window.visible && !minimized && (shown || moved || resized || iconic || (place.flags & SWP.FRAMECHANGED))) {
        invalidateWindow(hwnd, null, true);
    }
}

/** The program hears of nothing when the window stays as it was. */
const changesNothing = (flags: number): boolean =>
    (flags & (NO_CLIENT_CHANGE | SWP.NOSIZE | SWP.NOMOVE | SWP.NOZORDER | SWP.FRAMECHANGED | SWP.SHOWWINDOW | SWP.HIDEWINDOW)) ===
        (NO_CLIENT_CHANGE | SWP.NOSIZE | SWP.NOMOVE | SWP.NOZORDER);

/** A window that is still being created, and a dialog before WM_INITDIALOG has returned, hears of it when that is over. */
function* activateShown(guest: WindowGuest, window: WindowInfo): Sending<void> {
    if (!isWindowInitInProgress(window.handle)) yield* activate(guest, window.handle);
    else if (window.dialogInitInProgress === "modeless" && guest.windows.getActiveHwnd() !== window.handle) {
        window.dialogInitInProgress = "activate";
    }
}

/** SetWindowPos. `place` holds in the end what WM_WINDOWPOSCHANGED told, also when nobody heard it. See `apply` for `iconic`. */
export function* setWindowPos(guest: WindowGuest, hwnd: number, place: Place, iconic = false): Sending {
    const window = windows.get(hwnd), { memory } = guest;
    if (window === undefined) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    const exists = () => windows.get(hwnd) === window && !window.pendingDestroy;
    limit(place);
    const hears = guest.receives(hwnd), address = hears ? guest.allocate(WINDOWPOS[memory.pointerSize].size) : 0;
    if (hears && address === 0) return fail(guest, ERROR_NOT_ENOUGH_MEMORY);
    try {
        if (hears && !(place.flags & SWP.NOSENDCHANGING)) {
            write(memory, address, hwnd, place);
            yield { hwnd, message: WM_WINDOWPOSCHANGING, wParam: 0, lParam: address };
            if (!exists()) return 0;
            read(memory, address, place);
        }
        apply(guest, window, place, iconic);
        const appears = window.visible && (iconic || (place.flags & SWP.SHOWWINDOW) !== 0);
        if (!(place.flags & (SWP.NOACTIVATE | SWP.HIDEWINDOW))) {
            if ((window.style & WS_CHILD) !== 0) yield { hwnd, message: WM_CHILDACTIVATE, wParam: 0, lParam: 0 };
            else if (window.visible && !(window.style & WS_MINIMIZE)) yield* activateShown(guest, window);
        }
        if (hears && exists() && !changesNothing(place.flags)) {
            write(memory, address, hwnd, place);
            yield { hwnd, message: WM_WINDOWPOSCHANGED, wParam: 0, lParam: address };
        }
        if (exists()) guest.screen.paint(window, appears);
        return 1;
    } finally {
        if (address !== 0) guest.release(address);
    }
}

function moveWindow(guest: WindowGuest, hwnd: number, x: number, y: number, cx: number, cy: number, repaint: number): Sending {
    return setWindowPos(guest, hwnd, { after: 0, x, y, cx, cy, flags: SWP.NOZORDER | SWP.NOACTIVATE | (repaint ? 0 : SWP.NOREDRAW) });
}

export interface DeferredWindowPosEntry {
    hWnd: number; hWndInsertAfter: number; x: number; y: number; cx: number; cy: number; uFlags: number;
}
export type DeferredWindowPositions = Array<[number, DeferredWindowPosEntry[]]>;

// @participant(user32)
const batches = new Map<number, DeferredWindowPosEntry[]>();
// @participant(user32)
let nextBatch = 1;

export function captureDeferredPositions(): { deferBatches: DeferredWindowPositions; nextDeferHandle: number } {
    return { deferBatches: [...batches].map(([handle, entries]) => [handle, entries.map(e => ({ ...e }))]), nextDeferHandle: nextBatch };
}

export function restoreDeferredPositions(entries: DeferredWindowPositions = [], next = 1): void {
    batches.clear();
    for (const [handle, batch] of entries) batches.set(handle, batch.map(e => ({ ...e })));
    nextBatch = next;
}

function beginDefer(guest: WindowGuest, count: number): number {
    if (count < 0) return fail(guest, ERROR_INVALID_PARAMETER);
    batches.set(nextBatch, []);
    return nextBatch++;
}

const UNLESS_BOTH = SWP.NOSIZE | SWP.NOMOVE | SWP.NOZORDER | SWP.NOREDRAW | SWP.NOACTIVATE | SWP.NOCOPYBITS | SWP.NOOWNERZORDER;

function defer(guest: WindowGuest, handle: number, hWnd: number, hWndInsertAfter: number,
    x: number, y: number, cx: number, cy: number, uFlags: number): number {
    const batch = batches.get(handle);
    if (batch === undefined) return fail(guest, ERROR_INVALID_DWP_HANDLE);
    if (!windows.has(hWnd)) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    const same = batch.find(entry => entry.hWnd === hWnd);
    if (same === undefined) {
        batch.push({ hWnd, hWndInsertAfter, x, y, cx, cy, uFlags });
        return handle;
    }
    if (!(uFlags & SWP.NOZORDER)) same.hWndInsertAfter = hWndInsertAfter;
    if (!(uFlags & SWP.NOMOVE)) Object.assign(same, { x, y });
    if (!(uFlags & SWP.NOSIZE)) Object.assign(same, { cx, cy });
    same.uFlags &= uFlags | ~UNLESS_BOTH;
    same.uFlags |= uFlags & (SWP.SHOWWINDOW | SWP.HIDEWINDOW | SWP.FRAMECHANGED);
    return handle;
}

function* carryOut(guest: WindowGuest, batch: DeferredWindowPosEntry[]): Sending {
    for (const { hWnd, hWndInsertAfter: after, x, y, cx, cy, uFlags: flags } of batch) {
        if (!(yield* setWindowPos(guest, hWnd, { after, x, y, cx, cy, flags }))) return 0;
    }
    return 1;
}

function endDefer(guest: WindowGuest, handle: number): number | Sending {
    const batch = batches.get(handle);
    if (batch === undefined) return fail(guest, ERROR_INVALID_DWP_HANDLE);
    batches.delete(handle);
    return carryOut(guest, batch);
}

export const WINDOW_POS_EXPORTS: SendingExports<WindowGuest> = {
    SetWindowPos: ["hhiiiiu:u", (guest, hwnd, after, x, y, cx, cy, flags) => setWindowPos(guest, hwnd, { after, x, y, cx, cy, flags })],
    MoveWindow: ["hiiiiu:u", moveWindow],
    BringWindowToTop: ["h:u", (guest, hwnd) =>
        setWindowPos(guest, hwnd, { after: HWND_TOP, x: 0, y: 0, cx: 0, cy: 0, flags: SWP.NOMOVE | SWP.NOSIZE })],
    BeginDeferWindowPos: ["i:h", beginDefer],
    DeferWindowPos: ["hhhiiiiu:h", defer],
    EndDeferWindowPos: ["h:u", endDefer],
};
