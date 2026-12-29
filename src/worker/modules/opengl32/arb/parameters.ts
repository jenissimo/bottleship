/** What the parameters of an ARB assembly program are bound to: `program.*`, `state.*` and constants. */

import type { ShaderStage } from "../glsl/ast";
import { AssemblyError, type Tokens } from "./lexer";

export interface ProgramLimits {
    readonly instructions: number;
    readonly temporaries: number;
    readonly parameters: number;
    readonly attributes: number;
    readonly addressRegisters: number;
    readonly environment: number;
    readonly locals: number;
    readonly textureIndirections: number;
    readonly textureCoordinates: number;
    readonly imageUnits: number;
    /** Units of the fixed-function pipeline: texture environments and coordinate generation. */
    readonly textureUnits: number;
    readonly lights: number;
    readonly clipPlanes: number;
    readonly matrices: number;
}

const SHARED_LIMITS = {
    instructions: 4096, temporaries: 256, parameters: 1024, environment: 256, locals: 1024, textureIndirections: 4096,
    textureCoordinates: 8, imageUnits: 16, textureUnits: 8, lights: 8, clipPlanes: 6, matrices: 8,
};

export const PROGRAM_LIMITS: Readonly<Record<ShaderStage, ProgramLimits>> = {
    vertex: { ...SHARED_LIMITS, attributes: 16, addressRegisters: 2 },
    fragment: { ...SHARED_LIMITS, attributes: 12, addressRegisters: 0 },
};

const COLORS = ["ambient", "diffuse", "specular"] as const;
const MATERIAL = [...COLORS, "emission", "shininess"] as const;
const LIGHT = [...COLORS, "position", "attenuation", "spot", "half"] as const;
const PLANES = ["eye", "object"] as const;
const AXES = ["s", "t", "r", "q"] as const;
const FOG = ["color", "params"] as const;
const POINT = ["size", "attenuation"] as const;
const MATRICES = ["modelview", "projection", "mvp", "texture", "program"] as const;
const MODIFIERS = ["inverse", "transpose", "invtrans"] as const;
const FACES = ["front", "back"] as const;

export type StateName =
    | `material.${typeof MATERIAL[number]}` | `light.${typeof LIGHT[number]}` | "lightmodel.ambient" | "lightmodel.scenecolor"
    | `lightprod.${typeof COLORS[number]}` | `texgen.${typeof PLANES[number]}.${typeof AXES[number]}` | "texenv.color"
    | `fog.${typeof FOG[number]}` | "clip.plane" | `point.${typeof POINT[number]}` | "depth.range"
    | `matrix.${typeof MATRICES[number]}`;

/** One vector of GL state. A field the name has no use for is 0, false or "". */
export interface StateSource {
    readonly kind: "state";
    readonly name: StateName;
    /** Light, texture unit, clip plane or matrix. */
    readonly index: number;
    readonly back: boolean;
    readonly modifier: "" | typeof MODIFIERS[number];
    readonly row: number;
}

export type ParameterSource =
    | { readonly kind: "env" | "local"; readonly index: number }
    | { readonly kind: "constant"; readonly value: readonly number[] }
    | StateSource;

export const stateSource = (name: StateName, index = 0, back = false): StateSource => ({ kind: "state", name, index, back, modifier: "", row: 0 });

export const sourceKey = (source: ParameterSource): string => source.kind === "constant" ? `constant ${source.value.join(" ")}`
    : source.kind === "state" ? `${source.name} ${source.index} ${source.back} ${source.modifier} ${source.row}`
        : `${source.kind} ${source.index}`;

/** Neighbours in the program's parameter array that also stand next to each other in their source. */
export interface ParameterRun { readonly at: number; readonly count: number; readonly source: ParameterSource }

function follows(previous: ParameterSource, source: ParameterSource): boolean {
    if (previous.kind === "constant" || source.kind === "constant") return false;
    if (previous.kind === "state") return sourceKey({ ...previous, row: previous.row + 1 }) === sourceKey(source);
    return previous.kind === source.kind && source.index === previous.index + 1;
}

export function parameterRuns(sources: readonly ParameterSource[]): ParameterRun[] {
    const runs: ParameterRun[] = [];
    sources.forEach((source, at) => {
        const last = runs[runs.length - 1];
        if (last && follows(sources[at - 1], source)) runs[runs.length - 1] = { ...last, count: last.count + 1 };
        else runs.push({ at, count: 1, source });
    });
    return runs;
}

function signedNumber(tokens: Tokens): number {
    const negative = tokens.accept("-");
    if (!negative) tokens.accept("+");
    if (tokens.peek().kind !== "number") tokens.fail("a number");
    const value = Number(tokens.take().text);
    return negative ? -value : value;
}

/** `{x, y, z, w}`, or one number for all four components. */
export function constantSource(tokens: Tokens): ParameterSource {
    if (!tokens.accept("{")) {
        const value = signedNumber(tokens);
        return { kind: "constant", value: [value, value, value, value] };
    }
    const given = [signedNumber(tokens)];
    while (given.length < 4 && tokens.accept(",")) given.push(signedNumber(tokens));
    tokens.expect("}");
    return { kind: "constant", value: [given[0], given[1] ?? 0, given[2] ?? 0, given[3] ?? 1] };
}

/** `a` or, where a list may stand, `a..b`: the numbers from a to b. */
function numbers(tokens: Tokens, limit: number, what: string, many: boolean): number[] {
    const { at } = tokens.peek();
    const first = tokens.integer(limit, what);
    const last = many && tokens.accept("..") ? tokens.integer(limit, what) : first;
    if (last < first) throw new AssemblyError(at, `the range ${first}..${last} runs backwards`);
    return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

/** `program.env[0]`, `state.fog.color` and so on; `many` for an entry of a parameter array. */
export function boundSources(tokens: Tokens, stage: ShaderStage, limits: ProgramLimits, many: boolean): ParameterSource[] {
    if (tokens.accept("program")) {
        tokens.expect(".");
        const kind = tokens.oneOf(["env", "local"]);
        tokens.expect("[");
        const indices = numbers(tokens, kind === "env" ? limits.environment : limits.locals, "parameter", many);
        tokens.expect("]");
        return indices.map(index => ({ kind, index }));
    }
    tokens.expect("state");
    tokens.expect(".");
    return stateSources(tokens, stage, limits, many);
}

const SHARED_STATE = ["material", "light", "lightmodel", "lightprod", "fog", "matrix"] as const;
const VERTEX_STATE = [...SHARED_STATE, "texgen", "clip", "point"] as const;
const FRAGMENT_STATE = [...SHARED_STATE, "texenv", "depth"] as const;

function stateSources(tokens: Tokens, stage: ShaderStage, limits: ProgramLimits, many: boolean): ParameterSource[] {
    const item = tokens.oneOf<typeof VERTEX_STATE[number] | typeof FRAGMENT_STATE[number]>(stage === "vertex" ? VERTEX_STATE : FRAGMENT_STATE);
    const member = <T extends string>(names: readonly T[]): T => {
        tokens.expect(".");
        return tokens.oneOf(names);
    };
    switch (item) {
        case "material": {
            const back = tokens.acceptMember(FACES) === "back";
            return [stateSource(`material.${member(MATERIAL)}`, 0, back)];
        }
        case "light": {
            const index = tokens.index(limits.lights, "light");
            const property = member(LIGHT);
            if (property === "spot") member(["direction"]);
            return [stateSource(`light.${property}`, index)];
        }
        case "lightmodel": {
            const face = tokens.acceptMember(FACES);
            if (!face && tokens.acceptMember(["ambient"])) return [stateSource("lightmodel.ambient")];
            member(["scenecolor"]);
            return [stateSource("lightmodel.scenecolor", 0, face === "back")];
        }
        case "lightprod": {
            const index = tokens.index(limits.lights, "light");
            const back = tokens.acceptMember(FACES) === "back";
            return [stateSource(`lightprod.${member(COLORS)}`, index, back)];
        }
        case "texgen": {
            const index = tokens.optionalIndex(limits.textureUnits, "texture unit");
            const plane = member(PLANES);
            return [stateSource(`texgen.${plane}.${member(AXES)}`, index)];
        }
        case "texenv": {
            const index = tokens.optionalIndex(limits.textureUnits, "texture unit");
            member(["color"]);
            return [stateSource("texenv.color", index)];
        }
        case "fog": return [stateSource(`fog.${member(FOG)}`)];
        case "clip": {
            const index = tokens.index(limits.clipPlanes, "clip plane");
            member(["plane"]);
            return [stateSource("clip.plane", index)];
        }
        case "point": return [stateSource(`point.${member(POINT)}`)];
        case "depth":
            member(["range"]);
            return [stateSource("depth.range")];
        case "matrix": return matrixSources(tokens, limits, many, member(MATRICES));
    }
}

function matrixSources(tokens: Tokens, limits: ProgramLimits, many: boolean, matrix: typeof MATRICES[number]): ParameterSource[] {
    const index = matrix === "program" ? tokens.index(limits.matrices, "matrix")
        : matrix === "texture" ? tokens.optionalIndex(limits.textureCoordinates, "texture unit")
            // The other modelview matrices belong to ARB_vertex_blend.
            : matrix === "modelview" ? tokens.optionalIndex(1, "matrix") : 0;
    const modifier = tokens.acceptMember(MODIFIERS) ?? "";
    let rows = [0, 1, 2, 3];
    if (!many || tokens.peek().text === ".") {
        tokens.expect(".");
        tokens.expect("row");
        tokens.expect("[");
        rows = numbers(tokens, 4, "matrix row", many);
        tokens.expect("]");
    }
    return rows.map(row => ({ ...stateSource(`matrix.${matrix}`, index), modifier, row }));
}
