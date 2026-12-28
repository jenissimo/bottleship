/** The active window, the focus and the mouse capture, and what the windows hear of a change (Wine win32u/input.c). */
import {
    isWindowInitInProgress, markActivationDelivered, markPendingActivation, needsActivationDelivery,
    WA_ACTIVE, WA_INACTIVE, WM_ACTIVATE, WM_ACTIVATEAPP, WM_KILLFOCUS, WM_NCACTIVATE, WM_SETFOCUS,
} from "../../modules/user32/activation-messages";
import { windows, type WindowInfo } from "../../modules/user32/shared-state";
import type { WindowManager } from "../../runtime/windowing/window-manager";
import { fail } from "../guest";
import type { Sending, SendingExports, Sent } from "./sending";
import type { UserGuest } from "./user-guest";

const WS_POPUP = 0x80000000, WS_CHILD = 0x40000000, WS_MINIMIZE = 0x20000000, WS_VISIBLE = 0x10000000, WS_DISABLED = 0x08000000;
const WM_CAPTURECHANGED = 0x215;
const ERROR_INVALID_WINDOW_HANDLE = 1400;
const MAX_PARENTS = 64;

const told = (hwnd: number, message: number, wParam: number, lParam = 0): Sent => ({ hwnd, message, wParam, lParam, notify: true });

/** WM_ACTIVATE says in the upper word of wParam whether the window is minimized. */
const activationOf = (window: WindowInfo | undefined, state: number): number =>
    window !== undefined && (window.style & WS_MINIMIZE) !== 0 ? 0x200000 | state : state;

/** WM_ACTIVATEAPP is for every top-level window of the thread, also for the hidden ones. */
function windowsOfApplication(manager: WindowManager, hwnd: number): number[] {
    const thread = manager.getWindowOwnerThread(hwnd), found: number[] = [];
    manager.forEachTopLevel(window => {
        if (manager.getWindowOwnerThread(window.hwnd) === thread) found.push(window.hwnd);
    });
    return found;
}

/**
 * Makes `hwnd` the active window, or none with 0. The old one is still active while it hears of it,
 * and a window procedure that activates or hides a window ends the change. Without `focus` the caller
 * moves the focus. False when `hwnd` is not active in the end.
 */
export function* activate(guest: UserGuest, hwnd: number, focus = true): Sending<boolean> {
    const manager = guest.windows, previous = manager.getActiveHwnd(), target = windows.get(hwnd);
    // The first visible window is made active as it is created, and hears of it only here.
    if (previous === hwnd && !needsActivationDelivery(hwnd)) return true;
    if (previous === hwnd && isWindowInitInProgress(hwnd)) return true;

    const wasVisible = target?.visible === true;
    const exists = () => hwnd === 0 || (windows.get(hwnd) === target && !target!.pendingDestroy && (!wasVisible || target!.visible));
    const stands = () => manager.getActiveHwnd() === hwnd && exists();
    const other = previous === hwnd ? 0 : previous;

    if (other !== 0) {
        yield told(other, WM_NCACTIVATE, 0, hwnd);
        if (manager.getActiveHwnd() !== previous) return false;
        yield told(other, WM_ACTIVATE, activationOf(windows.get(other), WA_INACTIVE), hwnd);
        if (manager.getActiveHwnd() !== previous) return false;
        markPendingActivation(other);
    }
    if (!exists()) return false;
    if (hwnd !== 0) manager.setActiveWindow(hwnd, false);
    else manager.clearActiveWindow(previous, false);

    // A dialog hears of its activation after WM_INITDIALOG.
    if (target?.dialogInitInProgress) {
        const held = manager.getFocusHwnd();
        manager.focusWindow(hwnd);
        if (held !== 0 && held !== hwnd) yield told(held, WM_KILLFOCUS, hwnd);
        return stands();
    }
    // Before the first message, because its handler may activate the window again.
    markActivationDelivered(hwnd);

    // Between two windows of the program the application stays active.
    if (hwnd === 0 || other === 0) {
        for (const window of windowsOfApplication(manager, hwnd || previous)) {
            yield told(window, WM_ACTIVATEAPP, +(hwnd !== 0));
            if (!stands()) return false;
        }
    }
    if (hwnd !== 0) {
        yield told(hwnd, WM_NCACTIVATE, 1, other);
        if (!stands()) return false;
        yield told(hwnd, WM_ACTIVATE, activationOf(target, WA_ACTIVE), other);
        if (!stands()) return false;
    }
    if (!focus) return true;
    const held = manager.getFocusHwnd();
    if (previous === hwnd && held === hwnd) yield told(hwnd, WM_SETFOCUS, 0);
    else if (hwnd === 0 || manager.getTopLevelAncestor(held) !== hwnd) yield* moveFocus(guest, hwnd);
    return stands();
}

/** Gives the focus to `hwnd`, or to nobody with 0. Answers who had it. */
export function* moveFocus(guest: UserGuest, hwnd: number): Sending {
    const manager = guest.windows, previous = manager.getFocusHwnd();
    if (previous === hwnd) return previous;
    manager.focusWindow(hwnd);
    if (previous !== 0) {
        yield told(previous, WM_KILLFOCUS, hwnd);
        if (manager.getFocusHwnd() !== hwnd) return previous;
    }
    if (hwnd !== 0) yield told(hwnd, WM_SETFOCUS, previous);
    return previous;
}

function canBeActivated(hwnd: number): boolean {
    const window = windows.get(hwnd);
    return window !== undefined && window.visible && !window.pendingDestroy &&
        (window.style & (WS_VISIBLE | WS_CHILD | WS_MINIMIZE | WS_DISABLED)) === WS_VISIBLE;
}

/** The window that gets the activation when `hwnd` gives it up: its owner, the next one below, the topmost one. 0 if there is none. */
export function nextActiveWindow(guest: UserGuest, hwnd: number): number {
    const manager = guest.windows, window = windows.get(hwnd);
    if (window?.parent && (window.style & WS_POPUP) !== 0) {
        const owner = manager.getTopLevelAncestor(window.parent);
        if (canBeActivated(owner)) return owner;
    }
    const order = manager.getZOrder(), place = order.indexOf(hwnd);
    return order.slice(place + 1).find(canBeActivated) ?? order.slice(0, Math.max(place, 0)).find(canBeActivated) ?? 0;
}

function* setActive(guest: UserGuest, hwnd: number, previous: number): Sending {
    return (yield* activate(guest, hwnd)) ? previous : 0;
}

function setActiveWindow(guest: UserGuest, hwnd: number): number | Sending {
    const window = windows.get(hwnd), active = guest.windows.getActiveHwnd();
    if (hwnd !== 0 && window === undefined) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    // Windows reports no error for a child.
    if (window !== undefined && (window.style & WS_CHILD) !== 0) return active;
    return hwnd === active && !needsActivationDelivery(hwnd) ? active : setActive(guest, hwnd, active);
}

function* setForeground(guest: UserGuest, hwnd: number, top: number): Sending {
    if (!(yield* activate(guest, top, hwnd === top))) return 0;
    if (hwnd !== top && windows.has(hwnd)) yield* moveFocus(guest, hwnd);
    return 1;
}

/** A child is no foreground window. Its top-level window becomes one, and the child gets the focus. */
function setForegroundWindow(guest: UserGuest, hwnd: number): number | Sending {
    if (!windows.has(hwnd)) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    const manager = guest.windows, top = manager.getTopLevelAncestor(hwnd);
    if (top === 0) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    return hwnd === manager.getActiveHwnd() && !needsActivationDelivery(hwnd) ? 1 : setForeground(guest, hwnd, top);
}

/** Neither a disabled nor a minimized window takes the focus, and nothing inside one. */
function takesFocus(hwnd: number): boolean {
    for (let window = windows.get(hwnd), depth = 0; window !== undefined && depth < MAX_PARENTS; ++depth) {
        if ((window.style & (WS_DISABLED | WS_MINIMIZE)) !== 0) return false;
        if ((window.style & WS_CHILD) === 0) break;
        window = windows.get(window.parent ?? 0);
    }
    return true;
}

function* focusInside(guest: UserGuest, hwnd: number, top: number): Sending {
    if (!(yield* activate(guest, top, false)) || !windows.has(hwnd)) return 0;
    return yield* moveFocus(guest, hwnd);
}

function setFocus(guest: UserGuest, hwnd: number): number | Sending {
    const manager = guest.windows, previous = manager.getFocusHwnd();
    if (hwnd !== 0 && !windows.has(hwnd)) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    if (hwnd === previous) return previous;
    if (!takesFocus(hwnd)) return 0;
    const top = hwnd === 0 ? 0 : manager.getTopLevelAncestor(hwnd);
    return top === 0 || top === manager.getActiveHwnd() ? moveFocus(guest, hwnd) : focusInside(guest, hwnd, top);
}

function lastActivePopup(_guest: UserGuest, hwnd: number): number {
    const popup = windows.get(hwnd)?.lastActivePopupHwnd;
    return popup !== undefined && windows.has(popup) ? popup : hwnd;
}

function* captureLost(loser: number, winner: number, result: number): Sending {
    yield { hwnd: loser, message: WM_CAPTURECHANGED, wParam: 0, lParam: winner };
    return result;
}

function setCapture(guest: UserGuest, hwnd: number): number | Sending {
    if (hwnd !== 0 && !windows.has(hwnd)) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    const previous = guest.windows.setCapture(hwnd);
    return previous === 0 || previous === hwnd ? previous : captureLost(previous, hwnd, previous);
}

function releaseCapture(guest: UserGuest): number | Sending {
    const previous = guest.windows.releaseCapture();
    return previous === 0 ? 1 : captureLost(previous, 0, 1);
}

export const ACTIVATION_EXPORTS: SendingExports = {
    SetActiveWindow: ["h:h", setActiveWindow],
    SetForegroundWindow: ["h:u", setForegroundWindow],
    SetFocus: ["h:h", setFocus],
    GetLastActivePopup: ["h:h", lastActivePopup],
    SetCapture: ["h:h", setCapture],
    ReleaseCapture: [":u", releaseCapture],
};
