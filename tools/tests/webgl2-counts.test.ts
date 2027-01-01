import { afterEach, expect, test } from "bun:test";
import { createWebGL2Device } from "../../src/worker/backends/webgl2/device";
import { accumulateSamples } from "../../src/worker/backends/webgl2/occlusion";
import { OcclusionCounters } from "../../src/worker/backends/webgpu/shared/occlusion-counters";
import { OcclusionPlanner } from "../../src/worker/backends/webgpu/shared/occlusion-plan";
import { D3D9QueryManager } from "../../src/worker/modules/d3d9/query-manager";
import { useWebGpuFlags } from "./helpers/scoped-globals";

useWebGpuFlags();
const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });

async function open(missing = "", attachments = 8) {
    const wasm = Bun.file(new URL("../../public/webgl2-shaders.wasm", import.meta.url));
    globalThis.fetch = (async () => new Response(await wasm.arrayBuffer())) as unknown as typeof fetch;
    const gl = new Proxy({
        isContextLost: () => false,
        getExtension: (name: string) => name === missing ? null : {},
        getParameter: () => attachments,
        getError: () => 0,
        NO_ERROR: 0,
    }, { get: (o, k) => Reflect.get(o, k) ?? (() => ({})) });
    const canvas = Object.assign(new EventTarget(), { getContext: () => gl }) as unknown as OffscreenCanvas;
    const { device } = await createWebGL2Device(canvas);
    const mgr = new D3D9QueryManager({ device, queue: device.queue, requireCountedOcclusion: true });
    return { device, mgr, gl };
}

test("a WebGL2 device with independent float blending can count samples without native query sets", async () => {
    const { mgr } = await open();
    expect(mgr.getCapability("occlusion").supported).toBe(true);
    expect(mgr.getCapability("timestamp").supported).toBe(false);
});

test("incomplete float attachments do not advertise occlusion", async () => {
    expect((await open("", 4)).mgr.getCapability("occlusion").supported).toBe(false);
    for (const ext of ["EXT_float_blend", "EXT_color_buffer_float", "OES_draw_buffers_indexed"]) {
        const { mgr } = await open(ext);
        expect(mgr.getCapability("occlusion").supported).toBe(false);
    }
});

test("reduce the packed attachments in command order without dispatching compute", async () => {
    const { device } = await open();
    const counts = new OcclusionCounters(device, 1);
    const planner = new OcclusionPlanner();
    planner.begin(4);
    planner.add(2);
    planner.begin(5);
    planner.add(2);
    planner.end(5);
    planner.end(4);
    const encoder = device.createCommandEncoder();
    const plan = planner.finish();
    counts.open(encoder, plan, 2, 1, 1);
    const seen: unknown[][] = [];
    Object.assign(encoder, { reduceOcclusion: (...args: unknown[]) => seen.push(args) });
    counts.reduce(encoder);
    expect(seen).toHaveLength(1);
    expect(seen[0]![0]).toBe(counts.results.buffer());
    expect(seen[0]![2]).toEqual(plan.fields.map(f => ({ ...f, slots: f.ids.map(id => counts.results.offsetOf(id)! / 8) })));
    counts.close();
    counts.destroy();
});

test("count covered samples including nested intervals and carry over earlier passes", () => {
    const totals = new Uint32Array([3, 0, 0, 0, 0, 0]);
    const fields = [
        { step: 1, target: 0, shift: 0, bits: 2, ids: [4], slots: [0] },
        { step: 2, target: 0, shift: 2, bits: 3, ids: [4, 5], slots: [0, 2] },
    ];
    accumulateSamples(totals, fields, new Float32Array([6, 0, 0, 1, 8, 0, 0, 1]), 4);
    expect([...totals]).toEqual([8, 0, 0, 0, 3, 0]);
    accumulateSamples(totals, fields, new Float32Array([0, 3]), 1);
    expect([...totals]).toEqual([11, 0, 0, 0, 3, 0]);
});

test("the WebGL2 command stream reads all RGBA strips before committing counts", async () => {
    const { device, gl } = await open();
    const counts = new OcclusionCounters(device, 1);
    const plan = new OcclusionPlanner();
    plan.begin(4);
    plan.add(1);
    plan.end(4);
    const encoder = device.createCommandEncoder();
    counts.open(encoder, plan.finish(), 1024, 257, 1);
    const calls: number[] = [];
    let sum = 0;
    Object.assign(gl, {
        FRAMEBUFFER_COMPLETE: 1,
        checkFramebufferStatus: () => 1,
        readPixels: (_x: number, y: number, _w: number, h: number, _format: number, _type: number, data: Float32Array) => {
            calls.push(y, h);
            data.fill(1);
        },
        bufferSubData: (_target: number, _offset: number, data: Uint8Array) => {
            sum = new DataView(data.buffer).getUint32(0, true);
        },
    });
    counts.reduce(encoder);
    expect(calls).toEqual([]);
    device.queue.submit([encoder.finish()]);
    expect(calls).toEqual([0, 256, 256, 1]);
    expect(sum).toBe(1024 * 257);
    counts.close();
    counts.destroy();
});
