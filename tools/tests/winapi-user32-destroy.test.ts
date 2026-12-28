/** The end of a window on both ABIs: DestroyWindow, WM_CLOSE and the end of its thread (src/worker/winapi/user32/destroy.ts). */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { hypercallDataManager } from "../../src/worker/core/cpu/hypercall-data";
import { System } from "../../src/worker/core/system";
import { windows as windowTable } from "../../src/worker/modules/user32/shared-state";
import { guestRigs, type GuestRig, type Procedure, type WindowOptions } from "./helpers/both-abis";

const WS_POPUP = 0x80000000, WS_CHILD = 0x40000000, WS_VISIBLE = 0x10000000, WS_EX_NOPARENTNOTIFY = 4;
const SHOWN = (WS_POPUP | WS_VISIBLE) >>> 0;
const SW_SHOWMINIMIZED = 2;
const WM_DESTROY = 2, WM_PAINT = 0xf, WM_CLOSE = 0x10, WM_WINDOWPOSCHANGING = 0x46, WM_PARENTNOTIFY = 0x210;
const NAMES: Record<number, string> = {
    0x02: "DESTROY", 0x06: "ACTIVATE", 0x07: "SETFOCUS", 0x08: "KILLFOCUS", 0x18: "SHOWWINDOW", 0x1c: "ACTIVATEAPP",
    0x46: "CHANGING", 0x47: "CHANGED", 0x82: "NCDESTROY", 0x86: "NCACTIVATE", 0x210: "PARENTNOTIFY",
};
const ERROR_ACCESS_DENIED = 5, ERROR_INVALID_WINDOW_HANDLE = 1400, NOBODY = 0x7ffffff0;

describe("the end of USER32 windows on both ABIs", () => {
    for (const [abi, create] of guestRigs()) describe(abi, () => {
        let rig: GuestRig, heard: [name: string, message: string][];

        /** A window whose messages of NAMES end up in `heard`. */
        function window(name: string, options: WindowOptions = {}, react?: Procedure): number {
            return rig.window({
                ...options,
                procedure: message => {
                    if (NAMES[message.message]) heard.push([name, NAMES[message.message]!]);
                    // There is no canvas to paint on.
                    return react?.(message) ?? (message.message === WM_PAINT ? 0 : undefined);
                },
            });
        }
        const destroy = (hwnd: number) => rig.call("DestroyWindow", hwnd);
        const exists = (hwnd: number) => rig.call("IsWindow", hwnd) === 1;
        const ends = () => heard.filter(([, message]) => message === "DESTROY" || message === "NCDESTROY");
        /** Another thread that owns `hwnds` from now on. */
        async function ownedByAnother(...hwnds: number[]): Promise<number> {
            const { id } = await rig.peer("GetActiveWindow");
            for (const hwnd of hwnds) rig.windows.getWindow(hwnd)!.creatorThreadId = id;
            return id;
        }
        /** The posted messages reach their procedures. */
        function pump(): void {
            const message = rig.data(64);
            while (rig.call("PeekMessageA", message, 0, 0, 0, 1)) rig.call("DispatchMessageA", message);
        }
        function start(): void {
            rig = create();
            heard = [];
        }
        afterEach(() => { for (const { hwnd } of rig.windows.getAllWindows()) rig.windows.destroyWindow(hwnd); });

        test("a window disappears and gives the activation away before it hears of its end", () => {
            start();
            const below = window("below", { style: SHOWN });
            const top: number = window("top", { style: SHOWN }, ({ message }) => {
                if (message === WM_DESTROY) expect([rig.call("IsWindowVisible", top), rig.call("GetActiveWindow"), rig.call("GetFocus")]).toEqual([0, below, below]);
            });
            expect(rig.call("GetActiveWindow")).toBe(top);
            heard = [];
            expect(destroy(top)).toBe(1);
            expect(heard).toEqual([
                ["top", "CHANGING"], ["top", "CHANGED"], ["top", "NCACTIVATE"], ["top", "ACTIVATE"], ["below", "NCACTIVATE"], ["below", "ACTIVATE"],
                ["top", "KILLFOCUS"], ["below", "SETFOCUS"], ["top", "DESTROY"], ["top", "NCDESTROY"],
            ]);
            expect(exists(top)).toBe(false);
            expect(rig.call("GetForegroundWindow")).toBe(below);
        });

        test("the parent hears WM_DESTROY first and WM_NCDESTROY last, and every window exists until its own", () => {
            start();
            const seen: unknown[][] = [];
            const see = (name: string): Procedure => ({ message }) => {
                if (NAMES[message]?.endsWith("DESTROY")) seen.push([name, NAMES[message], ...[top, child, inner, button].map(exists)]);
            };
            const top: number = window("top", {}, see("top")), child: number = window("child", { style: WS_CHILD, parent: top }, see("child"));
            const inner = rig.window({ style: WS_CHILD, parent: child }), button = rig.window({ style: WS_CHILD, parent: top });
            heard = [];
            expect(destroy(top)).toBe(1);
            expect(seen).toEqual([
                ["top", "DESTROY", true, true, true, true], ["child", "DESTROY", true, true, true, true],
                ["child", "NCDESTROY", true, true, false, true], ["top", "NCDESTROY", true, false, false, false],
            ]);
            expect(heard).toHaveLength(4);
            expect([top, child, inner, button].filter(exists)).toEqual([]);
        });

        test("a second DestroyWindow from inside the first does nothing", () => {
            start();
            const answers: number[] = [];
            const again: Procedure = ({ hwnd, message }) => { if (message === WM_DESTROY) answers.push(destroy(hwnd), destroy(top)); };
            const top: number = window("top", {}, again);
            window("child", { style: WS_CHILD, parent: top }, again);
            expect(destroy(top)).toBe(1);
            expect(answers).toEqual([1, 1, 1, 1]);
            expect(ends()).toEqual([["top", "DESTROY"], ["child", "DESTROY"], ["child", "NCDESTROY"], ["top", "NCDESTROY"]]);
        });

        test("a handler that destroys the window while it is being hidden ends the call", () => {
            start();
            let armed = false;
            const hwnd: number = window("a", { style: SHOWN }, ({ message }) => { if (message === WM_WINDOWPOSCHANGING && armed) { armed = false; destroy(hwnd); } });
            armed = true;
            expect(destroy(hwnd)).toBe(1);
            expect(ends()).toEqual([["a", "DESTROY"], ["a", "NCDESTROY"]]);
        });

        test("a child tells its parent, unless it was made not to", () => {
            start();
            const told: number[][] = [];
            const parent = window("parent", {}, ({ message, wParam, lParam }) => { if (message === WM_PARENTNOTIFY) told.push([wParam, lParam]); });
            const child = window("child", { style: WS_CHILD, parent, id: 0x1234 });
            const quiet = window("quiet", { style: WS_CHILD, parent, exStyle: WS_EX_NOPARENTNOTIFY });
            told.length = 0;
            heard = [];
            expect(destroy(child)).toBe(1);
            expect(told).toEqual([[0x12340000 | WM_DESTROY, child]]);
            expect(heard[0]).toEqual(["parent", "PARENTNOTIFY"]);
            expect(destroy(quiet)).toBe(1);
            expect(told).toHaveLength(1);
            expect(windowTable.get(parent)!.children).toEqual([]);
        });

        test("the popups of a window go before it, those of another thread stay without an owner", async () => {
            start();
            const owner = window("owner"), popup = window("popup", { parent: owner }), foreign = window("foreign", { parent: owner });
            window("inner", { parent: popup });
            await ownedByAnother(foreign);
            heard = [];
            expect(destroy(owner)).toBe(1);
            expect(heard).toEqual([
                ["inner", "DESTROY"], ["inner", "NCDESTROY"], ["popup", "DESTROY"], ["popup", "NCDESTROY"], ["owner", "DESTROY"], ["owner", "NCDESTROY"],
            ]);
            expect(exists(foreign)).toBe(true);
            expect([windowTable.get(foreign)!.parent, rig.windows.getWindow(foreign)!.parent]).toEqual([undefined, 0]);
        });

        test("a popup that was made for a child belongs to the top-level window", () => {
            start();
            const top = window("top"), popups: number[][] = [];
            const child: number = window("child", { style: WS_CHILD, parent: top }, ({ message }) => { if (message === WM_DESTROY) popups.push([...windowTable.get(child)!.children]); });
            const popup = window("popup", { parent: child });
            heard = [];
            destroy(child);
            expect(ends()).toEqual([["child", "DESTROY"], ["child", "NCDESTROY"]]);
            expect(popups).toEqual([[]]);
            expect(windowTable.get(popup)!.parent).toBe(top);
            expect(windowTable.get(top)!.children).toEqual([popup]);
            const other = window("other", { style: WS_CHILD, parent: top });
            window("late", { parent: other });
            heard = [];
            destroy(top);
            expect(ends()).toEqual([["popup", "DESTROY"], ["popup", "NCDESTROY"], ["late", "DESTROY"], ["late", "NCDESTROY"],
                ["top", "DESTROY"], ["other", "DESTROY"], ["other", "NCDESTROY"], ["top", "NCDESTROY"]]);
        });

        test("only a window of the calling thread can be destroyed", async () => {
            start();
            expect(destroy(NOBODY)).toBe(0);
            expect(rig.lastError()).toBe(ERROR_INVALID_WINDOW_HANDLE);
            const foreign = window("foreign");
            await ownedByAnother(foreign);
            heard = [];
            expect(destroy(foreign)).toBe(0);
            expect(rig.lastError()).toBe(ERROR_ACCESS_DENIED);
            expect(exists(foreign)).toBe(true);
            expect(heard).toEqual([]);
        });

        test("DefWindowProc destroys the window on WM_CLOSE, from inside DispatchMessage too", () => {
            start();
            const a = window("a"), b = window("b");
            heard = [];
            expect(rig.call("DefWindowProcA", a, WM_CLOSE, 0, 0)).toBe(0);
            expect(exists(a)).toBe(false);
            rig.call("PostMessageA", b, WM_CLOSE, 0, 0);
            pump();
            expect(exists(b)).toBe(false);
            expect(ends()).toEqual([["a", "DESTROY"], ["a", "NCDESTROY"], ["b", "DESTROY"], ["b", "NCDESTROY"]]);
        });

        test("a minimized active window gives the activation away too", () => {
            start();
            const below = window("below", { style: SHOWN }), top = window("top", { style: SHOWN });
            rig.call("ShowWindow", top, SW_SHOWMINIMIZED);
            expect(rig.call("GetActiveWindow")).toBe(top);
            destroy(top);
            expect(rig.call("GetActiveWindow")).toBe(below);
            expect(rig.call("GetFocus")).toBe(below);
        });

        for (const state of ["active", "minimized"]) test(`a finished thread takes its ${state} window along, and the next one becomes active`, async () => {
            start();
            const mine = window("mine", { style: SHOWN });
            const its = window("its", { style: SHOWN }), child = window("child", { style: WS_CHILD | WS_VISIBLE, parent: its }), popup = window("popup", { parent: its });
            if (state === "minimized") rig.call("ShowWindow", its, SW_SHOWMINIMIZED);
            expect(rig.call("GetActiveWindow")).toBe(its);
            pump();
            const thread = await ownedByAnother(its, child);
            heard = [];

            const posted = spyOn(rig.windows, "postMessage");
            rig.endThread(thread);
            expect(new Set(posted.mock.calls.map(([hwnd]) => hwnd))).toEqual(new Set([mine]));
            posted.mockRestore();
            expect([its, child].filter(exists)).toEqual([]);
            expect(windowTable.has(child)).toBe(false);
            expect(heard).toEqual([]);
            expect([rig.call("GetActiveWindow"), rig.call("GetForegroundWindow"), rig.call("GetFocus")]).toEqual([mine, mine, mine]);
            // The new one hears of it from its queue.
            pump();
            expect(heard).toEqual([["mine", "NCACTIVATE"], ["mine", "ACTIVATE"], ["mine", "SETFOCUS"]]);
            expect(exists(popup)).toBe(true);
            expect([windowTable.get(popup)!.parent, rig.windows.getWindow(popup)!.parent]).toEqual([undefined, 0]);
        });

        test("a hidden active window of a finished thread gives the activation to its owner", async () => {
            start();
            const owner = window("owner", { style: SHOWN });
            window("above", { style: SHOWN });
            const its = window("its", { parent: owner });
            rig.call("SetActiveWindow", its);
            expect([rig.call("GetActiveWindow"), rig.call("IsWindowVisible", its)]).toEqual([its, 0]);
            rig.endThread(await ownedByAnother(its));
            expect(rig.call("GetActiveWindow")).toBe(owner);
        });

        // An AMD64 program presents all of its pixels itself.
        if (abi === "i386") test("what a window of a finished thread has covered is painted again", async () => {
            start();
            let paints = 0;
            const parent = window("parent", { style: SHOWN }, ({ message }) => { if (message === WM_PAINT) paints++; return undefined; });
            const its = window("its", { style: WS_CHILD | WS_VISIBLE, parent });
            pump();
            paints = 0;
            rig.endThread(await ownedByAnother(its));
            pump();
            expect(paints).toBe(1);
        });

        test("nothing is active after the only thread with a window has finished", async () => {
            start();
            const its = window("its", { style: SHOWN });
            rig.endThread(await ownedByAnother(its));
            expect([rig.call("GetActiveWindow"), rig.call("GetForegroundWindow"), rig.call("GetFocus")]).toEqual([0, 0, 0]);
        });

        test("the threads of the scheduler do so when they end", async () => {
            start();
            const name = rig.data([...new TextEncoder().encode("Static"), 0]);
            const peer = await rig.peer("CreateWindowExA", 0, name, 0, SHOWN, 0, 0, 10, 10, 0, 0, 0, 0), hwnd = (await peer.result())!;
            expect(hwnd).not.toBe(0);
            // An i386 peer stays after its call.
            if (abi === "i386") {
                expect(exists(hwnd)).toBe(true);
                rig.endThread(peer.id);
            }
            expect(exists(hwnd)).toBe(false);
        });
    });

    test("System hands the end of an i386 thread on, but not at the end of the process", () => {
        const ended: number[] = [], manager = hypercallDataManager as unknown as { nonqueuedMessageProbe: unknown }, probe = manager.nonqueuedMessageProbe;
        const scheduler = { initialize() {} } as { initialize(): void; onThreadTerminated?(tid: number): void };
        const system = Object.assign(Object.create(System.prototype), {
            scheduler, videoRouting: { reset() {} }, windowManager: { threadEnded: (tid: number) => { ended.push(tid); } }, isExiting: false,
        });
        try {
            system.initialize({ dispatcher: { discardSehContextsFor() {} }, getModule: () => undefined });
            scheduler.onThreadTerminated!(7);
            system.isExiting = true;
            scheduler.onThreadTerminated!(8);
        } finally { manager.nonqueuedMessageProbe = probe; }
        expect(ended).toEqual([7]);
    });
});
