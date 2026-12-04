/**
 * D3D9 Present parks the guest thread only for a wait that exists: when the frame pacer
 * would release it at once (and no render-worker backlog holds it) the thunk answers
 * synchronously, as D3D8's Present does.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { D3D9Device } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";
import { framePacer } from "../../src/worker/core/frame-pacer";
import { System } from "../../src/worker/core/system";

const realTry = framePacer.tryReleasePresent;
const realWait = framePacer.waitForPresentInterval;
const realGetInstance = System.getInstance;

function makeFront(): any {
    const device: any = Object.create(D3D9Device.prototype);
    const fields: Record<string, unknown> = {
        role: "front",
        splitFramesRemote: true,
        renderTwin: null,
        splitPresentGate: null,
        splitPresentReady: null,
        presentsReleased: 0,
        presentParks: 0,
        presentInterval: 1,
        presentBoundarySerial: 0,
        frameSnapshot: { presents: 0, frameCounters: null, drawCalls: 0 },
        frameIdCounter: 0,
        lastDrawSnapshot: { timestamp: 0 },
        prevPresentTime: 0,
        splitLossSource: { isUsable: () => true },
        renderTargetIndices: [null],
        submitFrame() {},
        fetchAuditOnPresent() {},
        updateFps() {},
    };
    for (const [key, value] of Object.entries(fields)) {
        Object.defineProperty(device, key, { value, writable: true, configurable: true, enumerable: true });
    }
    return device;
}

function stubRender(): void {
    const render = { notifyGuestPresent() {}, notifyPresent() {}, getGuestPresentSerial: () => 0 };
    (System as unknown as { getInstance: () => unknown }).getInstance = () => ({ services: { render } });
}

afterEach(() => {
    framePacer.tryReleasePresent = realTry;
    framePacer.waitForPresentInterval = realWait;
    (System as unknown as { getInstance: unknown }).getInstance = realGetInstance;
});

describe("d3d9 present pacing", () => {
    test("a present the pacer releases completes synchronously", () => {
        stubRender();
        framePacer.tryReleasePresent = () => true;
        let waited = 0;
        framePacer.waitForPresentInterval = () => { waited++; return Promise.resolve(); };
        const device = makeFront();
        const hr = device.present();
        expect(hr).toBe(0);
        expect(waited).toBe(0);
        expect(device.presentsReleased).toBe(1);
        expect(device.presentParks).toBe(0);
        expect(device.frameSnapshot.presents).toBe(1);
    });

    test("a present the pacer holds parks and still completes", async () => {
        stubRender();
        framePacer.tryReleasePresent = () => false;
        let waited = 0;
        framePacer.waitForPresentInterval = () => { waited++; return Promise.resolve(); };
        const device = makeFront();
        const hr = device.present();
        expect(hr).toBeInstanceOf(Promise);
        expect(await hr).toBe(0);
        expect(waited).toBe(1);
        expect(device.presentParks).toBe(1);
        expect(device.frameSnapshot.presents).toBe(1);
    });

    test("a render-worker backlog parks even when the pacer would release", async () => {
        stubRender();
        framePacer.tryReleasePresent = () => true;
        framePacer.waitForPresentInterval = () => Promise.resolve();
        const device = makeFront();
        let gated = 0;
        device.splitPresentGate = () => { gated++; return Promise.resolve(); };
        device.splitPresentReady = () => false;
        const hr = device.present();
        expect(hr).toBeInstanceOf(Promise);
        expect(await hr).toBe(0);
        expect(gated).toBe(1);
        device.splitPresentReady = () => true;
        expect(device.present()).toBe(0);
        expect(gated).toBe(1);
    });
});
