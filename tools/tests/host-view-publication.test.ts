/**
 * The host surface shows one rectangle V of the virtual screen, chosen by one rule
 * (host-view-policy): the client rectangle of the foreground window's root, clipped to the
 * screen, or the screen when that root covers it, is a popup no windowed device presents
 * into, is not there, when exclusive DirectDraw owns the display, when a visible top-level
 * window outside V would be cut away, or when the "show the whole desktop" setting is on. V is published only when it changes.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { System, type HostView } from '../../src/worker/core/system';
import { Mem } from '../../src/worker/core/memory/mem-accessor';
import { getVirtualScreenRect, windows, type WindowInfo } from '../../src/worker/modules/user32/shared-state';
import { createWindowExports } from '../../src/worker/modules/user32/window';
import { createSystemExports } from '../../src/worker/modules/user32/system';
import { createSurfaceExports } from '../../src/worker/modules/ddraw/surface';
import { publishCreateDeviceHostView, resizeFullscreenDeviceWindow } from '../../src/worker/modules/d3d8/device-lifecycle';
import { installHostViewPolicy, refreshHostView, selectHostView } from '../../src/worker/runtime/windowing/host-view-policy';
import { EmulatorConfig } from '../../src/worker/core/emulator-config-manager';
import { WindowManager } from '../../src/worker/runtime/windowing/window-manager';
import { publishPresentedClient, setPresentingDeviceWindowListener } from '../../src/worker/runtime/windowing/fullscreen-window';
import { clearPresentedClientRect, guestViewOnPlane, presentedClientPlacement, setGuestView } from '../../src/worker/backends/webgpu/shared/present-geometry';

const WS_VISIBLE = 0x10000000;
const WS_POPUP = 0x80000000;
const WS_CHILD = 0x40000000;
const SWP_NOSIZE = 0x0001;
const SWP_NOZORDER = 0x0004;
const SWP_NOACTIVATE = 0x0010;
const SWP_NOMOVE = 0x0002;
const SWP_SHOWWINDOW = 0x0040;
const SWP_HIDEWINDOW = 0x0080;
const SW_SHOW = 5;

const HWND = 0x44470;
const OTHER = 0x44480;
const THIRD = 0x44490;
const ESP = 0x2000;

let mem: Uint8Array;
let published: HostView[];
let saved: Record<string, unknown> = {};
let savedProcess: unknown;
let savedMemGetter: unknown;
let exports: ReturnType<typeof createWindowExports>;
let foreground = 0;
let savedWindows: Array<[number, WindowInfo]> = [];
let savedDdrawContext: unknown;
let savedDisplayMode: System['emulatedDisplayMode'];
let savedWholeDesktop: boolean;

function makeWindow(
    handle: number, style: number, x: number, y: number, w: number, h: number, extra: Partial<WindowInfo> = {},
): WindowInfo {
    const win = {
        handle, title: 'view', style, x, y, width: w, height: h,
        children: [], wndProc: 0, userData: 0, visible: (style & WS_VISIBLE) !== 0,
        ...extra,
    } as WindowInfo;
    windows.set(handle, win);
    return win;
}
const call = (name: string, args: number[]): unknown =>
    exports[name]({ esp: ESP } as never, mem, args as never);

beforeEach(() => {
    // Windows and the DirectDraw context are process-wide; the rule reads both, so this file
    // starts from none of either and puts back what it found.
    savedDisplayMode = System.getInstance().emulatedDisplayMode;
    savedWholeDesktop = EmulatorConfig.getInstance().showWholeDesktop;
    savedWindows = [...windows.entries()];
    windows.clear();
    savedDdrawContext = (System.getInstance() as unknown as { ddrawContext: unknown }).ddrawContext;
    (System.getInstance() as unknown as { ddrawContext: unknown }).ddrawContext = null;
    EmulatorConfig.getInstance().showWholeDesktop = false;
    mem = new Uint8Array(0x10000);
    published = [];
    savedMemGetter = (Mem as unknown as Record<string, unknown>).memoryGetter;
    Mem.bind(() => mem);
    const system = System.getInstance();
    const wm = system.windowManager as unknown as Record<string, unknown>;
    saved = {
        getWindow: wm.getWindow, postMessage: wm.postMessage,
        setWindowZOrder: wm.setWindowZOrder, getActiveHwnd: wm.getActiveHwnd,
        getForegroundHwnd: wm.getForegroundHwnd,
    };
    wm.getWindow = () => null;
    wm.postMessage = () => {};
    wm.setWindowZOrder = () => {};
    wm.getActiveHwnd = () => HWND;
    foreground = HWND;
    wm.getForegroundHwnd = () => foreground;
    savedProcess = system.process;
    system.process = {
        v86: { mem8: mem },
        memory: { alloc: () => 0x800, free: () => {} },
        getModule: () => undefined,
    } as never;
    system.setHostViewSelector(null);
    system.requestHostResize(640, 480, { modeSet: true });
    system.setHostViewSelector(selectHostView);
    system.setHostResizeCallback((view) => { published.push({ ...view }); });
    exports = createWindowExports();
});

afterEach(() => {
    const system = System.getInstance();
    system.setHostResizeCallback(() => {});
    system.setHostViewSelector(null);
    system.requestHostResize(0, 0);
    system.emulatedDisplayMode = savedDisplayMode;
    EmulatorConfig.getInstance().showWholeDesktop = savedWholeDesktop;
    Object.assign(system.windowManager as unknown as Record<string, unknown>, saved);
    system.process = savedProcess as never;
    Mem.bind(savedMemGetter as () => Uint8Array);
    windows.clear();
    for (const [h, w] of savedWindows) windows.set(h, w);
    (System.getInstance() as unknown as { ddrawContext: unknown }).ddrawContext = savedDdrawContext;
});

const view = () => System.getInstance().hostView;
const FRAMED = WS_VISIBLE;
const POPUP = (WS_POPUP | WS_VISIBLE) >>> 0;

test('the foreground window\'s client rectangle is the view, with its screen origin', () => {
    makeWindow(HWND, 0, 40, 40, 560, 400);
    call('ShowWindow', [HWND, SW_SHOW]);
    expect(published).toEqual([{ x: 40, y: 40, width: 560, height: 400 }]);
});

test('no foreground window, a popup root, a minimised or hidden root show the screen', () => {
    makeWindow(HWND, POPUP, 40, 40, 560, 400);
    foreground = 0;
    System.getInstance().refreshHostView();
    foreground = HWND;
    System.getInstance().refreshHostView();
    windows.get(HWND)!.style = FRAMED | 0x20000000;
    System.getInstance().refreshHostView();
    windows.get(HWND)!.style = 0;
    windows.get(HWND)!.visible = false;
    System.getInstance().refreshHostView();
    expect(published).toEqual([]);
    expect(view()).toEqual({ x: 0, y: 0, width: 640, height: 480 });
});

test('a root that covers the screen, or reaches past it everywhere, is the screen; one partly off it is clipped', () => {
    makeWindow(HWND, FRAMED, 0, 0, 640, 480);
    System.getInstance().refreshHostView();
    windows.get(HWND)!.width = 1024; windows.get(HWND)!.height = 768;
    System.getInstance().refreshHostView();
    expect(published).toEqual([]);
    windows.get(HWND)!.x = 204; windows.get(HWND)!.y = 123;
    System.getInstance().refreshHostView();
    expect(published).toEqual([{ x: 204, y: 123, width: 436, height: 357 }]);
    windows.get(HWND)!.x = 700;
    System.getInstance().refreshHostView();
    expect(published.at(-1)).toEqual({ x: 0, y: 0, width: 640, height: 480 });
});

test('the view follows the root when it moves or resizes, and publishes once per change', () => {
    makeWindow(HWND, 0, 0, 0, 560, 400);
    call('ShowWindow', [HWND, SW_SHOW]);
    published.length = 0;
    call('SetWindowPos', [HWND, 0, 40, 40, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE]);
    const win = windows.get(HWND)!;
    expect(published).toEqual([{ x: win.x, y: win.y, width: win.width, height: win.height }]);
    for (let i = 0; i < 5; i++) call('SetWindowPos', [HWND, 0, 40, 40, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE]);
    expect(published).toHaveLength(1);
});

test('an owned dialog keeps its owner framed while it fits; one that does not fit gives the screen', () => {
    makeWindow(HWND, FRAMED, 40, 40, 560, 400);
    makeWindow(OTHER, POPUP, 100, 100, 200, 120, { parent: HWND });
    foreground = OTHER;
    System.getInstance().refreshHostView();
    expect(view()).toEqual({ x: 40, y: 40, width: 560, height: 400 });
    windows.get(OTHER)!.x = 10;
    System.getInstance().refreshHostView();
    expect(view()).toEqual({ x: 0, y: 0, width: 640, height: 480 });
});

test('a visible window outside the view that is not an owner (a launcher, an ownerless box) gives the screen', () => {
    makeWindow(HWND, FRAMED, 40, 40, 560, 400);
    makeWindow(THIRD, POPUP, 0, 0, 300, 200);
    System.getInstance().refreshHostView();
    expect(view()).toEqual({ x: 0, y: 0, width: 640, height: 480 });
    windows.get(THIRD)!.visible = false;
    System.getInstance().refreshHostView();
    expect(view()).toEqual({ x: 40, y: 40, width: 560, height: 400 });
});

test('the root\'s own owner (an application window behind the form) does not count as outside', () => {
    makeWindow(THIRD, FRAMED, 0, 0, 800, 600);
    makeWindow(HWND, FRAMED, 40, 40, 560, 400, { parent: THIRD });
    System.getInstance().refreshHostView();
    expect(view()).toEqual({ x: 40, y: 40, width: 560, height: 400 });
});

test('exclusive DirectDraw and the whole-desktop setting show the screen', () => {
    makeWindow(HWND, FRAMED, 40, 40, 560, 400);
    const system = System.getInstance() as unknown as { ddrawContext: unknown };
    const savedDdraw = system.ddrawContext;
    try {
        system.ddrawContext = { cooperative: { exclusive: true } };
        System.getInstance().refreshHostView();
        expect(view()).toEqual({ x: 0, y: 0, width: 640, height: 480 });
        system.ddrawContext = { cooperative: { exclusive: false } };
        System.getInstance().refreshHostView();
        expect(view()).toEqual({ x: 40, y: 40, width: 560, height: 400 });
    } finally { system.ddrawContext = savedDdraw; }
    EmulatorConfig.getInstance().showWholeDesktop = true;
    System.getInstance().refreshHostView();
    expect(view()).toEqual({ x: 0, y: 0, width: 640, height: 480 });
});

test('a mode set re-derives the view against the new screen', () => {
    makeWindow(HWND, FRAMED, 0, 0, 800, 600);
    System.getInstance().refreshHostView();
    expect(view()).toEqual({ x: 0, y: 0, width: 640, height: 480 });
    System.getInstance().requestHostResize(1024, 768, { modeSet: true });
    expect(view()).toEqual({ x: 0, y: 0, width: 800, height: 600 });
    System.getInstance().requestHostResize(640, 480, { modeSet: true });
});

test('D3D8 fullscreen CreateDevice expands a visible framed window and its video view exactly once', () => {
    const system = System.getInstance();
    const win = makeWindow(HWND, 0x10ca0000, 0, 0, 320, 240);
    const pp = new DataView(new ArrayBuffer(52));
    pp.setUint32(24, HWND, true);
    pp.setUint32(28, 0, true); // Windowed = FALSE
    system.setHostResizeCallback(rect => {
        published.push({ ...rect });
        setGuestView(rect.x, rect.y, rect.width, rect.height);
    });
    try {
        refreshHostView();
        expect(guestViewOnPlane(1024, 768)).toEqual({ x: 0, y: 0, w: 320, h: 240, whole: false });
        published.length = 0;
        const full = { x: 0, y: 0, width: 1024, height: 768 };
        for (let i = 0; i < 2; i++) {
            // CreateDevice sets the mode before it resizes the device window.
            publishCreateDeviceHostView(pp, 0, full.width, full.height);
            resizeFullscreenDeviceWindow(HWND, full.width, full.height);
            expect(win).toMatchObject(full);
            expect(view()).toEqual(full);
            expect(guestViewOnPlane(1024, 768)).toEqual({ x: 0, y: 0, w: 1024, h: 768, whole: true });
            expect(published).toEqual([full]);
        }
    } finally {
        setGuestView(0, 0, 0, 0);
    }
});

test('destroying the root gives the screen back', () => {
    makeWindow(HWND, 0, 40, 40, 560, 400);
    call('ShowWindow', [HWND, SW_SHOW]);
    call('DestroyWindow', [HWND]);
    expect(windows.has(HWND)).toBe(false);
    expect(view()).toEqual({ x: 0, y: 0, width: 640, height: 480 });
});

test('the window manager reports every foreground window change, also within one thread', () => {
    const wm = new WindowManager();
    let calls = 0;
    wm.registerForegroundWindowObserver(() => { calls++; });
    const a = wm.createWindow('Test', 'a', (WS_POPUP | WS_VISIBLE) >>> 0, 0, 0, 0, 64, 64, 0, 0, 0, 0);
    const b = wm.createWindow('Test', 'b', (WS_POPUP | WS_VISIBLE) >>> 0, 0, 0, 0, 64, 64, 0, 0, 0, 0);
    const before = calls;
    wm.setActiveWindow(b);
    wm.setActiveWindow(b);
    wm.setActiveWindow(a);
    expect(calls - before).toBe(2);
});

test('installing the policy registers it with the window manager', () => {
    const registered: Array<() => void> = [];
    installHostViewPolicy({ registerForegroundWindowObserver: (fn: () => void) => registered.push(fn) } as never);
    makeWindow(HWND, FRAMED, 40, 40, 560, 400);
    registered[0]();
    expect(view()).toEqual({ x: 40, y: 40, width: 560, height: 400 });
    setPresentingDeviceWindowListener(null);
});

test('a popup root is framed while a windowed device presents into it or into its child, and not otherwise', () => {
    installHostViewPolicy({ registerForegroundWindowObserver: () => {} } as never);
    try {
        makeWindow(HWND, POPUP, 40, 40, 560, 400);
        System.getInstance().refreshHostView();
        expect(published).toEqual([]);
        publishPresentedClient(HWND);
        expect(view()).toEqual({ x: 40, y: 40, width: 560, height: 400 });
        publishPresentedClient(HWND);
        expect(published).toHaveLength(1);
        publishPresentedClient(0);
        expect(view()).toEqual({ x: 0, y: 0, width: 640, height: 480 });
        makeWindow(OTHER, (WS_CHILD | WS_VISIBLE) >>> 0, 0, 0, 560, 400, { parent: HWND });
        publishPresentedClient(OTHER);
        expect(view()).toEqual({ x: 40, y: 40, width: 560, height: 400 });
        makeWindow(THIRD, POPUP, 100, 100, 200, 100);
        publishPresentedClient(THIRD);
        expect(view()).toEqual({ x: 0, y: 0, width: 640, height: 480 });
        expect(published).toEqual([
            { x: 40, y: 40, width: 560, height: 400 }, { x: 0, y: 0, width: 640, height: 480 },
            { x: 40, y: 40, width: 560, height: 400 }, { x: 0, y: 0, width: 640, height: 480 },
        ]);
    } finally {
        publishPresentedClient(0);
        clearPresentedClientRect();
        setPresentingDeviceWindowListener(null);
    }
});

test('the device-window listener runs only when the presented window changes, not on every Present', () => {
    let calls = 0;
    setPresentingDeviceWindowListener(() => { calls++; });
    try {
        makeWindow(HWND, POPUP, 40, 40, 560, 400);
        for (let i = 0; i < 3; i++) publishPresentedClient(HWND);
        expect(calls).toBe(1);
        publishPresentedClient(0);
        publishPresentedClient(0);
        expect(calls).toBe(2);
        publishPresentedClient(0x7777);
        expect(calls).toBe(2);
    } finally {
        setPresentingDeviceWindowListener(null);
        publishPresentedClient(0);
        clearPresentedClientRect();
    }
});

test('SetWindowPos SHOW/HIDE of an outside top-level window re-derives the view from the final visibility', () => {
    const ONLY_VIS = SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE;
    makeWindow(HWND, FRAMED, 40, 40, 560, 400);
    makeWindow(OTHER, 0, 0, 0, 300, 200);
    System.getInstance().refreshHostView();
    expect(view()).toEqual({ x: 40, y: 40, width: 560, height: 400 });
    call('SetWindowPos', [OTHER, 0, 0, 0, 0, 0, ONLY_VIS | SWP_SHOWWINDOW]);
    expect(windows.get(OTHER)!.visible).toBe(true);
    expect(view()).toEqual({ x: 0, y: 0, width: 640, height: 480 });
    call('SetWindowPos', [OTHER, 0, 0, 0, 0, 0, ONLY_VIS | SWP_HIDEWINDOW]);
    expect(windows.get(OTHER)!.visible).toBe(false);
    expect(view()).toEqual({ x: 40, y: 40, width: 560, height: 400 });
});

test('a move combined with SHOW or HIDE is judged on the final state, without an intermediate publication', () => {
    makeWindow(HWND, FRAMED, 40, 40, 560, 400);
    makeWindow(OTHER, 0, 100, 100, 300, 200);
    System.getInstance().refreshHostView();
    published.length = 0;
    call('SetWindowPos', [OTHER, 0, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW]);
    expect(windows.get(OTHER)!.visible).toBe(true);
    expect(published).toEqual([{ x: 0, y: 0, width: 640, height: 480 }]);
    call('SetWindowPos', [OTHER, 0, 100, 100, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE]);
    published.length = 0;
    call('SetWindowPos', [OTHER, 0, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_HIDEWINDOW]);
    expect(windows.get(OTHER)!.visible).toBe(false);
    expect(view()).toEqual({ x: 40, y: 40, width: 560, height: 400 });
    expect(published).toEqual([]);
});

test('the GDI menu occupies the strip above the foreground window client view', () => {
    makeWindow(HWND, FRAMED, 40, 40, 560, 400, { hMenu: 0x50001 });
    System.getInstance().refreshHostView();
    expect(view()).toEqual({ x: 40, y: 21, width: 560, height: 419 });
});

test('an oversized windowed presentation leaves display queries and the live DirectDraw primary unchanged', () => {
    const system = System.getInstance();
    const user = createSystemExports();
    const display = { width: 640, height: 480, bpp: 16, refresh: 60 };
    mem = new Uint8Array(0x10000 + 1280 * 480);
    Object.assign(system.process.v86!, { mem8: mem });
    mem[mem.length - 1] = 0x5a;
    const primary = { width: 640, height: 480, pitch: 1280, caps: 0x200, surfacePtr: 0x10000, format: { rgbBitCount: 16 } };
    const dd = {
        display, cooperative: { exclusive: false }, surfaces: { primary: 0x3000 },
        resourceProvider: { getComObjectByAddress: (p: number) => p === 0x3000 ? { getState: () => primary } : null },
    };
    (system as unknown as { ddrawContext: unknown }).ddrawContext = dd;
    const surface = createSurfaceExports(dd as never);
    const checkMode = () => {
        expect(getVirtualScreenRect()).toEqual({ left: 0, top: 0, right: 640, bottom: 480 });
        expect(system.emulatedDisplayMode).toMatchObject({ width: 640, height: 480 });
        expect(user.GetSystemMetrics!({} as never, mem, [0])).toBe(640);
        expect(user.GetSystemMetrics!({} as never, mem, [1])).toBe(480);
        expect(user.EnumDisplaySettingsW!({} as never, mem, [0, -1, 0x4000])).toBe(1);
        expect([Mem.readUint32(0x4000 + 172), Mem.readUint32(0x4000 + 176)]).toEqual([640, 480]);
        expect(surface.IDirectDrawSurface7_GetSurfaceDesc!({} as never, mem, [dd.surfaces.primary, 0x5000])).toBe(0);
        expect([Mem.readUint32(0x500c), Mem.readUint32(0x5008), Mem.readUint32(0x5010)]).toEqual([640, 480, 1280]);
        expect(Mem.readUint32(0x5024)).toBe(0x10000);
        expect(mem[mem.length - 1]).toBe(0x5a);
        expect(display).toEqual({ width: 640, height: 480, bpp: 16, refresh: 60 });
    };
    installHostViewPolicy({ registerForegroundWindowObserver: () => {} } as never);
    try {
        const win = makeWindow(HWND, POPUP, 0, 0, 640, 480);
        publishPresentedClient(HWND);
        checkMode();
        win.width = 1280;
        win.height = 960;
        refreshHostView();
        checkMode();
        expect(view()).toEqual({ x: 0, y: 0, width: 1280, height: 960 });
        setGuestView(0, 0, view()!.width, view()!.height);
        publishPresentedClient(HWND);
        expect(presentedClientPlacement().whole).toBe(true);
        dd.cooperative.exclusive = true;
        refreshHostView();
        expect(view()).toEqual({ x: 0, y: 0, width: 640, height: 480 });
        dd.cooperative.exclusive = false;
        win.x = 40;
        refreshHostView();
        expect(view()).toEqual({ x: 40, y: 0, width: 600, height: 480 });
        win.x = 0;
        win.width = 512;
        win.height = 384;
        refreshHostView();
        expect(view()).toEqual({ x: 0, y: 0, width: 512, height: 384 });
        checkMode();
    } finally {
        publishPresentedClient(0);
        setGuestView(0, 0, 0, 0);
        clearPresentedClientRect();
        setPresentingDeviceWindowListener(null);
    }
});
