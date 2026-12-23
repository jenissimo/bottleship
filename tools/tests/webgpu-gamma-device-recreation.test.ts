import { describe, expect, test } from "bun:test";
import { WebGPUBackend } from "../../src/worker/backends/webgpu/webgpu-backend";
import { PostFxChain } from "../../src/worker/backends/webgpu/postfx/post-fx-chain";

interface Internals {
    device: unknown;
    format: string;
    postFx: PostFxChain | null;
    gammaLut: Float32Array | null;
    createDeviceResources(): void;
}

function backend(): WebGPUBackend & Internals {
    const be = Object.create(WebGPUBackend.prototype) as WebGPUBackend & Internals;
    be.device = { limits: {} };
    be.format = "bgra8unorm";
    be.postFx = null;
    be.gammaLut = null;
    be.createDeviceResources();
    return be;
}

const ramp = () => new Float32Array(256).fill(0.5);

describe("the WebGPU gamma LUT across device recreation", () => {
    test("a non-identity ramp is reapplied to the replacement device", () => {
        const be = backend();
        be.updateGammaLUT(ramp(), ramp(), ramp(), false);
        expect(be.postFx!.hasGamma()).toBe(true);
        be.createDeviceResources();
        expect(be.postFx!.hasGamma()).toBe(true);
    });

    test("a cleared ramp stays cleared after the device is recreated", () => {
        const be = backend();
        be.updateGammaLUT(ramp(), ramp(), ramp(), false);
        be.clearGammaLUT();
        expect(be.postFx!.hasGamma()).toBe(false);
        be.createDeviceResources();
        expect(be.postFx!.hasGamma()).toBe(false);
    });

    test("an identity ramp also drops the cached table", () => {
        const be = backend();
        be.updateGammaLUT(ramp(), ramp(), ramp(), false);
        be.updateGammaLUT(ramp(), ramp(), ramp(), true);
        be.createDeviceResources();
        expect(be.postFx!.hasGamma()).toBe(false);
    });
});
