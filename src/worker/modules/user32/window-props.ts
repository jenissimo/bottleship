/** Properties of windows: the window longs, the text and whether the window is enabled. */
import { ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import { Logger, LogCategory } from '../../core/logger';
import { exports32 } from '../../winapi/guest32';
import { WINDOW_LONG_EXPORTS } from '../../winapi/user32/window-longs';
import { WINDOW_TEXT_EXPORTS } from '../../winapi/user32/window-text';
import { windows } from './shared-state';
import { System } from '../../core/system';
import { handleSystemControlMessage } from './dialog-control-messages';
import { invokeWindowMessageSync } from './message';
import { sendingExports32 } from './window-guest';
import { windowGuest32 } from './window-screen';

export function registerWindowPropExports(exports: Record<string, ThunkImplementation>): void {
    Object.assign(exports, exports32(WINDOW_LONG_EXPORTS, windowGuest32), sendingExports32(WINDOW_TEXT_EXPORTS, windowGuest32));

    // DWORD GetWindowContextHelpId(HWND hwnd)
    exports['GetWindowContextHelpId'] = (ctx, mem, args) => {
        // Context help IDs are not used in our emulator — return 0
        return 0;
    };

    // Wine NtUserEnableWindow: a state CHANGE sends WM_ENABLE (a control's class proc
    // repaints itself on it), and a disabled window loses the focus. Without the message a
    // re-enabled button keeps its greyed pixels, since nothing else asks it to repaint.
    exports['EnableWindow'] = (ctx, mem, args) => {
        const hWnd = args[0] >>> 0;
        const bEnable = args[1] !== 0;
        Logger.verbose(LogCategory.USER32, `EnableWindow(0x${hWnd.toString(16)}, ${bEnable})`);
        const window = windows.get(hWnd);
        if (!window) return 0;
        const WS_DISABLED_FLAG = 0x08000000;
        const WM_ENABLE = 0x000A;
        const wasDisabled = (window.style & WS_DISABLED_FLAG) !== 0;
        // Returns TRUE if the window was PREVIOUSLY disabled.
        const result = wasDisabled ? 1 : 0;
        if (bEnable !== wasDisabled) return result;
        if (bEnable) window.style &= ~WS_DISABLED_FLAG;
        else window.style |= WS_DISABLED_FLAG;
        const wm = System.getInstance().windowManager;
        const wmWin = wm.getWindow(hWnd);
        if (wmWin) wmWin.style = window.style;
        if (!bEnable && wm.getFocusHwnd() === hWnd) wm.setFocus(0);
        const sent = invokeWindowMessageSync(
            ctx, mem, hWnd, WM_ENABLE, bEnable ? 1 : 0, 0, 8, 'EnableWindow', () => result);
        if (sent) return sent;
        if (window.isSystemControl) handleSystemControlMessage(window, WM_ENABLE, bEnable ? 1 : 0, 0, mem);
        return result;
    };
}
