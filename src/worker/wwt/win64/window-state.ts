import { systemMetricForDpi } from "../../modules/user32/dpi-metrics";
import { EmulatorConfig, encodeAnsiString } from "../../core/emulator-config-manager";
import { getVirtualScreenRect } from "../../modules/user32/shared-state";
import { getWindowFrameMetrics } from "../../modules/user32/window-geometry";
import type { WindowObject } from "../../runtime/windowing/window-manager";
import { managedClientOrigin } from "../../runtime/windowing/client-origin";
import type { Win64Call, Win64Handler, Win64Result } from "./abi";
import type { Desktop } from "./desktop";
import type { Win64Machine } from "./machine";
import { WRITE } from "./memory";

const WS_CHILD = 0x40000000, WS_VISIBLE = 0x10000000, WS_MINIMIZE = 0x20000000, WS_MAXIMIZE = 0x01000000;
const WM_MOVE = 3, WM_SIZE = 5, WM_ACTIVATE = 6, WM_SETFOCUS = 7, WM_KILLFOCUS = 8, WM_PAINT = 15;
type Send = (hwnd: number, msg: number, wp: bigint, lp: bigint, done: (result: bigint) => Win64Result) => Win64Result;
type Event = [number, number, number, number];
type Box = { x: number; y: number; w: number; h: number };
function packed(x: number, y: number) { return (x & 0xffff) | (y << 16); }

export function installWindowState(machine: Win64Machine, desktop: Desktop, send: Send,
    stringAt: (ptr: bigint, wide: boolean) => string, unicode: (hwnd: number) => boolean | undefined) {
    const { memory } = machine, windows = desktop.windowManager;
    const user = (name: string, fn: Win64Handler) => machine.imports.define("user32.dll", name, fn);
    const fail = (c: Win64Call, error = 1400) => { memory.set32(c.teb + 0x68n, error); return 0; };
    const normal = new Map<number, Box>();
    const outer = new Map<number, Box>();
    const menus = new Set<number>();

    function layout(win: WindowObject, box: Box) {
        const frame = getWindowFrameMetrics(win.style, win.exStyle, menus.has(win.hwnd));
        const child = win.style & WS_CHILD;
        win.clientOffsetX = child ? 0 : frame.padSide;
        win.clientOffsetY = child ? 0 : frame.padTop;
        win.rect.x = box.x + win.clientOffsetX;
        win.rect.y = box.y + win.clientOffsetY;
        win.rect.w = Math.max(0, box.w - win.clientOffsetX * 2);
        win.rect.h = Math.max(0, box.h - win.clientOffsetY - (child ? 0 : frame.padBottom));
        outer.set(win.hwnd, box);
    }
    function create(hwnd: number, box: Box, menu: boolean) {
        if (menu) menus.add(hwnd);
        const win = windows.getWindow(hwnd)!;
        layout(win, box);
        desktop.refreshHostView?.();
        if (win.title && !(win.style & WS_CHILD)) desktop.notifyWindowTitle?.(win.title, "CreateWindowEx", win.visible);
    }
    function drop(hwnd: number) { menus.delete(hwnd); normal.delete(hwnd); outer.delete(hwnd); }
    function notify(events: Event[], result: number): Win64Result {
        let i = 0;
        const next = (): Win64Result => {
            if (i >= events.length) return result;
            const [hwnd, msg, wp, lp] = events[i++];
            return send(hwnd, msg, BigInt(wp), BigInt(lp), next);
        };
        return next();
    }
    function activate(win: WindowObject, events: Event[]) {
        if (win.style & WS_CHILD) return;
        const prev = windows.getActiveHwnd(), focus = windows.getFocusHwnd();
        if (prev === win.hwnd) return;
        windows.setActiveWindow(win.hwnd);
        if (prev) events.push([prev, WM_ACTIVATE, 0, win.hwnd]);
        if (focus) events.push([focus, WM_KILLFOCUS, win.hwnd, 0]);
        events.push([win.hwnd, WM_ACTIVATE, 1, prev], [win.hwnd, WM_SETFOCUS, focus, 0]);
    }
    function visibility(win: WindowObject, visible: boolean, events: Event[]) {
        if (win.visible === visible) return;
        win.visible = visible;
        win.style = (visible ? win.style | WS_VISIBLE : win.style & ~WS_VISIBLE) >>> 0;
        if (win.title && !(win.style & WS_CHILD)) desktop.notifyWindowTitle?.(win.title, "ShowWindow", visible);
        events.push([win.hwnd, 0x18, +visible, 0]);
        if (!visible && windows.getActiveHwnd() === win.hwnd) {
            windows.clearActiveWindow(win.hwnd);
            events.push([win.hwnd, WM_ACTIVATE, 0, 0], [win.hwnd, WM_KILLFOCUS, 0, 0]);
        }
    }
    function changed(win: WindowObject, before: Box, force: boolean, events: Event[], paint = true) {
        desktop.refreshHostView?.();
        const { x, y, w, h } = win.rect;
        const resized = before.w !== w || before.h !== h;
        if (resized || force) {
            const size = win.style & WS_MINIMIZE ? 1 : win.style & WS_MAXIMIZE ? 2 : 0;
            events.push([win.hwnd, WM_SIZE, size, size === 1 ? 0 : packed(w, h)]);
            if (paint && win.visible && size !== 1) windows.postMessage(win.hwnd, WM_PAINT, 0, 0);
        }
        if (force || x !== before.x || y !== before.y) events.push([win.hwnd, WM_MOVE, 0, packed(x, y)]);
    }
    function writeBox(ptr: bigint, box: Box) {
        const view = memory.view(ptr, 16, WRITE);
        view.setInt32(0, box.x, true); view.setInt32(4, box.y, true);
        view.setInt32(8, box.x + box.w, true); view.setInt32(12, box.y + box.h, true);
    }
    const pointOrigin = { x: 0, y: 0 };
    const origin = (win: WindowObject) => managedClientOrigin(windows, win, pointOrigin);
    user("GetSystemMetrics", c => {
        const index = c.i32(0);
        const metric = systemMetricForDpi(index, 96);
        if (metric !== null) return metric;
        switch (index) {
            case 0: case 16: case 61: case 78: return getVirtualScreenRect().right;
            case 1: case 17: case 62: case 79: return getVirtualScreenRect().bottom;
            case 5: case 6: case 19: case 67: case 80: return 1;
            case 7: case 8: return 3;
            case 43: return 5;
            case 45: case 46: return 2;
            default: return 0;
        }
    });
    for (const ex of ["", "Ex"]) user("AdjustWindowRect" + ex, c => {
        if (!memory.valid(c.arg(0), 16, WRITE)) return fail(c, 998);
        const r = memory.view(c.arg(0), 16, WRITE);
        const { padTop, padSide, padBottom } = getWindowFrameMetrics(c.u32(1), ex ? c.u32(3) : 0, !!c.u32(2));
        r.setInt32(0, r.getInt32(0, true) - padSide, true);
        r.setInt32(4, r.getInt32(4, true) - padTop, true);
        r.setInt32(8, r.getInt32(8, true) + padSide, true);
        r.setInt32(12, r.getInt32(12, true) + padBottom, true);
        return 1;
    });
    for (const forward of [true, false]) user(forward ? "ClientToScreen" : "ScreenToClient", c => {
        const win = windows.getWindow(c.u32(0));
        if (!win) return fail(c);
        if (!memory.valid(c.arg(1), 8, WRITE)) return fail(c, 998);
        const point = memory.view(c.arg(1), 8, WRITE);
        const { x, y } = origin(win), sign = forward ? 1 : -1;
        point.setInt32(0, point.getInt32(0, true) + x * sign, true);
        point.setInt32(4, point.getInt32(4, true) + y * sign, true);
        return 1;
    });
    user("GetWindowRect", c => {
        const win = windows.getWindow(c.u32(0));
        if (!win) return fail(c);
        if (!memory.valid(c.arg(1), 16, WRITE)) return fail(c, 998);
        writeBox(c.arg(1), (win.style & WS_CHILD) ? { ...win.rect, ...origin(win) } : outer.get(win.hwnd) ?? win.rect);
        return 1;
    });
    user("GetWindowPlacement", c => {
        const win = windows.getWindow(c.u32(0)), ptr = c.arg(1);
        if (!win) return fail(c);
        if (!memory.valid(ptr, 44, WRITE) || memory.u32(ptr) !== 44) return fail(c, 87);
        memory.set32(ptr + 4n, 0);
        memory.set32(ptr + 8n, win.style & WS_MINIMIZE ? 2 : win.style & WS_MAXIMIZE ? 3 : 1);
        memory.set64(ptr + 12n, -1n); memory.set64(ptr + 20n, -1n);
        writeBox(ptr + 28n, normal.get(win.hwnd) ?? outer.get(win.hwnd) ?? win.rect);
        return 1;
    });
    user("GetForegroundWindow", () => windows.getForegroundHwnd());
    user("GetFocus", () => windows.getFocusHwnd());
    user("GetActiveWindow", () => windows.getActiveHwnd());
    user("IsWindowVisible", c => +!!windows.getWindow(c.u32(0))?.visible);
    for (const name of ["SetForegroundWindow", "BringWindowToTop"]) user(name, c => {
        const win = windows.getWindow(c.u32(0));
        if (!win) return fail(c);
        const events: Event[] = [];
        windows.bringWindowToTop(win.hwnd);
        activate(win, events);
        return notify(events, 1);
    });
    user("ShowWindow", c => {
        const win = windows.getWindow(c.u32(0)), cmd = c.u32(1);
        if (!win) return fail(c);
        const before = { ...win.rect }, visible = win.visible, oldStyle = win.style;
        const events: Event[] = [];
        visibility(win, cmd !== 0, events);
        if (cmd === 3 || cmd === 2 || cmd === 6 || cmd === 7 || cmd === 11) {
            if (!normal.has(win.hwnd)) normal.set(win.hwnd, outer.get(win.hwnd) ?? before);
            win.style = (win.style & ~(WS_MAXIMIZE | WS_MINIMIZE)) | (cmd === 3 ? WS_MAXIMIZE : WS_MINIMIZE);
            if (cmd === 3) {
                const screen = getVirtualScreenRect();
                layout(win, { x: 0, y: 0, w: screen.right, h: screen.bottom });
            }
        } else if (cmd === 1 || cmd === 4 || cmd === 9) {
            win.style &= ~(WS_MAXIMIZE | WS_MINIMIZE);
            const box = normal.get(win.hwnd);
            if (box) layout(win, box);
            normal.delete(win.hwnd);
        }
        win.style >>>= 0;
        if (cmd && cmd !== 4 && cmd !== 6 && cmd !== 7 && cmd !== 8 && cmd !== 11) activate(win, events);
        if (cmd) changed(win, before, !visible || oldStyle !== win.style, events);
        else desktop.refreshHostView?.();
        return notify(events, +visible);
    });
    user("SetWindowPos", c => {
        const win = windows.getWindow(c.u32(0)), flags = c.u32(6);
        if (!win) return fail(c);
        const before = { ...win.rect }, visible = win.visible;
        const box = { ...(outer.get(win.hwnd) ?? win.rect) };
        const events: Event[] = [];
        if (!(flags & 2)) { box.x = c.i32(2); box.y = c.i32(3); }
        if (!(flags & 1)) { box.w = Math.max(0, c.i32(4)); box.h = Math.max(0, c.i32(5)); }
        if (!(flags & 4)) windows.setWindowZOrder(win.hwnd, c.u32(1));
        if ((flags & 3) !== 3 || (flags & 0x20)) layout(win, box);
        if (flags & 0xc0) visibility(win, !!(flags & 0x40), events);
        if (!(flags & 0x10) && win.visible) activate(win, events);
        changed(win, before, !visible && win.visible, events, !(flags & 8));
        return notify(events, 1);
    });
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
