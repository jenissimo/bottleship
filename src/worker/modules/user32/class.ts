/** The table of window classes. The functions of the API are in winapi/user32/classes.ts. */

import { Logger, LogCategory } from '../../core/logger';
import { System } from '../../core/system';
import type { WindowManager } from '../../runtime/windowing/window-manager';
import { resolveModuleWndProcStub, builtinSystemClasses, getBuiltinSystemClass, getDefDlgProcAddress, getDefWindowProcAddress, resetDefWindowProcCache, type BuiltinSystemClass } from './system-classes';
import { getSystemCursorHandle, IDC_ARROW } from './system-cursors';
import { pickDefined, type FieldPolicy } from '../../savestate/participant';

const CS_GLOBALCLASS = 0x4000;
/** Above the atoms of the classes of USER32 itself. */
const FIRST_CLASS_ATOM = 0xC100;

export interface User32ClassInfo {
    className: string;
    style: number;
    lpfnWndProc: number;
    cbClsExtra: number;
    cbWndExtra: number;
    /** On AMD64 a base address can have more than 32 bits. */
    hInstance: number;
    hIcon: number;
    hCursor: number;
    hbrBackground: number;
    lpszMenuName: number;
    /**
     * Registered by the program, unlike the classes of USER32 and comctl32, which are ours. Nobody but the
     * procedure of such a class paints its windows: without WM_PAINT they stay invisible.
     */
    appRegistered?: boolean;
    isBuiltinSystemClass?: boolean;
    controlClass?: string;
    externalPaintManaged?: boolean;
    atom: number;
    /** Every module can use it. CS_GLOBALCLASS decides only when the class is registered. */
    global: boolean;
    /** Its procedure takes UTF-16. */
    wide?: boolean;
    hIconSm?: number;
}

/** Registered classes by atom, the newest last. */
// @participant(user32)
const windowClasses = new Map<number, User32ClassInfo>();
// @participant(user32)
let nextClassId = FIRST_CLASS_ATOM;

/** The classes of USER32 (Button, Static, Edit...) in lower case. An entry keeps what SetClassLong changes. */
// @participant(user32)
const builtinClassInfoCache = new Map<string, User32ClassInfo>();

/** The procedures of the classes belong to the old program. */
export function resetUser32Classes(): void {
    windowClasses.clear();
    nextClassId = FIRST_CLASS_ATOM;
    builtinClassInfoCache.clear();
    resetDefWindowProcCache();
}

/** Makes the class the one that the window manager gives to the next window with this name. */
export function presentWindowClass(windows: WindowManager, info: User32ClassInfo): void {
    const known = windows.getClass(info.className);
    if (known?.wndProc === info.lpfnWndProc && known.hInstance === info.hInstance && known.style === info.style) return;
    windows.registerClass({
        name: info.className, wndProc: info.lpfnWndProc, hInstance: info.hInstance, style: info.style, hbrBackground: info.hbrBackground,
    });
}

export function addWindowClass(windows: WindowManager, given: Omit<User32ClassInfo, 'atom'>): number {
    const info = { ...given, atom: nextClassId++ };
    windowClasses.set(info.atom, info);
    presentWindowClass(windows, info);
    Logger.log(LogCategory.USER32, `Window class "${info.className}": procedure 0x${info.lpfnWndProc.toString(16)}, module 0x${info.hInstance.toString(16)}`);
    return info.atom;
}

export function dropWindowClass(info: User32ClassInfo): void {
    windowClasses.delete(info.atom);
}

/**
 * Register a built-in class if not already present (comctl32 common controls).
 *
 * hCursor defaults to IDC_ARROW because that is what the DLLs that own these classes
 * pass to RegisterClass — every comctl32 class but the hotkey and rebar ones, which
 * register a NULL cursor and must say so explicitly. A class cursor is not decoration:
 * DefWindowProc's WM_SETCURSOR is the only thing that re-shows a pointer after an app
 * SetCursor(NULL), and it does nothing at all when the class cursor is NULL.
 */
export function registerBuiltinClass(className: string, classInfo: Partial<{
    style: number;
    lpfnWndProc: number;
    cbClsExtra: number;
    cbWndExtra: number;
    hInstance: number;
    hbrBackground: number;
    hCursor: number;
    /** When set, CreateWindowEx marks the window as a JS system control. */
    controlClass?: string;
    /** A dedicated HLE subsystem owns this class's pixels. */
    externalPaintManaged?: boolean;
}>): void {
    if (isClassTaken(className, 0, true)) return;
    addWindowClass(System.getInstance().windowManager, {
        className,
        style: classInfo.style ?? 0,
        lpfnWndProc: classInfo.lpfnWndProc ?? 0,
        cbClsExtra: classInfo.cbClsExtra ?? 0,
        cbWndExtra: classInfo.cbWndExtra ?? 0,
        hInstance: classInfo.hInstance ?? 0,
        hIcon: 0,
        hCursor: classInfo.hCursor ?? getSystemCursorHandle(IDC_ARROW),
        hbrBackground: classInfo.hbrBackground ?? 0,
        lpszMenuName: 0,
        controlClass: classInfo.controlClass,
        externalPaintManaged: classInfo.externalPaintManaged,
        global: true,
    });
}

function addBuiltinSystemClass(windows: WindowManager, descr: BuiltinSystemClass, procedure: number): User32ClassInfo {
    const info: User32ClassInfo = {
        className: descr.name,
        style: descr.style,
        lpfnWndProc: procedure,
        cbClsExtra: 0,
        cbWndExtra: descr.cbWndExtra,
        hInstance: 0,
        hIcon: 0,
        hCursor: getSystemCursorHandle(descr.idcCursor),
        hbrBackground: 0,
        lpszMenuName: 0,
        isBuiltinSystemClass: true,
        atom: descr.atom,
        global: true,
    };
    builtinClassInfoCache.set(descr.name.toLowerCase(), info);
    // The dialog manager creates a `#32770` straight through WindowManager.createWindow, which makes up a class
    // without a style. Its window keeps that object, so the object is what has to become right.
    const existing = windows.getClass(descr.name);
    if (existing) {
        existing.wndProc = procedure;
        existing.style = descr.style;
    } else presentWindowClass(windows, info);
    return info;
}

/** For a program whose default window procedure is at another address than an i386 one. */
export function addBuiltinSystemClasses(windows: WindowManager, procedure: number): void {
    for (const descr of builtinSystemClasses()) addBuiltinSystemClass(windows, descr, procedure);
}

function builtinClass(name: string): User32ClassInfo | undefined {
    const known = builtinClassInfoCache.get(name.toLowerCase());
    if (known) return known;
    const descr = getBuiltinSystemClass(name);
    return descr && addBuiltinSystemClass(System.getInstance().windowManager, descr,
        descr.classProc === 'DefDlgProcA' ? getDefDlgProcAddress() : getDefWindowProcAddress());
}

export function getWindowClass(atom: number): User32ClassInfo | undefined {
    const info = windowClasses.get(atom);
    if (info) return info;
    for (const { name, atom: own } of builtinSystemClasses()) if (own === atom) return builtinClass(name);
    return undefined;
}

/** Windows compares only the upper half of a module handle, because that of a 16-bit program is an instance. */
const sameModule = (a: number, b: number): boolean => Math.floor(a / 0x10000) === Math.floor(b / 0x10000);

/**
 * The class that `name` stands for in `module`: its own one before one for everybody. No module at all
 * stands for the newest class with this name.
 */
export function findWindowClass(name: string, module: number): User32ClassInfo | undefined {
    const key = name.toLowerCase();
    let own: User32ClassInfo | undefined, common: User32ClassInfo | undefined;
    for (const info of windowClasses.values()) {
        if (info.className.toLowerCase() !== key) continue;
        if (info.global) common = info;
        else if (module === 0 || sameModule(info.hInstance, module)) own = info;
    }
    return own ?? common ?? builtinClass(key);
}

/** Whether RegisterClass must refuse the name. */
export function isClassTaken(name: string, module: number, global: boolean): boolean {
    const key = name.toLowerCase();
    if (global && getBuiltinSystemClass(key)) return true;
    for (const info of windowClasses.values()) {
        if (info.global === global && info.className.toLowerCase() === key && (global || sameModule(info.hInstance, module))) return true;
    }
    return false;
}

export function getWindowClassByName(name: string): User32ClassInfo | undefined {
    return findWindowClass(name, 0);
}

interface ClassedWindow { classId?: number; nativeClassName?: string; systemControlClass?: string }

/** Controls of a dialog know only the name of their class. */
export function windowClassOf(window: ClassedWindow): User32ClassInfo | undefined {
    if (window.classId !== undefined) return getWindowClass(window.classId);
    const name = window.nativeClassName || window.systemControlClass;
    return name ? getWindowClassByName(name) : undefined;
}

/**
 * Whether its procedure takes UTF-16. A window of a system class has the kind of the function that created
 * it. Undefined after a savestate.
 */
export function takesWideText(window: ClassedWindow & { unicode?: boolean }): boolean | undefined {
    if (window.unicode !== undefined) return window.unicode;
    const info = windowClassOf(window);
    return info?.appRegistered ? info.wide : undefined;
}

/** Of a class that we do not know it is what CreateWindowEx got. Empty for a window without either. */
export function windowClassName(window: ClassedWindow): string {
    return (window.classId === undefined ? undefined : getWindowClass(window.classId)?.className)
        ?? (window.nativeClassName || window.systemControlClass || '');
}

export const USER32_CLASS_FIELDS = {
    className: 'save', style: 'save', lpfnWndProc: 'save', cbClsExtra: 'save', cbWndExtra: 'save', hInstance: 'save',
    hIcon: 'save', hCursor: 'save', hbrBackground: 'save', lpszMenuName: 'save', appRegistered: 'save',
    isBuiltinSystemClass: 'save', controlClass: 'save', externalPaintManaged: 'save',
} as const satisfies Record<Exclude<keyof User32ClassInfo, keyof typeof UNSAVED_CLASS_FIELDS>, FieldPolicy>;

/** `wide` matters only to AMD64 programs, which have no savestates, and the large icon stands in for the small one. */
const UNSAVED_CLASS_FIELDS = {
    atom: 'derive', global: 'derive', wide: 'transient', hIconSm: 'transient',
} as const satisfies Partial<Record<keyof User32ClassInfo, FieldPolicy>>;

type SavedClassInfo = Pick<User32ClassInfo, keyof typeof USER32_CLASS_FIELDS>;

export interface User32ClassState {
    classes: Array<[number, SavedClassInfo]>;
    byName: Array<[string, number]>;
    nextClassId: number;
    appRegistered: string[];
    builtins: Array<[string, SavedClassInfo]>;
}

const savedClass = (c: SavedClassInfo): SavedClassInfo => pickDefined(c, USER32_CLASS_FIELDS);

export function captureUser32Classes(): User32ClassState {
    const named = [...windowClasses].map(([id, c]) => [c.className.toLowerCase(), id, c.appRegistered === true] as const);
    return {
        classes: [...windowClasses].map(([id, c]) => [id, savedClass(c)]),
        byName: [...new Map(named.map(([name, id]) => [name, id]))],
        nextClassId,
        appRegistered: [...new Set(named.filter(([, , own]) => own).map(([name]) => name))],
        builtins: [...builtinClassInfoCache].map(([name, c]) => [name, savedClass(c)]),
    };
}

export function restoreUser32Classes(s: User32ClassState): void {
    windowClasses.clear();
    for (const [atom, c] of s.classes) {
        windowClasses.set(atom, { ...c, atom, global: !c.appRegistered || (c.style & CS_GLOBALCLASS) !== 0 });
    }
    nextClassId = s.nextClassId;
    builtinClassInfoCache.clear();
    for (const [name, c] of s.builtins) builtinClassInfoCache.set(name, { ...c, atom: getBuiltinSystemClass(name)!.atom, global: true });
}

export function classProcedure(info: User32ClassInfo, wide: boolean): number {
    if (info.className !== 'Button' || !info.isBuiltinSystemClass ||
        !info.lpfnWndProc || info.lpfnWndProc !== getDefWindowProcAddress()) return info.lpfnWndProc;
    return resolveModuleWndProcStub('user32', wide ? 'ButtonWndProcW' : 'ButtonWndProcA') || info.lpfnWndProc;
}
