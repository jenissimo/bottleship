/**
 * The checked tree of one shader. Every node carries its type, implicit conversions are
 * explicit `convert` nodes, and constant expressions are already folded.
 */

import type { GlslProfile, Diagnostic } from "./preprocessor";
import type { GlslType, StructType } from "./types";

export type ShaderStage = "vertex" | "fragment";

/** Components in declaration order; a matrix is column by column, a bool is 0 or 1. */
export type ConstantValue = readonly number[];

export type VariableStorage = "local" | "param" | "global" | "in" | "out" | "uniform";
export type Interpolation = "smooth" | "flat" | "noperspective";

export interface Variable {
    readonly name: string;
    /** Settled at the end of the shader for an array declared without a size. */
    type: GlslType;
    readonly storage: VariableStorage;
    readonly line: number;
    readonly readOnly: boolean;
    /** Value of a `const` whose initializer folds. */
    constant: ConstantValue | null;
    init: Expr | null;
    /** Parameters only. */
    direction: "in" | "out" | "inout";
    /** A parameter assigned in the body needs a copy: WGSL parameters are immutable. */
    written: boolean;
    interpolation: Interpolation;
    centroid: boolean;
    location: number | null;
    /** A `gl_` name the pipeline gives meaning to. */
    readonly builtin: boolean;
    /** Set for the variable that stands for an interface block. */
    block: InterfaceBlock | null;
    /** Highest constant index used, which sizes an array declared without one. */
    maxIndex: number;
}

export interface InterfaceBlock {
    readonly name: string;
    /** Null when the members are visible without a prefix. */
    readonly instance: string | null;
    readonly type: StructType;
    readonly binding: number | null;
}

export interface FunctionSymbol {
    readonly name: string;
    /** Name and parameter types: what a call in another shader of the stage links by. */
    readonly key: string;
    readonly returnType: GlslType;
    params: readonly Variable[];
    body: Statement | null;
    readonly line: number;
}

/**
 * What a texture function does. Its arguments always stand in this order:
 * sampler, coordinate, lod | dPdx, dPdy, offset, bias; the absent ones are left out.
 */
export interface TextureOperation {
    readonly mode: "implicit" | "bias" | "level" | "gradient" | "fetch" | "size";
    readonly projective: boolean;
    readonly offset: boolean;
    /** `shadow2D` and its family answer a vec4, `texture` on a shadow sampler a float. */
    readonly widened: boolean;
}

export type BinaryOperator =
    | "+" | "-" | "*" | "/" | "%" | "<" | ">" | "<=" | ">=" | "==" | "!=" | "&" | "|" | "^" | "<<" | ">>";

interface Node { readonly type: GlslType; readonly line: number }
export interface ConstantExpr extends Node { readonly op: "const"; readonly value: ConstantValue }
export interface VariableExpr extends Node { readonly op: "var"; readonly variable: Variable }
export interface FieldExpr extends Node { readonly op: "field"; readonly base: Expr; readonly field: number }
export interface SwizzleExpr extends Node { readonly op: "swizzle"; readonly base: Expr; readonly components: readonly number[] }
export interface IndexExpr extends Node { readonly op: "index"; readonly base: Expr; readonly index: Expr }
export interface UnaryExpr extends Node { readonly op: "unary"; readonly operator: "-" | "!" | "~"; readonly operand: Expr }
export interface BinaryExpr extends Node { readonly op: "binary"; readonly operator: BinaryOperator; readonly left: Expr; readonly right: Expr }
export interface LogicalExpr extends Node { readonly op: "logical"; readonly operator: "&&" | "||" | "^^"; readonly left: Expr; readonly right: Expr }
export interface ConditionalExpr extends Node { readonly op: "conditional"; readonly condition: Expr; readonly yes: Expr; readonly no: Expr }
/** `operator` is set for `+=` and its family; the result converts to nothing, it has the target's type. */
export interface AssignExpr extends Node { readonly op: "assign"; readonly target: Expr; readonly operator: BinaryOperator | null; readonly value: Expr }
export interface StepExpr extends Node { readonly op: "step"; readonly target: Expr; readonly delta: 1 | -1; readonly prefix: boolean }
export interface CommaExpr extends Node { readonly op: "comma"; readonly first: Expr; readonly second: Expr }
export interface CallExpr extends Node { readonly op: "call"; readonly callee: FunctionSymbol; readonly args: readonly Expr[] }
export interface BuiltinExpr extends Node {
    readonly op: "builtin"; readonly name: string; readonly args: readonly Expr[]; readonly texture: TextureOperation | null;
}
export interface ConstructExpr extends Node { readonly op: "construct"; readonly args: readonly Expr[] }
export interface ConvertExpr extends Node { readonly op: "convert"; readonly operand: Expr }

export type Expr =
    | ConstantExpr | VariableExpr | FieldExpr | SwizzleExpr | IndexExpr | UnaryExpr | BinaryExpr | LogicalExpr
    | ConditionalExpr | AssignExpr | StepExpr | CommaExpr | CallExpr | BuiltinExpr | ConstructExpr | ConvertExpr;

export interface SwitchCase { readonly labels: readonly (number | null)[]; readonly body: readonly Statement[] }

export type Statement =
    | { readonly kind: "declare"; readonly variable: Variable; readonly init: Expr | null }
    | { readonly kind: "expression"; readonly expr: Expr }
    | { readonly kind: "block"; readonly body: readonly Statement[] }
    | { readonly kind: "if"; readonly condition: Expr; readonly then: Statement; readonly otherwise: Statement | null }
    | {
        readonly kind: "loop"; readonly init: readonly Statement[]; readonly condition: Expr | null;
        readonly step: Expr | null; readonly body: Statement; readonly testFirst: boolean;
    }
    | { readonly kind: "switch"; readonly value: Expr; readonly cases: readonly SwitchCase[] }
    | { readonly kind: "return"; readonly value: Expr | null }
    | { readonly kind: "break" | "continue" | "discard" };

/** One shader object after a successful compile. */
export interface ShaderUnit {
    readonly stage: ShaderStage;
    readonly version: number;
    readonly profile: GlslProfile;
    /** User globals in declaration order, interface blocks included. */
    readonly globals: readonly Variable[];
    /** The `gl_` variables the source names. */
    readonly builtins: ReadonlyMap<string, Variable>;
    readonly functions: readonly FunctionSymbol[];
    readonly originUpperLeft: boolean;
    readonly pixelCenterInteger: boolean;
    readonly warnings: readonly Diagnostic[];
}
