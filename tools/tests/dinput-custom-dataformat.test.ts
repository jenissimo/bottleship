/** Own layouts only. Microsoft DIDEVICEOBJECTDATA.dwOfs is relative to the
 * application's current DIDATAFORMAT, for both buffered and immediate input.
 * https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee416611(v=vs.85) */
import { expect, test } from 'bun:test';
import { DInput, DirectInputDeviceObject } from '../../src/worker/modules/dinput/dinput';
import { System } from '../../src/worker/core/system';
import { Mem } from '../../src/worker/core/memory/mem-accessor';
import { InputManager } from '../../src/worker/runtime/input/input-manager';

type Kind = 'mouse' | 'keyboard' | 'joystick';
function fixture(kind: Kind) {
    const mem = new Uint8Array(0x200000), view = new DataView(mem.buffer);
    let next = 0x10000;
    let fastImpl: Function | undefined;
    Mem.bind(() => mem);
    const allocate = (n: number) => { const at = next; next += n + 16; return at; };
    // These tests call the actual exported HLE functions; generated COM stubs are not executed.
    const process: any = {
        getCurrentMemory: () => mem, memory: { allocAt: () => {}, alloc: allocate },
        dispatcher: { registerFastPath: (_dll: string, _name: string, impl: Function) => { fastImpl = impl; }, registerModule: () => {}, applyPendingRegistrations: () => {} },
        thunkGenerator: {
            generateStubDll: (_name: string, methods: any[]) => {
                const baseAddress = allocate(0x1000);
                return { baseAddress, stubCode: new Uint8Array(32 + methods.length * 8).fill(0xb8),
                    exportTable: new Map(methods.map((m, i) => [m.name.toLowerCase(), baseAddress + 16 + i * 8])) };
            }, allocateVTableMemory: allocate,
        },
    };
    const di = new DInput(); di.initialize(process);
    const device: any = { deviceType: kind, dataFormat: kind, acquired: false, isActionMapped: false,
        mouseInitialized: true, lastDInputAccumX: 0, lastDInputAccumY: 0,
        bufferedValue: (_offset: number, raw: number) => raw };
    (di as any).getDevice = () => device;
    const invoke = (name: string, args: number[]) => di.exports[`IDirectInputDeviceA_${name}`]!({ esp: 0x2000 } as any, mem, [0x777, ...args]);
    function setFormat(objects = [{ offset: 8, type: kind === 'mouse' ? 1 : (0x11 << 8) | 4 }], bytes = 32) {
        view.setUint32(0x1000, 24, true); view.setUint32(0x1004, 16, true); view.setUint32(0x1008, kind === 'joystick' ? 1 : 2, true);
        view.setUint32(0x100c, bytes, true); view.setUint32(0x1010, objects.length, true); view.setUint32(0x1014, 0x1100, true);
        objects.forEach((o, i) => { const at = 0x1100 + i * 16; view.setUint32(at, 0, true); view.setUint32(at + 4, o.offset, true); view.setUint32(at + 8, o.type, true); view.setUint32(at + 12, 0, true); });
        return invoke('SetDataFormat', [0x1000]);
    }
    expect(setFormat()).toBe(0); device.acquired = true;
    const events: Array<{ dwOfs: number; dwData: number; dwTimeStamp: number; dwSequence: number }> = [];
    const drain = (n: number) => events.splice(0, n);
    const source = {
        peekDInputEvents: () => events.slice(),
        getDInputMouseEventCount: () => events.length, getDInputKeyboardEventCount: () => events.length,
        drainDInputMouseEvents: drain, drainDInputKeyboardEvents: drain,
        takeDInputMouseOverflow: () => false, takeDInputKeyboardOverflow: () => false,
        noteGuestInputFlag: () => {}, noteGuestRelativeMouseRead: () => {},
        getMouseState: () => ({ x: 8, y: 0, buttons: 0 }), getDInputAccum: () => ({ x: 8, y: 0 }),
        consumeDInputWheel: () => 0, consumeMouseButtonLatch: () => 0,
        getKeyboardStateVk: () => { const keys = new Uint8Array(256); keys[0x57] = 128; keys[0x41] = 128; return keys; },
    };
    function withInput<T>(fn: () => T): T {
        const sys = System.getInstance() as any, previous = sys.inputManager; sys.inputManager = source;
        try { return fn(); } finally { sys.inputManager = previous; }
    }
    function data(maximum = 1, flags = 0, output = 0x2200) {
        view.setUint32(0x2100, maximum, true); view.setUint32(0x2000, 0x1234, true);
        const hr = withInput(() => invoke('GetDeviceData', [16, output, 0x2100, flags]));
        return { hr, count: view.getUint32(0x2100, true), offset: view.getUint32(0x2200, true), value: view.getInt32(0x2204, true),
            timestamp: view.getUint32(0x2208, true), sequence: view.getUint32(0x220c, true) };
    }
    const queue = (offset: number, value: number) => events.push({ dwOfs: offset, dwData: value, dwTimeStamp: 11, dwSequence: events.length + 1 });
    function stateFast(bytes: number, output: number) {
        view.setUint32(0x2004, 0x777, true); view.setUint32(0x2008, bytes, true); view.setUint32(0x200c, output, true);
        return withInput(() => fastImpl!(0x2000, view, mem, new Uint32Array(mem.buffer), { reg32: new Uint32Array(8) }));
    }
    return { di, mem, view, device, invoke, setFormat, queue, events, data, withInput, stateFast };
}
for (const kind of ['mouse', 'keyboard'] as const) {
    test(`custom ${kind}: buffered input uses requested offset without changing value/time/sequence`, () => {
        const f = fixture(kind); f.queue(kind === 'mouse' ? 0 : 0x11, kind === 'mouse' ? -8 : 128);
        expect(f.data()).toEqual({ hr: 0, count: 1, offset: 8, value: kind === 'mouse' ? -8 : 128, timestamp: 11, sequence: 1 });
    });
    test(`custom ${kind}: immediate input uses same requested offset and clears only its packet`, () => {
        const f = fixture(kind); f.mem.fill(0xcc, 0x2200, 0x2221);
        expect(f.withInput(() => (f.di as any).getDeviceStateImpl(f.mem, 0x777, 32, 0x2200))).toBe(0);
        expect(kind === 'mouse' ? f.view.getInt32(0x2208, true) : f.mem[0x2208]).toBe(kind === 'mouse' ? 8 : 128);
        expect(f.mem[0x2200]).toBe(0); expect(f.mem[0x2220]).toBe(0xcc);
        expect(f.withInput(() => (f.di as any).getDeviceStateImpl(f.mem, 0x777, 16, 0x2200))).toBe(0x80070057);
    });
}
test('custom count and PEEK ignore unselected objects and do not consume them', () => {
    const f = fixture('keyboard'); f.queue(0x1e, 128); f.queue(0x11, 128);
    expect(f.data(0, 0, 0).count).toBe(1); expect(f.events).toHaveLength(2);
    expect(f.data(1, 1)).toMatchObject({ hr: 0, count: 1, offset: 8, value: 128 }); expect(f.events).toHaveLength(2);
    expect(f.data()).toMatchObject({ count: 1, offset: 8 }); expect(f.events).toHaveLength(0);
});
test('custom consume leaves selected events past caller capacity queued', () => {
    const f = fixture('keyboard'); f.queue(0x1e, 128); f.queue(0x11, 128); f.queue(0x11, 0);
    expect(f.data()).toMatchObject({ hr: 0, count: 1, value: 128 }); expect(f.events).toHaveLength(1);
    expect(f.data()).toMatchObject({ hr: 0, count: 1, value: 0 }); expect(f.events).toHaveLength(0);
});
test('an empty selected subset drains irrelevant physical events without inventing data', () => {
    const f = fixture('mouse'); f.queue(4, 7);
    expect(f.data()).toMatchObject({ hr: 0, count: 0 }); expect(f.events).toHaveLength(0);
});
test('SetDataFormat replaces old binding and clears the old action-map path', () => {
    const f = fixture('mouse'); f.device.isActionMapped = true;
    expect(f.setFormat([{ offset: 16, type: 1 }], 24)).toBe(0); expect(f.device.isActionMapped).toBe(false);
    f.queue(0, 8); expect(f.data()).toMatchObject({ offset: 16, value: 8 });
});
test('standard DIMOUSESTATE returns to original path; subset with standard size stays filtered', () => {
    const f = fixture('mouse');
    const standard = [{ offset: 0, type: 1 }, { offset: 4, type: 0x101 }, { offset: 8, type: 0x201 },
        ...[0, 1, 2, 3].map(i => ({ offset: 12 + i, type: ((3 + i) << 8) | 4 }))];
    expect(f.setFormat(standard, 16)).toBe(0); expect(f.device.customFormat).toBeNull();
    f.queue(0, 8); expect(f.data()).toMatchObject({ offset: 0, value: 8 });
    expect(f.setFormat([{ offset: 0, type: 1 }], 16)).toBe(0); expect(f.device.customFormat).not.toBeNull();
    f.queue(4, 8); expect(f.data(0, 0, 0).count).toBe(0);
});
test('malformed/overlapping layouts leave the previous successful format unchanged', () => {
    const f = fixture('mouse'), before = structuredClone(f.device.customFormat);
    expect(f.setFormat([{ offset: 7, type: 1 }])).toBe(0x80070057);
    expect(f.setFormat([{ offset: 8, type: 1 }, { offset: 8, type: 0x101 }])).toBe(0x80070057);
    expect(f.device.customFormat).toEqual(before);
});
test('SetActionMap replaces a previously installed custom format', () => {
    const f = fixture('keyboard');
    f.view.setUint32(0x300c, 0, true); f.view.setUint32(0x3010, 0x4000, true);
    expect((f.di as any).setActionMap({}, f.mem, [0x777, 0x3000, 0, 1])).toBe(0);
    expect(f.device.customFormat).toBeNull(); expect(f.device.isActionMapped).toBe(true);
});
test('GUID and ANYINSTANCE select the intended physical axis', () => {
    const f = fixture('mouse');
    expect(f.setFormat([{ offset: 8, type: 0xffff03 }])).toBe(0);
    const guid = [0xe0,0x02,0x6d,0xa3,0xf3,0xc9,0xcf,0x11,0xbf,0xc7,0x44,0x45,0x53,0x54,0,0];
    f.mem.set(guid, 0x1800); f.view.setUint32(0x1100, 0x1800, true);
    expect(f.invoke('SetDataFormat', [0x1000])).toBe(0);
    f.queue(0, 8); expect(f.data()).toMatchObject({ offset: 8, value: 8 });
});
test('an unavailable optional object is omitted; a required object fails without replacing the old format', () => {
    const f = fixture('mouse');
    expect(f.setFormat([{ offset: 8, type: 0x8000c801 }])).toBe(0);
    expect(f.device.customFormat).toEqual([]); f.queue(0, 8); expect(f.data().count).toBe(0);
    expect(f.setFormat([{ offset: 8, type: 0x0000c801 }])).toBe(0x80070057);
    expect(f.device.customFormat).toEqual([]);
});

test('standard DIJOYSTATE2 keeps the existing state path for supported physical objects', () => {
    const f = fixture('joystick');
    const objects = [{ offset: 0, type: 2 }, { offset: 4, type: 0x102 }, { offset: 12, type: 0x202 },
        { offset: 16, type: 0x302 }, { offset: 32, type: 0x410 },
        ...Array.from({ length: 16 }, (_, i) => ({ offset: 48 + i, type: ((5 + i) << 8) | 4 }))];
    expect(f.setFormat(objects, 272)).toBe(0); expect(f.device.customFormat).toBeNull();
});

for (const kind of ['mouse', 'keyboard'] as const) test(`custom ${kind}: GetDeviceState fast path matches thunk body`, () => {
    const f = fixture(kind);
    expect(f.withInput(() => (f.di as any).getDeviceStateImpl(f.mem, 0x777, 32, 0x2200))).toBe(0);
    const slow = f.mem.slice(0x2200, 0x2220);
    f.device.lastDInputAccumX = 0; f.device.lastDInputAccumY = 0;
    f.mem.fill(0xcc, 0x2200, 0x2220);
    expect(f.stateFast(32, 0x2200)).toBe(0); expect(f.mem.slice(0x2200, 0x2220)).toEqual(slow);
});

function withSpace<T>(validate: (address: number, size: number, perms: string) => boolean, fn: () => T): T {
    const sys = System.getInstance() as any, previous = sys.process;
    sys.process = { addressSpace: { validateRange: validate } };
    try { return fn(); } finally { sys.process = previous; }
}
function withReadOnly<T>(ranges: Array<[number, number]>, fn: () => T): T {
    const overlaps = (a: number, n: number) => ranges.some(([b, m]) => a < b + m && a + n > b);
    return withSpace((a, n, perms) => !(perms.includes('w') && overlaps(a, n)) && a + n <= 0x200000, fn);
}

function objectInfo(f: ReturnType<typeof fixture>, obj: number, how: number) {
    f.mem.fill(0, 0x2400, 0x2600); f.view.setUint32(0x2400, 316, true);
    const hr = f.invoke('GetObjectInfo', [0x2400, obj, how]) >>> 0;
    return { hr, ofs: f.view.getUint32(0x2414, true), type: f.view.getUint32(0x2418, true) };
}

test('GetObjectInfo resolves offsets and ids through the selected format', () => {
    const f = fixture('mouse');
    expect(objectInfo(f, 8, 1)).toEqual({ hr: 0, ofs: 8, type: 1 });
    expect(objectInfo(f, 1, 2)).toEqual({ hr: 0, ofs: 8, type: 1 });
});

test('GetObjectInfo reports the format offset of an object moved to a new offset', () => {
    const f = fixture('mouse');
    expect(f.setFormat([{ offset: 20, type: 0x201 }], 32)).toBe(0);
    expect(objectInfo(f, 20, 1)).toEqual({ hr: 0, ofs: 20, type: 0x201 });
    expect(objectInfo(f, 0x201, 2)).toEqual({ hr: 0, ofs: 20, type: 0x201 });
    expect(objectInfo(f, 8, 1).hr).not.toBe(0);
    expect(objectInfo(f, 12, 1).hr).not.toBe(0);
});

test('SetDataFormat checks the header, object table and GUIDs against the region map', () => {
    const f = fixture('mouse');
    const before = structuredClone(f.device.customFormat);
    const unreadable = (from: number, length: number) =>
        withSpace((a, n) => !(a < from + length && a + n > from), () => f.invoke('SetDataFormat', [0x1000]) >>> 0);
    expect(unreadable(0x1000, 0x18)).toBe(0x80070057);
    expect(unreadable(0x1100, 0x10)).toBe(0x80070057);
    f.mem.set([0xe0, 0x02, 0x6d, 0xa3, 0xf3, 0xc9, 0xcf, 0x11, 0xbf, 0xc7, 0x44, 0x45, 0x53, 0x54, 0, 0], 0x1800);
    f.view.setUint32(0x1100, 0x1800, true);
    expect(unreadable(0x1800, 0x10)).toBe(0x80070057);
    expect(f.device.customFormat).toEqual(before);
    expect(unreadable(0x3000, 0x10)).toBe(0);
});

test('state reads into a read-only destination fail untouched on the thunk and fast paths', () => {
    const f = fixture('mouse'), sys = System.getInstance() as any, calls: string[] = [];
    const base = sys.inputManager;
    f.mem.fill(0xcc, 0x2200, 0x2220);
    const probe = new Proxy(base, { get: (t, k) => k === 'consumeDInputWheel' ? () => { calls.push('wheel'); return 0; }
        : k === 'consumeMouseButtonLatch' ? () => { calls.push('latch'); return 0; }
        : k === 'noteGuestRelativeMouseRead' ? () => { calls.push('relative'); } : t[k] });
    sys.inputManager = probe;
    try {
        const thunk = withReadOnly([[0x2200, 0x20]], () => f.withInput(() => (f.di as any).getDeviceStateImpl(f.mem, 0x777, 32, 0x2200)));
        expect(thunk >>> 0).toBe(0x80070057);
        expect(withReadOnly([[0x2200, 0x20]], () => f.stateFast(32, 0x2200))).toBeNull();
        expect(withReadOnly([[0x2210, 4]], () => f.withInput(() => (f.di as any).getDeviceStateImpl(f.mem, 0x777, 32, 0x2200))) >>> 0).toBe(0x80070057);
    } finally { sys.inputManager = base; }
    expect(f.mem.slice(0x2200, 0x2220).every(b => b === 0xcc)).toBe(true);
    expect(calls).toEqual([]);
});

test('buffered reads with a read-only destination or invalid count pointer keep the queue and buffer', () => {
    const f = fixture('keyboard'); f.queue(0x11, 128); f.queue(0x11, 0);
    f.mem.fill(0xcc, 0x2200, 0x2240);
    f.view.setUint32(0x2100, 2, true); f.view.setUint32(0x2000, 0x1234, true);
    const call = (output: number, count: number, flags = 0) => f.withInput(() => f.invoke('GetDeviceData', [16, output, count, flags]) >>> 0);
    expect(withReadOnly([[0x2200, 0x40]], () => call(0x2200, 0x2100))).toBe(0x80070057);
    expect(withReadOnly([[0x2200, 0x40]], () => call(0x2200, 0x2100, 1))).toBe(0x80070057);
    expect(withReadOnly([[0x2100, 4]], () => call(0x2200, 0x2100))).toBe(0x80070057);
    expect(withReadOnly([[0x2100, 4]], () => call(0, 0x2100))).toBe(0x80070057);
    expect(f.events).toHaveLength(2);
    expect(f.mem.slice(0x2200, 0x2240).every(b => b === 0xcc)).toBe(true);
    expect(f.view.getUint32(0x2100, true)).toBe(2);
    expect(withReadOnly([], () => call(0x2200, 0x2100))).toBe(0);
    expect(f.events).toHaveLength(0);
});

test('a POV-only joystick format receives hat changes from the real InputManager through PEEK and drain', () => {
    const f = fixture('joystick');
    expect(f.setFormat([{ offset: 0, type: 0x10 | (4 << 8) }], 4)).toBe(0);
    const im = new InputManager({ getKeyboardTargetWindow: () => undefined } as any);
    im.setDInputGamepadBufferSize(16);
    const feed = im as unknown as { _bufferDInputGamepadEvents(buttons: number, axes: [number, number, number, number], connected: boolean): void };
    const sys = System.getInstance() as any, previous = sys.inputManager; sys.inputManager = im;
    const read = (flags = 0) => {
        f.view.setUint32(0x2100, 4, true); f.view.setUint32(0x2000, 0x1234, true);
        const hr = f.invoke('GetDeviceData', [16, 0x2200, 0x2100, flags]);
        const count = f.view.getUint32(0x2100, true);
        return { hr, data: Array.from({ length: count }, (_, i) => [f.view.getUint32(0x2200 + i * 16, true), f.view.getUint32(0x2204 + i * 16, true)]) };
    };
    try {
        const up = 1 << 12, right = 1 << 15;
        feed._bufferDInputGamepadEvents(up, [0, 0, 0, 0], true);
        feed._bufferDInputGamepadEvents(up | right, [0, 0, 0, 0], true);
        feed._bufferDInputGamepadEvents(0, [0, 0, 0, 0], true);
        const expected = [[0, 0], [0, 4500], [0, 0xffffffff]];
        expect(read(1)).toEqual({ hr: 0, data: expected });
        expect(im.getDInputGamepadEventCount()).toBeGreaterThan(3);
        expect(read(1)).toEqual({ hr: 0, data: expected });
        f.view.setUint32(0x2100, 3, true);
        expect(read()).toEqual({ hr: 0, data: expected });
        expect(read()).toEqual({ hr: 0, data: [] });
        expect(im.getDInputGamepadEventCount()).toBe(0);
    } finally { sys.inputManager = previous; }
});

test('a custom joystick format applies DIPROP_RANGE to the physical axis in buffered and immediate reads', () => {
    const f = fixture('joystick');
    expect(f.setFormat([{ offset: 8, type: 2 }], 16)).toBe(0);
    f.device.axisRanges = [-1000, 1000, -1000, 1000, -1000, 1000, -1000, 1000];
    f.device.bufferedValue = (offset: number, raw: number) => DirectInputDeviceObject.prototype.bufferedValue.call(f.device, offset, raw);
    const im = new InputManager({ getKeyboardTargetWindow: () => undefined } as any);
    im.setDInputGamepadBufferSize(16);
    const feed = im as unknown as { _bufferDInputGamepadEvents(buttons: number, axes: [number, number, number, number], connected: boolean): void };
    const sys = System.getInstance() as any, previous = sys.inputManager; sys.inputManager = im;
    try {
        feed._bufferDInputGamepadEvents(0, [32767, 0, 0, 0], true);
        f.view.setUint32(0x2100, 4, true); f.view.setUint32(0x2000, 0x1234, true);
        expect(f.invoke('GetDeviceData', [16, 0x2200, 0x2100, 0])).toBe(0);
        expect(f.view.getUint32(0x2100, true)).toBe(1);
        expect(f.view.getUint32(0x2200, true)).toBe(8);
        expect(f.view.getInt32(0x2204, true)).toBe(1000);
        const axes: [number, number, number, number] = [32767, 0, 0, 0];
        im.getGamepadState = () => ({ connected: true, buttons: 0, axes });
        expect(f.invoke('GetDeviceState', [16, 0x2300])).toBe(0);
        expect(f.view.getInt32(0x2308, true)).toBe(1000);
        axes[0] = -32767;
        expect(f.invoke('GetDeviceState', [16, 0x2300])).toBe(0);
        expect(f.view.getInt32(0x2308, true)).toBe(-1000);
    } finally { sys.inputManager = previous; }
});

test('DIPROP_RANGE by offset resolves through the custom format', () => {
    const f = fixture('joystick');
    expect(f.setFormat([{ offset: 8, type: 2 }], 16)).toBe(0);
    const device = Object.assign(Object.create(DirectInputDeviceObject.prototype), { deviceType: 'joystick', customFormat: f.device.customFormat, axisRanges: null });
    const header = (obj: number, min = 0, max = 0) => {
        f.view.setUint32(0x3000, 24, true); f.view.setUint32(0x3004, 16, true); f.view.setUint32(0x3008, obj, true); f.view.setUint32(0x300c, 1, true);
        f.view.setInt32(0x3010, min, true); f.view.setInt32(0x3014, max, true);
        return 0x3000;
    };
    expect(device.rangeProperty(f.view, header(8, -1000, 1000), true)).toBe(0);
    expect(device.axisRanges.slice(0, 2)).toEqual([-1000, 1000]);
    expect(device.rangeProperty(f.view, header(0, -5, 5), true)).toBe(0x80070002);
    expect(device.rangeProperty(f.view, header(8), false)).toBe(0);
    expect(f.view.getInt32(0x3010, true)).toBe(-1000);
    expect(f.view.getInt32(0x3014, true)).toBe(1000);
});

test('DirectInput8 keyboard object names use the requested interface and stay inside dwSize', () => {
    const f = fixture('keyboard');
    expect(f.setFormat([{ offset: 8, type: (0x1c << 8) | 4 }])).toBe(0);
    for (const [iface, size] of [['8W', 576], ['8W', 552], ['8A', 316], ['A', 292]] as const) {
        const p = 0x2400;
        f.mem.fill(0xcc, p, p + 600);
        f.view.setUint32(p, size, true);
        const info = f.di.exports[`IDirectInputDevice${iface}_GetObjectInfo`]!;
        expect(info({} as any, f.mem, [0x777, p, 8, 1])).toBe(0);
        expect(f.view.getUint32(p, true)).toBe(size);
        expect(f.view.getUint32(p + 20, true)).toBe(8);
        const wide = iface === '8W';
        const bytes = f.mem.slice(p + 32, p + 32 + (wide ? 12 : 6));
        expect(new TextDecoder(wide ? 'utf-16le' : 'utf-8').decode(bytes)).toBe('Enter\0');
        expect(f.mem[p + size - 1]).toBe(0);
        expect(f.mem[p + size]).toBe(0xcc);
    }
});

test('DirectInput8W EnumObjects passes a wide object to the guest callback', () => {
    const f = fixture('keyboard');
    let p = 0;
    (f.di as any).process.dispatcher.callbackManager = {
        saveSuspendedThunkContext: () => 1,
        invokeCallback: (_cb: number, args: number[]) => { p = args[0]; return { callbackId: 1 }; },
        getPendingCallback: () => undefined,
    };
    f.di.exports.IDirectInputDevice8W_EnumObjects!({} as any, f.mem, [0x777, 0x1234, 0, 0]);
    expect(p).toBeGreaterThan(0);
    expect(f.view.getUint32(p, true)).toBe(576);
    const name = new TextDecoder('utf-16le').decode(f.mem.slice(p + 32, p + 552)).split('\0')[0];
    expect(name.length).toBeGreaterThan(0);
    expect(name).toMatch(/^[ -~]+$/);
});

test('GetDeviceInfo writes the device names in the width of the interface and stays inside dwSize', () => {
    const f = fixture('keyboard');
    for (const [iface, size, names] of [['8W', 1100, 520], ['8W', 1080, 520], ['A', 580, 260], ['A', 560, 260]] as const) {
        const p = 0x3000;
        f.mem.fill(0xcc, p, p + 1200);
        f.view.setUint32(p, size, true);
        expect(f.di.exports[`IDirectInputDevice${iface}_GetDeviceInfo`]!({} as any, f.mem, [0x777, p])).toBe(0);
        expect(f.view.getUint32(p, true)).toBe(size);
        const decoder = new TextDecoder(iface === '8W' ? 'utf-16le' : 'utf-8');
        const name = (at: number) => decoder.decode(f.mem.slice(p + at, p + at + names)).split('\0')[0];
        expect([name(40), name(40 + names)]).toEqual(['Keyboard', 'Standard Keyboard']);
        expect(f.mem[p + size]).toBe(0xcc);
    }
});

test('DirectInput8W EnumDevices passes wide device names to the guest callback', () => {
    const f = fixture('keyboard');
    let p = 0;
    (f.di as any).process.dispatcher.callbackManager = {
        saveSuspendedThunkContext: () => 1,
        invokeCallback: (_cb: number, args: number[]) => { p = args[0]!; return { callbackId: 1 }; },
        getPendingCallback: () => undefined,
    };
    f.di.exports.IDirectInput8W_EnumDevices!({} as any, f.mem, [0x777, 0x13, 0x1234, 0, 0]);
    expect(f.view.getUint32(p, true)).toBe(1100);
    expect(new TextDecoder('utf-16le').decode(f.mem.slice(p + 40, p + 560)).split('\0')[0]).toBe('Keyboard');
});
