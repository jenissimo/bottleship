import { expect, test } from 'bun:test';
import { D3D8DeviceAdapter } from '../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter';
import { readD3D8ResetParams } from '../../src/worker/modules/d3d8/device-lifecycle';
import { devices } from '../../src/worker/modules/d3d8/shared-state';
import { createStateExports } from '../../src/worker/modules/d3d8/state';

test('D3D8 GetTransform writes the default identity before SetTransform and after Reset', () => {
    const device = new D3D8DeviceAdapter({ setFfpFilterVocabulary() {}, setGuestRequestedMsaa() {} } as never, 8, 8);
    const ptr = 0x100;
    const out = 64;
    const mem = new Uint8Array(128);
    const view = new DataView(mem.buffer);
    const getTransform = createStateExports().IDirect3DDevice8_GetTransform!;
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const get = (kind: number) => {
        mem.fill(0x5a, out);
        expect(getTransform({} as never, mem, [ptr, kind, out])).toBe(0);
        return Array.from(new Float32Array(mem.buffer, out, 16));
    };
    devices.set(ptr, device);
    try {
        for (const kind of [2, 3, 16, 23, 256, 511]) expect(get(kind)).toEqual(identity);
        const viewMatrix = Float32Array.from(identity);
        viewMatrix[13] = 151;
        device.setTransform(2, viewMatrix);
        expect(get(2)).toEqual(Array.from(viewMatrix));

        view.setUint32(4, 8, true);
        view.setUint32(8, 8, true);
        view.setUint32(32, 1, true);
        expect(device.reset(readD3D8ResetParams(mem, 4))).toBe(0);
        expect(get(2)).toEqual(identity);
    } finally {
        devices.delete(ptr);
    }
});
