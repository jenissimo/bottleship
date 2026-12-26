/** Draws share the pixel constant block and the texture stages of the draw before them; what each one captured must not show it. */
import { afterEach, expect, test } from "bun:test";
import { programmableSnapshotsEqual } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";
import { getD3D9PerfSnapshot, resetD3D9Perf } from "../../src/worker/modules/d3d9/d3d9-perf";
import { captureFixture } from "./helpers/d3d9-capture-fixture";

const flags = globalThis as { __noD3D9KeyMemo?: boolean };
afterEach(() => { delete flags.__noD3D9KeyMemo; });

const pixelShader = (major: number, constantCount: number, bump = false, banks = false) =>
    ({ analysis: { constantCount, usesLegacyBumpEnv: bump, readsIntegerBooleanBank: banks, samplers: new Set([0, 1]) }, prog: { major } });

test("a frame of random state changes captures the same with and without sharing", () => {
    let seed = 12345;
    const random = (n: number): number => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0, (seed >>> 8) % n);
    const shaders = [pixelShader(2, 4), pixelShader(3, 4), pixelShader(2, 9), pixelShader(1, 4, true), pixelShader(3, 4, false, true)];
    const views = Array.from({ length: 6 }, () => ({})), samplers = Array.from({ length: 6 }, () => ({}));
    const arms = [captureFixture(), captureFixture()];
    for (const { d } of arms) {
        d.getActivePsShader = () => shaders[d.activePixelShader];
        d.resolveFragmentStageView = (s: number) => d.boundViews[s] ?? null;
        d.resolveStageSampler = (s: number) => d.boundSamplers[s] ?? null;
        d.samplerSpecCache = [{ mipLodBias: 0 }];
        d.uniformBiasSlots = (ps: unknown) => ps === shaders[4] ? 1 : 0;
        d.activePixelShader = 0; d.boundViews = [views[0], views[1]]; d.boundSamplers = [samplers[0], samplers[1]];
    }
    for (let frameNumber = 0; frameNumber < 3; frameNumber++) {
        resetD3D9Perf();
        const drawn: number[][] = [[], []];
        for (const { d, frame } of arms) { frame.reset(); d.lastCaptureIndex = -1; }
        for (let draw = 0; draw < 1500; draw++) {
            const change = random(12), at = random(16), value = random(4), slot = random(2);
            arms.forEach(({ d, rs, stages }, arm) => {
                if (change < 4) { d.vsConstantBits[at] = draw; d.vsConstantsVersion++; }
                else if (change === 4) { d.psConstantBits[at] = value; d.psConstantsVersion++; }
                else if (change === 5) { rs.set([34, 36, 37, 38, 28, 35][at % 6]!, [0, 1, 3, 0x3f000000][value]!); d.pipelineStateGeneration++; }
                else if (change === 6) { d.boundViews[slot] = views[at % 6]; d.arenaSamplerBankGeneration++; }
                else if (change === 7) { d.boundSamplers[slot] = samplers[at % 6]; d.samplerSpecCache[0].mipLodBias = value; d.samplerStateGeneration++; }
                else if (change === 8) { d.activePixelShader = at % shaders.length; }
                else if (change === 9) { stages.set(7 + value, at); d.pipelineStateGeneration++; }
                else if (change === 10) { d.psIntegerBits[at] = value; d.psBooleanMask = value; d.psConstantsVersion++; }
                // 11: nothing changes
                flags.__noD3D9KeyMemo = arm === 1;
                drawn[arm]!.push(d.captureDrawState());
            });
        }
        const [shared, own] = arms.map(({ frame }) => frame.drawStates);
        // Without the memo every capture names its stages anew, so the names are compared apart.
        const differ = drawn[0]!.findIndex((index, i) =>
            !programmableSnapshotsEqual({ ...shared![index]!, stageEpoch: 0 }, { ...own![drawn[1]![i]!]!, stageEpoch: 0 }));
        expect(differ).toBe(-1);
        const named = new Map<number, { textures: unknown[]; samplers: unknown[] }>();
        for (const { stageEpoch, textures, samplers: bound } of shared!.slice(0, arms[0]!.frame.drawStateCount)) {
            const first = named.get(stageEpoch);
            if (first) expect([...textures, ...bound].every((o, i) => o === [...first.textures, ...first.samplers][i])).toBe(true);
            else named.set(stageEpoch, { textures: [...textures], samplers: [...bound] });
        }
        const { capturePixelBlockShared, captureStagesShared } = getD3D9PerfSnapshot().backend;
        expect(capturePixelBlockShared).toBeGreaterThan(500);
        expect(captureStagesShared).toBeGreaterThan(500);
    }
});