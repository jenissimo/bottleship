/** The active window, the focus and the capture on both ABIs, with window procedures of the program (src/worker/winapi/user32/activation.ts). */
import { afterEach, describe, expect, test } from "bun:test";
import { guestRigs, type GuestRig, type Procedure, type WindowOptions } from "./helpers/both-abis";

const WS_POPUP = 0x80000000, WS_CHILD = 0x40000000, WS_MINIMIZE = 0x20000000, WS_VISIBLE = 0x10000000, WS_DISABLED = 0x08000000;
const NAMES: Record<number, string> = {
    0x06: "ACTIVATE", 0x07: "SETFOCUS", 0x08: "KILLFOCUS", 0x1c: "ACTIVATEAPP", 0x86: "NCACTIVATE", 0x215: "CAPTURECHANGED",
};
const NOBODY = 0x7ffffff0;

describe("USER32 activation on both ABIs", () => {
    for (const [abi, create] of guestRigs()) describe(abi, () => {
        let rig: GuestRig, heard: unknown[][], open: number[];

        /** A window whose messages of NAMES end up in `heard` as [name, message, wParam, lParam]. */
        function window(name: string, options: WindowOptions = {}, react?: Procedure): number {
            const hwnd = rig.window({
                ...options,
                procedure: message => {
                    const known = NAMES[message.message];
                    if (known) heard.push([name, known, message.wParam, message.lParam]);
                    return react?.(message);
                },
            });
            open.push(hwnd);
            return hwnd;
        }
        function start(): void {
            rig = create();
            heard = [];
            open = [];
        }
        afterEach(() => { for (const hwnd of open.reverse()) if (rig.windows.getWindow(hwnd)) rig.closeWindow(hwnd); });

        test("the outgoing window hears first, the application only at the start and the end, and the focus moves last", () => {
            start();
            const a = window("a"), b = window("b");
            window("hidden");
            expect(rig.call("SetActiveWindow", a)).toBe(0);
            expect(heard.slice(0, 3).sort()).toEqual([["a", "ACTIVATEAPP", 1, 0], ["b", "ACTIVATEAPP", 1, 0], ["hidden", "ACTIVATEAPP", 1, 0]]);
            expect(heard.slice(3)).toEqual([["a", "NCACTIVATE", 1, 0], ["a", "ACTIVATE", 1, 0], ["a", "SETFOCUS", 0, 0]]);
            heard = [];
            expect(rig.call("SetActiveWindow", b)).toBe(a);
            expect(heard).toEqual([
                ["a", "NCACTIVATE", 0, b], ["a", "ACTIVATE", 0, b],
                ["b", "NCACTIVATE", 1, a], ["b", "ACTIVATE", 1, a],
                ["a", "KILLFOCUS", b, 0], ["b", "SETFOCUS", a, 0],
            ]);
            heard = [];
            expect(rig.call("SetActiveWindow", b)).toBe(b);
            expect(heard).toEqual([]);
            expect(rig.call("SetActiveWindow", 0)).toBe(b);
            expect(heard.slice(0, 2)).toEqual([["b", "NCACTIVATE", 0, 0], ["b", "ACTIVATE", 0, 0]]);
            expect(heard.slice(2, 5).sort()).toEqual([["a", "ACTIVATEAPP", 0, 0], ["b", "ACTIVATEAPP", 0, 0], ["hidden", "ACTIVATEAPP", 0, 0]]);
            expect(heard.slice(5)).toEqual([["b", "KILLFOCUS", 0, 0]]);
            expect(rig.call("GetActiveWindow")).toBe(0);
            expect(rig.call("GetFocus")).toBe(0);
        });

        test("each window sees the active window that Windows shows it", () => {
            start();
            const seen: unknown[][] = [];
            const see = (name: string): Procedure => ({ message }) => {
                if (NAMES[message]) seen.push([name, NAMES[message], rig.call("GetActiveWindow"), rig.call("GetFocus")]);
            };
            const a = window("a", {}, see("a")), b = window("b", {}, see("b"));
            rig.call("SetActiveWindow", a);
            seen.length = 0;
            rig.call("SetForegroundWindow", b);
            expect(seen).toEqual([
                ["a", "NCACTIVATE", a, a], ["a", "ACTIVATE", a, a], ["b", "NCACTIVATE", b, a], ["b", "ACTIVATE", b, a],
                ["a", "KILLFOCUS", b, b], ["b", "SETFOCUS", b, b],
            ]);
        });

        test("a handler that activates another window ends the change", () => {
            start();
            let other = 0;
            const a = window("a", {}, ({ message, wParam }) => { if (message === 0x86 && wParam === 1) rig.call("SetActiveWindow", other); });
            other = window("other");
            expect(rig.call("SetActiveWindow", a)).toBe(0);
            expect(rig.call("GetActiveWindow")).toBe(other);
            expect(heard.filter(([name]) => name === "a").map(([, message]) => message)).toEqual(["ACTIVATEAPP", "NCACTIVATE", "NCACTIVATE", "ACTIVATE"]);
            expect(rig.call("GetFocus")).toBe(other);
        });

        test("a WM_ACTIVATE handler that takes the focus to a child keeps it there", () => {
            start();
            let child = 0;
            const top = window("top", {}, ({ message, wParam }) => { if (message === 6 && wParam === 1) rig.call("SetFocus", child); });
            child = window("child", { style: WS_CHILD, parent: top });
            rig.call("SetActiveWindow", top);
            expect(rig.call("GetFocus")).toBe(child);
            expect(heard.filter(([, message]) => message === "SETFOCUS" || message === "KILLFOCUS")).toEqual([["child", "SETFOCUS", 0, 0]]);
        });

        test("SetFocus activates the top-level window first and answers with the old focus", () => {
            start();
            const a = window("a"), form = window("form", { parent: a }), child = window("child", { style: WS_CHILD, parent: form });
            rig.call("SetActiveWindow", a);
            heard = [];
            expect(rig.call("SetFocus", child)).toBe(a);
            expect(heard).toEqual([
                ["a", "NCACTIVATE", 0, form], ["a", "ACTIVATE", 0, form], ["form", "NCACTIVATE", 1, a], ["form", "ACTIVATE", 1, a],
                ["a", "KILLFOCUS", child, 0], ["child", "SETFOCUS", a, 0],
            ]);
            expect(rig.call("GetActiveWindow")).toBe(form);
            heard = [];
            expect(rig.call("SetFocus", child)).toBe(child);
            expect(heard).toEqual([]);
            expect(rig.call("SetFocus", form)).toBe(child);
            expect(heard).toEqual([["child", "KILLFOCUS", form, 0], ["form", "SETFOCUS", child, 0]]);
            expect(rig.call("SetFocus", 0)).toBe(form);
            expect(rig.call("GetFocus")).toBe(0);
            expect(rig.call("GetActiveWindow")).toBe(form);
        });

        test("nothing inside a disabled or minimized window takes the focus", () => {
            start();
            const a = window("a");
            rig.call("SetActiveWindow", a);
            for (const style of [WS_DISABLED, WS_MINIMIZE]) {
                const top = window("top", { style: WS_POPUP | style }), child = window("child", { style: WS_CHILD, parent: top });
                heard = [];
                expect(rig.call("SetFocus", child)).toBe(0);
                expect(rig.call("SetFocus", top)).toBe(0);
                expect(heard).toEqual([]);
                expect(rig.call("GetFocus")).toBe(a);
            }
        });

        test("a child is not active itself: SetActiveWindow leaves all as it is, SetForegroundWindow takes its top-level window", () => {
            start();
            const a = window("a"), form = window("form", { parent: a });
            const page = window("page", { style: WS_CHILD, parent: form }), child = window("child", { style: WS_CHILD, parent: page });
            rig.call("SetActiveWindow", a);
            expect(rig.call("SetActiveWindow", child)).toBe(a);
            expect(rig.call("GetActiveWindow")).toBe(a);
            expect(rig.call("SetForegroundWindow", child)).toBe(1);
            expect(rig.call("GetForegroundWindow")).toBe(form);
            expect(rig.call("GetFocus")).toBe(child);
        });

        test("a window that nobody knows is an error", () => {
            for (const name of ["SetActiveWindow", "SetForegroundWindow", "SetFocus", "SetCapture"]) {
                start();
                const a = window("a");
                rig.call("SetActiveWindow", a);
                expect(rig.call(name, NOBODY)).toBe(0);
                expect(rig.lastError()).toBe(1400);
                expect(rig.call("GetFocus")).toBe(a);
            }
            expect(rig.call("SetForegroundWindow", 0)).toBe(0);
            expect(rig.lastError()).toBe(1400);
        });

        test("GetLastActivePopup names the popup that was active last, up the whole chain of owners", () => {
            start();
            const main = window("main"), dialog = window("dialog", { parent: main }), inner = window("inner", { parent: dialog });
            expect(rig.call("GetLastActivePopup", main)).toBe(main);
            rig.call("SetActiveWindow", inner);
            expect(rig.call("GetLastActivePopup", main)).toBe(inner);
            expect(rig.call("GetLastActivePopup", dialog)).toBe(inner);
            rig.call("SetActiveWindow", main);
            expect(rig.call("GetLastActivePopup", main)).toBe(main);
            expect(rig.call("GetLastActivePopup", NOBODY)).toBe(NOBODY);
        });

        test("the window that loses the capture hears who gets it", () => {
            start();
            const a = window("a"), b = window("b");
            expect(rig.call("SetCapture", a)).toBe(0);
            expect(rig.call("SetCapture", a)).toBe(a);
            expect(heard).toEqual([]);
            expect(rig.call("SetCapture", b)).toBe(a);
            expect(rig.call("GetCapture")).toBe(b);
            expect(rig.call("ReleaseCapture")).toBe(1);
            expect(rig.call("ReleaseCapture")).toBe(1);
            expect(heard).toEqual([["a", "CAPTURECHANGED", 0, b], ["b", "CAPTURECHANGED", 0, 0]]);
        });

        test("the first visible window hears of the activation that it got when it was created", () => {
            start();
            const a = window("a", { style: WS_POPUP | WS_VISIBLE });
            rig.call("SetForegroundWindow", a);
            expect(heard).toEqual([["a", "ACTIVATEAPP", 1, 0], ["a", "NCACTIVATE", 1, 0], ["a", "ACTIVATE", 1, 0], ["a", "SETFOCUS", 0, 0]]);
        });
    });
});
