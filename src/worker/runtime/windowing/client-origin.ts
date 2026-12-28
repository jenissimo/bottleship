import type { WindowManager, WindowObject } from "./window-manager";

const WS_CHILD = 0x40000000, MAX_PARENT_DEPTH = 32;
type Origin = { x: number; y: number };

/** WindowManager stores child origins relative to the parent's client area. */
export function managedClientOrigin(windows: Pick<WindowManager, "getWindow">, win: WindowObject, out: Origin): Origin {
    out.x = win.rect.x;
    out.y = win.rect.y;
    for (let depth = 0; depth < MAX_PARENT_DEPTH && (win.style & WS_CHILD) && win.parent; depth++) {
        const parent = windows.getWindow(win.parent);
        if (!parent) break;
        out.x += parent.rect.x;
        out.y += parent.rect.y;
        win = parent;
    }
    return out;
}
