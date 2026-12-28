/** The end of a window (Wine win32u/window.c, user_destroy_window). */
import { ERROR_ACCESS_DENIED, ERROR_INVALID_WINDOW_HANDLE } from "../../core/thunking/thunk-errors";
import { windows, type WindowInfo } from "../../modules/user32/shared-state";
import { fail } from "../guest";
import { activate, nextActiveWindow } from "./activation";
import type { Sending, SendingExports } from "./sending";
import { showWindow } from "./show-window";
import type { WindowGuest } from "./user-guest";
import { setWindowPos, SWP } from "./window-pos";

const WS_CHILD = 0x40000000, WS_VISIBLE = 0x10000000, WS_EX_NOPARENTNOTIFY = 4;
const WM_DESTROY = 2, WM_NCDESTROY = 0x82, WM_PARENTNOTIFY = 0x210;
const SW_HIDE = 0;

const isChild = (window: WindowInfo): boolean => (window.style & WS_CHILD) !== 0;
const exists = (window: WindowInfo): boolean => windows.get(window.handle) === window;

/** `children` holds the popups that a window owns as well. */
const entriesOf = (window: WindowInfo): WindowInfo[] => window.children.flatMap(hwnd => windows.get(hwnd) ?? []);
const childrenOf = (window: WindowInfo): WindowInfo[] => entriesOf(window).filter(isChild);

/** A popup that was created for a child belongs to the top-level window. */
const popupsOf = (window: WindowInfo): WindowInfo[] => entriesOf(window).flatMap(entry => isChild(entry) ? popupsOf(entry) : [entry]);

function give(guest: WindowGuest, popup: WindowInfo, owner: number): void {
    const siblings = windows.get(popup.parent ?? 0)?.children, object = guest.windows.getWindow(popup.handle);
    if (siblings?.includes(popup.handle)) siblings.splice(siblings.indexOf(popup.handle), 1);
    windows.get(owner)?.children.push(popup.handle);
    popup.parent = owner || undefined;
    if (object) object.parent = owner;
}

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
    if (exists(window)) guest.forget(window.handle);
}

function* destroy(guest: WindowGuest, window: WindowInfo): Sending {
    const hwnd = window.handle, child = isChild(window);
    if (child && window.parent && !((window.exStyle ?? 0) & WS_EX_NOPARENTNOTIFY)) {
        yield { hwnd: window.parent, message: WM_PARENTNOTIFY, wParam: (WM_DESTROY | (window.controlId ?? 0) << 16) >>> 0, lParam: hwnd };
        if (!exists(window)) return 1;
    }
    if ((window.style & WS_VISIBLE) !== 0) {
        const hiding = child ? showWindow(guest, hwnd, SW_HIDE) : hide(guest, window);
        if (typeof hiding !== "number") yield* hiding;
        if (!exists(window)) return 1;
    }
    for (const popup of popupsOf(window)) {
        if (!exists(popup)) continue;
        if (child) give(guest, popup, guest.windows.getTopLevelAncestor(hwnd));
        // What another thread has made stays, without an owner.
        else if (popup.pendingDestroy || !isOurs(guest, popup)) give(guest, popup, 0);
        else yield* destroy(guest, popup);
    }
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
        const { hwnd, message, wParam, lParam } = step.value;
        if (guest.windows.getWindowOwnerThread(hwnd) !== thread) guest.post(hwnd, message, wParam, lParam);
    }
}

function vanish(guest: WindowGuest, window: WindowInfo): void {
    for (const entry of entriesOf(window)) {
        if (isChild(entry)) vanish(guest, entry);
        else give(guest, entry, 0);
    }
    guest.forget(window.handle);
}

/** A thread takes its windows along, and none of them hears WM_DESTROY. */
export function endThreadWindows(guest: WindowGuest, thread: number): void {
    const manager = guest.windows, active = manager.getActiveHwnd();
    const ended = manager.getAllWindows().flatMap(({ hwnd, creatorThreadId }) => creatorThreadId === thread ? windows.get(hwnd) ?? [] : []);
    for (const window of ended) if ((window.style & WS_VISIBLE) !== 0) withoutThread(guest, thread, hide(guest, window));
    for (const window of ended) retire(guest, window);
    if (ended.some(({ handle }) => handle === active)) withoutThread(guest, thread, activate(guest, nextActiveWindow(guest, active)));
    for (const window of ended) if (exists(window)) vanish(guest, window);
}

export const DESTROY_EXPORTS: SendingExports<WindowGuest> = {
    DestroyWindow: ["h:u", destroyWindow],
};
