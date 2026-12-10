import { expect, test } from "bun:test";
import { InputManager } from "../../src/worker/runtime/input/input-manager";
import { TimeService } from "../../src/worker/runtime/time";
import type { WindowManager } from "../../src/worker/runtime/windowing/window-manager";
import { INPUT_BUFFER_SIZE } from "../../src/input/sab-layout";

test("buffered input keeps event time in the guest uptime domain", () => {
    const time = TimeService.getInstance();
    const im = new InputManager({ getKeyboardTargetWindow: () => undefined } as unknown as WindowManager);
    im.setInputBuffer(new Int32Array(new ArrayBuffer(INPUT_BUFFER_SIZE)));
    im.setDInputMouseBufferSize(16);
    im.setDInputKeyboardBufferSize(16);
    im.setDInputGamepadBufferSize(16);
    const input = im as unknown as {
        _bufferDInputMouseEvents(buttons: number, wheel: number): void;
        _bufferDInputGamepadEvents(buttons: number, axes: [number, number, number, number], connected: boolean): void;
    };
    const start = 173;
    try {
        time.setMode("manual", start);
        im.injectKey(0x41, true);
        input._bufferDInputGamepadEvents(1, [0, 0, 0, 0], true);
        input._bufferDInputMouseEvents(1, 0);
        time.advanceByMs(31);
        input._bufferDInputMouseEvents(0, 0);
        time.advanceByMs(900);
        const onset = TimeService.GUEST_BOOT_UPTIME_MS + start;
        expect(im.drainDInputMouseEvents(16).map(e => [e.dwOfs, e.dwData, e.dwTimeStamp]))
            .toEqual([[12, 0x80, onset], [12, 0, onset + 31]]);
        expect(im.drainDInputKeyboardEvents(16).map(e => e.dwTimeStamp)).toEqual([onset]);
        expect(im.drainDInputGamepadEvents(16).map(e => e.dwTimeStamp)).toEqual([onset]);
    } finally {
        time.setMode("realtime");
    }
});
