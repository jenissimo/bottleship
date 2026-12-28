import {
    clampToCursorClip, getCurrentCursorHandle, getVirtualScreenRect,
    isGuestCursorVisible, setCursorClipRect, syncHostCursorToGuestState, updateCursorDisplayCount, warpGuestCursorTo,
} from "../../modules/user32/shared-state";
import { setGuestCursor } from "../../modules/user32/system";
import { WRITE } from "./memory";
import type { Win64Call } from "./abi";
import type { Win64Machine } from "./machine";
import type { Desktop } from "./desktop";

const WM_INPUT = 0xff;
const RID_INPUT = 0x10000003, RID_HEADER = 0x10000005;
const RIDEV_REMOVE = 1, RIDEV_INPUTSINK = 0x100, RIDEV_EXINPUTSINK = 0x1000;
const HEADER_SIZE = 24, MOUSE_SIZE = 48, DEVICE_SIZE = 16;
interface MousePacket { dx: number; dy: number; flags: number; buttons: number; sink: number }

export function installWindowInput(machine: Win64Machine, desktop: Desktop) {
    const { memory } = machine, { windowManager: windows, inputManager: input } = desktop;
    const user = (name: string, handler: (c: Win64Call) => number) => machine.imports.define("user32.dll", name, handler);
    const fail = (c: Win64Call, error: number, result = 0) => {
        memory.set32(c.teb + 0x68n, error);
        return result;
    };
    let raw: { hwnd: number; flags: number; x: number; y: number; buttons: number } | null = null;
    let serial = 0;
    const packets = new Map<number, MousePacket>();
    const stats = { posted: 0, read: 0, dx: 0, dy: 0 };
    let dpiAware = false;

    user("SetProcessDPIAware", () => { dpiAware = true; return 1; });
    user("IsProcessDPIAware", () => +dpiAware);
    user("GetCursorPos", c => {
        if (!memory.valid(c.arg(0), 8, WRITE)) return fail(c, 998);
        input.poll();
        const { x, y } = input.getMouseState();
        memory.set32(c.arg(0), x);
        memory.set32(c.arg(0) + 4n, y);
        return 1;
    });
    user("SetCursorPos", c => {
        warpGuestCursorTo(c.i32(0), c.i32(1));
        return 1;
    });
    user("ClipCursor", c => {
        if (!c.arg(0)) { setCursorClipRect(null); return 1; }
        if (!memory.valid(c.arg(0), 16)) return fail(c, 998);
        const v = memory.view(c.arg(0), 16);
        const bounds = getVirtualScreenRect();
        const rect = {
            left: Math.max(v.getInt32(0, true), bounds.left),
            top: Math.max(v.getInt32(4, true), bounds.top),
            right: Math.min(v.getInt32(8, true), bounds.right),
            bottom: Math.min(v.getInt32(12, true), bounds.bottom),
        };
        if (v.getInt32(0, true) > v.getInt32(8, true) || v.getInt32(4, true) > v.getInt32(12, true)) {
            return fail(c, 87);
        }
        setCursorClipRect(rect.left > rect.right || rect.top > rect.bottom ? bounds : rect);
        const { x, y } = input.getMouseState();
        const pos = clampToCursorClip(x, y);
        if (x !== pos.x || y !== pos.y) warpGuestCursorTo(pos.x, pos.y);
        return 1;
    });
    user("ShowCursor", c => {
        const before = isGuestCursorVisible();
        const n = updateCursorDisplayCount(c.u32(0) ? 1 : -1);
        if (before !== isGuestCursorVisible()) syncHostCursorToGuestState();
        return n;
    });
    user("GetCursor", () => getCurrentCursorHandle());
    user("SetCursor", c => setGuestCursor(c.u32(0)));
    user("GetCapture", () => windows.getCaptureHwnd());
    user("SetCapture", c => windows.getWindow(c.u32(0)) ? windows.setCapture(c.u32(0)) : fail(c, 1400));
    user("ReleaseCapture", () => { windows.releaseCapture(); return 1; });

    user("RegisterRawInputDevices", c => {
        const count = c.u32(1);
        if (!count || c.u32(2) !== DEVICE_SIZE || !memory.valid(c.arg(0), count * DEVICE_SIZE)) return fail(c, 87);
        const v = memory.view(c.arg(0), count * DEVICE_SIZE);
        let next = raw;
        for (let i = 0; i < count; ++i) {
            const offset = i * DEVICE_SIZE;
            if (v.getUint16(offset, true) !== 1 || v.getUint16(offset + 2, true) !== 2) return fail(c, 50);
            const flags = v.getUint32(offset + 4, true);
            const hwnd = Number(v.getBigUint64(offset + 8, true));
            if (flags & ~(RIDEV_REMOVE | RIDEV_INPUTSINK | RIDEV_EXINPUTSINK)) return fail(c, 50);
            if (flags & RIDEV_REMOVE) {
                if (hwnd || flags !== RIDEV_REMOVE) return fail(c, 87);
                next = null;
                continue;
            }
            if (flags && !hwnd) return fail(c, 87);
            if (hwnd && !windows.getWindow(hwnd)) return fail(c, 1400);
            const { x, y } = input.getDInputAccum();
            next = { hwnd, flags, x, y, buttons: input.getMouseState().buttons };
        }
        raw = next;
        return 1;
    });
    user("GetRawInputData", c => {
        const out = c.arg(2), size = c.arg(3), command = c.u32(1);
        const packet = packets.get(Number(c.arg(0)));
        if (!packet) return fail(c, 6, -1);
        if (c.u32(4) !== HEADER_SIZE || !memory.valid(size, 4, WRITE) ||
            (command !== RID_INPUT && command !== RID_HEADER)) return fail(c, 87, -1);
        const required = command === RID_HEADER ? HEADER_SIZE : MOUSE_SIZE;
        if (!out) { memory.set32(size, required); return 0; }
        if (memory.u32(size) < required) {
            memory.set32(size, required);
            return fail(c, 122, -1);
        }
        if (!memory.valid(out, required, WRITE)) return fail(c, 998, -1);
        const v = memory.view(out, required, WRITE);
        v.setUint32(0, 0, true);
        v.setUint32(4, MOUSE_SIZE, true);
        v.setBigUint64(8, 1n, true);
        v.setBigUint64(16, BigInt(packet.sink), true);
        if (command === RID_INPUT) {
            v.setUint32(24, 0, true);
            v.setUint32(28, packet.flags, true);
            v.setUint32(32, packet.buttons, true);
            v.setInt32(36, packet.dx, true);
            v.setInt32(40, packet.dy, true);
            v.setUint32(44, 0, true);
            ++stats.read;
            stats.dx += packet.dx;
            stats.dy += packet.dy;
            input.noteGuestRelativeMouseRead(packet.dx, packet.dy);
        }
        return required;
    });

    // Only the physical motion accumulators survive a SetCursorPos recenter. Never
    // derive relative input by subtracting two guest-owned cursor positions.
    function poll() {
        if (!raw) return;
        const { x, y } = input.getDInputAccum();
        const dx = (x - raw.x) | 0, dy = (y - raw.y) | 0;
        const buttons = input.getMouseState().buttons, changed = raw.buttons ^ buttons;
        if (!dx && !dy && !changed) return;
        raw.x = x; raw.y = y; raw.buttons = buttons;
        const focus = windows.getForegroundHwnd();
        const hwnd = raw.hwnd || windows.getFocusHwnd();
        if (!hwnd || !windows.getWindow(hwnd)) return;
        const sink = +(focus !== windows.getTopLevelAncestor(hwnd));
        if (sink && !raw.flags) return;
        let flags = 0;
        for (let i = 0; i < 5; i++) {
            if (changed & (1 << i)) flags |= ((buttons & (1 << i)) ? 1 : 2) << (i * 2);
        }
        serial = (serial + 1) & 0x7fffffff || 1;
        packets.set(serial, { dx, dy, flags, buttons, sink });
        windows.postMessage(hwnd, WM_INPUT, sink, serial);
        ++stats.posted;
        // A client can drain without dispatching or processing a particular packet.
        if (packets.size > 1024) packets.delete(packets.keys().next().value!);
    }
    function finish(message: number, lp: bigint) {
        if (message === WM_INPUT) packets.delete(Number(lp));
    }
    return { poll, finish, stats };
}
