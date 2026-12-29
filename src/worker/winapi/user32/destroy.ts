/** The end of a window (Wine win32u/window.c, user_destroy_window). */
import { ERROR_ACCESS_DENIED, ERROR_INVALID_WINDOW_HANDLE } from "../../core/thunking/thunk-errors";
import { windows, type WindowInfo } from "../../modules/user32/shared-state";
import { fail } from "../guest";
import { activate, nextActiveWindow } from "./activation";
import { childrenOf, entriesOf, give, isChild, popupsOf } from "./family";
import type { Sending, SendingExports } from "./sending";
import { endSentMessages, forgetSentMessages } from "./sent-messages";
import { showWindow } from "./show-window";
import type { WindowGuest } from "./user-guest";
import { setWindowPos, SWP } from "./window-pos";

const WS_VISIBLE = 0x10000000, WS_EX_NOPARENTNOTIFY = 4;
const WM_DESTROY = 2, WM_NCDESTROY = 0x82, WM_PARENTNOTIFY = 0x210;
const SW_HIDE = 0;

const exists = (window: WindowInfo): boolean => windows.get(window.handle) === window;

/** Whether DestroyWindow may be called for it: only the thread of a window can end it. */
function isOurs(guest: WindowGuest, window: WindowInfo): boolean {
    const thread = guest.windows.getWindowOwnerThread(window.handle);
    return thread === 0 || thread === guest.kernel.getCurrentThreadId();
}

function hide(guest: WindowGuest, window: WindowInfo): number | Sending {
    return setWindowPos(guest, window.handle, { after: 0, x: 0, y: 0, cx: 0, cy: 0,
        flags: SWP.NOMOVE | SWP.NOSIZE | SWP.NOZORDER | SWP.NOACTIVATE | SWP.HIDEWINDOW });
}

/** From here on a second DestroyWindow does nothing. */
function retire(guest: WindowGuest, window: WindowInfo): void {
    window.pendingDestroy = true;
    guest.retire(window);
    for (const child of childrenOf(window)) retire(guest, child);
}

/** The parent hears of it first, while all of its children exist. */
function* tell(guest: WindowGuest, window: WindowInfo): Sending<void> {
    const hwnd = window.handle;
    if (guest.windows.getActiveHwnd() === hwnd) yield* activate(guest, nextActiveWindow(guest, hwnd));
    if (!exists(window)) return;
    yield { hwnd, message: WM_DESTROY, wParam: 0, lParam: 0 };
    if (!exists(window)) return;
    for (const child of childrenOf(window)) if (exists(child)) yield* tell(guest, child);
}

/** The children go first. */
function* remove(guest: WindowGuest, window: WindowInfo): Sending<void> {
    for (const child of childrenOf(window)) if (exists(child)) yield* remove(guest, child);
    yield { hwnd: window.handle, message: WM_NCDESTROY, wParam: 0, lParam: 0 };
    if (exists(window)) forget(guest, window);
}

function forget(guest: WindowGuest, { handle }: WindowInfo): void {
    guest.forget(handle);
    forgetSentMessages(guest, handle);
}

function* destroy(guest: WindowGuest, window: WindowInfo): Sending {
    const hwnd = window.handle, child = isChild(window);
    if (child && window.parent && !((window.exStyle ?? 0) & WS_EX_NOPARENTNOTIFY)) {
        yield { hwnd: window.parent, message: WM_PARENTNOTIFY, wParam: (WM_DESTROY | (window.controlId ?? 0) << 16) >>> 0, lParam: hwnd };
    }
    if ((window.style & WS_VISIBLE) !== 0) {
        const hiding = child ? showWindow(guest, hwnd, SW_HIDE) : hide(guest, window);
        if (typeof hiding !== "number") yield* hiding;
    }
    for (const popup of popupsOf(window)) {
        if (!exists(popup)) continue;
        if (child) give(guest, popup, guest.windows.getTopLevelAncestor(hwnd));
        // What another thread has made stays, without an owner.
        else if (popup.pendingDestroy || !isOurs(guest, popup)) give(guest, popup, 0);
        else yield* destroy(guest, popup);
    }
    // One of the procedures may have done it.
    if (!exists(window)) return 1;
    retire(guest, window);
    yield* tell(guest, window);
    if (exists(window)) yield* remove(guest, window);
    return 1;
}

/** DestroyWindow. */
export function destroyWindow(guest: WindowGuest, hwnd: number): number | Sending {
    const window = windows.get(hwnd);
    if (window === undefined) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    if (!isOurs(guest, window)) return fail(guest, ERROR_ACCESS_DENIED);
    return window.pendingDestroy ? 1 : destroy(guest, window);
}

/** The procedures of a thread that has ended cannot run any more. The other threads get their messages through the queue. */
function withoutThread(guest: WindowGuest, thread: number, conversation: number | Sending<unknown>): void {
    if (typeof conversation === "number") return;
    for (let step = conversation.next(0); !step.done; step = conversation.next(0)) {
        if ("address" in step.value) continue;
        const { hwnd, message, wParam, lParam } = step.value;
        if (guest.windows.getWindowOwnerThread(hwnd) !== thread) guest.post(hwnd, message, wParam, lParam);
    }
}

function vanish(guest: WindowGuest, window: WindowInfo): void {
    for (const entry of entriesOf(window)) {
        if (isChild(entry)) vanish(guest, entry);
        else give(guest, entry, 0);
    }
    forget(guest, window);
}

/** A thread takes its windows along, and none of them hears WM_DESTROY. */
export function endThreadWindows(guest: WindowGuest, thread: number): void {
    const manager = guest.windows, active = manager.getActiveHwnd();
    const ended = manager.getAllWindows().flatMap(({ hwnd, creatorThreadId }) => creatorThreadId === thread ? windows.get(hwnd) ?? [] : []);
    for (const window of ended) if ((window.style & WS_VISIBLE) !== 0) withoutThread(guest, thread, hide(guest, window));
    for (const window of ended) retire(guest, window);
    if (ended.some(({ handle }) => handle === active)) withoutThread(guest, thread, activate(guest, nextActiveWindow(guest, active)));
    for (const window of ended) if (exists(window)) vanish(guest, window);
    endSentMessages(guest, thread);
}

export const DESTROY_EXPORTS: SendingExports<WindowGuest> = {
    DestroyWindow: ["h:u", destroyWindow],
};
