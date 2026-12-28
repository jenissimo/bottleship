/**
 * The render worker builds the pipelines of a recorded pass side by side, before the entry that
 * ends it. That may change when and how a pipeline is built, never which one, and never whether:
 * a pass is encoded with every pipeline the driver can make.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { D3D9BackendExecutor } from "../../src/worker/backends/webgpu/d3d9/d3d9-backend-executor";
import { D3D9Device } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";
import { PipelineBuilds, type PipelineBuild } from "../../src/worker/backends/webgpu/d3d9/pipeline-builds";
import { compilePixelShader, compileVertexShader } from "../../src/worker/backends/webgpu/d3d9/shader/link";

type Any = any;
const flags = globalThis as Any;
let savedStage: unknown;

beforeEach(() => {
    savedStage = flags.GPUShaderStage;
    flags.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
});
afterEach(() => {
    if (savedStage === undefined) delete flags.GPUShaderStage;
    else flags.GPUShaderStage = savedStage;
    delete flags.__noAsyncPipelines;
});

/** A build whose asynchronous half ends when the test says so. */
function fakeBuild(name: string, shaders?: string) {
    const calls = { ahead: 0, now: 0 };
    const pending: Array<{ resolve(p: Any): void; reject(e: Error): void }> = [];
    const build = {
        device: {
            createRenderPipelineAsync: () => {
                calls.ahead++;
                return new Promise((resolve, reject) => pending.push({ resolve, reject }));
            },
        },
        descriptor: { label: name }, shaders,
        now: () => { calls.now++; return `${name}:now`; },
    } as unknown as PipelineBuild;
    return {
        build, calls,
        done: () => pending.shift()!.resolve(`${name}:ahead`),
        refuse: () => pending.shift()!.reject(new Error("refused")),
    };
}

function builds() {
    const delivered: Array<[number, unknown]> = [];
    return { delivered, builds: new PipelineBuilds((id, pipeline) => delivered.push([id, pipeline])) };
}

describe("PipelineBuilds", () => {
    test("nothing and a lone pipeline are not worth a wait", () => {
        const r = builds(), a = fakeBuild("a");
        expect(r.builds.sideBySide()).toBeNull();
        r.builds.note(1, a.build);
        expect(r.builds.sideBySide()).toBeNull();
        r.builds.finish();
        expect(a.calls).toEqual({ ahead: 0, now: 1 });
        expect(r.delivered).toEqual([[1, "a:now"]]);
    });

    test("several are built at once and delivered before the wait ends", async () => {
        const r = builds(), a = fakeBuild("a"), b = fakeBuild("b");
        r.builds.note(1, a.build);
        r.builds.note(2, b.build);
        const settled = r.builds.sideBySide()!;
        expect([a.calls.ahead, b.calls.ahead]).toEqual([1, 1]);
        b.done();
        a.done();
        await settled;
        expect(r.delivered).toEqual([[2, "b:ahead"], [1, "a:ahead"]]);
        expect(r.builds.sideBySide()).toBeNull();
        r.builds.finish();
        expect([a.calls.now, b.calls.now]).toEqual([0, 0]);
        expect(r.builds.stats).toMatchObject({ sideBySide: 2, waits: 1, onTheSpot: 0 });
    });

    test("the driver learns shaders from one pipeline before the others that share them are built", async () => {
        const r = builds(), a = fakeBuild("a", "grass"), b = fakeBuild("b", "grass"), c = fakeBuild("c", "water"), d = fakeBuild("d", "grass");
        [a, b, c, d].forEach((x, i) => r.builds.note(i, x.build));
        const asked = () => [a, b, c, d].map((x) => x.calls.ahead), settled = r.builds.sideBySide()!;
        expect(asked()).toEqual([1, 0, 1, 0]);
        // A refusal is about the pipeline, not about its shaders.
        a.refuse();
        await Bun.sleep(0);
        expect(asked()).toEqual([1, 1, 1, 1]);
        [b, c, d].forEach((x) => x.done());
        await settled;
        expect(r.delivered).toEqual([[1, "b:ahead"], [2, "c:ahead"], [3, "d:ahead"]]);
        r.builds.finish();
        expect(r.delivered.at(-1)).toEqual([0, "a:now"]);
    });

    test("a refused one is not asked for twice and is built on the spot", async () => {
        const r = builds(), a = fakeBuild("a"), b = fakeBuild("b"), c = fakeBuild("c");
        r.builds.note(1, a.build);
        r.builds.note(2, b.build);
        const settled = r.builds.sideBySide()!;
        a.refuse();
        b.done();
        await settled;
        r.builds.note(3, c.build);
        // Only c is open, and it is alone.
        expect(r.builds.sideBySide()).toBeNull();
        expect(a.calls.ahead).toBe(1);
        r.builds.finish();
        expect(r.delivered).toEqual([[2, "b:ahead"], [1, "a:now"], [3, "c:now"]]);
    });

    test("encoding before the wait ends builds what is missing, and the late answer is dropped", async () => {
        const r = builds(), a = fakeBuild("a"), b = fakeBuild("b");
        r.builds.note(1, a.build);
        r.builds.note(2, b.build);
        const settled = r.builds.sideBySide()!;
        r.builds.finish();
        expect(r.delivered).toEqual([[1, "a:now"], [2, "b:now"]]);
        a.done();
        b.done();
        await settled;
        expect(r.delivered).toHaveLength(2);
    });

    test("one that cannot be built at all does not take the others with it", () => {
        const r = builds(), a = fakeBuild("a"), b = fakeBuild("b");
        r.builds.note(1, { ...a.build, now: () => { throw new Error("no such format"); } });
        r.builds.note(2, b.build);
        r.builds.finish();
        expect(r.delivered).toEqual([[2, "b:now"]]);
        r.builds.finish();
        expect(b.calls.now).toBe(1);
    });

    test("a lost device's pipelines are neither delivered nor built again", async () => {
        const r = builds(), a = fakeBuild("a"), b = fakeBuild("b");
        r.builds.note(1, a.build);
        r.builds.note(2, b.build);
        const settled = r.builds.sideBySide()!;
        r.builds.drop();
        a.done();
        b.refuse();
        await settled;
        r.builds.finish();
        expect(r.delivered).toEqual([]);
        expect([a.calls.now, b.calls.now]).toEqual([0, 0]);
    });
});

/** vs_1_1: dcl_position v0; mul oPos, v0, c0 */
const VS = new Uint32Array([0xFFFE0101, 0x1F, 0x80000000, 0x900F0000, 0x05, 0xC00F0000, 0x90E40000, 0xA0E40000, 0xFFFF]);
/** ps_1_1: mov r0, c<n> */
const ps = (n: number) => new Uint32Array([0xFFFF0101, 0x01, 0x800F0000, 0xA0E40000 + n, 0xFFFF]);
const POSITION_DECL = [{ stream: 0, offset: 0, type: 3, usage: 0, usageIndex: 0 }];
const RENDER_STATES = new Map([[162 /* MULTISAMPLEMASK */, 0xFFFFFFFF], [7 /* ZENABLE */, 1], [23 /* ZFUNC */, 4]]);

function deviceRig(mayWait: boolean) {
    const built: Array<{ how: "now" | "ahead"; d: Any }> = [];
    const gpu = {
        createShaderModule: ({ code }: Any) => ({ code }),
        createBindGroupLayout: (d: Any) => d,
        createPipelineLayout: (d: Any) => d,
        pushErrorScope() {},
        popErrorScope: async () => null,
        createRenderPipeline(d: Any) { built.push({ how: "now", d }); return { d }; },
        async createRenderPipelineAsync(d: Any) { built.push({ how: "ahead", d }); return { d }; },
    };
    const backend = { getDevice: () => gpu, getQueue: () => ({}), getFormat: () => "bgra8unorm" };
    const executor = new D3D9BackendExecutor(backend as never);
    executor.mayWaitForPipelines = mayWait;
    const device: Any = Object.create(D3D9Device.prototype);
    Object.assign(device, {
        backend, backendExecutor: executor, streams: { freq: new Uint32Array(16).fill(1) },
        renderTargetIndices: [null], shaderOutputOverride: null, shaderBuildFailures: 0, shaderPipelinePairs: new Map(),
        beginShaderPair: () => ({ handle: 1 }), recordShaderCensus() {},
        activeColorTargetStates: () => [{ format: "bgra8unorm", writeMask: 0xF }],
        activeDepthTargetFormat: () => "depth24plus-stencil8",
        activeRenderTargetSampleCount: () => 1,
        getRS: (state: number) => RENDER_STATES.get(state) ?? 0,
    });
    const build = (constant = 0): number =>
        device.buildProgrammablePipeline(compileVertexShader(VS), compilePixelShader(ps(constant)), POSITION_DECL, 16,
            0, "triangle-list", true, null, 0, 0, 0, new Map(), new Map(), 0, 0, null, null);
    return { build, built, executor };
}

describe("a D3D9 pipeline that may wait", () => {
    test("has its id at once, and is the pipeline a synchronous build makes", async () => {
        const sync = deviceRig(false), later = deviceRig(true);
        const ids = [sync.build(0), sync.build(1)];
        expect(sync.built.map((b) => b.how)).toEqual(["now", "now"]);
        expect(ids.every((id) => sync.executor.getPipeline(id) !== null)).toBe(true);

        expect([later.build(0), later.build(1)]).toEqual(ids);
        expect(later.built).toEqual([]);
        expect(ids.map((id) => later.executor.getPipeline(id))).toEqual([null, null]);
        await later.executor.pipelineBuilds.sideBySide();
        expect(later.built.map((b) => b.how)).toEqual(["ahead", "ahead"]);
        expect(later.built.map((b) => b.d)).toEqual(sync.built.map((b) => b.d));
        expect(ids.map((id) => (later.executor.getPipeline(id) as Any).d)).toEqual(later.built.map((b) => b.d));
    });

    test("is built at the draw when nobody will wait for it or the kill switch is set", () => {
        flags.__noAsyncPipelines = true;
        const r = deviceRig(true);
        const id = r.build();
        expect(r.built.map((b) => b.how)).toEqual(["now"]);
        expect(r.executor.getPipeline(id)).not.toBeNull();
        expect(r.executor.pipelineBuilds.sideBySide()).toBeNull();
    });

    test("encoding a pass builds what is still missing first", () => {
        const r = deviceRig(true);
        const id = r.build();
        const finish = r.executor.pipelineBuilds.finish.bind(r.executor.pipelineBuilds);
        r.executor.pipelineBuilds.finish = () => { finish(); throw new Error("the pass starts here"); };
        expect(() => (r.executor as Any).execute()).toThrow("the pass starts here");
        expect(r.built.map((b) => b.how)).toEqual(["now"]);
        expect(r.executor.getPipeline(id)).not.toBeNull();
    });
    test("its MegaBatch variant is built behind the base pipeline, which draws meanwhile", async () => {
        const r = deviceRig(true);
        const id = r.build();
        r.executor.pipelineBuilds.finish();
        expect(r.executor.megaBatchVariant(id)).toBeUndefined();
        expect(r.executor.megaBatchVariant(id)).toBeUndefined();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(r.built.map((b) => b.how)).toEqual(["now", "ahead"]);
        expect(r.executor.megaBatchVariant(id)?.vsSlotBytes).toBeGreaterThan(0);
        expect(r.built).toHaveLength(2);
    });
});
