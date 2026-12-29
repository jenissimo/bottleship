/**
 * ANSI functions with text whose characters take two bytes. The numbers are what Windows 11 (build 26300) answers
 * in a program whose ANSI code page is the one of the test. "表aあ能" is 95 5C 61 82 A0 94 5C in page 932.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import type { ThunkImplementation } from "../../src/worker/core/thunking/thunk-dispatcher";
import { Advapi32 } from "../../src/worker/modules/advapi32";
import { extTextOut } from "../../src/worker/modules/gdi32/ext-text-out";
import { createPaintingExports } from "../../src/worker/modules/gdi32/painting";
import { exports as atoms, resetAtomTable } from "../../src/worker/modules/kernel32/atom";
import { exports as environment } from "../../src/worker/modules/kernel32/environment";
import { exports as locale } from "../../src/worker/modules/kernel32/locale";
import { handleEditMessage } from "../../src/worker/modules/user32/edit-control";
import { createMenuExports } from "../../src/worker/modules/user32/menu";
import { windows, type WindowInfo } from "../../src/worker/modules/user32/shared-state";
import { createSystemExports } from "../../src/worker/modules/user32/system";
import { keyDownChars, translateKeyMessage } from "../../src/worker/modules/user32/translate-message";
import { guestRigs, type GuestRig } from "./helpers/both-abis";
import { preserveMemBinding } from "./helpers/scoped-process-state";

const TEXT = "表aあ能", BYTES = "955c6182a0945c";
const config = EmulatorConfig.getInstance(), system = System.getInstance() as any;
const { ansiCodePage, oemCodePage } = config;
const fromHex = (hex: string): number[] => hex.match(/../g)?.map(byte => parseInt(byte, 16)) ?? [];

beforeEach(() => { config.ansiCodePage = 932; });
afterEach(() => { Object.assign(config, { ansiCodePage, oemCodePage }); });

describe("functions of both ABIs", () => {
    for (const [abi, create] of guestRigs()) describe(abi, () => {
        let rig: GuestRig;
        beforeEach(() => { rig = create(); });
        afterEach(() => rig.dispose());
        const at = (address: number, size: number): string => Buffer.from(rig.memory.bytes(address, size)!).toString("hex");
        const text = (hex: string): number => rig.data(fromHex(`${hex}00`));

        test("GetWindowTextA gives whole characters, GetWindowTextLengthA bytes", () => {
            const hwnd = rig.window();
            rig.call("SetWindowTextA", hwnd, text(BYTES));
            expect(rig.call("GetWindowTextLengthA", hwnd)).toBe(7);
            expect(rig.call("GetWindowTextLengthW", hwnd)).toBe(4);
            const got = [1, 2, 3, 4, 5, 6, 7, 8].map(size => {
                const buffer = rig.data(new Array(8).fill(0xee)), length = rig.call("GetWindowTextA", hwnd, buffer, size);
                return `${length} ${at(buffer, length + 1)}`;
            });
            expect(got).toEqual(["0 00", "0 00", "2 955c00", "3 955c6100", "3 955c6100", "5 955c6182a000", "5 955c6182a000", `7 ${BYTES}00`]);
            rig.closeWindow(hwnd);
        });

        test("CharUpperA and CharLowerA leave the second byte of a character alone", () => {
            const upper = text("83618281614200".slice(0, -2));
            expect(rig.call("CharUpperA", upper)).toBe(upper);
            // "a" as a trail byte stays; the fullwidth "a" and the ASCII one change.
            expect(at(upper, 7)).toBe("83618260414200");
            expect([rig.call("CharUpperA", 0x61), rig.call("CharUpperA", 0x82), rig.call("CharUpperA", 0x8281), rig.call("CharUpperA", 0x6161)])
                .toEqual([0x41, 0, 0x8200, 0x6141]);
        });

        test("CharUpperBuffA writes the converted text over the first bytes only", () => {
            const buff = (hex: string, size: number): string => {
                const buffer = text(hex), result = rig.call("CharUpperBuffA", buffer, size);
                return `${result} ${at(buffer, hex.length / 2)}`;
            };
            expect([1, 2, 3, 4].map(size => buff("817f6142", size))).toEqual(["1 007f6142", "2 81456142", "3 81454142", "4 81454142"]);
            config.ansiCodePage = 936;
            expect([2, 3, 4].map(size => buff("817f6142", size))).toEqual(["1 3f7f6142", "2 3f416142", "3 3f414242"]);
            config.ansiCodePage = 1252;
            expect(buff("e9ffdfb561", 5)).toBe("5 c99fdfb541");
        });

        test("the classes of the single bytes", () => {
            const classes = (from: number, to: number): string[] => {
                const groups = new Map<number, string[]>();
                for (let code = from; code <= to; code++) {
                    const bits = ["IsCharAlphaA", "IsCharAlphaNumericA", "IsCharUpperA", "IsCharLowerA"].reduce((sum, name, i) => sum + (rig.call(name, code) ? 1 << i : 0), 0);
                    if (bits) groups.set(bits, [...groups.get(bits) ?? [], code.toString(16)]);
                }
                return [...groups].sort((a, b) => a[0] - b[0]).map(([bits, codes]) => `${bits}: ${codes[0]}-${codes.at(-1)} ${codes.length}`);
            };
            expect(classes(0x80, 0xff)).toEqual(["3: a6-df 58"]);
            config.ansiCodePage = 936;
            expect(classes(0x80, 0xff)).toEqual([]);
            config.ansiCodePage = 1252;
            expect(classes(0x80, 0xff)).toEqual(["2: b2-b9 3", "7: 8a-de 34", "11: 83-ff 39"]);
        });

        test("kana are letters for the A functions only", () => {
            expect(["IsCharAlphaA", "IsCharAlphaW"].map((name, i) => rig.call(name, [0xb1, 0xff71][i]!))).toEqual([1, 0]);
        });

        test("CharToOemA has an underscore for what the page lacks", () => {
            Object.assign(config, { ansiCodePage: 1251, oemCodePage: 866 });
            const source = text("dfe0a48041"), target = rig.data(8);
            expect(rig.call("CharToOemA", source, target)).toBe(1);
            expect(at(target, 6)).toBe("9fa0fd5f4100");
            expect(rig.call("OemToCharBuffA", target, target, 2)).toBe(1);
            expect(at(target, 6)).toBe("dfe0fd5f4100");
        });
    });
});

describe("functions of i386", () => {
    preserveMemBinding();
    const mem = new Uint8Array(0x20000), view = new DataView(mem.buffer);
    const IN = 0x11000, OUT = 0x12000, FORMAT = 0x13000;
    const put = (at: number, hex: string): number => { mem.set(fromHex(`${hex}00`), at); return at; };
    const putWide = (at: number, text: string): number => { [...text, "\0"].forEach((char, i) => view.setUint16(at + 2 * i, char.charCodeAt(0), true)); return at; };
    const hex = (at: number, size: number): string => Buffer.from(mem.subarray(at, at + size)).toString("hex");
    const saved = { ...system };
    let error = 0;
    beforeEach(() => {
        mem.fill(0xee);
        Mem.bind(() => mem);
        error = 0;
        system.scheduler = { setLastError: (code: number) => { error = code; }, getCurrentThreadId: () => 1 };
    });
    afterEach(() => { Object.assign(system, { scheduler: saved.scheduler, process: saved.process, gdiContext: saved.gdiContext, windowManager: saved.windowManager, inputManager: saved.inputManager }); });
    const call = (table: Record<string, ThunkImplementation>, name: string, ...args: number[]): number => {
        const result = table[name]!({} as never, mem, args) as number | { value: number };
        return typeof result === "number" ? result : result.value;
    };
    /** `result bytes-up-to-the-terminator` for each size of the buffer. */
    const sizes = (sizesOf: number[], run: (size: number) => number): string[] => sizesOf.map(size => {
        mem.fill(0xee, OUT, OUT + 16);
        error = 0;
        const result = run(size), end = mem.indexOf(0, OUT);
        return `${result}/${error} ${end < OUT + 16 ? hex(OUT, end + 1 - OUT) : ""}`;
    });

    test("lstrcpynA cuts at a byte", () => {
        put(IN, BYTES);
        expect(sizes([1, 2, 3, 5, 8], size => call(locale, "lstrcpynA", OUT, IN, size) - OUT))
            .toEqual(["0/0 00", "0/0 9500", "0/0 955c00", "0/0 955c618200", `0/0 ${BYTES}00`]);
    });

    test("GetAtomNameA counts characters first and then bytes", () => {
        resetAtomTable();
        const atom = call(atoms, "AddAtomA", put(IN, BYTES));
        expect(sizes([2, 3, 4, 5, 6, 7, 8, 9], size => call(atoms, "GetAtomNameA", atom, OUT, size))).toEqual([
            "0/234 00", "0/234 955c00", "0/234 955c6100", "0/234 955c6100", "0/234 955c6182a000", "0/234 955c6182a000", `7/0 ${BYTES}00`, `7/0 ${BYTES}00`,
        ]);
        const plain = call(atoms, "AddAtomA", put(IN, "70726f6265"));
        expect(sizes([4], size => call(atoms, "GetAtomNameA", plain, OUT, size))).toEqual(["3/0 70726f00"]);
        resetAtomTable();
    });

    test("GetMenuStringA gives whole characters, and their number without a buffer", () => {
        const menus = createMenuExports(), menu = call(menus, "CreatePopupMenu");
        call(menus, "AppendMenuA", menu, 0, 7, put(IN, BYTES));
        expect(call(menus, "GetMenuStringA", menu, 7, 0, 0, 0)).toBe(4);
        expect(sizes([1, 2, 3, 4], size => call(menus, "GetMenuStringA", menu, 7, OUT, size, 0))).toEqual(["0/0 00", "0/0 00", "2/0 955c00", "3/0 955c6100"]);
    });

    describe("wsprintf", () => {
        const exports = createSystemExports();
        const slots = (...values: number[]): number[] => [...values, ...new Array(16 - values.length).fill(0)];
        test.each([
            ["%.1S", "95"], ["%.2S", "955c"], ["%.3S", "955c61"], ["%.4S", "955c6182"], ["%8S", `20${BYTES}`], ["%-8S", `${BYTES}20`], ["%9S", `2020${BYTES}`],
        ])("wsprintfA %p counts bytes", (format, expected) => {
            put(FORMAT, Buffer.from(format).toString("hex"));
            putWide(IN, TEXT);
            expect(call(exports, "wsprintfA", ...slots(OUT, FORMAT, IN))).toBe(expected.length / 2);
            expect(hex(OUT, expected.length / 2 + 1)).toBe(`${expected}00`);
        });
        test.each([["%5C", "202020955c"], ["%3C", "20955c"], ["%-3C", "955c20"], ["%lc", "955c"]])("wsprintfA %p", (format, expected) => {
            put(FORMAT, Buffer.from(format).toString("hex"));
            expect(call(exports, "wsprintfA", ...slots(OUT, FORMAT, TEXT.charCodeAt(0)))).toBe(expected.length / 2);
            expect(hex(OUT, expected.length / 2 + 1)).toBe(`${expected}00`);
        });
        test.each([["%.3S", "表aあ"], ["%8hs", `    ${TEXT}`], ["%-8S", `${TEXT}    `]])("wsprintfW %p counts characters", (format, expected) => {
            putWide(FORMAT, format);
            put(IN, BYTES);
            expect(call(exports, "wsprintfW", ...slots(OUT, FORMAT, IN))).toBe(expected.length);
            expect([...expected, "\0"].map((_, i) => String.fromCharCode(view.getUint16(OUT + 2 * i, true))).join("")).toBe(`${expected}\0`);
        });
    });

    describe("LCMapString and GetStringType", () => {
        const map = (flags: number, source: string, capacity = 0x40, lcid = 0x411): string => {
            mem.fill(0xee, OUT, OUT + 16);
            error = 0;
            const result = call(locale, "LCMapStringA", lcid, flags, put(IN, source), source.length / 2, capacity && OUT, capacity);
            return `${result}/${error} ${hex(OUT, Math.max(result, 0))}`;
        };
        test("the A function works on characters", () => {
            expect(map(0x200, "828161")).toBe("3/0 826041");
            expect(map(0x200, "8361")).toBe("2/0 8361");
            expect(call(locale, "LCMapStringA", 0x411, 0x200, put(IN, BYTES), -1, 0, 0)).toBe(8);
            expect(map(0x200, "6182a062", 2)).toBe("0/122 ");
            expect(hex(OUT, 3)).toBe("41eeee");
            expect([map(0x400000, "8341"), map(0x100000, "8341"), map(0x200000, "8341")]).toEqual(["1/0 b1", "2/0 82a0", "2/0 8341"]);
        });
        test("contradicting flags are refused", () => {
            for (const flags of [0, 1, 0x101, 0x801, 0xc00000, 0x300000, 0x1000000]) {
                error = 0;
                expect([call(locale, "LCMapStringW", 0x409, flags, putWide(IN, "a"), 1, OUT, 8), error]).toEqual([0, 1004]);
            }
        });
        test("Turkish has two letters i in linguistic casing", () => {
            const wide = (flags: number, text: string, lcid: number): string => {
                const length = call(locale, "LCMapStringW", lcid, flags, putWide(IN, text), text.length, OUT, 8);
                return String.fromCharCode(...Array.from({ length }, (_, i) => view.getUint16(OUT + 2 * i, true)));
            };
            expect([wide(0x1000100, "Iİ", 0x41f), wide(0x1000200, "iı", 0x41f), wide(0x100, "Iİ", 0x41f), wide(0x1000200, "i", 0x409)]).toEqual(["ıi", "İI", "iİ", "I"]);
        });
        test("GetStringTypeA has one type for a character of two bytes", () => {
            expect(call(locale, "GetStringTypeA", 0x411, 1, put(IN, "8361610a"), 4, OUT)).toBe(1);
            expect(hex(OUT, 8)).toBe("000382032802eeee");
        });
    });

    test("the environment block has room for every byte", () => {
        const block: number[] = [];
        system.process = { environment: new Map([["A", TEXT], ["B", "2"]]), allocateMemory: (size: number) => { block.push(size); return OUT; } };
        expect(call(environment, "GetEnvironmentStrings")).toBe(OUT);
        expect(block).toEqual([2 + 7 + 1 + 4 + 1]);
        expect(hex(OUT, 16)).toBe(`413d${BYTES}00423d320000ee`);
    });

    test("registry names and values are counted in bytes", () => {
        const registry = new Advapi32();
        registry.initialize({ resourceProvider: { getKernelObject: () => null } } as never);
        const HKDD = 0x80000006, COUNT = 0x14000, SIZE = 0x14010;
        const { registry: store } = system;
        system.registry = { ...store, enumSubKeys: () => [TEXT], enumValues: () => [{ name: TEXT, type: "REG_SZ", data: TEXT }], getValue: () => ({ type: "REG_SZ", data: TEXT }) };
        try {
            const count = (address: number, value?: number): number => value === undefined ? view.getUint32(address, true) : (view.setUint32(address, value, true), 0);
            count(COUNT, 7);
            expect([call(registry.exports, "RegEnumKeyExA", HKDD, 0, OUT, COUNT, 0, 0, 0, 0), count(COUNT)]).toEqual([234, 7]);
            count(COUNT, 8);
            expect([call(registry.exports, "RegEnumKeyExA", HKDD, 0, OUT, COUNT, 0, 0, 0, 0), count(COUNT), hex(OUT, 8)]).toEqual([0, 7, `${BYTES}00`]);
            expect([call(registry.exports, "RegEnumKeyA", HKDD, 0, OUT, 7), call(registry.exports, "RegEnumKeyA", HKDD, 0, OUT, 8)]).toEqual([234, 0]);
            count(COUNT, 7);
            expect([call(registry.exports, "RegQueryValueA", HKDD, 0, OUT, COUNT), count(COUNT)]).toEqual([234, 8]);
            // A name that does not fit keeps its count; type and data come nevertheless.
            count(COUNT, 7); count(SIZE, 8);
            mem.fill(0xee, OUT, OUT + 16);
            expect([call(registry.exports, "RegEnumValueA", HKDD, 0, IN, COUNT, 0, 0, OUT, SIZE), count(COUNT), count(SIZE), hex(OUT, 8)]).toEqual([234, 7, 8, `${BYTES}00`]);
            // Data that does not fit leaves the name alone.
            count(COUNT, 8); count(SIZE, 7);
            mem.fill(0xee, IN, IN + 16);
            expect([call(registry.exports, "RegEnumValueA", HKDD, 0, IN, COUNT, 0, 0, OUT, SIZE), count(COUNT), count(SIZE), hex(IN, 2)]).toEqual([234, 8, 8, "eeee"]);
            count(SIZE, 8);
            expect([call(registry.exports, "RegEnumValueA", HKDD, 0, IN, COUNT, 0, 0, OUT, SIZE), count(COUNT), hex(IN, 8)]).toEqual([0, 7, `${BYTES}00`]);
        } finally { system.registry = store; }
    });

    describe("GDI", () => {
        const drawn: [number, string][] = [];
        const context = { font: "16px font", measureText: (text: string) => ({ width: [...text].reduce((sum, char) => sum + (char.charCodeAt(0) < 0x80 ? 8 : 16), 0) }) };
        const state = { textAlign: 0, fontSize: 16 };
        beforeEach(() => {
            drawn.length = 0;
            system.gdiContext = {
                hdcStates: new Map([[1, state]]), getDC: () => context, getMeasureContext: () => context, getSelectedFontFace: () => "", getClip: () => null,
                textOut: (_hdc: number, x: number, _y: number, text: string) => { drawn.push([x, text]); return true; },
            };
        });
        const painting = createPaintingExports();

        test("GetTextExtentExPointA has an extent and a count for every byte", () => {
            const FIT = 0x14000, SIZE = 0x14010;
            put(IN, BYTES);
            const fit = (limit: number): number => {
                expect(call(painting, "GetTextExtentExPointA", 1, IN, 7, limit, FIT, OUT, SIZE)).toBe(1);
                return view.getInt32(FIT, true);
            };
            expect([20, 30, 100].map(fit)).toEqual([2, 3, 7]);
            expect(Array.from({ length: 7 }, (_, i) => view.getInt32(OUT + 4 * i, true))).toEqual([16, 16, 24, 40, 40, 56, 56]);
            expect(view.getInt32(SIZE, true)).toBe(56);
        });

        test("GetTextExtentPoint32A takes a count of bytes", () => {
            put(IN, BYTES);
            expect([2, 3, 5, 7].map(count => { call(painting, "GetTextExtentPoint32A", 1, IN, count, OUT); return view.getInt32(OUT, true); })).toEqual([16, 24, 40, 56]);
        });

        test("ExtTextOutA has a distance for every byte", () => {
            put(IN, BYTES);
            for (let i = 0; i < 7; i++) view.setInt32(OUT + 4 * i, 1 << i, true);
            expect(extTextOut([1, 0, 0, 0, 0, IN, 7, OUT], false)).toBe(1);
            expect(drawn).toEqual([[0, "表"], [3, "a"], [7, "あ"], [31, "能"]]);
        });
    });

    describe("WM_CHAR", () => {
        const WM_KEYDOWN = 0x100, WM_CHAR = 0x102, HWND = 0x777, VK_Q = 0x51;
        const posted: number[][] = [];
        const window = (unicode: boolean): WindowInfo => {
            const made = { handle: HWND, title: "", style: 0, x: 0, y: 0, width: 9, height: 9, children: [], visible: true, wndProc: 0, unicode, isSystemControl: true, systemControlClass: "Edit" } as WindowInfo;
            windows.set(HWND, made);
            return made;
        };
        const press = (text: string): number[] => {
            posted.length = 0;
            system.inputManager = { getKeyState: () => 0, getKeyDownText: () => text.charCodeAt(0) };
            system.windowManager = { postMessage: (hwnd: number, message: number, code: number) => { posted.push([hwnd, message, code]); }, getFocusHwnd: () => 0, invalidateWindow() {} };
            expect(translateKeyMessage(HWND, WM_KEYDOWN, VK_Q, 1)).toBe(true);
            expect(posted.every(([hwnd, message]) => hwnd === HWND && message === WM_CHAR)).toBe(true);
            return posted.map(([, , code]) => code!);
        };
        afterEach(() => { windows.delete(HWND); });

        test("an ANSI window gets a message for each byte, a Unicode window the unit", () => {
            window(false);
            expect([press("я"), press("ｱ"), press("q")]).toEqual([[0x84, 0x91], [0xb1], [0x71]]);
            window(true);
            expect(press("я")).toEqual([0x44f]);
            config.ansiCodePage = 1251;
            expect(press("я")).toEqual([0x44f]);
            window(false);
            expect(press("я")).toEqual([0xff]);
        });

        test("a character outside of the page falls back to the US key in an ANSI window only", () => {
            config.ansiCodePage = 1252;
            expect([[...keyDownChars(0x44f, VK_Q, false, false, false)], [...keyDownChars(0x44f, VK_Q, false, false, true)]]).toEqual([[0x71], [0x44f]]);
        });

        test("an edit control puts the two bytes together", () => {
            const edit = window(false), type = (code: number): void => { handleEditMessage(edit, WM_CHAR, code, 0, mem); };
            for (const code of [0x84, 0x91, 0x41, 0xb1]) type(code);
            expect(edit.title).toBe("яAｱ");
            type(0x84);
            expect(edit.title).toBe("яAｱ");
            type(0x84);
            config.ansiCodePage = 1251;
            type(0xff);
            expect(edit.title).toBe("яAｱтя");
            handleEditMessage(edit, WM_CHAR, 0x44f, 0, mem, "wide");
            expect(edit.title).toBe("яAｱтяя");
        });
    });
});
