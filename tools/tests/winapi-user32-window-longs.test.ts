/** What a window keeps for its program (window-longs.ts), its text (window-text.ts) and its parent (family.ts), on both ABIs. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { windows as windowTable } from "../../src/worker/modules/user32/shared-state";
import { DESKTOP_HWND } from "../../src/worker/runtime/windowing/window-manager";
import { readText } from "../../src/worker/winapi/guest";
import { EXTRA_BYTES, guestRigs, type GuestRig, type Heard } from "./helpers/both-abis";

const WNDPROC = -4, HINSTANCE = -6, HWNDPARENT = -8, ID = -12, STYLE = -16, EXSTYLE = -20, USERDATA = -21;
const WS_CHILD = 0x40000000, WS_POPUP = 0x80000000, WS_VISIBLE = 0x10000000, WS_MINIMIZE = 0x20000000, WS_BORDER = 0x800000;
const WS_EX_TOPMOST = 8, WS_EX_CLIENTEDGE = 0x200, HWND_TOPMOST = -1, HWND_MESSAGE = -3, SWP_NOMOVE_NOSIZE = 3, SW_MINIMIZE = 6;
const WM_SETTEXT = 0xc, WM_GETTEXT = 0xd, WM_GETTEXTLENGTH = 0xe;
const ACCESS_DENIED = 5, INVALID_PARAMETER = 87, INVALID_WINDOW = 1400, INVALID_INDEX = 1413, NO_CONTROL = 1421;
const NOWHERE = 0x1234;

describe("window longs, text and parents on both ABIs", () => {
    for (const [abi, create] of guestRigs()) describe(abi, () => {
        let rig: GuestRig, heard: Heard[];
        const procedure = (message: Heard) => { heard.push(message); };
        beforeEach(() => { rig = create(); heard = []; });
        afterEach(() => { for (const { hwnd } of rig.windows.getAllWindows()) rig.call("DestroyWindow", hwnd); });

        const is64 = () => rig.memory.pointerSize === 8;
        /** `value` as a register of the program holds it. */
        const register = (value: number) => is64() ? value : value >>> 0;
        const get = (hwnd: number, index: number, kind = "PtrA") => rig.pointer("GetWindowLong" + kind, hwnd, index);
        const set = (hwnd: number, index: number, value: number, kind = "PtrA") => rig.pointer("SetWindowLong" + kind, hwnd, index, value);
        const failure = (result: number) => { expect(result).toBe(0); return rig.lastError(); };
        const text = (value: string, wide = false) => rig.data([...value, "\0"].flatMap(c => wide ? [c.charCodeAt(0) & 0xff, c.charCodeAt(0) >> 8] : c.charCodeAt(0)));
        const textAt = (address: number, wide = false) => readText(rig.memory, address, wide);
        const child = (parent: number, id: number, listens = false) => rig.window({ style: WS_CHILD, parent, id, ...listens && { procedure } });

        test("GWLP_USERDATA keeps everything that a register holds", () => {
            const hwnd = rig.window({ procedure }), value = 0x1f2f3f4f5f6f7;
            expect(set(hwnd, USERDATA, value)).toBe(0);
            expect(get(hwnd, USERDATA)).toBe(register(value));
            expect(get(hwnd, USERDATA, "A")).toBe(value % 2 ** 32);
            expect(set(hwnd, USERDATA, 7)).toBe(register(value));
            expect(get(hwnd, USERDATA)).toBe(7);
            // A value of SetWindowLong is a signed one.
            expect(set(hwnd, USERDATA, -(2 ** 31), "W")).toBe(7);
            expect(get(hwnd, USERDATA)).toBe(is64() ? 2 ** 64 - 2 ** 31 : 2 ** 31);
            expect(get(rig.window({ procedure }), USERDATA)).toBe(0);
        });

        test("the extra bytes are bytes, and nobody gets past their end", () => {
            const hwnd = rig.window({ procedure }), low = 0x11223344, high = is64() ? 0x55667788 : 0;
            expect(set(hwnd, 0, low + high * 2 ** 32)).toBe(0);
            expect(set(hwnd, 8, 0xa1b2c3d4, "A")).toBe(0);
            expect(get(hwnd, 0)).toBe(low + high * 2 ** 32);
            expect(get(hwnd, 4, "A")).toBe(high);
            expect(get(hwnd, 2, "A")).toBe(((high & 0xffff) << 16 | low >>> 16) >>> 0);
            expect(get(hwnd, 6, "A")).toBe(((0xc3d4 << 16) | high >>> 16) >>> 0);
            expect(set(hwnd, 9, 0, "A")).toBe(0xa1b2c3);
            expect(get(hwnd, 8, "A")).toBe(0xd4);

            const last = EXTRA_BYTES - 4;
            expect(set(hwnd, last, 0xdeadbeef, "A")).toBe(0);
            expect(get(hwnd, last, "A")).toBe(0xdeadbeef);
            expect(failure(get(hwnd, last + 1, "A"))).toBe(INVALID_INDEX);
            expect(failure(set(hwnd, last + 1, 1, "A"))).toBe(INVALID_INDEX);
            if (is64()) expect(failure(get(hwnd, last))).toBe(INVALID_INDEX);
            expect(get(hwnd, last, "A")).toBe(0xdeadbeef);
        });

        test("GetWindowWord and SetWindowWord reach the extra bytes and GWLP_USERDATA", () => {
            const hwnd = rig.window({ procedure });
            expect(rig.call("SetWindowWord", hwnd, 6, 0x1abcd)).toBe(0);
            expect(rig.call("SetWindowWord", hwnd, 6, 0x9876)).toBe(0xabcd);
            expect(get(hwnd, 4, "A")).toBe(0x98760000);
            expect(rig.call("GetWindowWord", hwnd, EXTRA_BYTES - 2)).toBe(0);
            expect(failure(rig.call("GetWindowWord", hwnd, EXTRA_BYTES - 1))).toBe(INVALID_INDEX);
            const value = is64() ? 0x100022223333 : 0x22223333;
            set(hwnd, USERDATA, value);
            expect(rig.call("SetWindowWord", hwnd, USERDATA, 0x4444)).toBe(0x3333);
            expect(rig.call("GetWindowWord", hwnd, USERDATA)).toBe(0x4444);
            expect(get(hwnd, USERDATA)).toBe(value - 0x3333 + 0x4444);
            for (const index of [STYLE, ID, WNDPROC]) expect(failure(rig.call("GetWindowWord", hwnd, index))).toBe(INVALID_INDEX);
        });

        test("GWLP_WNDPROC replaces the procedure and tells who takes UTF-16", () => {
            const hwnd = rig.window({ procedure }), own = rig.pointer("GetClassLongPtrA", hwnd, -24);
            expect(own).toBeGreaterThan(0);
            expect(get(hwnd, WNDPROC)).toBe(own);
            expect(rig.call("IsWindowUnicode", hwnd)).toBe(0);
            const next = is64() ? 0x2_0040_5000 : 0x405000;
            expect(set(hwnd, WNDPROC, next, "PtrW")).toBe(own);
            expect(windowTable.get(hwnd)!.wndProc).toBe(next);
            expect(rig.call("IsWindowUnicode", hwnd)).toBe(1);
            expect(set(hwnd, WNDPROC, own)).toBe(next);
            expect(rig.call("IsWindowUnicode", hwnd)).toBe(0);
            expect(rig.call("IsWindowUnicode", rig.window({ procedure, wide: true }))).toBe(1);
            for (const [kind, wide] of [["A", 0], ["W", 1]] as const) {
                const control = rig.call("CreateWindowEx" + kind, 0, text("Static", wide === 1), 0, WS_POPUP, 0, 0, 10, 10, 0, 0, 0, 0);
                expect(rig.call("IsWindowUnicode", control)).toBe(wide);
            }
        });

        test("a value that is a pointer needs the function for pointers", () => {
            const hwnd = rig.window({ procedure });
            for (const index of [WNDPROC, HINSTANCE, HWNDPARENT]) {
                const before = get(hwnd, index);
                if (!is64()) expect(get(hwnd, index, "A")).toBe(before);
                else {
                    expect(failure(get(hwnd, index, "A"))).toBe(INVALID_INDEX);
                    expect(failure(set(hwnd, index, 1, "W"))).toBe(INVALID_INDEX);
                    expect(get(hwnd, index)).toBe(before);
                }
            }
        });

        test("GWLP_HINSTANCE is the module that CreateWindowEx got", () => {
            const hwnd = rig.call("CreateWindowExA", 0, text("Static"), 0, WS_POPUP, 0, 0, 10, 10, 0, 0, 0x10000000, 0);
            expect(get(hwnd, HINSTANCE)).toBe(0x10000000);
            const next = is64() ? 0x1_8000_0000 : 0x20000000;
            expect(set(hwnd, HINSTANCE, next)).toBe(0x10000000);
            expect(get(hwnd, HINSTANCE)).toBe(next);
        });

        test("GWL_STYLE shows and hides, but never brings a window back from its icon", () => {
            const hwnd = rig.window({ procedure, style: WS_POPUP | WS_VISIBLE });
            const style = () => { expect(rig.windows.getWindow(hwnd)!.style >>> 0).toBe(get(hwnd, STYLE)); return get(hwnd, STYLE); };
            expect(style()).toBe((WS_POPUP | WS_VISIBLE) >>> 0);
            expect(set(hwnd, STYLE, WS_POPUP | WS_BORDER)).toBe((WS_POPUP | WS_VISIBLE) >>> 0);
            expect(style()).toBe((WS_POPUP | WS_BORDER) >>> 0);
            expect(rig.call("IsWindowVisible", hwnd)).toBe(0);
            expect(rig.windows.getWindow(hwnd)!.visible).toBe(false);
            set(hwnd, STYLE, WS_POPUP | WS_VISIBLE, "A");
            expect(rig.call("IsWindowVisible", hwnd)).toBe(1);
            rig.call("ShowWindow", hwnd, SW_MINIMIZE);
            set(hwnd, STYLE, WS_POPUP | WS_VISIBLE);
            expect(style()).toBe((WS_POPUP | WS_VISIBLE | WS_MINIMIZE) >>> 0);
        });

        test("GWL_EXSTYLE does not make a window topmost, and SetWindowPos does", () => {
            const hwnd = rig.window({ procedure });
            expect(set(hwnd, EXSTYLE, WS_EX_TOPMOST | WS_EX_CLIENTEDGE)).toBe(0);
            expect(get(hwnd, EXSTYLE)).toBe(WS_EX_CLIENTEDGE);
            expect(rig.windows.getWindow(hwnd)!.exStyle).toBe(WS_EX_CLIENTEDGE);
            rig.call("SetWindowPos", hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE_NOSIZE);
            expect(set(hwnd, EXSTYLE, 0, "A")).toBe(WS_EX_TOPMOST | WS_EX_CLIENTEDGE);
            expect(get(hwnd, EXSTYLE, "A")).toBe(WS_EX_TOPMOST);
            expect(rig.windows.getWindow(hwnd)!.exStyle).toBe(WS_EX_TOPMOST);
        });

        test("GWLP_ID is what GetDlgItem looks for", () => {
            const parent = rig.window({ procedure }), item = child(parent, 0x415);
            expect(get(item, ID)).toBe(0x415);
            expect(rig.call("GetDlgItem", parent, 0x415)).toBe(item);
            expect(set(item, ID, -(2 ** 31))).toBe(0x415);
            expect(get(item, ID)).toBe(is64() ? 2 ** 64 - 2 ** 31 : 2 ** 31);
            expect(rig.call("GetDlgItem", parent, -(2 ** 31))).toBe(item);
            expect(failure(rig.call("GetDlgItem", parent, 0x415))).toBe(NO_CONTROL);
            expect(failure(rig.call("GetDlgItem", NOWHERE, 0x415))).toBe(INVALID_WINDOW);
        });

        test("GWLP_HWNDPARENT is the parent or the owner, and an owner takes its windows along", () => {
            const [first, second] = [rig.window({ procedure }), rig.window({ procedure })], popup = rig.window({ procedure, parent: first });
            const item = child(first, 1);
            expect([first, popup, item].map(hwnd => get(hwnd, HWNDPARENT))).toEqual([0, first, first]);
            expect(set(popup, HWNDPARENT, second)).toBe(first);
            expect(get(popup, HWNDPARENT)).toBe(second);
            expect(rig.windows.getWindow(popup)!.parent).toBe(second);
            rig.call("DestroyWindow", first);
            expect(windowTable.has(popup)).toBe(true);
            rig.call("DestroyWindow", second);
            expect(windowTable.has(popup)).toBe(false);
        });

        test("SetParent moves a window, and refuses a circle", () => {
            const [first, second] = [rig.window({ procedure }), rig.window({ procedure })], item = child(first, 1), inner = child(item, 2);
            expect(rig.call("SetParent", item, second)).toBe(first);
            expect(rig.call("GetDlgItem", second, 1)).toBe(item);
            expect(failure(rig.call("GetDlgItem", first, 1))).toBe(NO_CONTROL);
            expect(failure(rig.call("SetParent", second, inner))).toBe(INVALID_PARAMETER);
            expect(failure(rig.call("SetParent", item, item))).toBe(INVALID_PARAMETER);
            expect(failure(set(item, HWNDPARENT, inner))).toBe(INVALID_PARAMETER);
            expect(failure(rig.call("SetParent", item, NOWHERE))).toBe(INVALID_WINDOW);
            expect(failure(rig.call("SetParent", NOWHERE, item))).toBe(INVALID_WINDOW);
            expect(get(item, HWNDPARENT)).toBe(second);
            for (const nobody of [0, DESKTOP_HWND, HWND_MESSAGE]) {
                expect(rig.call("SetParent", item, nobody)).toBe(second);
                expect(get(item, HWNDPARENT)).toBe(0);
                // The desktop is the parent of a window without one. 0 would be a failure.
                expect(rig.call("SetParent", item, second)).toBe(DESKTOP_HWND);
            }
        });

        test("what does not exist is an error", () => {
            const hwnd = rig.window({ procedure });
            expect(failure(get(NOWHERE, STYLE))).toBe(INVALID_WINDOW);
            expect(failure(set(NOWHERE, STYLE, 1))).toBe(INVALID_WINDOW);
            expect(failure(rig.call("IsWindowUnicode", NOWHERE))).toBe(INVALID_WINDOW);
            expect(failure(get(hwnd, -7))).toBe(INVALID_INDEX);
            expect(failure(set(hwnd, -7, 1))).toBe(INVALID_INDEX);
            expect(get(DESKTOP_HWND, STYLE)).toBe(0x96000000);
            expect(failure(set(DESKTOP_HWND, STYLE, 0))).toBe(ACCESS_DENIED);
            expect(failure(get(DESKTOP_HWND, USERDATA))).toBe(INVALID_INDEX);
        });

        for (const wide of [false, true]) test(`the procedure of a window gets and gives its text itself (${wide ? "W" : "A"})`, () => {
            const kind = wide ? "W" : "A", hwnd = rig.window({ procedure, wide }), given = text("Caf\xe9", wide), buffer = rig.data(new Uint8Array(32).fill(0xcc));
            heard = [];
            expect(rig.call("SetWindowText" + kind, hwnd, given)).toBe(1);
            expect(rig.call("GetWindowTextLength" + kind, hwnd)).toBe(4);
            expect(rig.call("GetWindowText" + kind, hwnd, buffer, 4)).toBe(3);
            expect(heard.map(({ message, wParam, lParam }) => [message, wParam, lParam])).toEqual([
                [WM_SETTEXT, 0, given], [WM_GETTEXTLENGTH, 0, 0], [WM_GETTEXT, 4, buffer],
            ]);
            expect(rig.windows.getWindow(hwnd)!.title || windowTable.get(hwnd)!.title).toBe("Caf\xe9");
            expect(textAt(buffer, wide)).toBe("Caf");
            expect(rig.memory.u8(buffer + (wide ? 8 : 4))).toBe(0xcc);
        });

        test("text is translated for a procedure that takes the other kind", () => {
            for (const wide of [false, true]) {
                const kind = wide ? "A" : "W", hwnd = rig.window({ procedure, wide }), given = text("Caf\xe9", !wide), buffer = rig.data(32);
                heard = [];
                expect(rig.call("SetWindowText" + kind, hwnd, given)).toBe(1);
                expect(heard).toHaveLength(1);
                expect(heard[0]!.lParam).not.toBe(given);
                expect(windowTable.get(hwnd)!.title).toBe("Caf\xe9");
                expect(rig.call("GetWindowText" + kind, hwnd, buffer, 16)).toBe(4);
                expect(textAt(buffer, !wide)).toBe("Caf\xe9");
                expect(rig.call("GetWindowText" + kind, hwnd, buffer, 3)).toBe(2);
                expect(textAt(buffer, !wide)).toBe("Ca");
                expect(rig.call("GetWindowTextLength" + kind, hwnd)).toBe(4);
                expect(rig.call("SetWindowText" + kind, hwnd, 0)).toBe(1);
                expect(rig.call("GetWindowTextLength" + kind, hwnd)).toBe(0);
                expect(rig.call("GetWindowText" + kind, hwnd, buffer, 16)).toBe(0);
                expect(textAt(buffer, !wide)).toBe("");
            }
        });

        test("the length of an ANSI text is one of bytes", () => {
            const config = EmulatorConfig.getInstance(), page = config.ansiCodePage, hwnd = rig.window({ procedure, wide: true });
            config.ansiCodePage = 65001;
            try {
                rig.call("SetWindowTextW", hwnd, text("\xe9x", true));
                expect(rig.call("GetWindowTextLengthW", hwnd)).toBe(2);
                expect(rig.call("GetWindowTextLengthA", hwnd)).toBe(3);
            } finally { config.ansiCodePage = page; }
        });

        test("a procedure that was set with the W function takes UTF-16", () => {
            const seen: string[] = [];
            const hwnd = rig.window({ procedure: ({ message, lParam }) => {
                if (message === WM_SETTEXT) seen.push(textAt(lParam, true)!);
                return message === WM_SETTEXT ? 1 : undefined;
            } });
            set(hwnd, WNDPROC, get(hwnd, WNDPROC), "PtrW");
            rig.call("SetWindowTextA", hwnd, text("Now"));
            rig.call("SetWindowTextW", hwnd, text("Later", true));
            expect(seen).toEqual(["Now", "Later"]);
        });

        test("a procedure that keeps silent has no text, and one that keeps the text is asked", () => {
            const silent = rig.window({ procedure: ({ message }) => message === WM_GETTEXT || message === WM_SETTEXT ? 0 : undefined });
            const buffer = rig.data(new Uint8Array(16).fill(0x41));
            expect(rig.call("SetWindowTextA", silent, text("lost"))).toBe(0);
            for (const kind of ["A", "W"]) {
                expect(rig.call("GetWindowText" + kind, silent, buffer, 8)).toBe(0);
                expect(textAt(buffer, kind === "W")).toBe("");
            }
            const unsure = rig.window({ procedure: ({ message, lParam }) => {
                if (message === WM_GETTEXT) rig.memory.setU32(lParam, 0x696d);
                return message === WM_GETTEXT ? 0 : undefined;
            } });
            expect(rig.call("GetWindowTextW", unsure, buffer, 8)).toBe(0);
            const keeper = rig.window({ procedure: ({ message, lParam }) => {
                if (message !== WM_GETTEXT) return undefined;
                rig.memory.setU32(lParam, 0x696d);
                return 2;
            } });
            expect(rig.call("GetWindowTextW", keeper, buffer, 8)).toBe(2);
            expect(textAt(buffer, true)).toBe("mi");
        });

        test("DefWindowProc keeps the text: none for NULL, and never the number of a resource", () => {
            const hwnd = rig.window(), buffer = rig.data(new Uint8Array(16).fill(0x41));
            expect(rig.call("SetWindowTextA", hwnd, text("Title"))).toBe(1);
            expect(rig.call("SetWindowTextA", hwnd, 0x65)).toBe(0);
            expect(rig.call("DefWindowProcA", hwnd, WM_SETTEXT, 0, 0xffff)).toBe(0);
            expect(rig.call("GetWindowTextLengthW", hwnd)).toBe(5);
            expect(rig.call("DefWindowProcW", hwnd, WM_GETTEXT, 8, buffer)).toBe(5);
            expect(textAt(buffer, true)).toBe("Title");
            for (const [address, capacity] of [[buffer, 0], [buffer, -1], [0, 8]]) expect(rig.call("GetWindowTextA", hwnd, address!, capacity!)).toBe(0);
            expect(rig.call("DefWindowProcA", hwnd, WM_GETTEXT, 0, buffer)).toBe(0);
            expect(textAt(buffer, true)).toBe("Title");
            expect(rig.call("SetWindowTextA", hwnd, 0)).toBe(1);
            expect(rig.call("GetWindowTextLengthA", hwnd)).toBe(0);
            for (const call of ["SetWindowTextA", "GetWindowTextLengthW"]) expect(failure(rig.call(call, NOWHERE, text("x")))).toBe(INVALID_WINDOW);
            expect(failure(rig.call("GetWindowTextW", NOWHERE, buffer, 4))).toBe(INVALID_WINDOW);
        });

        test("a long text stays whole", () => {
            const hwnd = rig.window({ procedure }), long = "x".repeat(0x8800);
            rig.call("SetWindowTextA", hwnd, text(long));
            expect(windowTable.get(hwnd)!.title.length).toBe(long.length);
        });

        test("SetDlgItemText and GetDlgItemText find the window by its number", () => {
            const parent = rig.window({ procedure }), item = child(parent, 7, true), buffer = rig.data(new Uint8Array(16).fill(0x41));
            heard = [];
            expect(rig.call("SetDlgItemTextA", parent, 7, text("Yes"))).toBe(1);
            expect(heard.map(({ hwnd, message }) => [hwnd, message])).toEqual([[item, WM_SETTEXT]]);
            expect(rig.call("GetDlgItemTextW", parent, 7, buffer, 8)).toBe(3);
            expect(textAt(buffer, true)).toBe("Yes");
            expect(failure(rig.call("SetDlgItemTextA", parent, 8, text("No")))).toBe(NO_CONTROL);
            expect(rig.call("GetDlgItemTextW", parent, 8, buffer, 0)).toBe(0);
            expect(textAt(buffer, true)).toBe("Yes");
            expect(failure(rig.call("GetDlgItemTextW", parent, 8, buffer, 8))).toBe(NO_CONTROL);
            expect(textAt(buffer, true)).toBe("");
        });

        if (abi === "i386") test("SendMessage of a text message asks the procedure, and translates the text", () => {
            for (const wide of [false, true]) {
                const hwnd = rig.window({ procedure, wide }), buffer = rig.data(32);
                heard = [];
                expect(rig.call("SendMessageA", hwnd, WM_SETTEXT, 0, text("Caf\xe9"))).toBe(1);
                expect(rig.call("SendMessageW", hwnd, WM_GETTEXTLENGTH, 0, 0)).toBe(4);
                expect(rig.call("SendMessageW", hwnd, WM_GETTEXT, 16, buffer)).toBe(4);
                expect(textAt(buffer, true)).toBe("Caf\xe9");
                expect(rig.call("SendMessageA", hwnd, WM_GETTEXT, 4, buffer)).toBe(3);
                expect(textAt(buffer)).toBe("Caf");
                expect(heard.map(({ message }) => message)).toEqual([WM_SETTEXT, WM_GETTEXTLENGTH, WM_GETTEXT, WM_GETTEXT]);
            }
        });

        if (abi === "i386") test("SendMessageA and SendMessageW tell a control of ours which text it gets and gives", () => {
            const LB_ADDSTRING = 0x180, LB_GETTEXT = 0x189, LB_GETTEXTLEN = 0x18a, EM_GETLINE = 0xc4;
            const control = (name: string) => rig.call("CreateWindowExA", 0, text(name), 0, WS_POPUP, 0, 0, 10, 10, 0, 0, 0, 0);
            const list = control("ListBox"), edit = control("Edit"), buffer = rig.data(new Uint8Array(32).fill(0xcc));
            // One character of UTF-16 looks like a text of one byte.
            const lines = [["W", text("\u0141", true)], ["A", text("\xe9t\xe9")], ["W", text("5A", true)]] as const;
            lines.forEach(([kind, line], i) => expect(rig.call("SendMessage" + kind, list, LB_ADDSTRING, 0, line)).toBe(i));
            ["\u0141", "\xe9t\xe9", "5A"].forEach((line, i) => {
                expect(rig.call("SendMessageW", list, LB_GETTEXTLEN, i, 0)).toBe(line.length);
                expect(rig.call("SendMessageW", list, LB_GETTEXT, i, buffer)).toBe(line.length);
                expect(textAt(buffer, true)).toBe(line);
            });
            expect(rig.call("SendMessageA", list, LB_GETTEXT, 1, buffer)).toBe(3);
            expect(textAt(buffer)).toBe("\xe9t\xe9");

            expect(rig.call("SendMessageW", edit, WM_SETTEXT, 0, text("5A", true))).toBe(1);
            for (const [kind, wide] of [["A", false], ["W", true]] as const) {
                expect(rig.call("SendMessage" + kind, edit, WM_GETTEXT, 8, buffer)).toBe(2);
                expect(textAt(buffer, wide)).toBe("5A");
                rig.memory.setU32(buffer, 1);
                expect(rig.call("SendMessage" + kind, edit, EM_GETLINE, 0, buffer)).toBe(1);
                rig.memory.setU32(buffer, 8);
                expect(rig.call("SendMessage" + kind, edit, EM_GETLINE, 0, buffer)).toBe(2);
                expect(rig.memory.u32(buffer)).toBe(wide ? 0x410035 : 0x4135);
            }
        });

        if (abi === "AMD64") test("a control of ours has a procedure too, and gets it back", async () => {
            const hwnd = rig.window(), own = [get(hwnd, WNDPROC), get(hwnd, WNDPROC, "PtrW")] as const;
            expect(own[0]).toBeGreaterThan(0);
            expect(own[1]).toBeGreaterThan(0);
            expect(own[0]).not.toBe(own[1]);
            const program = get(rig.window({ procedure }), WNDPROC);
            expect(set(hwnd, WNDPROC, program, "PtrW")).toBe(own[1]);
            expect(windowTable.get(hwnd)!.wndProc).toBe(program);
            expect(set(hwnd, WNDPROC, own[1], "PtrW")).toBe(program);
            // Nobody has to be called for its messages again.
            expect(windowTable.get(hwnd)!.wndProc).toBe(0);
            const listening = rig.window({ procedure });
            set(listening, WNDPROC, own[0]);
            expect(windowTable.get(listening)!.wndProc).toBe(own[0]);
            expect(rig.call("SetWindowTextA", listening, text("Hi"))).toBe(1);
            expect(rig.call("GetWindowTextLengthA", listening)).toBe(2);
            // This one runs in the translator.
            let title: string | undefined;
            const peer = rig.thread((function* () {
                const answer = yield ["SetWindowTextA", listening, text("There")];
                title = windowTable.get(listening)!.title;
                return answer;
            })());
            rig.windows.getWindow(listening)!.creatorThreadId = peer.id;
            expect([await peer.result(), title]).toEqual([1, "There"]);
        });
    });
});
