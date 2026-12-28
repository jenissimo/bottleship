import { EmulatorConfig, encodeAnsiString } from "../../core/emulator-config-manager";
import type { User32ClassInfo } from "../../modules/user32/class";
import { removeWindowUpdate } from "../../modules/user32/paint-region";
import { windows as views } from "../../modules/user32/shared-state";
import { clientRectFromWindowPos, removeWindowPlacement } from "../../modules/user32/window-geometry";
import type { Win64Call, Win64Handler, Win64Result } from "./abi";
import type { Desktop } from "./desktop";
import type { Win64Machine } from "./machine";
import { WRITE } from "./memory";
import { WindowView } from "./window-view";

const WS_CHILD = 0x40000000, WS_VISIBLE = 0x10000000;
type Send = (hwnd: number, msg: number, wp: bigint, lp: bigint, done: (result: bigint) => Win64Result) => Win64Result;

export function installWindowState(machine: Win64Machine, desktop: Desktop, send: Send,
    stringAt: (ptr: bigint, wide: boolean) => string, unicode: (hwnd: number) => boolean | undefined) {
    const { memory } = machine, windows = desktop.windowManager;
    const user = (name: string, fn: Win64Handler) => machine.imports.define("user32.dll", name, fn);
    const fail = (c: Win64Call, error = 1400) => { memory.set32(c.teb + 0x68n, error); return 0; };

    /** The rectangle is the one of the whole window. */
    function create(hwnd: number, x: number, y: number, width: number, height: number, windowClass: User32ClassInfo, menu: number): WindowView {
        const win = windows.getWindow(hwnd)!, view = new WindowView(win, windowClass, menu);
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
    for (const suffix of ["A", "W"]) {
        user("SetWindowText" + suffix, c => {
            const hwnd = c.u32(0), ptr = c.arg(1), wide = suffix === "W";
            if (!windows.getWindow(hwnd)) return fail(c);
            const targetWide = unicode(hwnd);
            if (targetWide === undefined) return setText(hwnd, ptr, wide);
            if (targetWide === wide || !ptr) return send(hwnd, 12, 0n, ptr, result => result);
            // WM_SETTEXT follows the class's encoding even for a caller using the other API.
            const value = stringAt(ptr, wide) + "\0";
            const ansi = targetWide ? undefined : encodeAnsiString(value, EmulatorConfig.getInstance().ansiCodePage);
            const size = ansi?.length ?? value.length * 2;
            let converted: bigint;
            try { converted = memory.allocate(size); }
            catch { return fail(c, 8); }
            if (ansi) memory.bytes(converted, size, WRITE).set(ansi);
            else {
                const view = memory.view(converted, size, WRITE);
                for (let i = 0; i < value.length; ++i) view.setUint16(i * 2, value.charCodeAt(i), true);
            }
            return send(hwnd, 12, 0n, converted, result => { memory.free(converted); return result; });
        });
        for (const set of [false, true]) user((set ? "Set" : "Get") + "WindowLong" + suffix, c => {
            const win = windows.getWindow(c.u32(0));
            if (!win) return fail(c);
            const index = c.i32(1);
            if (index !== -16 && index !== -20 && index !== -21) return fail(c, 1413);
            const field = index === -16 ? "style" : index === -20 ? "exStyle" : "userData";
            const previous = win[field];
            if (set) {
                win[field] = c.u32(2);
                if (index === -16) {
                    win.visible = !!(win.style & WS_VISIBLE);
                    desktop.refreshHostView?.();
                }
            }
            return previous;
        });
    }
    function setText(hwnd: number, text: bigint, wide: boolean) {
        const win = windows.getWindow(hwnd);
        if (!win) return 0;
        win.title = stringAt(text, wide);
        if (!(win.style & WS_CHILD)) desktop.notifyWindowTitle?.(win.title, "WM_SETTEXT", win.visible);
        return 1;
    }
    return { create, drop, setText };
}
