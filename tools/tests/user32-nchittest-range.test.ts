import { expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { createMessageExports } from "../../src/worker/modules/user32/message";
import { windows } from "../../src/worker/modules/user32/shared-state";

const hwnd = 0x779, wndProc = 0x4000, esp = 0x1000, out = 0x2000;
const WM_MOUSEMOVE = 0x200, WM_NCMOUSEMOVE = 0xA0;

function setup() {
    const system = System.getInstance();
    const mem = new Uint8Array(0x5000), view = new DataView(mem.buffer);
    view.setUint32(esp, 0x1234, true);
    const pending: Array<{ args: number[]; finish: (ret: number) => number | null }> = [];
    const callbackManager = {
        getStubPoolRange: () => ({ base: 0x9000, end: 0xa000 }),
        getActiveSuspendedFrameId: () => 1,
        saveSuspendedThunkContext: () => 1,
        abandonSuspendedFrame: () => {},
        invokeCallback: (_proc: number, args: number[], _zero: number, finish: (ret: number) => number | null) => {
            pending.push({ args, finish });
            return { callbackId: pending.length };
        },
    };
    const saved = { process: system.process, poll: system.inputManager.poll };
    const queue = (system.windowManager as any).messageQueue;
    queue.clear();
    windows.set(hwnd, { wndProc, isSystemControl: false } as any);
    system.process = { dispatcher: { callbackManager }, v86: { mem8: mem }, getCurrentMemory: () => mem } as any;
    system.inputManager.poll = () => {};
    system.windowManager.postMessage(hwnd, WM_MOUSEMOVE, 0, 0, -17, 28, 0, undefined, 0, true, 0, true);
    const exports = createMessageExports();
    const peek = async (min: number, max: number, remove: number) =>
        await exports.PeekMessageW({ esp } as any, mem, [out, 0, min, max, remove]) as any;
    const get = async (min: number, max: number) =>
        await exports.GetMessageW({ esp } as any, mem, [out, 0, min, max]) as any;
    const restore = () => {
        queue.clear();
        windows.delete(hwnd);
        system.process = saved.process;
        system.inputManager.poll = saved.poll;
    };
    return { system, mem, view, pending, peek, get, restore };
}

test("WM_MOUSEMOVE-only PeekMessage leaves a caption hit available and PM_NOREMOVE/PM_REMOVE see it once as WM_NCMOUSEMOVE", async () => {
    const t = setup();
    try {
        const first = await t.peek(WM_MOUSEMOVE, WM_MOUSEMOVE, 1);
        expect(first.suspendedForCallback).toBe(true);
        expect(t.pending[0].args).toEqual([hwnd, 0x84, 0, 0x001cffef]);
        expect(t.pending[0].finish(2)).toBe(0);
        expect(t.system.windowManager.hasMessages(WM_MOUSEMOVE, WM_MOUSEMOVE)).toBe(false);
        expect(t.system.windowManager.hasMessages(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE)).toBe(true);

        expect(await t.peek(WM_MOUSEMOVE, WM_MOUSEMOVE, 1)).toBe(0);
        expect(t.pending).toHaveLength(1);

        expect(await t.peek(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE, 0)).toBe(1);
        expect(t.view.getUint32(out + 4, true)).toBe(WM_NCMOUSEMOVE);
        expect(t.view.getUint32(out + 8, true)).toBe(2);
        expect(t.view.getUint32(out + 12, true)).toBe(0x001cffef);
        expect(t.system.windowManager.hasMessages(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE)).toBe(true);

        expect(await t.peek(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE, 1)).toBe(1);
        expect(t.view.getUint32(out + 4, true)).toBe(WM_NCMOUSEMOVE);
        expect(await t.peek(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE, 1)).toBe(0);
        expect(t.system.windowManager.hasMessages(0, 0)).toBe(false);
        expect(t.pending).toHaveLength(1);
    } finally { t.restore(); }
});

test("WM_NCMOUSEMOVE-only PeekMessage selects the hardware move before any other poll resolved it", async () => {
    const t = setup();
    try {
        const first = await t.peek(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE, 0);
        expect(first.suspendedForCallback).toBe(true);
        expect(t.pending[0].finish(2)).toBe(1);
        expect(t.view.getUint32(out + 4, true)).toBe(WM_NCMOUSEMOVE);
        expect(t.system.windowManager.hasMessages(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE)).toBe(true);
        expect(await t.peek(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE, 1)).toBe(1);
        expect(t.view.getUint32(out + 4, true)).toBe(WM_NCMOUSEMOVE);
        expect(await t.peek(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE, 1)).toBe(0);
    } finally { t.restore(); }
});

test("a client hit-test result keeps the message in the WM_MOUSEMOVE range only", async () => {
    const t = setup();
    try {
        const first = await t.peek(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE, 1);
        expect(first.suspendedForCallback).toBe(true);
        expect(t.pending[0].finish(1)).toBe(0);
        expect(t.system.windowManager.hasMessages(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE)).toBe(false);
        expect(await t.peek(WM_MOUSEMOVE, WM_MOUSEMOVE, 1)).toBe(1);
        expect(t.view.getUint32(out + 4, true)).toBe(WM_MOUSEMOVE);
        expect(await t.peek(0, 0, 1)).toBe(0);
    } finally { t.restore(); }
});

test("GetMessage applies the range to the translated message", async () => {
    const t = setup();
    try {
        const first = await t.get(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE);
        expect(first.suspendedForCallback).toBe(true);
        expect(t.pending[0].args).toEqual([hwnd, 0x84, 0, 0x001cffef]);
        expect(t.pending[0].finish(2)).toBe(1);
        expect(t.view.getUint32(out + 4, true)).toBe(WM_NCMOUSEMOVE);
        expect(t.view.getUint32(out + 8, true)).toBe(2);
        expect(t.system.windowManager.hasMessages(0, 0)).toBe(false);
    } finally { t.restore(); }
});
