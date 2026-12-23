import { describe, expect, test } from "bun:test";
import { createWindowExports } from "../../src/worker/modules/user32/window";
import { defWindowProcNcHitTest } from "../../src/worker/modules/user32/window-geometry";
import { windows, type WindowInfo } from "../../src/worker/modules/user32/shared-state";

const WM_NCHITTEST = 0x0084;

const HTTRANSPARENT = -1;
const HTNOWHERE = 0;
const HTCLIENT = 1;
const HTCAPTION = 2;
const HTMENU = 5;
const HTLEFT = 10;
const HTRIGHT = 11;
const HTTOP = 12;
const HTTOPLEFT = 13;
const HTTOPRIGHT = 14;
const HTBOTTOM = 15;
const HTBOTTOMLEFT = 16;
const HTBOTTOMRIGHT = 17;
const HTBORDER = 18;

const WS_POPUP = 0x80000000;
const WS_CHILD = 0x40000000;
const WS_MAXIMIZE = 0x01000000;
const WS_CAPTION = 0x00C00000;
const WS_THICKFRAME = 0x00040000;
const SS_NOTIFY = 0x0100;
const BS_PUSHBUTTON = 0x0000;
const BS_GROUPBOX = 0x0007;

function packPoint(x: number, y: number): number {
    return (((y & 0xFFFF) << 16) | (x & 0xFFFF)) >>> 0;
}

function makeWin(overrides: Partial<WindowInfo>): WindowInfo {
    return {
        handle: 0x9001,
        className: "TestClass",
        title: "Test",
        x: 0,
        y: 0,
        width: 200,
        height: 100,
        style: WS_POPUP,
        exStyle: 0,
        wndProc: 0x4000,
        hInstance: 0x400000,
        visible: true,
        children: [],
        extraBytes: [],
        ...overrides,
    };
}

describe("user32 DefWindowProc WM_NCHITTEST", () => {
    test("returns HTNOWHERE for unknown handle and out-of-bounds points", () => {
        expect(defWindowProcNcHitTest(undefined, packPoint(10, 10))).toBe(HTNOWHERE);

        const popup = makeWin({ handle: 0x9010, x: 50, y: 40, width: 200, height: 100, style: WS_POPUP });
        windows.set(popup.handle, popup);
        try {
            expect(defWindowProcNcHitTest(popup, packPoint(49, 40))).toBe(HTNOWHERE);
            expect(defWindowProcNcHitTest(popup, packPoint(250, 40))).toBe(HTNOWHERE);
            expect(defWindowProcNcHitTest(popup, packPoint(50, 39))).toBe(HTNOWHERE);
            expect(defWindowProcNcHitTest(popup, packPoint(50, 140))).toBe(HTNOWHERE);
            expect(defWindowProcNcHitTest(popup, packPoint(-10, -20))).toBe(HTNOWHERE);
            expect(defWindowProcNcHitTest(popup, packPoint(50, 40))).toBe(HTCLIENT);
            expect(defWindowProcNcHitTest(popup, packPoint(249, 139))).toBe(HTCLIENT);
        } finally {
            windows.delete(popup.handle);
        }
    });

    test("resolves nested WS_CHILD client coordinates against parent screen origin", () => {
        const parent = makeWin({ handle: 0x9020, x: 100, y: 80, width: 800, height: 600, style: WS_POPUP, children: [0x9021] });
        const child = makeWin({ handle: 0x9021, parent: 0x9020, x: 20, y: 30, width: 300, height: 200, style: WS_CHILD });
        windows.set(parent.handle, parent);
        windows.set(child.handle, child);
        const exports = createWindowExports();
        const mem = new Uint8Array(64);
        try {
            // Child screen rect is [120..420, 110..310).
            expect(exports.DefWindowProcA({} as any, mem, [child.handle, WM_NCHITTEST, 0, packPoint(120, 110)])).toBe(HTCLIENT);
            expect(exports.DefWindowProcW({} as any, mem, [child.handle, WM_NCHITTEST, 0, packPoint(419, 309)])).toBe(HTCLIENT);
            expect(exports.DefWindowProcA({} as any, mem, [child.handle, WM_NCHITTEST, 0, packPoint(119, 110)])).toBe(HTNOWHERE);
            expect(exports.DefWindowProcW({} as any, mem, [child.handle, WM_NCHITTEST, 0, packPoint(420, 309)])).toBe(HTNOWHERE);
        } finally {
            windows.delete(child.handle);
            windows.delete(parent.handle);
        }
    });

    test("classifies caption, menu bar, sizing borders, and corners on an overlapped window", () => {
        // Client at [100..500, 100..400). With WS_CAPTION | WS_THICKFRAME and a menu bar:
        // padSide = 4, padBottom = 4, borderY = 4, caption = 23, menu = 19 -> padTop = 42.
        // Outer window rect is [96..504, 58..404).
        const win = makeWin({
            handle: 0x9030,
            x: 100,
            y: 100,
            width: 400,
            height: 300,
            style: WS_CAPTION | WS_THICKFRAME,
            hMenu: 1,
        });
        windows.set(win.handle, win);
        try {
            expect(defWindowProcNcHitTest(win, packPoint(250, 200))).toBe(HTCLIENT);
            expect(defWindowProcNcHitTest(win, packPoint(250, 90))).toBe(HTMENU);
            expect(defWindowProcNcHitTest(win, packPoint(250, 70))).toBe(HTCAPTION);

            expect(defWindowProcNcHitTest(win, packPoint(250, 59))).toBe(HTTOP);
            expect(defWindowProcNcHitTest(win, packPoint(250, 402))).toBe(HTBOTTOM);
            expect(defWindowProcNcHitTest(win, packPoint(97, 200))).toBe(HTLEFT);
            expect(defWindowProcNcHitTest(win, packPoint(502, 200))).toBe(HTRIGHT);

            expect(defWindowProcNcHitTest(win, packPoint(98, 59))).toBe(HTTOPLEFT);
            expect(defWindowProcNcHitTest(win, packPoint(502, 59))).toBe(HTTOPRIGHT);
            expect(defWindowProcNcHitTest(win, packPoint(98, 402))).toBe(HTBOTTOMLEFT);
            expect(defWindowProcNcHitTest(win, packPoint(502, 402))).toBe(HTBOTTOMRIGHT);

            expect(defWindowProcNcHitTest(win, packPoint(95, 200))).toBe(HTNOWHERE);
            expect(defWindowProcNcHitTest(win, packPoint(250, 57))).toBe(HTNOWHERE);
        } finally {
            windows.delete(win.handle);
        }
    });

    test("returns HTBORDER on non-sizing and maximized borders", () => {
        const fixed = makeWin({
            handle: 0x9040,
            x: 100,
            y: 100,
            width: 200,
            height: 150,
            style: WS_CAPTION,
        });
        const maximized = makeWin({
            handle: 0x9041,
            x: 100,
            y: 100,
            width: 200,
            height: 150,
            style: WS_CAPTION | WS_THICKFRAME | WS_MAXIMIZE,
        });
        windows.set(fixed.handle, fixed);
        windows.set(maximized.handle, maximized);
        try {
            // Fixed caption window: padSide = 1, padBottom = 1.
            expect(defWindowProcNcHitTest(fixed, packPoint(99, 150))).toBe(HTBORDER);
            expect(defWindowProcNcHitTest(fixed, packPoint(150, 85))).toBe(HTCAPTION);
            // Maximized thick-frame window does not expose resize borders.
            expect(defWindowProcNcHitTest(maximized, packPoint(97, 150))).toBe(HTBORDER);
            expect(defWindowProcNcHitTest(maximized, packPoint(150, 402))).toBe(HTNOWHERE);
            expect(defWindowProcNcHitTest(maximized, packPoint(150, 252))).toBe(HTBORDER);
        } finally {
            windows.delete(fixed.handle);
            windows.delete(maximized.handle);
        }
    });

    test("returns HTTRANSPARENT for Static without SS_NOTIFY and Button BS_GROUPBOX", () => {
        const plainStatic = makeWin({
            handle: 0x9050,
            x: 10,
            y: 10,
            width: 100,
            height: 20,
            style: WS_CHILD,
            isSystemControl: true,
            systemControlClass: "Static",
        });
        const notifyStatic = makeWin({
            handle: 0x9051,
            x: 10,
            y: 10,
            width: 100,
            height: 20,
            style: WS_CHILD | SS_NOTIFY,
            isSystemControl: true,
            systemControlClass: "Static",
        });
        const groupBox = makeWin({
            handle: 0x9052,
            x: 10,
            y: 10,
            width: 100,
            height: 80,
            style: WS_CHILD | BS_GROUPBOX,
            isSystemControl: true,
            systemControlClass: "Button",
        });
        const pushButton = makeWin({
            handle: 0x9053,
            x: 10,
            y: 10,
            width: 100,
            height: 24,
            style: WS_CHILD | BS_PUSHBUTTON,
            isSystemControl: true,
            systemControlClass: "Button",
        });
        for (const w of [plainStatic, notifyStatic, groupBox, pushButton]) windows.set(w.handle, w);
        const exports = createWindowExports();
        const mem = new Uint8Array(64);
        try {
            expect(exports.DefWindowProcA({} as any, mem, [plainStatic.handle, WM_NCHITTEST, 0, packPoint(20, 15)])).toBe(HTTRANSPARENT);
            expect(exports.DefWindowProcA({} as any, mem, [notifyStatic.handle, WM_NCHITTEST, 0, packPoint(20, 15)])).toBe(HTCLIENT);
            expect(exports.DefWindowProcA({} as any, mem, [groupBox.handle, WM_NCHITTEST, 0, packPoint(20, 15)])).toBe(HTTRANSPARENT);
            expect(exports.DefWindowProcA({} as any, mem, [pushButton.handle, WM_NCHITTEST, 0, packPoint(20, 15)])).toBe(HTCLIENT);
        } finally {
            for (const w of [plainStatic, notifyStatic, groupBox, pushButton]) windows.delete(w.handle);
        }
    });
});
