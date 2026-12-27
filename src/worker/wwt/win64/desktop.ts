import type { System } from "../../core/system";
import { clientSizeFromWindowSize } from "../../modules/user32/window-geometry";
import type { Message } from "../../runtime/windowing/message-queue";
import type { Win64Call, Win64Handler, Win64Result } from "./abi";
import type { Win64Machine } from "./machine";
import { EXECUTE, WRITE, type Win64Memory } from "./memory";

const MSG_SIZE = 48;
const WM_CREATE = 1, WM_DESTROY = 2, WM_PAINT = 15, WM_CLOSE = 16, WM_QUIT = 18;
const WM_NCCREATE = 0x81, WM_NCDESTROY = 0x82, WM_KEYDOWN = 0x100, WM_CHAR = 0x102;
const ERROR_INVALID_WINDOW_HANDLE = 1400, ERROR_CANNOT_FIND_WND_CLASS = 1407;
const CW_USEDEFAULT = -2147483648;
type Desktop = Pick<System, "windowManager" | "inputManager">;
type Procedure = (result: bigint) => Win64Result;

function stringAt(memory: Win64Memory, address: bigint, wide: boolean): string {
    if (!address) return "";
    let result = "";
    for (let i = 0; i < 32768; ++i) {
        const unit = wide ? memory.view(address + BigInt(i * 2), 2).getUint16(0, true)
            : memory.view(address + BigInt(i), 1).getUint8(0);
        if (!unit) return result;
        result += String.fromCharCode(unit);
    }
    throw new RangeError("Unterminated Win64 string");
}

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
export function installWin64Desktop(machine: Win64Machine, desktop: Desktop) {
    const { imports, memory } = machine;
    const { windowManager: windows, inputManager: input } = desktop;
    const classes = new Map<string, bigint>();
    const atoms = new Map<number, string>();
    const procedures = new Map<number, bigint>();
    const handles = new Set<number>();
    const creating: bigint[] = [];
    const stats = { messages: 0, keyDowns: 0, keyUps: 0, callbacks: 0, sleeps: 0, windowsCreated: 0 };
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
    function defaultProc(hwnd: number, message: number): Win64Result {
        if (message === WM_NCCREATE) return 1;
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
    user("PostQuitMessage", c => windows.postMessage(0, WM_QUIT, c.u32(0), 0));
    user("ShowWindow", c => {
        const w = windows.getWindow(c.u32(0));
        if (!w) return 0;
        const before = w.visible;
        w.visible = !!c.u32(1);
        if (w.visible) windows.setActiveWindow(w.hwnd);
        return +before;
    });
    user("GetKeyState", c => input.getKeyState(c.u32(0)));
    user("TranslateMessage", c => {
        const m = memory.view(c.arg(0), MSG_SIZE);
        const id = m.getUint32(8, true);
        if (id === WM_KEYDOWN || id === 0x104) {
            const vk = m.getUint32(16, true);
            let ch = input.getKeyDownText(vk);
            if (!ch && vk >= 65 && vk <= 90) {
                const upper = !!(input.getKeyState(16) & 0x8000) !== !!(input.getKeyState(20) & 1);
                ch = upper ? vk : vk + 32;
            } else if (!ch && (vk >= 48 && vk <= 57 || [8, 9, 13, 27, 32].includes(vk))) ch = vk;
            if (ch && ch !== 0xffff) windows.postMessage(m.getUint32(0, true), id === WM_KEYDOWN ? WM_CHAR : 0x106,
                ch, m.getUint32(24, true));
        }
        return +(id === WM_KEYDOWN || id === 0x101 || id === 0x104 || id === 0x105);
    });

    for (const suffix of ["W", "A"]) {
        const wide = suffix === "W";
        user("RegisterClassEx" + suffix, c => {
            const v = memory.view(c.arg(0), 80);
            const proc = v.getBigUint64(8, true);
            if (v.getUint32(0, true) !== 80 || !memory.valid(proc, 1, EXECUTE)) return fail(c, 87);
            const name = stringAt(memory, v.getBigUint64(64, true), wide);
            if (!name || windows.getClass(name)) return fail(c, 1410);
            const atom = windows.registerClass({ name, style: v.getUint32(4, true), wndProc: 0,
                hInstance: Number(v.getBigUint64(24, true)), hbrBackground: v.getUint32(48, true) });
            classes.set(name.toLowerCase(), proc);
            atoms.set(atom, name);
            return atom;
        });
        user("CreateWindowEx" + suffix, c => {
            const classPtr = c.arg(1);
            const name = classPtr <= 0xffffn ? atoms.get(Number(classPtr)) : stringAt(memory, classPtr, wide);
            const proc = name && classes.get(name.toLowerCase());
            if (!name || (!proc && name.toLowerCase() !== "static")) return fail(c, ERROR_CANNOT_FIND_WND_CLASS);
            const title = stringAt(memory, c.arg(2), wide);
            const x = c.i32(4) === CW_USEDEFAULT ? 0 : c.i32(4);
            const y = c.i32(4) === CW_USEDEFAULT ? 0 : c.i32(5);
            const width = c.i32(6) === CW_USEDEFAULT ? 640 : c.i32(6);
            const height = c.i32(6) === CW_USEDEFAULT ? 480 : c.i32(7);
            const size = c.u32(3) & 0x40000000 ? { width, height }
                : clientSizeFromWindowSize(c.u32(3), c.u32(0), !!c.arg(9), width, height);
            const hwnd = windows.createWindow(name, title, c.u32(3), c.u32(0), x, y, size.width, size.height,
                c.u32(8), c.u32(9), Number(c.arg(10)), 0);
            if (!hwnd) return 0;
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
        user("DefWindowProc" + suffix, c => defaultProc(c.u32(0), c.u32(1)));
        user("PeekMessage" + suffix, c => {
            const ptr = c.arg(0);
            memory.view(ptr, MSG_SIZE, WRITE);
            input.poll();
            const message = windows.peekMessage(!!(c.u32(4) & 1), c.u32(2), c.u32(3));
            if (!message) return 0;
            writeMessage(memory, ptr, message);
            if (c.u32(4) & 1) {
                ++stats.messages;
                if (message.message === WM_KEYDOWN) ++stats.keyDowns;
                if (message.message === 0x101) ++stats.keyUps;
            }
            return 1;
        });
        user("DispatchMessage" + suffix, c => {
            const v = memory.view(c.arg(0), MSG_SIZE);
            const hwnd = v.getUint32(0, true), msg = v.getUint32(8, true);
            if (!hwnd || !windows.getWindow(hwnd)) return 0;
            if (!procedures.has(hwnd)) return defaultProc(hwnd, msg);
            return send(hwnd, msg, v.getBigUint64(16, true), v.getBigUint64(24, true), value => value);
        });
    }
    return {
        stats,
        dispose() { for (const hwnd of handles) drop(hwnd); },
    };
}
