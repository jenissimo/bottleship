/** An occlusion interval adds a counting attachment to the pass. WebGPU rejects the whole
 *  submission, draws included, unless every attachment has the same size. */

import { expect, test } from "bun:test";
import { D3D9BackendExecutor } from "../../src/worker/backends/webgpu/d3d9/d3d9-backend-executor";
import { OcclusionPlanner } from "../../src/worker/backends/webgpu/shared/occlusion-plan";
import { RenderFrame } from "../../src/worker/backends/webgpu/render-frame";
import { D3D9QueryManager } from "../../src/worker/modules/d3d9/query-manager";
import { getGpuErrorReport } from "../../src/worker/core/gpu-error-log";
import { useWebGpuFlags } from "./helpers/scoped-globals";

useWebGpuFlags("GPUTextureUsage", "GPUBufferUsage", "GPUShaderStage", "GPUMapMode");

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Extent { width: number; height: number }

function setup(backbuffer: Extent, validationError: string | null = null) {
    const passes: Extent[][] = [];
    const texture = (width: number, height: number): Any => {
        const t: Any = { width, height, sampleCount: 1, destroy() {} };
        t.createView = () => ({ width, height });
        return t;
    };
    const queue = { submit() {}, writeBuffer() {} };
    const computePass = { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
    const renderPass = new Proxy({}, { get: () => () => undefined });
    const device: Any = {
        queue,
        features: new Set(["float32-blendable"]),
        limits: { maxTextureDimension2D: 8192 },
        createTexture: (d: Any) => Array.isArray(d.size) ? texture(d.size[0], d.size[1]) : texture(d.size.width, d.size.height),
        createBuffer: (d: Any) => ({
            size: d.size, destroy() {}, unmap() {}, mapAsync: async () => undefined,
            getMappedRange: () => new ArrayBuffer(d.size),
        }),
        createQuerySet: () => ({ destroy() {} }),
        createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createShaderModule: () => ({}),
        createBindGroup: () => ({}), createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
        pushErrorScope() {},
        popErrorScope: async () => validationError === null ? null : { message: validationError },
        createCommandEncoder: () => ({
            beginRenderPass(d: Any) {
                passes.push([...d.colorAttachments, d.depthStencilAttachment].filter(Boolean)
                    .map((a: Any) => ({ width: a.view.width, height: a.view.height })));
                return renderPass;
            },
            beginComputePass: () => computePass, clearBuffer() {}, copyBufferToBuffer() {}, resolveQuerySet() {}, finish: () => ({}),
        }),
    };
    const executor = new D3D9BackendExecutor({
        getDevice: () => device, getQueue: () => queue, getFormat: () => "bgra8unorm", getContext: () => ({ canvas: backbuffer }),
    } as never);
    const host = executor as unknown as {
        offscreenSize: Extent; offscreenTexture: GPUTexture; offscreenView: GPUTextureView; depthView: GPUTextureView;
    };
    host.offscreenSize = { ...backbuffer };
    host.offscreenTexture = texture(backbuffer.width, backbuffer.height);
    host.offscreenView = host.offscreenTexture.createView();
    host.depthView = texture(backbuffer.width, backbuffer.height).createView();
    executor.setGuestBackbufferSize(backbuffer.width, backbuffer.height);
    const manager = new D3D9QueryManager({ device, queue });
    const record = { type: 9, begun: false, issued: true, issueSerial: 1 };
    manager.acquire(0x1000, record);
    return { executor, manager, host, passes, texture };
}

function queryFrame(): RenderFrame {
    const frame = new RenderFrame();
    frame.pushBeginOcclusionQuery(0x1000);
    frame.pushEndOcclusionQuery(0x1000);
    const planner = new OcclusionPlanner();
    planner.begin(0x1000);
    planner.add(1);
    planner.end(0x1000);
    frame.occlusionPlan = planner.finish();
    return frame;
}

for (const size of [{ width: 256, height: 256 }, { width: 2048, height: 1024 }]) {
    test(`a query inside a ${size.width}x${size.height} render-target pass counts at the target's size`, () => {
        const s = setup({ width: 800, height: 600 });
        s.executor.execute(queryFrame(), {} as never, null, false, undefined, {
            colorViews: [s.texture(size.width, size.height).createView()],
            colorExtent: size,
            colorFormats: ["bgra8unorm"],
            depthView: s.texture(size.width, size.height).createView(),
            backbuffer: false,
        }, false, s.manager);
        expect(s.passes[0]).toEqual([size, size, size]);
    });
}

test("a query inside a backbuffer pass counts at the backbuffer's size", () => {
    const size = { width: 800, height: 600 };
    const s = setup(size);
    s.executor.execute(queryFrame(), {} as never, null, false, undefined, {
        colorViews: [null], colorExtent: null, colorFormats: ["bgra8unorm"], depthView: s.host.depthView, backbuffer: true,
    }, false, s.manager);
    expect(s.passes[0]).toEqual([size, size, size]);
});

test("a submission rejected by validation reaches the GPU error report", async () => {
    const before = getGpuErrorReport().bySite["d3d9QueryBatch.validation"] ?? 0;
    const s = setup({ width: 800, height: 600 }, "attachment sizes differ");
    s.executor.execute(queryFrame(), {} as never, null, false, undefined, {
        colorViews: [null], colorExtent: null, colorFormats: ["bgra8unorm"], depthView: s.host.depthView, backbuffer: true,
    }, false, s.manager);
    await s.manager.settled();
    expect(getGpuErrorReport().bySite["d3d9QueryBatch.validation"]).toBe(before + 1);
});
