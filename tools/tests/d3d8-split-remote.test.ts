/**
 * A D3D8 front whose twin is in the render worker: its Present answers synchronously while the
 * worker keeps up and waits only when the worker is presentDepth frames behind; the audit
 * compares the front against the twin's answers from the worker.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { framePacer } from "../../src/worker/core/frame-pacer";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { attachD3D8Split, d3d8SplitAuditRemote, splitFrontExecutor } from "../../src/worker/modules/d3d8/split";
import { resetSplitStreamForTests, splitStats } from "../../src/worker/render/split/stream";
import { canonicalAnswer } from "../../src/worker/render/split/replay";
import { RemoteGpuLifecycle, SplitQueryResultTable } from "../../src/worker/render/split/remote-state";
import type { WbufSplitClient } from "../../src/worker/core/thunking/thunk-dispatcher";

let spies: Array<{ mockRestore(): void }> = [];
let oldMem: unknown;

function dispatcher() {
    let client: WbufSplitClient | null = null;
    let queued = 0;
    return {
        registerQueuePayloadHandler: () => 1,
        setWbufSplitClient: (c: WbufSplitClient | null) => { client = c; },
        enqueuePayloadById: () => { queued++; return true; },
        queuedWbufBytes: () => 0,
        executeWbufQueue: () => { client!.ship?.(new Uint8Array(queued), queued); queued = 0; },
    };
}

function remote() {
    const r = {
        within: true,
        ships: 0,
        release: () => {},
        createTwin: () => ({ repaintLastFrame() {}, getLastPresentDrawCount: () => null, capturePresentedLayer: async () => null, readPresentedRgba: async () => null }),
        ship: () => { r.ships++; },
        fetchTexture: async () => ({ data: null, answer: undefined }),
        replayStats: () => null,
        waitForBacklog: async () => {},
        presentBacklogWithin: () => r.within,
        waitForPresentBacklog: () => new Promise<void>((resolve) => { r.release = resolve; }),
        queryResults: new SplitQueryResultTable(),
        gpuLifecycle: new RemoteGpuLifecycle(),
        timestampQuerySupported: () => false,
    };
    return r;
}

beforeEach(() => {
    resetSplitStreamForTests();
    const mem = new Uint8Array(0x10000);
    let next = 0x1000;
    oldMem = (Mem as unknown as { memoryGetter: unknown }).memoryGetter;
    Mem.bind(() => mem);
    spies = [
        spyOn(System, "getInstance").mockReturnValue({
            process: {
                getCurrentMemory: () => mem,
                memory: { alloc: (n: number) => { const p = next; next += (n + 15) & ~15; return p; }, free() {} },
            },
            services: { render: { getBackend: () => null, getActive: () => null, setActive() {}, notifyGuestPresent() {}, notifyCanvasPresent() {}, notifyPresent() {} } },
            gdiContext: { getOverlayCanvas: () => null },
            requestHostResize() {},
        } as unknown as System),
        spyOn(framePacer, "tryReleasePresent").mockImplementation(() => true),
        spyOn(framePacer, "reserveFrameSlot").mockImplementation(() => {}),
        spyOn(framePacer, "releaseFrameSlot").mockImplementation(() => {}),
    ];
});
afterEach(() => {
    for (const s of spies) s.mockRestore();
    Mem.bind(oldMem as never);
    resetSplitStreamForTests();
});

test("a remote front's Present answers at once while the worker keeps up, and waits when it is behind", async () => {
    const worker = remote();
    const front = new D3D8DeviceAdapter(splitFrontExecutor(), 32, 32, undefined, "front");
    attachD3D8Split(front, null, dispatcher() as never, worker as never);
    expect(front.splitFramesRemote).toBe(true);
    expect(front.splitScreen).not.toBeNull();

    expect(front.present()).toBe(0);                 // within depth: no park, no promise
    worker.within = false;
    const parked = front.present();
    expect(parked).toBeInstanceOf(Promise);
    let settled = false;
    void (parked as Promise<number>).then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    worker.release();
    expect(await parked).toBe(0);
    expect(worker.ships).toBe(2);                    // each Present shipped its frame first
    expect(splitStats()!.frameGateParks).toBe(1);
});

test("the remote audit compares the front with the twin's answers and names a getter that differs", async () => {
    const front = new D3D8DeviceAdapter(splitFrontExecutor(), 32, 32, undefined, "front");
    attachD3D8Split(front, null, dispatcher() as never, remote() as never);
    const twin = new D3D8DeviceAdapter(splitFrontExecutor(), 32, 32, undefined, "front");
    const request = async (_kind: string, payload: Record<string, unknown>) =>
        (payload.getters as Array<[string, unknown[]]>).map(([name, args]) =>
            canonicalAnswer((twin as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!(...args)));
    front.setRenderState(27, 1);
    twin.setRenderState(27, 1);
    const same = await d3d8SplitAuditRemote([front], request);
    expect(same.devices).toBe(1);
    expect(same.checked).toBeGreaterThan(30);
    expect(same.differences).toEqual([]);
    twin.setRenderState(28, 1);
    const differs = await d3d8SplitAuditRemote([front], request);
    expect(differs.differences.some((d) => d.startsWith("getAllRenderStates"))).toBe(true);
});

const newFront = () => new D3D8DeviceAdapter(splitFrontExecutor(), 32, 32, undefined, "front");

test("a stream that replays here gives a later render-worker request an in-process twin instead", () => {
    const queue = dispatcher();
    expect(attachD3D8Split(newFront(), newFront(), queue as never, null)).toBe(true);
    const later = newFront();
    const twin = newFront();
    expect(attachD3D8Split(later, null, queue as never, remote() as never)).toBe(false);
    expect(later.splitFramesRemote).toBe(false);
    expect(attachD3D8Split(later, twin, queue as never, null)).toBe(true);
    expect(later.renderTwin).toBe(twin);
});

test("a stream that ships to the render worker takes every later device's twin there", () => {
    const queue = dispatcher();
    const worker = remote();
    expect(attachD3D8Split(newFront(), null, queue as never, worker as never)).toBe(true);
    const later = newFront();
    expect(attachD3D8Split(later, newFront(), queue as never, null)).toBe(true);
    expect(later.renderTwin).toBeNull();
    expect(later.splitFramesRemote).toBe(true);
});

test("a render-worker front answers its delegated getters from its own shadow", () => {
    const front = newFront();
    attachD3D8Split(front, null, dispatcher() as never, remote() as never);
    front.setDrawScrub(0, 5);
    expect(front.present()).toBe(0);
    expect(front.getDrawScrub()).toEqual({ min: 0, max: 5, lastFrameDraws: 0 });
    const info = front.getDebugResourcesInfo();
    expect(info.pipelineCacheSize).toBeNull();
    // A command, not a query: it reaches the twin as a record.
    const before = splitStats()!.recorded;
    front.enableDrawDiag(3);
    expect(splitStats()!.recorded).toBe(before + 1);
});
