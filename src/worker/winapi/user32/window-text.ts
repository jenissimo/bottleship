/**
 * The text of a window. Its procedure is what keeps the text, so all of these functions send messages,
 * and DefWindowProc does the work for the windows whose procedure leaves it that.
 */
import { ERROR_INVALID_WINDOW_HANDLE, ERROR_NOT_ENOUGH_MEMORY } from "../../core/thunking/thunk-errors";
import { encodeAnsi } from "../../modules/codepage-utils";
import { takesWideText } from "../../modules/user32/class";
import { windows } from "../../modules/user32/shared-state";
import { ansiAndWide, fail, readText, writeText } from "../guest";
import { itemOf } from "./family";
import type { Sending, SendingExport, SendingExports } from "./sending";
import type { WindowGuest } from "./user-guest";

export const WM_SETTEXT = 0x0c, WM_GETTEXT = 0x0d, WM_GETTEXTLENGTH = 0x0e;

/** A lower address is the number of a resource: a Static that shows an icon has one in place of a text. */
const FIRST_TEXT = 0x10000;
/** Programs show whole licences in a window. */
const LONGEST = 0x100000;

const textAt = (guest: WindowGuest, address: number, wide: boolean): string => readText(guest.memory, address, wide, LONGEST) ?? "";

/** What DefWindowProc answers, or undefined for another message. */
export function defaultText(guest: WindowGuest, hwnd: number, message: number, wParam: number, lParam: number, wide: boolean): number | undefined {
    if (message < WM_SETTEXT || message > WM_GETTEXTLENGTH) return undefined;
    const window = windows.get(hwnd);
    if (window === undefined) return 0;
    switch (message) {
        case WM_SETTEXT:
            if (lParam !== 0 && lParam < FIRST_TEXT) return 0;
            guest.screen.rename(window, lParam === 0 ? "" : textAt(guest, lParam, wide));
            return 1;
        case WM_GETTEXT: return writeText(guest.memory, lParam, wParam, window.title, wide);
        default: return (wide ? window.title : encodeAnsi(window.title)).length;
    }
}

function* send(hwnd: number, message: number, wParam: number, lParam: number, wide: boolean): Sending {
    return yield { hwnd, message, wParam, lParam, wide };
}

/** WM_SETTEXT with a copy of `text`. `wide` is what the procedure takes, here and below. */
function* say(guest: WindowGuest, hwnd: number, text: string, wide: boolean): Sending {
    const size = 2 * (text.length + 1), copy = guest.allocate(size);
    if (copy === 0) return fail(guest, ERROR_NOT_ENOUGH_MEMORY);
    writeText(guest.memory, copy, wide ? size / 2 : size, text, wide);
    const answer = yield { hwnd, message: WM_SETTEXT, wParam: 0, lParam: copy, wide };
    guest.release(copy);
    return answer;
}

/** WM_GETTEXT with a buffer of our own. */
function* ask(guest: WindowGuest, hwnd: number, capacity: number, wide: boolean): Sending<string> {
    const buffer = guest.allocate(2 * capacity);
    if (buffer === 0) {
        fail(guest, ERROR_NOT_ENOUGH_MEMORY);
        return "";
    }
    const length = yield { hwnd, message: WM_GETTEXT, wParam: capacity, lParam: buffer, wide };
    const text = length === 0 ? "" : readText(guest.memory, buffer, wide, capacity) ?? "";
    guest.release(buffer);
    return text;
}

function* askInto(guest: WindowGuest, hwnd: number, buffer: number, capacity: number, wide: boolean): Sending {
    return writeText(guest.memory, buffer, capacity, yield* ask(guest, hwnd, Math.min(capacity, LONGEST), wide), !wide);
}

/** An ANSI character can take two bytes, so the number of UTF-16 units is not the answer. */
function* askLength(guest: WindowGuest, hwnd: number): Sending {
    const units = yield { hwnd, message: WM_GETTEXTLENGTH, wParam: 0, lParam: 0, wide: true };
    return units === 0 ? 0 : encodeAnsi(yield* ask(guest, hwnd, Math.min(units + 1, LONGEST), true)).length;
}

/** SendMessage of WM_SETTEXT, WM_GETTEXT or WM_GETTEXTLENGTH from a program that calls the A or the W function. */
export function sendText(guest: WindowGuest, hwnd: number, message: number, wParam: number, lParam: number, wide: boolean): number | Sending {
    const window = windows.get(hwnd);
    if (window === undefined) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    if (!guest.receives(hwnd)) return defaultText(guest, hwnd, message, wParam, lParam, wide) ?? 0;
    const takes = takesWideText(window);
    if (takes !== undefined && takes !== wide) {
        if (message === WM_GETTEXTLENGTH && takes) return askLength(guest, hwnd);
        if (message === WM_SETTEXT && lParam !== 0) return say(guest, hwnd, textAt(guest, lParam, wide), takes);
        if (message === WM_GETTEXT && lParam !== 0 && wParam !== 0) return askInto(guest, hwnd, lParam, wParam, takes);
    }
    return send(hwnd, message, wParam, lParam, wide);
}

function getWindowText(guest: WindowGuest, hwnd: number, buffer: number, capacity: number, wide: boolean): number | Sending {
    if (buffer === 0 || capacity <= 0) return 0;
    // The procedure may know nothing of WM_GETTEXT.
    writeText(guest.memory, buffer, 1, "", wide);
    return sendText(guest, hwnd, WM_GETTEXT, capacity, buffer, wide);
}

function setItemText(guest: WindowGuest, dialog: number, id: number, text: number, wide: boolean): number | Sending {
    const item = itemOf(guest, dialog, id);
    return item === 0 ? 0 : sendText(guest, item, WM_SETTEXT, 0, text, wide);
}

function getItemText(guest: WindowGuest, dialog: number, id: number, buffer: number, capacity: number, wide: boolean): number | Sending {
    const item = itemOf(guest, dialog, id);
    if (item !== 0) return getWindowText(guest, item, buffer, capacity, wide);
    if (buffer !== 0) writeText(guest.memory, buffer, Math.min(capacity, 1), "", wide);
    return 0;
}

type Run = (wide: boolean) => SendingExport<WindowGuest>[1];
const both = (name: string, signature: string, run: Run): SendingExports<WindowGuest> => ansiAndWide(name, signature, run);

export const WINDOW_TEXT_EXPORTS: SendingExports<WindowGuest> = {
    ...both("SetWindowText", "hp:u", wide => (guest, hwnd, text) => sendText(guest, hwnd, WM_SETTEXT, 0, text, wide)),
    ...both("GetWindowText", "hpi:i", wide => (guest, hwnd, buffer, capacity) => getWindowText(guest, hwnd, buffer, capacity, wide)),
    ...both("GetWindowTextLength", "h:i", wide => (guest, hwnd) => sendText(guest, hwnd, WM_GETTEXTLENGTH, 0, 0, wide)),
    ...both("SetDlgItemText", "hup:u", wide => (guest, dialog, id, text) => setItemText(guest, dialog, id, text, wide)),
    ...both("GetDlgItemText", "hupi:u", wide => (guest, dialog, id, buffer, capacity) => getItemText(guest, dialog, id, buffer, capacity, wide)),
};
