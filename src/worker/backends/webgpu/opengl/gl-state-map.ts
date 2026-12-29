/** GL enumerants as WebGPU spells them. */

import {
    GL_ALWAYS, GL_CONSTANT_ALPHA, GL_CONSTANT_COLOR, GL_DECR, GL_DST_ALPHA, GL_DST_COLOR, GL_EQUAL, GL_FUNC_ADD, GL_FUNC_REVERSE_SUBTRACT,
    GL_GEQUAL, GL_GREATER, GL_INCR, GL_KEEP, GL_LEQUAL, GL_LESS, GL_NEVER, GL_NOTEQUAL, GL_ONE, GL_ONE_MINUS_DST_ALPHA,
    GL_ONE_MINUS_DST_COLOR, GL_ONE_MINUS_SRC_ALPHA, GL_ONE_MINUS_SRC_COLOR, GL_REPLACE, GL_SRC_ALPHA, GL_SRC_ALPHA_SATURATE, GL_SRC_COLOR,
    GL_ZERO,
} from "../../../modules/opengl32/constants";

const BLEND_FACTORS: Readonly<Record<number, GPUBlendFactor>> = {
    [GL_ZERO]: "zero", [GL_ONE]: "one",
    [GL_SRC_COLOR]: "src", [GL_ONE_MINUS_SRC_COLOR]: "one-minus-src", [GL_DST_COLOR]: "dst", [GL_ONE_MINUS_DST_COLOR]: "one-minus-dst",
    [GL_SRC_ALPHA]: "src-alpha", [GL_ONE_MINUS_SRC_ALPHA]: "one-minus-src-alpha",
    [GL_DST_ALPHA]: "dst-alpha", [GL_ONE_MINUS_DST_ALPHA]: "one-minus-dst-alpha", [GL_SRC_ALPHA_SATURATE]: "src-alpha-saturated",
    // The renderer sets the constant to what the factors of a pipeline read: the colour, or its alpha.
    [GL_CONSTANT_COLOR]: "constant", [GL_CONSTANT_COLOR + 1]: "one-minus-constant",
    [GL_CONSTANT_ALPHA]: "constant", [GL_CONSTANT_ALPHA + 1]: "one-minus-constant",
};
const BLEND_OPERATIONS: Readonly<Record<number, GPUBlendOperation>> = {
    // GL_MIN, GL_MAX, GL_FUNC_SUBTRACT
    [GL_FUNC_ADD]: "add", 0x8007: "min", 0x8008: "max", 0x800A: "subtract", [GL_FUNC_REVERSE_SUBTRACT]: "reverse-subtract",
};
const COMPARE_FUNCTIONS: Readonly<Record<number, GPUCompareFunction>> = {
    [GL_NEVER]: "never", [GL_LESS]: "less", [GL_EQUAL]: "equal", [GL_LEQUAL]: "less-equal",
    [GL_GREATER]: "greater", [GL_NOTEQUAL]: "not-equal", [GL_GEQUAL]: "greater-equal", [GL_ALWAYS]: "always",
};
const STENCIL_OPERATIONS: Readonly<Record<number, GPUStencilOperation>> = {
    [GL_ZERO]: "zero", [GL_KEEP]: "keep", [GL_REPLACE]: "replace", [GL_INCR]: "increment-clamp", [GL_DECR]: "decrement-clamp",
    // GL_INVERT, GL_INCR_WRAP, GL_DECR_WRAP
    0x150A: "invert", 0x8507: "increment-wrap", 0x8508: "decrement-wrap",
};

/** For `samples` and what is left of them, see coverageOf. Without a colour with alpha nothing can be taken away by alpha. */
export const multisampleState = (samples: number, coverage: number, hasAlpha: boolean): GPUMultisampleState =>
    samples ? { count: samples, mask: ~(coverage >> 1) >>> 0, alphaToCoverageEnabled: (coverage & 1) !== 0 && hasAlpha } : {};

export const mapBlendFactor = (factor: number): GPUBlendFactor => BLEND_FACTORS[factor] ?? "one";
export const mapBlendOperation = (equation: number): GPUBlendOperation => BLEND_OPERATIONS[equation] ?? "add";
export const mapCompareFunc = (func: number): GPUCompareFunction => COMPARE_FUNCTIONS[func] ?? "always";
export const mapStencilOp = (operation: number): GPUStencilOperation => STENCIL_OPERATIONS[operation] ?? "keep";
