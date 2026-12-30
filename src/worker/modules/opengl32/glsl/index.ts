/**
 * GLSL 1.10 to 1.50 to WGSL. Pure functions: the same input gives the same output, and nothing
 * is kept but tables built from constants.
 */

import type { ShaderStage, ShaderUnit } from "./ast";
import { DEFAULT_LIMITS, type GlslLimits } from "./builtins";
import { linkUnits, type LinkedProgram, type LinkOptions } from "./link";
import { parseShader } from "./parser";
import { GlslError, preprocess } from "./preprocessor";

export type { ShaderStage, ShaderUnit } from "./ast";
export type { GlslLimits } from "./builtins";
export { DEFAULT_LIMITS } from "./builtins";
export { TEXTURE_FLAG } from "./helpers";
export {
    BIND_GROUP_COUNTERS, BIND_GROUP_TEXTURES, BIND_GROUP_UNIFORMS, BINDING_DEFAULT_BLOCK, BINDING_DRIVER, BINDING_FIRST_BLOCK, STAGE_BIT,
} from "./interface";
export { componentOffsets, type UniformEntry } from "./layout";
export {
    broadcastText, countingText, vertexModuleText, type ComponentClass, type LinkedProgram, type LinkOptions, type ProgramAttribute, type ProgramBlock,
    type ProgramSampler, type ShaderModuleText, type TextureSlot, type VertexInput,
} from "./link";
export { typeName, type GlslType, type SamplerType } from "./types";

export interface CompileOptions {
    /** Extensions of the context, by their GL names. */
    readonly extensions?: Iterable<string>;
    readonly limits?: GlslLimits;
}

/** `log` is what `glGetShaderInfoLog` returns: empty when there is nothing to say. */
export interface CompileResult { readonly unit: ShaderUnit | null; readonly log: string }
export interface LinkResult { readonly program: LinkedProgram | null; readonly log: string }

export function compileShader(stage: ShaderStage, source: string, options: CompileOptions = {}): CompileResult {
    try {
        const unit = parseShader(preprocess(source, options), stage, { limits: options.limits ?? DEFAULT_LIMITS });
        return { unit, log: unit.warnings.map(({ line, message }) => `0(${line}) : warning: ${message}\n`).join("") };
    } catch (error) {
        if (!(error instanceof GlslError)) throw error;
        return { unit: null, log: `0(${error.line}) : error: ${error.message}\n` };
    }
}

export function linkProgram(units: readonly ShaderUnit[], options: LinkOptions = {}): LinkResult {
    const warnings: string[] = [];
    try {
        const program = linkUnits(units, options, warnings);
        return { program, log: warnings.map(warning => `${warning}\n`).join("") };
    } catch (error) {
        if (!(error instanceof GlslError)) throw error;
        return { program: null, log: `error: ${error.line ? `line ${error.line}: ` : ""}${error.message}\n` };
    }
}
