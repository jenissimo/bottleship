/**
 * The clipboard. It keeps the handles that programs give it, owns them from then on and frees them
 * when they are replaced. Windows also asks the owner for data that it promised (WM_RENDERFORMAT)
 * and derives text formats from each other. Neither happens here.
 */
import {
    ERROR_ACCESS_DENIED, ERROR_CLIPBOARD_NOT_OPEN, ERROR_INVALID_WINDOW_HANDLE, ERROR_NOT_FOUND, ERROR_SUCCESS,
} from "../../core/thunking/thunk-errors";
import { fail, type SharedExports } from "../guest";
import { windows } from "../../modules/user32/shared-state";
import type { UserGuest } from "./user-guest";

/** Handle per format, 0 for data that is only promised. */
// @participant(user32)
const contents = new Map<number, number>();
// @participant(user32)
let sequence = 1;
/** The window that has the clipboard open, 0 when it was opened without one, null while it is closed. */
// @participant(user32)
let openWindow: number | null = null;
// @participant(user32)
let openThread = 0;
// @participant(user32)
let owner = 0;

function release(): void {
    openWindow = null;
    openThread = 0;
}

/** The end of the thread or of the window that opened it closes it. */
function isOpen(guest: UserGuest): boolean {
    if (openWindow === null) return false;
    const { kernel } = guest;
    if ((openWindow === 0 || windows.has(openWindow)) &&
        (openThread === kernel.getCurrentThreadId() || kernel.isThreadAlive(openThread))) return true;
    release();
    return false;
}

const isOpenHere = (guest: UserGuest): boolean => isOpen(guest) && openThread === guest.kernel.getCurrentThreadId();

/** Bitmaps, palettes and metafiles are no global memory, and private formats stay with their program. */
function isGlobalMemory(format: number): boolean {
    switch (format) {
        case 2: case 3: case 9: case 14: case 0x82: case 0x83: case 0x8e: return false;
        default: return format < 0x200 || format > 0x3ff;
    }
}

export function openClipboard(guest: UserGuest, hwnd: number): number {
    if (hwnd !== 0 && !windows.has(hwnd)) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    if (isOpen(guest) && openWindow !== hwnd) return fail(guest, ERROR_ACCESS_DENIED);
    openThread = guest.kernel.getCurrentThreadId();
    openWindow = hwnd;
    return 1;
}

export function closeClipboard(guest: UserGuest): number {
    if (!isOpenHere(guest)) return fail(guest, ERROR_CLIPBOARD_NOT_OPEN);
    release();
    return 1;
}

export function emptyClipboard(guest: UserGuest): number {
    if (!isOpenHere(guest)) return fail(guest, ERROR_CLIPBOARD_NOT_OPEN);
    const freed = new Set<number>();
    for (const [format, handle] of contents) if (handle !== 0 && isGlobalMemory(format)) freed.add(handle);
    contents.clear();
    for (const handle of freed) guest.freeGlobal(handle);
    owner = openWindow!;
    sequence = (sequence + 1) >>> 0;
    return 1;
}

export function setClipboardData(guest: UserGuest, format: number, handle: number): number {
    if (format === 0 || !isOpen(guest)) return fail(guest, ERROR_CLIPBOARD_NOT_OPEN);
    const previous = contents.get(format);
    contents.set(format, handle);
    sequence = (sequence + 1) >>> 0;
    if (previous && isGlobalMemory(format) && ![...contents.values()].includes(previous)) guest.freeGlobal(previous);
    return handle;
}

function getClipboardData(guest: UserGuest, format: number): number {
    if (!isOpenHere(guest)) return fail(guest, ERROR_CLIPBOARD_NOT_OPEN);
    return contents.get(format) || fail(guest, ERROR_NOT_FOUND);
}

function enumClipboardFormats(guest: UserGuest, previous: number): number {
    if (!isOpenHere(guest)) return fail(guest, ERROR_CLIPBOARD_NOT_OPEN);
    const formats = [...contents.keys()];
    return formats[previous === 0 ? 0 : formats.indexOf(previous) + 1 || formats.length] ?? fail(guest, ERROR_SUCCESS);
}

/** Without opening the clipboard. 0 when it has no data of this format. */
export const clipboardContents = (format: number): number => contents.get(format) ?? 0;

export const CLIPBOARD_EXPORTS: SharedExports<UserGuest> = {
    OpenClipboard: ["h:u", openClipboard],
    CloseClipboard: [":u", closeClipboard],
    EmptyClipboard: [":u", emptyClipboard],
    SetClipboardData: ["up:p", setClipboardData],
    GetClipboardData: ["u:p", getClipboardData],
    IsClipboardFormatAvailable: ["u:u", (_guest, format) => +contents.has(format)],
    EnumClipboardFormats: ["u:u", enumClipboardFormats],
    CountClipboardFormats: [":i", () => contents.size],
    GetClipboardSequenceNumber: [":u", () => sequence],
    GetClipboardOwner: [":h", () => windows.has(owner) ? owner : 0],
    GetOpenClipboardWindow: [":h", guest => isOpen(guest) ? openWindow! : 0],
};

export function resetClipboard(): void {
    contents.clear();
    release();
    owner = 0;
}

export interface ClipboardState {
    clipboard: Array<[number, number]>;
    clipboardSequence: number;
    clipboardOpenOwner: number | null;
    clipboardOpenThread: number;
    clipboardOwner: number;
}

export const captureClipboard = (): ClipboardState => ({
    clipboard: [...contents], clipboardSequence: sequence,
    clipboardOpenOwner: openWindow, clipboardOpenThread: openThread, clipboardOwner: owner,
});

export function restoreClipboard(s: ClipboardState): void {
    contents.clear();
    for (const [format, handle] of s.clipboard) contents.set(format, handle);
    sequence = s.clipboardSequence;
    openWindow = s.clipboardOpenOwner;
    openThread = s.clipboardOpenThread;
    owner = s.clipboardOwner;
}
