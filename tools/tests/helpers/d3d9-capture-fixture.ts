import { D3D9Device } from '../../../src/worker/backends/webgpu/d3d9/d3d9-device';
import { RenderFrame } from '../../../src/worker/backends/webgpu/render-frame';

// Exercise the real full gather and candidate on CPU-side GPU-object identities.
// Only the external resource resolver and backing device are replaced; bank packing,
// snapshots, hashes, elision, frame pool and candidate guards are production code.
export function captureFixture(bump = false, relative = false, banks = false) {
    const frame = new RenderFrame();
    const vs = { analysis: { constantCount: relative ? 256 : 4, readsIntegerBooleanBank: banks }, prog: { usesRelativeConst: relative, samplersUsed: new Set<number>() } };
    const ps = { analysis: { constantCount: 4, usesLegacyBumpEnv: bump, readsIntegerBooleanBank: banks, samplers: new Set([0, 1]) }, prog: { major: 2 } };
    const views = [{}, {}], samplers = Array.from({ length: 20 }, () => ({}));
    const rs = new Map<number, number>([[34, 0xff123456], [36, 0x3f800000], [37, 0x41200000], [38, 0x3f000000]]);
    const stages = new Map<number, number>();
    const d: any = Object.create(D3D9Device.prototype);
    Object.assign(d, {
        lastCaptureIndex: -1, stageWindowEpoch: 0, stageWindowBankGen: -1,
        vsSamplerSlots: new Map(), psSamplerSlots: new Map(), activeVertexShader: 1, activePixelShader: 1,
        pipelineStateGeneration: 1, samplerStateGeneration: 1, arenaSamplerBankGeneration: 1,
        attachmentGeneration: 1, gpuResourceGeneration: 1, activeVertexDecl: 1,
        vsConstantsVersion: 1, psConstantsVersion: 1,
        viewport: { width: 640, height: 480 }, scale: 1,
        vsConstants: new Float32Array(1024), psConstants: new Float32Array(896),
        vsIntegerBits: new Uint32Array(64), psIntegerBits: new Uint32Array(64),
        vsBooleanMask: 0, psBooleanMask: 0, ffpFogColor: { r: 0, g: 0, b: 0, a: 0 },
        clipPlanes: new Map([[0, new Float32Array([1, 2, 3, 4])]]),
        stageWindowTextures: Array(16).fill(null), stageWindowSamplers: Array(16).fill(null),
        stageWindowVertexTextures: Array(4).fill(null), stageWindowVertexSamplers: Array(4).fill(null),
        stageWindowSrcTex: new Int32Array(16), stageWindowSrcView: Array(16).fill(null),
        commandRecorder: { getCurrentFrame: () => frame },
        getActiveVsShader: () => vs, getActivePsShader: () => ps,
        activeRenderScale: () => d.scale, activeDeclIsPreTransformed: () => false,
        getCurrentTargetSize: () => ({ w: 640, h: 480 }),
        getRS: (k: number) => rs.get(k) ?? 0,
        stateTracker: { getRenderState: (k: number) => rs.get(k) ?? 0, getTexture: (i: number) => i < 2 ? i : null },
        getTextureStageState: (s: number, k: number) => stages.get(s * 256 + k) ?? 0,
        boundComparisonSamplers: () => new Map(), boundComparisonMask: () => 0, boundCubeMask: () => 0,
        boundVolumeMask: () => 0, boundVertexVolumeMask: () => 0,
        resolveFragmentStageView: (s: number) => views[s] ?? null,
        backend: { getDevice: () => null },
        resolveStageSampler: (s: number) => samplers[s < 16 ? s : s - 241],
        textures: { getView: (i: number) => views[i] }, isVolumeIndex: () => false,
        fragmentStageInputsUnchanged: () => false,
        bankHashCacheFor: () => null, integerHashCacheFor: () => null,
    });
    d.vsConstantBits = new Uint32Array(d.vsConstants.buffer);
    d.psConstantBits = new Uint32Array(d.psConstants.buffer);
    d._rsF32 = new Float32Array(1); d._rsU32 = new Uint32Array(d._rsF32.buffer);
    return { d, frame, rs, stages, views, vs, ps };
}
