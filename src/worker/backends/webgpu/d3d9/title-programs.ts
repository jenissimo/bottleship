/**
 * Programmable D3D pipelines as sources for the pipeline library: the title's bytecode, and the
 * state it was linked with. A draw and a remembered source go through the same functions here, so
 * what the library builds ahead is what the draw will ask for.
 *
 * A source holds what the title decided. What we decide (how constants are packed, the format of
 * the screen) is left out and answered anew, because it can differ on another machine or in a
 * later version.
 */

import { pipelineLibrary, NamedText, type SourceMaker, type TitlePipeline } from "../shared/pipeline-library";
import type { PipelineSource } from "../shared/pipeline-library-file";
import { RecentModules, withShader, type PipelineRecipe } from "../shared/shader-modules";
import { dxSrgbViewFormat, type SamplerSpec } from "../shared/dx-sampler";
import { applyStepModes, D3DSTREAMSOURCE_INSTANCEDATA } from "../shared/vertex-streams";
import {
    compilePixelShader, compileVertexShader, linkProgram, sampledStages, shaderBytecode,
    type CompiledPs, type CompiledVs, type LinkOptions, type LinkResult,
} from "./shader";
import type { ConstantPacking } from "./shader/passes/pack-constants";
import { countingFragment } from "./occlusion-counters";

export type ProgramLink = Omit<LinkOptions, "vs" | "ps" | "packedConstants" | "packedPixelConstants">;

export interface TitleProgram {
    link: ProgramLink;
    /** Streams that step once per instance. */
    instanced?: number[];
    /** Its draws also add their samples up in `targets` attachments from `location` on. */
    counting?: { location: number; targets: number };
}

/** The fixed state of a pipeline, as the title set it. */
export type TitleState = Pick<PipelineRecipe, "primitive" | "multisample" | "depthStencil"> & {
    targets: Array<GPUColorTargetState | null>;
};

export type PackingOf = (shader: CompiledVs | CompiledPs) => ConstantPacking | null;

/** What of the renderer a source needs to become a descriptor again. */
export interface ProgramRenderer {
    screenFormat(): GPUTextureFormat;
    createShaderModule(code: string): GPUShaderModule;
    layoutOf(link: LinkResult, vsStorage: boolean): GPUPipelineLayout;
    counting(recipe: PipelineRecipe, location: number, targets: number): PipelineRecipe;
}

export function linkTitleProgram(program: ProgramLink, vs: CompiledVs, ps: CompiledPs | null, packing: PackingOf): LinkResult {
    // The instance-storage variant takes whole registers out of its slots.
    const packs = program.vsConstantMode !== "instance-storage";
    return linkProgram({
        ...asSampled(program, vs, ps), vs, ps, packedConstants: packs ? packing(vs) : null, packedPixelConstants: packs && ps ? packing(ps) : null,
    });
}

/** A source can also name what was bound in stages that its shaders do not sample. The draw that asks
 *  for the pipeline leaves that out, so its layout must not depend on it. */
function asSampled(program: ProgramLink, vs: CompiledVs, ps: CompiledPs | null): ProgramLink {
    const stages = sampledStages(vs, ps, program.ffpStageCount), { cubeMask, volumeMask, vertexVolumeMask, comparisonSamplers } = program;
    return {
        ...program,
        cubeMask: cubeMask === undefined ? undefined : cubeMask & stages.pixel,
        volumeMask: volumeMask === undefined ? undefined : volumeMask & stages.pixel,
        vertexVolumeMask: vertexVolumeMask === undefined ? undefined : vertexVolumeMask & stages.vertex,
        comparisonSamplers: comparisonSamplers instanceof Map
            ? new Map([...comparisonSamplers as ReadonlyMap<number, { clampDref?: boolean }>].filter(([stage]) => (stages.pixel >> stage) & 1)) : comparisonSamplers,
    };
}

/** One layout per stream the declaration spans. A declaration addresses its elements as (stream,
 *  offset) and each stream steps by ITS OWN stride, so folding them into a single slot-0 layout
 *  reads every non-zero stream's attributes out of stream 0. With `pointExpansion` an instance
 *  is a point, and all streams step from point to point. */
export function programVertexBuffers(
    { streamStrides, streamStride, pointExpansion }: ProgramLink, link: LinkResult, frequencies: ArrayLike<number> | null,
): (GPUVertexBufferLayout | null)[] {
    const layouts = streamStrides
        ? link.vertexBuffers
        : [{ arrayStride: streamStride && streamStride > 0 ? streamStride : link.arrayStride, attributes: link.vertexAttributes }];
    if (pointExpansion) return layouts.map((layout) => layout && { ...layout, stepMode: "instance" });
    return applyStepModes(layouts, frequencies);
}

export function programRecipe(layout: GPUPipelineLayout, buffers: (GPUVertexBufferLayout | null)[], state: TitleState): PipelineRecipe {
    const { targets, primitive, multisample, depthStencil } = state;
    return {
        layout, vertex: { entryPoint: "vs_main", buffers }, fragment: { entryPoint: "fs_main", targets },
        primitive, multisample, depthStencil,
    };
}

// @transient(weakly keyed by the compiled shader it spells)
const bytecodeTexts = new WeakMap<CompiledVs | CompiledPs, NamedText>();
function bytecodeText(shader: CompiledVs | CompiledPs): NamedText | null {
    let text = bytecodeTexts.get(shader);
    if (!text) {
        const tokens = shaderBytecode(shader);
        if (!tokens) return null;
        bytecodeTexts.set(shader, text = new NamedText(Array.from(tokens, (token) => token.toString(16)).join(" ")));
    }
    return text;
}

function programText({ link, instanced, counting }: TitleProgram): NamedText {
    return new NamedText(JSON.stringify({
        link: { ...link, comparisonSamplers: link.comparisonSamplers && [...link.comparisonSamplers], samplerStates: link.samplerStates && [...link.samplerStates] },
        instanced: instanced?.length ? instanced : undefined, counting,
    }));
}

function parseProgram(text: string): TitleProgram {
    const { link, instanced, counting } = JSON.parse(text) as TitleProgram;
    const map = <T>(entries: unknown): ReadonlyMap<number, T> | undefined => entries ? new Map(entries as Array<[number, T]>) : undefined;
    return {
        link: { ...link, comparisonSamplers: map<{ clampDref?: boolean }>(link.comparisonSamplers), samplerStates: map<SamplerSpec>(link.samplerStates) },
        instanced, counting,
    };
}

/** The colour format of a target that is the screen: its own on every machine. */
const SCREEN = "screen", SCREEN_SRGB = "screen-srgb";
type SourceState = Omit<TitleState, "targets"> & { targets: Array<(Omit<GPUColorTargetState, "format"> & { format: string }) | null> };

/** `screen` is the format of target 0 where that is the screen. */
function stateForSource(state: TitleState, screen: GPUTextureFormat | null): SourceState {
    const [first, ...rest] = state.targets;
    if (screen === null || !first) return state;
    return { ...state, targets: [{ ...first, format: first.format === screen ? SCREEN : SCREEN_SRGB }, ...rest] };
}

function stateOfSource(state: SourceState, screen: GPUTextureFormat): TitleState {
    const [first, ...rest] = state.targets;
    if (first?.format !== SCREEN && first?.format !== SCREEN_SRGB) return state as TitleState;
    const format = first.format === SCREEN ? screen : dxSrgbViewFormat(screen) ?? screen;
    return { ...state, targets: [{ ...first, format }, ...rest] } as TitleState;
}

/** Null for a shader the title did not write. */
export function titlePipeline(
    api: string, program: TitleProgram, vs: CompiledVs, ps: CompiledPs | null, state: TitleState, screen: GPUTextureFormat | null,
): TitlePipeline | null {
    if (pipelineLibrary.title === null) return null;
    const vertex = bytecodeText(vs), fragment = ps && bytecodeText(ps);
    if (!vertex || (ps && !fragment)) return null;
    return { api, program: programText(program), vertex, fragment, state: stateForSource(state, screen) };
}

/** `title` with its samples counted too. */
export function countedTitle(title: TitlePipeline, location: number, targets: number): TitlePipeline {
    return { ...title, program: programText({ ...parseProgram(title.program.text), counting: { location, targets } }) };
}

const MAX_KEPT_SHADERS = 256;

export class TitlePrograms implements SourceMaker {
    private readonly shaders = new Map<string, CompiledVs | CompiledPs>();
    private readonly linked = new RecentModules<{ module: GPUShaderModule; link: LinkResult }>();

    constructor(private readonly renderer: ProgramRenderer, private readonly packing: PackingOf) {}

    make(source: PipelineSource, texts: { program: string; vertex: string; fragment: string | null }): GPURenderPipelineDescriptor {
        const program = parseProgram(texts.program), { counting } = program;
        const { module, link } = this.linked.get(`${source.program}:${source.vertex}:${source.fragment}`, () => {
            const vs = this.shader(source.vertex, texts.vertex, compileVertexShader);
            const ps = source.fragment === null ? null : this.shader(source.fragment, texts.fragment!, compilePixelShader);
            const made = linkTitleProgram(program.link, vs, ps, this.packing);
            if (made.refused || made.interpolantBudgetExceeded) throw new Error("the linker refuses these shaders");
            const code = counting ? countingFragment(made.wgsl, counting.location, counting.targets) : made.wgsl;
            return { link: made, module: this.renderer.createShaderModule(code) };
        });
        const frequencies = program.instanced?.reduce<number[]>((all, stream) => { all[stream] = D3DSTREAMSOURCE_INSTANCEDATA | 1; return all; }, []) ?? null;
        const recipe = programRecipe(
            this.renderer.layoutOf(link, program.link.vsConstantMode === "instance-storage"),
            programVertexBuffers(program.link, link, frequencies),
            stateOfSource(source.state as SourceState, this.renderer.screenFormat()));
        return withShader(counting ? this.renderer.counting(recipe, counting.location, counting.targets) : recipe, module);
    }

    rest(): void {
        this.shaders.clear();
        this.linked.clear();
    }

    private shader<T extends CompiledVs | CompiledPs>(key: string, text: string, compile: (tokens: Uint32Array) => T): T {
        let shader = this.shaders.get(key) as T | undefined;
        if (!shader) {
            if (this.shaders.size >= MAX_KEPT_SHADERS) this.shaders.clear();
            this.shaders.set(key, shader = compile(Uint32Array.from(text.split(" "), (token) => parseInt(token, 16))));
        }
        return shader;
    }
}