import { afterEach, beforeEach, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { WindowManager } from "../../src/worker/runtime/windowing/window-manager";
import { windows, type WindowInfo } from "../../src/worker/modules/user32/shared-state";
import { createClassExports, captureUser32Classes, restoreUser32Classes } from "../../src/worker/modules/user32/class";
import { createWindowExports } from "../../src/worker/modules/user32/window";
import { registerWindowQueryExports } from "../../src/worker/modules/user32/window-query";

const CLASS = 0x11000, TITLE = 0x11200, WC = 0x12000, OUT = 0x13000;
let mem: Uint8Array, api: Record<string, any>, atom: number;
let oldProcess: unknown, oldManager: WindowManager, oldWindows: Map<number, WindowInfo>;
let oldClasses: ReturnType<typeof captureUser32Classes>, oldMem: any;
function ansi(p: number, s: string): number { mem.set(new TextEncoder().encode(s + "\0"), p); return p; }
function wide(p: number, s: string): number {
    const view = new DataView(mem.buffer);
    for (let i = 0; i <= s.length; i++) view.setUint16(p + i * 2, s.charCodeAt(i) || 0, true);
    return p;
}
beforeEach(() => {
    const system = System.getInstance();
    oldProcess = system.process; oldManager = system.windowManager;
    oldWindows = new Map(windows); oldClasses = captureUser32Classes();
    oldMem = (Mem as any).memoryGetter;
    mem = new Uint8Array(0x20000); Mem.bind(() => mem); windows.clear();
    system.windowManager = new WindowManager();
    system.process = { getModule: () => undefined, getCurrentMemory: () => mem } as never;
    api = { ...createClassExports(), ...createWindowExports() };
    registerWindowQueryExports(api);
    ansi(CLASS, "LookupContractClass");
    new DataView(mem.buffer).setUint32(WC + 36, CLASS, true);
    atom = api.RegisterClassA({} as never, mem, [WC]);
});
afterEach(() => {
    restoreUser32Classes(oldClasses);
    windows.clear(); for (const [h, w] of oldWindows) windows.set(h, w);
    const system = System.getInstance(); system.process = oldProcess as never; system.windowManager = oldManager;
    Mem.bind(oldMem);
});
function create(classArg = CLASS, parent = 0, style = 0): number {
    ansi(TITLE, "Lookup Contract");
    const r = api.CreateWindowExA({ esp: 0x18000 } as never, mem,
        [0, classArg, TITLE, style, 0, 0, 20, 20, parent, 0, 0, 0]);
    return typeof r === "number" ? r : r.value;
}
test("a window created by class name retains the registered class atom", () => {
    const hwnd = create();
    expect(hwnd).toBeGreaterThan(0);
    expect(windows.get(hwnd)!.classId).toBe(atom);
    expect(api.FindWindowA({}, mem, [CLASS, 0])).toBe(hwnd);
    expect(api.FindWindowA({}, mem, [atom, 0])).toBe(hwnd);
    expect(api.GetClassNameA({}, mem, [hwnd, OUT, 64])).toBe("LookupContractClass".length);
});
test("A/W class names and captions compare without case", () => {
    const hwnd = create();
    expect(api.FindWindowA({}, mem, [ansi(CLASS, "LOOKUPCONTRACTCLASS"), ansi(TITLE, "lookup contract")])).toBe(hwnd);
    expect(api.FindWindowW({}, mem, [wide(CLASS, "lookupcontractclass"), wide(TITLE, "LOOKUP CONTRACT")])).toBe(hwnd);
    expect(api.FindWindowW({}, mem, [0, TITLE])).toBe(hwnd);
    expect(api.FindWindowW({}, mem, [CLASS, wide(TITLE, "different")])).toBe(0);
});
test("atom-based creation and child lookup preserve class identity", () => {
    const parent = create(atom);
    const child = create(CLASS, parent, 0x40000000);
    expect(windows.get(child)!.classId).toBe(atom);
    expect(api.FindWindowA({}, mem, [atom, 0])).toBe(parent);
    expect(api.FindWindowExA({}, mem, [parent, 0, atom, 0])).toBe(child);
});
test("native class names remain discoverable without a registered atom", () => {
    const hwnd = create();
    windows.get(hwnd)!.classId = undefined;
    windows.get(hwnd)!.nativeClassName = "LookupNative";
    expect(api.FindWindowA({}, mem, [ansi(CLASS, "lookupnative"), 0])).toBe(hwnd);
});

const WS_CHILD = 0x40000000, WS_POPUP = 0x80000000;
const get = (hwnd: number, cmd: number): number => api.GetWindow({}, mem, [hwnd, cmd]);
const top = (hwnd: number): number => api.GetTopWindow({}, mem, [hwnd]);

test("recursive GetTopWindow / GW_HWNDNEXT stays out of the desktop list", () => {
    const owner = create();
    const child = create(CLASS, owner, WS_CHILD);
    const popup = create(CLASS, owner, WS_POPUP);
    const control = create(CLASS, popup, WS_CHILD);
    const second = create(CLASS, owner, WS_CHILD);
    const nested = create(CLASS, second, WS_CHILD);

    expect(get(popup, 2)).toBe(owner);
    const visited: number[] = [];
    function visit(parent: number): void {
        for (let h = top(parent); h; h = get(h, 2)) {
            expect(h).not.toBe(owner);
            expect(visited).not.toContain(h);
            visited.push(h);
            visit(h);
        }
    }
    visit(owner);
    expect(visited).toEqual([child, second, nested]);
    expect(top(popup)).toBe(control);
    expect(get(second, 3)).toBe(child);
});

test("first and last ignore owned windows on either end of the child list", () => {
    const owner = create();
    const popup = create(CLASS, owner, WS_POPUP);
    expect(top(owner)).toBe(0);
    expect(get(owner, 5)).toBe(0);
    const child = create(CLASS, owner, WS_CHILD);
    create(CLASS, owner, WS_POPUP);
    expect(top(owner)).toBe(child);
    expect(get(owner, 5)).toBe(child);
    expect(get(child, 0)).toBe(child);
    expect(get(child, 1)).toBe(child);
    expect(get(child, 2)).toBe(0);
    expect(get(child, 3)).toBe(0);
    expect(get(child, 4)).toBe(0);
    expect(get(popup, 4)).toBe(owner);
    expect(top(0)).toBe(get(owner, 0));
});

test("child lookup stops at an ownership boundary, even for nested controls", () => {
    const owner = create();
    const popup = create(CLASS, owner, WS_POPUP);
    const control = create(CLASS, popup, WS_CHILD);
    const child = create(CLASS, owner, WS_CHILD);
    const nested = create(CLASS, child, WS_CHILD);
    expect(api.FindWindowExA({}, mem, [owner, 0, atom, 0])).toBe(child);
    expect(api.FindWindowExW({}, mem, [popup, 0, atom, 0])).toBe(control);
    expect(api.IsChild({}, mem, [owner, popup])).toBe(0);
    expect(api.IsChild({}, mem, [owner, control])).toBe(0);
    expect(api.IsChild({}, mem, [owner, nested])).toBe(1);
    expect(api.IsChild({}, mem, [owner, owner])).toBe(0);
    expect(api.FindWindowA({}, mem, [atom, 0])).toBe(popup);
    expect(api.FindWindowExA({}, mem, [0, popup, atom, 0])).toBe(owner);
    expect(api.FindWindowExA({}, mem, [owner, popup, atom, 0])).toBe(0);
});

test("EnumChildWindows on an owner with only a popup never enters a guest callback", () => {
    const owner = create();
    const popup = create(CLASS, owner, WS_POPUP);
    create(CLASS, popup, WS_CHILD);
    const system = System.getInstance();
    let frames = 0;
    system.process = { dispatcher: { callbackManager: {
        saveSuspendedThunkContext: () => { frames++; return 0; },
    } } } as never;
    expect(api.EnumChildWindows({}, mem, [owner, 0x112233, 0])).toBe(0);
    expect(frames).toBe(0);
    api.EnumChildWindows({}, mem, [popup, 0x112233, 0]);
    expect(frames).toBe(1);
});
