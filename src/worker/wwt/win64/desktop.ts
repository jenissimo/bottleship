import type { System } from "../../core/system";
import { CONTROL_NONE, controlChar, keyDownChar, vkToChar } from "../../modules/user32/translate-message";
import { defWindowProcSetCursor, type WindowCursorSource } from "../../modules/user32/window";
import { clientSizeFromWindowSize } from "../../modules/user32/window-geometry";
import type { Message } from "../../runtime/windowing/message-queue";
import type { WindowObject } from "../../runtime/windowing/window-manager";
import type { Win64Call, Win64Handler, Win64Result } from "./abi";
import type { Win64Machine } from "./machine";
import { EXECUTE, WRITE, type Win64Memory } from "./memory";
import { installWindowInput } from "./window-input";
import { installWindowState } from "./window-state";
import { installWindowGdi } from "./gdi";
import { installWindowDialogs } from "./dialogs";
import { installWindowResources } from "./window-resources";
import { readString } from "./modules";

const MSG_SIZE = 48;
const WM_CREATE = 1, WM_DESTROY = 2, WM_PAINT = 15, WM_CLOSE = 16, WM_QUIT = 18;
const WM_SETCURSOR = 0x20;
const WM_NCCREATE = 0x81, WM_NCDESTROY = 0x82, WM_KEYDOWN = 0x100, WM_CHAR = 0x102;
const ERROR_INVALID_WINDOW_HANDLE = 1400, ERROR_CANNOT_FIND_WND_CLASS = 1407;
const CW_USEDEFAULT = -2147483648;
export type Desktop = Pick<System, "windowManager" | "inputManager"> &
    Partial<Pick<System, "services" | "fileSystem" | "requestReExec" | "isSelfImage" | "notifyWindowTitle" | "resourceProvider">>;
type Procedure = (result: bigint) => Win64Result;

function writeMessage(memory: Win64Memory, address: bigint, msg: Message): void {
    const v = memory.view(address, MSG_SIZE, WRITE);
    v.setBigUint64(0, BigInt(msg.hwnd), true);
    v.setUint32(8, msg.message, true);
    v.setBigUint64(16, BigInt(msg.wParam), true);
    v.setBigInt64(24, BigInt(msg.lParam | 0), true);
    v.setUint32(32, msg.time, true);
    v.setInt32(36, msg.ptX, true);
    v.setInt32(40, msg.ptY, true);
    v.setUint32(44, 0, true);
}

/** The window manager owns handles, input routing and the queue. Guest procedure addresses stay 64-bit. */
export function installWin64Desktop(machine: Win64Machine, desktop: Desktop,
    global?: { freeGlobal(handle: bigint): boolean }) {
    const { imports, memory } = machine;
    const { windowManager: windows, inputManager: input } = desktop;
    const classes = new Map<string, { proc: bigint; wide: boolean; cursor: number }>();
    const atoms = new Map<number, string>();
    const procedures = new Map<number, bigint>();
    const handles = new Set<number>();
    const keyboard = new Map<number, Uint8Array>();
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
        return +windows.destroyWindow(hwnd);
    }
    function send(hwnd: number, message: number, wp: bigint, lp: bigint, complete: Procedure): Win64Result {
        const address = procedures.get(hwnd);
        if (!address) return complete(0n);
        ++stats.callbacks;
        return { address, args: [BigInt(hwnd), BigInt(message), wp, lp], complete };
    }
    function destroy(hwnd: number, closing = false): Win64Result {
        return send(hwnd, WM_DESTROY, 0n, 0n, () => send(hwnd, WM_NCDESTROY, 0n, 0n, () => {
            const destroyed = drop(hwnd);
            return closing ? 0 : destroyed;
        }));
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
        return 0;
    }

    user("IsWindow", c => +!!windows.getWindow(c.u32(0)));
    user("GetClientRect", c => {
        const w = windows.getWindow(c.u32(0));
        if (!w) return fail(c, ERROR_INVALID_WINDOW_HANDLE);
        const rect = memory.view(c.arg(1), 16, WRITE);
        rect.setBigUint64(0, 0n, true);
        rect.setInt32(8, w.rect.w, true);
        rect.setInt32(12, w.rect.h, true);
        return 1;
    });
    user("DestroyWindow", c => handles.has(c.u32(0)) ? destroy(c.u32(0)) : fail(c, ERROR_INVALID_WINDOW_HANDLE));
    user("PostQuitMessage", c => windows.postMessage(0, WM_QUIT, c.u32(0), 0, 0, 0, memory.u32(c.teb + 0x48n)));
    const clipboard = new Map<number, bigint>();
    let opener = 0n, openingWindow = 0, clipboardOwner = 0;
    function empty() {
        for (const h of new Set(clipboard.values())) global?.freeGlobal(h);
        clipboard.clear();
    }
    user("OpenClipboard", c => {
        const hwnd = c.u32(0);
        if (hwnd && !windows.getWindow(hwnd)) return fail(c, ERROR_INVALID_WINDOW_HANDLE);
        if (opener && (opener !== c.teb || openingWindow !== hwnd)) return fail(c, 5);
        opener = c.teb; openingWindow = hwnd;
        return 1;
    });
    user("CloseClipboard", c => {
        if (opener !== c.teb) return fail(c, 1418);
        opener = 0n; openingWindow = 0;
        return 1;
    });
    user("EmptyClipboard", c => {
        if (opener !== c.teb) return fail(c, 1418);
        empty();
        clipboardOwner = openingWindow;
        return 1;
    });
    user("GetClipboardData", c => opener === c.teb ? clipboard.get(c.u32(0)) ?? 0n : fail(c, 1418));
    user("IsClipboardFormatAvailable", c => +clipboard.has(c.u32(0)));
    user("SetClipboardData", c => {
        if (opener !== c.teb) return fail(c, 1418);
        if (!clipboardOwner || !c.u32(0) || !c.arg(1)) return fail(c, 87);
        const old = clipboard.get(c.u32(0));
        clipboard.set(c.u32(0), c.arg(1));
        if (old && old !== c.arg(1) && ![...clipboard.values()].includes(old)) global?.freeGlobal(old);
        return c.arg(1);
    });
    function keyState(tid: number, vk: number): number {
        const bits = keyboard.get(tid)?.[vk & 0xff];
        // GetKeyState follows the last input message removed by THIS Win64 thread.
        return bits === undefined ? input.getKeyState(vk) : ((bits & 0x80) << 8) | (bits & 1);
    }
    user("GetKeyState", c => keyState(memory.u32(c.teb + 0x48n), c.u32(0)));
    user("TranslateMessage", c => {
        const m = memory.view(c.arg(0), MSG_SIZE);
        const id = m.getUint32(8, true);
        if (id === WM_KEYDOWN || id === 0x104) {
            const hwnd = m.getUint32(0, true), vk = m.getUint32(16, true) & 0xff;
            const tid = memory.u32(c.teb + 0x48n);
            const shift = !!(keyState(tid, 16) & 0x8000), caps = !!(keyState(tid, 20) & 1);
            const ctrl = !!(keyState(tid, 17) & 0x8000) && !(keyState(tid, 18) & 0x8000);
            const unit = input.getKeyDownText(vk);
            const ch = ctrl ? controlChar(vk, shift) : windowClass(hwnd)?.wide === false
                ? keyDownChar(unit, vk, shift, caps) : unit || vkToChar(vk, shift, caps);
            if (ch !== CONTROL_NONE && ch !== 0xffff && (ch || ctrl)) {
                windows.postMessage(hwnd, id === WM_KEYDOWN ? WM_CHAR : 0x106, ch, m.getUint32(24, true));
            }
        }
        return +(id === WM_KEYDOWN || id === 0x101 || id === 0x104 || id === 0x105);
    });

    function retrieve(ptr: bigint, remove: boolean, min: number, max: number, tid: number): Win64Result {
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
            if (message.keyStatePacked) keyboard.set(tid, message.keyStatePacked);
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
            classes.set(name.toLowerCase(), { proc, wide, cursor: v.getUint32(40, true) });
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
            const size = c.u32(3) & 0x40000000 ? { width, height }
                : clientSizeFromWindowSize(c.u32(3), c.u32(0), !!c.arg(9), width, height);
            const hwnd = windows.createWindow(name, title, c.u32(3), c.u32(0), x, y, size.width, size.height,
                c.u32(8), c.u32(9), Number(c.arg(10)), 0);
            if (!hwnd) return 0;
            windows.getWindow(hwnd)!.creatorThreadId = memory.u32(c.teb + 0x48n);
            state.create(hwnd, { x, y, w: width, h: height }, !!c.arg(9) && !(c.u32(3) & 0x40000000));
            handles.add(hwnd);
            ++stats.windowsCreated;
            if (!proc) return hwnd;
            procedures.set(hwnd, proc);
            const address = creating.pop() ?? memory.allocate(80);
            const v = memory.view(address, 80, WRITE);
            for (const [offset, arg] of [[0, 11], [8, 10], [16, 9], [24, 8], [56, 2], [64, 1]]) {
                v.setBigUint64(offset, c.arg(arg), true);
            }
            [height, width, y, x, c.u32(3)].forEach((n, i) => v.setInt32(32 + i * 4, n, true));
            v.setUint32(72, c.u32(0), true);
            return send(hwnd, WM_NCCREATE, 0n, address, accepted => {
                if (!accepted) { creating.push(address); drop(hwnd); return 0; }
                return send(hwnd, WM_CREATE, 0n, address, result => {
                    creating.push(address);
                    if (BigInt.asIntN(32, result) === -1n) { drop(hwnd); return 0; }
                    return hwnd;
                });
            });
        });
        user("DefWindowProc" + suffix, c => c.u32(1) === 12 ? state.setText(c.u32(0), c.arg(3), wide)
            : defaultProc(c.u32(0), c.u32(1), c.arg(2), c.arg(3)));
        user("PeekMessage" + suffix, c => {
            const ptr = c.arg(0);
            if (!memory.valid(ptr, MSG_SIZE, WRITE)) return fail(c, 998);
            input.poll();
            raw.poll();
            return retrieve(ptr, !!(c.u32(4) & 1), c.u32(2), c.u32(3), memory.u32(c.teb + 0x48n));
        });
        user("DispatchMessage" + suffix, c => {
            const v = memory.view(c.arg(0), MSG_SIZE);
            const hwnd = v.getUint32(0, true), msg = v.getUint32(8, true);
            if (!hwnd || !windows.getWindow(hwnd)) return 0;
            const lp = v.getBigUint64(24, true);
            if (!procedures.has(hwnd)) return defaultProc(hwnd, msg, v.getBigUint64(16, true), lp);
            return send(hwnd, msg, v.getBigUint64(16, true), lp, value => { raw.finish(msg, lp); return value; });
        });
    }
    return {
        stats,
        dispose() {
            dialogs.dispose();
            empty();
            for (const hwnd of handles) drop(hwnd);
            for (const address of creating) memory.free(address);
            creating.length = 0;
            gdi.dispose();
            resources.dispose();
        },
    };
}
