import { expect, test } from 'bun:test';
import { System } from '../../src/worker/core/system';
import { Mem } from '../../src/worker/core/memory/mem-accessor';
import { resetUser32Classes } from '../../src/worker/modules/user32/class';
import { createWindowExports } from '../../src/worker/modules/user32/window';
import { subclass } from '../../src/worker/modules/user32/window-guest';
import type { WindowInfo } from '../../src/worker/modules/user32/shared-state';
import { exports32 } from '../../src/worker/winapi/guest32';
import { CLASS_EXPORTS } from '../../src/worker/winapi/user32/classes';
import { userGuest32 } from '../../src/worker/winapi/user32/user-guest32';
import { preserveMemBinding } from './helpers/scoped-process-state';

preserveMemBinding();

test('a guest superclass can forward paint to the matching Button procedure', () => {
    const system = System.getInstance();
    const previous = system.process;
    const memory = new Uint8Array(0x11000);
    const view = new DataView(memory.buffer);
    const procedures = new Map([
        ['user32:defwindowproca', 0x21000], ['user32:defwindowprocw', 0x21010],
        ['user32:buttonwndproca', 0x22000], ['user32:buttonwndprocw', 0x22010],
    ]);
    const marked = new Set<number>();
    resetUser32Classes();
    Mem.bind(() => memory);
    system.process = {
        dispatcher: {
            thunkGenerator: { getExportAddress: (name: string) => procedures.get(name) },
            markWndProcStub: (address: number) => marked.add(address),
        },
    } as never;
    try {
        const classes = exports32(CLASS_EXPORTS, userGuest32);
        const api = createWindowExports();
        for (const wide of [false, true]) {
            const suffix = wide ? 'W' : 'A';
            const name = 0x10100, out = 0x10200;
            for (const [i, ch] of [...'Button\0'].entries()) {
                if (wide) view.setUint16(name + 2 * i, ch.charCodeAt(0), true);
                else memory[name + i] = ch.charCodeAt(0);
            }
            const query = wide ? classes.GetClassInfoW : classes.GetClassInfoA;
            expect(query({} as never, memory, [0, name, out])).not.toBe(0);
            const address = view.getUint32(out + 4, true);
            expect(address).toBe(wide ? 0x22010 : 0x22000);
            expect(marked.has(address)).toBe(true);
            expect(typeof api['ButtonWndProc' + suffix]).toBe('function');
        }
    } finally {
        system.process = previous;
        resetUser32Classes();
    }
});

test('DrawFrameControl paints the push frame and contracts the requested content bounds', () => {
    const memory = new Uint8Array(0x11000);
    Mem.bind(() => memory);
    const view = new DataView(memory.buffer), rect = 0x10100;
    const gdi = System.getInstance().gdiContext;
    const before = Object.getOwnPropertyDescriptor(gdi, 'getDC');
    const beforeDirty = Object.getOwnPropertyDescriptor(gdi, 'setOverlayDirty');
    const fills: number[][] = [];
    const dc = { save() {}, restore() {}, fillRect(...args: number[]) { fills.push(args); } };
    Object.defineProperty(gdi, 'getDC', { value: () => dc, configurable: true });
    Object.defineProperty(gdi, 'setOverlayDirty', { value: () => {}, configurable: true });
    try {
        const api = createWindowExports();
        [1, 2, 61, 26].forEach((value, i) => view.setInt32(rect + i * 4, value, true));
        expect(api.DrawFrameControl!({} as never, memory, [22, rect, 4, 0x2010])).toBe(1);
        expect(fills[0]).toEqual([1, 2, 60, 24]);
        expect(fills.length).toBeGreaterThan(1);
        expect([0, 4, 8, 12].map(i => view.getInt32(rect + i, true))).toEqual([3, 4, 59, 24]);
        expect(api.DrawFrameControl!({} as never, memory, [22, memory.length - 4, 4, 0x10])).toBe(0);
    } finally {
        if (before) Object.defineProperty(gdi, 'getDC', before);
        else Reflect.deleteProperty(gdi, 'getDC');
        if (beforeDirty) Object.defineProperty(gdi, 'setOverlayDirty', beforeDirty);
        else Reflect.deleteProperty(gdi, 'setOverlayDirty');
    }
});

test('giving a button its own class procedure back ends the subclassing', () => {
    const system = System.getInstance();
    const previous = system.process;
    const procedures = new Map([
        ['user32:defwindowproca', 0x21000], ['user32:defwindowprocw', 0x21010],
        ['user32:buttonwndproca', 0x22000], ['user32:buttonwndprocw', 0x22010],
    ]);
    resetUser32Classes();
    system.process = { dispatcher: { thunkGenerator: { getExportAddress: (name: string) => procedures.get(name) } } } as never;
    try {
        for (const own of [0x22000, 0x22010]) {
            const button = { isSystemControl: true, systemControlClass: 'Button', wndProc: 0x21000 } as WindowInfo;
            subclass(button, 0x401000);
            expect(button.wndProcSubclassed).toBe(true);
            subclass(button, own);
            expect([button.wndProcSubclassed, button.wndProc]).toEqual([false, 0x21000]);
        }
    } finally {
        system.process = previous;
        resetUser32Classes();
    }
});
