/** MessageBox is a dialog of the program's own windows. The expected numbers were measured on Windows 11 at 96 DPI. */
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { isPointerOverlayFormLive } from "../../src/worker/core/pointer-policy";
import { resetPostedActivations } from "../../src/worker/modules/user32/activation-messages";
import { createDialogExports } from "../../src/worker/modules/user32/dialog";
import { getOverlayCompositePlan, getWindowVisualBounds, isOverlayForm, pruneOverlayForms, resolveMouseTargetHwnd } from "../../src/worker/modules/user32/dialog-overlay";
import { HCBT_ACTIVATE, HCBT_CREATEWND, installHook, resetHooks, WH_CBT } from "../../src/worker/modules/user32/hooks";
import { closeButtonRect, messageBoxes } from "../../src/worker/modules/user32/message-box-frame";
import { createMessageExports } from "../../src/worker/modules/user32/message";
import { activeDialogs, resetDialogPumps } from "../../src/worker/modules/user32/modal-dialog-state";
import { resetDefWindowProcCache } from "../../src/worker/modules/user32/system-classes";
import { clampToCursorClip, controlImageHandles, findChildByControlId, setCursorClipRect, windows } from "../../src/worker/modules/user32/shared-state";
import { createWindowExports } from "../../src/worker/modules/user32/window";
import { installUser32WindowObservers } from "../../src/worker/modules/user32/window-observers";
import { wrapEditText } from "../../src/worker/modules/win32-text";
import { INPUT_BUFFER_SIZE } from "../../src/input/sab-layout";
import { pendingMessageBoxes, resetMessageBoxes, resolveMessageBox } from "../../src/worker/runtime/dialog-bridge";
import { InputManager } from "../../src/worker/runtime/input/input-manager";
import { TimeService } from "../../src/worker/runtime/time";
import { WindowManager } from "../../src/worker/runtime/windowing/window-manager";
import { layoutMessageBox, messageBoxCopy, type MessageBoxMeasure } from "../../src/worker/winapi/user32/message-box";
import { progress, waitOn } from "./helpers/progress-wait";

const WM_CLOSE = 0x10, WM_HELP = 0x53, WM_KEYDOWN = 0x100, WM_COMMAND = 0x111, WM_LBUTTONUP = 0x202;
const WS_POPUP = 0x80000000, WS_CHILD = 0x40000000, WS_VISIBLE = 0x10000000, WS_DISABLED = 0x08000000;
const VK_TAB = 9, VK_RETURN = 13, VK_ESCAPE = 27, VK_SPACE = 32;
const TEXT = 0x10100, CAPTION = 0x10180, HOOK = 0x402000, OWNER_PROCEDURE = 0x401000, STUBS = 0x700000, THREAD = 1;

describe("the layout", () => {
    /** The font of Windows: 13 pixels high. */
    const measured = (width: number, lines = 1): MessageBoxMeasure => ({
        text: () => ({ width, height: lines * 13 }), caption: text => text.length * 6,
        screen: { width: 1920, height: 1080 }, frame: { left: 3, right: 3, top: 26, bottom: 3 },
    });
    const px = (units: number) => Math.round(units * 6 / 4), py = (units: number) => Math.round(units * 13 / 8);
    const place = ({ x, y, cx, cy }: { x: number; y: number; cx: number; cy: number }) => [px(x), py(y), px(cx), py(cy)];

    test("one to four buttons and a short text", () => {
        const width = (type: number) => px(layoutMessageBox("Hi", "Cap", type, measured(12)).template.cx);
        expect([width(0), width(4), width(3), width(0x4003)]).toEqual([117, 200, 284, 366]);
        const { template } = layoutMessageBox("Hi", "Cap", 0x4003, measured(12));
        expect(template.controls.slice(0, 4).map(place)).toEqual([[27, 68, 75, 23], [110, 68, 75, 23], [194, 68, 75, 23], [276, 68, 75, 23]]);
        expect(py(template.cy)).toBe(101);
    });

    test.each([[11, 1, [117, 120], [62, 33, 27, 15]], [22, 2, [117, 120], [62, 26, 27, 28]], [28, 3, [120, 127], [62, 23, 30, 41]], [28, 4, [120, 140], [62, 23, 30, 54]]])(
        "an icon with a text of %i pixels in %i lines", (width, lines, client, text) => {
            const { template, x, y } = layoutMessageBox("a", "Caption", 0x10, measured(width, lines));
            expect([px(template.cx), py(template.cy)]).toEqual(client);
            expect(template.controls.map(({ id }) => id)).toEqual([1, 20, 0xFFFF]);
            expect(place(template.controls[2]!)).toEqual(text);
            expect([x, y]).toEqual([Math.trunc((1920 - client[0]! - 6) / 2) + 3, Math.trunc((1080 - client[1]! - 29) / 2) + 26]);
        });

    test("a long text is cut into lines, and the lower end of a box that is too high is lost", () => {
        let asked = 0;
        const { template, y } = layoutMessageBox("long", "Cap", 0, { ...measured(0), text: (_text, width) => { asked = width; return { width: 369, height: 1300 }; } });
        expect(asked).toBe(369);
        expect(px(template.cx)).toBe(411);
        expect(y).toBe(26);
        const small = layoutMessageBox("long", "Cap", 0, { ...measured(0), text: (_text, width) => ({ width, height: 26 }), screen: { width: 320, height: 240 } });
        expect(px(small.template.cx)).toBeLessThanOrEqual(314 + 1);
    });

    test("the lines of the text", () => {
        const wrap = (text: string, width: number) => wrapEditText(text, width, line => line.length);
        expect(wrap("one two three", 7)).toEqual(["one two", "three"]);
        expect(wrap("abcdefghij kl", 4)).toEqual(["abcd", "efgh", "ij", "kl"]);
        expect(wrap("a\r\nb\n\nc\n", 10)).toEqual(["a", "b", "", "c"]);
        expect(wrap("", 10)).toEqual([""]);
    });
});

let mem: Uint8Array, returned: number | undefined, sent: number[][], hooked: number[][], posted: { type: string }[];
let waiting: { address: number; args: number[]; complete(answer: number): number | null }[];
let onHook: (code: number, hwnd: number, struct: number) => number;
let exports: Record<string, (context: never, mem: Uint8Array, args: number[]) => unknown>;
let names: string[], nextBlock: number, keys: Set<number>, quit: number | undefined, spies: Mock<never>[];
let saved: { process: unknown; windowManager: WindowManager; memory: unknown };

const system = System.getInstance();
const loose = system as unknown as { process: unknown; windowManager: WindowManager };
const start = (name: string, ...args: number[]) => exports[name]!({ esp: 0x800 } as never, mem, args.map(arg => arg >>> 0));

function answer(left = 0): number | undefined {
    let result: number | undefined;
    while (waiting.length > left) {
        const { address, args, complete } = waiting.pop()!;
        let value = 0;
        if (address === HOOK) {
            hooked.push(args);
            value = onHook(args[0]!, args[1]!, args[2]!);
        } else if (address === OWNER_PROCEDURE) {
            sent.push(args);
        } else {
            value = call(names[(address - STUBS) / 16]!, ...args);
        }
        result = complete(value) ?? result;
    }
    return result;
}

function call(name: string, ...args: number[]): number {
    const left = waiting.length, result = start(name, ...args);
    return typeof result === "number" ? result : answer(left) ?? (result as { value: number }).value;
}

const until = waitOn(progress("the loop of the box", () => waiting.length + sent.length));
const step = (what: string, condition: () => boolean) => until(() => { returned = answer() ?? returned; return condition(); }, what);
const write = (address: number, text: string) => mem.set(new TextEncoder().encode(text + "\0"), address);

function open(type: number, owner = 0, text = "Hi", caption = "Cap", name = "MessageBoxA"): number {
    write(TEXT, text);
    write(CAPTION, caption);
    returned = undefined;
    start(name, owner, TEXT, CAPTION, type);
    returned = answer();
    return [...windows.values()].find(each => messageBoxes.has(each) && !each.pendingDestroy)?.handle ?? 0;
}

const post = (hwnd: number, message: number, wParam = 0, lParam = 0) => { system.windowManager.postMessage(hwnd, message, wParam, lParam); };
const key = (vk: number) => post(system.windowManager.getFocusHwnd(), WM_KEYDOWN, vk, 1);
/** With the mouse of the player. */
function click(x: number, y: number): void {
    const mouse = new InputManager(system.windowManager, () => THREAD);
    mouse.setInputBuffer(new SharedArrayBuffer(INPUT_BUFFER_SIZE));
    for (const down of [true, false]) mouse.injectButtonAtScreen(x, y, 0, down);
}
const result = async () => { await step("MessageBox returns", () => returned !== undefined); return returned; };
const disabled = (hwnd: number) => (windows.get(hwnd)!.style & WS_DISABLED) !== 0;

function window(style = WS_POPUP | WS_VISIBLE, parent = 0): number {
    const hwnd = system.windowManager.createWindow("Game", "Game", style, 0, 0, 0, 640, 480, parent, 0, 0, 0, THREAD);
    windows.set(hwnd, { handle: hwnd, title: "Game", style, x: 0, y: 0, width: 640, height: 480, parent: parent || undefined, children: [],
        visible: true, wndProc: OWNER_PROCEDURE, userData: 0 });
    if (parent) windows.get(parent)!.children.push(hwnd);
    return hwnd;
}

/** Draws nothing, and every letter is 6 pixels wide. */
const canvas = new Proxy({} as Record<string, unknown>, {
    get: (target, name: string) => target[name] ?? (name === "measureText"
        ? (text: string) => ({ width: text.length * 6, fontBoundingBoxAscent: 10, fontBoundingBoxDescent: 3, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 3 })
        : () => ({ addColorStop() {} })),
});

beforeEach(() => {
    mem = new Uint8Array(0x18000);
    waiting = [];
    sent = [];
    hooked = [];
    posted = [];
    names = [];
    keys = new Set();
    quit = undefined;
    returned = undefined;
    nextBlock = 0x11000;
    onHook = () => 0;
    saved = { process: loose.process, windowManager: loose.windowManager, memory: (Mem as unknown as { memoryGetter: unknown }).memoryGetter };
    Mem.bind(() => mem);
    loose.windowManager = new WindowManager();
    loose.windowManager.setQuitSource({ pending: () => quit === undefined ? null : { exitCode: quit }, consume: () => { quit = undefined; } });
    const gdi = system.gdiContext;
    spies = [
        spyOn(system.scheduler, "getCurrentThreadId").mockReturnValue(THREAD),
        spyOn(system.scheduler, "postQuit").mockImplementation((_thread, code) => { quit = code; }),
        spyOn(system.inputManager, "getKeyState").mockImplementation(vk => keys.has(vk) ? 0x8000 : 0),
        spyOn(gdi, "createOverlayDC").mockReturnValue(0x77),
        spyOn(gdi, "getDC").mockReturnValue(canvas as never),
        spyOn(gdi, "releaseDC").mockReturnValue(undefined as never),
        spyOn(globalThis, "postMessage").mockImplementation(((message: { type: string }) => { posted.push(message); }) as never),
    ] as never;
    loose.process = {
        v86: { mem8: mem }, getCurrentMemory: () => mem, getModule: () => undefined,
        memory: { alloc: (size: number) => { const block = nextBlock; nextBlock += (size + 15) & ~15; return block; }, free() {} },
        dispatcher: {
            thunkGenerator: {
                getExportAddress(name: string) {
                    const known = Object.keys(exports).find(each => name === `user32:${each.toLowerCase()}`)!;
                    if (!names.includes(known)) names.push(known);
                    return STUBS + names.indexOf(known) * 16;
                },
            },
            callbackManager: {
                saveSuspendedThunkContext: () => 7,
                abandonSuspendedFrame: () => true,
                getStubPoolRange: () => ({ base: 0xf0000000, end: 0xf0001000 }),
                invokeCallback(address: number, args: number[], _bytes: number, complete: (value: number) => number | null) {
                    waiting.push({ address, args, complete });
                    return { callbackId: 1 };
                },
            },
        },
    };
    exports = { ...createMessageExports(), ...createDialogExports(), ...createWindowExports() } as never;
});

afterEach(() => {
    resetDialogPumps();
    resetDefWindowProcCache();
    resetPostedActivations();
    resetHooks();
    windows.clear();
    for (const spy of spies) spy.mockRestore();
    Mem.bind(saved.memory as () => Uint8Array);
    Object.assign(loose, { process: saved.process, windowManager: saved.windowManager });
});

describe("the window", () => {
    test("has the class, the style and the controls of Windows", () => {
        const box = windows.get(open(0x34, 0, "Restart?", "Game"))!, id = (n: number) => findChildByControlId(box.handle, n)!;
        expect([box.nativeClassName, box.title, box.style >>> 0, box.exStyle! >>> 0]).toEqual(["#32770", "Game", 0x94C801C5, 0x10101]);
        expect(box.children.map(child => windows.get(child)!.controlId)).toEqual([6, 7, 20, 0xFFFF]);
        expect([id(6).title, id(7).title, id(0xFFFF).title]).toEqual(["&Yes", "&No", "Restart?"]);
        expect([id(6).style >>> 0, id(7).style >>> 0, id(0xFFFF).style >>> 0]).toEqual([0x50030001, 0x50010000, 0x50022080]);
        expect([id(20).width, id(20).height, controlImageHandles.has(id(20).handle)]).toEqual([32, 32, true]);
        expect(system.windowManager.getFocusHwnd()).toBe(id(6).handle);
        expect(call("FindWindowA", 0, CAPTION)).toBe(box.handle);
    });

    test("NULL gives the caption Error and an empty text", async () => {
        start("MessageBoxW", 0, 0, 0, 0);
        answer();
        const box = [...windows.values()].find(each => messageBoxes.has(each))!;
        expect([box.title, findChildByControlId(box.handle, 0xFFFF)!.title]).toEqual(["Error", ""]);
    });

    test("the only button of MB_OK is Cancel for everybody else", async () => {
        const box = open(0);
        expect(findChildByControlId(box, 1)).toBeUndefined();
        post(box, WM_COMMAND, 1);
        post(box, WM_COMMAND, 2);
        expect(await result()).toBe(1);
        expect([windows.has(box), activeDialogs.size]).toEqual([false, 0]);
    });
});

describe("the answer", () => {
    /** What Escape and the close button do, and the result of Enter with the second button as the default. */
    test.each([[0, 1, 1], [1, 2, 2], [2, 0, 4], [3, 2, 7], [4, 0, 7], [5, 2, 2], [6, 2, 10]])("type %i: closing gives %i, Enter gives %i", async (type, closed, entered) => {
        const box = open(type | 0x100);
        for (const close of [() => key(VK_ESCAPE), () => post(box, WM_CLOSE)]) {
            if (closed !== 0) continue;
            close();
            post(box, WM_COMMAND, 77);
            await step("the messages are handled", () => system.windowManager.getMessage(THREAD) === null);
            expect(windows.has(box)).toBe(true);
        }
        if (closed !== 0) {
            key(VK_ESCAPE);
            expect(await result()).toBe(closed);
            open(type | 0x100);
        }
        key(VK_RETURN);
        expect(await result()).toBe(entered);
    });

    test("the focus says what Enter presses, and Space and a letter press a button", async () => {
        const box = open(3);
        key(VK_TAB);
        await step("the second button has the focus", () => system.windowManager.getFocusHwnd() === findChildByControlId(box, 7)!.handle);
        expect([findChildByControlId(box, 6)!.style & 0xF, findChildByControlId(box, 7)!.style & 0xF]).toEqual([0, 1]);
        key(VK_RETURN);
        expect(await result()).toBe(7);
        open(3);
        key(0x4E);
        expect(await result()).toBe(7);
        open(3);
        key(VK_SPACE);
        post(system.windowManager.getFocusHwnd(), 0x101, VK_SPACE);
        expect(await result()).toBe(6);
    });

    test("the close button of the title bar", async () => {
        const box = windows.get(open(1))!, { x, y } = closeButtonRect(box);
        expect(resolveMouseTargetHwnd(x + 4, y + 4)).toBe(box.handle);
        click(x + 4, y + 4);
        expect(await result()).toBe(2);
    });

    test("a click beside the box does not press the button that has the focus", async () => {
        const box = windows.get(open(4))!, yes = system.windowManager.getFocusHwnd(), no = findChildByControlId(box.handle, 7)!;
        expect(yes).toBe(findChildByControlId(box.handle, 6)!.handle);
        for (const [x, y] of [[2, 2], [box.x + 5, 2], [2, box.y + 5], [box.x + box.width + 50, box.y + box.height + 50]]) click(x!, y!);
        click(box.x + no.x + 3, box.y + no.y + 3);
        expect(await result()).toBe(7);
    });

    test("ClipCursor of the game does not keep the pointer away from it", async () => {
        setCursorClipRect({ left: 0, top: 0, right: 10, bottom: 10 });
        open(0);
        expect(clampToCursorClip(300, 200)).toEqual({ x: 300, y: 200 });
        key(VK_RETURN);
        await result();
        expect(clampToCursorClip(300, 200)).toEqual({ x: 9, y: 9 });
        setCursorClipRect(null);
    });

    test("WM_QUIT gives the default button and stays in the queue", async () => {
        open(0x103);
        quit = 42;
        expect(await result()).toBe(7);
        expect(quit).toBe(42);
    });

    test("MessageBoxTimeout", async () => {
        write(TEXT, "Hi");
        let now = 5000;
        spies.push(spyOn(TimeService.getInstance(), "nowMs").mockImplementation(() => now) as never);
        for (const [type, expected] of [[4, 32000], [0, 1]] as const) {
            returned = undefined;
            start("MessageBoxTimeoutA", 0, TEXT, 0, type, 0, 20);
            answer();
            now += 20;
            expect(await result()).toBe(expected);
        }
    });

    test("the page and the harness press a button", async () => {
        open(4, 0, "Again?", "Game");
        const [{ id, ...box }] = pendingMessageBoxes() as [ReturnType<typeof pendingMessageBoxes>[0]];
        expect(box).toMatchObject({ text: "Again?", caption: "Game", uType: 4 });
        expect(posted).toContainEqual({ type: "message_box_shown", id, text: "Again?", caption: "Game", uType: 4 } as never);
        resolveMessageBox(id, 7);
        expect(await result()).toBe(7);
        expect(pendingMessageBoxes()).toEqual([]);
        expect(posted).toContainEqual({ type: "message_box_closed", id } as never);

        open(4);
        resolveMessageBox(pendingMessageBoxes()[0]!.id, 1);
        expect(await result()).toBe(6);
    });

    test.each([[7, 0, 1438], [0, 0x9999, 1400]])("type %i with the owner %i fails", (type, owner, error) => {
        const failed = spyOn(system.scheduler, "setLastError");
        expect(call("MessageBoxA", owner, 0, 0, type)).toBe(0);
        expect(failed).toHaveBeenLastCalledWith(error);
        failed.mockRestore();
        expect(windows.size).toBe(0);
    });
});

describe("it is not on the screen any more", () => {
    /** The loop of the box waits for code of the program then, and does not go on. */
    test.each([["its thread", () => system.windowManager.threadEnded(THREAD)], ["the program", resetMessageBoxes]])("when %s ends", async (_name, end) => {
        installUser32WindowObservers(loose.windowManager);
        const game = window(), box = open(4);
        const [{ id }] = pendingMessageBoxes() as [{ id: number }];
        post(game, 0x400);
        await until(() => waiting.some(({ address }) => address === OWNER_PROCEDURE), "code of the program runs");
        end();
        pruneOverlayForms();
        expect([windows.has(box), findChildByControlId(box, 6), isPointerOverlayFormLive()]).toEqual([false, undefined, false]);
        expect(pendingMessageBoxes()).toEqual([]);
        expect(posted.at(-1)).toEqual({ type: "message_box_closed", id } as never);
    });
});

describe("other windows", () => {
    test("the root of the owner waits, and is active again afterwards", async () => {
        const game = window(), child = window(WS_CHILD | WS_VISIBLE, game);
        system.windowManager.setActiveWindow(game);
        const box = open(0, child);
        expect([disabled(game), windows.get(box)!.parent, system.windowManager.getActiveHwnd()]).toEqual([true, game, box]);
        key(VK_RETURN);
        await result();
        expect([disabled(game), system.windowManager.getActiveHwnd()]).toEqual([false, game]);
    });

    test("MB_TASKMODAL without an owner stops all windows of the thread", async () => {
        const games = [window(), window(WS_POPUP)], waits = window(WS_POPUP | WS_DISABLED);
        open(0x2000);
        expect(games.map(disabled)).toEqual([true, true]);
        key(VK_RETURN);
        await result();
        expect([...games, waits].map(disabled)).toEqual([false, false, true]);
        open(0);
        expect(games.map(disabled)).toEqual([false, false]);
    });

    test("its loop serves the other windows of the thread", async () => {
        const game = window();
        open(0);
        post(game, 0x400, 5);
        await step("the message arrives", () => sent.some(([hwnd, message]) => hwnd === game && message === 0x400));
        expect(returned).toBeUndefined();
    });

    test("Help tells the owner", async () => {
        const game = window(), box = open(0x4000, game);
        post(box, WM_COMMAND, 9);
        await step("WM_HELP arrives", () => sent.some(([hwnd, message]) => hwnd === game && message === WM_HELP));
        expect(windows.has(box)).toBe(true);
    });
});

describe("a WH_CBT hook", () => {
    const u32 = (address: number) => new DataView(mem.buffer).getUint32(address, true);

    test("sees the box before it is there and when it becomes active", () => {
        installHook(WH_CBT, HOOK, 0, THREAD);
        const seen: unknown[] = [];
        onHook = (code, hwnd, struct) => {
            const box = windows.get(hwnd)!;
            if (code === HCBT_CREATEWND) {
                const create = u32(struct), at = u32(create + 40);
                seen.push([new TextDecoder().decode(mem.subarray(at, at + 6)), u32(create + 32), u32(create + 20) - box.width]);
            }
            if (code === HCBT_ACTIVATE) {
                seen.push([box.visible, box.children.length]);
                call("SetWindowPos", hwnd, 0, 5, 7, 0, 0, 0x15);
            }
            return 0;
        };
        const box = windows.get(open(0))!, bounds = getWindowVisualBounds(box.handle)!;
        expect(hooked.map(([code]) => code)).toEqual([HCBT_CREATEWND, HCBT_ACTIVATE]);
        expect(seen).toEqual([["#32770", 0x84C801C5, bounds.w - box.width], [false, 2]]);
        expect([bounds.x, bounds.y, box.visible]).toEqual([5, 7, true]);
    });

    test("can refuse it", () => {
        installHook(WH_CBT, HOOK, 0, THREAD);
        onHook = () => 1;
        const game = window();
        open(0, game);
        expect([returned, windows.size, disabled(game), pendingMessageBoxes().length]).toEqual([0, 1, false, 0]);
    });

    test("of another thread hears nothing", () => {
        installHook(WH_CBT, HOOK, 0, THREAD + 1);
        open(0);
        expect(hooked).toEqual([]);
    });
});

test("the box is above the picture of a game that has the screen", async () => {
    const game = window(), box = open(0, game);
    const exclusive = { presentsExclusiveFullscreen: true, kind: "d3d9" };
    expect(isOverlayForm(box)).toBe(true);
    const plan = getOverlayCompositePlan(exclusive as never);
    expect(plan.mode === "full" || (plan.mode === "rects" && plan.rects.length === 1)).toBe(true);
    key(VK_RETURN);
    await result();
    expect(isOverlayForm(box)).toBe(false);
});

test("what Ctrl+C copies", () => {
    const line = "-".repeat(27) + "\r\n";
    expect(messageBoxCopy("Cap", "a\nb", 3)).toBe(`${line}Cap\r\n${line}a\r\nb\r\n${line}Yes   No   Cancel   \r\n${line}`);
});
