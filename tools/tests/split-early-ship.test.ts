/**
 * With a render-worker twin, a frame leaves in pieces: what is queued ships once it is worth a
 * message, so the worker replays the first draws while the guest records the next ones. The pieces
 * carry the same records in the same order as one ship at the frame's end.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { attachSplit, resetSplitStreamForTests, splitFlush, splitStats } from "../../src/worker/render/split/stream";
import { RemoteGpuLifecycle, SplitQueryResultTable } from "../../src/worker/render/split/remote-state";
import type { SplitProfile } from "../../src/worker/render/split/types";
import type { WbufSplitClient } from "../../src/worker/core/thunking/thunk-dispatcher";
import { LogCategory } from "../../src/worker/core/logger";

const flags = globalThis as { __splitEarlyShipBytes?: number };

class Device {
    role = "both" as "both" | "front" | "render";
    renderTwin: Device | null = null;
    splitFramesRemote = false;
    adoptSplitLossSource(): void {}
    copyTextureShadow(): Uint8Array | null { return null; }
    draw(_id: number): number { return 0; }
    setTarget(_id: number): number { return 0; }
    /** A call that switches targets from inside another one. */
    blit(id: number): number { return this.setTarget(id); }
    present(): number { return 0; }
}

const profile: SplitProfile<Device> = {
    kind: "test", logCategory: LogCategory.SYSTEM, recorded: ["draw", "setTarget", "blit", "present"], delegated: [],
    fences: new Set(["present"]), readbackFences: new Set(),
    transforms: {}, postRecords: {}, unsupported: new Set(), audited: [],
    presentDepth: () => 2, twinOptions: () => ({}),
};

const RING_ENTRY = -1;

/** Every record counts as `recordBytes` queued bytes. */
function setup(recordBytes: number, remote = true) {
    let client: WbufSplitClient | null = null;
    let queue: number[] = [];
    const ships: number[][] = [];
    let replays = 0;
    const dispatcher = {
        registerQueuePayloadHandler: () => 1,
        setWbufSplitClient: (c: WbufSplitClient | null) => { client = c; },
        enqueuePayloadById: (_id: number, method: number) => { queue.push(method); return true; },
        queuedWbufBytes: () => queue.length * recordBytes,
        executeWbufQueue: () => {
            const batch = queue;
            queue = [];
            if (!client!.ship?.(new Uint8Array(batch.length), batch.length)) replays++;
            else ships.push(batch);
        },
    };
    const worker = {
        createTwin: () => ({}), ship: () => {}, replayStats: () => null,
        waitForBacklog: async () => {}, presentBacklogWithin: () => true, waitForPresentBacklog: async () => {},
        queryResults: new SplitQueryResultTable(), gpuLifecycle: new RemoteGpuLifecycle(), timestampQuerySupported: () => false,
    };
    const front = new Device();
    attachSplit(profile, front, remote ? null : new Device(), dispatcher as never, (remote ? worker : null) as never);
    /** The dispatcher drained the guest's ring into the queue. */
    const drain = (records: number): void => {
        client!.drainBegin();
        for (let i = 0; i < records; i++) front.draw(i);
        client!.drainEnd();
        for (let i = 0; i < records; i++) queue.push(RING_ENTRY);
        client!.drainQueued!();
    };
    return { front, ships, replays: () => replays, drain };
}

function frame(front: Device): void {
    front.setTarget(1);
    for (let i = 0; i < 3; i++) front.draw(i);
    front.setTarget(2);
    for (let i = 0; i < 3; i++) front.draw(i);
    front.setTarget(3);
    front.present();
}

beforeEach(() => { resetSplitStreamForTests(); delete flags.__splitEarlyShipBytes; });
afterEach(() => { resetSplitStreamForTests(); delete flags.__splitEarlyShipBytes; });

test("what is queued ships once it is worth a message, in the recorded order", () => {
    const whole = setup(16);
    frame(whole.front);
    expect(whole.ships).toHaveLength(1);
    expect(splitStats()!.earlyShips).toBe(0);

    resetSplitStreamForTests();
    const pieces = setup(20 * 1024);
    frame(pieces.front);
    expect(pieces.ships.map((s) => s.length)).toEqual([4, 4, 2]);
    expect(pieces.ships.flat()).toEqual(whole.ships[0]!);
    expect(splitStats()!.earlyShips).toBe(2);
    expect(splitStats()!.fences).toBe(1);
});

test("a drained range ships by the same rule, whole and behind the calls before it", () => {
    const { front, ships, drain } = setup(20 * 1024);
    front.draw(1);
    drain(2);
    expect(ships).toHaveLength(0);
    drain(3);
    expect(ships.map((s) => s.length)).toEqual([6]);
    expect(ships[0]!.slice(1)).toEqual(Array(5).fill(RING_ENTRY));
    drain(1);
    splitFlush();
    expect(ships.map((s) => s.length)).toEqual([6, 1]);
});

test("a call inside another recorded call ships nothing of its own", () => {
    const { front, ships } = setup(1 << 20);
    front.blit(4);
    expect(ships.map((s) => s.length)).toEqual([1]);
});

test("the limit is adjustable, and an in-process twin replays at its fences only", () => {
    flags.__splitEarlyShipBytes = Infinity;
    const off = setup(1 << 20);
    frame(off.front);
    expect(off.ships).toHaveLength(1);

    resetSplitStreamForTests();
    delete flags.__splitEarlyShipBytes;
    const local = setup(1 << 20, false);
    local.front.draw(1);
    local.front.setTarget(1);
    expect(local.replays()).toBe(0);
    expect(splitStats()!.earlyShips).toBe(0);
});