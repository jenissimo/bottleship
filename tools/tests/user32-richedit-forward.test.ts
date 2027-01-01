import { expect, test } from 'bun:test';
import { System } from '../../src/worker/core/system';
import { Mem } from '../../src/worker/core/memory/mem-accessor';
import { windows, type WindowInfo } from '../../src/worker/modules/user32/shared-state';
import { EM_STREAMIN, SF_RTF } from '../../src/worker/modules/user32/rich-edit-control';
import { createWindowExports } from '../../src/worker/modules/user32/window';

for (const name of ['DefWindowProcA', 'DefWindowProcW']) {
    test(name + ' streams RTF forwarded by a Rich Edit subclass', () => {
        const mem = new Uint8Array(0x20000);
        const hwnd = 0x10341, stream = 0x12000, buffer = 0x13000, callback = 0x401000;
        const child = {
            handle: hwnd, title: '', children: [], visible: false,
            isSystemControl: true, systemControlClass: 'RichEdit', wndProcSubclassed: true,
        } as unknown as WindowInfo;
        const system = System.getInstance() as unknown as { process: unknown };
        const before = system.process;
        const bytes = new TextEncoder().encode(String.raw`{\rtf1\ansi Hello}`);
        let finish: (ret: number) => number | null;
        let args: number[] = [];
        const invocation = {} as { enumerationState: { continueEnumeration: () => void } };
        try {
            windows.set(hwnd, child);
            system.process = {
                getModule: () => undefined, getCurrentMemory: () => mem, v86: { mem8: mem },
                memory: { alloc: () => buffer, free: () => {} },
                dispatcher: { callbackManager: {
                    saveSuspendedThunkContext: () => 55,
                    getPendingCallback: () => invocation,
                    invokeCallback(proc: number, params: number[], _: number, done: typeof finish) {
                        expect(proc).toBe(callback);
                        args = params;
                        finish = done;
                        return { callbackId: 123 };
                    },
                } },
            };
            Mem.bind(() => mem);
            Mem.writeUint32(stream, 42);
            Mem.writeUint32(stream + 8, callback);
            const result = createWindowExports()[name]({ esp: 0x800 } as never, mem, [hwnd, EM_STREAMIN, SF_RTF, stream]);
            expect(result).toMatchObject({ suspendedForCallback: true, callbackId: 123, stackCleanup: 16 });
            expect(args[0]).toBe(42);
            expect(args[1]).toBe(buffer);
            mem.set(bytes, buffer);
            Mem.writeUint32(args[3], bytes.length);
            expect(finish!(0)).toBeNull();
            invocation.enumerationState.continueEnumeration();
            expect(finish!(0)).toBe(bytes.length);
            expect(child.title).toBe('Hello');
        } finally {
            windows.delete(hwnd);
            system.process = before;
        }
    });
}
