import { TimeService } from "../../src/worker/runtime/time";
import { expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { createMessageExports } from "../../src/worker/modules/user32/message";
import { installHook, uninstallHook, WH_KEYBOARD } from "../../src/worker/modules/user32/hooks";
import { windows } from "../../src/worker/modules/user32/shared-state";

const hwnd = 0x779, wndProc = 0x4000, hookProc = 0x5000, getMessageStub = 0x8000, esp = 0x1000, out = 0x2000;
const WM_MOUSEMOVE = 0x200, WM_NCMOUSEMOVE = 0xA0, WM_KEYDOWN = 0x100;

function setup() {
    const system = System.getInstance();
    const mem = new Uint8Array(0x5000), view = new DataView(mem.buffer);
    view.setUint32(esp, 0x1234, true);
    const pending: Array<{ proc: number; args: number[]; finish: (ret: number) => number | null }> = [];
    const reissued: number[] = [];
    const callbackManager = {
        getStubPoolRange: () => ({ base: 0x9000, end: 0xa000 }),
        getActiveSuspendedFrameId: () => 1,
        saveSuspendedThunkContext: () => 1,
        abandonSuspendedFrame: () => {},
        reissueSuspendedFrame: (_frameId: number, stubAddress: number) => {
            reissued.push(stubAddress);
            return true;
        },
        invokeCallback: (proc: number, args: number[], _zero: number, finish: (ret: number) => number | null) => {
            pending.push({ proc, args, finish });
            return { callbackId: pending.length };
        },
    };
    const saved = { process: system.process, poll: system.inputManager.poll };
    const queue = (system.windowManager as any).messageQueue;
    queue.clear();
    windows.set(hwnd, { wndProc, isSystemControl: false } as any);
    system.process = {
        dispatcher: {
            callbackManager,
            getCurrentThunkStubAddress: () => getMessageStub,
        },
        v86: { mem8: mem },
        getCurrentMemory: () => mem,
    } as any;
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
    return { system, mem, view, pending, reissued, peek, get, restore };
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

test("GetMessage reissues to keep waiting instead of returning WM_NULL when hit-test discards the only candidate", async () => {
    const t = setup();
    try {
        t.view.setUint32(out + 4, 0xdeadbeef, true);
        const first = await t.get(WM_MOUSEMOVE, WM_MOUSEMOVE);
        expect(first.suspendedForCallback).toBe(true);
        expect(t.pending[0].finish(2)).toBeNull();
        expect(t.reissued).toEqual([getMessageStub]);
        expect(t.view.getUint32(out + 4, true)).toBe(0xdeadbeef);
        expect(t.system.windowManager.hasMessages(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE)).toBe(true);

        t.system.windowManager.postMessage(hwnd, WM_MOUSEMOVE, 0, 0, 10, 20, 0, undefined, 0, true, 0, true);
        const second = await t.get(WM_MOUSEMOVE, WM_MOUSEMOVE);
        expect(second.suspendedForCallback).toBe(true);
        expect(t.pending[1].finish(1)).toBe(1);
        expect(t.view.getUint32(out + 4, true)).toBe(WM_MOUSEMOVE);
    } finally { t.restore(); }
});

test("WH_KEYBOARD hook chain runs in the hit-test continuation path", async () => {
    const t = setup();
    const hook = installHook(WH_KEYBOARD, hookProc, 0, 0);
    try {
        const first = await t.peek(WM_KEYDOWN, WM_MOUSEMOVE, 1);
        expect(first.suspendedForCallback).toBe(true);
        expect(t.pending[0].proc).toBe(wndProc);
        t.system.windowManager.postMessage(hwnd, WM_KEYDOWN, 0x1b, 1);
        t.system.windowManager.postMessage(hwnd, WM_KEYDOWN, 0x0d, 1);
        expect(t.pending[0].finish(2)).toBeNull();
        expect(t.pending).toHaveLength(2);
        expect(t.pending[1].proc).toBe(hookProc);
        expect(t.pending[1].args).toEqual([0, 0x1b, 1]);
        expect(t.pending[1].finish(1)).toBeNull();
        expect(t.pending).toHaveLength(3);
        expect(t.pending[2].proc).toBe(hookProc);
        expect(t.pending[2].args).toEqual([0, 0x0d, 1]);
        expect(t.pending[2].finish(0)).toBe(1);
        expect(t.view.getUint32(out + 4, true)).toBe(WM_KEYDOWN);
        expect(t.view.getUint32(out + 8, true)).toBe(0x0d);
    } finally {
        uninstallHook(hook);
        t.restore();
    }
});

test("posted and hardware moves at the same time and point keep separate identities", async () => {
    const clock = TimeService.getInstance();
    const tick = clock.guestTickMs;
    clock.guestTickMs = () => 77;
    const t = setup();
    try {
        expect((await t.peek(WM_MOUSEMOVE, WM_MOUSEMOVE, 0)).suspendedForCallback).toBe(true);
        t.system.windowManager.postMessage(hwnd, WM_MOUSEMOVE, 42, 0, -17, 28);
        expect(t.pending[0].finish(2)).toBe(1);
        expect(t.view.getUint32(out + 4, true)).toBe(WM_MOUSEMOVE);
        expect(t.view.getUint32(out + 8, true)).toBe(42);
        expect(await t.peek(WM_MOUSEMOVE, WM_MOUSEMOVE, 1)).toBe(1);
        expect(await t.peek(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE, 0)).toBe(1);
        t.system.windowManager.postMessage(hwnd, WM_KEYDOWN, 0, 0, 0, 0, 0, undefined, 0, true, 0, true);
        expect(await t.peek(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE, 1)).toBe(1);
        expect(await t.peek(WM_NCMOUSEMOVE, WM_NCMOUSEMOVE, 1)).toBe(0);
        expect(t.pending).toHaveLength(1);
    } finally {
        clock.guestTickMs = tick;
        t.restore();
    }
});

test("a replacement hardware move at identical coordinates needs its own hit", async () => {
    const t = setup();
    try {
        expect((await t.peek(WM_MOUSEMOVE, WM_MOUSEMOVE, 0)).suspendedForCallback).toBe(true);
        t.system.windowManager.postMessage(hwnd, WM_MOUSEMOVE, 37, 0, -17, 28, 0, undefined, 0, true, 0, true);
        expect(t.pending[0].finish(2)).toBeNull();
        expect(t.pending[1].finish(1)).toBe(1);
        expect(t.view.getUint32(out + 8, true)).toBe(37);
    } finally { t.restore(); }
});

test("a hardware move arriving after a posted move does not replace it", async () => {
    const t = setup();
    try {
        (t.system.windowManager as any).messageQueue.clear();
        t.system.windowManager.postMessage(hwnd, WM_MOUSEMOVE, 17, 0, -17, 28);
        t.system.windowManager.postMessage(hwnd, WM_MOUSEMOVE, 18, 0, -17, 28, 0, undefined, 0, true, 0, true);
        expect(await t.peek(WM_MOUSEMOVE, WM_MOUSEMOVE, 1)).toBe(1);
        expect(t.view.getUint32(out + 8, true)).toBe(17);
        expect((await t.peek(WM_MOUSEMOVE, WM_MOUSEMOVE, 1)).suspendedForCallback).toBe(true);
        expect(t.pending[0].finish(1)).toBe(1);
        expect(t.view.getUint32(out + 8, true)).toBe(18);
    } finally { t.restore(); }
});
