/** Which draws and query intervals D3D9Device records into one frame: a run of queries shares it,
 *  and draws outside any interval never do, because that frame counts. */

import { expect, test } from "bun:test";
import { D3D9Device } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";
import { OcclusionPlanner } from "../../src/worker/backends/webgpu/shared/occlusion-plan";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

function setup(supported = true) {
    const frames: string[][] = [];
    let frame: string[] = [];
    const device: Any = Object.create(D3D9Device.prototype);
    Object.assign(device, {
        occlusionRun: null, npatchMode: 0,
        streams: { freq: [] }, activeSlotMask: () => 1,
        activeColorTargetFormats: () => ["rgba32float", "rgba32float"], // room for one counter
        backend: { getDevice: () => ({ limits: {} }), getFormat: () => "bgra8unorm" },
        backendExecutor: { retireCountedQuery() {} },
        getQueryManager: () => ({ getCapability: () => ({ supported }) }),
        commandRecorder: {
            recordBeginOcclusionQuery: (q: number) => { frame.push(`begin ${q}`); },
            recordEndOcclusionQuery: (q: number) => { frame.push(`end ${q}`); },
        },
        // As the real one leaves the planner: the intervals still open go on in the next frame.
        submitFrame() {
            if (frame.length === 0) return;
            frames.push(frame);
            frame = [];
            const open: number[] = this.occlusionRun?.openIds() ?? [];
            this.occlusionRun = open.length ? new OcclusionPlanner(open) : null;
        },
    });
    const draw = (primitives: number): void => {
        if (device.occlusionRun !== null) device.noteOcclusionDraw(primitives, true);
        frame.push(`draw ${primitives}`);
    };
    const query = (q: number, primitives: number): void => {
        device.recordQueryBegin(q);
        if (primitives) draw(primitives);
        device.recordQueryEnd(q);
    };
    return { device, frames, draw, query, submit: () => device.submitFrame() };
}

test("a run of queries is one frame, apart from the draws before and after it", () => {
    const s = setup();
    s.draw(500);
    for (const q of [1, 2, 3]) s.query(q, 12);
    s.draw(700);
    s.submit();
    expect(s.frames).toEqual([
        ["draw 500"],
        ["begin 1", "draw 12", "end 1", "begin 2", "draw 12", "end 2", "begin 3", "draw 12", "end 3"],
        ["draw 700"],
    ]);
});

test("full counters split the run before the draw, inside its interval", () => {
    const s = setup();
    s.query(1, 4095); // 12 of 24 bits
    s.query(2, 4095);
    s.query(3, 1);
    s.submit();
    expect(s.frames).toEqual([
        ["begin 1", "draw 4095", "end 1", "begin 2", "draw 4095", "end 2", "begin 3"],
        ["draw 1", "end 3"],
    ]);
});

test("a query issued again, or released, sends the frame that holds it", () => {
    const s = setup();
    s.query(1, 12);
    s.query(1, 12);
    s.device.releaseQueryCommands(2);
    expect(s.frames).toHaveLength(1);
    s.device.releaseQueryCommands(1);
    expect(s.frames).toHaveLength(2);
});

test("without counters nothing is recorded and no frame is split", () => {
    const s = setup(false);
    s.draw(5);
    s.query(1, 12);
    s.draw(6);
    s.submit();
    expect(s.frames).toEqual([["draw 5", "draw 12", "draw 6"]]);
});
