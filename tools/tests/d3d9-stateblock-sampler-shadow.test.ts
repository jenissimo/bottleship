import { expect, test } from "bun:test";
import { D3D9Device } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";

const D3DSAMP_ADDRESSU = 1;
const D3DSAMP_MAGFILTER = 5;
const D3DSAMP_MAXANISOTROPY = 10;

function recordingDevice() {
    const writes: Array<[string, number, number]> = [];
    const device = Object.create(D3D9Device.prototype) as D3D9Device & Record<string, unknown>;
    const fields: Record<string, unknown> = {
        recordingStateBlock: true,
        samplerStates: new Map<number, number>(),
        recordStateBlock: () => {},
        syncSetterShadow: (fn: string, slot: number, value: number) => { writes.push([fn, slot, value]); },
    };
    for (const [name, value] of Object.entries(fields)) {
        Object.defineProperty(device, name, { value, writable: true, configurable: true });
    }
    return { device, writes };
}

test("recording a sampler state resyncs the guest shadow with the device default", () => {
    const { device, writes } = recordingDevice();
    for (const [type, expected] of [[D3DSAMP_ADDRESSU, 1], [D3DSAMP_MAGFILTER, 1], [D3DSAMP_MAXANISOTROPY, 1]]) {
        expect(device.setSamplerState(2, type, 3)).toBe(0);
        expect(writes.pop()).toEqual(["IDirect3DDevice9_SetSamplerState", (2 << 4) | type, expected]);
    }
});

test("recording a sampler state resyncs the guest shadow with a value the device already holds", () => {
    const { device, writes } = recordingDevice();
    (device.samplerStates as Map<number, number>).set((2 << 16) | D3DSAMP_ADDRESSU, 4);
    expect(device.setSamplerState(2, D3DSAMP_ADDRESSU, 3)).toBe(0);
    expect(writes.pop()).toEqual(["IDirect3DDevice9_SetSamplerState", (2 << 4) | D3DSAMP_ADDRESSU, 4]);
});
