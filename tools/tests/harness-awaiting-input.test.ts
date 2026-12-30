import { describe, expect, test } from "bun:test";
import { MessageQueue } from "../../src/worker/runtime/windowing/message-queue";
import { assessAwaitingInput, type AwaitingInputThread, type AwaitingInputWindow } from "../../src/worker/harness/awaiting-input";

const WS_CHILD = 0x40000000;
const WS_VISIBLE = 0x10000000;
const WS_DISABLED = 0x08000000;
const BS_GROUPBOX = 0x7;

function win(title: string, opts: Partial<AwaitingInputWindow> & { child?: boolean } = {}): AwaitingInputWindow {
    return {
        title,
        style: (opts.style ?? WS_VISIBLE) | (opts.child === false ? 0 : WS_CHILD),
        visible: opts.visible ?? true,
        children: opts.children ?? [],
        systemControlClass: opts.systemControlClass,
    };
}

/** A launcher dialog: Play/Options/Quit, an enabled and a disabled combo, a label, a group box. */
function launcher(dialogOverrides: Partial<AwaitingInputWindow> = {}): Map<number, AwaitingInputWindow> {
    return new Map<number, AwaitingInputWindow>([
        [0x10002, win("Launcher", { child: false, children: [0x10003, 0x10004, 0x10005, 0x10006, 0x10007, 0x10008, 0x10009, 0x1000a], ...dialogOverrides })],
        [0x10003, win("&Play", { systemControlClass: "Button" })],
        [0x10004, win("&Options...", { systemControlClass: "Button" })],
        [0x10005, win("&Quit", { systemControlClass: "Button" })],
        [0x10006, win("", { systemControlClass: "ComboBox" })],
        [0x10007, win("", { systemControlClass: "ComboBox", style: WS_VISIBLE | WS_DISABLED })],
        [0x10008, win("Click Play to start", { systemControlClass: "Static" })],
        [0x10009, win("Video Settings", { systemControlClass: "Button", style: WS_VISIBLE | BS_GROUPBOX })],
        [0x1000a, win("D3D T&L", { systemControlClass: "ComboBox" })],
    ]);
}

const guiParked: AwaitingInputThread[] = [{ id: 1, stateName: "WAITING", waitReasonName: "ASYNC_THUNK" }];

describe("assessAwaitingInput", () => {
    test("a UI thread in GetMessage in front of a launcher dialog is awaiting input", () => {
        const v = assessAwaitingInput(guiParked, [1], launcher());
        expect(v).not.toBeNull();
        expect(v!.messageWaiters).toEqual([1]);
        expect(v!.runnable).toEqual([]);
        expect(v!.windows).toEqual([
            { hwnd: "0x10002", title: "Launcher", controls: ["Play", "Options...", "Quit", "(ComboBox)", "D3D T&L"] },
        ]);
    });

    test("WaitMessage/MsgWait waiters (scheduler MESSAGE wait) count too", () => {
        const v = assessAwaitingInput([{ id: 3, stateName: "WAITING", waitReasonName: "MESSAGE" }], [], launcher());
        expect(v?.messageWaiters).toEqual([3]);
    });

    test("a thread blocked on a kernel object is not a dialog waiting for the user", () => {
        const blocked: AwaitingInputThread[] = [{ id: 1, stateName: "WAITING", waitReasonName: "SINGLE_OBJECT" }];
        expect(assessAwaitingInput(blocked, [], launcher())).toBeNull();
    });

    test("a queue waiter with nothing to press (bare game window) is not reported", () => {
        const game = new Map([[0x10002, win("Game", { child: false })]]);
        expect(assessAwaitingInput(guiParked, [1], game)).toBeNull();
    });

    test("hidden or disabled top-level windows offer nothing to press", () => {
        expect(assessAwaitingInput(guiParked, [1], launcher({ visible: false }))).toBeNull();
        expect(assessAwaitingInput(guiParked, [1], launcher({ style: WS_VISIBLE | WS_DISABLED }))).toBeNull();
    });

    test("a waiter id that names no thread is ignored", () => {
        expect(assessAwaitingInput(guiParked, [0], launcher())).toBeNull();
    });

    test("a file dialog waits for the user without a window and a queue", () => {
        const v = assessAwaitingInput(guiParked, [], launcher(), ["Load game"]);
        expect(v).toMatchObject({ messageWaiters: [], windows: [], fileDialogs: ["Load game"] });
        expect(v!.note).toContain("chooseFile");
        expect(assessAwaitingInput(guiParked, [1], launcher(), ["Load game"])).toMatchObject({ windows: [{ title: "Launcher" }], fileDialogs: ["Load game"] });
    });

    test("threads still able to run are surfaced next to the verdict", () => {
        const threads: AwaitingInputThread[] = [
            ...guiParked,
            { id: 2, stateName: "READY", waitReasonName: null },
            { id: 4, stateName: "WAITING", waitReasonName: "SLEEP" },
        ];
        expect(assessAwaitingInput(threads, [1], launcher())?.runnable).toEqual([2]);
    });
});

describe("MessageQueue.waiterThreadIds", () => {
    test("names the thread parked in waitForMessage and forgets it once delivered", async () => {
        const q = new MessageQueue();
        expect(q.waiterThreadIds()).toEqual([]);
        const pending = q.waitForMessage(7);
        expect(q.waiterThreadIds()).toEqual([7]);
        q.enqueue(0x10, 0x0400, 0, 0, 0, 0, 7);
        expect((await pending).message).toBe(0x0400);
        expect(q.waiterThreadIds()).toEqual([]);
    });
});
