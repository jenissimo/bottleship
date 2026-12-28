/** Messages, clipboard, metrics, registered names and DPI awareness: one behaviour, called through both ABIs. */
import { describe, expect, test } from "bun:test";
import type { Process } from "../../src/worker/core/process";
import type { X86Context } from "../../src/worker/core/thunking/thunk-dispatcher";
import { Imm32 } from "../../src/worker/modules/imm32";
import { getSystemCursorHandle } from "../../src/worker/modules/user32/system-cursors";
import { getVirtualScreenRect, windows as windowInfos } from "../../src/worker/modules/user32/shared-state";
import { DESKTOP_HWND } from "../../src/worker/runtime/windowing/window-manager";
import { CURSORINFO } from "../../src/worker/winapi/user32/cursor";
import { MSG } from "../../src/worker/winapi/user32/messages";
import { guestRigs, type GuestRig } from "./helpers/both-abis";

const CF_TEXT = 1, CF_BITMAP = 2, CF_UNICODETEXT = 13, CF_PRIVATEFIRST = 0x200, GMEM_MOVEABLE = 2;
const ACCESS_DENIED = 5, INVALID_PARAMETER = 87, MORE_DATA = 234, NO_ACCESS = 998, NOT_FOUND = 1168, INVALID_WINDOW = 1400, NOT_OPEN = 1418, INVALID_THREAD = 1444;
const WM_USER = 0x400;
const ansi = (text: string) => [...new TextEncoder().encode(text), 0];
const wide = (text: string) => [...new Uint8Array(Uint16Array.from([...text, "\0"], c => c.charCodeAt(0)).buffer)];

describe.each(guestRigs())("%s", (abi, create) => {
    const refused = (rig: GuestRig, error: number, name: string, ...args: number[]) => {
        expect(rig.call(name, ...args)).toBe(0);
        expect(rig.lastError()).toBe(error);
    };
    const block = (rig: GuestRig) => rig.call("GlobalAlloc", GMEM_MOVEABLE, 32);
    const opened = () => {
        const rig = create(), hwnd = rig.window();
        expect(rig.call("OpenClipboard", hwnd)).toBe(1);
        expect(rig.call("EmptyClipboard")).toBe(1);
        return { rig, hwnd };
    };

    describe("messages", () => {
        /** Removes the next message and reads it, parameters as whole numbers. */
        const next = (rig: GuestRig, min = 0, max = 0) => {
            const { memory } = rig, at = MSG[memory.pointerSize], msg = rig.data(at.size);
            if (!rig.call("PeekMessageW", msg, 0, min, max, 1)) return null;
            const whole = (address: number) => memory.u32(address) + (memory.pointerSize === 8 ? memory.i32(address + 4) * 2 ** 32 : 0);
            return {
                hwnd: memory.pointer(msg + at.hwnd), message: memory.u32(msg + at.message),
                wParam: whole(msg + at.wParam), lParam: whole(msg + at.lParam), x: memory.i32(msg + at.x), y: memory.i32(msg + at.y),
            };
        };
        /** What is left of a 64-bit value in a parameter of this ABI. */
        const fits = (rig: GuestRig, value: number) => rig.memory.pointerSize === 8 ? value : value >>> 0;
        const message = (rig: GuestRig, hwnd: number, number: number, wParam: number, lParam: number) =>
            ({ hwnd, message: number, wParam: fits(rig, wParam), lParam: fits(rig, lParam), x: 0, y: 0 });
        const post = (rig: GuestRig, ...args: number[]) => rig.call("PostMessageW", ...args);

        test("a posted parameter keeps all of its bits", () => {
            const rig = create(), hwnd = rig.window();
            const values = [[5, 7], [0x1234_9abc_def0, 0x3_8000_0000], [0x8000_0000, 0x8000_0001], [-2, -1]] as const;
            values.forEach(([wParam, lParam], i) => { expect(post(rig, hwnd, WM_USER + i, wParam, lParam)).toBe(1); });
            values.forEach(([wParam, lParam], i) => { expect(next(rig)).toEqual(message(rig, hwnd, WM_USER + i, wParam, lParam)); });
            expect(next(rig)).toBeNull();
        });

        test("parameters stay with their message when others leave the queue first", () => {
            const rig = create(), kept = rig.window(), closed = rig.window(), high = 0x1_0000_0000;
            post(rig, kept, WM_USER, high, 1);
            post(rig, closed, WM_USER + 1, high * 2, 2);
            post(rig, kept, WM_USER + 2, 3, high * 3);
            rig.windows.postMessage(kept, WM_USER + 3, 4, 4);
            post(rig, kept, WM_USER + 4, high * 5, 5);
            expect(next(rig, WM_USER + 2, WM_USER + 2)).toEqual(message(rig, kept, WM_USER + 2, 3, high * 3));
            rig.closeWindow(closed);
            expect([next(rig), next(rig), next(rig)]).toEqual([
                message(rig, kept, WM_USER, high, 1), message(rig, kept, WM_USER + 3, 4, 4), message(rig, kept, WM_USER + 4, high * 5, 5),
            ]);
        });

        test("coordinates left of the origin stay negative in a message of the system", () => {
            const rig = create(), hwnd = rig.window();
            rig.windows.postMessage(hwnd, WM_USER, 0x8000_0000, 0xfff0_0010, -3, -16);
            expect(next(rig)).toEqual({ ...message(rig, hwnd, WM_USER, 0x8000_0000, -0xf_fff0), x: -3, y: -16 });
        });

        test("a thread, every top-level window, or nobody", () => {
            const rig = create(), windows = [rig.window(), rig.window()];
            expect(rig.call("PostThreadMessageA", rig.me, WM_USER, 1, 2)).toBe(1);
            expect(post(rig, 0, WM_USER + 1, 3, 4)).toBe(1);
            expect([next(rig), next(rig)]).toEqual([message(rig, 0, WM_USER, 1, 2), message(rig, 0, WM_USER + 1, 3, 4)]);
            expect(post(rig, 0xffff, WM_USER, 5, 6)).toBe(1);
            expect([next(rig), next(rig)].map(m => m!.hwnd).sort()).toEqual(windows);
            refused(rig, INVALID_WINDOW, "PostMessageA", 0x7777, WM_USER, 0, 0);
            refused(rig, INVALID_THREAD, "PostThreadMessageW", 0x7777, WM_USER, 0, 0);
            expect(next(rig)).toBeNull();
        });

        test("the desktop takes a message that nobody here reads", () => {
            const rig = create();
            rig.window();
            expect(post(rig, DESKTOP_HWND, WM_USER, 1, 2)).toBe(1);
            expect(next(rig)).toBeNull();
        });

        // AMD64 programs have neither yet.
        if (abi === "i386") test("the default IME window and a window inside WM_DESTROY take messages", () => {
            const rig = create(), hwnd = rig.window(), imm = new Imm32();
            imm.initialize({} as Process);
            const ime = imm.exports.ImmGetDefaultIMEWnd!({} as X86Context, new Uint8Array(0), [hwnd]) as number;
            expect(ime).not.toBe(0);
            expect(post(rig, ime, WM_USER, 1, 2)).toBe(1);
            expect(next(rig)).toEqual(message(rig, ime, WM_USER, 1, 2));
            windowInfos.get(hwnd)!.pendingDestroy = true;
            expect(post(rig, hwnd, WM_USER, 3, 4)).toBe(1);
            expect(next(rig)).toEqual(message(rig, hwnd, WM_USER, 3, 4));
        });
    });

    describe("windows", () => {
        const WS_VISIBLE = 0x10000000, WS_CHILD = 0x40000000, WS_OVERLAPPEDWINDOW = 0xcf0000, SWP_NOZORDER_NOACTIVATE = 0x14;
        const words = (rig: GuestRig, address: number, count: number) => Array.from({ length: count }, (_, i) => rig.memory.i32(address + 4 * i));
        const longs = (rig: GuestRig, ...values: number[]) => rig.data(new Uint8Array(Int32Array.from(values).buffer));
        const rect = (rig: GuestRig, name: string, hwnd: number) => {
            const at = rig.data(16);
            expect(rig.call(name, hwnd, at)).toBe(1);
            return words(rig, at, 4);
        };
        const point = (rig: GuestRig, name: string, hwnd: number, x: number, y: number) => {
            const at = longs(rig, x, y);
            expect(rig.call(name, hwnd, at)).toBe(1);
            return words(rig, at, 2);
        };
        /** 300 by 200 at (100, 50) on the screen, with a caption of 23 and a frame of 4. */
        const framed = (rig: GuestRig) => {
            const hwnd = rig.window({ style: WS_OVERLAPPEDWINDOW });
            expect(rig.call("SetWindowPos", hwnd, 0, 100, 50, 300, 200, SWP_NOZORDER_NOACTIVATE)).toBe(1);
            return hwnd;
        };

        test("a frame lies around the client area", () => {
            const rig = create(), hwnd = framed(rig);
            expect(rect(rig, "GetWindowRect", hwnd)).toEqual([100, 50, 400, 250]);
            expect(rect(rig, "GetClientRect", hwnd)).toEqual([0, 0, 292, 173]);
            expect(point(rig, "ClientToScreen", hwnd, 1, 2)).toEqual([105, 75]);
            expect(point(rig, "ScreenToClient", hwnd, 0, 0)).toEqual([-104, -73]);
            const area = longs(rig, 104, 73, 396, 246);
            expect(rig.call("AdjustWindowRectEx", area, WS_OVERLAPPEDWINDOW, 0, 0)).toBe(1);
            expect(words(rig, area, 4)).toEqual([100, 50, 400, 250]);
        });

        test("GetWindowInfo has both rectangles and the borders", () => {
            const rig = create(), hwnd = framed(rig), info = longs(rig, 60, ...Array(14).fill(-1));
            expect(rig.call("GetWindowInfo", hwnd, info)).toBe(1);
            expect(words(rig, info, 9)).toEqual([60, 100, 50, 400, 250, 104, 73, 396, 246]);
            expect(rig.memory.u32(info + 36) & WS_OVERLAPPEDWINDOW).toBe(WS_OVERLAPPEDWINDOW);
            expect(words(rig, info + 48, 2)).toEqual([4, 4]);
            expect(rig.memory.u16(info + 58)).toBe(0x400);
            refused(rig, INVALID_PARAMETER, "GetWindowInfo", hwnd, longs(rig, 59, ...Array(14).fill(0)));
            refused(rig, INVALID_WINDOW, "GetWindowInfo", 0x7777, info);
        });

        test("a child is placed in the client area of its parent, at any depth", () => {
            const rig = create(), top = framed(rig);
            const child = rig.window({ style: WS_CHILD, parent: top, x: 10, y: 20, width: 100, height: 80 });
            const inner = rig.window({ style: WS_CHILD, parent: child, x: 5, y: 6, width: 30, height: 40 });
            expect(rect(rig, "GetWindowRect", inner)).toEqual([119, 99, 149, 139]);
            expect(rect(rig, "GetClientRect", inner)).toEqual([0, 0, 30, 40]);
            expect(point(rig, "ClientToScreen", inner, -1, 1)).toEqual([118, 100]);
            expect(point(rig, "ScreenToClient", inner, 118, 100)).toEqual([-1, 1]);
            const points = longs(rig, 0, 0, 30, 40);
            expect(rig.call("MapWindowPoints", inner, top, points, 2)).toBe(26 << 16 | 15);
            expect(words(rig, points, 4)).toEqual([15, 26, 45, 66]);
            // Back to the child: both distances are negative.
            expect(rig.call("MapWindowPoints", top, inner, points, 2)).toBe(((-26 << 16) | (-15 & 0xffff)) >>> 0);
            expect(words(rig, points, 4)).toEqual([0, 0, 30, 40]);
            expect(rig.call("MapWindowPoints", inner, 0, 0, 0)).toBe(99 << 16 | 119);
        });

        test("the desktop is as large as the screen", () => {
            const rig = create(), { right, bottom } = getVirtualScreenRect();
            for (const name of ["GetClientRect", "GetWindowRect"]) expect(rect(rig, name, DESKTOP_HWND)).toEqual([0, 0, right, bottom]);
            for (const name of ["ClientToScreen", "ScreenToClient"]) expect(point(rig, name, DESKTOP_HWND, 3, 4)).toEqual([3, 4]);
        });

        test("what is wrong with a call", () => {
            const rig = create(), hwnd = rig.window(), buffer = longs(rig, 1, 2, 3, 4);
            for (const name of ["GetClientRect", "GetWindowRect", "ClientToScreen", "ScreenToClient"]) {
                refused(rig, INVALID_WINDOW, name, 0x7777, buffer);
                refused(rig, INVALID_WINDOW, name, 0, buffer);
                refused(rig, NO_ACCESS, name, hwnd, 0);
            }
            refused(rig, INVALID_WINDOW, "MapWindowPoints", 0x7777, hwnd, buffer, 2);
            refused(rig, INVALID_WINDOW, "MapWindowPoints", hwnd, 0x7777, buffer, 2);
            refused(rig, NO_ACCESS, "AdjustWindowRect", 0, 0, 0);
            expect(words(rig, buffer, 4)).toEqual([1, 2, 3, 4]);
        });

        test("a window is visible together with its parents", () => {
            const rig = create(), top = rig.window(), child = rig.window({ style: WS_CHILD | WS_VISIBLE, parent: top });
            const visible = () => [top, child].map(hwnd => rig.call("IsWindowVisible", hwnd));
            expect(visible()).toEqual([0, 0]);
            rig.call("ShowWindow", top, 5);
            expect(visible()).toEqual([1, 1]);
            expect([rig.call("IsWindowVisible", 0x7777), rig.call("IsWindow", 0x7777), rig.call("IsWindow", 0)]).toEqual([0, 0, 0]);
            expect(rig.call("IsWindow", child)).toBe(1);
            rig.closeWindow(child);
            expect(rig.call("IsWindow", child)).toBe(0);
        });

        test("the window that is active, and the one with the mouse", () => {
            const rig = create(), hwnd = rig.window(), names = ["GetForegroundWindow", "GetActiveWindow", "GetFocus", "GetCapture"];
            rig.windows.setActiveWindow(hwnd);
            rig.windows.setCapture(hwnd);
            expect(names.map(name => rig.call(name))).toEqual([hwnd, hwnd, hwnd, hwnd]);
        });
    });

    describe("mouse pointer", () => {
        const position = (rig: GuestRig) => {
            const at = rig.data(8);
            expect(rig.call("GetCursorPos", at)).toBe(1);
            return [rig.memory.i32(at), rig.memory.i32(at + 4)];
        };
        const rect = (rig: GuestRig, ...values: number[]) => rig.data(new Uint8Array(Int32Array.from(values).buffer));

        test("ClipCursor keeps it inside, and moves it only from outside", () => {
            const rig = create(), { right, bottom } = getVirtualScreenRect(), at = rig.data(16);
            const clip = () => {
                expect(rig.call("GetClipCursor", at)).toBe(1);
                return [0, 4, 8, 12].map(offset => rig.memory.i32(at + offset));
            };
            expect(rig.call("SetCursorPos", 30, 40)).toBe(1);
            expect(position(rig)).toEqual([30, 40]);
            expect(clip()).toEqual([0, 0, right, bottom]);
            expect(rig.call("ClipCursor", rect(rig, 20, 20, 60, 60))).toBe(1);
            expect(position(rig)).toEqual([30, 40]);
            expect(rig.call("ClipCursor", rect(rig, 100, -5, 120, 20))).toBe(1);
            expect([position(rig), clip()]).toEqual([[100, 19], [100, 0, 120, 20]]);
            rig.call("SetCursorPos", 500, 10);
            expect(position(rig)).toEqual([119, 10]);
            refused(rig, INVALID_PARAMETER, "ClipCursor", rect(rig, 10, 10, 9, 20));
            expect(clip()).toEqual([100, 0, 120, 20]);
            expect(rig.call("ClipCursor", 0)).toBe(1);
            expect(clip()).toEqual([0, 0, right, bottom]);
        });

        test("the picture and the display counter", () => {
            const rig = create(), at = CURSORINFO[rig.memory.pointerSize], info = rig.data(at.size), arrow = rig.call("GetCursor"), beam = getSystemCursorHandle(32513);
            const seen = () => {
                rig.memory.setU32(info, at.size);
                expect(rig.call("GetCursorInfo", info)).toBe(1);
                return [rig.memory.u32(info + at.flags), rig.memory.pointer(info + at.cursor), rig.memory.i32(info + at.x), rig.memory.i32(info + at.y)];
            };
            rig.call("SetCursorPos", 7, 8);
            expect(rig.call("SetCursor", beam)).toBe(arrow);
            expect(rig.call("GetCursor")).toBe(beam);
            expect(seen()).toEqual([1, beam, 7, 8]);
            expect([rig.call("ShowCursor", 0), rig.call("ShowCursor", 0), rig.call("ShowCursor", 1)]).toEqual([0xffffffff, 0xfffffffe, 0xffffffff]);
            expect(seen()[0]).toBe(0);
            expect(rig.call("ShowCursor", 1)).toBe(0);
            expect(seen()[0]).toBe(1);
            for (const name of ["GetCursorPos", "GetClipCursor", "GetCursorInfo"]) refused(rig, NO_ACCESS, name, 0);
        });
    });

    describe("clipboard", () => {
        test("only a program that opened it can use it", () => {
            const rig = create(), hwnd = rig.window();
            for (const name of ["CloseClipboard", "EmptyClipboard"]) refused(rig, NOT_OPEN, name);
            for (const name of ["GetClipboardData", "EnumClipboardFormats"]) refused(rig, NOT_OPEN, name, 0);
            refused(rig, NOT_OPEN, "SetClipboardData", CF_TEXT, block(rig));
            refused(rig, INVALID_WINDOW, "OpenClipboard", 0x7777);
            expect(rig.call("OpenClipboard", hwnd)).toBe(1);
            expect(rig.call("OpenClipboard", hwnd)).toBe(1);
            refused(rig, ACCESS_DENIED, "OpenClipboard", rig.window());
            refused(rig, NOT_OPEN, "SetClipboardData", 0, block(rig));
            expect(rig.call("GetOpenClipboardWindow")).toBe(hwnd);
            expect(rig.call("CloseClipboard")).toBe(1);
            expect(rig.call("GetOpenClipboardWindow")).toBe(0);
            refused(rig, NOT_OPEN, "CloseClipboard");
        });

        test("the window that emptied it owns it, and every change moves the sequence number", () => {
            const rig = create(), hwnd = rig.window(), sequence = () => rig.call("GetClipboardSequenceNumber");
            rig.call("OpenClipboard", hwnd);
            expect(rig.call("GetClipboardOwner")).toBe(0);
            const before = sequence();
            rig.call("EmptyClipboard");
            expect(sequence()).toBe(before + 1);
            expect(rig.call("GetClipboardOwner")).toBe(hwnd);
            rig.call("SetClipboardData", CF_TEXT, block(rig));
            expect(sequence()).toBe(before + 2);
            rig.call("CloseClipboard");
            expect(sequence()).toBe(before + 2);
            // Without a window there is no owner, and the data is welcome all the same.
            rig.call("OpenClipboard", 0);
            rig.call("EmptyClipboard");
            expect(rig.call("GetClipboardOwner")).toBe(0);
            const text = block(rig);
            expect(rig.call("SetClipboardData", CF_TEXT, text)).toBe(text);
        });

        test("formats are listed in the order of their data", () => {
            const { rig } = opened(), text = block(rig);
            expect(rig.call("CountClipboardFormats")).toBe(0);
            rig.call("SetClipboardData", CF_UNICODETEXT, text);
            // Promised for later.
            expect(rig.call("SetClipboardData", CF_TEXT, 0)).toBe(0);
            expect(rig.call("CountClipboardFormats")).toBe(2);
            expect([0, CF_UNICODETEXT].map(format => rig.call("EnumClipboardFormats", format))).toEqual([CF_UNICODETEXT, CF_TEXT]);
            refused(rig, 0, "EnumClipboardFormats", CF_TEXT);
            expect([CF_TEXT, CF_BITMAP].map(format => rig.call("IsClipboardFormatAvailable", format))).toEqual([1, 0]);
            expect(rig.call("GetClipboardData", CF_UNICODETEXT)).toBe(text);
            refused(rig, NOT_FOUND, "GetClipboardData", CF_BITMAP);
        });

        test("it frees the global memory that it replaces, once", () => {
            const { rig } = opened(), [first, second, bitmap, own] = [block(rig), block(rig), block(rig), block(rig)];
            const alive = () => [first, second, bitmap, own].map(handle => rig.call("GlobalSize", handle!) > 0);
            for (const format of [CF_TEXT, CF_UNICODETEXT]) rig.call("SetClipboardData", format, first!);
            rig.call("SetClipboardData", CF_BITMAP, bitmap!);
            rig.call("SetClipboardData", CF_PRIVATEFIRST, own!);
            rig.call("SetClipboardData", CF_TEXT, second!);
            expect(alive()).toEqual([true, true, true, true]);
            rig.call("SetClipboardData", CF_UNICODETEXT, second!);
            expect(alive()).toEqual([false, true, true, true]);
            rig.call("EmptyClipboard");
            expect(alive()).toEqual([false, false, true, true]);
        });

        test("another thread takes it over only through the same window", async () => {
            const { rig, hwnd } = opened();
            expect(await (await rig.peer("OpenClipboard", rig.window())).result()).toBe(0);
            expect(await (await rig.peer("CloseClipboard")).result()).toBe(0);
            expect(rig.call("GetOpenClipboardWindow")).toBe(hwnd);
            expect(await (await rig.peer("OpenClipboard", hwnd)).result()).toBe(1);
            refused(rig, NOT_OPEN, "CloseClipboard");
        });

        test("the end of its window closes it", () => {
            const { rig, hwnd } = opened();
            rig.closeWindow(hwnd);
            expect([rig.call("GetOpenClipboardWindow"), rig.call("GetClipboardOwner")]).toEqual([0, 0]);
            refused(rig, NOT_OPEN, "CloseClipboard");
            expect(rig.call("OpenClipboard", rig.window())).toBe(1);
        });
    });

    test("system metrics", () => {
        const rig = create(), { right, bottom } = getVirtualScreenRect();
        const metrics = (...indexes: number[]) => indexes.map(index => rig.call("GetSystemMetrics", index));
        expect(metrics(0, 1, 16, 17, 78, 79)).toEqual([right, bottom, right, bottom, right, bottom]);
        expect(metrics(61, 62)).toEqual([right + 8, bottom + 38]);
        // Caption, frame, small icon. Then buttons, wheel, clean start, network.
        expect(metrics(4, 32, 49)).toEqual([19, 4, 16]);
        expect(metrics(43, 75, 67, 63)).toEqual([3, 1, 0, 3]);
        expect(rig.call("GetSystemMetricsForDpi", 4, 144)).toBe(28);
        expect(rig.call("GetSystemMetricsForDpi", 0, 144)).toBe(right);
    });

    test("messages and clipboard formats share their names", () => {
        const rig = create(), text = "Shared Name";
        const message = rig.call("RegisterWindowMessageA", rig.data(ansi(text)));
        expect(message).toBeGreaterThanOrEqual(0xc000);
        expect(rig.call("RegisterClipboardFormatW", rig.data(wide(text.toUpperCase())))).toBe(message);
        expect(rig.call("RegisterWindowMessageW", rig.data(wide("other")))).toBe(message + 1);
        expect(rig.call("RegisterClipboardFormatA", rig.data(ansi("x".repeat(255))))).toBe(message + 2);
        refused(rig, MORE_DATA, "RegisterClipboardFormatA", rig.data(ansi("x".repeat(256))));
        expect(rig.call("RegisterWindowMessageA", 0)).toBe(0);
    });

    test("SetProcessDPIAware succeeds every time", () => {
        const rig = create();
        expect(rig.call("IsProcessDPIAware")).toBe(0);
        expect([rig.call("SetProcessDPIAware"), rig.call("SetProcessDPIAware"), rig.call("IsProcessDPIAware")]).toEqual([1, 1, 1]);
    });
});
