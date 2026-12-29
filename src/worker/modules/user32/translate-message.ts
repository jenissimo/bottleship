/**
 * TranslateMessage: a WM_KEYDOWN / WM_SYSKEYDOWN that produces a character posts the
 * matching WM_CHAR / WM_SYSCHAR to the same window. The character is the one the press
 * typed on the HOST keyboard layout when its producer knows it; a press without one
 * (on-screen keys, injected input) is read off the US table. A Unicode window gets the
 * UTF-16 unit, an ANSI window a message for each byte in the ANSI code page. Shared by the guest's
 * own TranslateMessage call and the modal dialog loop, which runs it on the app's behalf
 * exactly as DialogBox's internal GetMessage/IsDialogMessage/TranslateMessage loop does.
 */
import { System } from '../../core/system';
import { doubleBytePage } from '../../core/double-byte-page';
import { EmulatorConfig, encodeAnsiString } from '../../core/emulator-config-manager';
import { convertFromAnsi } from '../../core/memory/ansi-text';
import { KEY_TEXT_NONE, KEY_TEXT_UNKNOWN } from '../../../input/sab-layout';
import { takesWideText } from './class';
import { windows } from './shared-state';

const WM_KEYDOWN = 0x0100;
const WM_SYSKEYDOWN = 0x0104;
const WM_CHAR = 0x0102;
const WM_SYSCHAR = 0x0106;
const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12;
const VK_CAPITAL = 0x14;

const OEM_US: Record<number, [number, number]> = {
    0xBA: [0x3B, 0x3A], // ;  :
    0xBB: [0x3D, 0x2B], // =  +
    0xBC: [0x2C, 0x3C], // ,  <
    0xBD: [0x2D, 0x5F], // -  _
    0xBE: [0x2E, 0x3E], // .  >
    0xBF: [0x2F, 0x3F], // /  ?
    0xC0: [0x60, 0x7E], // `  ~
    0xDB: [0x5B, 0x7B], // [  {
    0xDC: [0x5C, 0x7C], // \  |
    0xDD: [0x5D, 0x7D], // ]  }
    0xDE: [0x27, 0x22], // '  "
};

export function vkToChar(vk: number, shiftDown: boolean, capsLock: boolean): number {
    const upper = shiftDown !== capsLock;
    if (vk >= 0x41 && vk <= 0x5A) return upper ? vk : (vk + 32);
    if (vk >= 0x30 && vk <= 0x39) return shiftDown ? ')!@#$%^&*('.charCodeAt(vk - 0x30) : vk;
    if (vk >= 0x60 && vk <= 0x69) return 0x30 + (vk - 0x60);
    if (vk === 0x6A) return 0x2A;
    if (vk === 0x6B) return 0x2B;
    if (vk === 0x6D) return 0x2D;
    if (vk === 0x6E) return 0x2E;
    if (vk === 0x6F) return 0x2F;
    if (vk === 0x20 || vk === 0x0D || vk === 0x08 || vk === 0x09 || vk === 0x1B) return vk;
    const oem = OEM_US[vk];
    if (oem) return shiftDown ? oem[1] : oem[0];
    return 0;
}

/** controlChar's answer for a key that types nothing with Ctrl down and Alt up. */
export const CONTROL_NONE = -2;

/**
 * The control character a key types with Ctrl down and Alt up; CONTROL_NONE when the key
 * types nothing. Keyed by virtual key, as the US layout's table (kbdus) has it: a key with
 * no Ctrl column, or a WCH_NONE entry there, types nothing, whatever the host layout would
 * have typed without Ctrl. 0x00 (Ctrl+Shift+2) is a character, which is why "none" is not 0.
 *
 *   key                 | plain   | Shift   | Ctrl        | Ctrl+Shift
 *   A..Z                | a..z    | A..Z    | 01..1A      | 01..1A
 *   [ \ ] VK_OEM_102    | [ \ ] \ | { | } | | 1B 1C 1D 1C | none
 *   Backspace           | 08      | 08      | 7F          | none
 *   Esc                 | 1B      | 1B      | 1B          | none
 *   Enter               | 0D      | 0D      | 0A          | none
 *   Space               | 20      | 20      | 20          | none
 *   Cancel (Ctrl+Break) | 03      | 03      | 03          | none
 *   2 6 -               | 2 6 -   | @ ^ _   | none        | 00 1E 1F
 *   any other key       |         |         | none        | none
 *
 * The Cancel row only matches when the host reports Ctrl+Pause as VK_CANCEL (keyCode 3,
 * as Chrome on Windows does); a host that reports VK_PAUSE (19) never reaches it.
 */
export function controlChar(vk: number, shiftDown: boolean): number {
    if (vk >= 0x41 && vk <= 0x5A) return vk - 0x40;
    let column = -1;
    switch (vk) {
        case 0xDB: column = 0x1B; break;   // [
        case 0xDC: column = 0x1C; break;   // \
        case 0xDD: column = 0x1D; break;   // ]
        case 0xE2: column = 0x1C; break;   // VK_OEM_102, the ISO \ key
        case 0x08: column = 0x7F; break;   // Backspace
        case 0x1B: column = 0x1B; break;   // Esc
        case 0x0D: column = 0x0A; break;   // Enter
        case 0x20: column = 0x20; break;   // Space
        case 0x03: column = 0x03; break;   // VK_CANCEL (Ctrl+Break)
    }
    if (column >= 0) return shiftDown ? CONTROL_NONE : column;
    if (shiftDown) {
        if (vk === 0x32) return 0x00;   // 2
        if (vk === 0x36) return 0x1E;   // 6
        if (vk === 0xBD) return 0x1F;   // -
    }
    return CONTROL_NONE;
}

/** A host-typed UTF-16 unit in the ANSI code page; null when the page has no such character. */
export function hostTextToBytes(unit: number): Uint8Array | null {
    if (unit < 0x80) return Uint8Array.of(unit);
    const bytes = encodeAnsiString(String.fromCharCode(unit), EmulatorConfig.getInstance().ansiCodePage, 0);
    return bytes[0] === 0 ? null : bytes;
}

/** That character for the functions that give one byte; 0 when it is none. */
export function hostTextToChar(unit: number): number {
    const bytes = hostTextToBytes(unit);
    return bytes?.length === 1 ? bytes[0]! : 0;
}

/**
 * The WM_CHAR codes of a key-down whose press typed `text` (KEY_TEXT_*) on the host. A host
 * character the guest's ANSI code page cannot represent (a Cyrillic layout over a cp1252
 * guest) is not typed as nothing in an ANSI window: the key falls back to the US table, which
 * is also the layout the guest is told it has.
 */
export function keyDownChars(text: number, vk: number, shiftDown: boolean, capsLock: boolean, wide: boolean): ArrayLike<number> {
    if (text === KEY_TEXT_NONE) return [];
    if (text !== KEY_TEXT_UNKNOWN) {
        if (wide) return [text];
        const bytes = hostTextToBytes(text);
        if (bytes) return bytes;
    }
    const char = vkToChar(vk, shiftDown, capsLock);
    return char ? [char] : [];
}

/**
 * The unit that a WM_CHAR brings to a window. An ANSI window gets a character of two bytes in two
 * messages: `lead` is what the first one left behind. -1 when this is that first one.
 */
export function unitOfCharMessage(code: number, wide: boolean, lead = 0): number {
    if (wide) return code & 0xFFFF;
    const codePage = EmulatorConfig.getInstance().ansiCodePage, byte = code & 0xFF;
    if (lead) return convertFromAnsi(Uint8Array.of(lead, byte), codePage).charCodeAt(0);
    return doubleBytePage(codePage)?.isLead(byte) ? -1 : convertFromAnsi(Uint8Array.of(byte), codePage).charCodeAt(0);
}

/** Returns true (TranslateMessage's TRUE) when a character message was posted. */
export function translateKeyMessage(hwnd: number, message: number, wParam: number, lParam: number): boolean {
    if (message !== WM_KEYDOWN && message !== WM_SYSKEYDOWN) return false;
    const input = System.getInstance().inputManager;
    const vk = wParam & 0xFF;
    const shiftDown = (input.getKeyState(VK_SHIFT) & 0x8000) !== 0;
    // Ctrl alone selects the control column; Ctrl+Alt is AltGr and types the layout's character.
    const ctrlOnly = (input.getKeyState(VK_CONTROL) & 0x8000) !== 0 && (input.getKeyState(VK_MENU) & 0x8000) === 0;
    let codes: ArrayLike<number>;
    if (ctrlOnly) {
        const control = controlChar(vk, shiftDown);
        if (control === CONTROL_NONE) return false;
        codes = [control];
    } else {
        codes = keyDownChars(input.getKeyDownText(vk), vk, shiftDown, (input.getKeyState(VK_CAPITAL) & 1) !== 0,
            takesWideText(windows.get(hwnd) ?? {}) ?? false);
    }
    for (let i = 0; i < codes.length; i++) {
        System.getInstance().windowManager.postMessage(hwnd, message === WM_SYSKEYDOWN ? WM_SYSCHAR : WM_CHAR, codes[i]!, lParam);
    }
    return codes.length > 0;
}
