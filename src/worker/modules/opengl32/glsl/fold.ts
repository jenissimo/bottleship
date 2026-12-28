/** Constant folding over flattened component lists, in the precision the shader would use. */

import type { BinaryOperator, ConstantValue } from "./ast";
import { componentCount, elementType, scalarOf, type GlslType, type ScalarName } from "./types";

export interface Constant { readonly type: GlslType; readonly value: ConstantValue }

export function toScalar(value: number, scalar: ScalarName): number {
    switch (scalar) {
        case "float": return Math.fround(value);
        case "int": return Math.trunc(value) | 0;
        case "uint": return Math.trunc(value) >>> 0;
        case "bool": return value !== 0 ? 1 : 0;
    }
}

export const foldConvert = (value: ConstantValue, scalar: ScalarName): ConstantValue =>
    value.map(component => toScalar(component, scalar));

export function foldUnary(operator: "-" | "!" | "~", { type, value }: Constant): ConstantValue {
    const scalar = scalarOf(type)!;
    if (operator === "!") return value.map(component => component ? 0 : 1);
    return value.map(component => toScalar(operator === "-" ? -component : ~component, scalar));
}

function arithmetic(operator: BinaryOperator, a: number, b: number, integer: boolean): number {
    switch (operator) {
        case "+": return a + b;
        case "-": return a - b;
        case "*": return integer ? Math.imul(a, b) : a * b;
        case "/": return a / b;
        case "%": return a % b;
        case "&": return a & b;
        case "|": return a | b;
        case "^": return a ^ b;
        case "<": return a < b ? 1 : 0;
        case ">": return a > b ? 1 : 0;
        case "<=": return a <= b ? 1 : 0;
        case ">=": return a >= b ? 1 : 0;
        case "<<": return a << b;
        default: return a >> b;
    }
}

/** Null when the result is not defined, so the expression stays for the GPU. */
export function foldBinary(operator: BinaryOperator, left: Constant, right: Constant, result: GlslType): ConstantValue | null {
    const { value: a } = left;
    const { value: b } = right;
    if (operator === "==" || operator === "!=") {
        const equal = a.every((component, i) => component === b[i]);
        return [equal === (operator === "==") ? 1 : 0];
    }
    if (operator === "*" && (left.type.kind === "matrix" || right.type.kind === "matrix") && a.length > 1 && b.length > 1) {
        return multiplyMatrices(left, right);
    }
    const integer = scalarOf(left.type) !== "float";
    if (integer && (operator === "/" || operator === "%") && b.includes(0)) return null;
    const unsigned = scalarOf(left.type) === "uint";
    const scalar = scalarOf(result)!;
    const out: number[] = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const x = a.length === 1 ? a[0] : a[i];
        const y = b.length === 1 ? b[0] : b[i];
        out.push(toScalar(operator === ">>" && unsigned ? x >>> y : arithmetic(operator, x, y, integer), scalar));
    }
    return out;
}

function multiplyMatrices(left: Constant, right: Constant): ConstantValue {
    // A vector on the left is a row, on the right a column.
    const [cols, rows] = left.type.kind === "matrix" ? [left.type.cols, left.type.rows] : [left.value.length, 1];
    const rightCols = right.type.kind === "matrix" ? right.type.cols : 1;
    const out: number[] = [];
    for (let column = 0; column < rightCols; column++) {
        for (let row = 0; row < rows; row++) {
            let sum = 0;
            for (let k = 0; k < cols; k++) sum += left.value[k * rows + row] * right.value[column * cols + k];
            out.push(Math.fround(sum));
        }
    }
    return out;
}

/** `T(args)` for numeric types and for arrays and structs of folded members. */
export function foldConstruct(type: GlslType, args: readonly Constant[]): ConstantValue {
    if (type.kind === "array" || type.kind === "struct") return args.flatMap(arg => arg.value);
    const scalar = scalarOf(type)!;
    const count = componentCount(type);
    const first = args[0];
    if (args.length === 1 && type.kind === "matrix") {
        if (first.type.kind === "scalar" || first.type.kind === "matrix") {
            const out: number[] = [];
            for (let column = 0; column < type.cols; column++) for (let row = 0; row < type.rows; row++) {
                const source = first.type.kind === "matrix" && column < first.type.cols && row < first.type.rows
                    ? first.value[column * first.type.rows + row]
                    : column !== row ? 0 : first.type.kind === "scalar" ? first.value[0] : 1;
                out.push(Math.fround(source));
            }
            return out;
        }
    }
    const components = args.flatMap(arg => arg.value);
    if (components.length === 1) return foldConvert(new Array<number>(count).fill(components[0]), scalar);
    return foldConvert(components.slice(0, count), scalar);
}

export function foldIndex({ type, value }: Constant, index: number): ConstantValue {
    const size = componentCount(elementType(type)!);
    return value.slice(index * size, (index + 1) * size);
}

export function foldField({ type, value }: Constant, field: number): ConstantValue {
    if (type.kind !== "struct") return [];
    let at = 0;
    for (let i = 0; i < field; i++) at += componentCount(type.fields[i].type);
    return value.slice(at, at + componentCount(type.fields[field].type));
}

const roundEven = (x: number): number => {
    const rounded = Math.round(x);
    return Math.abs(x % 1) === 0.5 && rounded % 2 !== 0 ? rounded - 1 : rounded;
};

const COMPONENTWISE: Readonly<Record<string, (...args: number[]) => number>> = {
    radians: x => x * Math.PI / 180, degrees: x => x * 180 / Math.PI,
    sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos,
    atan: (y, x) => x === undefined ? Math.atan(y) : Math.atan2(y, x),
    sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh, asinh: Math.asinh, acosh: Math.acosh, atanh: Math.atanh,
    pow: (x, y) => x < 0 ? NaN : Math.pow(x, y), exp: Math.exp, log: Math.log, exp2: x => Math.pow(2, x), log2: Math.log2,
    sqrt: Math.sqrt, inversesqrt: x => 1 / Math.sqrt(x),
    abs: Math.abs, sign: Math.sign, floor: Math.floor, trunc: Math.trunc, ceil: Math.ceil,
    round: roundEven, roundEven, fract: x => x - Math.floor(x), mod: (x, y) => x - y * Math.floor(x / y),
    min: Math.min, max: Math.max, clamp: (x, low, high) => Math.min(Math.max(x, low), high),
    step: (edge, x) => x < edge ? 0 : 1,
    smoothstep: (low, high, x) => {
        const t = Math.min(Math.max((x - low) / (high - low), 0), 1);
        return t * t * (3 - 2 * t);
    },
    lessThan: (a, b) => a < b ? 1 : 0, lessThanEqual: (a, b) => a <= b ? 1 : 0,
    greaterThan: (a, b) => a > b ? 1 : 0, greaterThanEqual: (a, b) => a >= b ? 1 : 0,
    equal: (a, b) => a === b ? 1 : 0, notEqual: (a, b) => a !== b ? 1 : 0, not: a => a ? 0 : 1,
};

const dot = (a: ConstantValue, b: ConstantValue): number => a.reduce((sum, x, i) => sum + x * b[i], 0);

const WHOLE: Readonly<Record<string, (args: readonly Constant[]) => ConstantValue | null>> = {
    dot: ([a, b]) => [dot(a.value, b.value)],
    length: ([a]) => [Math.sqrt(dot(a.value, a.value))],
    distance: ([a, b]) => [Math.sqrt(a.value.reduce((sum, x, i) => sum + (x - b.value[i]) ** 2, 0))],
    normalize: ([a]) => a.value.map(x => x / Math.sqrt(dot(a.value, a.value))),
    any: ([a]) => [a.value.some(Boolean) ? 1 : 0],
    all: ([a]) => [a.value.every(Boolean) ? 1 : 0],
    mix: ([a, b, t]) => a.value.map((x, i) => {
        const weight = t.value[t.value.length === 1 ? 0 : i];
        return scalarOf(t.type) === "bool" ? (weight ? b.value[i] : x) : x * (1 - weight) + b.value[i] * weight;
    }),
};

/** Null for a function that is not folded. */
export function foldBuiltin(name: string, args: readonly Constant[], result: GlslType): ConstantValue | null {
    const scalar = scalarOf(result);
    if (scalar === null || result.kind === "matrix") return null;
    const whole = WHOLE[name]?.(args);
    if (whole) return foldConvert(whole, scalar);
    const each = COMPONENTWISE[name];
    if (!each) return null;
    const count = Math.max(...args.map(arg => arg.value.length));
    const out: number[] = [];
    for (let i = 0; i < count; i++) {
        out.push(toScalar(each(...args.map(arg => arg.value[arg.value.length === 1 ? 0 : i])), scalar));
    }
    return out;
}
