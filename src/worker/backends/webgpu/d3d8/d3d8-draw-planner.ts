/**
 * CPU half of the D3D8 draw-path choice: whether a declaration-only vertex shader paired
 * with a pixel shader gets a synthesized fixed-function vertex stage (ffp-vertex-synth.ts),
 * which sends the draw through the programmable link instead of the fixed-function executor.
 * The choice changes the draw's stride rule and so its HRESULT, which makes it the front's
 * to decide; compiling the stage it names is the renderer's (D3D8ProgrammableRenderer).
 */

import { Logger, LogCategory } from "../../../core/logger";
import {
    D3DRENDERSTATE_FOGENABLE,
    D3DRENDERSTATE_FOGTABLEMODE,
    D3DRENDERSTATE_FOGVERTEXMODE,
    D3DRENDERSTATE_LIGHTING,
    D3DRENDERSTATE_NORMALIZENORMALS,
    D3DRENDERSTATE_RANGEFOGENABLE,
    D3DTSS_TEXCOORDINDEX,
    D3DTSS_TEXTURETRANSFORMFLAGS,
} from "../../../modules/ddraw/constants";
import type { CompiledPs } from "../d3d9/shader";
import type { D3D8ShaderRegistry, D3D8VsObject } from "./d3d8-shader-registry";
import {
    describeDeclInputs,
    ffpVertexFogOutput,
    ffpVertexSpecKey,
    FFP_SYNTH_MAX_TEXCOORDS,
    isFfpVertexSpecSupported,
    TTFF_PROJECTED,
    type FfpVertexSpec,
} from "./ffp-vertex-synth";

const D3DRENDERSTATE_VERTEXBLEND = 151;

/** The render states a synthesized fixed-function vertex stage is a function of (besides
 *  the shader pair and each stage's TEXCOORDINDEX / TEXTURETRANSFORMFLAGS). */
const FFP_VERTEX_RENDER_STATES = [
    D3DRENDERSTATE_LIGHTING,
    D3DRENDERSTATE_VERTEXBLEND,
    D3DRENDERSTATE_NORMALIZENORMALS,
    D3DRENDERSTATE_FOGENABLE,
    D3DRENDERSTATE_FOGTABLEMODE,
    D3DRENDERSTATE_FOGVERTEXMODE,
    D3DRENDERSTATE_RANGEFOGENABLE,
] as const;
const FFP_VERTEX_STATE_WORDS = FFP_VERTEX_RENDER_STATES.length + FFP_SYNTH_MAX_TEXCOORDS * 2;

/** A fixed-function vertex stage the synthesis covers. One object per spec key, so identity
 *  compares stand in for key compares downstream. */
export interface FfpVertexPlan {
    readonly spec: FfpVertexSpec;
    readonly key: string;
    readonly hasNormal: boolean;
    readonly hasDiffuse: boolean;
    readonly hasSpecular: boolean;
}

export class D3D8FfpVertexPlanner {
    // The inputs of the last resolution, compared field-wise: called several times per draw,
    // only a state change pays for building the spec.
    private readonly memoState = new Int32Array(FFP_VERTEX_STATE_WORDS);
    private memoVs = -1;
    private memoPs = -1;
    private memoResult: FfpVertexPlan | null = null;
    private readonly plans = new Map<string, FfpVertexPlan>();
    /** Reasons a pairing was refused, each logged once. */
    readonly refusals = new Set<string>();

    /** Null when the bound shaders are not that pairing, or need fixed-function work the
     *  synthesis does not cover (vertex blending, unsupported texgen). */
    resolve(rs: Int32Array, ts: Int32Array, shaders: D3D8ShaderRegistry): FfpVertexPlan | null {
        const vsObj = shaders.getActiveVs();
        if (!vsObj || vsObj.compiled) return null;
        const ps = shaders.getActivePs()?.compiled;
        if (!ps) return null;

        const memo = this.memoState;
        let hit = this.memoVs === shaders.activeVsHandle && this.memoPs === shaders.activePsHandle;
        let w = 0;
        for (let i = 0; i < FFP_VERTEX_RENDER_STATES.length; i++, w++) {
            const v = rs[FFP_VERTEX_RENDER_STATES[i]!]! | 0;
            if (memo[w] !== v) { memo[w] = v; hit = false; }
        }
        for (let stage = 0; stage < FFP_SYNTH_MAX_TEXCOORDS; stage++) {
            const tci = ts[stage * 32 + D3DTSS_TEXCOORDINDEX]! | 0;
            if (memo[w] !== tci) { memo[w] = tci; hit = false; }
            w++;
            const ttff = ts[stage * 32 + D3DTSS_TEXTURETRANSFORMFLAGS]! | 0;
            if (memo[w] !== ttff) { memo[w] = ttff; hit = false; }
            w++;
        }
        if (hit) return this.memoResult;
        this.memoVs = shaders.activeVsHandle;
        this.memoPs = shaders.activePsHandle;
        this.memoResult = this.build(rs, ts, vsObj, ps);
        return this.memoResult;
    }

    private build(rs: Int32Array, ts: Int32Array, vsObj: D3D8VsObject, ps: CompiledPs): FfpVertexPlan | null {
        if ((rs[D3DRENDERSTATE_VERTEXBLEND] ?? 0) !== 0) {
            return this.refuse("vertex blending with a programmable pixel shader");
        }
        const inputs = describeDeclInputs(vsObj.decl);
        if (!inputs.hasPosition) return this.refuse("declaration has no position input");

        // D3DTTFF_PROJECTED is honoured by ps_1_1-1_3 `tex` alone; ps_1_4 and later project
        // explicitly (texld _dw / texldp), so there the flag is not part of the coordinate.
        const projectiveTex = ps.prog.major === 1 && !ps.analysis.isPs14;
        const outputs = new Set<number>(ps.analysis.readsTexcoord);
        for (const n of ps.analysis.samplers) outputs.add(n);
        const spec: FfpVertexSpec = {
            lighting: (rs[D3DRENDERSTATE_LIGHTING] ?? 0) !== 0,
            hasDiffuse: inputs.hasDiffuse,
            hasSpecular: inputs.hasSpecular,
            hasNormal: inputs.hasNormal,
            normalizeNormals: (rs[D3DRENDERSTATE_NORMALIZENORMALS] ?? 0) !== 0,
            texcoordComponents: inputs.texcoordComponents,
            texcoords: [...outputs].filter(n => n < FFP_SYNTH_MAX_TEXCOORDS).sort((a, b) => a - b).map(n => {
                const tci = ts[n * 32 + D3DTSS_TEXCOORDINDEX] >>> 0;
                const ttff = ts[n * 32 + D3DTSS_TEXTURETRANSFORMFLAGS] | 0;
                return {
                    output: n,
                    mode: tci >>> 16,
                    set: tci & 0xffff,
                    transformFlags: projectiveTex ? ttff : ttff & ~TTFF_PROJECTED,
                };
            }),
            fog: ffpVertexFogOutput(
                rs[D3DRENDERSTATE_FOGENABLE] ?? 0,
                rs[D3DRENDERSTATE_FOGTABLEMODE] ?? 0,
                rs[D3DRENDERSTATE_FOGVERTEXMODE] ?? 0,
            ),
            rangeFog: (rs[D3DRENDERSTATE_RANGEFOGENABLE] ?? 0) !== 0,
        };
        if (!isFfpVertexSpecSupported(spec)) return this.refuse(
            `texture-coordinate generation/transform unsupported: ${JSON.stringify(spec.texcoords)}`);
        const key = ffpVertexSpecKey(spec);
        let plan = this.plans.get(key);
        if (!plan) {
            plan = { spec, key, hasNormal: inputs.hasNormal, hasDiffuse: inputs.hasDiffuse, hasSpecular: inputs.hasSpecular };
            this.plans.set(key, plan);
        }
        return plan;
    }

    private refuse(reason: string): null {
        if (!this.refusals.has(reason)) {
            this.refusals.add(reason);
            Logger.warn(LogCategory.SYSTEM, `D3D8 fixed-function vertex stage unsupported: ${reason}; fallback cannot execute the bound pixel shader`);
        }
        return null;
    }
}
