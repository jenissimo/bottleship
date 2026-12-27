/** The constant block a draw captures has exactly the layout its shader declares, with and without the i#/b# banks. */
import { expect, test } from "bun:test";
import { D3D9Device } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";
import { RenderFrame } from "../../src/worker/backends/webgpu/render-frame";
import { linkProgram } from "../../src/worker/backends/webgpu/d3d9/shader";
import { analyzeVs } from "../../src/worker/backends/webgpu/d3d9/shader/emit/vs";
import { analyzePs } from "../../src/worker/backends/webgpu/d3d9/shader/emit/ps";
import { Op, RegType } from "../../src/worker/backends/webgpu/d3d9/shader/sm-enums";
import type { SmInstruction, SmProgram, SmSource } from "../../src/worker/backends/webgpu/d3d9/shader/sm-parser";

const src = (type: RegType, num: number): SmSource => ({ reg: { type, num, relative: false }, swizzle: 0xe4, modifier: 0 });
const mov = (type: RegType, num: number, from: SmSource): SmInstruction => ({
    opcode: Op.MOV, coissue: false, predicated: false, specificData: 0, src: [from],
    dst: { reg: { type, num, relative: false }, writeMask: 0xf, shift: 0, saturate: false, partialPrecision: false, centroid: false },
});
const flow = (opcode: Op, from: SmSource[] = []): SmInstruction =>
    ({ opcode, coissue: false, predicated: false, specificData: 0, dst: null, src: from });

type Banks = "none" | "integer" | "boolean" | "defined";
function program(isPixelShader: boolean, banks: Banks): SmProgram {
    const out = isPixelShader ? RegType.COLOROUT : RegType.RASTOUT;
    const body = [mov(RegType.TEMP, 0, src(RegType.CONST, 2)), mov(out, 0, src(RegType.CONST, 1))];
    const guarded = banks === "boolean" ? [flow(Op.IF, [src(RegType.CONSTBOOL, 3)]), ...body, flow(Op.ENDIF)]
        : banks === "none" ? body : [flow(Op.REP, [src(RegType.CONSTINT, 5)]), ...body, flow(Op.ENDREP)];
    return {
        isPixelShader, major: 2, minor: 0, instructions: guarded, declarations: [],
        definitions: banks === "defined" ? [{ reg: { type: RegType.CONSTINT, num: 5, relative: false }, kind: "i",
            values: new Float32Array(4), rawInt: new Int32Array([2, 0, 0, 0]) } as unknown as SmProgram["definitions"][number]] : [],
        maxTemp: 1, maxConst: 2, maxBool: 0, samplersUsed: new Set(), inputRegs: new Set(), usesRelativeConst: false,
        stream: [], tokenCount: 0, terminated: true,
    };
}

/** Word offset of every member of a WGSL struct made of vec4s, plus its size. */
function layout(wgsl: string, name: string): Record<string, number> {
    const body = wgsl.match(new RegExp(`struct ${name} \\{(.*)\\}`))![1]!, at: Record<string, number> = {};
    let words = 0;
    for (const [, member, type] of body.matchAll(/(\w+): (array<vec4<\w+>, \d+>|vec4<\w+>)/g)) {
        at[member!] = words;
        words += 4 * Number(type!.match(/, (\d+)>$/)?.[1] ?? 1);
    }
    return { ...at, size: words };
}

function capture(vs: object, ps: object) {
    const frame = new RenderFrame(), d: any = Object.create(D3D9Device.prototype);
    const rs = new Map<number, number>([[34, 0xffffffff], [36, 0x41200000]]); // FOGCOLOR white, FOGSTART 10
    Object.assign(d, {
        lastCaptureIndex: -1, stageWindowBankGen: -1, stageWindowEpoch: 0, vsSamplerSlots: new Map(), psSamplerSlots: new Map(),
        viewport: { width: 640, height: 480 }, vsConstants: new Float32Array(1024), psConstants: new Float32Array(896),
        vsIntegerBits: new Uint32Array(64).fill(7), psIntegerBits: new Uint32Array(64).fill(9), vsBooleanMask: 0x15, psBooleanMask: 0x2a,
        ffpFogColor: { r: 0, g: 0, b: 0, a: 0 }, clipPlanes: new Map(),
        stageWindowTextures: Array(16).fill(null), stageWindowSamplers: Array(16).fill(null),
        stageWindowVertexTextures: Array(4).fill(null), stageWindowVertexSamplers: Array(4).fill(null),
        stageWindowSrcTex: new Int32Array(16), stageWindowSrcView: Array(16).fill(null),
        commandRecorder: { getCurrentFrame: () => frame }, getActiveVsShader: () => vs, getActivePsShader: () => ps,
        activeRenderScale: () => 1, activeDeclIsPreTransformed: () => false, getCurrentTargetSize: () => ({ w: 640, h: 480 }),
        getRS: (k: number) => rs.get(k) ?? 0, stateTracker: { getRenderState: (k: number) => rs.get(k) ?? 0, getTexture: () => null },
        boundComparisonSamplers: () => new Map(), boundComparisonMask: () => 0, boundCubeMask: () => 0, boundVolumeMask: () => 0,
        boundVertexVolumeMask: () => 0, resolveFragmentStageView: () => null, resolveStageSampler: () => null,
        backend: { getDevice: () => null },
        fragmentStageInputsUnchanged: () => false, bankHashCacheFor: () => null, integerHashCacheFor: () => null,
    });
    d.vsConstants.fill(0.25); d.psConstants.fill(0.5);
    d.vsConstantBits = new Uint32Array(d.vsConstants.buffer); d.psConstantBits = new Uint32Array(d.psConstants.buffer);
    d._rsF32 = new Float32Array(1); d._rsU32 = new Uint32Array(d._rsF32.buffer);
    return frame.drawStates[d.captureDrawState()]!;
}

for (const vsBanks of ["none", "integer", "boolean", "defined"] as const) for (const psBanks of ["none", "integer", "boolean", "defined"] as const)
    test(`vertex shader: ${vsBanks}, pixel shader: ${psBanks}`, () => {
        const vsProgram = program(false, vsBanks), psProgram = program(true, psBanks);
        const vs = { prog: vsProgram, analysis: analyzeVs(vsProgram) }, ps = { prog: psProgram, analysis: analyzePs(psProgram) };
        const { wgsl } = linkProgram({ vs, ps, declElements: [], streamStride: 0 } as unknown as Parameters<typeof linkProgram>[0]);
        const v = layout(wgsl, "VsUniforms"), p = layout(wgsl, "PsUniforms"), state = capture(vs, ps);
        expect([state.vsLen, state.psLen]).toEqual([v.size!, p.size!]);
        for (const [stage, banks, at, bits, mask, fill] of [["vsc", vsBanks, v, state.vsBits, 0x15, 7], ["psc", psBanks, p, state.psBits, 0x2a, 9]] as const) {
            const carried = banks === "integer" || banks === "boolean";
            expect("i" in at).toBe(carried);
            expect(wgsl.includes(`${stage}.i[5]`)).toBe(banks === "integer");
            if (carried) expect([bits[at.i! + 5 * 4], bits[at.b!]]).toEqual([fill, mask]);
        }
        expect(state.vsConst[2 * 4]).toBe(0.25);
        expect(state.vsConst[3 * 4 + 2]).toBe(640); // hidden tail after c0-c2
        expect(Array.from(state.psConst.subarray(p.fogColor!, p.fogColor! + 5))).toEqual([1, 1, 1, 1, 10]);
    });