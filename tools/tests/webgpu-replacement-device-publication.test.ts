import { afterEach, describe, expect, test } from "bun:test";
import { gpuDeviceLifecycle } from "../../src/worker/core/gpu/gpu-device-lifecycle";
import { WebGPUBackend } from "../../src/worker/backends/webgpu/webgpu-backend";
import { useWebGpuFlags } from "./helpers/scoped-globals";

interface FakeDevice {
    gpu: GPUDevice;
    lose(): void;
    finishProbe(): void;
    probing: Promise<void>;
}

useWebGpuFlags();

function anything(): unknown {
    return new Proxy(function () {}, {
        get: (_, key) => (key === "then" || typeof key === "symbol" ? undefined : anything()),
        apply: () => anything(),
    });
}

function fakeDevice(): FakeDevice {
    let lose!: () => void;
    let finishProbe!: () => void;
    let started!: () => void;
    const lost = new Promise<GPUDeviceLostInfo>((resolve) => {
        lose = () => resolve({ reason: "unknown", message: "test" } as GPUDeviceLostInfo);
    });
    const gate = new Promise<null>((resolve) => { finishProbe = () => resolve(null); });
    const probing = new Promise<void>((resolve) => { started = resolve; });
    const queue = new Proxy({}, { get: (_, key) => (key === "then" ? undefined : anything()), set: () => true });
    const own: Record<string, unknown> = {
        lost, queue,
        limits: {},
        features: new Set<string>(),
        addEventListener() {},
        popErrorScope() { started(); return gate; },
    };
    const gpu = new Proxy(own, {
        get: (target, key) => (key in target ? target[key as string] : key === "then" ? undefined : anything()),
    }) as unknown as GPUDevice;
    return { gpu, lose, finishProbe, probing };
}

interface Internals {
    device: GPUDevice | null;
    queue: GPUQueue | null;
    recreating: Promise<boolean> | null;
    requestDevice(): Promise<GPUDevice>;
    configureContext(): void;
    createDeviceResources(): void;
    handleDeviceLost(device: GPUDevice, info: GPUDeviceLostInfo): void;
}

function lostBackend(replacements: FakeDevice[]) {
    const backend = new WebGPUBackend();
    const inner = backend as unknown as Internals;
    const old = fakeDevice();
    inner.device = old.gpu;
    inner.queue = old.gpu.queue;
    inner.configureContext = () => {};
    inner.createDeviceResources = () => {};
    inner.requestDevice = async () => replacements.shift()!.gpu;
    inner.handleDeviceLost(old.gpu, { reason: "unknown", message: "test" } as GPUDeviceLostInfo);
    return { backend, recreated: inner.recreating! };
}

afterEach(() => {
    if (gpuDeviceLifecycle.status() !== "ok") gpuDeviceLifecycle.notifyRecreated({} as GPUDevice);
});

describe("replacement WebGPU device", () => {
    test("stays hidden while its capabilities are probed", async () => {
        const replacement = fakeDevice();
        const { backend, recreated } = lostBackend([replacement]);
        await replacement.probing;
        expect(backend.getDevice()).toBeNull();
        expect(backend.getQueue()).toBeNull();
        expect(gpuDeviceLifecycle.isUsable()).toBe(false);
        replacement.finishProbe();
        expect(await recreated).toBe(true);
        expect(backend.getDevice() === replacement.gpu).toBe(true);
        expect(backend.getQueue() === replacement.gpu.queue).toBe(true);
        expect(gpuDeviceLifecycle.isUsable()).toBe(true);
    });

    test("is never published when it is lost during the probe", async () => {
        const first = fakeDevice(), second = fakeDevice();
        const { backend, recreated } = lostBackend([first, second]);
        await first.probing;
        first.lose();
        await Promise.resolve();
        first.finishProbe();
        await second.probing;
        expect(backend.getDevice()).toBeNull();
        second.finishProbe();
        expect(await recreated).toBe(true);
        expect(backend.getDevice() === second.gpu).toBe(true);
    });
});
