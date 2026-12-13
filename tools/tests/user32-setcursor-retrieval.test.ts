import { expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { createMessageExports } from "../../src/worker/modules/user32/message";
import { windows } from "../../src/worker/modules/user32/shared-state";
import { installHook, uninstallHook, WH_GETMESSAGE } from "../../src/worker/modules/user32/hooks";

const cases = [
    { blocked: false, hardwareMouse: false, hit: 1 },
    { blocked: true, hardwareMouse: false, hit: 1 },
    { blocked: false, hardwareMouse: true, hit: 1 },
    { blocked: true, hardwareMouse: true, hit: 1 },
    { blocked: false, hardwareMouse: true, hit: 2 },
    { blocked: true, hardwareMouse: true, hit: 2 },
];
for (const { blocked, hardwareMouse, hit } of cases) test(`mouse retrieval sends window messages then WH_GETMESSAGE (${blocked ? "blocked" : "ready"}, hardware=${hardwareMouse}, hit=${hit})`, async () => {
    const system = System.getInstance();
    const mem = new Uint8Array(0x5000), view = new DataView(mem.buffer);
    const esp = 0x1000, out = 0x2000, hwnd = 0x777;
    const wndProc = 0x4000, hookProc = 0x4100;
    view.setUint32(esp, 0x1234, true);
    const msg = { hwnd, message: 0x200, wParam: 0, lParam: 0, time: 1, ptX: -17, ptY: 28, hardwareMouse,
        sentSetCursor: { wParam: hwnd, lParam: 0x02000001 } };
    const pending: Array<{ proc: number; args: number[]; finish: (ret: number) => number | null }> = [];
    const callbackManager = {
        getStubPoolRange: () => ({ base: 0x9000, end: 0xa000 }),
        getActiveSuspendedFrameId: () => 1,
        saveSuspendedThunkContext: () => 1,
        invokeCallback: (proc: number, args: number[], _zero: number, finish: (ret: number) => number | null) => {
            pending.push({ proc, args, finish });
            return { callbackId: pending.length };
        },
    };
    const previousProcess = system.process;
    const previousPeek = system.windowManager.peekMessage;
    const previousWait = system.windowManager.waitForMessage;
    const previousPoll = system.inputManager.poll;
    const hook = installHook(WH_GETMESSAGE, hookProc, 0, 0);
    windows.set(hwnd, { wndProc, isSystemControl: false } as any);
    system.process = { dispatcher: { callbackManager }, v86: { mem8: mem }, getCurrentMemory: () => mem } as any;
    system.windowManager.peekMessage = (() => blocked ? null : msg) as any;
    system.windowManager.waitForMessage = (async () => msg) as any;
    system.inputManager.poll = () => {};
    try {
        const result = await createMessageExports().GetMessageW({ esp } as any, mem, [out, 0, 0x200, 0x200]) as any;
        if (blocked) {
            expect(result.startCallbackChain).toBeFunction();
            expect(pending).toHaveLength(0);
            expect(result.startCallbackChain({ esp, returnAddr: 0x1234, mem })).toBe(true);
        } else expect(result.suspendedForCallback).toBe(true);
        expect(view.getUint32(out + 4, true)).toBe(0x200);
        const hitPoint = 0x001cffef;
        let index = 0;
        if (hardwareMouse) {
            const hitTest = pending[index++];
            expect(hitTest.proc).toBe(wndProc);
            expect(hitTest.args).toEqual([hwnd, 0x84, 0, 0x001cffef]);
            expect(hitTest.finish(hit)).toBeNull();
        }
        const setCursor = pending[index++];
        expect(setCursor.proc).toBe(wndProc);
        expect(setCursor.args[1]).toBe(0x20);
        expect(setCursor.args[2]).toBe(hwnd);
        expect(setCursor.args[3]).toBe(((0x0200 << 16) | hit) >>> 0);
        expect(view.getUint32(out + 4, true)).toBe(hit === 1 ? 0x200 : 0xA0);
        expect(view.getUint32(out + 8, true)).toBe(hit === 1 ? 0 : hit);
        expect(view.getUint32(out + 12, true)).toBe(hit === 1 ? 0 : hitPoint);
        expect(setCursor.finish(1)).toBeNull();
        const getMessageHook = pending[index];
        expect(getMessageHook.proc).toBe(hookProc);
        expect(getMessageHook.args[2]).toBe(out);
        expect(view.getUint32(out + 4, true)).toBe(hit === 1 ? 0x200 : 0xA0);
        expect(msg.message).toBe(0x200);
        expect(getMessageHook.finish(0)).toBe(1);
    } finally {
        uninstallHook(hook);
        windows.delete(hwnd);
        system.process = previousProcess;
        system.windowManager.peekMessage = previousPeek;
        system.windowManager.waitForMessage = previousWait;
        system.inputManager.poll = previousPoll;
    }
});

for (const remove of [0, 1]) test(`PeekMessage ${remove ? "PM_REMOVE" : "PM_NOREMOVE"} reports the hit-tested nonclient message and keeps the queued move`, async () => {
    const system = System.getInstance();
    const mem = new Uint8Array(0x5000), view = new DataView(mem.buffer);
    const esp = 0x1000, out = 0x2000, hwnd = 0x778, wndProc = 0x4000;
    view.setUint32(esp, 0x1234, true);
    const msg = { hwnd, message: 0x200, wParam: 0, lParam: 0, time: 1, ptX: -17, ptY: 28, hardwareMouse: true,
        sentSetCursor: { wParam: hwnd, lParam: 0x02000001 } };
    const pending: Array<{ args: number[]; finish: (ret: number) => number | null }> = [];
    const callbackManager = {
        getStubPoolRange: () => ({ base: 0x9000, end: 0xa000 }),
        getActiveSuspendedFrameId: () => 1,
        saveSuspendedThunkContext: () => 1,
        invokeCallback: (_proc: number, args: number[], _zero: number, finish: (ret: number) => number | null) => {
            pending.push({ args, finish });
            return { callbackId: pending.length };
        },
    };
    const previousProcess = system.process;
    const previousPeek = system.windowManager.peekMessage;
    const previousPoll = system.inputManager.poll;
    windows.set(hwnd, { wndProc, isSystemControl: false } as any);
    system.process = { dispatcher: { callbackManager }, v86: { mem8: mem }, getCurrentMemory: () => mem } as any;
    system.windowManager.peekMessage = (() => msg) as any;
    system.inputManager.poll = () => {};
    try {
        const result = await createMessageExports().PeekMessageW({ esp } as any, mem, [out, 0, 0x200, 0x200, remove]) as any;
        expect(result.suspendedForCallback).toBe(true);
        expect(pending[0].args).toEqual([hwnd, 0x84, 0, 0x001cffef]);
        pending[0].finish(2);
        expect(view.getUint32(out + 4, true)).toBe(0xA0);
        expect(view.getUint32(out + 8, true)).toBe(2);
        expect(view.getUint32(out + 12, true)).toBe(0x001cffef);
        expect(pending[1].args[3]).toBe(0x02000002);
        expect(msg.message).toBe(0x200);
        expect(msg.wParam).toBe(0);
        if (remove === 0) {
            const again = await createMessageExports().PeekMessageW({ esp } as any, mem, [out + 0x100, 0, 0x200, 0x200, 1]) as any;
            expect(again.suspendedForCallback).toBe(true);
            expect(pending[2].args).toEqual([hwnd, 0x84, 0, 0x001cffef]);
            pending[2].finish(2);
            expect(view.getUint32(out + 0x100 + 4, true)).toBe(0xA0);
            expect(view.getUint32(out + 0x100 + 8, true)).toBe(2);
            expect(view.getUint32(out + 0x100 + 12, true)).toBe(0x001cffef);
            expect(pending[3].args[3]).toBe(0x02000002);
        }
    } finally {
        windows.delete(hwnd);
        system.process = previousProcess;
        system.windowManager.peekMessage = previousPeek;
        system.inputManager.poll = previousPoll;
    }
});
