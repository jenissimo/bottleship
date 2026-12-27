/** D3DRS_DEPTHBIAS travels with the draw's vertex constants: a new value builds no pipeline. */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { D3D9BackendExecutor } from "../../src/worker/backends/webgpu/d3d9/d3d9-backend-executor";
import {
    buildDepthStencilState, computeDepthKey, D3DRS_DEPTHBIAS, D3DRS_SLOPESCALEDEPTHBIAS,
} from "../../src/worker/backends/webgpu/d3d9/d3d9-blend";
import { D3D9Device, emitFfpShader } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";
import { clipSpaceDepthBias } from "../../src/worker/backends/webgpu/d3d9/depth-bias";
import { compilePixelShader, compileVertexShader, linkProgram } from "../../src/worker/backends/webgpu/d3d9/shader/link";
import { probeOfflineWgslValidator, validateWgslOffline } from "../d3d9-parity/wgsl-validator";
import { useProcessTestTimeout } from "./helpers/process-test-timeout";
useProcessTestTimeout();

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
const bits = (v: number): number => { f32[0] = v; return u32[0]!; };
const POSITION_DECL = [{ stream: 0, offset: 0, type: 3, usage: 0, usageIndex: 0 }];
const POSITIONT_DECL = [{ stream: 0, offset: 0, type: 3, usage: 9, usageIndex: 0 }];
/** vs_1_1: dcl_position v0; mul oPos, v0, c0 */
const VS = new Uint32Array([0xFFFE0101, 0x1F, 0x80000000, 0x900F0000, 0x05, 0xC00F0000, 0x90E40000, 0xA0E40000, 0xFFFF]);
/** ps_1_1: mov r0, c0 */
const PS = new Uint32Array([0xFFFF0101, 0x01, 0x800F0000, 0xA0E40000, 0xFFFF]);
const ADDS_BIAS = /d3dDepthBias\((?:out\.|vec4)/;

const flags = globalThis as Any;
const savedStage = flags.GPUShaderStage;
beforeAll(() => { flags.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 }; });
afterAll(() => { if (savedStage === undefined) delete flags.GPUShaderStage; else flags.GPUShaderStage = savedStage; });

test("the pipeline state keeps the slope-scaled half only, and nothing for lines", () => {
    const state = new Map([[7, 1], [23, 4], [D3DRS_SLOPESCALEDEPTHBIAS, bits(2)]]);
    const getRS = (s: number): number => state.get(s) ?? 0;
    const key = computeDepthKey(getRS);
    state.set(D3DRS_DEPTHBIAS, bits(-0.0037));
    expect(computeDepthKey(getRS)).toBe(key);
    expect(buildDepthStencilState("depth24plus-stencil8", getRS)).toMatchObject({ depthBias: 0, depthBiasSlopeScale: 2 });
    expect(buildDepthStencilState("depth24plus-stencil8", getRS, false)).toMatchObject({ depthBias: 0, depthBiasSlopeScale: 0 });
    state.set(D3DRS_SLOPESCALEDEPTHBIAS, bits(1));
    expect(computeDepthKey(getRS)).not.toBe(key);
});

test("the bias is window depth, whatever part of the range the viewport maps to", () => {
    expect(clipSpaceDepthBias(bits(-0.25), 0, 1)).toBe(-0.25);
    expect(clipSpaceDepthBias(bits(-0.25), 0.5, 1)).toBe(-0.5);
    expect(clipSpaceDepthBias(bits(-0.25), 1, 1)).toBe(0); // everything lands on one depth
    expect(clipSpaceDepthBias(bits(NaN), 0, 1)).toBe(0);
    expect(clipSpaceDepthBias(0, 0, 1)).toBe(0);
});

test("a triangle pipeline takes the bias; lines and expanded points do not", () => {
    const modules: string[] = [], descriptors: Any[] = [];
    const gpu = {
        createShaderModule: ({ code }: Any) => { modules.push(code); return { code }; },
        createBindGroupLayout: (d: Any) => d, createPipelineLayout: (d: Any) => d,
        pushErrorScope() {}, popErrorScope: async () => null,
        createRenderPipeline: (d: Any) => { descriptors.push(d); return { d }; },
    };
    const backend = { getDevice: () => gpu, getFormat: () => "bgra8unorm" };
    const rs = new Map([[7, 1], [23, 4], [162, 0xFFFFFFFF], [D3DRS_DEPTHBIAS, bits(-1e-4)], [D3DRS_SLOPESCALEDEPTHBIAS, bits(1)]]);
    const device: Any = Object.create(D3D9Device.prototype);
    Object.assign(device, {
        backend, backendExecutor: new D3D9BackendExecutor(backend as never), streams: { freq: new Uint32Array(16).fill(1) },
        renderTargetIndices: [null], shaderOutputOverride: null, shaderBuildFailures: 0, shaderPipelinePairs: new Map(),
        beginShaderPair: () => ({ handle: 1 }), recordShaderCensus() {},
        activeColorTargetStates: () => [{ format: "bgra8unorm", writeMask: 0xF }],
        activeDepthTargetFormat: () => "depth24plus-stencil8", activeRenderTargetSampleCount: () => 1,
        getRS: (state: number) => rs.get(state) ?? 0,
    });
    const build = (topology: string, pointExpansion = false): number =>
        device.buildProgrammablePipeline(compileVertexShader(VS), compilePixelShader(PS), POSITION_DECL, 16,
            0, topology, true, null, 0, 0, 0, new Map(), new Map(), 0, 0, null, null, pointExpansion);
    for (const [topology, points] of [["triangle-list", false], ["line-list", false], ["triangle-list", true]] as const) {
        expect(build(topology, points)).toBeGreaterThanOrEqual(0);
    }
    expect(modules.map(wgsl => ADDS_BIAS.test(wgsl))).toEqual([true, false, false]);
    expect(descriptors.map(d => d.depthStencil.depthBiasSlopeScale)).toEqual([1, 0, 0]);
});

const validator = probeOfflineWgslValidator();
describe.skipIf(!validator.available)("the shaders that add the bias compile", () => {
    const link = (options: Any): string => linkProgram({
        vs: compileVertexShader(VS), ps: compilePixelShader(PS), streamStride: 16, depthBias: true, ...options,
    }).wgsl;
    const ffp = (hasRhw: boolean): string => emitFfpShader({
        inputFields: [`@location(0) pos: ${hasRhw ? "vec4<f32>" : "vec3<f32>"}`], hasRhw, hasTex: false, lit: false,
        colorExpr: "vec4<f32>(1.0)", specularExpr: "vec4<f32>(0.0)", normalExpr: "vec3<f32>(0.0, 0.0, 1.0)",
        alphaTest: null, depthBias: true,
    });
    const cases: [string, () => string][] = [
        ["programmable", () => link({ declElements: POSITION_DECL })],
        ["instance storage", () => link({ declElements: POSITION_DECL, vsConstantMode: "instance-storage" })],
        ["clip planes", () => link({ declElements: POSITION_DECL, clipPlanes: true })],
        ["pre-transformed with a pixel shader", () => link({
            declElements: POSITIONT_DECL, preTransformed: { viewportWidth: 640, viewportHeight: 480 },
        })],
        ["fixed function", () => ffp(false)],
        ["fixed function, pre-transformed", () => ffp(true)],
    ];
    for (const [name, wgsl] of cases) {
        test(name, () => {
            const code = wgsl();
            expect(code).toMatch(ADDS_BIAS);
            expect(validateWgslOffline(code, validator)).toMatchObject({ status: "passed" });
        });
    }
});
