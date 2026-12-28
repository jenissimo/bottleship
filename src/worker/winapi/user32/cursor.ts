/** The mouse pointer: position, confinement, picture and display counter. */
import { ERROR_INVALID_PARAMETER, ERROR_NOACCESS } from "../../core/thunking/thunk-errors";
import {
    clampToCursorClip, getCurrentCursorHandle, getCursorClipRect, getVirtualScreenRect, isGuestCursorVisible,
    setCursorClipRect, syncHostCursorToGuestState, updateCursorDisplayCount, warpGuestCursorTo,
} from "../../modules/user32/shared-state";
import { setGuestCursor } from "../../modules/user32/system";
import { fail, type SharedExports } from "../guest";
import { struct } from "../struct";
import type { UserGuest } from "./user-guest";

const RECT_SIZE = 16, POINT_SIZE = 8, CURSOR_SHOWING = 1;
export const CURSORINFO = struct({ cbSize: "u32", flags: "u32", cursor: "ptr", x: "i32", y: "i32" });

function getCursorPos(guest: UserGuest, point: number): number {
    if (!guest.memory.writable(point, POINT_SIZE)) return fail(guest, ERROR_NOACCESS);
    // The pointer moves while the program computes, not only while it reads messages.
    guest.input.poll();
    const { x, y } = guest.input.getMouseState();
    const view = guest.memory.data();
    view.setInt32(point, x, true);
    view.setInt32(point + 4, y, true);
    return 1;
}

/** As wineserver's set_clip_rectangle: part of the screen, and the pointer jumps only when it stands outside. */
function clipCursor(guest: UserGuest, rect: number): number {
    if (rect === 0) {
        setCursorClipRect(null);
        return 1;
    }
    const { memory } = guest;
    if (!memory.readable(rect, RECT_SIZE)) return fail(guest, ERROR_NOACCESS);
    const left = memory.i32(rect), top = memory.i32(rect + 4), right = memory.i32(rect + 8), bottom = memory.i32(rect + 12);
    if (left > right || top > bottom) return fail(guest, ERROR_INVALID_PARAMETER);
    const screen = getVirtualScreenRect(), clip = {
        left: Math.max(left, screen.left), top: Math.max(top, screen.top),
        right: Math.min(right, screen.right), bottom: Math.min(bottom, screen.bottom),
    };
    setCursorClipRect(clip.left > clip.right || clip.top > clip.bottom ? screen : clip);
    const { x, y } = guest.input.getMouseState(), inside = clampToCursorClip(x, y);
    if (inside.x !== x || inside.y !== y) warpGuestCursorTo(inside.x, inside.y);
    return 1;
}

function getClipCursor(guest: UserGuest, rect: number): number {
    const { memory } = guest;
    if (!memory.writable(rect, RECT_SIZE)) return fail(guest, ERROR_NOACCESS);
    const { left, top, right, bottom } = getCursorClipRect() ?? getVirtualScreenRect();
    [left, top, right, bottom].forEach((value, i) => { memory.data().setInt32(rect + 4 * i, value, true); });
    return 1;
}

function getCursorInfo(guest: UserGuest, info: number): number {
    const { memory } = guest, at = CURSORINFO[memory.pointerSize];
    if (!memory.writable(info, at.size)) return fail(guest, ERROR_NOACCESS);
    // What the program did to its cursor. A pointer that the browser page hides is none of its business.
    memory.setU32(info + at.flags, isGuestCursorVisible() ? CURSOR_SHOWING : 0);
    memory.setPointer(info + at.cursor, getCurrentCursorHandle());
    return getCursorPos(guest, info + at.x);
}

/** Programs call it in a loop until the counter is where they want it, so the page hears only of a change. */
function showCursor(_guest: UserGuest, show: number): number {
    const before = isGuestCursorVisible(), count = updateCursorDisplayCount(show ? 1 : -1);
    if (isGuestCursorVisible() !== before) syncHostCursorToGuestState();
    return count;
}

export const CURSOR_EXPORTS: SharedExports<UserGuest> = {
    GetCursorPos: ["p:u", getCursorPos],
    SetCursorPos: ["ii:u", (_guest, x, y) => { warpGuestCursorTo(x, y); return 1; }],
    ClipCursor: ["p:u", clipCursor],
    GetClipCursor: ["p:u", getClipCursor],
    GetCursorInfo: ["p:u", getCursorInfo],
    ShowCursor: ["u:i", showCursor],
    GetCursor: [":h", () => getCurrentCursorHandle()],
    SetCursor: ["h:h", (_guest, cursor) => setGuestCursor(cursor)],
};
