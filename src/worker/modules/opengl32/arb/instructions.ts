/** What every ARB assembly instruction but the texture and address ones computes. */

import type { Expr, ShaderStage } from "../glsl/ast";
import { FLOAT } from "../glsl/types";
import { binary, call, choose, constant, negate, same, vector } from "./tree";

/** A source operand with its swizzle and sign applied. */
export interface Source {
    pick(components: readonly number[]): Expr;
}

/**
 * How an instruction fills its result: `each` component from the same one of its sources, `one`
 * scalar for all of them, or a `list` of the four, null for one that is left undefined.
 */
export type Instruction = {
    readonly stages: readonly ShaderStage[];
    /** A letter per source: v for a vector, s for one component of a register. */
    readonly sources: string;
} & (
    | { readonly fills: "each"; readonly make: (a: Expr, b: Expr, c: Expr) => Expr }
    | { readonly fills: "one"; readonly make: (a: Source, b: Source) => Expr }
    | { readonly fills: "list"; readonly make: (a: Source, b: Source) => readonly (Expr | null)[] }
);

const BOTH: readonly ShaderStage[] = ["vertex", "fragment"];
const X = [0];
const Y = [1];
const Z = [2];
const W = [3];
const XYZ = [0, 1, 2];
const XYZW = [0, 1, 2, 3];
const ZERO = constant(0);
const ONE = constant(1);

const each = (sources: string, make: (a: Expr, b: Expr, c: Expr) => Expr, stages = BOTH): Instruction => ({ stages, sources, fills: "each", make });
const one = (sources: string, make: (a: Source, b: Source) => Expr, stages = BOTH): Instruction => ({ stages, sources, fills: "one", make });
const list = (sources: string, make: (a: Source, b: Source) => readonly (Expr | null)[], stages = BOTH): Instruction =>
    ({ stages, sources, fills: "list", make });

const scalar = (name: string, ...args: Expr[]): Expr => call(name, FLOAT, ...args);
const dot3 = (a: Source, b: Source): Expr => scalar("dot", a.pick(XYZ), b.pick(XYZ));

function lit(a: Source): readonly Expr[] {
    const [diffuse, specular, exponent] = [a.pick(X), a.pick(Y), a.pick(W)];
    const power = scalar("pow", scalar("max", specular, ZERO), scalar("clamp", exponent, constant(-128), constant(128)));
    // 0 to the power of 0 is 1 here, and nothing certain in WGSL.
    const highlight = choose("equal", exponent, ZERO, ONE, power);
    return [ONE, scalar("max", diffuse, ZERO), choose("greaterThan", diffuse, ZERO, highlight, ZERO), ONE];
}

function log(a: Source): readonly Expr[] {
    const size = scalar("abs", a.pick(X));
    const exponent = scalar("floor", scalar("log2", size));
    return [exponent, binary("*", size, scalar("exp2", negate(exponent))), scalar("log2", size), ONE];
}

function cross(a: Source, b: Source): readonly (Expr | null)[] {
    const term = (at: readonly number[], other: readonly number[]): Expr =>
        binary("-", binary("*", a.pick(at), b.pick(other)), binary("*", a.pick(other), b.pick(at)));
    return [term(Y, Z), term(Z, X), term(X, Y), null];
}

const INSTRUCTIONS: Readonly<Record<string, Instruction>> = {
    ABS: each("v", a => call("abs", a.type, a)),
    ADD: each("vv", (a, b) => binary("+", a, b)),
    CMP: each("vvv", (a, b, c) => choose("lessThan", a, same(a, 0), b, c), ["fragment"]),
    COS: one("s", a => scalar("cos", a.pick(X)), ["fragment"]),
    DP3: one("vv", dot3),
    DP4: one("vv", (a, b) => scalar("dot", a.pick(XYZW), b.pick(XYZW))),
    DPH: one("vv", (a, b) => binary("+", dot3(a, b), b.pick(W))),
    DST: list("vv", (a, b) => [ONE, binary("*", a.pick(Y), b.pick(Y)), a.pick(Z), b.pick(W)]),
    EX2: one("s", a => scalar("exp2", a.pick(X))),
    EXP: list("s", a => [scalar("exp2", scalar("floor", a.pick(X))), scalar("fract", a.pick(X)), scalar("exp2", a.pick(X)), ONE], ["vertex"]),
    FLR: each("v", a => call("floor", a.type, a)),
    FRC: each("v", a => call("fract", a.type, a)),
    LG2: one("s", a => scalar("log2", a.pick(X))),
    LIT: list("v", lit),
    LOG: list("s", log, ["vertex"]),
    LRP: each("vvv", (a, b, c) => call("mix", a.type, c, b, a), ["fragment"]),
    MAD: each("vvv", (a, b, c) => binary("+", binary("*", a, b), c)),
    MAX: each("vv", (a, b) => call("max", a.type, a, b)),
    MIN: each("vv", (a, b) => call("min", a.type, a, b)),
    MOV: each("v", a => a),
    MUL: each("vv", (a, b) => binary("*", a, b)),
    POW: one("ss", (a, b) => scalar("pow", a.pick(X), b.pick(X))),
    RCP: one("s", a => binary("/", ONE, a.pick(X))),
    RSQ: one("s", a => scalar("inversesqrt", scalar("abs", a.pick(X)))),
    SCS: list("s", a => [scalar("cos", a.pick(X)), scalar("sin", a.pick(X)), null, null], ["fragment"]),
    SGE: each("vv", (a, b) => choose("greaterThanEqual", a, b, same(a, 1), same(a, 0))),
    SIN: one("s", a => scalar("sin", a.pick(X)), ["fragment"]),
    SLT: each("vv", (a, b) => choose("lessThan", a, b, same(a, 1), same(a, 0))),
    SUB: each("vv", (a, b) => binary("-", a, b)),
    XPD: list("vv", cross),
};

export function instructionOf(name: string, stage: ShaderStage): Instruction | null {
    const instruction = Object.hasOwn(INSTRUCTIONS, name) ? INSTRUCTIONS[name] : null;
    return instruction?.stages.includes(stage) ? instruction : null;
}

/** The components of the result that are written, and their values. */
export function resultOf(instruction: Instruction, mask: readonly number[], sources: readonly Source[]): { mask: readonly number[]; value: Expr } {
    switch (instruction.fills) {
        case "each": {
            const [a, b, c] = sources.map(source => source.pick(mask));
            return { mask, value: instruction.make(a, b, c) };
        }
        case "one": return { mask, value: vector(mask.length, [instruction.make(sources[0], sources[1])]) };
        case "list": {
            const parts = instruction.make(sources[0], sources[1]);
            const defined = mask.filter(at => parts[at] !== null);
            return { mask: defined, value: vector(defined.length, defined.map(at => parts[at]!)) };
        }
    }
}
