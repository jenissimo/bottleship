/** A dialog over the picture of a game: the picture stays beneath it, and the game's Clear does not erase it. */
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { GlideBackendExecutor } from "../../src/worker/backends/webgpu/glide/glide-backend-executor";
import { System } from "../../src/worker/core/system";
import { DDrawPresenter } from "../../src/worker/modules/ddraw/presenter";
import { GDIContext } from "../../src/worker/modules/gdi32/context";
import { clearOverlayUnderDialogs } from "../../src/worker/modules/user32/dialog-overlay";
import { windows, type WindowInfo } from "../../src/worker/modules/user32/shared-state";

const { services, gdiContext } = System.getInstance();
const spies: { mockRestore(): void }[] = [];
afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    windows.clear();
});

const view = {} as GPUTextureView, target = {} as GPUTextureView;
function backend() {
    const submit = mock(() => {}), drawTexture = mock((..._args: unknown[]) => {});
    const fake = {
        kind: "webgpu", drawTexture, getQueue: () => ({ submit }),
        getDevice: () => ({ createCommandEncoder: () => ({ finish: () => ({}) }) }),
        getContext: () => ({ getCurrentTexture: () => ({ width: 1280, height: 960, createView: () => target }) }),
    };
    spies.push(spyOn(services.render, "getBackend").mockReturnValue(fake as never));
    return { fake, submit, drawTexture };
}

/** Each presenter with the last frame that it showed, and what the game does to take that frame away. */
const presenters: [name: string, make: (fake: unknown) => { presenter: { redrawBeneath(): void }; release(): void }][] = [
    ["DirectDraw", () => {
        const presenter = new DDrawPresenter({} as never), surface = { width: 640, height: 480, gpuTextureView: view as GPUTextureView | undefined };
        Object.assign(presenter, { lastPresented: { view, width: 640, height: 480, surface } });
        return { presenter, release: () => { surface.gpuTextureView = undefined; } };
    }],
    ["Direct3D 8", () => {
        const presenter: D3D8DeviceAdapter = Object.create(D3D8DeviceAdapter.prototype);
        Object.assign(presenter, { splitScreen: null, lastPresentSource: { width: 640, height: 480, gpuTextureView: view } });
        return { presenter, release: () => { Object.assign(presenter, { lastPresentSource: null }); } };
    }],
    ["Glide", fake => {
        const presenter = new GlideBackendExecutor(fake as never);
        Object.assign(presenter, { offscreenTexture: { width: 640, height: 480 }, offscreenView: view, hasRenderedFrame: true });
        return { presenter, release: () => { Object.assign(presenter, { offscreenTexture: null }); } };
    }],
];

test.each(presenters)("%s draws its last frame again, as long as there is one", (_name, make) => {
    const { fake, submit, drawTexture } = backend(), { presenter, release } = make(fake);
    presenter.redrawBeneath();
    expect(drawTexture.mock.calls.map(([source, to]) => source === view && to === target)).toEqual([true]);
    expect(submit).toHaveBeenCalledTimes(1);
    release();
    presenter.redrawBeneath();
    expect(submit).toHaveBeenCalledTimes(1);
});

test("a Direct3D 8 device in the render worker asks its screen here", () => {
    const repaintLastFrame = mock(() => {}), presenter: D3D8DeviceAdapter = Object.create(D3D8DeviceAdapter.prototype);
    Object.assign(presenter, { splitScreen: { repaintLastFrame } });
    presenter.redrawBeneath();
    expect(repaintLastFrame).toHaveBeenCalledTimes(1);
});

test("Clear of the game keeps the dialogs on the overlay", () => {
    const keep: unknown[] = [];
    spies.push(spyOn(gdiContext, "clearOverlay").mockImplementation(rects => { keep.push(rects); }));
    clearOverlayUnderDialogs();
    const window = (handle: number, fields: Partial<WindowInfo>) => windows.set(handle, {
        handle, title: "", style: 0, x: 0, y: 0, width: 0, height: 0, children: [], visible: true, wndProc: 0, userData: 0, ...fields,
    });
    window(1, { x: 20, y: 30, width: 200, height: 100, nativeClassName: "#32770", children: [2], overlayOnFlipScreen: true, title: "Quit?" });
    window(2, { width: 50, height: 20, parent: 1, style: 0x50000000, isSystemControl: true, systemControlClass: "button", title: "OK" });
    clearOverlayUnderDialogs();
    expect(keep).toEqual([undefined, [{ x: 20, y: 30, w: 200, h: 100 }]]);
});

test("the overlay is cleared around what stays", () => {
    const calls: [string, ...unknown[]][] = [];
    const ctx = new Proxy({}, { get: (_target, name: string) => (...args: unknown[]) => { calls.push([name, ...args]); } });
    const gdi: GDIContext = Object.create(GDIContext.prototype);
    Object.assign(gdi, { overlayCtx: ctx, overlayCanvas: { width: 640, height: 480 } });
    gdi.clearOverlay([{ x: 20, y: 30, w: 200, h: 100 }]);
    expect(calls).toEqual([["save"], ["beginPath"], ["rect", 0, 0, 640, 480], ["rect", 20, 30, 200, 100], ["clip", "evenodd"], ["clearRect", 0, 0, 640, 480], ["restore"]]);
    expect(gdi.hasOverlayContent()).toBe(true);
    gdi.clearOverlay();
    expect(gdi.hasOverlayContent()).toBe(false);
});
