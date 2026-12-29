/** Which window the mouse talks to, and with which coordinates, when it is not inside of one. */
import { expect, spyOn, test } from "bun:test";
import { INPUT_BUFFER_SIZE } from "../../src/input/sab-layout";
import { InputManager } from "../../src/worker/runtime/input/input-manager";
import { WindowManager } from "../../src/worker/runtime/windowing/window-manager";

const WM_MOUSEMOVE = 0x200, WM_LBUTTONDOWN = 0x201, WM_LBUTTONUP = 0x202;
const WS_POPUP = 0x80000000, WS_CHILD = 0x40000000, WS_VISIBLE = 0x10000000;

/** A dialog with its focus on a button, and no other window. */
function rig(visible = true) {
    const windows = new WindowManager(), shown = visible ? WS_VISIBLE : 0;
    const dialog = windows.createWindow("#32770", "License", WS_POPUP | shown, 0, 60, 30, 500, 400, 0, 0, 0, 0);
    const button = windows.createWindow("Button", "Decline", WS_CHILD | shown, 0, 160, 370, 75, 23, dialog, 0, 0, 0);
    for (const hwnd of [dialog, button]) windows.getWindow(hwnd)!.visible = visible;
    windows.setFocus(button);
    const mouse = new InputManager(windows, () => 1);
    mouse.setInputBuffer(new SharedArrayBuffer(INPUT_BUFFER_SIZE));
    const posted: number[][] = [];
    spyOn(windows, "postInputMessage").mockImplementation(((hwnd: number, message: number, _wParam: number, lParam: number) => {
        if (message >= WM_MOUSEMOVE) posted.push([hwnd, message, lParam << 16 >> 16, lParam >> 16]);
    }) as never);
    const messages = (act: () => void) => { posted.length = 0; act(); return [...posted]; };
    const click = (x: number, y: number) => messages(() => { for (const down of [true, false]) mouse.injectButtonAtScreen(x, y, 0, down); });
    return { windows, dialog, mouse, messages, click };
}

test("a click left of the window in front or above it is for nobody", () => {
    const { dialog, click } = rig();
    for (const [x, y] of [[2, 2], [300, 2], [2, 300]]) expect(click(x!, y!)).toEqual([]);
    expect(click(70, 45)).toEqual([[dialog, WM_MOUSEMOVE, 10, 15], [dialog, WM_LBUTTONDOWN, 10, 15], [dialog, WM_LBUTTONUP, 10, 15]]);
});

test("a click right of it or below is for the window, not for the control with the focus", () => {
    const { dialog, click } = rig();
    expect(click(700, 100)).toEqual([[dialog, WM_MOUSEMOVE, 640, 70], [dialog, WM_LBUTTONDOWN, 640, 70], [dialog, WM_LBUTTONUP, 640, 70]]);
});

test("a window that has not been shown gets every click", () => {
    const { dialog, click } = rig(false);
    expect(click(2, 2).map(([hwnd]) => hwnd)).toEqual([dialog, dialog, dialog]);
});

test("the window with the capture gets negative coordinates left of it and above", () => {
    const { windows, dialog, mouse, messages } = rig();
    windows.setCapture(dialog);
    expect(messages(() => mouse.injectMoveAtScreen(2, 7))).toEqual([[dialog, WM_MOUSEMOVE, -58, -23]]);
});
