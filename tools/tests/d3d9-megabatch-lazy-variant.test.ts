/**
 * The MegaBatch companion of a programmable pipeline is built on the first arena run that asks
 * for it, not with the base pipeline: every new shader stage costs the driver tens of
 * milliseconds, and most pipelines never draw a run.
 *
 * Building later must not change WHAT is built. The guest has moved on by then, so the variant
 * has to come from the base pipeline's own descriptor and never from live device state.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { D3D9BackendExecutor } from "../../src/worker/backends/webgpu/d3d9/d3d9-backend-executor";
import { D3D9Device } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";
import { compilePixelShader, compileVertexShader } from "../../src/worker/backends/webgpu/d3d9/shader/link";

const POSITION_DECL = [{ stream: 0, offset: 0, type: 3, usage: 0, usageIndex: 0 }];

/** vs_1_1: dcl_position v0; mul oPos, v0, c0 */
const VS = new Uint32Array([0xFFFE0101, 0x1F, 0x80000000, 0x900F0000, 0x05, 0xC00F0000, 0x90E40000, 0xA0E40000, 0xFFFF]);
/** ps_1_1: mov r0, c0 */
const PS = new Uint32Array([0xFFFF0101, 0x01, 0x800F0000, 0xA0E40000, 0xFFFF]);

const D3DRS_MULTISAMPLEMASK = 162;
const D3DRS_ZENABLE = 7;
const D3DRS_ZFUNC = 23;

type Any = any;
const flags = globalThis as Any;
let savedStage: unknown;

beforeEach(() => {
    savedStage = flags.GPUShaderStage;
    flags.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
    delete flags.__d3d9MegaBatch;
});
afterEach(() => {
    if (savedStage === undefined) delete flags.GPUShaderStage;
    else flags.GPUShaderStage = savedStage;
    delete flags.__d3d9MegaBatch;
});

function rig() {
    const descriptors: Any[] = [];
    const modules: string[] = [];
    const gpu = {
        failNext: false,
        openScopes: 0,
        createShaderModule: ({ code }: Any) => { modules.push(code); return { code }; },
        createBindGroupLayout: (d: Any) => d,
        createPipelineLayout: (d: Any) => d,
        pushErrorScope() { gpu.openScopes++; },
        popErrorScope: async () => { gpu.openScopes--; return null; },
        createRenderPipeline(d: Any) {
            if (gpu.failNext) { gpu.failNext = false; throw new Error("refused by the driver"); }
            descriptors.push(d);
            return { d };
        },
    };
    const backend = { getDevice: () => gpu, getFormat: () => "bgra8unorm" };
    const executor = new D3D9BackendExecutor(backend as never);
    const live = {
        samples: 1,
        blend: { format: "bgra8unorm", writeMask: 0xF },
        rs: new Map([[D3DRS_MULTISAMPLEMASK, 0xFFFFFFFF], [D3DRS_ZENABLE, 1], [D3DRS_ZFUNC, 4]]),
    };
    const device: Any = Object.create(D3D9Device.prototype);
    Object.assign(device, {
        backend, backendExecutor: executor, streams: { freq: new Uint32Array(16).fill(1) },
        renderTargetIndices: [null], shaderOutputOverride: null, shaderBuildFailures: 0, shaderPipelinePairs: new Map(),
        beginShaderPair: () => ({ handle: 1 }), recordShaderCensus() {},
        activeColorTargetStates: () => [live.blend],
        activeDepthTargetFormat: () => "depth24plus-stencil8",
        activeRenderTargetSampleCount: () => live.samples,
        getRS: (state: number) => live.rs.get(state) ?? 0,
    });
    const build = (options: { strides?: number[] | null; preTransformed?: Any } = {}): number =>
        device.buildProgrammablePipeline(compileVertexShader(VS), compilePixelShader(PS), POSITION_DECL, 16,
            0, "triangle-list", true, null, 0, 0, 0, new Map(), new Map(), 0, 0,
            options.strides ?? null, options.preTransformed ?? null);
    return { build, descriptors, device, executor, gpu, live, modules };
}

describe("D3D9 MegaBatch variant is built on demand", () => {
    test("a pipeline costs one build until a run asks, then exactly one more", () => {
        const r = rig();
        const id = r.build();
        expect(id).toBeGreaterThanOrEqual(0);
        expect(r.descriptors).toHaveLength(1);
        expect(r.modules).toHaveLength(1);

        const variant = r.executor.megaBatchVariant(id);
        expect(variant?.vsSlotBytes).toBeGreaterThan(0);
        expect(r.descriptors).toHaveLength(2);
        expect(r.modules[1]).toContain("var<storage, read> vscSlots");
        expect(r.executor.megaBatchVariant(id)).toBe(variant!);
        expect(r.descriptors).toHaveLength(2);
    });

    test("the variant keeps the base pipeline's state after the guest changed its own", () => {
        const r = rig();
        const strides = [16];
        const id = r.build({ strides });
        const base = r.descriptors[0];
        r.live.samples = 4;
        r.live.blend = { format: "rgba16float", writeMask: 1 };
        r.live.rs.set(D3DRS_MULTISAMPLEMASK, 1).set(D3DRS_ZENABLE, 0);
        // The device hands every draw the same stride scratch array.
        strides[0] = 48;
        r.executor.megaBatchVariant(id);

        const mega = r.descriptors[1];
        for (const key of ["primitive", "multisample", "depthStencil"]) expect(mega[key]).toEqual(base[key]);
        expect(mega.vertex.buffers).toEqual(base.vertex.buffers);
        expect(mega.fragment.targets).toEqual([{ format: "bgra8unorm", writeMask: 0xF }]);
        // Only binding 0 and the module that reads it differ.
        expect(mega.layout).not.toEqual(base.layout);
        expect(mega.vertex.module).not.toBe(base.vertex.module);
        expect(mega.fragment.module).toBe(mega.vertex.module);
    });

    test("a refused variant leaves the base pipeline in place and is not retried", () => {
        const r = rig();
        const id = r.build();
        r.gpu.failNext = true;
        expect(r.executor.megaBatchVariant(id)).toBeUndefined();
        expect(r.device.shaderBuildFailures).toBe(1);
        // A scope left open would swallow the validation errors of everything built after it.
        expect(r.gpu.openScopes).toBe(0);
        expect(r.executor.megaBatchVariant(id)).toBeUndefined();
        expect(r.modules).toHaveLength(2);
        expect(r.executor.getPipeline(id)).not.toBeNull();
    });

    test("the kill switch builds nothing, and lifting it still finds the recipe", () => {
        const r = rig();
        const id = r.build();
        flags.__d3d9MegaBatch = false;
        expect(r.executor.megaBatchVariant(id)).toBeUndefined();
        expect(r.descriptors).toHaveLength(1);
        delete flags.__d3d9MegaBatch;
        expect(r.executor.megaBatchVariant(id)).toBeDefined();
    });

    test("a pre-transformed pipeline has no variant, and a lost device forgets its recipes", () => {
        const r = rig();
        const preTransformed = r.build({ preTransformed: { viewportWidth: 640, viewportHeight: 480 } });
        expect(r.executor.megaBatchVariant(preTransformed)).toBeUndefined();
        const id = r.build();
        r.executor.dropDeviceResources();
        const built = r.descriptors.length;
        expect(r.executor.megaBatchVariant(id)).toBeUndefined();
        expect(r.descriptors).toHaveLength(built);
    });
});
