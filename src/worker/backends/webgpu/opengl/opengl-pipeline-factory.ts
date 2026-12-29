/**
 * OpenGL FFP → WebGPU pipeline factory
 * Generates WGSL shaders for fixed-function combos and caches pipelines.
 */

export interface OpenGLPipelineConfig {
    /** Null without a colour output. */
    colorFormat: GPUTextureFormat | null;
    hasDepthStencil: boolean;
    /** Of a pixel, 0 for one, and coverageOf them. */
    samples: number;
    coverage: number;
    topology: "triangle-list" | "line-list" | "line-strip" | "point-list";
    blendEnabled: boolean;
    blendSrc: number;
    blendDst: number;
    depthTest: boolean;
    depthWrite: boolean;
    depthFunc: number;
    depthBias?: number;
    depthBiasSlopeScale?: number;
    cullEnabled: boolean;
    cullFace: number;
    frontFace: number;
    colorMaskR: boolean;
    colorMaskG: boolean;
    colorMaskB: boolean;
    colorMaskA: boolean;
    stencilTest: boolean;
    stencilFunc: number;
    stencilMask: number;
    stencilWriteMask: number;
    stencilFail: number;
    stencilZFail: number;
    stencilZPass: number;
}

export function polygonOffsetDepthBias(units: number): number {
    if (!Number.isFinite(units)) return 0;
    const rounded = Math.round(Math.abs(units));
    return units < 0 ? Math.max(-2147483648, 0 - rounded) : Math.min(2147483647, rounded);
}

export function pipelineConfigKey(cfg: OpenGLPipelineConfig): string {
    return `${cfg.colorFormat}|${+cfg.hasDepthStencil}|${cfg.samples}|${cfg.coverage}|${cfg.topology}|${+cfg.blendEnabled}|${cfg.blendSrc}|${cfg.blendDst}|${+cfg.depthTest}|${+cfg.depthWrite}|${cfg.depthFunc}|${cfg.depthBias ?? 0}|${cfg.depthBiasSlopeScale ?? 0}|${+cfg.cullEnabled}|${cfg.cullFace}|${cfg.frontFace}|${+cfg.colorMaskR}|${+cfg.colorMaskG}|${+cfg.colorMaskB}|${+cfg.colorMaskA}|${+cfg.stencilTest}|${cfg.stencilFunc}|${cfg.stencilMask}|${cfg.stencilWriteMask}|${cfg.stencilFail}|${cfg.stencilZFail}|${cfg.stencilZPass}`;
}
