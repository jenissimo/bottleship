/** Expressions of the shader tree, built from parts that are already checked. Constants fold. */

import type { BinaryOperator, ConstantExpr, Expr, Variable, VariableStorage } from "../glsl/ast";
import { foldBinary, foldBuiltin } from "../glsl/fold";
import { componentCount, INT, vectorType, type GlslType } from "../glsl/types";

export const constant = (...value: number[]): ConstantExpr => ({
    op: "const", type: vectorType("float", value.length), value: value.map(Math.fround), line: 0,
});
export const integer = (value: number): ConstantExpr => ({ op: "const", type: INT, value: [value], line: 0 });
/** A constant with as many components as `like`. */
export const same = (like: Expr, value: number): ConstantExpr => constant(...new Array<number>(componentCount(like.type)).fill(value));

export function createVariable(name: string, type: GlslType, storage: VariableStorage, extra: Partial<Variable> = {}): Variable {
    return {
        name, type, storage, line: 0, readOnly: storage === "in" || storage === "uniform", constant: null, init: null,
        direction: "in", written: false, interpolation: "smooth", centroid: false, location: null, builtin: false,
        block: null, maxIndex: -1, ...extra,
    };
}

export const read = (variable: Variable): Expr => ({ op: "var", type: variable.type, variable, line: 0 });
export const element = (variable: Variable, index: Expr, type: GlslType): Expr => ({ op: "index", type, base: read(variable), index, line: 0 });

export function swizzle(base: Expr, components: readonly number[]): Expr {
    if (base.op === "const") return constant(...components.map(at => base.value[at]));
    if (components.length === componentCount(base.type) && components.every((at, i) => at === i)) return base;
    return { op: "swizzle", type: vectorType("float", components.length), base, components, line: 0 };
}

export const negate = (operand: Expr): Expr => operand.op === "const" ? constant(...operand.value.map(value => -value))
    : { op: "unary", operator: "-", type: operand.type, operand, line: 0 };

export function binary(operator: BinaryOperator, left: Expr, right: Expr, type: GlslType = left.type): Expr {
    const value = left.op === "const" && right.op === "const" ? foldBinary(operator, left, right, type) : null;
    return value ? { op: "const", type, value, line: 0 } : { op: "binary", operator, left, right, type, line: 0 };
}

export function call(name: string, type: GlslType, ...args: Expr[]): Expr {
    const value = args.every((arg): arg is ConstantExpr => arg.op === "const") ? foldBuiltin(name, args, type) : null;
    return value ? { op: "const", type, value, line: 0 } : { op: "builtin", name, args, type, texture: null, line: 0 };
}

/** A vector from its components, or from one scalar for all of them. */
export function vector(size: number, parts: readonly Expr[]): Expr {
    if (size === 1) return parts[0];
    if (parts.every((part): part is ConstantExpr => part.op === "const")) {
        const value = parts.flatMap(part => part.value);
        return constant(...value.length === 1 ? new Array<number>(size).fill(value[0]) : value);
    }
    return { op: "construct", type: vectorType("float", size), args: parts, line: 0 };
}

/** `yes` where `left` compares true to `right`, else `no`; every component on its own. */
export function choose(
    comparison: "lessThan" | "greaterThan" | "greaterThanEqual" | "equal", left: Expr, right: Expr, yes: Expr, no: Expr,
): Expr {
    return call("mix", yes.type, no, yes, call(comparison, vectorType("bool", componentCount(left.type)), left, right));
}
