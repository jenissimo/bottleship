import { afterAll, describe, expect, test } from "bun:test";
import type { DxbcTranslator } from "../../src/worker/backends/d3d1x/translator";
import { WebGPUBackend } from "../../src/worker/backends/webgpu/webgpu-backend";
import { presentedClientPlacement, setGuestView } from "../../src/worker/backends/webgpu/shared/present-geometry";
import { gpuDeviceLifecycle } from "../../src/worker/core/gpu/gpu-device-lifecycle";
import type { System } from "../../src/worker/core/system";
import { RuntimeServices } from "../../src/worker/runtime/runtime-services";
import { windows } from "../../src/worker/modules/user32/shared-state";
import { presentingDeviceWindow } from "../../src/worker/runtime/windowing/fullscreen-window";
import { WindowManager, type WindowObject } from "../../src/worker/runtime/windowing/window-manager";
import { Win64Call, Win64Imports } from "../../src/worker/wwt/win64/abi";
import { installWindowGdi } from "../../src/worker/wwt/win64/gdi";
import type { Win64Machine } from "../../src/worker/wwt/win64/machine";
import { Win64Memory } from "../../src/worker/wwt/win64/memory";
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

function paint(services: RuntimeServices, windowManager: WindowManager) {
    const memory = new Win64Memory(new WebAssembly.Memory({ initial: 17 }), 16 << 16);
    const imports = new Win64Imports(memory);
    const call = new Win64Call(memory, memory.limit, {
        cpu64: { GPR: 0, GS_BASE: 128, SIZE: 512 }, cpu: { XMM: 160 },
    });
    const bytes = memory.allocate(65536);
    const pixels: number[][] = [];
    let dirty = false;
    const ctx = {
        putImageData(image: ImageData, x: number, y: number) { pixels.push([x, y, ...image.data]); },
    };
    const gdiContext = { getOverlayCtx: () => ctx, setOverlayDirty(value: boolean) { dirty = value; } };
    const gdi = installWindowGdi({ imports, memory } as Win64Machine, { services, windowManager, gdiContext } as unknown as System);
    const invoke = (dll: string, fn: string, ...args: bigint[]) => {
        call.enter(0x123456789n, bytes + 65536n, args);
        imports.dispatch(call, imports.resolve(dll, fn)!);
        return call.reg(0);
    };
    const dc = invoke("user32.dll", "GetDC", 4n);
    [40, 1, -1, 0x00200001].forEach((n, i) => memory.set32(bytes + BigInt(i * 4), n));
    memory.set32(bytes + 40n, 0x123456);
    expect(invoke("gdi32.dll", "SetDIBitsToDevice", dc, 1n, 2n, 1n, 1n, 0n, 0n, 0n, 1n, bytes + 40n, bytes, 0n)).toBe(1n);
    expect(dirty).toBe(true);
    expect(pixels).toEqual([[65, 34, 0x12, 0x34, 0x56, 255]]);
    gdi.dispose();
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

    test("window geometry, GDI and DXGI use one present owner across GPU replacement", async () => {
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
        const oldUsage = globals.GPUTextureUsage, oldImage = globals.ImageData;
        const observers = gpuDeviceLifecycle.report().observers;
        globals.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 };
        globals.ImageData ??= class {
            readonly data: Uint8ClampedArray;
            constructor(readonly width: number, readonly height: number) { this.data = new Uint8ClampedArray(width * height * 4); }
        };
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
            paint(services, windowManager);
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
            if (oldImage === undefined) delete globals.ImageData;
            else globals.ImageData = oldImage;
        }
        expect(gpuDeviceLifecycle.report().observers).toEqual(observers);
        expect(presentingDeviceWindow()).toBe(0);
    });
});
