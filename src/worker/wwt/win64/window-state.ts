import type { User32ClassInfo } from "../../modules/user32/class";
import { removeWindowUpdate } from "../../modules/user32/paint-region";
import { windows as views } from "../../modules/user32/shared-state";
import { clientRectFromWindowPos, removeWindowPlacement } from "../../modules/user32/window-geometry";
import type { Win64Call, Win64Handler } from "./abi";
import type { Desktop } from "./desktop";
import type { Win64Machine } from "./machine";
import { WindowView } from "./window-view";

const WS_CHILD = 0x40000000;

export function installWindowState(machine: Win64Machine, desktop: Desktop) {
    const { memory } = machine, windows = desktop.windowManager;
    const user = (name: string, fn: Win64Handler) => machine.imports.define("user32.dll", name, fn);
    const fail = (c: Win64Call, error = 1400) => { memory.set32(c.teb + 0x68n, error); return 0; };

    /** The rectangle is the one of the whole window. */
    function create(hwnd: number, x: number, y: number, width: number, height: number, windowClass: User32ClassInfo, menu: number, module: number, wide: boolean): WindowView {
        const win = windows.getWindow(hwnd)!, view = new WindowView(win, windowClass, menu, module, wide);
        views.set(hwnd, view);
        if (view.parent) views.get(view.parent)?.children.push(hwnd);
        Object.assign(view, clientRectFromWindowPos(view, x, y, width, height));
        if (win.title && !(win.style & WS_CHILD)) desktop.notifyWindowTitle?.(win.title, "CreateWindowEx", win.visible);
        return view;
    }
    function drop(hwnd: number) {
        removeWindowPlacement(hwnd);
        removeWindowUpdate(hwnd);
        const siblings = views.get(views.get(hwnd)?.parent ?? 0)?.children;
        if (siblings?.includes(hwnd)) siblings.splice(siblings.indexOf(hwnd), 1);
        views.delete(hwnd);
    }
    user("ValidateRect", c => {
        const win = windows.getWindow(c.u32(0));
        if (!win) return fail(c);
        if (c.arg(1)) {
            if (!memory.valid(c.arg(1), 16)) return fail(c, 998);
            const r = memory.view(c.arg(1), 16);
            if (r.getInt32(0, true) > 0 || r.getInt32(4, true) > 0 ||
                r.getInt32(8, true) < win.rect.w || r.getInt32(12, true) < win.rect.h) return 1;
        }
        windows.clearPaintMessage(win.hwnd);
        return 1;
    });
    return { create, drop };
}
