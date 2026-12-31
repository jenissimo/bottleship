/** Window classes (Wine win32u/class.c, server/class.c and user32/tests/class.c). */
import {
    ERROR_CLASS_ALREADY_EXISTS, ERROR_CLASS_DOES_NOT_EXIST, ERROR_CLASS_HAS_WINDOWS, ERROR_INSUFFICIENT_BUFFER,
    ERROR_INVALID_INDEX, ERROR_INVALID_PARAMETER, ERROR_INVALID_WINDOW_HANDLE, ERROR_NOACCESS,
} from "../../core/thunking/thunk-errors";
import {
    addWindowClass, classProcedure, dropWindowClass, findWindowClass, getWindowClass, isClassTaken, windowClassName, windowClassOf, type User32ClassInfo,
} from "../../modules/user32/class";
import { windows } from "../../modules/user32/shared-state";
import { ansiAndWide, fail, readHandle, readText, writeText, type Guest, type SharedExports } from "../guest";
import { struct } from "../struct";
import type { UserGuest } from "./user-guest";

const FIELDS = {
    style: "u32", lpfnWndProc: "ptr", cbClsExtra: "i32", cbWndExtra: "i32", hInstance: "ptr", hIcon: "ptr", hCursor: "ptr",
    hbrBackground: "ptr", lpszMenuName: "ptr", lpszClassName: "ptr",
} as const;
const WNDCLASS = struct(FIELDS), WNDCLASSEX = struct({ cbSize: "u32", ...FIELDS, hIconSm: "ptr" });

const CS_GLOBALCLASS = 0x4000, MAX_EXTRA_BYTES = 4096, MAX_NAME_LENGTH = 255;
/** GetClassInfo looks for the classes of USER32 itself when it gets no module. No program has this one. */
const USER32 = -1;

/** What a class name parameter names: text, the atom of a class or MAKEINTATOM. No class has an empty name. */
export function classNameAt(guest: Guest, address: number, wide: boolean): string {
    if (address > 0xffff) return readText(guest.memory, address, wide, MAX_NAME_LENGTH + 1) ?? "";
    return getWindowClass(address)?.className ?? (address === 0 ? "" : `#${address}`);
}

const admits = (bytes: number): boolean => bytes >= 0 && bytes <= MAX_EXTRA_BYTES;

const register = (wide: boolean, extended: boolean) => (guest: UserGuest, address: number): number => {
    if (address === 0) return fail(guest, ERROR_NOACCESS);
    const { memory } = guest, at = (extended ? WNDCLASSEX : WNDCLASS)[memory.pointerSize];
    const handle = (field: "hIcon" | "hCursor" | "hbrBackground") => readHandle(memory, address + at[field]);
    const className = classNameAt(guest, memory.pointer(address + at.lpszClassName), wide);
    const cbClsExtra = memory.i32(address + at.cbClsExtra), cbWndExtra = memory.i32(address + at.cbWndExtra);
    if ((extended && memory.u32(address) !== at.size) || !admits(cbClsExtra) || !admits(cbWndExtra) || className === "") {
        return fail(guest, ERROR_INVALID_PARAMETER);
    }
    const style = memory.u32(address + at.style), global = (style & CS_GLOBALCLASS) !== 0;
    const hInstance = memory.pointer(address + at.hInstance) || guest.mainModule();
    if (isClassTaken(className, hInstance, global)) return fail(guest, ERROR_CLASS_ALREADY_EXISTS);
    return addWindowClass(guest.windows, {
        className, style, lpfnWndProc: memory.pointer(address + at.lpfnWndProc), cbClsExtra, cbWndExtra, hInstance,
        hIcon: handle("hIcon"), hCursor: handle("hCursor"), hbrBackground: handle("hbrBackground"),
        lpszMenuName: memory.pointer(address + at.lpszMenuName), appRegistered: true, global, wide,
        hIconSm: extended ? readHandle(memory, address + WNDCLASSEX[memory.pointerSize].hIconSm) : 0,
    });
};

/** Windows does not look at cbSize here, and programs leave it unset. */
const query = (wide: boolean, extended: boolean) => (guest: UserGuest, instance: number, name: number, address: number): number => {
    if (extended && address === 0) return fail(guest, ERROR_NOACCESS);
    const found = findWindowClass(classNameAt(guest, name, wide), instance || USER32);
    if (found === undefined) return fail(guest, ERROR_CLASS_DOES_NOT_EXIST);
    if (address !== 0) {
        const { memory } = guest, at = (extended ? WNDCLASSEX : WNDCLASS)[memory.pointerSize];
        const set = (field: keyof typeof FIELDS, value: number) => memory.setPointer(address + at[field], value);
        memory.setU32(address + at.style, found.style);
        set("lpfnWndProc", classProcedure(found, wide));
        memory.setU32(address + at.cbClsExtra, found.cbClsExtra);
        memory.setU32(address + at.cbWndExtra, found.cbWndExtra);
        set("hInstance", instance);
        set("hIcon", found.hIcon | 0);
        set("hCursor", found.hCursor | 0);
        set("hbrBackground", found.hbrBackground | 0);
        set("lpszMenuName", found.lpszMenuName);
        set("lpszClassName", name);
        if (extended) memory.setPointer(address + WNDCLASSEX[memory.pointerSize].hIconSm, (found.hIconSm || found.hIcon) | 0);
    }
    return found.atom;
};

const unregister = (wide: boolean) => (guest: UserGuest, name: number, instance: number): number => {
    const found = findWindowClass(classNameAt(guest, name, wide), instance);
    if (!found?.appRegistered) return fail(guest, ERROR_CLASS_DOES_NOT_EXIST);
    for (const window of windows.values()) if (windowClassOf(window) === found) return fail(guest, ERROR_CLASS_HAS_WINDOWS);
    dropWindowClass(found);
    return 1;
};

const className = (wide: boolean) => (guest: UserGuest, hwnd: number, address: number, capacity: number): number => {
    const window = windows.get(hwnd);
    if (window === undefined) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    return capacity > 0 ? writeText(guest.memory, address, capacity, windowClassName(window) || "Static", wide) : fail(guest, ERROR_INSUFFICIENT_BUFFER);
};

type Long = "atom" | "style" | "lpfnWndProc" | "cbClsExtra" | "cbWndExtra" | "hInstance" | "hIcon" | "hIconSm" | "hCursor" | "hbrBackground" | "lpszMenuName";
const LONGS: Readonly<Record<number, Long>> = {
    [-34]: "hIconSm", [-32]: "atom", [-26]: "style", [-24]: "lpfnWndProc", [-20]: "cbClsExtra", [-18]: "cbWndExtra",
    [-16]: "hInstance", [-14]: "hIcon", [-12]: "hCursor", [-10]: "hbrBackground", [-8]: "lpszMenuName",
};
const isHandle = (field: Long): boolean => field === "hIcon" || field === "hIconSm" || field === "hCursor" || field === "hbrBackground";

function longOf(found: User32ClassInfo, field: Long): number {
    const value = (field === "hIconSm" ? found.hIconSm || found.hIcon : found[field]) ?? 0;
    return isHandle(field) ? value | 0 : value;
}

function getLong(guest: UserGuest, hwnd: number, index: number): number {
    const window = windows.get(hwnd), field = LONGS[index];
    if (window === undefined) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    if (field === undefined) return fail(guest, ERROR_INVALID_INDEX);
    const found = windowClassOf(window);
    return found === undefined ? 0 : longOf(found, field);
}

function setLong(guest: UserGuest, hwnd: number, index: number, low: number, high = 0): number {
    const window = windows.get(hwnd), field = LONGS[index];
    if (window === undefined) return fail(guest, ERROR_INVALID_WINDOW_HANDLE);
    if (field === undefined || field === "atom") return fail(guest, ERROR_INVALID_INDEX);
    if (field === "cbClsExtra" || (field === "cbWndExtra" && !admits(low))) return fail(guest, ERROR_INVALID_PARAMETER);
    const found = windowClassOf(window);
    if (found === undefined) return 0;
    const previous = longOf(found, field);
    found[field] = isHandle(field) ? low : low + high * 2 ** 32;
    const known = guest.windows.getWindow(hwnd)?.wndClass;
    if (known) {
        known.style = found.style;
        known.hbrBackground = found.hbrBackground;
    }
    return previous;
}

export const CLASS_EXPORTS: SharedExports<UserGuest> = {
    ...ansiAndWide("RegisterClass", "p:u", wide => register(wide, false)),
    ...ansiAndWide("RegisterClassEx", "p:u", wide => register(wide, true)),
    ...ansiAndWide("GetClassInfo", "ppp:u", wide => query(wide, false)),
    ...ansiAndWide("GetClassInfoEx", "ppp:u", wide => query(wide, true)),
    ...ansiAndWide("UnregisterClass", "pp:u", unregister),
    ...ansiAndWide("GetClassName", "hpi:u", className),
    ...ansiAndWide("GetClassLong", "hi:u", () => getLong),
    ...ansiAndWide("GetClassLongPtr", "hi:p", () => getLong),
    ...ansiAndWide("SetClassLong", "hiu:u", () => setLong),
    ...ansiAndWide("SetClassLongPtr", "him:p", () => setLong),
};
