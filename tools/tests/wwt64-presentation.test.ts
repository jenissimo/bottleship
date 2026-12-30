import { afterAll, describe, expect, test } from "bun:test";
import type { DxbcTranslator } from "../../src/worker/backends/d3d1x/translator";
import { WebGPUBackend } from "../../src/worker/backends/webgpu/webgpu-backend";
import { presentedClientPlacement, setGuestView } from "../../src/worker/backends/webgpu/shared/present-geometry";
import { gpuDeviceLifecycle } from "../../src/worker/core/gpu/gpu-device-lifecycle";
import { RuntimeServices } from "../../src/worker/runtime/runtime-services";
import { windows } from "../../src/worker/modules/user32/shared-state";
import { presentingDeviceWindow } from "../../src/worker/runtime/windowing/fullscreen-window";
import { WindowManager, type WindowObject } from "../../src/worker/runtime/windowing/window-manager";
import { D3D1xPresenter } from "../../src/worker/backends/d3d1x/presenter";
import { WindowView } from "../../src/worker/wwt/win64/window-view";

function setup() {
    const root = { hwnd: 3, visible: true, rect: { x: 32, y: 16, w: 256, h: 128 }, style: 0 } as WindowObject;
    const child = { hwnd: 4, visible: true, rect: { x: 32, y: 16, w: 128, h: 64 }, style: 0x40000000,
        parent: 3, wndClass: { style: 0 } } as WindowObject;
    const windowManager = new WindowManager();
    windowManager.getWindow = h => h === 3 ? root : h === 4 ? child : undefined;
    for (const window of [root, child]) windows.set(window.hwnd, new WindowView(window, 0));
    const services = new RuntimeServices();
    let loads = 0, failures = 0;
    const presenter = new D3D1xPresenter({ services, windowManager }, async () => {
        loads++;
        return {} as DxbcTranslator;
    });
    presenter.onFailure = () => { failures++; };
    return { root, child, presenter, services, windowManager, counts: () => ({ loads, failures }) };
}

function gpu() {
    return {
        limits: { maxTextureDimension2D: 8192 },
        createTexture({ size }: { size: { width: number; height: number } }) {
            return { ...size, createView: () => ({}), destroy() {} };
        },
        createCommandEncoder: () => ({ finish: () => ({}) }),
        queue: { submit() {} },
    } as unknown as GPUDevice;
}

describe("Win64 graphics session", () => {
    afterAll(() => { windows.clear(); });

    test("CPU and GDI startup can continue without WebGPU or a DXBC compiler", async () => {
        const { presenter, counts } = setup();
        try {
            expect(presenter.withValidation(() => 17)).toBe(17);
            expect(await presenter.acquireDevice()).toBe(0x887a0004);
            await presenter.whenValidated();
            expect(counts()).toEqual({ loads: 0, failures: 0 });
        } finally { presenter.dispose(); }
    });

    test("window geometry and DXGI use one present owner across GPU replacement", async () => {
        const { presenter, root, counts, services, windowManager } = setup();
        const { render } = services;
        let device = gpu();
        const backend = Object.assign(Object.create(WebGPUBackend.prototype), {
            getDevice: () => device, isDeviceUsable: () => gpuDeviceLifecycle.isUsable(),
            whenDeviceReady: async () => gpuDeviceLifecycle.isUsable(),
            ensureCanvasConfigured() {}, getScreenCanvas: () => null, mirrorPresentedFrame: () => true,
            getContext: () => ({ getCurrentTexture: () => ({ width: 512, height: 256, createView: () => ({}) }) }),
            drawTexture() {},
        });
        render.setBackend(backend);
        const globals = globalThis as Record<string, unknown>;
        const oldUsage = globals.GPUTextureUsage;
        const observers = gpuDeviceLifecycle.report().observers;
        globals.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 };
        try {
            setGuestView(0, 0, 512, 256);
            const [first, same] = await Promise.all([presenter.acquireDevice(), presenter.acquireDevice()]);
            if (typeof first === "number" || typeof same === "number") throw new Error("CreateDevice failed");
            expect(first).toBe(same);
            const target = { api: 110, width: 128, height: 64, format: 28, hwnd: 4 } as const;
            expect(first.beginSwapChain!(target)).toBe(0);
            expect(first.present(target, 0, 0)).toBe(0);
            expect(presentingDeviceWindow()).toBe(4);
            expect([...presentedClientPlacement().place]).toEqual([0.125, 0.125, 0.375, 0.375]);
            expect(render.getGuestPresentSerial()).toBe(1);
            root.rect.x += 64;
            render.getActive()!.repaintLastFrame!();
            expect([...presentedClientPlacement().place]).toEqual([0.25, 0.125, 0.5, 0.375]);
            expect(render.getGuestPresentSerial()).toBe(1);
            gpuDeviceLifecycle.notifyLost("test", "Win64 device removed");
            expect(first.removed).toBe(true);
            expect(render.getActive()).toBeNull();
            expect(first.present(target, 0, 0)).toBe(0x887a0005);
            expect(presenter.withValidation(() => 18)).toBe(18);
            device = gpu();
            gpuDeviceLifecycle.notifyRecreated(device);
            const next = await presenter.acquireDevice();
            if (typeof next === "number") throw new Error("Replacement unavailable");
            expect(next).not.toBe(first);
            expect(next.beginSwapChain!(target)).toBe(0);
            expect(next.present(target, 1, 0)).toBe(0);
            expect(first.present(target, 0, 0)).toBe(0x887a0005);
            expect(presenter.getCounters().presents).toBe(2);
            expect(render.getGuestPresentSerial()).toBe(2);
            expect(counts()).toEqual({ loads: 1, failures: 0 });
        } finally {
            presenter.dispose();
            if (!gpuDeviceLifecycle.isUsable()) gpuDeviceLifecycle.notifyRecreated(device);
            setGuestView(0, 0, 0, 0);
            if (oldUsage === undefined) delete globals.GPUTextureUsage;
            else globals.GPUTextureUsage = oldUsage;
        }
        expect(gpuDeviceLifecycle.report().observers).toEqual(observers);
        expect(presentingDeviceWindow()).toBe(0);
    });
});
