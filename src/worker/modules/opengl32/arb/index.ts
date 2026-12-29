/**
 * Programs of GL_ARB_vertex_program and GL_ARB_fragment_program, translated to units that link like
 * compiled GLSL shaders. Pure functions: the same text gives the same result.
 */

import type { ShaderStage } from "../glsl/ast";
import { AssemblyError } from "./lexer";
import { PROGRAM_LIMITS, type ProgramLimits } from "./parameters";
import { AssemblyParser, type AssembledProgram } from "./parser";

export { PROGRAM_LIMITS, stateSource, type ParameterRun, type ParameterSource, type ProgramLimits, type StateName, type StateSource } from "./parameters";
export type { AssembledProgram, ProgramResources } from "./parser";

export interface AssembleResult {
    readonly program: AssembledProgram | null;
    /** `GL_PROGRAM_ERROR_POSITION_ARB`: -1 for a program that loaded. */
    readonly errorPosition: number;
    /** `GL_PROGRAM_ERROR_STRING_ARB`. */
    readonly log: string;
}

/** `text` holds one character per byte of the program string. */
export function assembleProgram(stage: ShaderStage, text: string, limits: ProgramLimits = PROGRAM_LIMITS[stage]): AssembleResult {
    try {
        return { program: new AssemblyParser(stage, text, limits).parse(), errorPosition: -1, log: "" };
    } catch (error) {
        if (!(error instanceof AssemblyError)) throw error;
        const lines = text.slice(0, error.position).split("\n");
        return {
            program: null, errorPosition: error.position,
            log: `line ${lines.length}, column ${lines[lines.length - 1].length + 1}: error: ${error.message}\n`,
        };
    }
}
