import { expect, test } from "bun:test";
import { DirectInputDeviceObject } from "../../src/worker/modules/dinput/dinput";

const DI_OK = 0;
const DIERR_NOTACQUIRED = 0x8007000c;
const DIERR_INPUTLOST = 0x8007001e;

for (const kind of ["gamepad", "joystick", "keyboard", "mouse"] as const) {
    test(`DirectInput Poll requires acquisition and preserves device loss for ${kind}`, () => {
        const device = new DirectInputDeviceObject(0);
        try {
            device.deviceType = kind;
            expect(device.poll()).toBe(DIERR_NOTACQUIRED);
            expect(device.acquired).toBeFalse();
            device.acquired = true;
            expect(device.poll()).toBe(DI_OK);
            expect(device.poll()).toBe(DI_OK);
            device.inputLost = true;
            expect(device.poll()).toBe(DIERR_INPUTLOST);
            expect(device.inputLost).toBeTrue();
            device.inputLost = false;
            expect(device.poll()).toBe(DI_OK);
            device.acquired = false;
            expect(device.poll()).toBe(DIERR_NOTACQUIRED);
        } finally {
            device.release();
        }
    });
}
