// IDirect3DDevice8/9 SetCursorPosition against the one system pointer.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { resetDeviceCursor, setDeviceCursorImage, setDeviceCursorPosition, showDeviceCursor } from '../../src/worker/core/device-cursor';
import { System } from '../../src/worker/core/system';

const DEVICE = 0x1000;
const moves: Array<[number, number]> = [];
let restore: () => void;

beforeEach(() => {
    moves.length = 0;
    const input = System.getInstance().inputManager;
    const before = input.moveCursorTo;
    input.moveCursorTo = function (x, y) {
        moves.push([x, y]);
        return before.call(this, x, y);
    };
    restore = () => { input.moveCursorTo = before; };
    input.moveCursorTo(320, 240);
    moves.length = 0;
    setDeviceCursorImage(DEVICE, { width: 32, height: 32, pixels: new Uint8Array(32 * 32 * 4), hotspotX: 0, hotspotY: 0 }, true);
    showDeviceCursor(DEVICE, true);
});
afterEach(() => { restore(); resetDeviceCursor(); });

test('a hardware cursor moves the system pointer', () => {
    setDeviceCursorPosition(DEVICE, 100, 120);
    expect(moves).toEqual([[100, 120]]);
});

test('the position the pointer already has moves nothing, so WM_MOUSEMOVE handed on by DXUT ends', () => {
    const { x, y } = System.getInstance().inputManager.getMouseState();
    setDeviceCursorPosition(DEVICE, x, y);
    setDeviceCursorPosition(DEVICE, x, y);
    expect(moves).toEqual([]);
});
