import { afterEach, expect, test } from 'bun:test';
import { System } from '../../src/worker/core/system';
import { windows as sharedWindows, type WindowInfo } from '../../src/worker/modules/user32/shared-state';
import { deviceWindowClientArea, placeDeviceWindow, resizeFullscreenWindowToMode } from '../../src/worker/runtime/windowing/fullscreen-window';

const WM_SHOWWINDOW = 0x0018;
const WM_SIZE = 0x0005;
const WS_POPUP = 0x80000000;
const WS_VISIBLE = 0x10000000;
const HWND = 0x12340;

function makeWindow(visible: boolean): WindowInfo {
    return {
        handle: HWND,
        title: 'test',
        style: WS_POPUP | (visible ? WS_VISIBLE : 0),
        x: 0, y: 0, width: 320, height: 200,
        children: [],
        wndProc: 0,
        userData: 0,
        visible,
    } as WindowInfo;
}

/** Record every postMessage the mode-set makes, with the real WindowManager stubbed out. */
function withRecordedMessages(fn: () => void): Array<{ hwnd: number; msg: number; wParam: number }> {
    const system = System.getInstance();
    const wm = system.windowManager as unknown as Record<string, unknown>;
    const saved = { getWindow: wm.getWindow, postMessage: wm.postMessage, setWindowZOrder: wm.setWindowZOrder };
    const posted: Array<{ hwnd: number; msg: number; wParam: number }> = [];
    wm.getWindow = () => null;
    wm.postMessage = (hwnd: number, msg: number, wParam: number) => { posted.push({ hwnd, msg, wParam }); };
    wm.setWindowZOrder = () => {};
    try {
        fn();
    } finally {
        Object.assign(wm, saved);
    }
    return posted;
}

afterEach(() => { sharedWindows.delete(HWND); });

// A mode-set that takes a hidden window fullscreen SHOWS it, and a hidden->visible
// transition made through ShowWindow owes the window WM_SHOWWINDOW(TRUE) — the message
// SetWindowPos never sends. Apps hang real work off it — HL's
// launcher loads the menu's background DIB in OnShowWindow(bShow=TRUE) — so flipping
// WS_VISIBLE without the message leaves the app believing it was never shown.
test('a fullscreen mode-set that shows a hidden window delivers WM_SHOWWINDOW(TRUE)', () => {
    sharedWindows.set(HWND, makeWindow(false));
    const posted = withRecordedMessages(() => resizeFullscreenWindowToMode(HWND, 640, 480, 'test'));

    const show = posted.filter((m) => m.msg === WM_SHOWWINDOW);
    expect(show).toHaveLength(1);
    expect(show[0]).toMatchObject({ hwnd: HWND, wParam: 1 });
    expect(sharedWindows.get(HWND)!.style & WS_VISIBLE).toBe(WS_VISIBLE);
    expect(sharedWindows.get(HWND)!.visible).toBe(true);
});

// The message belongs to the TRANSITION, not to the mode-set: a window that was already
// visible has nothing to announce, and a spurious WM_SHOWWINDOW would re-run the app's
// show-time work on every Reset.
test('a mode-set on an already-visible window posts no WM_SHOWWINDOW', () => {
    sharedWindows.set(HWND, makeWindow(true));
    const posted = withRecordedMessages(() => resizeFullscreenWindowToMode(HWND, 640, 480, 'test'));

    expect(posted.filter((m) => m.msg === WM_SHOWWINDOW)).toHaveLength(0);
});

test('a device gives its window another client area, with WM_SIZE only for another size', () => {
    sharedWindows.set(HWND, makeWindow(true));
    const posted = withRecordedMessages(() => {
        placeDeviceWindow(HWND, 5, 6, 320, 200);
        expect(deviceWindowClientArea(HWND)).toEqual({ x: 5, y: 6, width: 320, height: 200 });
        placeDeviceWindow(HWND, 7, 8, 400, 300);
        expect(deviceWindowClientArea(HWND)).toEqual({ x: 7, y: 8, width: 400, height: 300 });
        placeDeviceWindow(HWND + 4, 1, 1, 1, 1);
        expect(deviceWindowClientArea(HWND + 4)).toBeNull();
    });
    expect(posted).toEqual([{ hwnd: HWND, msg: WM_SIZE, wParam: 0 }]);
});

// A launcher's game often creates its window hidden and leaves showing it to the fullscreen device.
// The parent gives such a child the screen only when it hears of a visible window.
test('a mode-set tells the host once that the window has become visible', () => {
    sharedWindows.set(HWND, makeWindow(false));
    const told: unknown[] = [];
    System.getInstance().setHostWindowTitleCallback((title, visible) => { told.push([title, visible]); });
    try {
        withRecordedMessages(() => {
            resizeFullscreenWindowToMode(HWND, 640, 480, 'test');
            resizeFullscreenWindowToMode(HWND, 800, 600, 'test');
        });
    } finally {
        System.getInstance().setHostWindowTitleCallback(() => {});
    }
    expect(told).toEqual([['test', true]]);
});


// Reset at the size the window already has changes no client rect, so it owes no WM_SIZE.
// An engine that answers WM_SIZE with a device Reset (Unity's fullscreen path) would
// otherwise Reset, hear WM_SIZE, and Reset again forever without presenting a frame.
test('a mode-set at the current client size of a visible window posts no WM_SIZE', () => {
    sharedWindows.set(HWND, { ...makeWindow(true), width: 800, height: 600 });
    const posted = withRecordedMessages(() => {
        resizeFullscreenWindowToMode(HWND, 800, 600, 'test');
        resizeFullscreenWindowToMode(HWND, 800, 600, 'test');
    });

    expect(posted.filter((m) => m.msg === WM_SIZE)).toHaveLength(0);
});

test('a mode-set that changes the client size posts WM_SIZE once per change', () => {
    sharedWindows.set(HWND, makeWindow(true));
    const posted = withRecordedMessages(() => {
        resizeFullscreenWindowToMode(HWND, 800, 600, 'test');
        resizeFullscreenWindowToMode(HWND, 800, 600, 'test');
        resizeFullscreenWindowToMode(HWND, 1024, 768, 'test');
    });

    const sizes = posted.filter((m) => m.msg === WM_SIZE);
    expect(sizes).toHaveLength(2);
    expect(sharedWindows.get(HWND)!.width).toBe(1024);
    expect(sharedWindows.get(HWND)!.height).toBe(768);
});

test('a mode-set that shows a hidden window at its current size still posts WM_SIZE', () => {
    sharedWindows.set(HWND, makeWindow(false));
    const posted = withRecordedMessages(() => resizeFullscreenWindowToMode(HWND, 320, 200, 'test'));

    expect(posted.filter((m) => m.msg === WM_SIZE)).toHaveLength(1);
});
