import type { System } from "../../core/system";
import { CONTROL_NONE, controlChar, keyDownChar, vkToChar } from "../../modules/user32/translate-message";
import { recordLastActive } from "../../modules/user32/activation-messages";
import { defWindowProcSetCursor, type WindowCursorSource } from "../../modules/user32/window";
import { clearWindowUpdate, hasPendingUpdate } from "../../modules/user32/paint-region";
import { windows as views } from "../../modules/user32/shared-state";
import { resetDpiAwareness } from "../../modules/user32/dpi-awareness";
import type { QuitSource } from "../../runtime/windowing/message-queue";
import type { WindowObject } from "../../runtime/windowing/window-manager";
import type { Guest } from "../../winapi/guest";
import { ACTIVATION_EXPORTS } from "../../winapi/user32/activation";
import { CLIPBOARD_EXPORTS, resetClipboard } from "../../winapi/user32/clipboard";
import { CURSOR_EXPORTS } from "../../winapi/user32/cursor";
import { defaultProcedure } from "../../winapi/user32/default-procedure";
import { MSG, POST_EXPORTS, writeMessage } from "../../winapi/user32/messages";
import { DPI_AWARENESS_EXPORTS, METRIC_EXPORTS } from "../../winapi/user32/metrics";
import type { Sending } from "../../winapi/user32/sending";
import { positionOf, showWindow, SHOW_WINDOW_EXPORTS, sizeOf } from "../../winapi/user32/show-window";
import { USER_ATOM_EXPORTS, resetUserAtoms } from "../../winapi/user32/user-atoms";
import type { WindowGuest, WindowScreen } from "../../winapi/user32/user-guest";
import { restoreDeferredPositions, WINDOW_POS_EXPORTS } from "../../winapi/user32/window-pos";
import { WINDOW_EXPORTS } from "../../winapi/user32/windows";
import type { Win64Call, Win64Handler, Win64Result } from "./abi";
import type { Win64Machine } from "./machine";
import { EXECUTE, WRITE } from "./memory";
import { installWindowInput } from "./window-input";
import { installWindowState } from "./window-state";
import type { WindowView } from "./window-view";
import { installWindowGdi } from "./gdi";
import { installWindowDialogs } from "./dialogs";
import { installWindowResources } from "./window-resources";
import { readString } from "./modules";
import { defineSending, defineShared } from "./shared";

const WM_CREATE = 1, WM_DESTROY = 2, WM_MOVE = 3, WM_SIZE = 5, WM_PAINT = 15, WM_CLOSE = 16;
const WM_SETCURSOR = 0x20;
const WM_NCCREATE = 0x81, WM_NCDESTROY = 0x82, WM_KEYDOWN = 0x100, WM_CHAR = 0x102;
const ERROR_INVALID_WINDOW_HANDLE = 1400, ERROR_CANNOT_FIND_WND_CLASS = 1407;
const CW_USEDEFAULT = -2147483648;
const WS_POPUP = 0x80000000, WS_CHILD = 0x40000000, WS_MINIMIZE = 0x20000000, WS_VISIBLE = 0x10000000, WS_MAXIMIZE = 0x01000000;
const SW_SHOWMINIMIZED = 2, SW_SHOWMAXIMIZED = 3, SW_SHOW = 5;
export type Desktop = Pick<System, "windowManager" | "inputManager"> &
    Partial<Pick<System, "services" | "gdiContext" | "refreshHostView" | "fileSystem" | "requestReExec" | "isSelfImage" | "notifyWindowTitle" | "resourceProvider">>;
type Procedure = (result: bigint) => Win64Result;

/** The window manager owns handles, input routing and the queue. Guest procedure addresses stay 64-bit. */
export function installWin64Desktop(machine: Win64Machine, desktop: Desktop, program: Guest, heap: { freeGlobal(handle: bigint): boolean }) {
    const { imports, memory } = machine;
    const { windowManager: windows, inputManager: input } = desktop;
    const classes = new Map<string, { proc: bigint; wide: boolean; cursor: number; atom: number }>();
    const atoms = new Map<number, string>();
    const procedures = new Map<number, bigint>();
    const handles = new Set<number>();
    const creating: bigint[] = [];
    const readText = (ptr: bigint, wide: boolean) => readString(memory, ptr, wide) ?? "";
    const windowClass = (hwnd: number) => classes.get(windows.getWindow(hwnd)?.wndClass.name.toLowerCase() ?? "");
    const cursorSource: WindowCursorSource<WindowObject> = {
        getWindow: hwnd => windows.getWindow(hwnd),
        classCursor: win => classes.get(win.wndClass.name.toLowerCase())?.cursor ?? 0,
        needsGuestSend: win => procedures.has(win.hwnd),
    };
    const forwardingCursor = new Set<number>();
    const raw = installWindowInput(machine, desktop);
    const gdi = installWindowGdi(machine, desktop);
    const dialogs = installWindowDialogs(machine, desktop, readText);
    const resources = installWindowResources(machine, desktop);
    const state = installWindowState(machine, desktop, send, readText, hwnd => windowClass(hwnd)?.wide);
    const stats = { messages: 0, keyDowns: 0, keyUps: 0, mouseDowns: 0, mouseUps: 0,
        callbacks: 0, sleeps: 0, windowsCreated: 0,
        rawInput: raw.stats, messageBoxes: dialogs.messageBoxes };
    const kernel = (name: string, fn: Win64Handler) => imports.define("kernel32.dll", name, fn);
    const user = (name: string, fn: Win64Handler) => imports.define("user32.dll", name, fn);
    const lastError = (c: Win64Call, code: number) => memory.set32(c.teb + 0x68n, code);
    const fail = (c: Win64Call, code: number) => { lastError(c, code); return 0; };

    kernel("Sleep", c => {
        ++stats.sleeps;
        machine.suspend({ kind: "sleep", milliseconds: c.u32(0) });
    });
    kernel("ExitProcess", c => machine.suspend({ kind: "exit", exitCode: c.u32(0) }));
    kernel("GetLastError", c => memory.u32(c.teb + 0x68n));
    kernel("SetLastError", c => lastError(c, c.u32(0)));
    kernel("GetCurrentThreadId", c => memory.u32(c.teb + 0x48n));
    kernel("GetCurrentProcessId", c => memory.u32(c.teb + 0x40n));
    kernel("GetCurrentProcess", () => -1n);
    kernel("GetCurrentThread", () => -2n);

    function drop(hwnd: number): number {
        handles.delete(hwnd);
        procedures.delete(hwnd);
        state.drop(hwnd);
        gdi.drop(hwnd);
        const result = +windows.destroyWindow(hwnd);
        desktop.refreshHostView?.();
        return result;
    }
    function send(hwnd: number, message: number, wp: bigint, lp: bigint, complete: Procedure): Win64Result {
        const address = procedures.get(hwnd);
        if (!address) return complete(0n);
        ++stats.callbacks;
        return { address, args: [BigInt(hwnd), BigInt(message), wp, lp], complete };
    }
    function converse<Result>(conversation: Sending<Result>, finish: (result: Result) => Win64Result): Win64Result {
        const advance = (answer: bigint): Win64Result => {
            let step = conversation.next(Number(BigInt.asUintN(32, answer)));
            while (!step.done) {
                const { hwnd, message, wParam, lParam, notify } = step.value;
                if (procedures.has(hwnd)) {
                    if (!notify || windows.getWindowOwnerThread(hwnd) === machine.activeContext.tid) {
                        return send(hwnd, message, BigInt(wParam), BigInt(lParam), advance);
                    }
                    windows.postMessage(hwnd, message, wParam, lParam);
                }
                step = conversation.next(0);
            }
            return finish(step.value);
        };
        return advance(0n);
    }
    function destroy(hwnd: number, closing = false): Win64Result {
        return send(hwnd, WM_DESTROY, 0n, 0n, () => send(hwnd, WM_NCDESTROY, 0n, 0n, () => {
            const destroyed = drop(hwnd);
            return closing ? 0 : destroyed;
        }));
    }
    /** The end of CreateWindowEx: the window hears of its size and becomes visible. False if a procedure has destroyed it. */
    function* appear(view: WindowView, command: number | undefined): Sending<boolean> {
        const hwnd = view.handle, exists = () => views.get(hwnd) === view;
        if ((view.style & (WS_CHILD | WS_POPUP)) !== 0) {
            const [size, extent] = sizeOf(view);
            yield { hwnd, message: WM_SIZE, wParam: size, lParam: extent };
            if (exists()) yield { hwnd, message: WM_MOVE, wParam: 0, lParam: positionOf(view) };
        } else view.sizeMovePending = true;
        const shown = command !== undefined && exists() ? showWindow(guest, hwnd, command) : 0;
        if (typeof shown !== "number") yield* shown;
        return exists();
    }
    function setCursorMessage(hwnd: number, wp: bigint, lp: bigint, complete: Procedure): Win64Result {
        const plan = defWindowProcSetCursor(hwnd, Number(wp & 0xffffffffn), Number(lp & 0xffffffffn), cursorSource);
        if (typeof plan === "number") return complete(BigInt(plan));
        // A parent can send the same message straight back to its child.
        if (forwardingCursor.has(hwnd)) return complete(BigInt(plan.onParentResult(0)));
        forwardingCursor.add(hwnd);
        return send(plan.forwardTo, WM_SETCURSOR, wp, lp, value => {
            forwardingCursor.delete(hwnd);
            return complete(BigInt(plan.onParentResult(value === 0n ? 0 : 1)));
        });
    }
    function defaultProc(hwnd: number, message: number, wp: bigint, lp: bigint): Win64Result {
        if (message === WM_NCCREATE) return 1;
        if (message === 0x84) return 1; // HTCLIENT
        if (message === WM_SETCURSOR) return setCursorMessage(hwnd, wp, lp, result => result);
        if (message === WM_PAINT) windows.clearPaintMessage(hwnd);
        if (message === WM_CLOSE && handles.has(hwnd)) return destroy(hwnd, true);
        const answer = defaultProcedure(guest, hwnd, message, Number(BigInt.asUintN(32, wp)), Number(lp)) ?? 0;
        return typeof answer === "number" ? answer : converse(answer, result => result);
    }

    user("DestroyWindow", c => handles.has(c.u32(0)) ? destroy(c.u32(0)) : fail(c, ERROR_INVALID_WINDOW_HANDLE));
    const exits = new Map<number, { exitCode: number }>();
    const quit: QuitSource = {
        pending: tid => exits.get(tid) ?? null,
        consume: tid => { exits.delete(tid); },
    };
    user("PostQuitMessage", c => {
        exits.set(memory.u32(c.teb + 0x48n), { exitCode: c.u32(0) });
    });
    const screen: WindowScreen = {
        // The program presents all of its pixels itself.
        uncover() {},
        placed(window, { shown, hidden }) {
            if ((shown || hidden) && window.title && !(window.style & WS_CHILD)) desktop.notifyWindowTitle?.(window.title, "ShowWindow", shown);
        },
        // BeginPaint knows no update region yet: a window is painted as a whole.
        paint(window) {
            if (!hasPendingUpdate(window.handle)) return;
            clearWindowUpdate(window.handle);
            windows.postMessage(window.handle, WM_PAINT, 0, 0);
        },
        refresh: () => desktop.refreshHostView?.(),
    };
    const guest: WindowGuest = Object.assign(Object.create(program) as Guest, {
        windows, input, screen,
        freeGlobal: (handle: number) => { heap.freeGlobal(BigInt(handle)); },
        receives: (hwnd: number) => procedures.has(hwnd),
        allocate: (size: number) => {
            try { return Number(memory.allocate(size)); }
            catch { return 0; }
        },
        release: (address: number) => { memory.free(BigInt(address)); },
    });
    defineShared(imports, "user32.dll", guest, {
        ...CLIPBOARD_EXPORTS, ...METRIC_EXPORTS, ...DPI_AWARENESS_EXPORTS, ...USER_ATOM_EXPORTS, ...POST_EXPORTS,
        ...WINDOW_EXPORTS, ...CURSOR_EXPORTS,
    });
    defineSending(imports, "user32.dll", guest, { ...ACTIVATION_EXPORTS, ...WINDOW_POS_EXPORTS, ...SHOW_WINDOW_EXPORTS }, converse);
    windows.registerActivationObserver(recordLastActive);
    user("GetKeyState", c => input.getKeyState(c.u32(0)));
    user("TranslateMessage", c => {
        const m = memory.view(c.arg(0), MSG[8].size);
        const id = m.getUint32(8, true);
        if (id === WM_KEYDOWN || id === 0x104) {
            const hwnd = m.getUint32(0, true), vk = m.getUint32(16, true) & 0xff;
            const shift = !!(input.getKeyState(16) & 0x8000), caps = !!(input.getKeyState(20) & 1);
            const ctrl = !!(input.getKeyState(17) & 0x8000) && !(input.getKeyState(18) & 0x8000);
            const unit = input.getKeyDownText(vk);
            const ch = ctrl ? controlChar(vk, shift) : windowClass(hwnd)?.wide === false
                ? keyDownChar(unit, vk, shift, caps) : unit || vkToChar(vk, shift, caps);
            if (ch !== CONTROL_NONE && ch !== 0xffff && (ch || ctrl)) {
                windows.postMessage(hwnd, id === WM_KEYDOWN ? WM_CHAR : 0x106, ch, m.getUint32(24, true));
            }
        }
        return +(id === WM_KEYDOWN || id === 0x101 || id === 0x104 || id === 0x105);
    });

    function retrieve(ptr: number, remove: boolean, min: number, max: number, tid: number): Win64Result {
        const message = windows.peekMessage(remove, min, max, tid);
        if (!message) return 0;
        if (message.hitPending) {
            const point = (message.ptX & 0xffff) | (message.ptY << 16);
            const retry = (hit: bigint): Win64Result => {
                windows.setHitTest(message, Number(BigInt.asIntN(32, hit)));
                return retrieve(ptr, remove, min, max, tid);
            };
            return procedures.has(message.hwnd) ? send(message.hwnd, 0x84, 0n, BigInt(point), retry) : retry(1n);
        }
        if (remove) {
            ++stats.messages;
            if (message.message === WM_KEYDOWN) ++stats.keyDowns;
            if (message.message === 0x101) ++stats.keyUps;
            // For a CS_DBLCLKS class the second button-down is delivered as WM_*BUTTONDBLCLK.
            switch (message.message) {
                case 0x201: case 0x203: case 0x204: case 0x206: case 0x207: case 0x209: case 0x20b: case 0x20d:
                    ++stats.mouseDowns; break;
                case 0x202: case 0x205: case 0x208: case 0x20c:
                    ++stats.mouseUps; break;
            }
        }
        const cursor = message.sentSetCursor;
        if (cursor) {
            const wp = BigInt(cursor.wParam), lp = BigInt(cursor.lParam);
            const finish = () => {
                writeMessage(memory, ptr, message);
                return 1;
            };
            return procedures.has(message.hwnd) ? send(message.hwnd, WM_SETCURSOR, wp, lp, finish)
                : setCursorMessage(message.hwnd, wp, lp, finish);
        }
        writeMessage(memory, ptr, message);
        return 1;
    }

    for (const suffix of ["W", "A"]) {
        const wide = suffix === "W";
        for (const ex of ["", "Ex"]) user("RegisterClass" + ex + suffix, c => {
            const v = memory.view(c.arg(0), ex ? 80 : 72);
            const proc = v.getBigUint64(8, true);
            if ((ex && v.getUint32(0, true) !== 80) || !memory.valid(proc, 1, EXECUTE)) return fail(c, 87);
            const name = readText(v.getBigUint64(64, true), wide);
            if (!name || windows.getClass(name)) return fail(c, 1410);
            const atom = windows.registerClass({ name, style: v.getUint32(ex ? 4 : 0, true), wndProc: 0,
                hInstance: Number(v.getBigUint64(24, true)), hbrBackground: v.getUint32(48, true) });
            classes.set(name.toLowerCase(), { proc, wide, cursor: v.getUint32(40, true), atom });
            atoms.set(atom, name);
            return atom;
        });
        user("CreateWindowEx" + suffix, c => {
            const classPtr = c.arg(1);
            const name = classPtr <= 0xffffn ? atoms.get(Number(classPtr)) : readText(classPtr, wide);
            const proc = name && classes.get(name.toLowerCase())?.proc;
            if (!name || (!proc && name.toLowerCase() !== "static")) return fail(c, ERROR_CANNOT_FIND_WND_CLASS);
            const title = readText(c.arg(2), wide);
            const x = c.i32(4) === CW_USEDEFAULT ? 0 : c.i32(4);
            const y = c.i32(4) === CW_USEDEFAULT ? 0 : c.i32(5);
            const width = c.i32(6) === CW_USEDEFAULT ? 640 : c.i32(6);
            const height = c.i32(6) === CW_USEDEFAULT ? 480 : c.i32(7);
            const asked = c.u32(3), appears = (asked & WS_VISIBLE) !== 0;
            // The program creates the window before anybody sees it.
            const style = appears ? asked & ~(WS_VISIBLE | WS_MINIMIZE | WS_MAXIMIZE) : asked;
            const hwnd = windows.createWindow(name, title, style >>> 0, c.u32(0), x, y, width, height,
                c.u32(8), c.u32(9), Number(c.arg(10)), 0, memory.u32(c.teb + 0x48n));
            if (!hwnd) return 0;
            const view = state.create(hwnd, x, y, width, height, classes.get(name.toLowerCase())?.atom ?? 0, c.u32(9));
            const command = !appears ? undefined : asked & WS_MINIMIZE ? SW_SHOWMINIMIZED : asked & WS_MAXIMIZE ? SW_SHOWMAXIMIZED : SW_SHOW;
            handles.add(hwnd);
            ++stats.windowsCreated;
            if (!proc) return converse(appear(view, command), () => hwnd);
            procedures.set(hwnd, proc);
            view.createInProgress = true;
            const address = creating.pop() ?? memory.allocate(80);
            const v = memory.view(address, 80, WRITE);
            for (const [offset, arg] of [[0, 11], [8, 10], [16, 9], [24, 8], [56, 2], [64, 1]]) {
                v.setBigUint64(offset, c.arg(arg), true);
            }
            [height, width, y, x, asked].forEach((n, i) => v.setInt32(32 + i * 4, n, true));
            v.setUint32(72, c.u32(0), true);
            return send(hwnd, WM_NCCREATE, 0n, address, accepted => {
                if (!accepted) { creating.push(address); drop(hwnd); return 0; }
                return send(hwnd, WM_CREATE, 0n, address, result => {
                    creating.push(address);
                    if (BigInt.asIntN(32, result) === -1n) { drop(hwnd); return 0; }
                    view.createInProgress = false;
                    return converse(appear(view, command), exists => exists ? hwnd : 0);
                });
            });
        });
        user("DefWindowProc" + suffix, c => c.u32(1) === 12 ? state.setText(c.u32(0), c.arg(3), wide)
            : defaultProc(c.u32(0), c.u32(1), c.arg(2), c.arg(3)));
        user("PeekMessage" + suffix, c => {
            const ptr = c.ptr(0);
            if (!memory.valid(ptr, MSG[8].size, WRITE)) return fail(c, 998);
            input.poll();
            raw.poll();
            return retrieve(ptr, !!(c.u32(4) & 1), c.u32(2), c.u32(3), memory.u32(c.teb + 0x48n));
        });
        user("DispatchMessage" + suffix, c => {
            const v = memory.view(c.arg(0), MSG[8].size);
            const hwnd = v.getUint32(0, true), msg = v.getUint32(8, true);
            if (!hwnd || !windows.getWindow(hwnd)) return 0;
            const lp = v.getBigUint64(24, true);
            if (!procedures.has(hwnd)) return defaultProc(hwnd, msg, v.getBigUint64(16, true), lp);
            return send(hwnd, msg, v.getBigUint64(16, true), lp, value => { raw.finish(msg, lp); return value; });
        });
    }
    return {
        stats,
        quit,
        dispose() {
            exits.clear();
            dialogs.dispose();
            resetClipboard();
            resetUserAtoms();
            resetDpiAwareness();
            restoreDeferredPositions();
            for (const hwnd of handles) drop(hwnd);
            for (const address of creating) memory.free(address);
            creating.length = 0;
            gdi.dispose();
            resources.dispose();
        },
    };
}
