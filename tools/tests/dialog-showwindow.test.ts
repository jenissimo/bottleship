import { afterEach, beforeEach, expect, test } from 'bun:test';
import { System } from '../../src/worker/core/system';
import { Mem } from '../../src/worker/core/memory/mem-accessor';
import { windows } from '../../src/worker/modules/user32/shared-state';
import { isDialogInitInProgress, resetPostedActivations } from '../../src/worker/modules/user32/activation-messages';
import { createDialogExports } from '../../src/worker/modules/user32/dialog';
import { createWindowExports } from '../../src/worker/modules/user32/window';
import { resetDialogPumps } from '../../src/worker/modules/user32/modal-dialog-state';
import { clearWindowUpdate } from '../../src/worker/modules/user32/paint-region';
import { WindowManager } from '../../src/worker/runtime/windowing/window-manager';
import { showDialogWindow } from '../../src/worker/modules/user32/window-visibility';

const WM_INITDIALOG = 0x0110;
const WM_SHOWWINDOW = 0x0018;
const WM_ACTIVATEAPP = 0x001c;
const WM_NCACTIVATE = 0x0086;
const WM_ACTIVATE = 0x0006;
const WM_SETFOCUS = 0x0007;
const activation = [WM_ACTIVATEAPP, WM_NCACTIVATE, WM_ACTIVATE, WM_SETFOCUS];
const SW_HIDE = 0, SW_SHOWNORMAL = 1, SW_SHOWNOACTIVATE = 4, SW_SHOWNA = 8;
const SWP_NOMOVE = 2, SWP_NOSIZE = 1, SWP_SHOWWINDOW = 0x40, SWP_NOACTIVATE = 0x10;
const SWP_HIDEWINDOW = 0x80;
const WS_POPUP = 0x80000000;
const WS_VISIBLE = 0x10000000;
const DLGPROC = 0x00401000;
const TEMPLATE_AT = 0x100;

interface Posted { hwnd: number; msg: number; wParam: number }
interface Invoked { proc: number; args: number[]; complete: (ret: number) => unknown }

let posted: Posted[] = [];
let invoked: Invoked[] = [];
let savedWindowManager: WindowManager;
let savedMemory: unknown;
let mem: Uint8Array;
let savedProcess: unknown;
let created: number[] = [];

/** Minimal non-extended DLGTEMPLATE with no menu/class/title and no controls. */
function writeTemplate(mem: Uint8Array, style: number): void {
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    view.setUint32(TEMPLATE_AT + 0, style >>> 0, true);
    view.setUint32(TEMPLATE_AT + 4, 0, true);
    view.setUint16(TEMPLATE_AT + 8, 0, true);   // cdit
    view.setInt16(TEMPLATE_AT + 10, 0, true);   // x
    view.setInt16(TEMPLATE_AT + 12, 0, true);   // y
    view.setInt16(TEMPLATE_AT + 14, 100, true); // cx
    view.setInt16(TEMPLATE_AT + 16, 80, true);  // cy
    view.setUint16(TEMPLATE_AT + 18, 0, true);  // menu
    view.setUint16(TEMPLATE_AT + 20, 0, true);  // class
    view.setUint16(TEMPLATE_AT + 22, 0, true);  // title
}

function showMessages(): Posted[] {
    return posted.filter((m) => m.msg === WM_SHOWWINDOW);
}

beforeEach(() => {
    posted = [];
    invoked = [];
    created = [];
    const system = System.getInstance();
    savedWindowManager = system.windowManager;
    system.windowManager = new WindowManager();
    system.windowManager.postMessage = (hwnd: number, msg: number, wParam: number) => { posted.push({ hwnd, msg, wParam }); };

    savedProcess = system.process;
    mem = new Uint8Array(0x1000);
    savedMemory = (Mem as unknown as Record<string, unknown>).memoryGetter;
    Mem.bind(() => mem);
    system.process = {
        v86: { mem8: mem },
        getCurrentMemory: () => mem,
        dispatcher: {
            callbackManager: {
                saveSuspendedThunkContext: () => 1,
                getStubPoolRange: () => ({ base: 0xf0000000, end: 0xf0001000 }),
                invokeCallback: (proc: number, args: number[], _f: number, complete: (r: number) => unknown) => {
                    invoked.push({ proc, args, complete });
                    return { callbackId: 1 };
                },
            },
        },
        memory: { alloc: () => 0x500, free: () => {} },
        getModule: () => undefined,
    } as never;
});

afterEach(() => {
    const system = System.getInstance();
    resetDialogPumps();
    resetPostedActivations();
    system.process = savedProcess as never;
    Mem.bind(savedMemory as () => Uint8Array);
    for (const hwnd of created) {
        for (const child of windows.get(hwnd)?.children ?? []) windows.delete(child);
        windows.delete(hwnd);
        clearWindowUpdate(hwnd);
        system.windowManager.destroyWindow(hwnd);
    }
    system.windowManager = savedWindowManager;
});

function runDialog(exportName: string, style: number, owner = 0): number {
    writeTemplate(mem, style);
    const exports = createDialogExports();
    const start = invoked.length;
    exports[exportName]({} as never, mem, [0x400000, TEMPLATE_AT, owner, DLGPROC, 0] as never);

    // The dialog manager sends WM_INITDIALOG first; the fake callback manager records it.
    const init = invoked.slice(start).find((c) => c.args[1] === WM_INITDIALOG);
    expect(init).toBeDefined();
    const hwnd = init!.args[0];
    created.push(hwnd);
    return hwnd;
}

// Win32 creates the dialog HIDDEN and sends WM_INITDIALOG while it is still hidden —
// that is where apps size, populate and position controls. A dialog already on screen
// during its own init flickers and can be painted half-initialised.
test('WM_INITDIALOG runs before the dialog is visible', () => {
    const hwnd = runDialog('CreateDialogIndirectParamA', WS_POPUP | WS_VISIBLE);

    expect(windows.get(hwnd)!.visible).toBe(false);
    expect(windows.get(hwnd)!.style & WS_VISIBLE).toBe(0);
    expect(showMessages()).toHaveLength(0);
});

// Showing the dialog after init is what delivers WM_SHOWWINDOW(TRUE) — exactly one,
// on the transition. HL's launcher loads its background DIB in that handler.
test('a WS_VISIBLE template is shown after init with one WM_SHOWWINDOW(TRUE)', () => {
    const hwnd = runDialog('CreateDialogIndirectParamA', WS_POPUP | WS_VISIBLE);
    invoked.find((c) => c.args[1] === WM_INITDIALOG)!.complete(1);

    const shows = showMessages();
    expect(shows).toHaveLength(1);
    expect(shows[0]).toMatchObject({ hwnd, wParam: 1 });
    expect(windows.get(hwnd)!.visible).toBe(true);
    expect(windows.get(hwnd)!.style & WS_VISIBLE).toBe(WS_VISIBLE);
});

// A modeless template WITHOUT WS_VISIBLE stays hidden until the app calls ShowWindow.
test('a template without WS_VISIBLE stays hidden and gets no WM_SHOWWINDOW', () => {
    const hwnd = runDialog('CreateDialogIndirectParamA', WS_POPUP);
    invoked.find((c) => c.args[1] === WM_INITDIALOG)!.complete(1);

    expect(windows.get(hwnd)!.visible).toBe(false);
    expect(showMessages()).toHaveLength(0);
});

function activationMessages(from = 0): number[] {
    return invoked.slice(from).map(c => c.args[1]!).filter(msg => activation.includes(msg));
}

function duringInit(hwnd: number, name: 'ShowWindow' | 'DestroyWindow' | 'RedrawWindow' | 'SetWindowPos', ...args: number[]): void {
    const start = invoked.length;
    createWindowExports()[name]!({ esp: 0x800 } as never, mem, [hwnd, ...args]);
    for (let i = start; i < invoked.length; i++) invoked[i]!.complete(0);
    expect(activationMessages(start)).toEqual([]);
    expect(posted.some(m => m.msg === WM_ACTIVATEAPP)).toBe(false);
}

function finishInit(): void {
    const start = invoked.length;
    invoked.find(c => c.args[1] === WM_INITDIALOG)!.complete(0);
    for (let i = start; i < invoked.length; i++) invoked[i]!.complete(0);
    expect(posted.some(m => m.msg === WM_ACTIVATEAPP)).toBe(false);
}

test('a modeless dialog shown by its own WM_INITDIALOG receives activation on return', () => {
    const hwnd = runDialog('CreateDialogIndirectParamA', WS_POPUP);
    duringInit(hwnd, 'ShowWindow', SW_SHOWNORMAL);
    expect(windows.get(hwnd)!.visible).toBe(true);
    finishInit();
    expect(System.getInstance().windowManager.getActiveHwnd()).toBe(hwnd);
    expect(activationMessages()).toEqual(activation);
    expect(invoked.find(c => c.args[1] === WM_ACTIVATEAPP)?.args).toEqual([hwnd, WM_ACTIVATEAPP, 1, 0]);
    expect(invoked.filter(c => c.args[1] === WM_SHOWWINDOW)).toHaveLength(1);
    expect(showMessages()).toHaveLength(0);
});

test('an owner restored by a nested dialog during WM_INITDIALOG still receives its first activation', () => {
    const hwnd = runDialog('CreateDialogIndirectParamA', WS_POPUP);
    const wm = System.getInstance().windowManager;
    // Closing a nested dialog restores the owner's active slot without re-entering its init.
    wm.setActiveWindow(hwnd);
    duringInit(hwnd, 'ShowWindow', SW_SHOWNORMAL);
    duringInit(hwnd, 'RedrawWindow', 0, 0, 0x101 /* RDW_INVALIDATE | RDW_UPDATENOW */);
    expect(wm.getActiveHwnd()).toBe(hwnd);
    expect(isDialogInitInProgress(hwnd)).toBe(true);
    finishInit();
    expect(activationMessages()).toEqual(activation);
    expect(windows.get(hwnd)!.activationDelivered).toBe(true);
});

test('SetActiveWindow from a nested dialog defers activation of its hidden owner until WM_INITDIALOG returns', () => {
    const wm = System.getInstance().windowManager;
    const owner = runDialog('CreateDialogIndirectParamA', WS_POPUP);
    const nested = runDialog('CreateDialogIndirectParamA', WS_POPUP | WS_VISIBLE, owner);
    invoked.find(c => c.args[0] === nested && c.args[1] === WM_INITDIALOG)!.complete(0);
    expect(wm.getActiveHwnd()).toBe(nested);
    expect(windows.get(owner)!.visible).toBe(false);

    // Only the return to the owner is under test, after the nested dialog gained activation.
    posted.length = 0;
    const start = invoked.length;
    let previous: unknown = createWindowExports()['SetActiveWindow']!({ esp: 0x800 } as never, mem, [owner]);
    for (let i = start; i < invoked.length; i++) previous = invoked[i]!.complete(0);
    expect(previous).toBe(nested);
    expect(wm.getActiveHwnd()).toBe(owner);
    duringInit(nested, 'DestroyWindow');
    duringInit(owner, 'ShowWindow', SW_SHOWNORMAL);
    expect(isDialogInitInProgress(owner)).toBe(true);
    expect(posted.filter(m => m.hwnd === owner && activation.includes(m.msg))).toEqual([]);

    finishInit();
    expect(invoked.filter(c => c.args[0] === owner && activation.includes(c.args[1]!)).map(c => c.args)).toEqual([
        [owner, WM_ACTIVATEAPP, 1, 0],
        [owner, WM_NCACTIVATE, 1, 0],
        [owner, WM_ACTIVATE, 1, 0],
        [owner, WM_SETFOCUS, 0, 0],
    ]);
    expect(windows.get(owner)!.activationDelivered).toBe(true);
});

test.each([SW_SHOWNOACTIVATE, SW_SHOWNA])('ShowWindow(%i) during init leaves a visible dialog inactive', cmd => {
    const hwnd = runDialog('CreateDialogIndirectParamA', WS_POPUP);
    duringInit(hwnd, 'ShowWindow', cmd);
    finishInit();
    expect(windows.get(hwnd)!.visible).toBe(true);
    expect(System.getInstance().windowManager.getActiveHwnd()).toBe(0);
    expect(activationMessages()).toEqual([]);
});

test.each([0, SWP_NOACTIVATE])('SetWindowPos during init respects the activation flags (%i)', extra => {
    const hwnd = runDialog('CreateDialogIndirectParamA', WS_POPUP);
    duringInit(hwnd, 'SetWindowPos', 0, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | extra);
    finishInit();
    expect(windows.get(hwnd)!.visible).toBe(true);
    expect(System.getInstance().windowManager.getActiveHwnd()).toBe(extra ? 0 : hwnd);
    expect(activationMessages()).toEqual(extra ? [] : activation);
    expect(showMessages()).toHaveLength(0);
});

test('hiding a modeless dialog before WM_INITDIALOG returns cancels activation', () => {
    const hwnd = runDialog('CreateDialogIndirectParamA', WS_POPUP);
    duringInit(hwnd, 'ShowWindow', SW_SHOWNORMAL);
    duringInit(hwnd, 'ShowWindow', SW_HIDE);
    finishInit();
    expect(windows.get(hwnd)!.visible).toBe(false);
    expect(System.getInstance().windowManager.getActiveHwnd()).toBe(0);
    expect(activationMessages()).toEqual([]);
});

test.each(['ShowWindow', 'SetWindowPos'])('a no-activate show after %s hides the dialog cannot revive activation', api => {
    const hwnd = runDialog('CreateDialogIndirectParamA', WS_POPUP);
    duringInit(hwnd, 'ShowWindow', SW_SHOWNORMAL);
    if (api === 'ShowWindow') duringInit(hwnd, 'ShowWindow', SW_HIDE);
    else duringInit(hwnd, 'SetWindowPos', 0, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_HIDEWINDOW);
    expect(windows.get(hwnd)!.visible).toBe(false);
    duringInit(hwnd, 'ShowWindow', SW_SHOWNA);
    finishInit();
    expect(windows.get(hwnd)!.visible).toBe(true);
    expect(System.getInstance().windowManager.getActiveHwnd()).toBe(0);
    expect(activationMessages()).toEqual([]);
});

test('destroying a modeless dialog before WM_INITDIALOG returns cancels activation', () => {
    const hwnd = runDialog('CreateDialogIndirectParamA', WS_POPUP);
    duringInit(hwnd, 'ShowWindow', SW_SHOWNORMAL);
    duringInit(hwnd, 'DestroyWindow');
    expect(windows.has(hwnd)).toBe(false);
    finishInit();
    expect(System.getInstance().windowManager.getActiveHwnd()).toBe(0);
    expect(activationMessages()).toEqual([]);
});

// DialogBoxIndirectParam shows the dialog before entering its message loop whatever
// the template says.
test('a modal dialog is shown after init even without WS_VISIBLE in the template', () => {
    const hwnd = runDialog('DialogBoxIndirectParamA', WS_POPUP);
    expect(windows.get(hwnd)!.visible).toBe(false);
    expect(showMessages()).toHaveLength(0);

    invoked.find((c) => c.args[1] === WM_INITDIALOG)!.complete(1);

    const shows = showMessages();
    expect(shows).toHaveLength(1);
    expect(shows[0]).toMatchObject({ hwnd, wParam: 1 });
    expect(windows.get(hwnd)!.visible).toBe(true);
});

// A top-level modal dialog is a titled top-level window on screen: the report is what
// hands the display to a child process whose first window is that dialog (GTA2's
// network setup started from its launcher). Without it the child ran headless.
test('showing a top-level modal dialog reports a visible top-level window to the host', () => {
    const titles: { title: string; visible: boolean }[] = [];
    const system = System.getInstance();
    system.setHostWindowTitleCallback((title, visible) => titles.push({ title, visible }));
    try {
        runDialog('DialogBoxIndirectParamA', WS_POPUP);
        expect(titles).toHaveLength(0); // still hidden during WM_INITDIALOG
        invoked.find((c) => c.args[1] === WM_INITDIALOG)!.complete(1);
        expect(titles).toEqual([{ title: '', visible: true }]);
    } finally {
        system.setHostWindowTitleCallback(() => {});
    }
});

// The message belongs to the transition: a second show announces nothing, and a
// spurious WM_SHOWWINDOW re-runs the app's show-time work.
test('showing an already-visible window posts no second WM_SHOWWINDOW', () => {
    const hwnd = runDialog('DialogBoxIndirectParamA', WS_POPUP | WS_VISIBLE);
    invoked.find((c) => c.args[1] === WM_INITDIALOG)!.complete(1);
    expect(showMessages()).toHaveLength(1);

    expect(showDialogWindow(hwnd)).toBe(false);
    expect(showMessages()).toHaveLength(1);
});
