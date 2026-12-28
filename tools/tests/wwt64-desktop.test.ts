import { describe, expect, test } from "bun:test";
import { INPUT_BUFFER_SIZE } from "../../src/input/sab-layout";
import { InputManager } from "../../src/worker/runtime/input/input-manager";
import { WindowManager } from "../../src/worker/runtime/windowing/window-manager";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { resolveMessageBox } from "../../src/worker/runtime/dialog-bridge";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { resetUser32Classes } from "../../src/worker/modules/user32/class";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { Win64Machine } from "../../src/worker/wwt/win64/machine";
import { installWin64Desktop } from "../../src/worker/wwt/win64/desktop";
import { Win64Handles } from "../../src/worker/wwt/win64/handles";
import { Win64Threads } from "../../src/worker/wwt/win64/threads";
import { Win64Heap } from "../../src/worker/wwt/win64/heap";
import { fixture, OPT } from "./fixtures/amd64-pe";

const compiler = await WwtCompiler.fromBytes(await Bun.file("public/wwt-provider/wwt_abi11.wasm").arrayBuffer(), "fast");
const STYLE = 0xcf0000n;
function harness(cursorReply = 0n) {
    resetUser32Classes();
    const machine = new Win64Machine(compiler, { guestMiB: 8, nativeMiB: 8, memory64: false });
    const { call, memory, imports } = machine;
    const windows = new WindowManager(), input = new InputManager(windows, () => machine.activeContext.tid);
    windows.setKeyStateCallback((packed, tid) => input.applyMessageKeyState(packed, tid || machine.activeContext.tid));
    const fs = new VirtualFileSystem();
    const heap = new Win64Heap(machine);
    const resourceProvider = SystemResourceProvider.getInstance();
    const desktop = installWin64Desktop(machine, { windowManager: windows, inputManager: input, fileSystem: fs,
        resourceProvider }, new Win64Threads(machine, new Win64Handles(), () => {}).guest, heap);
    windows.setQuitSource(desktop.quit);
    const { file, u64 } = fixture();
    u64(OPT + 72, 0x100000n);
    imports.define("d3d11.dll", "D3D11CreateDevice", () => 0);
    imports.define("d3d11.dll", 0xf00d, () => 0);
    const base = 0x400000n;
    machine.load(file, base);
    const stack = call.rsp, data = memory.allocate(4096), proc = base + 0x1010n;
    const events: { hwnd: bigint; msg: number; wp: bigint; lp: bigint }[] = [];
    function api(name: string, ...args: bigint[]) {
        const address = ["user32", "gdi32", "kernel32", "comdlg32", "shell32"]
            .map(dll => imports.resolve(dll + ".dll", name)).find(a => a !== undefined);
        if (!address) throw new Error("Unresolved import " + name);
        call.enter(machine.stop, stack, args);
        let next = imports.dispatch(call, address);
        while (next !== machine.stop) {
            if (next !== proc) {
                next = imports.dispatch(call, next);
                continue;
            }
            const msg = call.u32(1), lp = call.arg(3);
            events.push({ hwnd: call.arg(0), msg, wp: call.arg(2), lp });
            // WM_SIZE and WM_MOVE come from the default procedure.
            if (msg === 0x47) {
                next = imports.dispatch(call, imports.resolve("user32.dll", "DefWindowProcA")!);
                continue;
            }
            const ret = memory.u64(call.rsp);
            call.setReg(0, msg === 0x81 || msg === 0x84 || msg === 0x13 ? 1n : msg === 0x20 ? cursorReply : 0n);
            call.setReg(4, call.rsp + 8n);
            next = imports.dispatch(call, ret);
        }
        expect(call.frames.length).toBe(0);
        call.setReg(4, stack);
        return call.reg(0);
    }
    function create(cursor = 0n) {
        const wc = data + 512n, name = wc + 128n;
        memory.set32(wc, 0x20);
        memory.set64(wc + 8n, proc);
        memory.set64(wc + 40n, cursor);
        memory.set64(wc + 64n, name);
        memory.bytes(name, 6).set(Buffer.from("Panel\0", "ascii"));
        const atom = api("RegisterClassA", wc);
        expect(atom).toBeGreaterThanOrEqual(0xc000n);
        memory.set32(data, 20); memory.set32(data + 4n, 50);
        memory.set32(data + 8n, 340); memory.set32(data + 12n, 290);
        expect(api("AdjustWindowRect", data, STYLE, 0n)).toBe(1n);
        const x = memory.u32(data), y = memory.u32(data + 4n);
        const w = memory.u32(data + 8n) - x, h = memory.u32(data + 12n) - y;
        const hwnd = api("CreateWindowExA", 0n, atom, 0n, STYLE, BigInt(x), BigInt(y), BigInt(w), BigInt(h),
            0n, 0n, base, 0n);
        expect(hwnd).not.toBe(0n);
        return hwnd;
    }
    return { windows, input, memory, desktop, machine, api, events, data, create, resourceProvider };
}

describe("WWT Win64 desktop", () => {
    for (const reply of [0n, 1n << 32n]) {
        test(`WM_SETCURSOR offers the parent the choice before applying the class cursor (LRESULT=${reply})`, () => {
            const { api, create, data, events } = harness(reply);
            const arrow = api("LoadCursorA", 0n, 32512n), ibeam = api("LoadCursorW", 0n, 32513n);
            expect(ibeam).not.toBe(arrow);
            const original = api("SetCursor", arrow);
            try {
                const parent = create(ibeam);
                const child = api("CreateWindowExA", 0n, data + 640n, 0n, 0x40000000n, 0n, 0n, 50n, 50n, parent, 0n, 0n, 0n);
                expect(child).not.toBe(0n);
                const client = 0x02000001n;
                expect(api("DefWindowProcW", child, 0x20n, child, client)).toBe(reply ? 1n : 0n);
                expect(events.at(-1)).toEqual({ hwnd: parent, msg: 0x20, wp: child, lp: client });
                expect(api("GetCursor")).toBe(reply ? arrow : ibeam);
                const sent = events.length;
                expect(api("DefWindowProcA", child, 0x20n, child, 0x0200000an)).toBe(1n);
                expect(api("GetCursor")).toBe(api("LoadCursorA", 0n, 32644n));
                expect(events.length).toBe(sent);
            } finally {
                api("SetCursor", original);
            }
        });
    }

    test("PostQuitMessage belongs to its thread, bypasses filters and survives PM_NOREMOVE", () => {
        const { api, data, memory, windows, machine } = harness();
        api("PostQuitMessage", 11n);
        api("PostQuitMessage", 12n);
        expect(windows.peekMessage(true, 0, 0, machine.activeContext.tid + 4)).toBeFalsy();
        for (const remove of [0n, 1n]) {
            expect(api("PeekMessageW", data, 0n, 0x100n, 0x101n, remove)).toBe(1n);
            expect(memory.u32(data + 8n)).toBe(0x12);
            expect(memory.u64(data + 16n)).toBe(12n);
        }
        expect(api("PeekMessageW", data, 0n, 0n, 0n, 1n)).toBe(0n);
    });

    test("window, client and screen coordinates round-trip, activation and resizing invoke the guest procedure", () => {
        const { api, create, memory, data, events, desktop } = harness();
        const hwnd = create();
        expect(events.map(e => e.msg)).toEqual([0x81, 1]);
        expect(api("GetClientRect", hwnd, data)).toBe(1n);
        expect(memory.u32(data + 8n)).toBe(320);
        expect(memory.u32(data + 12n)).toBe(240);
        expect(api("ClientToScreen", hwnd, data)).toBe(1n);
        expect(memory.u32(data)).toBe(20);
        expect(memory.u32(data + 4n)).toBe(50);
        expect(api("ShowWindow", hwnd, 5n)).toBe(0n);
        expect(api("GetForegroundWindow")).toBe(hwnd);
        expect(events.some(e => e.msg === 6 && e.wp === 1n)).toBe(true);
        expect(api("SetWindowPos", hwnd, 0n, 12n, 30n, 408n, 327n, 4n)).toBe(1n);
        expect(events.some(e => e.msg === 5 && e.lp === (300n << 16n | 400n))).toBe(true);
        expect(api("GetWindowRect", hwnd, data)).toBe(1n);
        expect(memory.u32(data + 8n)).toBe(420);
        expect(memory.u32(data + 12n)).toBe(357);
        expect(api("ShowWindow", hwnd, 3n)).toBe(1n);
        memory.set32(data, 44);
        expect(api("GetWindowPlacement", hwnd, data)).toBe(1n);
        expect(memory.u32(data + 8n)).toBe(3);
        expect(memory.u32(data + 28n)).toBe(12);
        expect(api("ShowWindow", hwnd, 9n)).toBe(1n);
        expect(api("GetClientRect", hwnd, data)).toBe(1n);
        expect(memory.u32(data + 8n)).toBe(400);
        expect(api("DestroyWindow", hwnd)).toBe(1n);
        expect(events.slice(-2).map(e => e.msg)).toEqual([2, 0x82]);
        desktop.dispose();
    });

    test("raw mouse packets use 24-byte headers, signed physical motion and expire after dispatch", () => {
        const { input, api, memory, create, data, desktop } = harness();
        const hwnd = create(), msg = data + 64n, packet = data + 128n, count = data + 192n;
        api("ShowWindow", hwnd, 5n);
        input.setInputBuffer(new SharedArrayBuffer(INPUT_BUFFER_SIZE));
        memory.set32(data, 0x00020001);
        memory.set32(data + 4n, 0x100);
        memory.set64(data + 8n, hwnd);
        expect(api("RegisterRawInputDevices", data, 1n, 12n)).toBe(0n);
        expect(api("RegisterRawInputDevices", data, 1n, 16n)).toBe(1n);
        expect(input.injectPointerDelta(-11, 9)).toBe(true);
        expect(api("PeekMessageW", msg, 0n, 0xffn, 0xffn, 1n)).toBe(1n);
        const raw = memory.u64(msg + 24n);
        expect(api("GetRawInputData", raw, 0x10000003n, 0n, count, 24n)).toBe(0n);
        expect(memory.u32(count)).toBe(48);
        expect(api("GetRawInputData", raw, 0x10000005n, packet, count, 24n)).toBe(24n);
        expect(memory.u32(packet + 4n)).toBe(48);
        expect(api("GetRawInputData", raw, 0x10000003n, packet, count, 24n)).toBe(48n);
        expect(memory.u32(packet + 36n) | 0).toBe(-11);
        expect(memory.u32(packet + 40n)).toBe(9);
        api("DispatchMessageW", msg);
        expect(api("GetRawInputData", raw, 0x10000003n, packet, count, 24n)).toBe(0xffffffffn);
        expect(api("PeekMessageW", msg, 0n, 0xffn, 0xffn, 1n)).toBe(0n);
        desktop.dispose();
    });

    test("SAB input preserves a tap across removal, translates OEM keys and sends mouse hit/cursor callbacks", () => {
        const { input, api, memory, create, data, desktop, events } = harness();
        const hwnd = create(), msg = data + 64n;
        api("ShowWindow", hwnd, 5n);
        input.setInputBuffer(new SharedArrayBuffer(INPUT_BUFFER_SIZE));
        expect(input.injectKeyTap(0xbf)).toBe(true);
        expect(api("PeekMessageA", msg, 0n, 0x100n, 0x101n, 1n)).toBe(1n);
        expect(memory.u32(msg + 8n)).toBe(0x100);
        expect(api("GetKeyState", 0xbfn)).toBe(0x8000n);
        expect(api("TranslateMessage", msg)).toBe(1n);
        expect(api("PeekMessageA", msg, 0n, 0x102n, 0x102n, 1n)).toBe(1n);
        expect(memory.u64(msg + 16n)).toBe(47n);
        expect(api("PeekMessageA", msg, 0n, 0x101n, 0x101n, 1n)).toBe(1n);
        expect(api("GetKeyState", 0xbfn)).toBe(0n);
        expect(input.injectMoveAtScreen(50, 90)).toBe(true);
        expect(api("PeekMessageA", msg, 0n, 0x200n, 0x200n, 1n)).toBe(1n);
        expect(memory.u64(msg + 24n)).toBe(40n << 16n | 30n);
        expect(events.slice(-2).map(e => e.msg)).toEqual([0x84, 0x20]);
        expect(api("PeekMessageA", msg, 0n, 0x200n, 0x200n, 1n)).toBe(0n);
        expect(input.injectButtonAtScreen(50, 90, 0, true)).toBe(true);
        expect(input.injectButtonAtScreen(50, 90, 0, false)).toBe(true);
        expect(api("PeekMessageA", msg, 0n, 0x201n, 0x202n, 0n)).toBe(1n);
        expect(desktop.stats.mouseDowns).toBe(0);
        expect(api("PeekMessageA", msg, 0n, 0x201n, 0x202n, 1n)).toBe(1n);
        expect(desktop.stats.mouseDowns).toBe(1);
        expect(desktop.stats.mouseUps).toBe(0);
        expect(api("PeekMessageA", msg, 0n, 0x201n, 0x202n, 1n)).toBe(1n);
        expect(desktop.stats.mouseUps).toBe(1);
        desktop.dispose();
    });

    test("a click beside all windows opens the minimized one, which hears nothing of the click", () => {
        const { input, api, memory, create, data, desktop, windows } = harness();
        const hwnd = create(), msg = data + 64n;
        api("ShowWindow", hwnd, 5n);
        api("CloseWindow", hwnd);
        expect(windows.getMouseTargetWindow(50, 90)).toBeUndefined();
        input.setInputBuffer(new SharedArrayBuffer(INPUT_BUFFER_SIZE));
        expect(input.injectButtonAtScreen(50, 90, 0, true)).toBe(true);
        expect(api("PeekMessageA", msg, 0n, 0n, 0n, 1n)).toBe(1n);
        expect(memory.u64(msg)).toBe(hwnd);
        expect(memory.u32(msg + 8n)).toBe(0x112);
        expect(memory.u64(msg + 16n)).toBe(0xf120n);
        expect(api("PeekMessageA", msg, 0n, 0x201n, 0x20en, 1n)).toBe(0n);
        api("DefWindowProcA", hwnd, 0x112n, 0xf120n, 0n);
        expect(api("IsIconic", hwnd)).toBe(0n);
        expect(api("GetForegroundWindow")).toBe(hwnd);
        desktop.dispose();
    });

    test("DIB rows, clipping, memory DC selection and lifetime", () => {
        const { api, memory, data, desktop } = harness();
        const out = data + 64n;
        memory.set32(data, 40);
        memory.set32(data + 4n, 2);
        memory.set32(data + 8n, -2);
        memory.set32(data + 12n, 0x00200001);
        const src = api("CreateCompatibleDC", 0n), dst = api("CreateCompatibleDC", 0n);
        const a = api("CreateDIBSection", src, data, 0n, out, 0n, 0n), top = memory.u64(out);
        memory.set32(data + 8n, 2);
        const b = api("CreateDIBSection", dst, data, 0n, out, 0n, 0n), bottom = memory.u64(out);
        const old = api("SelectObject", src, a);
        expect(old).not.toBe(0n);
        expect(api("SelectObject", dst, a)).toBe(0n);
        api("SelectObject", dst, b);
        expect(api("DeleteObject", a)).toBe(0n);
        memory.set32(top + 4n, 0x00112233); memory.set32(top + 12n, 0x00445566);
        expect(api("BitBlt", dst, -1n, 0n, 2n, 2n, src, 0n, 0n, 0xcc0020n)).toBe(1n);
        expect(memory.u32(bottom)).toBe(0x00445566);
        expect(memory.u32(bottom + 8n)).toBe(0x00112233);
        expect(memory.u32(bottom + 12n)).toBe(0);
        expect(api("SelectObject", src, old)).toBe(a);
        expect(api("DeleteObject", a)).toBe(1n);
        expect(memory.valid(top, 1)).toBe(false);
        expect(api("DeleteDC", dst)).toBe(1n);
        expect(api("DeleteObject", b)).toBe(1n);
        desktop.dispose();
    });

    test("clipboard ownership retains moveable global memory until empty", () => {
        const { api, create, desktop } = harness();
        const hwnd = create();
        const h = api("GlobalAlloc", 2n, 32n);
        expect(api("SetClipboardData", 13n, h)).toBe(0n);
        expect(api("GetLastError")).toBe(1418n);
        expect(api("OpenClipboard", hwnd)).toBe(1n);
        expect(api("EmptyClipboard")).toBe(1n);
        expect(api("SetClipboardData", 13n, h)).toBe(h);
        expect(api("CloseClipboard")).toBe(1n);
        expect(api("OpenClipboard", hwnd)).toBe(1n);
        expect(api("GetClipboardData", 13n)).toBe(h);
        expect(api("GlobalSize", h)).toBe(32n);
        expect(api("EmptyClipboard")).toBe(1n);
        expect(api("GlobalSize", h)).toBe(0n);
        desktop.dispose();
    });

    test("common dialog structure errors are distinct from user cancellation", () => {
        const { api, memory, data, desktop } = harness();
        memory.set32(data, 88);
        expect(api("GetOpenFileNameW", data)).toBe(0n);
        expect(api("CommDlgExtendedError")).toBe(1n);
        memory.set32(data, 136);
        expect(api("GetSaveFileNameA", data)).toBe(0n);
        expect(api("CommDlgExtendedError")).toBe(0x3002n);
        desktop.dispose();
    });

    test("modal replies resume the calling thread and write OPENFILENAMEW offsets in UTF-16 units", async () => {
        const { api, data, memory, machine, desktop } = harness();
        const filename = data + 256n, filters = data + 1024n, title = data + 1536n;
        const encode = (ptr: bigint, value: string) => {
            const bytes = Buffer.from(value + "\0", "utf16le");
            memory.bytes(ptr, bytes.length).set(bytes);
        };
        encode(filters, "Text\0*.txt\0World\0*.cw\0");
        encode(title, "Select");
        memory.set32(data, 136);
        memory.set64(data + 24n, filters);
        memory.set32(data + 44n, 1);
        memory.set64(data + 48n, filename);
        memory.set32(data + 56n, 260);
        memory.set64(data + 88n, title);
        memory.set32(data + 96n, 0x808);
        const jobs: Promise<number | bigint | void>[] = [];
        machine.suspendAsync = work => { jobs.push(work); };
        const sent: { type: string; port?: MessagePort; id?: number; interactive?: boolean; filters?: unknown[] }[] = [];
        const previous = Object.getOwnPropertyDescriptor(globalThis, "self");
        const postMessage = (message: typeof sent[number]) => sent.push(message);
        try {
            Object.defineProperty(globalThis, "self", { value: { postMessage }, configurable: true });
            api("GetSaveFileNameW", data);
            api("MessageBoxW", 0n, title, title, 4n);
        } finally {
            if (previous) Object.defineProperty(globalThis, "self", previous);
            else Reflect.deleteProperty(globalThis, "self");
        }
        expect(sent[0].type).toBe("win64_file_dialog");
        expect(sent[0].filters).toHaveLength(2);
        expect(sent[1].interactive).toBe(true);
        expect(desktop.stats.messageBoxes).toEqual([{ text: "Select", caption: "Select" }]);
        resolveMessageBox(sent[1].id!, 7);
        expect(await jobs[1]).toBe(7);
        const port = sent[0].port!;
        port.postMessage({ name: "Новый.cw", index: 2 });
        expect(await jobs[0]).toBe(1);
        port.close();
        expect(Buffer.from(memory.bytes(filename, 520)).toString("utf16le").split("\0")[0]).toBe("C:\\Новый.cw");
        expect(memory.u32(data + 44n)).toBe(2);
        const fields = memory.view(data + 100n, 4);
        expect(fields.getUint16(0, true)).toBe(3);
        expect(fields.getUint16(2, true)).toBe(9);
        desktop.dispose();
    });

    test("LoadImage follows PE32+ group, language and icon RVAs and releases the decoded user object", () => {
        const { api, memory, resourceProvider, desktop } = harness();
        expect(api("LoadImageA", 0x400000n, 1n, 1n, 32n, 32n, 0n)).toBe(0n);
        expect(api("GetLastError")).toBe(1814n);
        const image = memory.allocate(4096), v = memory.view(image, 4096);
        const word = (at: number, n: number) => v.setUint16(at, n, true);
        const dword = (at: number, n: number) => v.setUint32(at, n, true);
        word(0, 0x5a4d); dword(60, 128); dword(128, 0x4550);
        word(152, 0x20b); dword(152 + 56, 4096); dword(152 + 108, 16);
        dword(152 + 128, 0x400); dword(152 + 132, 0x100);
        function directory(at: number, entries: [number, number][]) {
            word(0x400 + at + 14, entries.length);
            entries.forEach(([id, entry], i) => {
                dword(0x400 + at + 16 + i * 8, id); dword(0x400 + at + 20 + i * 8, entry);
            });
        }
        directory(0, [[3, 0x80000020], [14, 0x80000038]]);
        directory(0x20, [[7, 0x80000050]]); directory(0x38, [[1, 0x80000068]]);
        directory(0x50, [[1033, 0x80]]); directory(0x68, [[1033, 0x90]]);
        dword(0x480, 0x4c0); dword(0x484, 48); dword(0x490, 0x4a0); dword(0x494, 20);
        word(0x4a2, 1); word(0x4a4, 1); word(0x4a6, 0x0101); word(0x4aa, 1);
        word(0x4ac, 32); dword(0x4ae, 48); word(0x4b2, 7);
        dword(0x4c0, 40); dword(0x4c4, 1); dword(0x4c8, 2); word(0x4cc, 1);
        word(0x4ce, 32); dword(0x4e8, 0xff112233);
        const icon = api("LoadImageW", image, 1n, 1n, 2n, 1n, 0n);
        expect(icon).not.toBe(0n);
        expect([...resourceProvider.getUserObject(Number(icon)).pixels]).toEqual([17, 34, 51, 255, 17, 34, 51, 255]);
        expect(api("DestroyIcon", icon)).toBe(1n);
        expect(api("DestroyIcon", icon)).toBe(0n);
        desktop.dispose();
    });
});
