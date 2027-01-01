/** Unit coverage for small USER32 API contracts: arity, keyboard translation, menus. */
import { describe, expect, test } from "bun:test";
import { user32Module } from "../../src/worker/api/user32.api";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { createMenuExports, getMenuItems, resetMenuState } from "../../src/worker/modules/user32/menu";
import { createSystemExports } from "../../src/worker/modules/user32/system";

const mem = new Uint8Array(0x20000);
const system = createSystemExports();
const menu = createMenuExports();
const callSystem = (name: string, args: number[]): number => {
    Mem.bind(() => mem);
    return system[name]!({} as any, mem, args) as number;
};
const callMenu = (name: string, args: number[]): number => {
    Mem.bind(() => mem);
    return menu[name]!({} as any, mem, args) as number;
};

describe("USER32 API descriptors", () => {
    test("publish the native argument counts", () => {
        const arity = (name: string) => user32Module.functions.find(fn => fn.name === name)?.params.length;
        expect(arity("ToAsciiEx")).toBe(6);
        expect(arity("IsCharLowerA")).toBe(1);
        expect(arity("IsMenu")).toBe(1);
        expect(arity("CharPrevA")).toBe(2);
    });
});

describe("CharPrevA", () => {
    test("steps one byte back and stops at the start of the string", () => {
        const start = 0x3000;
        expect(callSystem("CharPrevA", [start, start + 5])).toBe(start + 4);
        expect(callSystem("CharPrevA", [start, start + 1])).toBe(start);
        expect(callSystem("CharPrevA", [start, start])).toBe(start);
    });

    test("compares the pointers unsigned", () => {
        const start = 0x80001000;
        expect(callSystem("CharPrevA", [start | 0, (start + 3) | 0])).toBe(start + 2);
    });
});

describe("ToAsciiEx", () => {
    test("translates through the current keyboard layout and preserves the WORD result", () => {
        const result = 0x1000;
        const state = 0x2000;
        mem.fill(0, state, state + 256);

        expect(callSystem("ToAsciiEx", [0x41, 0x1e, state, result, 0, 0])).toBe(1);
        expect(mem[result]).toBe("a".charCodeAt(0));
        expect(mem[result + 1]).toBe(0);

        mem[state + 0x10] = 0x80; // VK_SHIFT down
        expect(callSystem("ToAsciiEx", [0x41, 0x1e, state, result, 1, 0])).toBe(1);
        expect(mem[result]).toBe("A".charCodeAt(0));
        expect(callSystem("ToAsciiEx", [0x70, 0x3b, state, result, 0, 0])).toBe(0);
    });
});

describe("IsCharLowerA", () => {
    test("recognizes lower-case ANSI characters only", () => {
        expect(callSystem("IsCharLowerA", ["a".charCodeAt(0)])).toBe(1);
        expect(callSystem("IsCharLowerA", ["A".charCodeAt(0)])).toBe(0);
        expect(callSystem("IsCharLowerA", ["7".charCodeAt(0)])).toBe(0);
        expect(callSystem("IsCharLowerA", ["?".charCodeAt(0)])).toBe(0);
    });
});

describe("IsMenu", () => {
    test("only recognizes live USER32 menu handles", () => {
        resetMenuState();
        const hMenu = callMenu("CreateMenu", []);
        const hPopup = callMenu("CreatePopupMenu", []);
        expect(callMenu("IsMenu", [hMenu])).toBe(1);
        expect(callMenu("IsMenu", [hPopup])).toBe(1);
        expect(callMenu("IsMenu", [0])).toBe(0);
        expect(callMenu("IsMenu", [0xdecafbad])).toBe(0);

        expect(callMenu("DestroyMenu", [hMenu])).toBe(1);
        expect(callMenu("IsMenu", [hMenu])).toBe(0);
    });
});

describe("InsertMenu", () => {
    test("builds a positioned popup and inserts a Unicode item by command", () => {
        resetMenuState();
        const root = callMenu("CreateMenu", []);
        const popup = callMenu("CreatePopupMenu", []);
        const ansi = 0x11000;
        const unicode = 0x11100;
        mem.set(new TextEncoder().encode("&Game\0"), ansi);
        Mem.bind(() => mem);
        Mem.writeUint16(unicode, 0x5C0D);
        Mem.writeUint16(unicode + 2, 0);

        expect(callMenu("InsertMenuA", [root, -1, 0x0410, popup, ansi])).toBe(1);
        expect(callMenu("InsertMenuA", [popup, -1, 0x0400, 7, ansi])).toBe(1);
        expect(callMenu("InsertMenuW", [root, 7, 0, 9, unicode])).toBe(1);
        expect(callMenu("GetSubMenu", [root, 0])).toBe(popup);
        expect(getMenuItems(root)[0]?.text).toBe("&Game");
        expect(getMenuItems(popup).map(({ id, text }) => [id, text])).toEqual([[9, "對"], [7, "&Game"]]);
        expect(callMenu("CheckMenuItem", [popup, 9, 8])).toBe(0);
        expect(callMenu("GetMenuState", [popup, 9, 0])).toBe(8);
        expect(callMenu("ModifyMenuA", [root, 9, 0, 10, ansi])).toBe(1);
        expect(callMenu("ModifyMenuW", [root, 0, 0x410, popup, unicode])).toBe(1);
        expect(callMenu("ModifyMenuW", [root, 8, 0x400, 11, unicode])).toBe(0);
        expect(getMenuItems(root)[0]?.text).toBe("對");
        expect(getMenuItems(popup).map(({ id, text }) => [id, text])).toEqual([[10, "&Game"], [7, "&Game"]]);
    });
});

test("InsertMenuA displays a CP950 label", () => {
    resetMenuState();
    const config = EmulatorConfig.getInstance();
    const codePage = config.ansiCodePage;
    try {
        config.ansiCodePage = 950;
        const root = callMenu("CreateMenu", []);
        const address = 0x11200;
        mem.set(Uint8Array.of(0xb9, 0x43, 0xc0, 0xb8, 0), address);
        expect(callMenu("InsertMenuA", [root, -1, 0x0400, 1, address])).toBe(1);
        expect(getMenuItems(root)[0]?.text).toBe("\u904a\u6232");
    } finally {
        config.ansiCodePage = codePage;
    }
});
