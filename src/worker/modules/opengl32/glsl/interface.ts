/** What the two stages of a program share: uniforms, uniform blocks and texture slots. */

import type { ShaderStage, Variable } from "./ast";
import { GlslError } from "./preprocessor";
import { sameType, typeName, type SamplerType, type StructType } from "./types";

export const STAGE_BIT: Readonly<Record<ShaderStage, number>> = { vertex: 1, fragment: 2 };

/** Bind groups and fixed bindings of every generated module. */
export const BIND_GROUP_UNIFORMS = 0;
export const BIND_GROUP_TEXTURES = 1;
/** What a draw adds to the counters of occlusion queries, in pipelines that have them. */
export const BIND_GROUP_COUNTERS = 2;
export const BINDING_DRIVER = 0;
export const BINDING_DEFAULT_BLOCK = 1;
export const BINDING_FIRST_BLOCK = 2;

export interface SamplerSlot {
    /** `tex`, `tex[2]` or `material.tex`. */
    readonly name: string;
    readonly type: SamplerType;
    readonly slot: number;
    stages: number;
}

export interface ActiveUniform { readonly variable: Variable; stages: number }

export interface ActiveBlock {
    /** With the element in an array of blocks: `Lights[1]`. */
    readonly name: string;
    readonly variable: Variable;
    readonly type: StructType;
    readonly index: number;
    readonly wgsl: string;
    stages: number;
}

export class ProgramInterface {
    readonly uniforms = new Map<string, ActiveUniform>();
    readonly samplers = new Map<string, SamplerSlot>();
    readonly blocks = new Map<string, ActiveBlock>();

    useUniform(variable: Variable, stage: ShaderStage): void {
        const known = this.uniforms.get(variable.name);
        if (known && !sameType(known.variable.type, variable.type)) {
            throw new GlslError(variable.line, `uniform "${variable.name}" is ${typeName(known.variable.type)} in one shader and`
                + ` ${typeName(variable.type)} in another`);
        }
        if (known) known.stages |= STAGE_BIT[stage];
        else this.uniforms.set(variable.name, { variable, stages: STAGE_BIT[stage] });
    }

    useSampler(name: string, type: SamplerType, stage: ShaderStage, line: number): number {
        let known = this.samplers.get(name);
        if (known && known.type !== type) {
            throw new GlslError(line, `uniform "${name}" is ${known.type.name} in one shader and ${type.name} in another`);
        }
        if (!known) this.samplers.set(name, known = { name, type, slot: this.samplers.size, stages: 0 });
        known.stages |= STAGE_BIT[stage];
        return known.slot;
    }

    /** WGSL name of the uniform variable that holds the block. */
    useBlock(variable: Variable, element: number | null, stage: ShaderStage): string {
        const { name, type } = variable.block!;
        const key = element === null ? name : `${name}[${element}]`;
        let known = this.blocks.get(key);
        if (known && !sameType(known.type, type)) throw new GlslError(variable.line, `uniform block "${name}" differs between the shaders`);
        if (!known) {
            const index = this.blocks.size;
            this.blocks.set(key, known = { name: key, variable, type, index, wgsl: `bsBlock${index}`, stages: 0 });
        }
        known.stages |= STAGE_BIT[stage];
        return known.wgsl;
    }
}
