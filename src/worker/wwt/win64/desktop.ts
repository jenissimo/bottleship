import type { System } from "../../core/system";
import { ERROR_CANNOT_FIND_WND_CLASS } from "../../core/thunking/thunk-errors";
import { CONTROL_NONE, controlChar, keyDownChars } from "../../modules/user32/translate-message";
import { recordLastActive } from "../../modules/user32/activation-messages";
import { addBuiltinSystemClasses, findWindowClass, presentWindowClass, resetUser32Classes, takesWideText, windowClassOf } from "../../modules/user32/class";
import { defWindowProcSetCursor, type WindowCursorSource } from "../../modules/user32/window";
import { clearWindowUpdate, hasPendingUpdate } from "../../modules/user32/paint-region";
import { windows as views, type WindowInfo } from "../../modules/user32/shared-state";
import { resetDpiAwareness } from "../../modules/user32/dpi-awareness";
import type { QuitSource } from "../../runtime/windowing/message-queue";
import type { WindowObject } from "../../runtime/windowing/window-manager";
import type { HandleGuest } from "../../winapi/kernel32/handles";
import { ACTIVATION_EXPORTS } from "../../winapi/user32/activation";
import { CLASS_EXPORTS, classNameAt } from "../../winapi/user32/classes";
import { CHARACTER_EXPORTS } from "../../winapi/user32/characters";
import { CLIPBOARD_EXPORTS, resetClipboard } from "../../winapi/user32/clipboard";
import { CURSOR_EXPORTS } from "../../winapi/user32/cursor";
import { ICON_EXPORTS, LOAD_EXPORTS, type IconGuest } from "../../winapi/user32/icons";
import { defaultProcedure } from "../../winapi/user32/default-procedure";
import { DESTROY_EXPORTS, endThreadWindows } from "../../winapi/user32/destroy";
import { FAMILY_EXPORTS } from "../../winapi/user32/family";
import { MSG, POST_EXPORTS, writeMessage } from "../../winapi/user32/messages";
import { DPI_AWARENESS_EXPORTS, METRIC_EXPORTS } from "../../winapi/user32/metrics";
import { REPLY_EXPORTS, SEND_EXPORTS } from "../../winapi/user32/send-message";
import type { Called, Sending, Sent } from "../../winapi/user32/sending";
import { exchange, hasSentMessages, otherThread, resetSentMessages, takeSentMessages } from "../../winapi/user32/sent-messages";
import { positionOf, showWindow, SHOW_WINDOW_EXPORTS, sizeOf } from "../../winapi/user32/show-window";
import { USER_ATOM_EXPORTS, resetUserAtoms } from "../../winapi/user32/user-atoms";
import type { WindowGuest, WindowScreen } from "../../winapi/user32/user-guest";
import { restoreDeferredPositions, WINDOW_POS_EXPORTS } from "../../winapi/user32/window-pos";
import { WINDOW_LONG_EXPORTS } from "../../winapi/user32/window-longs";
import { defaultText, WINDOW_TEXT_EXPORTS } from "../../winapi/user32/window-text";
import { WINDOW_EXPORTS } from "../../winapi/user32/windows";
import type { Win64Call, Win64Handler, Win64Result } from "./abi";
import type { Win64Machine } from "./machine";
import { WRITE } from "./memory";
import { installWindowInput } from "./window-input";
import { installWindowState } from "./window-state";
import type { WindowView } from "./window-view";
import { installWindowGdi } from "./gdi";
import { installWindowDialogs } from "./dialogs";
import { windowResources } from "./window-resources";
import { readString } from "./modules";
import { defineSending, defineShared } from "./shared";

const WM_CREATE = 1, WM_MOVE = 3, WM_SIZE = 5, WM_PAINT = 15;
const WM_SETCURSOR = 0x20, WM_QUIT = 0x12;
const WM_NCCREATE = 0x81, WM_KEYDOWN = 0x100, WM_CHAR = 0x102;
const CW_USEDEFAULT = -2147483648;
const WS_POPUP = 0x80000000, WS_CHILD = 0x40000000, WS_MINIMIZE = 0x20000000, WS_VISIBLE = 0x10000000, WS_MAXIMIZE = 0x01000000;
const SW_SHOWMINIMIZED = 2, SW_SHOWMAXIMIZED = 3, SW_SHOW = 5;
export type Desktop = Pick<System, "windowManager" | "inputManager"> &
    Partial<Pick<System, "services" | "gdiContext" | "refreshHostView" | "fileSystem" | "requestReExec" | "isSelfImage" | "notifyWindowTitle" | "resourceProvider">>;
type Procedure = (result: bigint) => Win64Result;

/** The window manager owns handles, input routing and the queue. Guest procedure addresses stay 64-bit. */
export function installWin64Desktop(machine: Win64Machine, desktop: Desktop, program: HandleGuest, heap: { freeGlobal(handle: bigint): boolean }) {
    const { imports, memory } = machine;
    const { windowManager: windows, inputManager: input } = desktop;
    const handles = new Set<number>();
    const creating: bigint[] = [];
    const readText = (ptr: bigint, wide: boolean) => readString(memory, ptr, wide) ?? "";
    const receives = (hwnd: number) => !!views.get(hwnd)?.wndProc;
    const cursorSource: WindowCursorSource<WindowObject> = {
        getWindow: hwnd => windows.getWindow(hwnd),
        classCursor: win => windowClassOf(views.get(win.hwnd) ?? {})?.hCursor ?? 0,
        needsGuestSend: win => receives(win.hwnd),
    };
    const forwardingCursor = new Set<number>();
    const raw = installWindowInput(machine, desktop);
    const gdi = installWindowGdi(machine, program);
    const dialogs = installWindowDialogs(machine, desktop, program, readText);
    const resources = windowResources(memory, desktop);
    const state = installWindowState(machine, desktop);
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

    function drop(hwnd: number): void {
        handles.delete(hwnd);
        state.drop(hwnd);
        gdi.drop(hwnd);
        windows.destroyWindow(hwnd);
        desktop.refreshHostView?.();
    }
    function send(hwnd: number, message: number, wp: bigint, lp: bigint, complete: Procedure): Win64Result {
        const address = views.get(hwnd)?.wndProc;
        if (!address) return complete(0n);
        ++stats.callbacks;
        return { address: BigInt(address), args: [BigInt(hwnd), BigInt(message), wp, lp], complete };
    }
    function converse<Result>(conversation: Sending<Result>, finish: (result: Result) => Win64Result): Win64Result {
        // Waiting for another thread is a conversation inside this one, the innermost one last.
        const inner: Sending[] = [];
        const advance = (result: bigint): Win64Result => {
            guest.upper = Number(BigInt.asUintN(64, result) >> 32n);
            let answer = Number(BigInt.asUintN(32, result));
            for (;;) {
                let sent: Sent | Called;
                const waiting = inner.at(-1);
                if (waiting) {
                    const step = waiting.next(answer);
                    if (step.done) {
                        inner.pop();
                        answer = step.value;
                        continue;
                    }
                    sent = step.value;
                } else {
                    const step = conversation.next(answer);
                    if (step.done) return finish(step.value);
                    sent = step.value;
                }
                if ("address" in sent) return { address: BigInt(sent.address), args: sent.args.map(BigInt), complete: advance };
                answer = guest.upper = 0;
                const { hwnd, message, wParam, lParam, upper, notify } = sent;
                if (!receives(hwnd)) continue;
                const other = otherThread(guest, hwnd);
                if (other === 0) {
                    return send(hwnd, message, BigInt(upper?.wParam ?? 0) << 32n | BigInt(wParam), BigInt(upper?.lParam ?? 0) << 32n | BigInt(lParam), advance);
                }
                if (notify) windows.postMessage(hwnd, message, wParam, lParam);
                else inner.push(exchange(guest, machine.activeContext.tid, other, sent));
            }
        };
        return advance(0n);
    }
    /** `result` if it is there, or what the procedures make of it, given to `next`. */
    const whenDone = (result: Win64Result, next: (value: bigint | number | void) => Win64Result): Win64Result =>
        typeof result === "object" ? { ...result, complete: value => whenDone(result.complete(value), next) } : next(result);
    /** A function that takes messages runs first what other threads have sent here. */
    const taking = (tid: number, next: () => Win64Result): Win64Result =>
        hasSentMessages(tid) ? converse(takeSentMessages(guest, tid), () => taking(tid, next)) : next();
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
        const answer = defaultProcedure(guest, hwnd, message, Number(BigInt.asUintN(32, wp)), Number(lp)) ?? 0;
        return typeof answer === "number" ? answer : converse(answer, result => result);
    }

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
        rename(window, text) {
            window.title = text;
            if (!(window.style & WS_CHILD)) desktop.notifyWindowTitle?.(text, "WM_SETTEXT", window.visible);
        },
        refresh: () => desktop.refreshHostView?.(),
    };
    const defaultProcedureAt = (wide: boolean) => Number(imports.resolve("user32.dll", wide ? "DefWindowProcW" : "DefWindowProcA"));
    const guest: WindowGuest & IconGuest = Object.assign(Object.create(program) as HandleGuest, {
        windows, input, screen, ...resources.guest,
        freeGlobal: (handle: number) => { heap.freeGlobal(BigInt(handle)); },
        receives,
        procedureOf: (window: WindowInfo, wide: boolean) => window.wndProc || defaultProcedureAt(wide),
        subclass(window: WindowInfo, procedure: number) {
            // A control of ours has no code that could be called.
            const ours = !windowClassOf(window)?.appRegistered && (procedure === defaultProcedureAt(false) || procedure === defaultProcedureAt(true));
            window.wndProc = ours ? 0 : procedure;
        },
        mainModule: () => Number(memory.u64(memory.u64(machine.activeContext.call.teb + 0x60n) + 0x10n)),
        allocate: (size: number) => {
            try { return Number(memory.allocate(size)); }
            catch { return 0; }
        },
        release: (address: number) => { memory.free(BigInt(address)); },
        post: (hwnd: number, message: number, wParam: number, lParam: number) => { windows.postMessage(hwnd, message, wParam, lParam); },
        // Timers and dialogs of ours do not exist here.
        retire() {},
        forget: drop,
        pause: (event: number, timeoutMs: number) => ({ address: Number(imports.resolve("kernel32.dll", "WaitForSingleObject")), args: [event, timeoutMs] }),
        interrupt: (thread: number) => { windows.interruptWait(thread); },
    });
    defineShared(imports, "user32.dll", guest, {
        ...CLIPBOARD_EXPORTS, ...METRIC_EXPORTS, ...DPI_AWARENESS_EXPORTS, ...USER_ATOM_EXPORTS, ...CHARACTER_EXPORTS, ...POST_EXPORTS,
        ...WINDOW_EXPORTS, ...CURSOR_EXPORTS, ...CLASS_EXPORTS, ...FAMILY_EXPORTS, ...WINDOW_LONG_EXPORTS, ...REPLY_EXPORTS, ...ICON_EXPORTS, ...LOAD_EXPORTS,
    });
    defineSending(imports, "user32.dll", guest, {
        ...ACTIVATION_EXPORTS, ...WINDOW_POS_EXPORTS, ...SHOW_WINDOW_EXPORTS, ...DESTROY_EXPORTS, ...WINDOW_TEXT_EXPORTS, ...SEND_EXPORTS,
    }, converse);
    windows.registerActivationObserver(recordLastActive);
    user("GetKeyState", c => input.getKeyState(c.u32(0)));
    user("TranslateMessage", c => {
        const m = memory.view(c.arg(0), MSG[8].size);
        const id = m.getUint32(8, true);
        if (id === WM_KEYDOWN || id === 0x104) {
            const hwnd = m.getUint32(0, true), vk = m.getUint32(16, true) & 0xff;
            const shift = !!(input.getKeyState(16) & 0x8000), caps = !!(input.getKeyState(20) & 1);
            const ctrl = !!(input.getKeyState(17) & 0x8000) && !(input.getKeyState(18) & 0x8000);
            const codes = ctrl ? [controlChar(vk, shift)]
                : keyDownChars(input.getKeyDownText(vk), vk, shift, caps, takesWideText(views.get(hwnd) ?? {}) ?? true);
            for (let i = 0; i < codes.length; i++) {
                if (codes[i] !== CONTROL_NONE) windows.postMessage(hwnd, id === WM_KEYDOWN ? WM_CHAR : 0x106, codes[i]!, m.getUint32(24, true));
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
            return receives(message.hwnd) ? send(message.hwnd, 0x84, 0n, BigInt(point), retry) : retry(1n);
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
            return receives(message.hwnd) ? send(message.hwnd, WM_SETCURSOR, wp, lp, finish)
                : setCursorMessage(message.hwnd, wp, lp, finish);
        }
        writeMessage(memory, ptr, message);
        return 1;
    }

    let disposed = false;
    const poll = () => {
        input.poll();
        raw.poll();
    };
    const hasIncoming = (tid: number, min = 0, max = 0) => hasSentMessages(tid) || windows.hasMessages(min, max, tid) || exits.has(tid);
    /** Sleeps until there is something for the thread to take. Nobody wakes it for the state of the devices, so it looks from time to time. */
    const untilMessage = imports.thunk(c => {
        const tid = c.u32(0), min = c.u32(1), max = c.u32(2);
        machine.suspendAsync((async () => {
            while (!disposed && !hasIncoming(tid, min, max)) {
                await windows.waitForMessage(tid, min, max, false);
                poll();
            }
            return 1;
        })());
    }, "wait for a message");
    const sleep = (tid: number, min: number, max: number, complete: Procedure): Win64Result =>
        ({ address: untilMessage, args: [BigInt(tid), BigInt(min), BigInt(max)], complete });
    const getMessage = (ptr: number, min: number, max: number, tid: number): Win64Result => {
        poll();
        return taking(tid, () => whenDone(retrieve(ptr, true, min, max, tid),
            found => found ? +(memory.u32(ptr + MSG[8].message) !== WM_QUIT) : sleep(tid, min, max, () => getMessage(ptr, min, max, tid))));
    };
    user("WaitMessage", c => {
        const tid = memory.u32(c.teb + 0x48n);
        poll();
        // A sent message ends the wait too: the program takes it with the next function.
        return hasIncoming(tid) ? 1 : sleep(tid, 0, 0, () => 1);
    });

    for (const suffix of ["W", "A"]) {
        const wide = suffix === "W";
        user("CreateWindowEx" + suffix, c => {
            const windowClass = findWindowClass(classNameAt(guest, c.ptr(1), wide), c.ptr(10));
            // The other controls of USER32 do not work yet.
            if (!windowClass || !(windowClass.appRegistered || windowClass.className === "Static")) return fail(c, ERROR_CANNOT_FIND_WND_CLASS);
            presentWindowClass(windows, windowClass);
            const title = readText(c.arg(2), wide);
            const x = c.i32(4) === CW_USEDEFAULT ? 0 : c.i32(4);
            const y = c.i32(4) === CW_USEDEFAULT ? 0 : c.i32(5);
            const width = c.i32(6) === CW_USEDEFAULT ? 640 : c.i32(6);
            const height = c.i32(6) === CW_USEDEFAULT ? 480 : c.i32(7);
            const asked = c.u32(3), appears = (asked & WS_VISIBLE) !== 0;
            // The program creates the window before anybody sees it.
            const style = appears ? asked & ~(WS_VISIBLE | WS_MINIMIZE | WS_MAXIMIZE) : asked;
            const hwnd = windows.createWindow(windowClass.className, title, style >>> 0, c.u32(0), x, y, width, height,
                c.u32(8), c.u32(9), Number(c.arg(10)), 0, memory.u32(c.teb + 0x48n));
            if (!hwnd) return 0;
            const view = state.create(hwnd, x, y, width, height, windowClass, c.u32(9), c.ptr(10), wide);
            const command = !appears ? undefined : asked & WS_MINIMIZE ? SW_SHOWMINIMIZED : asked & WS_MAXIMIZE ? SW_SHOWMAXIMIZED : SW_SHOW;
            handles.add(hwnd);
            ++stats.windowsCreated;
            if (!view.wndProc) return converse(appear(view, command), () => hwnd);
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
        user("DefWindowProc" + suffix, c => defaultText(guest, c.u32(0), c.u32(1), c.u32(2), c.ptr(3), wide)
            ?? defaultProc(c.u32(0), c.u32(1), c.arg(2), c.arg(3)));
        user("PeekMessage" + suffix, c => {
            const ptr = c.ptr(0);
            if (!memory.valid(ptr, MSG[8].size, WRITE)) return fail(c, 998);
            const remove = !!(c.u32(4) & 1), min = c.u32(2), max = c.u32(3), tid = memory.u32(c.teb + 0x48n);
            poll();
            return taking(tid, () => retrieve(ptr, remove, min, max, tid));
        });
        user("GetMessage" + suffix, c => {
            const ptr = c.ptr(0);
            if (!memory.valid(ptr, MSG[8].size, WRITE)) return fail(c, 998) - 1;
            return getMessage(ptr, c.u32(2), c.u32(3), memory.u32(c.teb + 0x48n));
        });
        user("DispatchMessage" + suffix, c => {
            const v = memory.view(c.arg(0), MSG[8].size);
            const hwnd = v.getUint32(0, true), msg = v.getUint32(8, true);
            if (!hwnd || !windows.getWindow(hwnd)) return 0;
            const lp = v.getBigUint64(24, true);
            if (!receives(hwnd)) return defaultProc(hwnd, msg, v.getBigUint64(16, true), lp);
            return send(hwnd, msg, v.getBigUint64(16, true), lp, value => { raw.finish(msg, lp); return value; });
        });
    }
    addBuiltinSystemClasses(windows, Number(imports.resolve("user32.dll", "DefWindowProcA")));
    return {
        stats,
        quit,
        endThread: (tid: number) => { endThreadWindows(guest, tid); },
        dispose() {
            disposed = true;
            resetSentMessages();
            exits.clear();
            dialogs.dispose();
            resetClipboard();
            resetUserAtoms();
            resetDpiAwareness();
            resetUser32Classes();
            restoreDeferredPositions();
            for (const hwnd of handles) drop(hwnd);
            for (const address of creating) memory.free(address);
            creating.length = 0;
            gdi.dispose();
            resources.dispose();
        },
    };
}
