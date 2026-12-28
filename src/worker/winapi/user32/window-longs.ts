/** GetWindowLong, SetWindowLong and the functions of other sizes (Wine win32u/window.c, set_window_long_internal). */
import { ERROR_ACCESS_DENIED, ERROR_INVALID_INDEX, ERROR_INVALID_WINDOW_HANDLE } from "../../core/thunking/thunk-errors";
import { takesWideText, windowClassOf } from "../../modules/user32/class";
import { windows, type WindowInfo } from "../../modules/user32/shared-state";
import { DESKTOP_HWND } from "../../runtime/windowing/window-manager";
import { ansiAndWide, fail, type Guest, type SharedExports } from "../guest";
import { adopt } from "./family";
import type { WindowGuest } from "./user-guest";
import { setStyle, setVisible } from "./window-pos";

const WNDPROC = -4, HINSTANCE = -6, HWNDPARENT = -8, ID = -12, STYLE = -16, EXSTYLE = -20, USERDATA = -21;
const WORD = 2, LONG = 4;
const WS_MINIMIZE = 0x20000000, WS_VISIBLE = 0x10000000, WS_EX_TOPMOST = 8;
/** WS_POPUP, WS_VISIBLE, WS_CLIPSIBLINGS and WS_CLIPCHILDREN. */
const DESKTOP_STYLE = 0x96000000;

const joined = (low: number, high: number): number => low + high * 2 ** 32;

function halves(guest: Guest, value: number): number {
    guest.upper = Math.floor(value / 2 ** 32);
    return value >>> 0;
}

function handle(guest: Guest, value: number): number {
    guest.upper = value >> 31 >>> 0;
    return value >>> 0;
}

const view = (words: Uint32Array): DataView => new DataView(words.buffer, words.byteOffset, words.byteLength);
const extraLong = (words: Uint32Array, at: number): number => at % LONG === 0 ? words[at / LONG]! : view(words).getUint32(at, true);

/** Undefined for an index that the window does not have. Leaves the upper half in `guest.upper`. */
function read(guest: WindowGuest, window: WindowInfo, index: number, size: number, wide: boolean): number | undefined {
    guest.upper = 0;
    if (index >= 0) {
        const words = window.extraBytes;
        if (words === undefined || index + size > (window.cbWndExtra ?? 0)) return undefined;
        if (size === WORD) return view(words).getUint16(index, true);
        if (size > LONG) guest.upper = extraLong(words, index + LONG);
        return extraLong(words, index);
    }
    if (index === USERDATA) {
        guest.upper = window.userDataUpper ?? 0;
        return size === WORD ? (window.userData ?? 0) & 0xffff : (window.userData ?? 0) >>> 0;
    }
    if (size === WORD) return undefined;
    switch (index) {
        case ID: return handle(guest, window.controlId ?? window.hMenu ?? 0);
        case STYLE: return window.style >>> 0;
        case EXSTYLE: return (window.exStyle ?? 0) >>> 0;
    }
    // GetWindowLong of a 64-bit program does not know the values that are pointers.
    if (size < guest.memory.pointerSize) return undefined;
    switch (index) {
        case WNDPROC: return halves(guest, guest.procedureOf(window, wide));
        case HINSTANCE: return halves(guest, window.hInstance ?? windowClassOf(window)?.hInstance ?? 0);
        case HWNDPARENT: return handle(guest, window.parent ?? 0);
        default: return undefined;
    }
}

function writeExtra(guest: WindowGuest, window: WindowInfo, at: number, size: number, low: number, high: number, previous: number): void {
    const words = view(window.extraBytes!), { pointerSize } = guest.memory;
    if (size === WORD) words.setUint16(at, low, true);
    else words.setUint32(at, low, true);
    if (size > LONG) words.setUint32(at + LONG, high, true);
    // DWLP_DLGPROC. As long as nobody has subclassed the dialog, its messages go straight to this procedure.
    if (at === pointerSize && size === pointerSize && window.nativeClassName === "#32770" && window.wndProc === joined(previous, guest.upper)) {
        window.wndProc = joined(low, high);
    }
}

function restyle(guest: WindowGuest, window: WindowInfo, asked: number): void {
    const before = window.style;
    // Only ShowWindow and its like bring a window back from its icon.
    const style = (asked | (before & WS_MINIMIZE)) >>> 0;
    if (style === before >>> 0) return;
    setStyle(guest.windows, window, style, ~style);
    if (((style ^ before) & WS_VISIBLE) !== 0) setVisible(guest.windows, window, (style & WS_VISIBLE) !== 0);
    guest.screen.refresh();
}

function restyleExtended(guest: WindowGuest, window: WindowInfo, asked: number): void {
    // Only SetWindowPos changes the order of the desktop.
    const object = guest.windows.getWindow(window.handle), topmost = (object ?? window).exStyle! & WS_EX_TOPMOST;
    window.exStyle = ((asked & ~WS_EX_TOPMOST) | topmost) >>> 0;
    if (object) object.exStyle = window.exStyle;
}

function get(guest: WindowGuest, hwnd: number, index: number, size: number, wide = false): number {
    const window = windows.get(hwnd);
    if (window !== undefined) return read(guest, window, index, size, wide) ?? fail(guest, ERROR_INVALID_INDEX);
    guest.upper = 0;
    if (hwnd !== DESKTOP_HWND) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    if (size === WORD || (index !== STYLE && index !== EXSTYLE)) return fail(guest, ERROR_INVALID_INDEX);
    return index === STYLE ? DESKTOP_STYLE : 0;
}

/** Answers with the previous value. WM_STYLECHANGING and WM_STYLECHANGED are not sent. */
function set(guest: WindowGuest, hwnd: number, index: number, size: number, low: number, high: number, wide = false): number {
    const window = windows.get(hwnd);
    if (window === undefined) {
        guest.upper = 0;
        return fail(guest, hwnd === DESKTOP_HWND ? ERROR_ACCESS_DENIED : ERROR_INVALID_WINDOW_HANDLE);
    }
    const previous = read(guest, window, index, size, wide);
    if (previous === undefined) return fail(guest, ERROR_INVALID_INDEX);
    switch (index) {
        case USERDATA:
            window.userData = size === WORD ? (((window.userData ?? 0) & 0xffff0000) | (low & 0xffff)) >>> 0 : low;
            if (size !== WORD && guest.memory.pointerSize > LONG) window.userDataUpper = high;
            break;
        case ID: window.controlId = low; break;
        case STYLE: restyle(guest, window, low); break;
        case EXSTYLE: restyleExtended(guest, window, low); break;
        case WNDPROC:
            guest.subclass(window, joined(low, high));
            window.unicode = wide;
            break;
        case HINSTANCE: window.hInstance = joined(low, high); break;
        case HWNDPARENT:
            if (!adopt(guest, window, low)) return guest.upper = 0;
            break;
        default: writeExtra(guest, window, index, size, low, high, previous);
    }
    return previous;
}

function isUnicode(guest: Guest, hwnd: number): number {
    const window = windows.get(hwnd);
    return window === undefined ? fail(guest, ERROR_INVALID_WINDOW_HANDLE) : +(takesWideText(window) ?? false);
}

/** A 32-bit value is a signed one where 64 bits are kept. */
const sign = (value: number): number => value >> 31 >>> 0;

export const WINDOW_LONG_EXPORTS: SharedExports<WindowGuest> = {
    ...ansiAndWide<WindowGuest>("GetWindowLong", "hi:u", wide => (guest, hwnd, index) => get(guest, hwnd, index, LONG, wide)),
    ...ansiAndWide<WindowGuest>("SetWindowLong", "hiu:u", wide => (guest, hwnd, index, value) => set(guest, hwnd, index, LONG, value, sign(value), wide)),
    ...ansiAndWide<WindowGuest>("GetWindowLongPtr", "hi:m", wide => (guest, hwnd, index) => get(guest, hwnd, index, guest.memory.pointerSize, wide)),
    ...ansiAndWide<WindowGuest>("SetWindowLongPtr", "him:m", wide => (guest, hwnd, index, low, high) =>
        set(guest, hwnd, index, guest.memory.pointerSize, low, high, wide)),
    GetWindowWord: ["hi:u", (guest, hwnd, index) => get(guest, hwnd, index, WORD)],
    SetWindowWord: ["hiu:u", (guest, hwnd, index, value) => set(guest, hwnd, index, WORD, value, 0)],
    IsWindowUnicode: ["h:u", isUnicode],
};
