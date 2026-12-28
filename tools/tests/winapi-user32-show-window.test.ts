/** Moving, showing, minimizing and maximizing windows on both ABIs (src/worker/winapi/user32/window-pos.ts and show-window.ts). */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { getVirtualScreenRect } from "../../src/worker/modules/user32/shared-state";
import { windowGuest32 } from "../../src/worker/modules/user32/window-screen";
import { WINDOWPOS } from "../../src/worker/winapi/user32/window-pos";
import { guestRigs, type GuestRig, type Procedure, type WindowOptions } from "./helpers/both-abis";

const WS_POPUP = 0x80000000, WS_CHILD = 0x40000000, WS_MINIMIZE = 0x20000000, WS_VISIBLE = 0x10000000, WS_MAXIMIZE = 0x01000000,
    WS_OVERLAPPEDWINDOW = 0xcf0000, WS_EX_TOPMOST = 8;
const NOSIZE = 1, NOMOVE = 2, NOZORDER = 4, NOREDRAW = 8, NOACTIVATE = 0x10, FRAMECHANGED = 0x20, SHOWWINDOW = 0x40, HIDEWINDOW = 0x80,
    NOSENDCHANGING = 0x400, NOCLIENTSIZE = 0x800, NOCLIENTMOVE = 0x1000, STATECHANGED = 0x8000;
const TOPMOST = -1, NOTOPMOST = -2;
const HIDE = 0, SHOWNORMAL = 1, SHOWMINIMIZED = 2, SHOWMAXIMIZED = 3, SHOWNOACTIVATE = 4, SHOW = 5, MINIMIZE = 6, SHOWNA = 8, RESTORE = 9;
const WM_SYSCOMMAND = 0x112, SC_MINIMIZE = 0xf020, SC_MAXIMIZE = 0xf030, SC_RESTORE = 0xf120, SC_CLOSE = 0xf060;
const CHANGING = 0x46, CHANGED = 0x47, QUERYOPEN = 0x13, GETMINMAXINFO = 0x24;
const NAMES: Record<number, string> = {
    0x03: "MOVE", 0x05: "SIZE", 0x06: "ACTIVATE", 0x07: "SETFOCUS", 0x08: "KILLFOCUS", 0x10: "CLOSE", 0x13: "QUERYOPEN", 0x18: "SHOWWINDOW",
    0x1c: "ACTIVATEAPP", 0x22: "CHILDACTIVATE", 0x24: "GETMINMAXINFO", 0x46: "CHANGING", 0x47: "CHANGED", 0x86: "NCACTIVATE",
};
const ICON = -32000, ICON_POSITION = 0x83008300, NOBODY = 0x7ffffff0;
const packed = (low: number, high: number) => ((low & 0xffff) | (high << 16)) >>> 0;

describe("USER32 window positions on both ABIs", () => {
    for (const [abi, create] of guestRigs()) describe(abi, () => {
        let rig: GuestRig, heard: unknown[][], open: number[];

        function windowPos(at: number): Record<"after" | "x" | "y" | "cx" | "cy" | "flags", number> {
            const { memory } = rig, field = WINDOWPOS[memory.pointerSize];
            return { after: memory.i32(at + field.after), x: memory.i32(at + field.x), y: memory.i32(at + field.y),
                cx: memory.i32(at + field.cx), cy: memory.i32(at + field.cy), flags: memory.u32(at + field.flags) };
        }
        /** Its messages end up in `heard` as [name, message, wParam, lParam], those with a WINDOWPOS as [name, message, {…}]. */
        function window(name: string, options: WindowOptions = {}, react?: Procedure): number {
            const hwnd = rig.window({
                ...options,
                procedure: message => {
                    const known = NAMES[message.message];
                    if (known && (message.message === CHANGING || message.message === CHANGED)) heard.push([name, known, windowPos(message.lParam)]);
                    else if (known) heard.push([name, known, message.wParam, message.message === GETMINMAXINFO ? 0 : message.lParam]);
                    return react?.(message);
                },
            });
            open.push(hwnd);
            return hwnd;
        }
        const names = (of?: string) => heard.filter(([name]) => of === undefined || name === of).map(([, message]) => message);
        const last = (message: string) => heard.findLast(([, name]) => name === message)?.[2] as ReturnType<typeof windowPos>;
        const move = (hwnd: number, x: number, y: number, cx: number, cy: number, flags = NOZORDER | NOACTIVATE) =>
            rig.call("SetWindowPos", hwnd, 0, x, y, cx, cy, flags);
        function rectangle(name: "GetWindowRect" | "GetClientRect", hwnd: number): number[] {
            const at = rig.data(16);
            expect(rig.call(name, hwnd, at)).toBe(1);
            return [0, 4, 8, 12].map(offset => rig.memory.i32(at + offset));
        }
        /** [flags, showCmd, ptMin, ptMax, rcNormalPosition] without the length. */
        function placement(hwnd: number): number[] {
            const at = rig.data(44);
            expect(rig.call("GetWindowPlacement", hwnd, at)).toBe(1);
            expect(rig.memory.u32(at)).toBe(44);
            return Array.from({ length: 10 }, (_, i) => rig.memory.i32(at + 4 + 4 * i));
        }
        const style = (hwnd: number) => rig.call("GetWindowLongA", hwnd, -16), exStyle = (hwnd: number) => rig.call("GetWindowLongA", hwnd, -20);
        function start(): void {
            rig = create();
            heard = [];
            open = [];
        }
        afterEach(() => { for (const hwnd of open.reverse()) if (rig.windows.getWindow(hwnd)) rig.closeWindow(hwnd); });

        test("SetWindowPos asks first and tells afterwards, and DefWindowProc makes WM_MOVE and WM_SIZE of it", () => {
            start();
            const hwnd = window("a");
            move(hwnd, 0, 0, 10, 10);
            heard = [];
            expect(move(hwnd, 30, 40, 200, 100)).toBe(1);
            const told = { after: 0, x: 30, y: 40, cx: 200, cy: 100, flags: NOZORDER | NOACTIVATE };
            expect(heard).toEqual([
                ["a", "CHANGING", told],
                ["a", "CHANGED", { ...told, flags: told.flags | NOREDRAW }], // hidden
                ["a", "MOVE", 0, packed(30, 40)], ["a", "SIZE", 0, packed(200, 100)],
            ]);
            expect(rectangle("GetWindowRect", hwnd)).toEqual([30, 40, 230, 140]);

            heard = [];
            move(hwnd, 30, 50, 200, 100);
            expect(last("CHANGED").flags).toBe(told.flags | NOREDRAW | NOSIZE | NOCLIENTSIZE);
            expect(names()).toEqual(["CHANGING", "CHANGED", "MOVE"]);
            // Nothing changes, so nothing is told.
            heard = [];
            move(hwnd, 30, 50, 200, 100);
            expect(names()).toEqual(["CHANGING"]);
            heard = [];
            move(hwnd, 30, 50, 200, 90, NOZORDER | NOACTIVATE | NOSENDCHANGING);
            expect(names()).toEqual(["CHANGED", "SIZE"]);
            heard = [];
            move(hwnd, 0, 0, 0, 0, NOSIZE | NOMOVE | NOZORDER | NOACTIVATE | FRAMECHANGED);
            expect(names()).toEqual(["CHANGING", "CHANGED"]);
        });

        test("a WM_WINDOWPOSCHANGING handler has the last word", () => {
            start();
            const { memory } = rig, field = WINDOWPOS[memory.pointerSize];
            const hwnd = window("a", {}, ({ message, lParam }) => {
                if (message !== CHANGING) return;
                memory.setU32(lParam + field.cx, 320);
                memory.setU32(lParam + field.y, -7);
                return 0;
            });
            move(hwnd, 5, 5, 50, 60);
            expect(rectangle("GetWindowRect", hwnd)).toEqual([5, -7, 325, 53]);
        });

        test("coordinates are held to 16 bits and sizes are never negative", () => {
            start();
            const hwnd = window("a");
            move(hwnd, -40000, 40000, -5, 99999);
            expect(last("CHANGED")).toMatchObject({ x: -32768, y: 32767, cx: 0, cy: 32767 });
        });

        test("the rectangle is the one of the whole window", () => {
            start();
            const hwnd = window("a", { style: WS_OVERLAPPEDWINDOW });
            move(hwnd, 100, 100, 300, 200);
            expect(rectangle("GetWindowRect", hwnd)).toEqual([100, 100, 400, 300]);
            const [, , width, height] = rectangle("GetClientRect", hwnd) as [number, number, number, number];
            expect(width).toBeLessThan(300);
            expect(height).toBeLessThan(200);
            expect(heard).toContainEqual(["a", "SIZE", 0, packed(width, height)]);
            // The program gets the outer rectangle back, whatever it asked for.
            heard = [];
            move(hwnd, 0, 0, 0, 0, NOSIZE | NOMOVE | NOZORDER | NOACTIVATE | FRAMECHANGED);
            expect(last("CHANGED")).toMatchObject({ x: 100, y: 100, cx: 300, cy: 200 });
        });

        test("an unknown window is an error, and one that goes away in between ends the call", () => {
            start();
            expect(move(NOBODY, 0, 0, 1, 1)).toBe(0);
            expect(rig.lastError()).toBe(1400);
            expect(rig.call("ShowWindow", NOBODY, SHOW)).toBe(0);
            expect(rig.lastError()).toBe(1400);
            const hwnd: number = window("a", {}, ({ message }) => { if (message === CHANGING) rig.closeWindow(hwnd); });
            expect(move(hwnd, 3, 3, 30, 30)).toBe(0);
            expect(names("a")).not.toContain("CHANGED");
        });

        test("an activated window goes to the top, whatever place was asked for", () => {
            start();
            const a = window("a", { style: (WS_POPUP | WS_VISIBLE) >>> 0 }), b = window("b", { style: (WS_POPUP | WS_VISIBLE) >>> 0 });
            const order = () => rig.windows.getZOrder().filter(hwnd => hwnd === a || hwnd === b);
            expect(order()).toEqual([b, a]);
            rig.call("SetWindowPos", a, 0, 0, 0, 0, 0, NOSIZE | NOMOVE | NOACTIVATE);
            expect(order()).toEqual([a, b]);
            rig.call("SetWindowPos", a, b, 0, 0, 0, 0, NOSIZE | NOMOVE | NOACTIVATE);
            expect(order()).toEqual([b, a]);
            heard = [];
            rig.call("SetWindowPos", a, b, 0, 0, 0, 0, NOSIZE | NOMOVE);
            expect(order()).toEqual([a, b]);
            expect(rig.call("GetActiveWindow")).toBe(a);
            expect(names("b")).toEqual(["NCACTIVATE", "ACTIVATE", "KILLFOCUS"]);
            expect(names("a")).toEqual(["CHANGING", "NCACTIVATE", "ACTIVATE", "SETFOCUS", "CHANGED"]);
            expect(rig.call("BringWindowToTop", b)).toBe(1);
            expect(rig.call("GetActiveWindow")).toBe(b);
        });

        test("HWND_TOPMOST and HWND_NOTOPMOST set and clear the extended style", () => {
            start();
            const a = window("a"), flags = NOSIZE | NOMOVE | NOACTIVATE;
            rig.call("SetWindowPos", a, TOPMOST, 0, 0, 0, 0, flags);
            expect(exStyle(a) & WS_EX_TOPMOST).toBe(WS_EX_TOPMOST);
            expect(last("CHANGED").after).toBe(TOPMOST);
            heard = [];
            rig.call("SetWindowPos", a, TOPMOST, 0, 0, 0, 0, flags);
            expect(names()).toEqual(["CHANGING"]);
            rig.call("SetWindowPos", a, NOTOPMOST, 0, 0, 0, 0, flags);
            expect(exStyle(a) & WS_EX_TOPMOST).toBe(0);
        });

        test("a child is placed inside its parent and hears WM_CHILDACTIVATE", () => {
            start();
            const parent = window("parent", { width: 400, height: 300 });
            move(parent, 100, 50, 400, 300);
            const child = window("child", { style: WS_CHILD, parent });
            heard = [];
            rig.call("SetWindowPos", child, 0, 10, 20, 30, 40, NOZORDER);
            expect(names()).toEqual(["CHANGING", "CHILDACTIVATE", "CHANGED", "MOVE", "SIZE"]);
            expect(last("CHANGED")).toMatchObject({ x: 10, y: 20, cx: 30, cy: 40 });
            expect(rectangle("GetWindowRect", child)).toEqual([110, 70, 140, 110]);
            // The order of the desktop is not one of children: old programs then mean the screen with the position too.
            rig.call("SetWindowPos", child, TOPMOST, 105, 55, 30, 40, NOACTIVATE);
            expect(rectangle("GetWindowRect", child)).toEqual([105, 55, 135, 95]);
        });

        test("MoveWindow leaves order and activation alone", () => {
            start();
            const a = window("a", { style: (WS_POPUP | WS_VISIBLE) >>> 0 });
            window("b", { style: (WS_POPUP | WS_VISIBLE) >>> 0 });
            heard = [];
            expect(rig.call("MoveWindow", a, 7, 8, 90, 80, 1)).toBe(1);
            expect(last("CHANGED")).toEqual({ after: 0, x: 7, y: 8, cx: 90, cy: 80, flags: NOZORDER | NOACTIVATE });
            expect(names("b")).toEqual([]);
            rig.call("MoveWindow", a, 7, 8, 91, 80, 0);
            expect(last("CHANGED").flags & NOREDRAW).toBe(NOREDRAW);
        });

        test("a batch is carried out at its end, one place per window", () => {
            start();
            const a = window("a"), b = window("b");
            heard = [];
            const batch = rig.call("BeginDeferWindowPos", 2);
            expect(rig.call("DeferWindowPos", batch, a, 0, 1, 2, 30, 40, NOZORDER | NOACTIVATE)).toBe(batch);
            expect(rig.call("DeferWindowPos", batch, b, 0, 3, 4, 50, 60, NOZORDER | NOACTIVATE)).toBe(batch);
            expect(rig.call("DeferWindowPos", batch, a, 0, 9, 9, 70, 80, NOZORDER | NOACTIVATE | NOMOVE)).toBe(batch);
            expect(heard).toEqual([]);
            expect(rig.call("EndDeferWindowPos", batch)).toBe(1);
            expect(rectangle("GetWindowRect", a)).toEqual([1, 2, 71, 82]);
            expect(rectangle("GetWindowRect", b)).toEqual([3, 4, 53, 64]);
            expect(names("a").filter(name => name === "CHANGED")).toHaveLength(1);
            expect(rig.call("EndDeferWindowPos", batch)).toBe(0);
            expect(rig.lastError()).toBe(1405);
            expect(rig.call("DeferWindowPos", batch, a, 0, 0, 0, 0, 0, 0)).toBe(0);
            expect(rig.lastError()).toBe(1405);
            expect(rig.call("BeginDeferWindowPos", -1)).toBe(0);
            expect(rig.lastError()).toBe(87);
        });

        test("showing tells WM_SHOWWINDOW first, and activates before the change is told", () => {
            start();
            const hwnd = window("a");
            heard = [];
            expect(rig.call("ShowWindow", hwnd, SHOW)).toBe(0);
            expect(names()).toEqual(["SHOWWINDOW", "CHANGING", "ACTIVATEAPP", "NCACTIVATE", "ACTIVATE", "SETFOCUS", "CHANGED"]);
            expect(heard[0]).toEqual(["a", "SHOWWINDOW", 1, 0]);
            expect(last("CHANGED").flags & (SHOWWINDOW | NOSIZE | NOMOVE)).toBe(SHOWWINDOW | NOSIZE | NOMOVE);
            expect(rig.call("IsWindowVisible", hwnd)).toBe(1);
            heard = [];
            for (const command of [SHOW, SHOWNORMAL, RESTORE, SHOWNOACTIVATE]) expect(rig.call("ShowWindow", hwnd, command)).toBe(1);
            expect(heard).toEqual([]);

            expect(rig.call("ShowWindow", hwnd, HIDE)).toBe(1);
            expect(names()).toEqual(["SHOWWINDOW", "CHANGING", "CHANGED", "NCACTIVATE", "ACTIVATE", "ACTIVATEAPP", "KILLFOCUS"]);
            expect(last("CHANGED").flags & HIDEWINDOW).toBe(HIDEWINDOW);
            expect(rig.call("GetActiveWindow")).toBe(0);
            expect(style(hwnd) & WS_VISIBLE).toBe(0);
            heard = [];
            expect(rig.call("ShowWindow", hwnd, HIDE)).toBe(0);
            expect(heard).toEqual([]);
        });

        test("SW_SHOWNA and SW_SHOWNOACTIVATE leave the active window alone, and hiding hands the activation on", () => {
            start();
            const a = window("a"), b = window("b");
            rig.call("ShowWindow", a, SHOW);
            heard = [];
            rig.call("ShowWindow", b, SHOWNA);
            rig.call("ShowWindow", b, HIDE);
            rig.call("ShowWindow", b, SHOWNOACTIVATE);
            expect(rig.call("GetActiveWindow")).toBe(a);
            expect(names("a")).toEqual([]);
            // SW_SHOWNA says it even to a visible window.
            heard = [];
            expect(rig.call("ShowWindow", b, SHOWNA)).toBe(1);
            expect(names("b")).toContain("SHOWWINDOW");
            rig.call("ShowWindow", a, HIDE);
            expect(rig.call("GetActiveWindow")).toBe(b);
            expect(rig.call("GetFocus")).toBe(b);
        });

        test("inside a hidden parent only the style changes", () => {
            start();
            const parent = window("parent"), child = window("child", { style: WS_CHILD, parent });
            heard = [];
            expect(rig.call("ShowWindow", child, SHOW)).toBe(0);
            expect(names("child")).toEqual(["SHOWWINDOW"]);
            expect(style(child) & WS_VISIBLE).toBe(WS_VISIBLE);
            expect(rig.call("IsWindowVisible", child)).toBe(0);
        });

        // The parent is painted again as soon as the pixels go, with every child that still counts as visible.
        if (abi === "i386") test("a window is hidden before its pixels go, whoever hides it", () => {
            start();
            const parent = window("parent", { width: 100, height: 100 }), seen: boolean[] = [];
            const child = window("child", { style: WS_CHILD | WS_VISIBLE, parent });
            rig.call("ShowWindow", parent, SHOW);
            const uncover = spyOn(windowGuest32.screen, "uncover").mockImplementation(gone => { seen.push(gone.visible); });
            try {
                rig.call("ShowWindow", child, HIDE);
                rig.call("SetWindowPos", parent, 0, 0, 0, 0, 0, NOSIZE | NOMOVE | NOZORDER | NOACTIVATE | HIDEWINDOW);
            } finally {
                uncover.mockRestore();
            }
            expect(seen).toEqual([false, false]);
        });

        test("a main window hears of its first size when it is shown first", () => {
            start();
            const hwnd = window("a", { style: WS_OVERLAPPEDWINDOW, width: 300, height: 200 });
            expect(names()).toEqual([]);
            rig.call("ShowWindow", hwnd, SHOWNORMAL);
            const [, , width, height] = rectangle("GetClientRect", hwnd);
            expect(heard.slice(-2)).toEqual([["a", "SIZE", 0, packed(width!, height!)], ["a", "MOVE", 0, expect.any(Number)]]);
            heard = [];
            rig.call("ShowWindow", hwnd, HIDE);
            rig.call("ShowWindow", hwnd, SHOWNORMAL);
            expect(names()).not.toContain("SIZE");
        });

        test("SC_MINIMIZE and SC_RESTORE take a window to its icon and back", () => {
            start();
            const below = window("below", { style: (WS_POPUP | WS_VISIBLE) >>> 0 }), hwnd = window("a", { style: WS_OVERLAPPEDWINDOW });
            move(hwnd, 60, 70, 400, 300);
            rig.call("ShowWindow", hwnd, SHOW);
            const client = rectangle("GetClientRect", hwnd), outer = rectangle("GetWindowRect", hwnd);
            heard = [];
            expect(rig.call("DefWindowProcA", hwnd, WM_SYSCOMMAND, SC_MINIMIZE, 0)).toBe(0);
            expect(names("a")).toEqual(["KILLFOCUS", "CHANGING", "CHANGED", "MOVE", "SIZE", "NCACTIVATE", "ACTIVATE"]);
            expect(last("CHANGED")).toMatchObject({ x: ICON, y: ICON, cx: 160, cy: 24 });
            expect(last("CHANGED").flags & (STATECHANGED | NOCLIENTSIZE | NOCLIENTMOVE)).toBe(STATECHANGED);
            expect(heard).toContainEqual(["a", "MOVE", 0, ICON_POSITION]);
            expect(heard).toContainEqual(["a", "SIZE", 1, 0]);
            // The window is minimized while it hears that it is no longer active.
            expect(heard).toContainEqual(["a", "ACTIVATE", 0x200000, below]);
            expect(rig.call("GetActiveWindow")).toBe(below);
            expect(rig.call("IsIconic", hwnd)).toBe(1);
            expect(rig.call("IsZoomed", hwnd)).toBe(0);
            expect(rig.call("IsWindowVisible", hwnd)).toBe(1);
            expect(rectangle("GetClientRect", hwnd)).toEqual([0, 0, 0, 0]);
            expect(rectangle("GetWindowRect", hwnd)).toEqual([ICON, ICON, ICON + 160, ICON + 24]);
            expect(placement(hwnd)).toEqual([0, SHOWMINIMIZED, ICON, ICON, -1, -1, ...outer]);
            heard = [];
            rig.call("ShowWindow", hwnd, MINIMIZE);
            expect(names("a")).toEqual([]);

            expect(rig.call("DefWindowProcA", hwnd, WM_SYSCOMMAND, SC_RESTORE, 0)).toBe(0);
            expect(names("a")).toEqual(["QUERYOPEN", "CHANGING", "NCACTIVATE", "ACTIVATE", "SETFOCUS", "CHANGED", "MOVE", "SIZE", "ACTIVATE"]);
            expect(heard).toContainEqual(["a", "SIZE", 0, packed(client[2]!, client[3]!)]);
            expect(rig.call("GetActiveWindow")).toBe(hwnd);
            expect(rig.call("GetFocus")).toBe(hwnd);
            expect(rig.call("IsIconic", hwnd)).toBe(0);
            expect(rectangle("GetClientRect", hwnd)).toEqual(client);
            expect(rectangle("GetWindowRect", hwnd)).toEqual(outer);
            expect(placement(hwnd)).toEqual([0, SHOWNORMAL, -1, -1, -1, -1, ...outer]);
        });

        test("a window can refuse to be opened", () => {
            start();
            const hwnd = window("a", {}, ({ message }) => message === QUERYOPEN ? 0 : undefined);
            rig.call("ShowWindow", hwnd, SHOWMINIMIZED);
            rig.call("ShowWindow", hwnd, RESTORE);
            expect(style(hwnd) & WS_MINIMIZE).toBe(WS_MINIMIZE);
        });

        test("the only window is active no more when SW_MINIMIZE hides it, and stays so with SW_SHOWMINIMIZED", () => {
            start();
            const hwnd = window("a");
            rig.call("ShowWindow", hwnd, SHOW);
            rig.call("ShowWindow", hwnd, SHOWMINIMIZED);
            expect(rig.call("GetActiveWindow")).toBe(hwnd);
            rig.call("ShowWindow", hwnd, RESTORE);
            heard = [];
            rig.call("ShowWindow", hwnd, MINIMIZE);
            expect(rig.call("GetActiveWindow")).toBe(0);
            expect(heard).toContainEqual(["a", "ACTIVATEAPP", 0, 0]);
        });

        test("a maximized window fills the screen, its frame outside of it", () => {
            start();
            const { right: width, bottom: height } = getVirtualScreenRect();
            const hwnd = window("a", { style: WS_OVERLAPPEDWINDOW });
            move(hwnd, 60, 70, 400, 300);
            rig.call("ShowWindow", hwnd, SHOW);
            const outer = rectangle("GetWindowRect", hwnd);
            heard = [];
            expect(rig.call("ShowWindow", hwnd, SHOWMAXIMIZED)).toBe(1);
            expect(names()).toEqual(["GETMINMAXINFO", "CHANGING", "CHANGED", "MOVE", "SIZE"]);
            expect(rig.call("IsZoomed", hwnd)).toBe(1);
            const [left, top, right, bottom] = rectangle("GetWindowRect", hwnd) as [number, number, number, number];
            expect(left).toBeLessThan(0);
            expect(top).toBe(left);
            expect([right, bottom]).toEqual([width - left, height - top]);
            const [, , clientWidth, clientHeight] = rectangle("GetClientRect", hwnd);
            expect(clientWidth).toBe(width);
            expect(heard).toContainEqual(["a", "SIZE", 2, packed(clientWidth!, clientHeight!)]);
            expect(placement(hwnd)).toEqual([0, SHOWMAXIMIZED, -1, -1, -1, -1, ...outer]);
            heard = [];
            rig.call("ShowWindow", hwnd, SHOWMAXIMIZED);
            expect(names()).toEqual([]);

            // From the icon back to the full size, and only then to the old rectangle.
            rig.call("DefWindowProcA", hwnd, WM_SYSCOMMAND, SC_MINIMIZE, 0);
            expect(placement(hwnd)).toEqual([2, SHOWMINIMIZED, ICON, ICON, -1, -1, ...outer]);
            rig.call("ShowWindow", hwnd, RESTORE);
            expect(rig.call("IsZoomed", hwnd)).toBe(1);
            expect(rectangle("GetWindowRect", hwnd)).toEqual([left, top, right, bottom]);
            heard = [];
            rig.call("ShowWindow", hwnd, RESTORE);
            expect(rig.call("IsZoomed", hwnd)).toBe(0);
            expect(rectangle("GetWindowRect", hwnd)).toEqual(outer);
            expect(heard).toContainEqual(["a", "SIZE", 0, expect.any(Number)]);
        });

        test("WM_GETMINMAXINFO decides how large maximized is", () => {
            start();
            const { memory } = rig;
            const hwnd = window("a", {}, ({ message, lParam }) => {
                if (message !== GETMINMAXINFO) return;
                [321, 123, 11, 22].forEach((value, i) => memory.setU32(lParam + 8 + 4 * i, value));
                return 0;
            });
            rig.call("DefWindowProcA", hwnd, WM_SYSCOMMAND, SC_MAXIMIZE, 0);
            expect(rectangle("GetWindowRect", hwnd)).toEqual([11, 22, 332, 145]);
            expect(style(hwnd) & (WS_MAXIMIZE | WS_VISIBLE)).toBe(WS_MAXIMIZE | WS_VISIBLE);
        });

        test("SetWindowPlacement moves, sets the state and keeps the normal rectangle", () => {
            start();
            const hwnd = window("a"), given = rig.data(44);
            const set = (...values: number[]) => {
                [44, ...values].forEach((value, i) => rig.memory.setU32(given + 4 * i, value));
                return rig.call("SetWindowPlacement", hwnd, given);
            };
            expect(set(0, SHOWNORMAL, -1, -1, -1, -1, 20, 30, 220, 130)).toBe(1);
            expect(rectangle("GetWindowRect", hwnd)).toEqual([20, 30, 220, 130]);
            expect(rig.call("IsWindowVisible", hwnd)).toBe(1);
            expect(set(0, SHOWMAXIMIZED, -1, -1, -1, -1, 40, 50, 240, 150)).toBe(1);
            expect(rig.call("IsZoomed", hwnd)).toBe(1);
            expect(placement(hwnd)).toEqual([0, SHOWMAXIMIZED, -1, -1, -1, -1, 40, 50, 240, 150]);
            expect(set(2, SHOWMINIMIZED, -1, -1, -1, -1, 40, 50, 240, 150)).toBe(1);
            rig.call("ShowWindow", hwnd, RESTORE);
            expect(rig.call("IsZoomed", hwnd)).toBe(1);
            rig.call("ShowWindow", hwnd, SHOWNORMAL);
            expect(rectangle("GetWindowRect", hwnd)).toEqual([40, 50, 240, 150]);

            rig.memory.setU32(given, 40);
            expect(rig.call("SetWindowPlacement", hwnd, given)).toBe(0);
            expect(rig.lastError()).toBe(87);
            expect(rig.call("GetWindowPlacement", NOBODY, given)).toBe(0);
            expect(rig.lastError()).toBe(1400);
        });

        test("CloseWindow minimizes, OpenIcon opens, SC_CLOSE asks the program", () => {
            start();
            const hwnd = window("a", {}, ({ message }) => message === 0x10 ? 0 : undefined);
            rig.call("ShowWindow", hwnd, SHOW);
            expect(rig.call("CloseWindow", hwnd)).toBe(1);
            expect(rig.call("IsIconic", hwnd)).toBe(1);
            expect(rig.call("OpenIcon", hwnd)).toBe(1);
            expect(rig.call("IsIconic", hwnd)).toBe(0);
            expect(rig.call("CloseWindow", window("child", { style: WS_CHILD, parent: hwnd }))).toBe(0);
            heard = [];
            rig.call("DefWindowProcA", hwnd, WM_SYSCOMMAND, SC_CLOSE, 0);
            expect(heard).toEqual([["a", "CLOSE", 0, 0]]);
        });
    });
});
