/** Who belongs to whom: the children of a window and the popups that it owns. */
import { ERROR_CONTROL_ID_NOT_FOUND, ERROR_INVALID_PARAMETER, ERROR_INVALID_WINDOW_HANDLE } from "../../core/thunking/thunk-errors";
import { findChildByControlId, windows, type WindowInfo } from "../../modules/user32/shared-state";
import { DESKTOP_HWND } from "../../runtime/windowing/window-manager";
import { fail, type SharedExports } from "../guest";
import type { UserGuest } from "./user-guest";

const WS_CHILD = 0x40000000, HWND_MESSAGE = 0xfffffffd;

export const isChild = (window: WindowInfo): boolean => (window.style & WS_CHILD) !== 0;

/** `children` holds the popups that a window owns as well. */
export const entriesOf = (window: WindowInfo): WindowInfo[] => window.children.flatMap(hwnd => windows.get(hwnd) ?? []);
export const childrenOf = (window: WindowInfo): WindowInfo[] => entriesOf(window).filter(isChild);

/** A popup that was created for a child belongs to the top-level window. */
export const popupsOf = (window: WindowInfo): WindowInfo[] => entriesOf(window).flatMap(entry => isChild(entry) ? popupsOf(entry) : [entry]);

/** Gives a window another parent or owner, or none. */
export function give(guest: UserGuest, window: WindowInfo, parent: number): void {
    const siblings = windows.get(window.parent ?? 0)?.children, object = guest.windows.getWindow(window.handle);
    if (siblings?.includes(window.handle)) siblings.splice(siblings.indexOf(window.handle), 1);
    windows.get(parent)?.children.push(window.handle);
    window.parent = parent || undefined;
    if (object) object.parent = parent;
}

/** `give` for a parent that the program names. False, and an error, for one that cannot be. */
export function adopt(guest: UserGuest, window: WindowInfo, parent: number): boolean {
    if (parent === DESKTOP_HWND || parent === HWND_MESSAGE) parent = 0;
    if (parent !== 0 && !windows.has(parent)) return fail(guest, ERROR_INVALID_WINDOW_HANDLE) !== 0;
    for (let above: number | undefined = parent; above; above = windows.get(above)?.parent) {
        if (above === window.handle) return fail(guest, ERROR_INVALID_PARAMETER) !== 0;
    }
    give(guest, window, parent);
    return true;
}

function setParent(guest: UserGuest, hwnd: number, parent: number): number {
    const window = windows.get(hwnd);
    if (window === undefined) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    // NULL would mean that it has failed.
    const previous = window.parent ?? DESKTOP_HWND;
    return adopt(guest, window, parent) ? previous : 0;
}

/** GetDlgItem, which works for the children of any window. */
export function itemOf(guest: UserGuest, parent: number, id: number): number {
    if (!windows.has(parent)) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    return findChildByControlId(parent, id)?.handle ?? fail(guest, ERROR_CONTROL_ID_NOT_FOUND);
}

export const FAMILY_EXPORTS: SharedExports<UserGuest> = {
    GetDlgItem: ["hu:h", itemOf],
    SetParent: ["hh:h", setParent],
};
