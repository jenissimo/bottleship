/** Window classes on both ABIs (src/worker/winapi/user32/classes.ts). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
    captureUser32Classes, findWindowClass, getWindowClass, registerBuiltinClass, resetUser32Classes, restoreUser32Classes,
} from "../../src/worker/modules/user32/class";
import { windows as windowTable } from "../../src/worker/modules/user32/shared-state";
import { guestRigs, type GuestRig } from "./helpers/both-abis";

const FIELDS = ["style", "proc", "classExtra", "windowExtra", "module", "icon", "cursor", "brush", "menu", "name", "smallIcon"] as const;
type Field = typeof FIELDS[number];
/** Where the fields of WNDCLASS and WNDCLASSEX are, and the size of the structure. */
const PLAIN = { 4: [0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40], 8: [0, 8, 16, 20, 24, 32, 40, 48, 56, 64, 72] };
const EXTENDED = { 4: [4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44], 8: [4, 8, 16, 20, 24, 32, 40, 48, 56, 64, 72] };
const SIZE = { 4: 48, 8: 80 };
const WORDS: readonly Field[] = ["style", "classExtra", "windowExtra"];

const CS_GLOBALCLASS = 0x4000, CS_DBLCLKS = 8, WS_POPUP = 0x80000000;
const PROGRAM = 0x400000, LIBRARY = 0x10000000, ELSEWHERE = 0x20000000;
const INVALID_PARAMETER = 87, INSUFFICIENT_BUFFER = 122, NOACCESS = 998, INVALID_WINDOW = 1400, CANNOT_FIND = 1407,
    ALREADY_EXISTS = 1410, DOES_NOT_EXIST = 1411, HAS_WINDOWS = 1412, INVALID_INDEX = 1413;

describe("window classes on both ABIs", () => {
    for (const [abi, create] of guestRigs()) describe(abi, () => {
        let rig: GuestRig;
        beforeEach(() => { rig = create(); });
        afterEach(() => { for (const { hwnd } of rig.windows.getAllWindows()) rig.call("DestroyWindow", hwnd); });

        const text = (value: string, wide = false) => rig.data([...value + "\0"].flatMap(c => wide ? [c.charCodeAt(0), 0] : c.charCodeAt(0)));
        const at = (address: number, field: Field, extended: boolean) =>
            address + (extended ? EXTENDED : PLAIN)[rig.memory.pointerSize][FIELDS.indexOf(field)]!;
        const read = (address: number, field: Field, extended: boolean) =>
            WORDS.includes(field) ? rig.memory.u32(at(address, field, extended)) : rig.memory.pointer(at(address, field, extended));

        function describeClass(name: string | number, values: Partial<Record<Exclude<Field, "name">, number>> = {}, { extended = false, wide = false, size = SIZE[rig.memory.pointerSize] } = {}): number {
            const address = rig.data(80);
            for (const [field, value] of Object.entries(values) as [Field, number][]) {
                if (WORDS.includes(field)) rig.memory.setU32(at(address, field, extended), value);
                else rig.memory.setPointer(at(address, field, extended), value);
            }
            rig.memory.setPointer(at(address, "name", extended), typeof name === "number" ? name : text(name, wide));
            if (extended) rig.memory.setU32(address, size);
            return address;
        }
        const register = (name: string, values: Parameters<typeof describeClass>[1] = {}) => rig.call("RegisterClassA", describeClass(name, values));
        const window = (name: string | number, module = 0) =>
            rig.call("CreateWindowExA", 0, typeof name === "number" ? name : text(name), 0, WS_POPUP, 0, 0, 10, 10, 0, 0, module, 0);
        const failure = (result: number) => { expect(result).toBe(0); return rig.lastError(); };
        /** The menu tells one class from another. */
        function menuOf(name: string, module: number): number {
            const info = rig.data(80);
            return rig.call("GetClassInfoA", module, text(name), info) ? read(info, "menu", false) : -failure(0);
        }

        for (const wide of [false, true]) for (const extended of [false, true]) test(`GetClassInfo${extended ? "Ex" : ""}${wide ? "W" : "A"} tells what the class was registered with`, () => {
            const suffix = (extended ? "Ex" : "") + (wide ? "W" : "A");
            const values = {
                style: 0x2b, proc: 0x405000, classExtra: 4, windowExtra: 12, icon: 0x10003, cursor: 0x10005, brush: 6, menu: 0x65,
                ...extended && { smallIcon: 0x10007 },
            };
            const atom = rig.call("RegisterClass" + suffix, describeClass("Täfel", { ...values, module: LIBRARY }, { extended, wide }));
            expect(atom).toBeGreaterThanOrEqual(0xc000);
            // Neither the size nor what follows the structure belongs to the answer.
            const info = rig.data(new Uint8Array(96).fill(0xee)), asked = text("tÄFEL", wide);
            expect(rig.call("GetClassInfo" + suffix, LIBRARY + 0x1234, asked, info)).toBe(atom);
            for (const [field, value] of Object.entries(values) as [Field, number][]) expect([field, read(info, field, extended)]).toEqual([field, value]);
            expect([read(info, "module", extended), read(info, "name", extended)]).toEqual([LIBRARY + 0x1234, asked]);
            if (extended) expect(rig.memory.u32(info)).toBe(0xeeeeeeee);
            expect(rig.memory.u8(info + (extended ? SIZE[rig.memory.pointerSize] : at(0, "name", false) + rig.memory.pointerSize))).toBe(0xee);
            // The atom stands for the name.
            expect(rig.call("GetClassInfo" + suffix, LIBRARY, atom, info)).toBe(atom);
        });

        test("a handle keeps its sign, and the large icon stands in for a small one", () => {
            rig.call("RegisterClassExA", describeClass("Panel", { icon: -7, cursor: -5 }, { extended: true }));
            const info = rig.data(80);
            rig.call("GetClassInfoExA", PROGRAM, text("Panel"), info);
            for (const [field, handle] of [["icon", -7], ["smallIcon", -7], ["cursor", -5]] as const) {
                expect([field, rig.memory.i32(at(info, field, true))]).toEqual([field, handle]);
                if (rig.memory.pointerSize === 8) expect(rig.memory.i32(at(info, field, true) + 4)).toBe(-1);
            }
        });

        test("RegisterClass refuses what Windows refuses", () => {
            expect(failure(rig.call("RegisterClassA", 0))).toBe(NOACCESS);
            for (const values of [{ classExtra: -1 }, { windowExtra: -1 }, { classExtra: 4097 }, { windowExtra: 4097 }]) expect(failure(register("Panel", values))).toBe(INVALID_PARAMETER);
            for (const name of ["", 0]) expect(failure(rig.call("RegisterClassA", describeClass(name)))).toBe(INVALID_PARAMETER);
            for (const change of [-1, 1]) {
                const size = SIZE[rig.memory.pointerSize] + change;
                expect(failure(rig.call("RegisterClassExA", describeClass("Panel", {}, { extended: true, size })))).toBe(INVALID_PARAMETER);
            }
            expect(register("Panel", { classExtra: 4096, windowExtra: 4096 })).not.toBe(0);
            expect(failure(rig.call("GetClassInfoExA", PROGRAM, text("Panel"), 0))).toBe(NOACCESS);
            expect(rig.call("GetClassInfoA", PROGRAM, text("Panel"), 0)).not.toBe(0);
        });

        test("a name belongs to one class of a module, and no module means the program", () => {
            expect(register("Panel", { menu: 1 })).not.toBe(0);
            expect(failure(register("PANEL", { module: PROGRAM }))).toBe(ALREADY_EXISTS);
            expect(register("Panel", { module: LIBRARY, menu: 2 })).not.toBe(0);
            expect(failure(register("Panel", { module: LIBRARY + 0x20 }))).toBe(ALREADY_EXISTS);
            expect([menuOf("Panel", PROGRAM), menuOf("Panel", LIBRARY)]).toEqual([1, 2]);
            // GetClassInfo without a module knows only the classes of USER32.
            expect([menuOf("Panel", 0), menuOf("Panel", ELSEWHERE)]).toEqual([-DOES_NOT_EXIST, -DOES_NOT_EXIST]);
            expect(rig.call("UnregisterClassA", text("Panel"), PROGRAM)).toBe(1);
            expect([menuOf("Panel", PROGRAM), menuOf("Panel", LIBRARY)]).toEqual([-DOES_NOT_EXIST, 2]);
            expect(register("Panel", { menu: 3 })).not.toBe(0);
            expect(menuOf("Panel", PROGRAM)).toBe(3);
        });

        test("a global class serves every module that has none of its own", () => {
            expect(register("Panel", { style: CS_GLOBALCLASS, module: LIBRARY, menu: 1 })).not.toBe(0);
            expect(failure(register("Panel", { style: CS_GLOBALCLASS, module: PROGRAM }))).toBe(ALREADY_EXISTS);
            expect([menuOf("Panel", PROGRAM), menuOf("Panel", ELSEWHERE), menuOf("Panel", 0)]).toEqual([1, 1, 1]);
            expect(register("Panel", { module: PROGRAM, menu: 2 })).not.toBe(0);
            expect([menuOf("Panel", PROGRAM), menuOf("Panel", ELSEWHERE)]).toEqual([2, 1]);
            // The module of the global class can have one for itself, too.
            expect(register("Panel", { module: LIBRARY, menu: 3 })).not.toBe(0);
            expect(menuOf("Panel", LIBRARY)).toBe(3);
            // The flag counts only when the class is registered.
            const hwnd = window("Panel", ELSEWHERE);
            rig.call("SetClassLongA", hwnd, -26, 0);
            expect(menuOf("Panel", 0x30000000)).toBe(1);
        });

        test("a class of the program hides one of USER32 until it is unregistered", () => {
            const info = rig.data(80);
            const button = rig.call("GetClassInfoA", 0, text("BUTTON"), info);
            expect(button).toBeGreaterThanOrEqual(0xc000);
            expect([read(info, "style", false) & CS_DBLCLKS, read(info, "module", false)]).toEqual([CS_DBLCLKS, 0]);
            // This i386 guest has no code for the exports of USER32.
            if (abi === "AMD64") expect(read(info, "proc", false)).not.toBe(0);
            expect(failure(register("Button", { style: CS_GLOBALCLASS }))).toBe(ALREADY_EXISTS);
            expect(register("Button", { menu: 1 })).not.toBe(0);
            expect([menuOf("Button", PROGRAM), menuOf("Button", LIBRARY), menuOf("Button", 0)]).toEqual([1, 0, 0]);
            expect(rig.call("UnregisterClassA", text("button"), 0)).toBe(1);
            expect(rig.call("GetClassInfoA", PROGRAM, text("Button"), info)).toBe(button);
            expect(failure(rig.call("UnregisterClassA", text("Button"), 0))).toBe(DOES_NOT_EXIST);
            // The controls of USER32 do not work for AMD64 programs yet.
            const control = window("BUTTON");
            if (abi === "AMD64") expect(failure(control)).toBe(CANNOT_FIND);
            else expect(windowTable.get(control)!.nativeClassName).toBe("Button");
        });

        test("UnregisterClass takes a name or an atom, but not while a window has the class", () => {
            const atom = register("Panel");
            expect(failure(rig.call("UnregisterClassA", text("Panes"), 0))).toBe(DOES_NOT_EXIST);
            expect(failure(rig.call("UnregisterClassA", text("Panel"), LIBRARY))).toBe(DOES_NOT_EXIST);
            const hwnd = window("Panel");
            expect(failure(rig.call("UnregisterClassA", atom, PROGRAM))).toBe(HAS_WINDOWS);
            rig.call("DestroyWindow", hwnd);
            expect(rig.call("UnregisterClassW", atom, PROGRAM)).toBe(1);
            expect(failure(rig.call("UnregisterClassA", atom, PROGRAM))).toBe(DOES_NOT_EXIST);
        });

        test("CreateWindowEx takes the class of the given module, or else the newest one", () => {
            const [own, foreign] = [register("Panel", { style: 1 }), register("Panel", { style: 2, module: LIBRARY })];
            const classOf = (hwnd: number) => [rig.call("GetClassLongA", hwnd, -32), rig.windows.getWindow(hwnd)!.wndClass.style];
            expect(classOf(window("panel", PROGRAM))).toEqual([own, 1]);
            expect(classOf(window("panel", LIBRARY))).toEqual([foreign, 2]);
            expect(classOf(window(own, PROGRAM))).toEqual([own, 1]);
            expect(classOf(window("Panel"))).toEqual([foreign, 2]);
            expect(failure(window("Panel", ELSEWHERE))).toBe(CANNOT_FIND);
            for (const name of ["", 0, 0xc777]) expect(failure(window(name))).toBe(CANNOT_FIND);
        });

        test("GetClassLong and SetClassLong reach every value of the class", () => {
            const values = { style: 1, proc: 0, classExtra: 8, windowExtra: 4, module: PROGRAM, icon: 0x10003, cursor: 0x10005, brush: 6, menu: 0x65, smallIcon: 0x10007 };
            const atom = rig.call("RegisterClassExA", describeClass("Panel", values, { extended: true }));
            const hwnd = window("Panel"), sibling = window("Panel");
            const LONGS = { style: -26, proc: -24, classExtra: -20, windowExtra: -18, module: -16, icon: -14, cursor: -12, brush: -10, menu: -8, smallIcon: -34 };
            for (const [field, index] of Object.entries(LONGS) as [keyof typeof LONGS, number][]) {
                const value = values[field];
                for (const name of ["GetClassLongA", "GetClassLongPtrW"]) expect([field, rig.call(name, hwnd, index)]).toEqual([field, value]);
                if (field === "classExtra") {
                    expect(failure(rig.call("SetClassLongA", hwnd, index, 4))).toBe(INVALID_PARAMETER);
                    continue;
                }
                expect([field, rig.call("SetClassLongW", hwnd, index, 0x40)]).toEqual([field, value]);
                expect([field, rig.call("SetClassLongPtrA", hwnd, index, 0x48)]).toEqual([field, 0x40]);
                expect([field, rig.call("GetClassLongA", sibling, index)]).toEqual([field, 0x48]);
            }
            expect(rig.call("GetClassLongA", hwnd, -32)).toBe(atom);
            if (rig.memory.pointerSize === 8) {
                rig.call("SetClassLongPtrA", hwnd, -16, 0x7ff612340000);
                expect(rig.pointer("GetClassLongPtrA", hwnd, -16)).toBe(0x7ff612340000);
            }
            // Double clicks are up to the window manager.
            expect(rig.windows.getWindow(sibling)!.wndClass).toMatchObject({ style: 0x48, hbrBackground: 0x48 });
            expect(failure(rig.call("SetClassLongA", hwnd, -18, 4097))).toBe(INVALID_PARAMETER);
            for (const index of [-32, -33, 0]) expect(failure(rig.call("SetClassLongA", hwnd, index, 1))).toBe(INVALID_INDEX);
            for (const index of [-33, 0]) expect(failure(rig.call("GetClassLongA", hwnd, index))).toBe(INVALID_INDEX);
            expect(failure(rig.call("GetClassLongA", 0x1234, -26))).toBe(INVALID_WINDOW);
            expect(failure(rig.call("SetClassLongA", 0x1234, -26, 0))).toBe(INVALID_WINDOW);
        });

        test("a class can have another procedure for its next window", () => {
            const first = rig.window({ procedure: () => undefined }), procedure = windowTable.get(first)!.wndProc;
            expect(rig.call("SetClassLongPtrA", first, -24, 0)).toBe(procedure);
            expect([first, window("Listening")].map(hwnd => windowTable.get(hwnd)!.wndProc)).toEqual([procedure, 0]);
        });

        if (abi === "i386") test("FindWindow does not find a window whose class we do not know", () => {
            const hwnd = window("Static"), buffer = rig.data(16);
            expect(rig.call("FindWindowA", text("static"), 0)).toBe(hwnd);
            Object.assign(windowTable.get(hwnd)!, { classId: undefined, nativeClassName: undefined, systemControlClass: undefined });
            expect(rig.call("FindWindowA", text("static"), 0)).toBe(0);
            expect(rig.call("GetClassNameA", hwnd, buffer, 16)).toBe(6);
        });

        test("GetClassName tells the registered name and cuts it to the buffer", () => {
            register("Täfel");
            const hwnd = window("TÄFEL"), buffer = rig.data(new Uint8Array(32).fill(0xee));
            const bytes = (count: number) => [...rig.memory.bytes(buffer, count)];
            expect(rig.call("GetClassNameA", hwnd, buffer, 32)).toBe(5);
            expect(bytes(7)).toEqual([0x54, 0xe4, 0x66, 0x65, 0x6c, 0, 0xee]);
            expect(rig.call("GetClassNameA", hwnd, buffer, 3)).toBe(2);
            expect(bytes(4)).toEqual([0x54, 0xe4, 0, 0x65]);
            expect(rig.call("GetClassNameW", hwnd, buffer, 3)).toBe(2);
            expect(bytes(8)).toEqual([0x54, 0, 0xe4, 0, 0, 0, 0xee, 0xee]);
            expect(rig.call("GetClassNameW", hwnd, buffer, 1)).toBe(0);
            expect(bytes(2)).toEqual([0, 0]);
            expect(failure(rig.call("GetClassNameA", hwnd, buffer, 0))).toBe(INSUFFICIENT_BUFFER);
            expect(failure(rig.call("GetClassNameA", 0x1234, buffer, 8))).toBe(INVALID_WINDOW);
        });

        test("a savestate brings the classes back", () => {
            const [own, foreign] = [register("Panel", { menu: 1 }), register("Panel", { menu: 2, module: LIBRARY })];
            const common = register("Common", { style: CS_GLOBALCLASS, menu: 3 });
            registerBuiltinClass("SysPager", { cbWndExtra: 4 });
            const button = findWindowClass("Button", 0)!.atom;
            const saved = structuredClone(captureUser32Classes());
            expect(new Map(saved.byName).get("panel")).toBe(foreign);
            expect(saved.appRegistered).toEqual(["panel", "common"]);
            resetUser32Classes();
            expect(menuOf("Panel", PROGRAM)).toBe(-DOES_NOT_EXIST);
            restoreUser32Classes(saved);
            expect([menuOf("Panel", PROGRAM), menuOf("Panel", LIBRARY), menuOf("Common", ELSEWHERE)]).toEqual([1, 2, 3]);
            expect([own, foreign, common, button].map(atom => getWindowClass(atom)?.className)).toEqual(["Panel", "Panel", "Common", "Button"]);
            expect(findWindowClass("syspager", ELSEWHERE)?.cbWndExtra).toBe(4);
            expect(register("Next")).toBeGreaterThan(common);
        });
    });
});
