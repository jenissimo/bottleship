import { Emitter } from "../emitter";
import type { SmProgram } from "../sm-parser";
import { RegType } from "../sm-enums";

/** D3D9's fixed-size integer and boolean constant files. */
export const SHADER_INTEGER_REGISTER_COUNT = 16;
export const SHADER_BOOLEAN_REGISTER_COUNT = 16;

/** Bytes occupied by the non-float banks in one programmable stage block. */
export const SHADER_INTEGER_BANK_BYTES = SHADER_INTEGER_REGISTER_COUNT * 16;
export const SHADER_BOOLEAN_BANK_BYTES = 16; // vec4<u32>, with bits 0..15 in .x
/** What both banks add to a stage block, in words. Only a shader that reads them has them. */
export const SHADER_INTEGER_BOOLEAN_WORDS = (SHADER_INTEGER_BANK_BYTES + SHADER_BOOLEAN_BANK_BYTES) / 4;

/** True if the program reads an i# or b# that it does not define itself; a defined one is inlined. */
export function readsIntegerBooleanBank(
    prog: SmProgram, defInts: ReadonlyMap<number, unknown>, defBools: ReadonlyMap<number, unknown>,
): boolean {
    return prog.instructions.some(ins => ins.src.some(({ reg }) =>
        (reg.type === RegType.CONSTINT && !defInts.has(reg.num))
        || (reg.type === RegType.CONSTBOOL && !defBools.has(reg.num))));
}

/** Hidden VS vec4s appended after the guest c# bank: pixel-centre correction, the
 * point-size/default/min/max sidecar, and six D3D9 programmable clip-plane equations. */
export const VS_HIDDEN_VEC4_COUNT = 8;

/** The largest programmable uniform binding windows. Keep these in lockstep with the
 * executor's explicit bind-group ranges; VS c0-c255 is intentionally larger than 4096. */
export const VS_PROGRAMMABLE_BIND_BYTES = 256 * 16 + SHADER_INTEGER_BANK_BYTES + SHADER_BOOLEAN_BANK_BYTES;
export const PS_PROGRAMMABLE_BIND_BYTES = 224 * 16 + SHADER_INTEGER_BANK_BYTES + SHADER_BOOLEAN_BANK_BYTES + 8 * 2 * 16 + 2 * 16;

/** Programmable VS constant transport. The storage variant is used only by the
 * exact D3D9 MegaBatch path, where instance_index selects one captured draw. */
export type VsConstantMode = "uniform" | "instance-storage";

export interface UniformEmitOptions {
    vsBinding: number;
    psBinding: number;
    vsConstantCount: number;
    psConstantCount: number;
    vsIntegerBooleanBank: boolean;
    psIntegerBooleanBank: boolean;
    hasPixelShader: boolean;
    usesLegacyBumpEnv: boolean;
    uniformLodBias?: boolean;
    ffpStages: number;
    vsConstantMode?: VsConstantMode;
    /** Set when the VS block ends with the page table of the float bank: where the pages are bound. */
    vsBankPagesBinding?: number;
}

/** vsBank(n) is register n of the whole float bank, 0 <= n < 256. */
const VS_BANK_WGSL = "fn vsBank(n: i32) -> vec4<f32> { let r = u32(n); "
    + "return vsBankPages[vsc.pages[r >> 6u][(r >> 4u) & 3u] * 16u + (r & 15u)]; }";

function emitConstantBanks(stage: "vs" | "ps", constantCount: number, integerBoolean: boolean, tail = ""): string {
    const prefix = stage === "vs" ? "Vs" : "Ps";
    const boolFn = stage === "vs" ? "vsBool" : "psBool";
    const uniform = stage === "vs" ? "vsc" : "psc";
    const floats = `c: array<vec4<f32>, ${Math.max(1, constantCount)}>,`;
    if (!integerBoolean) return `struct ${prefix}Uniforms { ${floats}${tail} }`;
    return [
        `struct ${prefix}Uniforms { ${floats} i: array<vec4<i32>, ${SHADER_INTEGER_REGISTER_COUNT}>, b: vec4<u32>,${tail} }`,
        `fn ${boolFn}(n: u32) -> bool { return (${uniform}.b.x & (1u << n)) != 0u; }`,
    ].join("\n");
}

export function emitUniformDeclarations(emitter: Emitter, opts: UniformEmitOptions): void {
    const storageVs = opts.vsConstantMode === "instance-storage";
    if (storageVs) {
        // WBUF MegaBatch eligibility excludes VS integer/boolean-bank consumers, so a slot
        // carries only the float bank; the other banks would inflate every slot without
        // being observable to the generated shader.
        emitter.line(`struct VsUniforms { c: array<vec4<f32>, ${Math.max(1, opts.vsConstantCount)}>, }`);
        emitter.line(`@group(0) @binding(${opts.vsBinding}) var<storage, read> vscSlots: array<VsUniforms>;`);
    } else {
        const paged = opts.vsBankPagesBinding !== undefined;
        emitter.line(emitConstantBanks("vs", opts.vsConstantCount, opts.vsIntegerBooleanBank, paged ? " pages: array<vec4<u32>, 4>," : ""));
        emitter.line(`@group(0) @binding(${opts.vsBinding}) var<uniform> vsc: VsUniforms;`);
        if (paged) {
            emitter.line(`@group(0) @binding(${opts.vsBankPagesBinding}) var<storage, read> vsBankPages: array<vec4<f32>>;`);
            emitter.line(VS_BANK_WGSL);
        }
    }
    if (opts.hasPixelShader) {
        if (opts.usesLegacyBumpEnv) {
            emitter.line("struct LegacyBumpStage { mat: vec4<f32>, lum: vec4<f32>, }");
            emitter.line(emitConstantBanks("ps", opts.psConstantCount, opts.psIntegerBooleanBank,
                ` bump: array<LegacyBumpStage, ${opts.ffpStages}>, fogColor: vec4<f32>, fogParams: vec4<f32>,`));
        } else {
            emitter.line(emitConstantBanks("ps", opts.psConstantCount, opts.psIntegerBooleanBank,
                " fogColor: vec4<f32>, fogParams: vec4<f32>," +
                (opts.uniformLodBias ? " lodBias: array<vec4<f32>, 4>," : "")));
        }
    } else {
        emitter.line("struct FfpStage { a: vec4<f32>, b: vec4<f32>, }");
        emitter.line(`struct PsUniforms { c: array<vec4<f32>, 1>, tfactor: vec4<f32>, stages: array<FfpStage, ${opts.ffpStages}>, stageConstants: array<vec4<f32>, ${opts.ffpStages}>, }`);
    }
    emitter.line(`@group(0) @binding(${opts.psBinding}) var<uniform> psc: PsUniforms;`);
}
