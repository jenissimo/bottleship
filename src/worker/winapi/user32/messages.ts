/** Posting messages, and the MSG structure. */
import { ERROR_INVALID_THREAD_ID, ERROR_INVALID_WINDOW_HANDLE } from "../../core/thunking/thunk-errors";
import type { Message, UpperHalves } from "../../runtime/windowing/message-queue";
import { DESKTOP_HWND } from "../../runtime/windowing/window-manager";
import { fail, type GuestMemory, type SharedExports } from "../guest";
import { struct } from "../struct";
import type { UserGuest } from "./user-guest";

const HWND_BROADCAST = 0xffff;

export const MSG = struct({
    hwnd: "ptr", message: "u32", wParam: "ptr", lParam: "ptr", time: "u32", x: "i32", y: "i32",
});

/** The i386 pump writes its MSG in place, without this function. */
export function writeMessage(memory: GuestMemory, address: number, msg: Message): void {
    const at = MSG[memory.pointerSize];
    memory.setPointer(address + at.hwnd, msg.hwnd);
    memory.setU32(address + at.message, msg.message);
    memory.setU32(address + at.wParam, msg.wParam);
    memory.setU32(address + at.lParam, msg.lParam);
    if (memory.pointerSize === 8) {
        // A message of the system has 32 bits. Its lParam is signed, as in coordinates left of the origin.
        memory.setU32(address + at.wParam + 4, msg.upper?.wParam ?? 0);
        memory.setU32(address + at.lParam + 4, msg.upper?.lParam ?? msg.lParam >> 31);
    }
    memory.setU32(address + at.time, msg.time);
    memory.setU32(address + at.x, msg.ptX);
    memory.setU32(address + at.y, msg.ptY);
}

const upperHalves = (guest: UserGuest, wParam: number, lParam: number): UpperHalves | undefined =>
    guest.memory.pointerSize === 8 ? { wParam, lParam } : undefined;

function post(guest: UserGuest, hwnd: number, thread: number, message: number,
    wParam: number, wUpper: number, lParam: number, lUpper: number): void {
    guest.windows.postMessage(hwnd, message, wParam, lParam, 0, 0, thread, undefined, 0, false, 0, false, upperHalves(guest, wUpper, lUpper));
    // The queue wakes nobody for a mouse move.
    guest.kernel.wakeMessageWaiters(thread || undefined);
}

function postMessage(guest: UserGuest, hwnd: number, message: number,
    wParam: number, wUpper: number, lParam: number, lUpper: number): number {
    if (hwnd === 0) return postThreadMessage(guest, guest.kernel.getCurrentThreadId(), message, wParam, wUpper, lParam, lUpper);
    if (hwnd === HWND_BROADCAST) {
        guest.windows.forEachTopLevel(window => post(guest, window.hwnd, 0, message, wParam, wUpper, lParam, lUpper));
        return 1;
    }
    // It belongs to another process, which would read the message.
    if (hwnd === DESKTOP_HWND) return 1;
    // Not isWindow: a window still takes messages while it handles WM_DESTROY.
    if (!guest.windows.getWindow(hwnd)) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    post(guest, hwnd, 0, message, wParam, wUpper, lParam, lUpper);
    return 1;
}

function postThreadMessage(guest: UserGuest, thread: number, message: number,
    wParam: number, wUpper: number, lParam: number, lUpper: number): number {
    if (!guest.kernel.isThreadAlive(thread)) return fail(guest, ERROR_INVALID_THREAD_ID);
    post(guest, 0, thread, message, wParam, wUpper, lParam, lUpper);
    return 1;
}

export const POST_EXPORTS: SharedExports<UserGuest> = {
    PostMessageA: ["humm:u", postMessage],
    PostMessageW: ["humm:u", postMessage],
    PostThreadMessageA: ["uumm:u", postThreadMessage],
    PostThreadMessageW: ["uumm:u", postThreadMessage],
};
