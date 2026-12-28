/** Clipboard, metrics, registered names and DPI awareness: one behaviour, called through both ABIs. */
import { describe, expect, test } from "bun:test";
import { getVirtualScreenRect } from "../../src/worker/modules/user32/shared-state";
import { guestRigs, type GuestRig } from "./helpers/both-abis";

const CF_TEXT = 1, CF_BITMAP = 2, CF_UNICODETEXT = 13, CF_PRIVATEFIRST = 0x200, GMEM_MOVEABLE = 2;
const ACCESS_DENIED = 5, MORE_DATA = 234, NOT_FOUND = 1168, INVALID_WINDOW = 1400, NOT_OPEN = 1418;
const ansi = (text: string) => [...new TextEncoder().encode(text), 0];
const wide = (text: string) => [...new Uint8Array(Uint16Array.from([...text, "\0"], c => c.charCodeAt(0)).buffer)];

describe.each(guestRigs())("%s", (_abi, create) => {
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
