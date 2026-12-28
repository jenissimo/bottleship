/**
 * What DefDlgProc does with the messages that a dialog procedure answers with FALSE. We call such a
 * procedure directly, so both the modal loop and the functions that send messages add the default.
 */
import { afterEach, beforeEach, expect, spyOn, test, type Mock } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { resetPostedActivations } from "../../src/worker/modules/user32/activation-messages";
import { createDialogExports } from "../../src/worker/modules/user32/dialog";
import { dialogNeedsPointMouseRouting, getWindowVisualBounds } from "../../src/worker/modules/user32/dialog-overlay";
import { createMessageExports } from "../../src/worker/modules/user32/message";
import { activeDialogs, resetDialogPumps } from "../../src/worker/modules/user32/modal-dialog-state";
import { resetDefWindowProcCache } from "../../src/worker/modules/user32/system-classes";
import { armPaintTrace, clearPaintTrace, readPaintTrace } from "../../src/worker/modules/user32/paint-trace";
import { hasPendingUpdate, invalidateWindow } from "../../src/worker/modules/user32/paint-region";
import { windows } from "../../src/worker/modules/user32/shared-state";
import { createWindowExports } from "../../src/worker/modules/user32/window";
import { windowGuest32 } from "../../src/worker/modules/user32/window-screen";
import { WindowManager } from "../../src/worker/runtime/windowing/window-manager";
import { endThreadWindows } from "../../src/worker/winapi/user32/destroy";
import { progress, waitOn } from "./helpers/progress-wait";

const WM_SIZE = 5, WM_SETTEXT = 0xc, WM_GETTEXT = 0xd, WM_PAINT = 0xf, WM_CLOSE = 0x10, WM_QUERYOPEN = 0x13, WM_INITDIALOG = 0x110, WM_COMMAND = 0x111, WM_SYSCOMMAND = 0x112;
const SC_MINIMIZE = 0xf020, SC_CLOSE = 0xf060, SC_RESTORE = 0xf120;
const WS_POPUP = 0x80000000, WS_VISIBLE = 0x10000000, WS_MINIMIZE = 0x20000000, WS_DISABLED = 0x08000000;
const IDCANCEL = 2, DWLP_MSGRESULT = 0, DLGPROC = 0x401000, TEMPLATE = 0x100, MSG = 0x200, FRAME = 7, THREAD = 1;

type Heard = [message: number, wParam: number];
let mem: Uint8Array, heard: Heard[], returned: number | undefined, released: number[];
let waiting: { args: number[]; complete(answer: number): number | null }[];
let procedure: (hwnd: number, message: number, wParam: number) => number;
let saved: { process: unknown; windowManager: WindowManager; memory: unknown };
let thread: Mock<() => number>;
let exports: Record<string, (context: never, mem: Uint8Array, args: number[]) => unknown>;

const system = System.getInstance() as unknown as { process: unknown; windowManager: WindowManager; scheduler: { getCurrentThreadId(): number } };
const begin = (name: string, ...args: number[]) => exports[name]!({ esp: 0x800 } as never, mem, args.map(arg => arg >>> 0));

/** The procedures answer until only `left` of them are waited for. What the last call that ended returned. */
function answer(left = 0): number | undefined {
    let result: number | undefined;
    while (waiting.length > left) {
        const { args, complete } = waiting.pop()!, [hwnd, message, wParam] = args as [number, number, number];
        heard.push([message, wParam]);
        result = complete(procedure(hwnd, message, wParam)) ?? result;
    }
    return result;
}

/** A call that returns before anything else goes on, also from inside a procedure. */
function call(name: string, ...args: number[]): number {
    const left = waiting.length, result = begin(name, ...args);
    return typeof result === "number" ? result : answer(left) ?? (result as { value: number }).value;
}

/** The modal loop runs from a timer. */
const until = waitOn(progress("messages of the dialog", () => heard.length));
const reached = (what: string, condition: () => boolean) => until(() => { returned = answer() ?? returned; return condition(); }, what);

function open(name: "DialogBoxIndirectParamA" | "DialogBoxIndirectParamW" | "CreateDialogIndirectParamA" | "CreateDialogIndirectParamW", owner = 0): number {
    const view = new DataView(mem.buffer);
    view.setUint32(TEMPLATE, (WS_POPUP | WS_VISIBLE) >>> 0, true);
    view.setInt16(TEMPLATE + 14, 100, true);
    view.setInt16(TEMPLATE + 16, 80, true);
    begin(name, 0x400000, TEMPLATE, owner, DLGPROC, 0);
    const hwnd = waiting.find(({ args }) => args[1] === WM_INITDIALOG)!.args[0]!;
    answer();
    heard = [];
    returned = undefined;
    return hwnd;
}
const post = (hwnd: number, message: number, wParam = 0) => { system.windowManager.postMessage(hwnd, message, wParam, 0); };
const minimized = (hwnd: number) => (windows.get(hwnd)!.style & WS_MINIMIZE) !== 0;
const painted = () => readPaintTrace().entries.filter(({ detail }) => detail.startsWith("paintDialogToOverlay")).length;
function dispatch(hwnd: number, message: number, wParam = 0): void {
    const view = new DataView(mem.buffer);
    [hwnd, message, wParam, 0].forEach((value, i) => view.setUint32(MSG + 4 * i, value, true));
    call("DispatchMessageA", MSG);
}

beforeEach(() => {
    mem = new Uint8Array(0x1000);
    heard = [];
    waiting = [];
    released = [];
    returned = undefined;
    procedure = (_hwnd, message) => +(message === WM_INITDIALOG);
    saved = { process: system.process, windowManager: system.windowManager, memory: (Mem as unknown as { memoryGetter: unknown }).memoryGetter };
    Mem.bind(() => mem);
    system.windowManager = new WindowManager();
    thread = spyOn(system.scheduler, "getCurrentThreadId").mockReturnValue(THREAD);
    system.process = {
        v86: { mem8: mem }, getCurrentMemory: () => mem, memory: { alloc: () => 0x500, free() {} }, getModule: () => undefined,
        dispatcher: {
            callbackManager: {
                saveSuspendedThunkContext: () => FRAME,
                abandonSuspendedFrame: (frame: number) => { released.push(frame); return true; },
                getStubPoolRange: () => ({ base: 0xf0000000, end: 0xf0001000 }),
                invokeCallback(_procedure: number, args: number[], _bytes: number, complete: (answer: number) => number | null) {
                    waiting.push({ args, complete });
                    return { callbackId: 1 };
                },
            },
        },
    };
    exports = { ...createMessageExports(), ...createDialogExports(), ...createWindowExports() } as never;
});

afterEach(() => {
    armPaintTrace(false);
    clearPaintTrace();
    resetDialogPumps();
    resetDefWindowProcCache();
    resetPostedActivations();
    for (const { hwnd } of system.windowManager.getAllWindows()) {
        windows.delete(hwnd);
        system.windowManager.destroyWindow(hwnd);
    }
    thread.mockRestore();
    Mem.bind(saved.memory as () => Uint8Array);
    Object.assign(system, { process: saved.process, windowManager: saved.windowManager });
});

test("the modal loop minimizes, opens and cancels a dialog whose procedure declines", async () => {
    const dialog = open("DialogBoxIndirectParamA");
    post(dialog, WM_SYSCOMMAND, SC_MINIMIZE);
    await reached("the dialog is minimized", () => minimized(dialog));
    expect(heard).toContainEqual([WM_SIZE, 1]);

    post(dialog, WM_SYSCOMMAND, SC_RESTORE);
    await reached("the dialog is open again", () => !minimized(dialog));
    expect(heard).toContainEqual([WM_QUERYOPEN, 0]);
    expect(heard).toContainEqual([WM_SIZE, 0]);

    procedure = (hwnd, message, wParam) => {
        if (message === WM_COMMAND && wParam === IDCANCEL) call("EndDialog", hwnd, 5);
        return +(message === WM_COMMAND);
    };
    post(dialog, WM_SYSCOMMAND, SC_CLOSE);
    await reached("DialogBox returns", () => returned !== undefined);
    expect(heard).toContainEqual([WM_CLOSE, 0]);
    expect(returned).toBe(5);
});

test("the modal loop paints a dialog that comes back to the screen", async () => {
    const dialog = open("DialogBoxIndirectParamA");
    post(dialog, WM_SYSCOMMAND, SC_MINIMIZE);
    await reached("the dialog is minimized", () => minimized(dialog));
    armPaintTrace(true, [dialog]);
    post(dialog, WM_SYSCOMMAND, SC_RESTORE);
    await reached("the dialog is painted", () => painted() > 0);
    expect(minimized(dialog)).toBe(false);
    expect(hasPendingUpdate(dialog)).toBe(false);
});

test("a modeless dialog is painted when its procedure declines WM_PAINT, unless the program paints it", () => {
    const dialog = open("CreateDialogIndirectParamA"), window = windows.get(dialog)!;
    armPaintTrace(true, [dialog]);
    const paint = (invalid = true) => {
        clearPaintTrace();
        if (invalid) invalidateWindow(dialog, null, true);
        heard = [];
        dispatch(dialog, WM_PAINT);
        expect(heard).toEqual([[WM_PAINT, 0]]);
        return painted();
    };
    expect(paint()).toBe(1);
    expect(paint(false)).toBe(0);
    window.guestCustomPaint = true;
    expect(paint()).toBe(0);
    window.guestCustomPaint = false;
    procedure = () => 1;
    expect(paint()).toBe(0);
});

test("a minimized dialog takes no room on the screen and no mouse", () => {
    const owner = open("CreateDialogIndirectParamA");
    const dialog = open("CreateDialogIndirectParamA", owner), window = windows.get(dialog)!;
    windows.get(owner)!.width = 20;
    expect(getWindowVisualBounds(owner)!.w).toBe(window.width);
    expect(dialogNeedsPointMouseRouting(window)).toBe(true);
    call("ShowWindow", dialog, 6);
    expect(getWindowVisualBounds(owner)!.w).toBe(20);
    expect(dialogNeedsPointMouseRouting(window)).toBe(false);
});

test("nothing happens to a message that the dialog procedure takes", async () => {
    const dialog = open("DialogBoxIndirectParamA");
    procedure = (_hwnd, message) => +(message === WM_SYSCOMMAND);
    post(dialog, WM_SYSCOMMAND, SC_MINIMIZE);
    post(dialog, WM_COMMAND, 9);
    await reached("the next message", () => heard.some(([message]) => message === WM_COMMAND));
    expect(minimized(dialog)).toBe(false);
});

test("DestroyWindow in place of EndDialog ends the modal loop with 0", async () => {
    const owner = system.windowManager.createWindow("Owner", "", WS_POPUP, 0, 0, 0, 10, 10, 0, 0, 0, 0, THREAD);
    windows.set(owner, { handle: owner, title: "", style: WS_POPUP, x: 0, y: 0, width: 10, height: 10, children: [], visible: false, wndProc: 0, userData: 0 });
    const dialog = open("DialogBoxIndirectParamA", owner);
    expect(windows.get(owner)!.style & WS_DISABLED).toBe(WS_DISABLED);
    procedure = (hwnd, message) => {
        if (message === WM_COMMAND) call("DestroyWindow", hwnd);
        return +(message === WM_COMMAND);
    };
    post(dialog, WM_COMMAND, 9);
    await reached("DialogBox returns", () => returned !== undefined && activeDialogs.size === 0);
    expect(returned).toBe(0);
    expect(windows.has(dialog)).toBe(false);
    expect(windows.get(owner)!.style & WS_DISABLED).toBe(0);
});

test("the modal loop ends with the thread that runs it", async () => {
    const dialog = open("DialogBoxIndirectParamA");
    endThreadWindows(windowGuest32, THREAD);
    await until(() => activeDialogs.size === 0, "the loop ends");
    expect(windows.has(dialog)).toBe(false);
    expect(released).toEqual([FRAME]);
    expect(waiting).toEqual([]);
});

test("a modeless dialog gets the default from DispatchMessage and SendMessage", () => {
    const dialog = open("CreateDialogIndirectParamA");
    dispatch(dialog, WM_SYSCOMMAND, SC_MINIMIZE);
    expect(minimized(dialog)).toBe(true);
    call("SendMessageA", dialog, WM_SYSCOMMAND, SC_RESTORE, 0);
    expect(minimized(dialog)).toBe(false);

    system.windowManager.removePostedMessages(() => true);
    call("SendMessageA", dialog, WM_CLOSE, 0, 0);
    expect(windows.has(dialog)).toBe(true);
    expect(system.windowManager.getMessage(THREAD)).toMatchObject({ hwnd: dialog, message: WM_COMMAND, wParam: IDCANCEL });
});

test("a dialog keeps the text that its procedure declines, and its procedure can be replaced", () => {
    // A lower address would be the number of a resource.
    mem = new Uint8Array(0x20000);
    const freed: number[] = [], DEF_DLG_PROC = 0x700000, GWLP_WNDPROC = -4;
    Object.assign(system.process as object, { v86: { mem8: mem }, memory: { alloc: () => 0x11000, free: (address: number) => freed.push(address) } });
    (system.process as { dispatcher: object }).dispatcher = {
        ...(system.process as { dispatcher: object }).dispatcher,
        thunkGenerator: { getExportAddress: (name: string) => name === "user32:defdlgproca" ? DEF_DLG_PROC : undefined },
    };
    const dialog = open("CreateDialogIndirectParamA"), text = 0x10000, buffer = 0x10100, DWLP_DLGPROC = 4;
    mem.set([0x4f, 0x6b], text);
    expect(call("SetWindowTextA", dialog, text)).toBe(1);
    expect(windows.get(dialog)!.title).toBe("Ok");
    expect(call("GetWindowTextA", dialog, buffer, 8)).toBe(2);
    expect([...mem.subarray(buffer, buffer + 3)]).toEqual([0x4f, 0x6b, 0]);
    expect(heard.map(([message]) => message)).toEqual([WM_SETTEXT, WM_GETTEXT]);

    expect(call("SetWindowLongA", dialog, DWLP_DLGPROC, 0x402000)).toBe(DLGPROC);
    expect(windows.get(dialog)!.wndProc).toBe(0x402000);
    // What the program calls when it takes the place of DefDlgProc.
    expect(call("SetWindowLongA", dialog, GWLP_WNDPROC, 0x403000)).toBe(DEF_DLG_PROC);
    expect(call("SetWindowLongA", dialog, DWLP_DLGPROC, 0x404000)).toBe(0x402000);
    expect(call("GetWindowLongA", dialog, GWLP_WNDPROC)).toBe(0x403000);
    expect(call("IsWindowUnicode", dialog)).toBe(0);
    for (const name of ["DialogBoxIndirectParamW", "CreateDialogIndirectParamW"] as const) {
        const wide = open(name);
        expect(call("IsWindowUnicode", wide)).toBe(1);
        freed.length = 0;
        expect(call("SetWindowTextA", wide, text)).toBe(1);
        expect(freed).toEqual([0x11000]);
        expect(call("GetWindowTextA", wide, buffer, 8)).toBe(2);
        expect(freed).toEqual([0x11000, 0x11000]);
        expect(call("DefDlgProcW", wide, WM_GETTEXT, 8, buffer)).toBe(2);
        expect([...mem.subarray(buffer, buffer + 6)]).toEqual([0x4f, 0, 0x6b, 0, 0, 0]);
    }
});

test("a dialog procedure answers through DWLP_MSGRESULT", () => {
    const dialog = open("CreateDialogIndirectParamA");
    let answered: number | undefined = 0;
    procedure = (hwnd, message) => {
        if (message !== WM_QUERYOPEN) return 0;
        if (answered !== undefined) call("SetWindowLongA", hwnd, DWLP_MSGRESULT, answered);
        return 1;
    };
    call("ShowWindow", dialog, 2);
    call("ShowWindow", dialog, 9);
    expect(minimized(dialog)).toBe(true);
    answered = 1;
    call("ShowWindow", dialog, 9);
    expect(minimized(dialog)).toBe(false);
    // The answer to an earlier message does not count.
    answered = undefined;
    call("ShowWindow", dialog, 2);
    call("ShowWindow", dialog, 9);
    expect(minimized(dialog)).toBe(true);
});
