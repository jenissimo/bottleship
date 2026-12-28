/** What DefWindowProc does about the place, the state and the end of a window (Wine win32u/defwnd.c). */
import { windows } from "../../modules/user32/shared-state";
import { destroyWindow } from "./destroy";
import { answering, type Sending } from "./sending";
import { positionOf, showWindow, sizeOf } from "./show-window";
import type { WindowGuest } from "./user-guest";
import { SWP, WINDOWPOS } from "./window-pos";

const WM_MOVE = 3, WM_SIZE = 5, WM_CLOSE = 0x10, WM_QUERYOPEN = 0x13, WM_WINDOWPOSCHANGED = 0x47, WM_NCACTIVATE = 0x86, WM_SYSCOMMAND = 0x112;
const SC_MINIMIZE = 0xf020, SC_MAXIMIZE = 0xf030, SC_CLOSE = 0xf060, SC_RESTORE = 0xf120;
const SW_SHOWMAXIMIZED = 3, SW_MINIMIZE = 6, SW_RESTORE = 9;

/** WM_MOVE and WM_SIZE exist only because DefWindowProc makes them out of WM_WINDOWPOSCHANGED. */
function* tellPlace(hwnd: number, moved: boolean, resized: boolean): Sending {
    let window = windows.get(hwnd);
    if (window && moved) yield { hwnd, message: WM_MOVE, wParam: 0, lParam: positionOf(window) };
    window = windows.get(hwnd);
    if (window && resized) {
        const [state, size] = sizeOf(window);
        yield { hwnd, message: WM_SIZE, wParam: state, lParam: size };
    }
    return 0;
}

function* close(hwnd: number): Sending {
    yield { hwnd, message: WM_CLOSE, wParam: 0, lParam: 0 };
    return 0;
}

/** The answer, or undefined for a message that is not about any of it. */
export function defaultProcedure(guest: WindowGuest, hwnd: number, message: number, wParam: number, lParam: number): number | Sending | undefined {
    switch (message) {
        case WM_WINDOWPOSCHANGED: {
            if (lParam === 0) return 0;
            const flags = guest.memory.u32(lParam + WINDOWPOS[guest.memory.pointerSize].flags);
            const moved = !(flags & SWP.NOCLIENTMOVE), resized = !(flags & SWP.NOCLIENTSIZE) || (flags & SWP.STATECHANGED) !== 0;
            return moved || resized ? tellPlace(hwnd, moved, resized) : 0;
        }
        case WM_CLOSE: return answering(destroyWindow(guest, hwnd), 0);
        // TRUE lets the change happen.
        case WM_NCACTIVATE: case WM_QUERYOPEN: return 1;
        case WM_SYSCOMMAND:
            // Windows itself uses the lowest four bits.
            switch (wParam & 0xfff0) {
                case SC_MINIMIZE: return answering(showWindow(guest, hwnd, SW_MINIMIZE), 0);
                case SC_MAXIMIZE: return answering(showWindow(guest, hwnd, SW_SHOWMAXIMIZED), 0);
                case SC_RESTORE: return answering(showWindow(guest, hwnd, SW_RESTORE), 0);
                case SC_CLOSE: return close(hwnd);
                default: return undefined;
            }
        default: return undefined;
    }
}
