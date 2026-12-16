import { expect, spyOn, test } from "bun:test";
import { DInput, DirectInputDeviceObject } from "../../src/worker/modules/dinput/dinput";
import { System } from "../../src/worker/core/system";

const INVALID = 0x80070057;
const PROP = 32;
const BUF = 128;

function header(how: number, obj: number, lo = -10000, hi = 10000): DataView {
    const view = new DataView(new ArrayBuffer(512));
    [24, 16, obj, how, lo, hi].forEach((value, i) => view.setInt32(PROP + i * 4, value, true));
    return view;
}

test("DirectInput honors per-object ranges in immediate and buffered reads", () => {
    const d = new DirectInputDeviceObject(0);
    const input = System.getInstance().inputManager;
    const spy = spyOn(input, "getGamepadState").mockReturnValue({
        connected: true, axes: [-32767, 32767, -16384, 0], buttons: 1,
    });
    try {
        d.deviceType = "gamepad";
        d.dataFormat = "gamepad";
        d.acquired = true;
        const data = header(0, 0);
        const mem = new Uint8Array(data.buffer);
        const module = Object.assign(new DInput() as any, {
            process: { getCurrentMemory: () => mem }, getDevice: () => d,
        });
        // Four DIDFT_ABSAXIS instances via DIPH_BYID, as in NFS Underground.
        for (const id of [2, 258, 514, 770]) expect(d.rangeProperty(header(2, id), PROP, true)).toBe(0);
        expect(module.getDeviceStateImpl(mem, 1, 80, BUF)).toBe(0);
        const offsets = [0, 4, 12, 16];
        expect(offsets.map(ofs => data.getInt32(BUF + ofs, true))).toEqual([-10000, 10000, -5000, 0]);
        expect(data.getUint32(BUF + 32, true)).toBe(0xffffffff);
        expect(data.getUint8(BUF + 48)).toBe(128);
        expect(offsets.map((ofs, i) => d.bufferedValue(ofs, input.getGamepadState().axes[i]))).toEqual([-10000, 10000, -5000, 0]);
        expect(d.bufferedValue(48, 128)).toBe(128);
        const read = header(1, 12, 0, 0);
        expect(d.rangeProperty(read, PROP, false)).toBe(0);
        expect([read.getInt32(PROP + 16, true), read.getInt32(PROP + 20, true)]).toEqual([-10000, 10000]);
    } finally {
        spy.mockRestore();
        d.release();
    }
});

test("ranges are monotone, local to the device and isolated across axes and snapshots", () => {
    const a = new DirectInputDeviceObject(0);
    const b = new DirectInputDeviceObject(0);
    try {
        a.deviceType = b.deviceType = "joystick";
        expect(a.rangeProperty(header(0, 0, -1000, 1000), PROP, true)).toBe(0);
        expect(a.rangeProperty(header(1, 4, 0, 255), PROP, true)).toBe(0);
        const samples = [-32768, -32767, -16384, 0, 16384, 32767];
        expect(samples.map(x => a.bufferedValue(0, x))).toEqual([-1000, -1000, -500, 0, 500, 1000]);
        expect(samples.map(y => a.bufferedValue(4, y))).toEqual([0, 0, 64, 128, 192, 255]);
        expect(samples.map(x => b.bufferedValue(0, x))).toEqual([0, 1, 16384, 32768, 49152, 65535]);
        const saved = DirectInputDeviceObject.captureObject(a);
        expect(a.rangeProperty(header(0, 0), PROP, true)).toBe(0);
        expect(saved.axisRanges).toEqual([-1000, 1000, 0, 255, -1000, 1000, -1000, 1000]);
        expect(a.bufferedValue(0, -32343)).toBe(-9871);
        expect(a.bufferedValue(0, 32343)).toBe(9871);
    } finally {
        a.release();
        b.release();
    }
});

test("bad property records cannot alter the range or write past guest memory", () => {
    const d = new DirectInputDeviceObject(0);
    try {
        d.deviceType = "gamepad";
        const bad = header(0, 0);
        bad.setUint32(PROP, 20, true);
        expect(d.rangeProperty(bad, PROP, true)).toBe(INVALID);
        expect(d.rangeProperty(header(1, 0), 504, false)).toBe(INVALID);
        expect(d.rangeProperty(header(1, 8), PROP, true)).toBe(0x80070002);
        expect(d.rangeProperty(header(1, 48), PROP, true)).toBe(0x80004001);
        expect(d.rangeProperty(header(0, 0, 1, -1), PROP, true)).toBe(INVALID);
        expect(d.rangeProperty(header(0, 0, 0, 0), PROP, true)).toBe(INVALID);
        expect(d.axisRanges).toBeNull();
    } finally {
        d.release();
    }
});
