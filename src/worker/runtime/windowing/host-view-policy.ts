/**
 * Which rectangle V of the guest screen the host surface shows: the one selection rule.
 *
 * - V is the client rectangle of the foreground window's root, clipped to the screen. The
 *   root is found through WS_CHILD parents and through the owners of popups, so an owned
 *   dialog keeps its game window framed. A popup root (a launcher dialog, a borderless
 *   window) is framed only when a windowed device presents into it, so a borderless
 *   windowed game smaller than the screen fills the host surface and a launcher does not.
 * - A root that covers the screen, exclusive DirectDraw (which owns the display), and the
 *   "show the whole desktop" setting give the screen.
 * - A visible top-level window outside V that is not in the root's owner chain (an
 *   ownerless MessageBox, a launcher behind the game) gives the screen rather than
 *   clipping that window away.
 *
 * Nothing here is saved: V follows from the windows and the mode, and a restore republishes
 * it. System publishes only a change, so a title that sizes its window every frame does not
 * republish.
 */

import { System, type HostView } from "../../core/system";
import { EmulatorConfig } from "../../core/emulator-config-manager";
import { getVirtualScreenRect, windows, type WindowInfo } from "../../modules/user32/shared-state";
import { MENU_BAR_HEIGHT } from "../../modules/user32/menu";
import type { WindowManager, WindowObject } from "./window-manager";
import { presentingDeviceWindow, setPresentingDeviceWindowListener } from "./fullscreen-window";

const WS_POPUP = 0x80000000;
const WS_CHILD = 0x40000000;
const WS_MINIMIZE = 0x20000000;
const MAX_CHAIN = 32;

type ViewWindow = WindowInfo | WindowObject;
type Source = Pick<WindowManager, "getWindow" | "getAllWindows"> | undefined;

function findWindow(source: Source, hwnd: number): ViewWindow | undefined {
    return source ? source.getWindow(hwnd) : windows.get(hwnd);
}

function isTopLevel(win: ViewWindow): boolean {
    return (win.style & WS_CHILD) === 0;
}

/** The foreground window's root: up through WS_CHILD parents, then through popup owners. */
function foregroundRoot(source: Source, hwnd: number): ViewWindow | undefined {
    let win = hwnd ? findWindow(source, hwnd >>> 0) : undefined;
    for (let i = 0; win && i < MAX_CHAIN && !isTopLevel(win) && win.parent; i++) win = findWindow(source, win.parent);
    for (let i = 0; win && i < MAX_CHAIN && (win.style & WS_POPUP) !== 0 && win.parent; i++) {
        const owner = findWindow(source, win.parent);
        if (!owner || !isTopLevel(owner)) break;
        win = owner;
    }
    return win && isTopLevel(win) ? win : undefined;
}

/** A windowed device presents into `root` or into one of its WS_CHILD descendants. */
function presentsIntoRoot(source: Source, root: ViewWindow): boolean {
    let win = findWindow(source, presentingDeviceWindow());
    for (let i = 0; win && i < MAX_CHAIN && !isTopLevel(win) && win.parent; i++) win = findWindow(source, win.parent);
    return win === root;
}

function inOwnerChain(source: Source, root: ViewWindow, win: ViewWindow): boolean {
    let cur: ViewWindow | undefined = root;
    for (let i = 0; cur && i < MAX_CHAIN; i++) {
        if (cur === win) return true;
        cur = cur.parent ? findWindow(source, cur.parent) : undefined;
    }
    return false;
}

/** Fills `out` with V. */
export function selectHostView(out: HostView): void {
    const screen = getVirtualScreenRect();
    out.x = screen.left;
    out.y = screen.top;
    out.width = screen.right - screen.left;
    out.height = screen.bottom - screen.top;

    if (EmulatorConfig.getInstance().showWholeDesktop) return;
    const system = System.getInstance();
    if (system.ddrawContext?.cooperative?.exclusive) return;

    // Win64 WNDPROCs do not fit the i386 user32 window table.
    const source = system.guests.amd64 ? system.windowManager : undefined;
    const root = foregroundRoot(source, system.windowManager?.getForegroundHwnd?.() ?? 0);
    if (!root || !root.visible || (root.style & WS_MINIMIZE) !== 0) return;
    if ((root.style & WS_POPUP) !== 0 && !presentsIntoRoot(source, root)) return;

    // Include the GDI menu on the same screen plane used for rendering and input.
    const menuHeight = "hMenu" in root && root.hMenu && !presentingDeviceWindow() ? MENU_BAR_HEIGHT : 0;
    const rect = "rect" in root ? root.rect : root;
    const right = rect.x + ("w" in rect ? rect.w : rect.width);
    const bottom = rect.y + ("h" in rect ? rect.h : rect.height);
    const x0 = Math.max(screen.left, rect.x), y0 = Math.max(screen.top, rect.y - menuHeight);
    const fullClient = rect.x === screen.left && rect.y === screen.top &&
        presentingDeviceWindow() === ("hwnd" in root ? root.hwnd : root.handle);
    const x1 = fullClient ? right : Math.min(screen.right, right);
    const y1 = fullClient ? bottom : Math.min(screen.bottom, bottom);
    if (x1 <= x0 || y1 <= y0) return;
    if (!fullClient && x0 <= screen.left && y0 <= screen.top && x1 >= screen.right && y1 >= screen.bottom) return;

    for (const win of source ? source.getAllWindows() : windows.values()) {
        if (!win.visible || !isTopLevel(win)) continue;
        const r = "rect" in win ? win.rect : win;
        const width = "w" in r ? r.w : r.width, height = "h" in r ? r.h : r.height;
        if (width <= 0 || height <= 0) continue;
        if (r.x >= x0 && r.y >= y0 && r.x + width <= x1 && r.y + height <= y1) continue;
        if (inOwnerChain(source, root, win)) continue;
        return;
    }

    out.x = x0;
    out.y = y0;
    out.width = x1 - x0;
    out.height = y1 - y0;
}

/** Re-derive V after anything it depends on changed; publishes only a change. */
export function refreshHostView(): void {
    System.getInstance().refreshHostView();
}

/** Installs the rule (user32's window observers do, with the window manager). */
export function installHostViewPolicy(wm: WindowManager): void {
    System.getInstance().setHostViewSelector(selectHostView);
    wm.registerForegroundWindowObserver(refreshHostView);
    setPresentingDeviceWindowListener(refreshHostView);
}
