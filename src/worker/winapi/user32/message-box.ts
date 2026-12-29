/**
 * What a message box is made of, for both ABIs: the types there are, the dialog template USER makes of
 * a call, and what answers it. The numbers were measured on Windows 11 at 96 DPI and are in dialog
 * units of the 8 point font. The dialog itself runs in modules/user32/dialog-messagebox.ts.
 */
import { ERROR_INVALID_WINDOW_HANDLE, ERROR_SUCCESS } from "../../core/thunking/thunk-errors";
import type { ParsedDlgItem, ParsedDlgTemplate } from "../../modules/user32/dialog-template";
import { windows } from "../../modules/user32/shared-state";

export const IDOK = 1, IDCANCEL = 2, IDABORT = 3, IDRETRY = 4, IDIGNORE = 5, IDYES = 6, IDNO = 7, IDHELP = 9,
    IDTRYAGAIN = 10, IDCONTINUE = 11, IDTIMEOUT = 32000;
/** The ids of the two Static controls. */
export const ID_ICON = 20, ID_TEXT = 0xFFFF;

const ERROR_INVALID_MSGBOX_STYLE = 1438;

const MB_TYPEMASK = 0xF, MB_ICONMASK = 0xF0, MB_USERICON = 0x80, MB_SYSTEMMODAL = 0x1000, MB_TASKMODAL = 0x2000, MB_MODEMASK = 0x3000,
    MB_HELP = 0x4000, MB_SETFOREGROUND = 0x10000, MB_TOPMOST = 0x40000, MB_RIGHT = 0x80000, MB_RTLREADING = 0x100000;

const TYPES: readonly (readonly number[])[] = [
    [IDOK], [IDOK, IDCANCEL], [IDABORT, IDRETRY, IDIGNORE], [IDYES, IDNO, IDCANCEL], [IDYES, IDNO], [IDRETRY, IDCANCEL],
    [IDCANCEL, IDTRYAGAIN, IDCONTINUE],
];

const LABELS: Readonly<Record<number, string>> = {
    [IDOK]: "OK", [IDCANCEL]: "Cancel", [IDABORT]: "&Abort", [IDRETRY]: "&Retry", [IDIGNORE]: "&Ignore", [IDYES]: "&Yes",
    [IDNO]: "&No", [IDHELP]: "Help", [IDTRYAGAIN]: "&Try Again", [IDCONTINUE]: "&Continue",
};

/** Why there is no box, or 0. */
export function messageBoxError(type: number, owner: number): number {
    if ((type & MB_TYPEMASK) >= TYPES.length) return ERROR_INVALID_MSGBOX_STYLE;
    return owner !== 0 && !windows.has(owner) ? ERROR_INVALID_WINDOW_HANDLE : ERROR_SUCCESS;
}

/** The ids of the buttons from left to right. */
export function messageBoxButtons(type: number): readonly number[] {
    const buttons = TYPES[type & MB_TYPEMASK]!;
    return (type & MB_HELP) === 0 ? buttons : [...buttons, IDHELP];
}

/** MB_DEFBUTTONn. One that the box does not have gives the first. */
export function defaultMessageBoxButton(type: number): number {
    const buttons = messageBoxButtons(type);
    return buttons[(type >>> 8) & 3] ?? buttons[0]!;
}

/** The only button of a box with OK alone gets the id of Cancel, so that Escape and the close button press it. */
export const messageBoxButtonId = (type: number, button: number): number => (type & MB_TYPEMASK) === 0 && button === IDOK ? IDCANCEL : button;

/** What the function returns when the button with this id is pressed. */
export const messageBoxAnswer = (type: number, id: number): number => (type & MB_TYPEMASK) === 0 && id === IDCANCEL ? IDOK : id;

export const messageBoxTimeout = (type: number): number => (type & MB_TYPEMASK) === 0 ? IDOK : IDTIMEOUT;

/** Without a button for Cancel the box cannot be closed otherwise than by its buttons. */
export const messageBoxCloses = (type: number): boolean =>
    messageBoxButtons(type).some(button => messageBoxButtonId(type, button) === IDCANCEL);

/** All windows of the thread wait for a box without an owner. */
export const messageBoxStopsThread = (type: number, owner: number): boolean => owner === 0 && (type & MB_MODEMASK) === MB_TASKMODAL;

/** The system icon (IDI_*) of the type, 0 for none and MB_USERICON for one of the program. */
export function messageBoxIcon(type: number): number {
    const icon = type & MB_ICONMASK;
    if (icon === MB_USERICON) return MB_USERICON;
    return icon >= 0x10 && icon <= 0x40 ? 32512 + (icon >>> 4) : 0;
}

/** What Ctrl+C puts into the clipboard. */
export function messageBoxCopy(caption: string, text: string, type: number): string {
    const line = "-".repeat(27) + "\r\n";
    const labels = messageBoxButtons(type).map(button => LABELS[button]!.replace("&", "") + "   ").join("");
    return `${line}${caption}\r\n${line}${text.replace(/\r?\n/g, "\r\n")}\r\n${line}${labels}\r\n${line}`;
}

export interface TextSize { readonly width: number; readonly height: number }

export interface MessageBoxMeasure {
    /** The text wrapped at `width` pixels, as DrawText does it for a Static with SS_EDITCONTROL. */
    text(text: string, width: number): TextSize;
    /** The width of the title in the title bar. */
    caption(text: string): number;
    readonly screen: TextSize;
    /** What the window has around its client area. */
    readonly frame: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
}

export interface MessageBoxLayout {
    readonly template: ParsedDlgTemplate;
    /** Where the client area goes on the screen, in pixels. */
    readonly x: number;
    readonly y: number;
}

const FONT_POINTS = 8, BASE_X = 6, BASE_Y = 13;
const toPixelsX = (units: number): number => Math.round(units * BASE_X / 4), toPixelsY = (units: number): number => Math.round(units * BASE_Y / 8);
const toUnitsX = (pixels: number): number => Math.round(pixels * 4 / BASE_X), toUnitsY = (pixels: number): number => Math.round(pixels * 8 / BASE_Y);

const MARGIN = 14, TEXT_X = 7, TEXT_X_BY_ICON = 41, ICON_HEIGHT = 21, MAX_CLIENT = 274;
const BUTTON_WIDTH = 50, BUTTON_HEIGHT = 14, BUTTON_GAP = 16 / 3, BUTTONS_LEFT = 18, BUTTONS_RIGHT = 10, ABOVE_BUTTONS = 19, BELOW_BUTTONS = 6;
/** The close button and what surrounds the title. */
const CAPTION_EXTRA = 36;

const WS_EX_RIGHT = 0x1000, WS_EX_LAYOUTRTL = 0x400000, WS_EX_TOPMOST = 8, SS_RIGHT = 2, WS_GROUP = 0x20000, BS_DEFPUSHBUTTON = 1;

export function layoutMessageBox(text: string, caption: string, type: number, measure: MessageBoxMeasure): MessageBoxLayout {
    const { screen, frame } = measure;
    const buttons = messageBoxButtons(type), standard = defaultMessageBoxButton(type);
    const icon = messageBoxIcon(type) !== 0, textX = icon ? TEXT_X_BY_ICON : TEXT_X;
    const widest = Math.min(MAX_CLIENT, Math.floor((screen.width - frame.left - frame.right) * 4 / BASE_X));

    const size = measure.text(text, toPixelsX(widest - textX - 21));
    const wrapped = text === "" ? { width: 2, height: 2 } : { width: toUnitsX(size.width) + 1, height: toUnitsY(size.height) + 1 };
    const row = buttons.length * BUTTON_WIDTH + (buttons.length - 1) * BUTTON_GAP;
    const around = icon ? 92 : 42, byText = toUnitsX(size.width + around);
    const width = Math.max(byText, Math.round(BUTTONS_LEFT + row + BUTTONS_RIGHT),
        Math.min(widest, toUnitsX(measure.caption(caption) + CAPTION_EXTRA)));
    const buttonY = MARGIN + Math.max(wrapped.height, icon ? ICON_HEIGHT : 0) + ABOVE_BUTTONS;
    const height = buttonY + BUTTON_HEIGHT + BELOW_BUTTONS;

    const mirrored = (type & MB_RTLREADING) !== 0, right = (type & MB_RIGHT) !== 0;
    const side = mirrored ? WS_EX_LAYOUTRTL : right ? WS_EX_RIGHT : 0;
    const controls: ParsedDlgItem[] = buttons.map((button, i) => ({
        className: "Button", title: LABELS[button]!, id: button,
        style: (0x50010000 | (i === 0 ? WS_GROUP : 0) | (button === standard ? BS_DEFPUSHBUTTON : 0)) >>> 0, exStyle: mirrored ? WS_EX_LAYOUTRTL : 0,
        x: Math.round(width - BUTTONS_RIGHT - row + i * (BUTTON_WIDTH + BUTTON_GAP)), y: buttonY, cx: BUTTON_WIDTH, cy: BUTTON_HEIGHT,
    }));
    if (icon) {
        controls.push({ className: "Static", title: "", id: ID_ICON, style: 0x50020003, exStyle: mirrored ? WS_EX_LAYOUTRTL : 0, x: MARGIN, y: MARGIN, cx: 0, cy: 0 });
    }
    const textWidth = width > byText ? width - textX - (icon ? 19 : 20) : wrapped.width;
    controls.push({
        className: "Static", title: text, id: ID_TEXT, style: 0x50022080 | (right !== mirrored ? SS_RIGHT : 0), exStyle: side,
        x: right && !mirrored ? width - 10 - textWidth : textX,
        y: MARGIN + (icon ? Math.max(0, Math.round((ICON_HEIGHT - wrapped.height) / 2)) : 0), cx: textWidth, cy: wrapped.height,
    });

    const system = (type & MB_MODEMASK) === MB_SYSTEMMODAL;
    const windowWidth = toPixelsX(width) + frame.left + frame.right, windowHeight = toPixelsY(height) + frame.top + frame.bottom;
    return {
        template: {
            style: (system ? 0x84C80347 : (type & MB_SETFOREGROUND) !== 0 ? 0x84C803C5 : 0x84C801C5) >>> 0,
            exStyle: ((system ? 0x10108 : 0x10101) | ((type & MB_TOPMOST) !== 0 ? WS_EX_TOPMOST : 0) | side) >>> 0,
            x: 0, y: 0, cx: width, cy: height, title: caption, fontSize: FONT_POINTS, fontName: "MS Shell Dlg", menuId: 0,
            windowClass: "#32770", controls,
        },
        x: Math.trunc((screen.width - windowWidth) / 2) + frame.left,
        // A box that is higher than the screen loses its lower end.
        y: Math.max(0, Math.trunc((screen.height - windowHeight) / 2)) + frame.top,
    };
}
